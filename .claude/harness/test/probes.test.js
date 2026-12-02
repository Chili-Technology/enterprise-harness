'use strict';
// Rate-limit probes (#214): an optional verify step that starts the product, sends more parallel requests than a
// limit allows and fails the gate when more than the limit were accepted. Covers the config key, the probe runner
// (bin/probe-rate-limit.js) against tiny node:http apps, the gate step end to end and the failure category.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadConfig } = require('../lib/strong-verify');
const { categorizeFailure, CATEGORIES } = require('../lib/failure-category');

const VERIFY = path.join(__dirname, '..', 'bin', 'verify.js');
const PROBE = path.join(__dirname, '..', 'bin', 'probe-rate-limit.js');
const LIMIT = 5;
const BURST = 20;

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const write = (dir, rel, body) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2));
};
const { NODE_TEST_CONTEXT, ...cleanEnv } = process.env;
const text = (r) => `${r.stdout}${r.stderr}`;

// ---- tiny apps (node:http only)

// The login check: CORRECT reserves the attempt synchronously before the awaited slow step, so a parallel burst
// cannot get past the limit; RACY checks, awaits, then records, so every request of a burst passes the check.
const CORRECT_LOGIN = `
    const n = attempts.get(b.user) ?? 0;
    if (n >= LIMIT) return send(res, 429);
    attempts.set(b.user, n + 1);
    await slow();
    return send(res, users.get(b.user) === b.pass ? 200 : 401);`;
const RACY_LOGIN = `
    if ((attempts.get(b.user) ?? 0) >= LIMIT) return send(res, 429);
    await slow();
    if (users.get(b.user) === b.pass) return send(res, 200);
    attempts.set(b.user, (attempts.get(b.user) ?? 0) + 1);
    return send(res, 401);`;

// Refuses to start unless the probe filled in $TMP and $SECRET, and refuses a register or login whose values still
// hold a "$", so a probe that does not substitute its variables cannot pass. Listens on PORT, or on any free port
// when PORT is not set (the probe must then read the port from the ready line). Writes its pid and its $TMP next to
// itself. `noise` prints about 3 MB of lines before the ready line; `flood` keeps writing to stdout after it.
const NOISE = `process.stdout.write(('noise: not ready on port yet ' + 'x'.repeat(70) + '\\n').repeat(30000));`;
const FLOOD = `const chunk = ('flood ' + 'y'.repeat(200) + '\\n').repeat(300);
  setInterval(() => process.stdout.write(chunk), 2);`;
const loginApp = (login, { noise = false, flood = false } = {}) => `'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const bad = (v) => typeof v !== 'string' || v === '' || v.includes('$');
const LIMIT = Number(process.env.LIMIT);
const port = process.env.PORT === undefined ? 0 : Number(process.env.PORT);
if (bad(process.env.DATA_DIR) || !fs.statSync(process.env.DATA_DIR).isDirectory() || bad(process.env.APP_SECRET)
  || !Number.isInteger(port) || !Number.isInteger(LIMIT)) {
  console.error('start env not filled in');
  process.exit(3);
}
fs.writeFileSync(path.join(process.env.DATA_DIR, 'started.txt'), 'ok');
fs.writeFileSync(path.join(__dirname, 'pid.txt'), String(process.pid));
fs.writeFileSync(path.join(__dirname, 'tmp.txt'), process.env.DATA_DIR);
${noise ? NOISE : ''}
const users = new Map();
const attempts = new Map();
const slow = () => new Promise((resolve) => setTimeout(resolve, 200));
const readJson = (req) => new Promise((resolve) => {
  let t = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { t += c; });
  req.on('end', () => { try { resolve(JSON.parse(t)); } catch { resolve(null); } });
});
const send = (res, status) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status })); };
const server = http.createServer(async (req, res) => {
  const b = await readJson(req);
  if (!b || bad(b.user) || bad(b.pass)) return send(res, 400);
  if (req.method === 'POST' && req.url === '/register') {
    if (users.has(b.user)) return send(res, 409);
    users.set(b.user, b.pass);
    return send(res, 201);
  }
  if (req.method === 'POST' && req.url === '/login') {${login}
  }
  return send(res, 404);
});
server.listen(port, () => {
  console.log('booting');
  console.log('ready on port ' + server.address().port);
  ${flood ? FLOOD : ''}
});
`;

// Stays alive but never prints its ready line. Writes its pid and its $TMP (DATA_DIR) next to itself.
const SILENT_APP = `'use strict';
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'pid.txt'), String(process.pid));
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'tmp.txt'), process.env.DATA_DIR ?? '');
console.log('starting, but never ready');
setInterval(() => {}, 1000);
`;
// Exits at once with an error.
const EXIT_APP = `'use strict';
console.error('boom: the app cannot start');
process.exit(3);
`;

const probeConfig = (dir, overrides = {}) => ({
  name: 'login-throttle',
  start: {
    command: ['node', `${dir}/server.js`],
    env: { PORT: '$PORT', DATA_DIR: '$TMP', APP_SECRET: '$SECRET', LIMIT: String(LIMIT) },
    readyPattern: 'ready on port (\\d+)',
    timeoutMs: 10_000,
  },
  setup: [{ method: 'POST', path: '/register', json: { user: '$USER', pass: '$PASS' }, expectStatus: 201 }],
  burst: {
    request: { method: 'POST', path: '/login', json: { user: '$USER', pass: '$SECRET' } },
    count: BURST,
    limit: LIMIT,
    acceptedStatus: [200, 401],
    refusedStatus: [429],
  },
  after: { request: { method: 'POST', path: '/login', json: { user: '$USER', pass: '$PASS' } }, expectStatus: 429 },
  ...overrides,
});

// A project root holding one app folder per entry of `apps` (folder -> source) and the given probe files.
function appRoot(apps, probes = {}) {
  const root = tmp('probe-root-');
  for (const [dir, source] of Object.entries(apps)) write(root, `${dir}/server.js`, source);
  for (const [rel, config] of Object.entries(probes)) write(root, rel, config);
  return root;
}

const runProbe = (root, config, ...args) => spawnSync('node', [PROBE, root, config, ...args], {
  cwd: os.tmpdir(), encoding: 'utf8', env: cleanEnv, timeout: 60_000,
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function assertStopped(root, dir) {
  const file = path.join(root, dir, 'pid.txt');
  assert.ok(fs.existsSync(file), 'the app was started');
  const pid = Number(fs.readFileSync(file, 'utf8'));
  for (let i = 0; i < 40 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 50));
  const still = alive(pid);
  if (still) process.kill(pid, 'SIGKILL');
  assert.equal(still, false, 'the probe stops the app it started');
}

// The probe's own message (first stdout line without its PASS/FAIL/ERROR prefix) as a pattern: counts, ports and
// temp paths may differ between two runs, the words may not.
function messagePattern(stdout, prefix) {
  const line = stdout.split('\n')[0];
  assert.ok(line.startsWith(prefix), `probe output starts with "${prefix}": ${stdout}`);
  const message = line.slice(prefix.length).trim();
  assert.ok(message.length > 0, 'the probe explains its result');
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tmpRoot = escape(os.tmpdir());
  return new RegExp(message.split(new RegExp(`(${tmpRoot}\\S*|\\d+)`)).map((part, i) => {
    if (i % 2 === 0) return escape(part);
    return /^\d+$/.test(part) ? '\\d+' : '\\S+';
  }).join(''));
}

// ---- 1. config validation

const configFile = (raw) => { const file = path.join(tmp('probe-config-'), 'verify.config.json'); fs.writeFileSync(file, JSON.stringify(raw)); return file; };
const ADAPTER_CONFIGS = {
  node: { testCommand: 'node --test' },
  junit: { adapter: 'junit', runner: 'standin-pytest', testCommand: 'sh run.sh' },
  'vitest-stryker': { adapter: 'vitest-stryker' },
};

test('accepts a probes array of paths inside acceptance/ with every adapter', () => {
  for (const [adapter, raw] of Object.entries(ADAPTER_CONFIGS)) {
    const probes = ['acceptance/probes/login-throttle.json', 'acceptance/probes/nested/reset.json'];
    assert.deepEqual(loadConfig(configFile({ ...raw, probes })).probes, probes, adapter);
    assert.doesNotThrow(() => loadConfig(configFile({ ...raw, probes: [] })), `${adapter}: an empty list`);
    assert.doesNotThrow(() => loadConfig(configFile(raw)), `${adapter}: without probes`);
  }
});

test('rejects probes that are not an array, entries that are not non-empty strings, and paths outside acceptance/', () => {
  const invalid = [
    'acceptance/probes/login-throttle.json',
    { login: 'acceptance/probes/login-throttle.json' },
    null,
    true,
    [42],
    [null],
    [''],
    [['acceptance/probes/a.json']],
    ['probes/login-throttle.json'],
    ['src/login-throttle.json'],
    ['../acceptance/probes/login-throttle.json'],
    ['acceptance/../src/login-throttle.json'],
    ['acceptance/probes/../../outside.json'],
    ['/etc/acceptance/probes/login-throttle.json'],
    [path.join(os.tmpdir(), 'acceptance', 'probes', 'login-throttle.json')],
    ['acceptance-other/login-throttle.json'],
    ['acceptance/probes/ok.json', 'tests/sneaky.json'],
  ];
  for (const [adapter, raw] of Object.entries(ADAPTER_CONFIGS)) {
    for (const probes of invalid) {
      assert.throws(() => loadConfig(configFile({ ...raw, probes })), (err) => err instanceof Error && /probes/.test(err.message), `${adapter}: ${JSON.stringify(probes)}`);
    }
  }
});

test('the gate refuses to start with an invalid probes setting and names the key', () => {
  const dir = tmp('probe-bad-config-');
  write(dir, 'verify.config.json', { testCommand: 'node --test', probes: ['../outside.json'] });
  const r = spawnSync('node', [VERIFY], { cwd: dir, encoding: 'utf8', env: cleanEnv });
  assert.equal(r.status, 2, text(r));
  assert.match(r.stderr, /probes/);
});

// ---- 2. the probe runner

test('passes a correct limiter that reserves the attempt before its slow step, with exit 0 and PASS', async () => {
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN) }, { 'acceptance/probes/login.json': probeConfig('probe-app') });
  const r = runProbe(root, path.join(root, 'acceptance/probes/login.json'));
  assert.equal(r.status, 0, text(r));
  assert.match(r.stdout, /^PASS /);
  await assertStopped(root, 'probe-app');
});

test('fails a racy limiter when a parallel burst gets more accepted requests than the limit allows, with exit 1 and FAIL', async () => {
  const root = appRoot({ 'probe-app': loginApp(RACY_LOGIN) }, { 'acceptance/probes/login.json': probeConfig('probe-app') });
  const r = runProbe(root, path.join(root, 'acceptance/probes/login.json'));
  assert.equal(r.status, 1, text(r));
  assert.match(r.stdout, /^FAIL /);
  await assertStopped(root, 'probe-app');
});

test('runs the app from the project root and reads the port from the ready line when the app picks its own', () => {
  const config = probeConfig('probe-app');
  const { PORT, ...env } = config.start.env;
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN) }, { 'probe.json': { ...config, start: { ...config.start, env } } });
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 0, text(r));
  assert.match(r.stdout, /^PASS /);
});

test('--burst and --limit override the burst count and the allowed number of accepted requests', () => {
  const racy = appRoot({ 'probe-app': loginApp(RACY_LOGIN) }, { 'probe.json': probeConfig('probe-app', { after: undefined }) });
  const small = runProbe(racy, path.join(racy, 'probe.json'), '--burst', String(LIMIT - 2));
  assert.equal(small.status, 0, `a burst below the limit cannot bypass it: ${text(small)}`);
  assert.match(small.stdout, /^PASS /);

  const correct = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN) }, { 'probe.json': probeConfig('probe-app') });
  const strict = runProbe(correct, path.join(correct, 'probe.json'), '--limit', '2');
  assert.equal(strict.status, 1, `the app accepts ${LIMIT}, more than --limit 2: ${text(strict)}`);
  assert.match(strict.stdout, /^FAIL /);
});

test('fails when the follow-up request does not get its expected status', () => {
  const config = probeConfig('probe-app');
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN) }, { 'probe.json': { ...config, after: { ...config.after, expectStatus: 200 } } });
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 1, text(r));
  assert.match(r.stdout, /^FAIL /);
});

test('cannot run (exit 2, ERROR) when the app never prints its ready line, and stops the app', async () => {
  const config = probeConfig('probe-app');
  const root = appRoot({ 'probe-app': SILENT_APP }, { 'probe.json': { ...config, start: { ...config.start, timeoutMs: 1500 } } });
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 2, text(r));
  assert.match(r.stdout, /^ERROR /);
  await assertStopped(root, 'probe-app');
});

test('cannot run (exit 2, ERROR) when the app exits at once', () => {
  const root = appRoot({ 'probe-app': EXIT_APP }, { 'probe.json': probeConfig('probe-app') });
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 2, text(r));
  assert.match(r.stdout, /^ERROR /);
});

test('cannot run (exit 2, ERROR) when a setup request gets the wrong status', () => {
  const config = probeConfig('probe-app');
  const root = appRoot({ 'probe-app': loginApp(RACY_LOGIN) }, { 'probe.json': { ...config, setup: [{ ...config.setup[0], expectStatus: 204 }] } });
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 2, text(r));
  assert.match(r.stdout, /^ERROR /);
});

test('cannot run (exit 2, ERROR) when the app folder or the probe config is missing or unreadable', () => {
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN) }, { 'probe.json': probeConfig('probe-app'), 'broken.json': '{ "name": ' });
  const cases = [
    [path.join(root, 'no-such-folder'), path.join(root, 'probe.json')],
    [root, path.join(root, 'missing.json')],
    [root, path.join(root, 'broken.json')],
  ];
  for (const [projectRoot, config] of cases) {
    const r = runProbe(projectRoot, config);
    assert.equal(r.status, 2, `${projectRoot} ${config}: ${text(r)}`);
    assert.match(r.stdout, /^ERROR /);
  }
});

const recordedTmp = (root, dir) => {
  const value = fs.readFileSync(path.join(root, dir, 'tmp.txt'), 'utf8');
  assert.ok(path.isAbsolute(value), `$TMP is an absolute path: "${value}"`);
  return value;
};
const isInside = (base, target) => {
  const rel = path.relative(fs.realpathSync(base), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

test('with --tmp, $TMP lies inside the given folder and the probe leaves that folder in place', async () => {
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN) }, { 'probe.json': probeConfig('probe-app') });
  const base = fs.realpathSync(tmp('probe-given-tmp-'));
  const r = runProbe(root, path.join(root, 'probe.json'), '--tmp', base);
  assert.equal(r.status, 0, text(r));
  assert.match(r.stdout, /^PASS /);
  const value = recordedTmp(root, 'probe-app');
  assert.ok(isInside(base, value), `$TMP ${value} is inside ${base}`);
  assert.ok(fs.existsSync(base), 'the folder passed with --tmp belongs to the caller and is not deleted');
  await assertStopped(root, 'probe-app');
});

test('without --tmp, the probe removes the temp folder it made for $TMP', async () => {
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN) }, { 'probe.json': probeConfig('probe-app') });
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 0, text(r));
  const value = recordedTmp(root, 'probe-app');
  assert.equal(fs.existsSync(value), false, `${value} is removed after the run`);
  await assertStopped(root, 'probe-app');
});

test('finds the ready line after about 3 MB of noise from the app and still passes in reasonable time', async () => {
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN, { noise: true }) }, { 'probe.json': probeConfig('probe-app') });
  const started = Date.now();
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 0, text(r).slice(-2000));
  assert.match(r.stdout, /^PASS /);
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
  await assertStopped(root, 'probe-app');
});

test('an app that floods stdout after its ready line does not stop the probe from passing', async () => {
  const root = appRoot({ 'probe-app': loginApp(CORRECT_LOGIN, { flood: true }) }, { 'probe.json': probeConfig('probe-app') });
  const started = Date.now();
  const r = runProbe(root, path.join(root, 'probe.json'));
  assert.equal(r.status, 0, `status ${r.status}: ${text(r).slice(-2000)}`);
  assert.match(r.stdout, /^PASS /);
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
  await assertStopped(root, 'probe-app');
});

// ---- 3. the gate step

const MATH = `'use strict';
function add(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers only');
  return a + b;
}
function isPositive(n) {
  return n > 0 && true;
}
module.exports = { add, isPositive };
`;
const GOOD_TEST = `const test = require('node:test');
const assert = require('node:assert/strict');
const { add, isPositive } = require('../src/math');
test('add', () => {
  assert.equal(add(1, 2), 3);
  assert.equal(add(-1, 1), 0);
  assert.throws(() => add('a', 1), TypeError);
  assert.throws(() => add(1, 'b'), TypeError);
});
test('isPositive', () => {
  assert.equal(isPositive(1), true);
  assert.equal(isPositive(0), false);
  assert.equal(isPositive(-1), false);
});
`;
const FAILING_TEST = `${GOOD_TEST}test('add is wrong on purpose', () => { assert.equal(add(2, 2), 5); });\n`;
const CONFIG = {
  testCommand: 'node --test "tests/*.test.js"',
  minTests: 2,
  srcDirs: ['src'],
  coverage: { minLines: 80, minFileLines: 50, exclude: [] },
  testQuality: { dirs: ['tests'], minAssertionsPerFile: 3 },
  mutation: { samples: 5, minKillRate: 0.75, copy: ['src', 'tests'], timeoutMs: 60000 },
};

// A product with unit tests, the apps in their own folders (outside srcDirs) and the probe files in acceptance/.
function gateProject({ apps = {}, probes = {}, tests = GOOD_TEST, config = {} } = {}) {
  const dir = appRoot(apps, probes);
  write(dir, 'src/math.js', MATH);
  write(dir, 'tests/math.test.js', tests);
  const listed = Object.keys(probes);
  write(dir, 'verify.config.json', { ...CONFIG, ...(listed.length > 0 ? { probes: listed } : {}), ...config });
  return dir;
}
const verify = (dir, ...args) => spawnSync('node', [VERIFY, ...args], { cwd: dir, encoding: 'utf8', env: cleanEnv, timeout: 180_000 });
const failureLines = (stdout) => {
  const at = stdout.lastIndexOf('VERIFY FAILED:');
  return at === -1 ? [] : stdout.slice(at).split('\n').slice(1).map((l) => /^ {2}- (.+)$/.exec(l)?.[1]).filter(Boolean);
};
const probeFailures = (stdout) => failureLines(stdout).filter((l) => l.startsWith('probes: '));

const RACY = 'acceptance/probes/racy-login.json';
const CORRECT = 'acceptance/probes/correct-login.json';

test('a product without probes prints probes: not configured in step 7 of 8 and passes as before', () => {
  const r = verify(gateProject());
  assert.equal(r.status, 0, text(r));
  assert.match(r.stdout, /\[6\/8\] user journeys in a browser\n[\s\S]*\[7\/8\] [^\n]+\n {2}probes: not configured\n[\s\S]*\[8\/8\] mutation spot-check/);
  assert.match(r.stdout, /VERIFY PASSED/);
});

test('passes the gate when every probe passes and reports the count', () => {
  const r = verify(gateProject({ apps: { 'correct-app': loginApp(CORRECT_LOGIN) }, probes: { [CORRECT]: probeConfig('correct-app') } }));
  assert.equal(r.status, 0, text(r));
  assert.match(r.stdout, /\[7\/8\] [^\n]+\n {2}probes: 1\/1 passing\n/);
  assert.match(r.stdout, /mutation: killed/, 'mutation still runs after the probes pass');
  assert.match(r.stdout, /VERIFY PASSED/);
});

test('fails the gate when a parallel burst gets more accepted requests than the limit allows, with the probe\'s message', () => {
  const dir = gateProject({
    apps: { 'correct-app': loginApp(CORRECT_LOGIN), 'racy-app': loginApp(RACY_LOGIN) },
    probes: { [CORRECT]: probeConfig('correct-app'), [RACY]: probeConfig('racy-app') },
  });
  const direct = runProbe(dir, path.join(dir, RACY));
  assert.equal(direct.status, 1, text(direct));
  const message = messagePattern(direct.stdout, 'FAIL ');

  const r = verify(dir);
  assert.equal(r.status, 1, text(r));
  assert.match(r.stdout, /^ {2}probes: 1\/2 passing$/m);
  const lines = probeFailures(r.stdout);
  assert.equal(lines.length, 1, `one failure line for the one failing probe: ${r.stdout}`);
  assert.match(lines[0], message);
  assert.match(r.stdout, /mutation: skipped until the checks above pass/);
});

test('fails the gate when a probe cannot run (exit 2), with the probe\'s ERROR text, never as a pass', () => {
  const dir = gateProject({ apps: { 'broken-app': EXIT_APP }, probes: { [CORRECT]: probeConfig('broken-app') } });
  const direct = runProbe(dir, path.join(dir, CORRECT));
  assert.equal(direct.status, 2, text(direct));
  const message = messagePattern(direct.stdout, 'ERROR ');

  const r = verify(dir);
  assert.equal(r.status, 1, text(r));
  assert.match(r.stdout, /^ {2}probes: 0\/1 passing$/m);
  assert.doesNotMatch(r.stdout, /VERIFY PASSED/);
  const lines = probeFailures(r.stdout);
  assert.equal(lines.length, 1, r.stdout);
  assert.match(lines[0], /could not run|cannot run/i);
  assert.match(lines[0], message);
});

// One gate run shared by the two tests below: only the probe hangs (its app never gets ready and its own start
// timeout is far longer than the gate's). The gate timeout leaves the normal steps (a tiny node --test run, about
// 0.3 s here) a 50x margin, so a slow machine cannot time them out instead. TMPDIR is a fresh folder, so every temp
// folder the gate or the probe makes for this run can be checked afterwards.
const GATE_TIMEOUT_MS = 15_000;
let hungRun = null;
function runHungProbe() {
  if (hungRun) return hungRun;
  const config = probeConfig('silent-app');
  const dir = gateProject({
    apps: { 'silent-app': SILENT_APP },
    probes: { [CORRECT]: { ...config, start: { ...config.start, timeoutMs: 600_000 } } },
    config: { timeoutMs: GATE_TIMEOUT_MS, replicates: 1 },
  });
  const tmpdir = tmp('probe-gate-tmpdir-');
  const started = Date.now();
  const r = spawnSync('node', [VERIFY], { cwd: dir, encoding: 'utf8', env: { ...cleanEnv, TMPDIR: tmpdir }, timeout: 180_000 });
  hungRun = { dir, tmpdir, r, ms: Date.now() - started };
  return hungRun;
}

test('fails the gate with a timeout when a probe runs longer than the gate timeout', () => {
  const { r, ms } = runHungProbe();
  assert.equal(r.status, 1, text(r));
  assert.match(r.stdout, /\[1\/8\] tests\n {2}2\/2 passing\n/, 'the normal steps finish well inside the gate timeout');
  const lines = probeFailures(r.stdout);
  assert.equal(lines.length, 1, r.stdout);
  assert.match(lines[0], /timed? ?out/i);
  assert.ok(ms < 120_000, `the gate does not wait for the probe's own start timeout (took ${ms} ms)`);
});

test('a probe killed by the gate timeout leaves no temp folder behind and its app is stopped', async () => {
  const { dir, tmpdir, r } = runHungProbe();
  assert.equal(r.status, 1, text(r));
  const value = recordedTmp(dir, 'silent-app');
  assert.equal(fs.existsSync(value), false, `the probe's $TMP ${value} is removed by the gate`);
  assert.deepEqual(fs.readdirSync(tmpdir), [], 'no temp folder made for this gate run remains');
  await assertStopped(dir, 'silent-app');
});

test('fails the gate naming a probe file that does not exist', () => {
  const dir = gateProject({ config: { probes: ['acceptance/probes/missing-throttle.json'] } });
  const r = verify(dir);
  assert.equal(r.status, 1, text(r));
  const lines = probeFailures(r.stdout);
  assert.equal(lines.length, 1, r.stdout);
  assert.match(lines[0], /acceptance\/probes\/missing-throttle\.json/);
});

test('skips the probes under --fast', () => {
  const dir = gateProject({ apps: { 'racy-app': loginApp(RACY_LOGIN) }, probes: { [RACY]: probeConfig('racy-app') } });
  const r = verify(dir, '--fast');
  assert.equal(r.status, 0, text(r));
  assert.match(r.stdout, /\[7\/8\] [^\n]+\n {2}probes: skipped \(--fast\)/);
  assert.deepEqual(probeFailures(r.stdout), []);
  assert.equal(fs.existsSync(path.join(dir, 'racy-app', 'pid.txt')), false, 'the app was never started');
});

test('skips the probes until the checks above pass', () => {
  const dir = gateProject({ apps: { 'racy-app': loginApp(RACY_LOGIN) }, probes: { [RACY]: probeConfig('racy-app') }, tests: FAILING_TEST });
  const r = verify(dir);
  assert.equal(r.status, 1, text(r));
  assert.match(r.stdout, /\[7\/8\] [^\n]+\n {2}probes: skipped until the checks above pass\n/);
  assert.deepEqual(probeFailures(r.stdout), [], 'a skipped probe adds no failure');
  assert.equal(fs.existsSync(path.join(dir, 'racy-app', 'pid.txt')), false, 'the app was never started');
});

// ---- 4. failure category

test('categorizes a probes failure line as probes, and lists probes among the categories', () => {
  assert.ok(CATEGORIES.includes('probes'));
  const failed = (...lines) => `[7/8] rate-limit probes\nVERIFY FAILED:\n${lines.map((l) => `  - ${l}`).join('\n')}\n`;
  assert.equal(categorizeFailure(failed('probes: login-throttle: 20 of 20 parallel requests accepted, limit 5')).category, 'probes');
  assert.equal(categorizeFailure(failed('probes: login-throttle could not run: app never printed its ready line')).category, 'probes');
  assert.deepEqual(categorizeFailure(failed('probes: a', 'mutation: b')).categories, ['probes', 'mutation']);
});
