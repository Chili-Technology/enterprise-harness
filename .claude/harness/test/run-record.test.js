'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const trace = require('../lib/trace');
const { saveRunRecord, sanitizeRecord } = require('../lib/run-record');
const { buildEscapes, MIN_FOR_PERCENT } = require('../lib/escapes');
const { fetchMergedPullRequests, fetchDefaultBranchCommits } = require('../lib/gh-issues');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const BIN = path.join(__dirname, '..', 'bin', 'run-record.js');
const KPI_BIN = path.join(__dirname, '..', 'bin', 'agents-kpi.js');
const { NODE_TEST_CONTEXT, ...env } = process.env;
const DAY = 86400000;
const iso = (d) => new Date(Date.UTC(2026, 10, d)).toISOString();

// A planted secret of each kind the trace code can see, built at run time so this file holds none.
const GH = `ghp_${'a1B2c3D4'.repeat(5)}`;
const AWS = `AKIA${'Q'.repeat(16)}`;
const UNQUOTED = `DB_PASSWORD=${'hunter2'.repeat(3)}`;
const BEARER = `Authorization: Bearer ${'z9Y8x7W6'.repeat(4)}`;
const URLCRED = `https://deploy:${'s3cr3tpw'.repeat(2)}@git.example.test/x.git`;

function projectWithTrace(cmds) {
  const dir = tmp('rr-proj-');
  cmds.forEach((command, i) => trace.logToolEvent(dir, { session_id: 's1', tool_name: 'Bash', tool_input: { command } }, 1000 + i));
  trace.logToolEvent(dir, { session_id: 's1', tool_name: 'Agent', tool_input: { subagent_type: 'tdd-guide', description: `[phase:build] ${GH}`, model: 'opus' }, tool_response: { totalTokens: 10 } }, 2000);
  return dir;
}
const tree = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath ?? e.path, e.name));

test('a planted secret in a trace does not reach any committed run-record file', () => {
  const dir = projectWithTrace([`curl -H "${BEARER}" x`, `export ${UNQUOTED}`, `git clone ${URLCRED}`, `echo ${AWS}`, `echo ${GH}`, 'ls']);
  const out = saveRunRecord({ projectDir: dir, slug: 'demo', runId: 'run-1', kpi: { totals: { runs: 1 } } });
  const files = tree(path.join(dir, 'docs/product/demo/runs/run-1'));
  assert.ok(files.length >= 2);
  const all = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  for (const secret of [GH, AWS, 'hunter2hunter2', 'z9Y8x7W6z9Y8', 's3cr3tpws3cr3tpw']) assert.ok(!all.includes(secret), `leaked: ${secret.slice(0, 6)}`);
  assert.ok(all.includes('[redacted'), 'the harmless call stays, the secret ones are replaced');
  assert.ok(all.includes('"ls"'));
  assert.equal(out.dir, path.join('docs', 'product', 'demo', 'runs', 'run-1'));
});

test('a secret stored in an old trace file, in any string field, is removed', () => {
  const dir = tmp('rr-old-');
  fs.mkdirSync(path.join(dir, '.harness/traces'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.harness/traces/old.jsonl'), `${JSON.stringify({ type: 'blocked', ts: 1, tool: 'Bash', summary: 'x', reason: `leak ${GH}`, extra: { deep: [AWS] } })}\n`);
  saveRunRecord({ projectDir: dir, slug: 's', runId: 'r', kpi: { note: GH } });
  const all = tree(path.join(dir, 'docs/product/s/runs/r')).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!all.includes(GH) && !all.includes(AWS));
});

test('the KPI file the record writes is the one handed in, with the escapes block', () => {
  const dir = projectWithTrace(['ls']);
  saveRunRecord({ projectDir: dir, slug: 's', runId: 'r', kpi: { totals: { runs: 3 }, escapes: { counts: { mergedPrs: 2 } } } });
  const kpi = JSON.parse(fs.readFileSync(path.join(dir, 'docs/product/s/runs/r/kpi.json'), 'utf8'));
  assert.equal(kpi.totals.runs, 3);
  assert.equal(kpi.escapes.counts.mergedPrs, 2);
});

test('slug and run id cannot leave docs/product', () => {
  const dir = projectWithTrace(['ls']);
  for (const [slug, runId] of [['..', 'r'], ['s', '../../x'], ['a/b', 'r'], ['s', ''], ['', 'r'], ['s', '.hidden']]) {
    assert.throws(() => saveRunRecord({ projectDir: dir, slug, runId, kpi: {} }), /slug|run id/i, `${slug}|${runId}`);
  }
});

test('an existing run record is not overwritten', () => {
  const dir = projectWithTrace(['ls']);
  saveRunRecord({ projectDir: dir, slug: 's', runId: 'r', kpi: {} });
  assert.throws(() => saveRunRecord({ projectDir: dir, slug: 's', runId: 'r', kpi: {} }), /already exists/);
});

test('sanitizeRecord caps long strings and keeps numbers', () => {
  const r = sanitizeRecord({ type: 'tool', ts: 5, summary: 'a'.repeat(500), ok: true });
  assert.equal(r.ts, 5);
  assert.ok(r.summary.length <= 201);
});

// ---- escaped defects

const prs = [
  { number: 10, title: 'feat: clean', merged_at: iso(1), body: 'Plain.' },
  { number: 11, title: 'feat: bad', merged_at: iso(2), body: 'Plain.' },
  { number: 12, title: 'fix: repair of 10', merged_at: iso(5), body: 'What\n\nRepairs #10\n' },
  { number: 13, title: 'not merged', merged_at: null, body: 'Repairs #10' },
  { number: 14, title: 'feat: late', merged_at: iso(8), body: 'Repairs #99' },
];
const commits = [
  { sha: 'aaa111', date: iso(4), message: 'Revert "feat: bad (#11)"\n\nThis reverts commit abc.' },
  { sha: 'bbb222', date: iso(6), message: 'Revert "something unrelated (#500)"' },
  { sha: 'ccc333', date: iso(7), message: 'feat: new thing (#12)' },
];

test('one revert, one repair and one clean PR give the expected rows and totals', () => {
  const e = buildEscapes({ pullRequests: prs, commits });
  const row = (n) => e.rows.find((r) => r.number === n);
  assert.deepEqual(row(10), { number: 10, title: 'feat: clean', mergedAt: iso(1), reverted: false, repaired: 1, daysToFirst: 4 });
  assert.deepEqual(row(11), { number: 11, title: 'feat: bad', mergedAt: iso(2), reverted: true, repaired: 0, daysToFirst: 2 });
  assert.equal(row(12).reverted, false);
  assert.equal(row(12).repaired, 0);
  assert.equal(row(12).daysToFirst, null);
  assert.equal(row(13), undefined, 'an unmerged PR is not a row');
  assert.equal(row(14).repaired, 0, 'Repairs naming a PR that is not merged in the list counts for nothing');
  assert.deepEqual(e.counts, { mergedPrs: 4, reverts: 1, revertedPrs: 1, repairs: 1, repairedPrs: 1 });
});

test('the revert of a PR that is not in the list is ignored, not counted', () => {
  const e = buildEscapes({ pullRequests: prs, commits });
  assert.equal(e.counts.reverts, 1);
});

test('a repair must name an EARLIER merged PR, not itself or a later one', () => {
  const list = [
    { number: 1, title: 'a', merged_at: iso(1), body: 'Repairs #1\nRepairs #2' },
    { number: 2, title: 'b', merged_at: iso(2), body: '' },
  ];
  const e = buildEscapes({ pullRequests: list, commits: [] });
  assert.equal(e.counts.repairs, 0);
});

test('Repairs must be a whole line: prose and code mentions do not count', () => {
  const list = [
    { number: 1, title: 'a', merged_at: iso(1), body: '' },
    { number: 2, title: 'b', merged_at: iso(2), body: 'This Repairs #1 in a sentence.\n`Repairs #1`' },
    { number: 3, title: 'c', merged_at: iso(3), body: 'Repairs #1' },
  ];
  const e = buildEscapes({ pullRequests: list, commits: [] });
  assert.equal(e.counts.repairs, 1);
  assert.equal(e.rows[0].repaired, 1);
});

test('two repairs of one PR count twice and days run to the first event', () => {
  const list = [
    { number: 1, title: 'a', merged_at: iso(1), body: '' },
    { number: 2, title: 'b', merged_at: iso(4), body: 'Repairs #1' },
    { number: 3, title: 'c', merged_at: iso(9), body: 'Repairs #1' },
  ];
  const e = buildEscapes({ pullRequests: list, commits: [{ sha: 'x', date: iso(2), message: 'Revert "a (#1)"' }] });
  assert.equal(e.rows[0].repaired, 2);
  assert.equal(e.rows[0].reverted, true);
  assert.equal(e.rows[0].daysToFirst, 1);
  assert.equal(e.counts.repairs, 2);
  assert.equal(e.counts.repairedPrs, 1);
});

test('below 30 merged PRs the report has counts and no percentage', () => {
  const e = buildEscapes({ pullRequests: prs, commits });
  assert.equal(e.percentages, null);
  assert.match(e.note, /below 30/);
  assert.ok(!JSON.stringify(e).includes('%'));
});

test('at 30 merged PRs or more percentages appear, with n', () => {
  const many = Array.from({ length: MIN_FOR_PERCENT }, (_, i) => ({ number: i + 1, title: `p${i}`, merged_at: iso(1), body: '' }));
  const e = buildEscapes({ pullRequests: many, commits: [{ sha: 'r', date: iso(2), message: 'Revert "p0 (#1)"' }] });
  assert.equal(e.counts.mergedPrs, 30);
  assert.deepEqual(e.percentages, { reverted: 100 / 30, repaired: 0 });
});

test('the window is reported', () => {
  const e = buildEscapes({ pullRequests: prs, commits });
  assert.deepEqual(e.window, { from: iso(1), to: iso(8) });
  const none = buildEscapes({ pullRequests: [], commits: [] });
  assert.deepEqual(none.window, { from: null, to: null });
  assert.equal(none.counts.mergedPrs, 0);
});

test('since and until narrow the PR window', () => {
  const e = buildEscapes({ pullRequests: prs, commits, since: iso(2), until: iso(5) });
  assert.deepEqual(e.rows.map((r) => r.number), [11, 12]);
});

// ---- GitHub fetch + saved JSON

const fakeRun = (answers) => (args) => {
  const ep = args[args.length - 1];
  const key = Object.keys(answers).find((k) => ep.includes(k));
  return { status: 0, stdout: JSON.stringify([answers[key]]), stderr: '' };
};

test('fetchMergedPullRequests keeps merged PRs only and the commits come in the saved shape', () => {
  const run = fakeRun({
    '/pulls': [{ number: 1, title: 't', body: 'b', merged_at: iso(1), state: 'closed' }, { number: 2, title: 'u', body: '', merged_at: null, state: 'closed' }],
    '/commits': [{ sha: 's1', commit: { message: 'Revert "t (#1)"', committer: { date: iso(2) } } }],
  });
  assert.deepEqual(fetchMergedPullRequests(run, 'o/r').map((p) => p.number), [1]);
  assert.deepEqual(fetchDefaultBranchCommits(run, 'o/r'), [{ sha: 's1', date: iso(2), message: 'Revert "t (#1)"' }]);
});

test('the CLI reads a saved PR list when asked', () => {
  const dir = tmp('rr-cli-');
  const file = path.join(dir, 'prs.json');
  fs.writeFileSync(file, JSON.stringify({ pullRequests: prs, commits }));
  const r = spawnSync('node', [KPI_BIN, '--pr-json', file], { encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(r.status, 0, r.stderr);
  const kpi = JSON.parse(r.stdout);
  assert.equal(kpi.escapes.counts.mergedPrs, 4);
  assert.equal(kpi.escapes.source, 'saved copy');
});

test('without gh or a saved copy the KPI says the counts are unavailable instead of zero', () => {
  const dir = tmp('rr-nogh-');
  const r2 = spawnSync(process.execPath, [KPI_BIN, '--escapes', '--repo', 'o/r'], { encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: dir, PATH: '/nonexistent' } });
  assert.equal(r2.status, 0, r2.stderr);
  const kpi = JSON.parse(r2.stdout);
  assert.ok(kpi.escapes.unavailable, 'says why');
  assert.equal(kpi.escapes.counts, undefined);
});

test('run-record CLI writes the record from a saved PR list', () => {
  const dir = projectWithTrace(['ls']);
  const file = path.join(dir, 'prs.json');
  fs.writeFileSync(file, JSON.stringify({ pullRequests: prs, commits }));
  const r = spawnSync(process.execPath, [BIN, '--slug', 'demo', '--run-id', 'run-7', '--pr-json', file], { encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(r.status, 0, r.stderr);
  const kpi = JSON.parse(fs.readFileSync(path.join(dir, 'docs/product/demo/runs/run-7/kpi.json'), 'utf8'));
  assert.equal(kpi.escapes.counts.reverts, 1);
  assert.equal(fs.readdirSync(path.join(dir, 'docs/product/demo/runs/run-7/traces')).length, 1);
});

test('run-record CLI refuses without a slug or run id', () => {
  const r = spawnSync(process.execPath, [BIN], { encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: tmp('rr-x-') } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--slug/);
});

test('a squash-merged revert from the Revert button is counted against the reverted PR, not the revert PR', () => {
  const list = [{ number: 11, title: 'feat: bad', merged_at: iso(1), body: '' }, { number: 15, title: 'Revert "feat: bad"', merged_at: iso(3), body: 'Reverts o/r#11' }];
  const e = buildEscapes({ pullRequests: list, commits: [{ sha: 'x', date: iso(3), message: 'Revert "feat: bad" (#15)\n\nReverts o/r#11' }] });
  assert.deepEqual(e.rows.map((r) => [r.number, r.reverted]), [[11, true], [15, false]]);
});

test('a revert of a revert is not a revert, and a revert dated before the merge is ignored', () => {
  const list = [{ number: 1, title: 'a', merged_at: iso(5), body: '' }];
  const e = buildEscapes({ pullRequests: list, commits: [{ sha: 'x', date: iso(6), message: 'Revert "Revert "a (#1)""' }, { sha: 'y', date: iso(2), message: 'Revert "a (#1)"' }] });
  assert.equal(e.counts.reverts, 0);
});

test('a revert whose only number is not in the list counts for nothing', () => {
  const e = buildEscapes({ pullRequests: [{ number: 1, title: 'a', merged_at: iso(1), body: '' }], commits: [{ sha: 'x', date: iso(2), message: 'Revert "z (#500)"' }] });
  assert.equal(e.counts.reverts, 0);
});

test('until limits which PRs are counted; a revert or repair after it still counts for them', () => {
  const list = [{ number: 1, title: 'a', merged_at: iso(1), body: '' }, { number: 2, title: 'b', merged_at: iso(9), body: 'Repairs #1' }];
  const e = buildEscapes({ pullRequests: list, commits: [{ sha: 'x', date: iso(5), message: 'Revert "a (#1)"' }], until: iso(2) });
  assert.deepEqual(e.rows.map((r) => [r.number, r.reverted, r.repaired]), [[1, true, 1]]);
});

test('the allow-secret marker does not let a secret into a run record', () => {
  const dir = tmp('rr-mark-');
  trace.logToolEvent(dir, { session_id: 's', tool_name: 'Bash', tool_input: { command: `echo ${GH} # harness:allow-secret` } }, 1);
  saveRunRecord({ projectDir: dir, slug: 's', runId: 'r', kpi: { note: `${AWS} harness:allow-secret` } });
  const all = tree(path.join(dir, 'docs/product/s/runs/r')).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!all.includes(GH) && !all.includes(AWS));
});

test('an unreadable saved PR list gives unavailable, not zero', () => {
  const r = require('../lib/escapes').loadEscapes({ prJson: '/nonexistent/x.json' });
  assert.ok(r.unavailable);
  assert.equal(r.counts, undefined);
});

test('the gh runner accepts large answers', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'gh-issues.js'), 'utf8');
  assert.match(src, /ghRunner = .*maxBuffer/);
});

test('more secret shapes are removed: quoted JSON keys, flags, headers, vendor tokens, long keys', () => {
  const samples = [
    'echo \'{"password":"CorrectHorseBattery9"}\' > cfg.json', 'curl -u admin:S3cretPassw0rd x', 'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'mysql --password S3cret1', `use key sk_live_${'51Habc'.repeat(4)}`, `github_pat_${'A1b2'.repeat(10)}`, `AIza${'Xy1_'.repeat(10)}`,
    'password: hunter2', `jwt eyJhbGciOiJIUzI1NiJ9.${'abc'.repeat(8)}`, '-----BEGIN ENCRYPTED PRIVATE KEY-----', `k ${'aB3'.repeat(10)}`,
  ];
  for (const text of samples) assert.equal(sanitizeRecord({ type: 'agent', task: text }).task, '[redacted: possible secret]', text);
});

test('a Bash command keeps only its name in the committed record', () => {
  const r = sanitizeRecord({ type: 'tool', tool: 'Bash', summary: 'git push origin main', sig: 'abc' });
  assert.equal(r.summary, 'git');
  assert.equal(r.sig, 'abc');
});

test('the allow-secret marker with a vendor token is still removed', () => {
  const text = `sk_live_${'51Habc'.repeat(4)} harness:allow-secret`;
  assert.equal(sanitizeRecord({ task: text }).task, '[redacted: possible secret]');
});

test('trace file names do not come from the session id', () => {
  const dir = tmp('rr-name-');
  trace.logStop(dir, { session_id: GH }, 1);
  const out = saveRunRecord({ projectDir: dir, slug: 's', runId: 'r', kpi: {} });
  assert.ok(out.files.every((f) => !f.includes('ghp_')));
});

test('a symlinked product folder cannot carry the write outside the project', () => {
  const dir = tmp('rr-link-');
  const outside = tmp('rr-outside-');
  fs.mkdirSync(path.join(dir, 'docs/product'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'docs/product/evil'));
  assert.throws(() => saveRunRecord({ projectDir: dir, slug: 'evil', runId: 'r', kpi: {} }), /symlink/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a malformed saved PR list and a bad --repo give unavailable, not a crash', () => {
  const dir = tmp('rr-bad-');
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, JSON.stringify({ pullRequests: [null] }));
  const { loadEscapes } = require('../lib/escapes');
  assert.ok(loadEscapes({ prJson: file }).unavailable);
  assert.match(loadEscapes({ live: true, repo: 'o/r/../../x' }).unavailable, /invalid --repo/);
});

test('sessions-since leaves out older sessions from the trace files and the KPI', () => {
  const dir = tmp('rr-since-');
  trace.logToolEvent(dir, { session_id: 'old', tool_name: 'Agent', tool_input: { subagent_type: 'a' }, tool_response: { totalTokens: 5 } }, 1000);
  trace.logToolEvent(dir, { session_id: 'new', tool_name: 'Agent', tool_input: { subagent_type: 'b' }, tool_response: { totalTokens: 7 } }, 5000);
  const kpi = require('../lib/agents-kpi').buildKpi(dir, path.join(dir, 'agents'), { sessionsSince: 3000 });
  assert.equal(kpi.totals.runs, 1);
  const out = saveRunRecord({ projectDir: dir, slug: 's', runId: 'r', kpi, sessionsSince: 3000 });
  assert.equal(out.files.filter((f) => f.startsWith('traces')).length, 1);
  const r = spawnSync(process.execPath, [BIN, '--slug', 's', '--run-id', 'r2', '--sessions-since', 'nope', '--pr-json', '/x'], { encoding: 'utf8', env: { ...env, CLAUDE_PROJECT_DIR: dir } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sessions-since/);
});
