'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { categorizeFailure } = require('../lib/failure-category');
const { decideStop } = require('../lib/stop-loop');
const trace = require('../lib/trace');
const { buildReport, renderMarkdown } = require('../lib/report');

const HOOKS = path.join(__dirname, '..', 'hooks');
const CLI = path.join(__dirname, '..', 'bin', 'harness.js');
const failed = (...lines) => `[1/8] tests\nVERIFY FAILED:\n${lines.map((l) => `  - ${l}`).join('\n')}\n`;
const project = () => fs.mkdtempSync(path.join(os.tmpdir(), 'harness-cat-'));

test('names the verify step behind each failure line', () => {
  const cases = [
    ['type check failed: `npx tsc --noEmit` exited non-zero (output tail above)', 'typecheck'],
    ['tests failed (2 failing)', 'tests'],
    ['tests timed out after 1000 ms', 'tests'],
    ['3 skipped and 0 todo test(s): skipping is not passing', 'tests'],
    ['coverage: total 40% is below the 80% floor', 'coverage'],
    ['holdout: 1 of 4 hidden acceptance test(s) fail. x', 'holdout'],
    ['journeys: 1 browser journey test(s) fail; the product does not work for a user yet', 'journeys'],
    ['mutation: baseline run of the unmutated copy failed', 'mutation'],
    ['a.test.js never references the source (src); it cannot test it', 'test-quality'],
    ['something the gate never printed before', 'other'],
  ];
  for (const [line, category] of cases) assert.equal(categorizeFailure(failed(line)).category, category, line);
});

test('the first failing step is the category and every distinct step is listed', () => {
  const r = categorizeFailure(failed('coverage: total 40% is below the 80% floor', 'tests failed (1 failing)', 'coverage: a.js is 10%'));
  assert.equal(r.category, 'coverage');
  assert.deepEqual(r.categories, ['coverage', 'tests']);
});

test('only the last VERIFY FAILED block counts', () => {
  const out = `${failed('tests failed (1 failing)')}\nretry\n${failed('mutation: survivors')}`;
  assert.equal(categorizeFailure(out).category, 'mutation');
});

test('output without a gate report is a timeout, a pipeline phase or other', () => {
  assert.equal(categorizeFailure('boom', { timedOut: true }).category, 'timeout');
  assert.equal(categorizeFailure('phase design incomplete', { pipeline: true }).category, 'pipeline');
  assert.equal(categorizeFailure('boom').category, 'other');
  assert.equal(categorizeFailure(undefined).category, 'other');
});

test('a failing stop records the category in the run history', () => {
  const state = { active: true, iteration: 0, maxIterations: 5, stallLimit: 3, lastSignature: null, stallCount: 0, status: 'running', history: [], verifyCommand: 'node verify.js' };
  const d = decideStop(state, { pass: false, output: failed('coverage: total 40% is below the 80% floor'), timedOut: false });
  assert.equal(d.nextState.history[0].category, 'coverage');
});

test('the stop hook writes one verify-fail record per failing run, with category and duration', () => {
  const dir = project();
  const verify = `printf 'VERIFY FAILED:\\n  - tests failed (1 failing)\\n'; exit 1`;
  spawnSync('node', [CLI, 'init', '--verify', verify], { encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  const r = spawnSync('node', [path.join(HOOKS, 'stop.js')], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  assert.equal(JSON.parse(r.stdout).decision, 'block');
  const [session] = trace.readSessions(dir);
  const rec = session.events.find((e) => e.type === 'verify-fail');
  assert.equal(rec.category, 'tests');
  assert.equal(rec.iteration, 1);
  assert.ok(rec.durationMs >= 0);
  assert.ok(!JSON.stringify(rec).includes('failing'), 'no verify output is stored');
});

test('report shows failure categories with count, share and time, and says so when there is no data', () => {
  const none = project();
  trace.logStop(none, { session_id: 's' });
  assert.match(renderMarkdown(buildReport(none)), /## Verify failures by category\n\nNo data/);

  const dir = project();
  const log = (category, durationMs) => trace.logVerifyFailure(dir, { session_id: 's' }, { iteration: 1, category, categories: [category], durationMs });
  log('typecheck', 20_000); log('typecheck', 40_000); log('tests', 90_000); log('mutation', undefined);
  const report = buildReport(dir);
  assert.equal(report.verifyFailures.total, 4);
  assert.deepEqual(report.verifyFailures.categories.map((c) => [c.category, c.count]), [['typecheck', 2], ['tests', 1], ['mutation', 1]]);
  const md = renderMarkdown(report);
  assert.match(md, /\| typecheck \| 2 \| 50% \| 1m \|/);
  assert.match(md, /\| mutation \| 1 \| 25% \| n\/a \|/);
});
