'use strict';
// A stricter "definition of done" than "tests exit 0":
//   1. tests pass, none skipped/todo, at least minTests ran
//   2. line coverage of the SOURCE files (all processes, V8) meets a total and a per-file floor
//   3. the agent's own tests are not placeholders (reference src, real assertions)
//   4. hidden holdout tests pass (optional)
//   5. user journeys pass in a browser, one passing test per journey id in ux.md (optional)
//   6. rate-limit probes: a parallel burst must not get more accepted requests than the limit allows (optional)
//   7. mutation spot-check: flipping one operator in src must make the suite fail
// TypeScript (.ts/.mts/.cts) is supported through Node's native type stripping; an optional type-check command
// (typecheck.command) is a separate step, because stripping does not check types.
// Config lives in verify.config.json; protect it (and this file) so the agent cannot weaken the gate.
// With "adapter": "junit" the test steps (1, replicates, holdout, journeys) are judged from a JUnit report and
// the runner's own summary instead of node:test output (lib/reports/, ADR-0003). Coverage then comes from the
// runner's lcov when the runner can write one (#58), and mutation from Stryker's mutation-testing-elements report
// when mutation.command is set (lib/reports/mutation-run.js, #59); test quality is reported as not checked.
// "adapter": "vitest-stryker" is a preset on that path (#60): Vitest, Stryker on the vitest runner, Playwright
// journeys and a required type check, with test quality on (the JS checker reads .tsx tests), so nothing is missing.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runVerify } = require('./verify');
const { tailOutput } = require('./stop-loop');
const { parseTestSummary, extractFailures } = require('./summary');
const { lineCoverage, collectCoverage } = require('./v8-coverage');
const { analyzeTestFile } = require('./test-quality');
const { listMutations, applyMutation, selectMutations } = require('./mutate');
const { TS_FILE, DECLARATION_FILE, stripTypes } = require('./typescript');
const { makeTemp, removeTemp, cleanupTempDirs } = require('./temp-dirs');
const { RUNNERS, shellQuote } = require('./reports/runners');
const { runReported, counts, formatFailures, passedNames } = require('./reports/test-run');
const { indexLcov, fileCoverage, coverageHints, isBlankSource, countLines } = require('./reports/lcov');
const { checkReportMutation } = require('./reports/mutation-run');

const SOURCE_FILE = /\.[cm]?[jt]s$/; // .tsx/.jsx are not supported: Node's type stripping does not handle JSX
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]s$/;
const JSX_SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const JSX_TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;

// .tsx/.jsx count only when the runner compiles JSX and declares it (#58); the node path keeps its patterns.
const filePatterns = (config) => (config.adapter !== 'node' && RUNNERS[config.runner]?.jsx
  ? { source: JSX_SOURCE_FILE, test: JSX_TEST_FILE }
  : { source: SOURCE_FILE, test: TEST_FILE });
const lcovCoverage = (config) => config.adapter !== 'node' && typeof RUNNERS[config.runner]?.coverage === 'function';

// What "adapter": "vitest-stryker" fills in (the spike, #56): tsc runs once as the required type check, and
// Stryker's TypeScript checker stays off by default (+68% mutation time); a project may opt in with checkers.
const PRESET_NAME = 'vitest-stryker';
const VITEST_STRYKER = Object.freeze({
  testCommand: 'npx vitest run',
  typecheck: 'npx tsc --noEmit -p tsconfig.json',
  mutation: { command: 'npx stryker run', testRunner: 'vitest', checkers: [] },
});

// Commands that succeed without checking anything; refused as the preset's required type check.
const NO_OP_COMMANDS = ['', 'true', ':', 'exit 0'];

function expandPreset(raw) {
  if (raw.adapter !== PRESET_NAME) return raw;
  const fixed = (key, value, want) => {
    if (value !== undefined && value !== want) throw new Error(`${key} is "${want}" for the ${PRESET_NAME} adapter; use "adapter": "junit" with "runner" for another combination`);
  };
  fixed('runner', raw.runner, 'vitest');
  fixed('mutation.testRunner', raw.mutation?.testRunner, 'vitest');
  fixed('holdout.runner', raw.holdout?.runner, 'vitest');
  fixed('journeys.runner', raw.journeys?.runner, 'playwright');
  if (Object.hasOwn(raw, 'typecheck') && (raw.typecheck === null || typeof raw.typecheck !== 'object')) {
    throw new Error(`a type check is required for the ${PRESET_NAME} adapter (Vitest and esbuild strip types without checking them); leave typecheck out for "${VITEST_STRYKER.typecheck}" or set typecheck.command`);
  }
  if (Object.hasOwn(raw, 'weakerGate')) throw new Error(`the ${PRESET_NAME} adapter runs every check; weakerGate does not apply`);
  const typecheck = String(raw.typecheck?.command ?? VITEST_STRYKER.typecheck).trim();
  if (NO_OP_COMMANDS.includes(typecheck)) throw new Error(`the required type check must run the compiler; "${typecheck}" does nothing (e.g. "${VITEST_STRYKER.typecheck}")`);
  return {
    ...raw,
    runner: 'vitest',
    testCommand: raw.testCommand ?? VITEST_STRYKER.testCommand,
    typecheck: { command: VITEST_STRYKER.typecheck, ...raw.typecheck },
    mutation: { ...VITEST_STRYKER.mutation, ...raw.mutation },
    holdout: raw.holdout ? { runner: 'vitest', ...raw.holdout } : raw.holdout,
    journeys: raw.journeys ? { runner: 'playwright', ...raw.journeys } : raw.journeys,
  };
}

function loadConfig(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { throw new Error(`Cannot read config ${file}: ${err.message}`); }
  raw = expandPreset(raw);
  if (typeof raw.testCommand !== 'string' || !raw.testCommand.trim()) throw new Error('config.testCommand (string) is required');
  const reportMutation = Object.keys(raw.mutation ?? {}).filter((k) => REPORT_MUTATION_KEYS.includes(k));
  if ((raw.adapter ?? 'node') === 'node' && reportMutation.length > 0) {
    throw new Error(`${reportMutation.map((k) => `mutation.${k}`).join(', ')} apply only with "adapter": "junit"; the node adapter mutates with its built-in sampler`);
  }
  if (raw.mutation && Object.hasOwn(raw.mutation, 'incremental')) throw new Error('mutation.incremental is not allowed: the gate never runs mutation incrementally (its cache lives in the project)');
  const config = {
    adapter: raw.adapter ?? 'node',
    runner: raw.runner ?? null,
    weakerGate: raw.weakerGate ?? null,
    testCommand: raw.testCommand,
    timeoutMs: raw.timeoutMs ?? 300_000,
    minTests: raw.minTests ?? 1,
    srcDirs: raw.srcDirs ?? ['src'],
    coverage: { minLines: 80, minFileLines: 50, minSourceFiles: 1, exclude: [], ...raw.coverage },
    testQuality: { dirs: ['tests'], minAssertionsPerFile: 3, srcAliases: [], ...raw.testQuality },
    replicates: raw.replicates ?? 2,
    holdout: raw.holdout ? { minTests: 1, runner: raw.runner ?? null, ...raw.holdout } : null,
    journeys: raw.journeys ? { minTests: 1, runner: raw.runner ?? null, ...raw.journeys } : null,
    typecheck: raw.typecheck ? { timeoutMs: 120_000, ...raw.typecheck } : null,
    probes: Object.hasOwn(raw, 'probes') ? raw.probes : [],
    mutation: { samples: 6, minKillRate: 0.6, copy: ['acceptance', 'package.json'], timeoutMs: 120_000, timeoutFactor: 3, minTimeoutMs: 10_000, ...raw.mutation },
  };
  if (config.adapter !== 'node') config.mutation = { checkers: [], ignored: [], exclude: [], budgetMs: 300_000, ...config.mutation };
  validate(config);
  return config;
}

// Keys of the report-judged mutation step (#59); the node adapter's built-in sampler does not read them.
const REPORT_MUTATION_KEYS = ['command', 'testRunner', 'checkers', 'ignored', 'exclude', 'budgetMs'];

function validateReportMutation({ adapter, mutation }) {
  if (adapter === 'node') return;
  if (!Array.isArray(mutation.exclude) || !mutation.exclude.every((e) => typeof e === 'string' && e.trim())) throw new Error('mutation.exclude must be an array of paths (left out of the mutation sample, printed as a weakening)');
  if (mutation.command === undefined) return;
  const { command, testRunner, checkers, ignored, budgetMs } = mutation;
  if (typeof command !== 'string' || !command.trim()) throw new Error('mutation.command must be a non-empty string (e.g. "npx stryker run")');
  if (typeof testRunner !== 'string' || !testRunner.trim()) throw new Error('mutation.testRunner (string) is required with mutation.command (Stryker\'s --testRunner, e.g. "vitest")');
  if (!Number.isInteger(budgetMs) || budgetMs < 1) throw new Error('mutation.budgetMs must be a positive integer (milliseconds for the whole mutation step)');
  if (!Array.isArray(checkers) || !checkers.every((c) => typeof c === 'string' && /^[\w@/.-]+$/.test(c))) throw new Error('mutation.checkers must be an array of names (e.g. ["typescript"]); [] turns checkers off');
  if (!Array.isArray(ignored) || !ignored.every((e) => e && typeof e.file === 'string' && Number.isInteger(e.line) && e.line >= 1 && typeof e.mutator === 'string')) {
    throw new Error('mutation.ignored entries need "file", "line" and "mutator" (one Ignored mutant the owner accepts)');
  }
}

// `node` (default) is the built-in node:test path. `junit` judges any runner from its JUnit report and its own
// stdout summary (ADR-0003); `runner` names how the gate hands that runner the report path (lib/reports/runners.js).
const ADAPTERS = ['node', 'junit', PRESET_NAME];

function validateAdapter({ adapter, runner, holdout, journeys }) {
  if (!ADAPTERS.includes(adapter)) throw new Error(`adapter must be one of ${ADAPTERS.join(', ')}`);
  const runners = Object.keys(RUNNERS).join(', ');
  if (adapter === 'node') {
    if (runner !== null || holdout?.runner || journeys?.runner) throw new Error('runner applies only with "adapter": "junit"; the node adapter reads node:test output');
    return;
  }
  const named = [['runner', runner]];
  if (holdout) named.push(['holdout.runner', holdout.runner]);
  if (journeys) named.push(['journeys.runner', journeys.runner]);
  for (const [key, value] of named) {
    if (!Object.hasOwn(RUNNERS, value ?? '')) throw new Error(`${key} must be one of ${runners} with "adapter": "junit"`);
  }
}

function validate(config) {
  validateAdapter(config);
  validateReportMutation(config);
  const { weakerGate } = config;
  if (weakerGate !== null && (!Array.isArray(weakerGate.missing) || !weakerGate.missing.every((c) => typeof c === 'string')
    || typeof weakerGate.decision !== 'string' || !weakerGate.decision.trim())) {
    throw new Error('weakerGate needs "missing" (array of check names) and "decision" (where the owner\'s decision is recorded)');
  }
  const { coverage, mutation, replicates, holdout, journeys, typecheck, testQuality } = config;
  if (!Array.isArray(testQuality.srcAliases) || !testQuality.srcAliases.every((a) => typeof a === 'string' && a !== '')) throw new Error('testQuality.srcAliases must be an array of non-empty strings (import prefixes such as "@/" that point into srcDirs)');
  if (!testQuality.srcAliases.every((a) => a.endsWith('/'))) throw new Error('testQuality.srcAliases entries must end with "/" (an import prefix such as "@/"; a bare "@" would also match package names like "@scope/pkg")');
  const inRange = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!Number.isInteger(replicates) || replicates < 1 || replicates > 5) throw new Error('replicates must be an integer between 1 and 5');
  if (holdout && (typeof holdout.command !== 'string' || !holdout.command.trim())) throw new Error('holdout.command (string) is required when holdout is set');
  if (holdout && (!Number.isInteger(holdout.minTests) || holdout.minTests < 1)) throw new Error('holdout.minTests must be an integer >= 1');
  if (journeys && (typeof journeys.command !== 'string' || !journeys.command.trim())) throw new Error('journeys.command (string) is required when journeys is set');
  if (journeys && (!Number.isInteger(journeys.minTests) || journeys.minTests < 1)) throw new Error('journeys.minTests must be an integer >= 1');
  if (journeys && journeys.uxFile !== undefined && (typeof journeys.uxFile !== 'string' || !journeys.uxFile.trim())) throw new Error('journeys.uxFile must be a path string');
  if (typecheck && (typeof typecheck.command !== 'string' || !typecheck.command.trim())) throw new Error('typecheck.command (string) is required when typecheck is set');
  if (typecheck && (!Number.isInteger(typecheck.timeoutMs) || typecheck.timeoutMs < 1)) throw new Error('typecheck.timeoutMs must be a positive integer');
  validateProbes(config.probes);
  if (!Number.isInteger(mutation.samples) || mutation.samples < 1) throw new Error('mutation.samples must be an integer >= 1');
  if (!inRange(mutation.minKillRate, 0.01, 1)) throw new Error('mutation.minKillRate must be a number in (0, 1]');
  if (!inRange(coverage.minLines, 0, 100)) throw new Error('coverage.minLines must be between 0 and 100');
  if (!inRange(coverage.minFileLines, 0, 100)) throw new Error('coverage.minFileLines must be between 0 and 100');
  if (!Number.isInteger(coverage.minSourceFiles) || coverage.minSourceFiles < 0) throw new Error('coverage.minSourceFiles must be an integer >= 0');
}

function walk(root, dir, accept) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((entry) => {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(root, rel, accept);
    return accept.test(entry.name) ? [rel] : [];
  });
}

const isExcluded = (rel, exclude) => exclude.some((e) => rel === e || rel.startsWith(e.endsWith('/') ? e : `${e}/`));
const sourceFiles = (root, config) => {
  const { source, test } = filePatterns(config);
  return config.srcDirs
    .flatMap((d) => walk(root, d, source))
    .filter((f) => !test.test(f) && !DECLARATION_FILE.test(f) && !isExcluded(f, config.coverage.exclude));
};

function ranges(lines) {
  const out = [];
  for (const n of lines) {
    const last = out[out.length - 1];
    if (last && n === last[1] + 1) last[1] = n; else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
}

function checkTests(result, config) {
  const failures = [];
  const s = parseTestSummary(result.output);
  if (result.timedOut) failures.push(`tests timed out after ${config.timeoutMs} ms`);
  else if (!result.pass || s.fail > 0) failures.push(`tests failed (${s.fail} failing)`);
  if (s.skipped > 0 || s.todo > 0) failures.push(`${s.skipped} skipped and ${s.todo} todo test(s): skipping is not passing`);
  if (s.tests < config.minTests) failures.push(`only ${s.tests} test(s) ran; at least ${config.minTests} expected`);
  return { summary: s, failures };
}

// Node strips types without checking them, so a project can opt into a real compiler run. Runs after the tests,
// also under --fast (it is cheap and the agent needs the feedback), and only reports the tail of the output.
async function checkTypes(root, config, out) {
  const { command, timeoutMs } = config.typecheck;
  const result = await runVerify(command, { cwd: root, timeoutMs });
  if (result.pass) { out('  ok'); return []; }
  out(tailOutput(result.output, 25, 2500));
  return [result.timedOut ? `type check timed out after ${timeoutMs} ms` : `type check failed: \`${command}\` exited non-zero (output tail above)`];
}

function checkCoverage(root, config, covDir, out) {
  const files = sourceFiles(root, config);
  if (files.length === 0) return [`no source files found under ${config.srcDirs.join(', ')}`];
  const failures = [];
  if (files.length < config.coverage.minSourceFiles) {
    failures.push(`coverage: expected at least ${config.coverage.minSourceFiles} source file(s) under ${config.srcDirs.join(', ')}, found ${files.length}; do not delete source to raise coverage`);
  }
  const byFile = collectCoverage(covDir, root);
  let executable = 0;
  let covered = 0;
  for (const rel of files) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    let erasedSource;
    if (TS_FILE.test(rel)) { try { erasedSource = stripTypes(text); } catch { /* unparsable: count every non-comment line */ } }
    const r = lineCoverage(text, byFile.get(rel) ?? [], { erasedSource });
    executable += r.executable;
    covered += r.covered;
    const detail = r.uncoveredLines.length ? ` uncovered lines: ${ranges(r.uncoveredLines)}` : '';
    out(`  ${rel}  ${r.pct}% (${r.covered}/${r.executable})${detail}`);
    if (r.pct < config.coverage.minFileLines) {
      const hint = r.pct === 0 ? ' (0% usually means the file was never loaded, or a child process running it was killed by a signal before it could write coverage: handle SIGTERM and exit 0)' : '';
      failures.push(`coverage: ${rel} is ${r.pct}%, below the ${config.coverage.minFileLines}% per-file floor${hint}`);
    }
  }
  const total = executable === 0 ? 100 : Math.round((covered / executable) * 10000) / 100;
  out(`  total source line coverage: ${total}% (floor ${config.coverage.minLines}%)`);
  if (total < config.coverage.minLines) failures.push(`coverage: total ${total}% is below the ${config.coverage.minLines}% floor`);
  return failures;
}

// coverage.exclude takes files out of the measurement, so every run says so (#55: printed as a weakening).
function printExcluded(config, out) {
  if (config.coverage.exclude.length > 0) out(`  weakening: coverage.exclude leaves ${config.coverage.exclude.join(', ')} unmeasured`);
}

// Coverage judged from the runner's lcov (#58). The file set comes from srcDirs, never from the report: a source
// file without a record fails by name, because a file left out of the report would otherwise raise the score.
function checkLcovCoverage(root, config, run, out) {
  const files = sourceFiles(root, config);
  printExcluded(config, out);
  const inSource = config.srcDirs.flatMap((d) => walk(root, d, filePatterns(config).test))
    .map((rel) => `coverage: ${rel} is a test file inside the source dir (it is excluded from coverage); keep tests in ${config.testQuality.dirs.join(', ')}`);
  if (files.length === 0) return [`no source files found under ${config.srcDirs.join(', ')}`, ...inSource];
  const failures = [...inSource];
  if (files.length < config.coverage.minSourceFiles) {
    failures.push(`coverage: expected at least ${config.coverage.minSourceFiles} source file(s) under ${config.srcDirs.join(', ')}, found ${files.length}; do not delete source to raise coverage`);
  }
  // Ignore hints make lines vanish from lcov, so they are refused outright; coverage.exclude (printed) is the
  // only way to leave code unmeasured.
  const texts = new Map(files.map((rel) => [rel, fs.readFileSync(path.join(root, rel), 'utf8')]));
  for (const [rel, text] of texts) {
    for (const line of coverageHints(text)) failures.push(`coverage: ${rel}:${line} has a coverage ignore hint; lines it hides are not measured. Remove it, or list the file in coverage.exclude (printed as a weakening)`);
  }
  if (run.coverageProblems.length > 0) return [...failures, ...run.coverageProblems.map((p) => `coverage: ${p}`)];
  const roots = [...new Set([path.resolve(root), fs.realpathSync(root)])];
  const byFile = indexLcov(run.lcov, { roots, files });
  let executable = 0;
  let covered = 0;
  for (const rel of files) {
    const lines = byFile.get(rel);
    if (!lines) {
      out(`  ${rel}  missing from the lcov report`);
      failures.push(`coverage: ${rel} is missing from the lcov report; every source file under ${config.srcDirs.join(', ')} must appear in it (the gate passes --coverage.include for each srcDir; a file the report leaves out fails rather than being skipped)`);
      continue;
    }
    const length = countLines(texts.get(rel));
    const beyond = [...lines.keys()].find((n) => n > length);
    if (beyond !== undefined) failures.push(`coverage: ${rel}: the lcov report names line ${beyond}, but the file has ${length} line(s); the report does not describe this file`);
    if (lines.size === 0 && !isBlankSource(texts.get(rel))) failures.push(`coverage: ${rel}: no executable lines reported for a non-empty file (only a file that is blank after removing comments may have none)`);
    const r = fileCoverage(lines);
    executable += r.executable;
    covered += r.covered;
    const detail = r.uncoveredLines.length ? ` uncovered lines: ${ranges(r.uncoveredLines)}` : '';
    out(`  ${rel}  ${r.pct}% (${r.covered}/${r.executable})${detail}`);
    if (r.pct < config.coverage.minFileLines) failures.push(`coverage: ${rel} is ${r.pct}%, below the ${config.coverage.minFileLines}% per-file floor`);
  }
  const total = executable === 0 ? 100 : Math.round((covered / executable) * 10000) / 100;
  out(`  total source line coverage: ${total}% (floor ${config.coverage.minLines}%)`);
  if (total < config.coverage.minLines) failures.push(`coverage: total ${total}% is below the ${config.coverage.minLines}% floor`);
  return failures;
}

// The JS checker: the node adapter and vitest-stryker (whose .tsx tests it reads through filePatterns).
const hasTestQuality = (config) => config.adapter === 'node' || config.adapter === PRESET_NAME;

function checkTestQuality(root, config) {
  const { dirs, minAssertionsPerFile, srcAliases } = config.testQuality;
  const { test: testFile } = filePatterns(config);
  const files = dirs.flatMap((d) => walk(root, d, testFile));
  const hidden = config.srcDirs.flatMap((d) => walk(root, d, testFile))
    .map((rel) => `test quality: ${rel} is a test file inside the source dir (it is excluded from coverage); keep tests in ${dirs.join(', ')}`);
  if (dirs.length > 0 && files.length === 0) return [`no unit tests found in ${dirs.join(', ')}`, ...hidden];
  return hidden.concat(files.flatMap((rel) => {
    const { issues } = analyzeTestFile(fs.readFileSync(path.join(root, rel), 'utf8'), { srcDirs: config.srcDirs, minAssertions: minAssertionsPerFile, srcAliases });
    return issues.map((issue) => `test quality: ${rel} ${issue}`);
  }));
}

const runSignature = (result) => {
  const s = parseTestSummary(result.output);
  return `${result.pass ? 'pass' : 'fail'}: ${s.pass}/${s.tests} passing, ${s.fail} failing`;
};

// Variance check (the first run's tests passed): the same command must give the same answer again, or the
// gate is noise and the agent would be steered by luck.
async function checkReplicates(root, config, first, out) {
  const failures = [];
  const expected = runSignature(first);
  for (let run = 2; run <= config.replicates; run += 1) {
    const again = await runVerify(config.testCommand, { cwd: root, timeoutMs: config.timeoutMs });
    const got = runSignature(again);
    if (got !== expected) {
      failures.push(`flaky tests: run 1 -> ${expected}; run ${run} -> ${got}. The suite is non-deterministic, so it cannot be a definition of done; make it deterministic`);
      out(tailOutput(again.output, 25, 2500));
      break;
    }
  }
  out(failures.length === 0 ? `  replicates: ${config.replicates} runs agree` : '  replicates: DISAGREE');
  return failures;
}

// Hidden acceptance tests: run only here, and only counts are reported, so the agent cannot code to them.
async function checkHoldout(root, config, out) {
  const { command, minTests } = config.holdout;
  const result = await runVerify(command, { cwd: root, timeoutMs: config.timeoutMs });
  const s = parseTestSummary(result.output);
  out(`  holdout: ${s.pass}/${s.tests} passing`);
  const detail = 'Details are withheld on purpose: re-read the spec\'s acceptance criteria and handle cases beyond the visible tests.';
  if (result.timedOut) return [`holdout: the hidden tests timed out. ${detail}`];
  if (s.tests < minTests) return [`holdout: only ${s.tests} hidden test(s) ran; at least ${minTests} expected (is the holdout set missing?)`];
  if (s.skipped > 0 || s.todo > 0) return ['holdout: skipped or todo hidden tests are not passing'];
  if (!result.pass || s.fail > 0) return [`holdout: ${s.fail || 'some'} of ${s.tests} hidden acceptance test(s) fail. ${detail}`];
  return [];
}

// Journey and UI-check ids as ux.md writes them: J1, J12, UC3.
const journeyIds = (text) => [...new Set(text.match(/\b(?:J|UC)\d+\b/g) ?? [])];
const PASSED_TEST = /^\s*(?:ok \d+ - |✔ )(.+)$/gm;
const passedTestNames = (output) => [...output.matchAll(PASSED_TEST)].map((m) => m[1]).filter((name) => !/#\s*(?:SKIP|TODO)/i.test(name));

// "Done means a person can use it": the user journeys run in a real browser as part of the gate, and every
// journey or UI check that ux.md names must have a passing test named after it. Unlike the holdout, failures
// are shown in full, because the journeys are the visible requirement.
async function checkJourneys(root, config, out) {
  const { command, minTests, uxFile } = config.journeys;
  const result = await runVerify(command, { cwd: root, timeoutMs: config.timeoutMs });
  const s = parseTestSummary(result.output);
  out(`  journeys: ${s.pass}/${s.tests} passing`);
  const failures = [];
  if (result.timedOut) failures.push(`journeys: the browser walkthrough timed out after ${config.timeoutMs} ms`);
  else if (!result.pass || s.fail > 0) failures.push(`journeys: ${s.fail || 'some'} browser journey test(s) fail; the product does not work for a user yet`);
  if (s.skipped > 0 || s.todo > 0) failures.push('journeys: skipped or todo journey tests are not passing');
  if (s.tests < minTests) failures.push(`journeys: only ${s.tests} journey test(s) ran; at least ${minTests} expected`);
  if (failures.length > 0) out(extractFailures(result.output) || tailOutput(result.output, 25, 2500));
  return uxFile ? [...failures, ...checkJourneyIds(root, uxFile, passedTestNames(result.output))] : failures;
}

// Every journey or UI-check id that ux.md names needs a passing test whose name contains it.
function checkJourneyIds(root, uxFile, names) {
  const file = path.resolve(root, uxFile);
  if (!fs.existsSync(file)) return [`journeys: ${uxFile} not found; it lists the journeys the walkthrough must cover`];
  const failures = [];
  const ids = journeyIds(fs.readFileSync(file, 'utf8'));
  if (ids.length === 0) failures.push(`journeys: ${uxFile} names no journey (J1, J2, ...) or UI check (UC1, ...) ids`);
  const missing = ids.filter((id) => !names.some((n) => new RegExp(`\\b${id}\\b`).test(n)));
  if (missing.length > 0) failures.push(`journeys: no passing browser test is named for ${missing.join(', ')} (${uxFile}); start each test name with the id it walks, e.g. "J1: ..."`);
  return failures;
}

// Probe files live in acceptance/, which is read-only during a run, so a builder cannot weaken them (#214).
function validateProbes(probes) {
  const inAcceptance = (p) => typeof p === 'string' && p.startsWith('acceptance/') && !p.endsWith('/') && path.posix.normalize(p) === p;
  if (!Array.isArray(probes) || !probes.every(inAcceptance)) {
    throw new Error('probes must be an array of probe config paths inside acceptance/ (e.g. ["acceptance/probes/login-throttle.json"]), relative and without ".."');
  }
}

const PROBE_SCRIPT = path.join(__dirname, '..', 'bin', 'probe-rate-limit.js');
const probeLine = (output, prefix) => output.split('\n').find((l) => l.startsWith(prefix))?.slice(prefix.length).trim();

// One probe: exit 0 passes, 1 shows the probe's FAIL message, 2 fails closed with its ERROR text (never a pass).
async function runProbe(root, config, rel, out) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) return `probes: ${rel} not found; the probe file the config lists must exist`;
  // The gate owns the probe's temp folder, so it is removed even when a timeout kills the probe (#214, D9).
  const tmp = makeTemp('verify-probe-');
  let result;
  try {
    const command = [process.execPath, PROBE_SCRIPT, root, file, '--tmp', tmp].map(shellQuote).join(' ');
    result = await runVerify(command, { cwd: root, timeoutMs: config.timeoutMs });
  } finally {
    removeTemp(tmp);
  }
  if (result.pass) return null;
  out(tailOutput(result.output, 25, 2500));
  if (result.timedOut) return `probes: ${rel} timed out after ${config.timeoutMs} ms`;
  if (result.code === 1) return `probes: ${rel}: ${probeLine(result.output, 'FAIL ') ?? 'the limit can be bypassed (output above)'}`;
  return `probes: ${rel} could not run: ${probeLine(result.output, 'ERROR ') ?? `the probe exited with code ${result.code} (output above)`}`;
}

async function checkProbes(root, config, out) {
  const failures = [];
  for (const rel of config.probes) {
    const failure = await runProbe(root, config, rel, out);
    if (failure) failures.push(failure);
  }
  out(`  probes: ${config.probes.length - failures.length}/${config.probes.length} passing`);
  return failures;
}

// ---- Report contract (adapter "junit", ADR-0003): the same checks, judged from JUnit and the runner's summary.

const trustFailures = (label, run) => run.problems.map((p) => `${label}: ${p}`);

function judgeReportTests(run, config) {
  const failures = trustFailures('tests', run);
  const s = counts(run);
  if (run.result.timedOut) failures.push(`tests timed out after ${config.timeoutMs} ms`);
  else if (!run.result.pass && run.report && s.fail === 0) failures.push(`tests failed: the command exited with code ${run.result.code} although its JUnit report shows no failing test; a non-zero exit always fails`);
  else if (!run.result.pass || s.fail > 0) failures.push(`tests failed (${s.fail} failing)`);
  if (s.skipped > 0) failures.push(`${s.skipped} skipped or todo test(s): skipping is not passing`);
  if (s.tests < config.minTests) failures.push(`only ${s.tests} test(s) ran; at least ${config.minTests} expected`);
  return { summary: s, failures };
}

const reportSignature = (run) => {
  const s = counts(run);
  return `${run.result.pass ? 'pass' : 'fail'}: ${s.pass}/${s.tests} passing, ${s.fail} failing`;
};

async function checkReportReplicates(root, config, first, out) {
  const failures = [];
  const expected = reportSignature(first);
  for (let run = 2; run <= config.replicates; run += 1) {
    const again = await runReported(config.testCommand, config.runner, { cwd: root, timeoutMs: config.timeoutMs });
    const got = reportSignature(again);
    if (again.problems.length > 0) failures.push(...trustFailures(`replicate run ${run}`, again));
    else if (got !== expected) failures.push(`flaky tests: run 1 -> ${expected}; run ${run} -> ${got}. The suite is non-deterministic, so it cannot be a definition of done; make it deterministic`);
    if (failures.length > 0) {
      out(tailOutput(again.result.output, 25, 2500));
      break;
    }
  }
  out(failures.length === 0 ? `  replicates: ${config.replicates} runs agree` : '  replicates: DISAGREE');
  return failures;
}

async function checkReportTests(root, config, fast, out) {
  const coverage = lcovCoverage(config) ? config.srcDirs : null;
  const run = await runReported(config.testCommand, config.runner, { cwd: root, timeoutMs: config.timeoutMs, coverage });
  const tests = judgeReportTests(run, config);
  const failures = [...tests.failures];
  let failingTests = '';
  out(`  ${tests.summary.pass}/${tests.summary.tests} passing`);
  if (failures.length > 0) {
    failingTests = formatFailures(run.report);
    if (failingTests === '') out(tailOutput(run.result.output, 25, 2500));
  }
  if (failures.length === 0 && config.replicates > 1) {
    if (fast) out('  replicates: skipped (--fast); the full run is the definition of done');
    else failures.push(...await checkReportReplicates(root, config, run, out));
  }
  return { failures, failingTests, run };
}

// Counts only: no test name, message, path or output of the hidden set is ever printed.
async function checkReportHoldout(root, config, out) {
  const { command, minTests, runner } = config.holdout;
  const run = await runReported(command, runner, { cwd: root, timeoutMs: config.timeoutMs });
  const s = counts(run);
  out(`  holdout: ${s.pass}/${s.tests} passing`);
  const detail = 'Details are withheld on purpose: re-read the spec\'s acceptance criteria and handle cases beyond the visible tests.';
  if (run.result.timedOut) return [`holdout: the hidden tests timed out. ${detail}`];
  // Trust problems are summarised in one fixed sentence: even their wording is not allowed to carry report text.
  if (run.problems.length > 0) return ['holdout: the JUnit report could not be trusted (parse or totals problem); details hidden'];
  if (s.tests < minTests) return [`holdout: only ${s.tests} hidden test(s) ran; at least ${minTests} expected (is the holdout set missing?)`];
  if (s.skipped > 0) return ['holdout: skipped or todo hidden tests are not passing'];
  if (!run.result.pass || s.fail > 0) return [`holdout: ${s.fail || 'some'} of ${s.tests} hidden acceptance test(s) fail. ${detail}`];
  return [];
}

async function checkReportJourneys(root, config, out) {
  const { command, minTests, uxFile, runner } = config.journeys;
  const run = await runReported(command, runner, { cwd: root, timeoutMs: config.timeoutMs });
  const s = counts(run);
  out(`  journeys: ${s.pass}/${s.tests} passing`);
  const failures = trustFailures('journeys', run);
  if (run.result.timedOut) failures.push(`journeys: the browser walkthrough timed out after ${config.timeoutMs} ms`);
  else if (!run.result.pass || s.fail > 0) failures.push(`journeys: ${s.fail || 'some'} browser journey test(s) fail; the product does not work for a user yet`);
  if (s.skipped > 0) failures.push('journeys: skipped or todo journey tests are not passing');
  if (s.tests < minTests) failures.push(`journeys: only ${s.tests} journey test(s) ran; at least ${minTests} expected`);
  if (failures.length > 0) out(formatFailures(run.report) || tailOutput(run.result.output, 25, 2500));
  return uxFile ? [...failures, ...checkJourneyIds(root, uxFile, passedNames(run.report))] : failures;
}

// A mutant that hangs the suite counts as killed, so wait only a few multiples of the healthy run time.
function mutationTimeoutMs(baselineMs, { timeoutMs, timeoutFactor, minTimeoutMs }) {
  return Math.min(timeoutMs, Math.max(minTimeoutMs, Math.round(baselineMs * timeoutFactor)));
}

function copyProject(root, copy) {
  const tmp = makeTemp('verify-mutants-');
  for (const entry of copy) {
    const from = path.join(root, entry);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(tmp, entry), { recursive: true });
  }
  const modules = path.join(root, 'node_modules');
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(tmp, 'node_modules'), 'dir');
  return tmp;
}

async function checkMutation(root, config, baselineMs, out) {
  const files = sourceFiles(root, config);
  const texts = new Map(files.map((f) => [f, fs.readFileSync(path.join(root, f), 'utf8')]));
  const failures = [];
  const pool = files.flatMap((file) => {
    try { return listMutations(texts.get(file), { typescript: TS_FILE.test(file) }).map((m) => ({ ...m, file })); } catch (err) {
      failures.push(`mutation: cannot type-strip ${file} (${err.message.split('\n')[0]}); Node's type stripping needs this file to parse as erasable TypeScript, so it could not be mutated`);
      return [];
    }
  });
  if (failures.length > 0) return failures;
  if (pool.length === 0) { out('  mutation: no mutable operators found, skipped'); return []; }

  const seed = crypto.createHash('sha1').update([...texts.values()].join('\0')).digest('hex');
  const picked = selectMutations(pool, config.mutation.samples, seed);
  const tmp = copyProject(root, [...new Set([...config.srcDirs, ...config.testQuality.dirs, ...config.mutation.copy])]);
  const timeoutMs = mutationTimeoutMs(baselineMs, config.mutation);
  const survivors = [];
  const env = { CLAUDE_PROJECT_DIR: tmp };
  try {
    const baseline = await runVerify(config.testCommand, { cwd: tmp, timeoutMs, env });
    if (!baseline.pass) {
      out(tailOutput(baseline.output, 20, 2000));
      return ['mutation: baseline run of the unmutated copy failed, so mutants would all look killed. The copy is missing something the tests need: add it to mutation.copy in verify.config.json'];
    }
    for (const m of picked) {
      const target = path.join(tmp, m.file);
      fs.writeFileSync(target, applyMutation(texts.get(m.file), m));
      const r = await runVerify(config.testCommand, { cwd: tmp, timeoutMs, env });
      fs.writeFileSync(target, texts.get(m.file));
      if (r.pass) survivors.push(m);
    }
  } finally {
    removeTemp(tmp);
  }
  if (picked.length === 0) return ['mutation: no mutants could be sampled'];
  const killRate = (picked.length - survivors.length) / picked.length;
  out(`  mutation: killed ${picked.length - survivors.length}/${picked.length} (${Math.round(killRate * 100)}%, floor ${Math.round(config.mutation.minKillRate * 100)}%)`);
  for (const m of survivors) out(`    survived: ${m.file}:${m.line} \`${m.from}\` -> \`${m.to}\` (no test noticed)`);
  return killRate < config.mutation.minKillRate
    ? [`mutation: ${survivors.length}/${picked.length} mutants survived; the tests run this code but do not pin its behaviour (see survivors above)`]
    : [];
}

// A gate that cannot run some checks passes only on a recorded owner decision naming exactly those checks
// (#55: a weaker gate is an owner choice with the missing checks listed, never a silent pass).
function checkWeakerGate(config, notChecked) {
  const accepted = config.weakerGate;
  if (!accepted) {
    if (notChecked.length === 0) return [];
    return [`weaker gate: the ${config.adapter} adapter does not run ${notChecked.join(', ')}; this needs an owner decision recorded as "weakerGate": {"missing": ${JSON.stringify(notChecked)}, "decision": "<where it is recorded>"} in verify.config.json`];
  }
  const unlisted = notChecked.filter((c) => !accepted.missing.includes(c));
  const extra = accepted.missing.filter((c) => !notChecked.includes(c));
  if (unlisted.length === 0 && extra.length === 0) return [];
  const detail = [unlisted.length > 0 ? ` (not listed: ${unlisted.join(', ')})` : '', extra.length > 0 ? ` (listed but checked: ${extra.join(', ')})` : ''].join('');
  return [`weaker gate: weakerGate.missing must list exactly ${notChecked.join(', ') || 'nothing'}${detail}`];
}

// What verify.config.json leaves unmeasured, printed at the end of every run (#55, #58, #59).
function configWeakenings(config) {
  const { exclude = [], ignored = [] } = config.adapter === 'node' ? {} : config.mutation;
  return [
    config.coverage.exclude.length > 0 ? `coverage.exclude ${config.coverage.exclude.join(', ')}` : null,
    exclude.length > 0 ? `mutation.exclude ${exclude.join(', ')}` : null,
    ignored.length > 0 ? `mutation.ignored ${ignored.map((e) => `${e.file}:${e.line} ${e.mutator}`).join(', ')}` : null,
  ].filter(Boolean);
}

async function runReportMutation(root, config, out) {
  const { exclude } = config.mutation;
  if (exclude.length > 0) out(`  weakening: mutation.exclude leaves ${exclude.join(', ')} unmutated`);
  const files = sourceFiles(root, config).filter((f) => !isExcluded(f, exclude));
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const texts = new Map(files.map((f) => [f, read(f)]));
  // Every file the mutant run executes: source and tests, the acceptance dir included when present.
  const dirs = [...new Set([...config.srcDirs, ...config.testQuality.dirs, 'acceptance'])];
  const scanned = new Map(dirs.flatMap((d) => walk(root, d, JSX_SOURCE_FILE)).map((f) => [f, read(f)]));
  return checkReportMutation(root, config, files, texts, out, scanned);
}

async function strongVerify(root, config, { fast = false, out = console.log } = {}) {
  const reports = config.adapter !== 'node';
  const notChecked = [];
  const notAvailable = (step, label, hint = '') => { notChecked.push(label); out(`  ${step}: not available for the ${config.adapter} adapter${hint}`); };
  const covDir = makeTemp('verify-cov-');
  const failures = [];
  let failingTests = '';
  let baselineMs = 0;
  let reportRun = null;
  try {
    out('[1/8] tests');
    if (reports) {
      const tests = await checkReportTests(root, config, fast, out);
      failures.push(...tests.failures);
      failingTests = tests.failingTests;
      reportRun = tests.run;
    } else {
      const startedAt = Date.now();
      const result = await runVerify(config.testCommand, { cwd: root, timeoutMs: config.timeoutMs, env: { NODE_V8_COVERAGE: covDir } });
      baselineMs = Date.now() - startedAt;
      const tests = checkTests(result, config);
      failures.push(...tests.failures);
      out(`  ${tests.summary.pass}/${tests.summary.tests} passing`);
      if (tests.failures.length > 0) {
        failingTests = extractFailures(result.output);
        if (failingTests === '') out(tailOutput(result.output, 25, 2500));
      }
      if (tests.failures.length === 0 && config.replicates > 1) {
        if (fast) out('  replicates: skipped (--fast); the full run is the definition of done');
        else failures.push(...await checkReplicates(root, config, result, out));
      }
    }

    out('[2/8] type check');
    if (!config.typecheck) out('  typecheck: not configured');
    else failures.push(...await checkTypes(root, config, out));

    out('[3/8] source coverage');
    if (reports && lcovCoverage(config)) failures.push(...checkLcovCoverage(root, config, reportRun, out));
    else if (reports) notAvailable('coverage', 'coverage');
    else {
      printExcluded(config, out);
      failures.push(...checkCoverage(root, config, covDir, out));
    }
    out('[4/8] test quality');
    if (!hasTestQuality(config)) notAvailable('test quality', 'test-quality');
    else {
      const quality = checkTestQuality(root, config);
      failures.push(...quality);
      out(quality.length === 0 ? '  ok' : quality.map((q) => `  ${q}`).join('\n'));
    }

    out('[5/8] hidden holdout set');
    if (!config.holdout) out('  holdout: not configured');
    else if (fast) out('  holdout: skipped (--fast); the full run is the definition of done');
    else if (failures.length > 0) out('  holdout: skipped until the checks above pass');
    else failures.push(...await (reports ? checkReportHoldout : checkHoldout)(root, config, out));

    out('[6/8] user journeys in a browser');
    if (!config.journeys) out('  journeys: not configured');
    else if (fast) out('  journeys: skipped (--fast); the full run is the definition of done');
    else if (failures.length > 0) out('  journeys: skipped until the checks above pass');
    else failures.push(...await (reports ? checkReportJourneys : checkJourneys)(root, config, out));

    out('[7/8] rate-limit probes');
    if (config.probes.length === 0) out('  probes: not configured');
    else if (fast) out('  probes: skipped (--fast); the full run is the definition of done');
    else if (failures.length > 0) out('  probes: skipped until the checks above pass');
    else failures.push(...await checkProbes(root, config, out));

    out('[8/8] mutation spot-check');
    if (reports && config.mutation.command === undefined) notAvailable('mutation', 'mutation', ' (set mutation.command)');
    else if (fast) out('  mutation: skipped (--fast); the full run is the definition of done');
    else if (failures.length > 0) out('  mutation: skipped until the checks above pass');
    else if (reports) {
      failures.push(...await runReportMutation(root, config, out));
    } else failures.push(...await checkMutation(root, config, baselineMs, out));
  } finally {
    removeTemp(covDir);
  }
  failures.push(...checkWeakerGate(config, notChecked));
  out(failures.length === 0 ? 'VERIFY PASSED' : `VERIFY FAILED:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
  if (notChecked.length > 0) {
    const decision = config.weakerGate ? ` (owner decision: ${config.weakerGate.decision})` : '';
    out(`  not checked (weaker gate, ${config.adapter} adapter): ${notChecked.join(', ')}${decision}`);
  }
  const weakenings = configWeakenings(config);
  if (weakenings.length > 0) out(`  weakened (verify.config.json): ${weakenings.join('; ')}`);
  if (failingTests !== '') out(`\nFailing tests (fix these at the root cause):\n${failingTests}`);
  return { pass: failures.length === 0, failures, notChecked, weakenings };
}

module.exports = { strongVerify, loadConfig, mutationTimeoutMs, cleanupTempDirs, filePatterns };
