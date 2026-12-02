#!/usr/bin/env node
'use strict';
// Rate-limit probe (#214): a rule such as "at most N login attempts" must hold when requests arrive at the same
// moment, not only one after another.
//
//   node probe-rate-limit.js <projectRoot> <probe.json> [--burst N] [--limit N] [--tmp <dir>]
//
// Starts the app from <projectRoot>, runs the setup requests in order, sends `burst.count` requests at once and
// passes only if at most `burst.limit` were accepted; an optional `after` request must then get its expected status.
// Exit 0 = pass (PASS line), 1 = the limit can be bypassed or the follow-up is wrong (FAIL line), 2 = the probe
// could not run (ERROR line), so a broken probe never looks like a pass or like a product bug.
//
// Probe config (JSON):
//   name     short label used in the messages, e.g. "login-throttle"
//   start    { command: ["node", "src/server.js"], env: {...}, readyPattern: "listening on (\\d+)", timeoutMs: 8000 }
//            the first capture group of readyPattern, when present, is the port; otherwise $PORT is used
//   setup    [ { method, path, json, headers, expectStatus } ]   run in order before the burst (optional)
//   burst    { request: { method, path, json, headers }, count: 30, limit: 5, acceptedStatus: [401], refusedStatus: [429] }
//   after    { request: { method, path, json, headers }, expectStatus: 429 }   (optional)
//   guidance one line added to the failure message (optional)
// Strings may use $PORT $TMP $USER $PASS $SECRET: fresh values per run, the same value everywhere in one run.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const USAGE = 'usage: node probe-rate-limit.js <projectRoot> <probe.json> [--burst N] [--limit N] [--tmp <dir>]';
const DEFAULT_START_TIMEOUT_MS = 8000;
const REQUEST_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2000;
const OUTPUT_KEEP = 64 * 1024;
const READY_TAIL = 4096;

// A problem that means the probe could not run (exit 2), as opposed to a product failure.
class CannotRun extends Error {}

function parseArgs(argv) {
  const [root, config, ...rest] = argv;
  if (!root || !config) throw new CannotRun(USAGE);
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, raw] = [rest[i], rest[i + 1]];
    if (flag === '--tmp' && raw) { options.tmpBase = path.resolve(raw); continue; }
    const key = { '--burst': 'count', '--limit': 'limit' }[flag];
    const value = Number(raw);
    if (!key || !Number.isInteger(value) || value < 0) throw new CannotRun(`bad argument near ${flag} (${USAGE})`);
    options[key] = value;
  }
  return { root: path.resolve(root), configFile: path.resolve(config), options };
}

function readConfig(file) {
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    throw new CannotRun(`the probe config ${file} is not readable JSON (${err.message})`);
  }
  const problem = configProblem(config);
  if (problem) throw new CannotRun(`the probe config ${file} ${problem}`);
  return config;
}

const isStatusList = (v) => Array.isArray(v) && v.every(Number.isInteger);
const isRequest = (r) => r !== null && typeof r === 'object' && typeof r.path === 'string';

function configProblem(c) {
  if (c === null || typeof c !== 'object') return 'is not an object';
  const { start, burst, setup = [], after } = c;
  if (!Array.isArray(start?.command) || start.command.length === 0 || !start.command.every((a) => typeof a === 'string')) return 'needs start.command (array of strings)';
  if (!Array.isArray(setup) || !setup.every(isRequest)) return 'has a setup entry without a path';
  if (!isRequest(burst?.request)) return 'needs burst.request with a path';
  if (!Number.isInteger(burst.count) || burst.count < 1) return 'needs burst.count (integer >= 1)';
  if (!Number.isInteger(burst.limit) || burst.limit < 0) return 'needs burst.limit (integer >= 0)';
  if (!isStatusList(burst.acceptedStatus) || burst.acceptedStatus.length === 0) return 'needs burst.acceptedStatus (array of status codes)';
  if (burst.refusedStatus !== undefined && !isStatusList(burst.refusedStatus)) return 'has a burst.refusedStatus that is not an array of status codes';
  if (after !== undefined && (!isRequest(after.request) || !Number.isInteger(after.expectStatus))) return 'needs after.request and after.expectStatus when after is set';
  return null;
}

function makeVars(tmp, port) {
  return {
    PORT: String(port),
    TMP: tmp,
    USER: `probe${crypto.randomBytes(3).toString('hex')}`,
    PASS: crypto.randomBytes(12).toString('hex'),
    SECRET: crypto.randomBytes(16).toString('hex'),
  };
}

function fill(value, vars) {
  if (typeof value === 'string') return value.replace(/\$([A-Z]+)/g, (m, k) => (Object.hasOwn(vars, k) ? vars[k] : m));
  if (Array.isArray(value)) return value.map((v) => fill(v, vars));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars)]));
  return value;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const lastLine = (text) => text.trim().split('\n').pop().slice(0, 300);

// Watches a noisy app's output without holding all of it: only new data is scanned for the ready line (with a short
// tail so a line split across chunks is still found), scanning stops once it is found, and only the last
// OUTPUT_KEEP characters are kept for messages.
function outputWatch(pattern, onReady) {
  let kept = '';
  let carry = '';
  let found = false;
  return {
    add(chunk, scan) {
      kept = (kept + chunk).slice(-OUTPUT_KEEP);
      if (!scan || found) return;
      const text = carry + chunk;
      const m = pattern.exec(text);
      if (m) { found = true; onReady(m); } else carry = text.slice(-READY_TAIL);
    },
    text: () => kept,
  };
}

// Starts the app and resolves with its port once readyPattern appears on stdout.
function startApp(root, start, vars) {
  const [command, ...args] = fill(start.command, vars);
  const env = { ...process.env, ...fill(start.env ?? {}, vars) };
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const timeoutMs = start.timeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const ready = new Promise((resolve, reject) => {
    const pattern = new RegExp(start.readyPattern ?? 'listening on (\\d+)');
    const timer = setTimeout(() => reject(new CannotRun(`the app did not print its ready line within ${timeoutMs} ms`)), timeoutMs);
    const out = outputWatch(pattern, (m) => { clearTimeout(timer); resolve(m[1] ?? vars.PORT); });
    child.stdout.setEncoding('utf8').on('data', (d) => out.add(d, true));
    child.stderr.setEncoding('utf8').on('data', (d) => out.add(d, false));
    child.on('error', (err) => { clearTimeout(timer); reject(new CannotRun(`the app could not be started (${err.code ?? err.message})`)); });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new CannotRun(`the app exited (${signal ?? `code ${code}`}) before it was ready${out.text().trim() ? `: ${lastLine(out.text())}` : ''}`));
    });
  });
  return { child, ready };
}

// SIGTERM, then SIGKILL after the grace period; resolves once the app is gone.
function stopApp(child) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

function sender(port, vars) {
  return async (request) => {
    const r = fill(request, vars);
    const res = await fetch(`http://127.0.0.1:${port}${r.path}`, {
      method: r.method ?? 'POST',
      headers: { 'content-type': 'application/json', ...r.headers },
      body: r.json === undefined ? undefined : JSON.stringify(r.json),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch((err) => { throw new CannotRun(`${r.method ?? 'POST'} ${r.path} got no answer (${err.cause?.code ?? err.message})`); });
    await res.arrayBuffer();
    return res.status;
  };
}

async function runSetup(send, setup) {
  for (const step of setup) {
    const status = await send(step);
    if (step.expectStatus !== undefined && status !== step.expectStatus) {
      throw new CannotRun(`setup ${step.method ?? 'POST'} ${step.path} got ${status}, expected ${step.expectStatus}`);
    }
  }
}

// Sends the burst all at once and judges it; returns the problems found (empty = pass) and the counts.
async function runBurst(send, burst, count, limit) {
  const statuses = await Promise.all(Array.from({ length: count }, () => send(burst.request)));
  const accepted = statuses.filter((s) => burst.acceptedStatus.includes(s)).length;
  const refusedStatus = burst.refusedStatus ?? [];
  const refused = statuses.filter((s) => refusedStatus.includes(s)).length;
  const other = [...new Set(statuses.filter((s) => !burst.acceptedStatus.includes(s) && !refusedStatus.includes(s)))];
  const problems = [];
  if (accepted > limit) problems.push(`${accepted} of ${count} parallel requests were accepted, at most ${limit} may be (the rest must be refused)`);
  if (other.length > 0) problems.push(`${count - accepted - refused} answer(s) were neither accepted (${burst.acceptedStatus}) nor refused (${refusedStatus}): ${other}`);
  return { problems, accepted, refused };
}

async function probe(root, config, options, tmp) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new CannotRun(`the project folder ${root} does not exist`);
  const vars = makeVars(tmp, await freePort());
  const { child, ready } = startApp(root, config.start, vars);
  try {
    const send = sender(await ready, vars);
    await runSetup(send, config.setup ?? []);
    const count = options.count ?? config.burst.count;
    const limit = options.limit ?? config.burst.limit;
    const { problems, accepted, refused } = await runBurst(send, config.burst, count, limit);
    let follow = '';
    if (config.after) {
      const status = await send(config.after.request);
      follow = `, follow-up ${status}`;
      if (status !== config.after.expectStatus) problems.push(`the follow-up request got ${status}, expected ${config.after.expectStatus}`);
    }
    return { problems, summary: `${count} parallel requests (accepted ${accepted}, refused ${refused}${follow})` };
  } finally {
    await stopApp(child);
  }
}

function report(label, guidance, { problems, summary }) {
  if (problems.length === 0) {
    console.log(`PASS ${label} holds under ${summary}`);
    return 0;
  }
  console.log(`FAIL ${label} can be bypassed with parallel requests: ${problems.join('; ')}`);
  console.log(`Observed: ${summary}. The limit must hold when requests arrive at the same time, not only one after another.${guidance ? ` ${guidance}` : ''}`);
  return 1;
}

// With --tmp the caller owns the base folder (the gate removes it, also after killing the probe on a timeout), so
// $TMP is made inside it and left for the caller; without it the probe makes and removes its own folder.
function makeTmp(tmpBase) {
  if (!tmpBase) return { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'probe-rate-limit-')), owned: true };
  if (!fs.statSync(tmpBase, { throwIfNoEntry: false })?.isDirectory()) throw new CannotRun(`the --tmp folder ${tmpBase} does not exist`);
  return { dir: fs.mkdtempSync(path.join(tmpBase, 'probe-')), owned: false };
}

async function main(argv) {
  let label = 'rate limit';
  let tmp = null;
  try {
    const { root, configFile, options } = parseArgs(argv);
    tmp = makeTmp(options.tmpBase);
    const config = readConfig(configFile);
    label = typeof config.name === 'string' && config.name ? config.name : label;
    return report(label, config.guidance, await probe(root, config, options, tmp.dir));
  } catch (err) {
    console.log(`ERROR ${label}: ${err instanceof CannotRun ? err.message : `unexpected error (${err.message})`}`);
    return 2;
  } finally {
    if (tmp?.owned) fs.rmSync(tmp.dir, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
  console.log(`ERROR rate limit: unexpected error (${err.message})`);
  process.exit(2);
});
