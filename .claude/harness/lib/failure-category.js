'use strict';
// Which verify step failed (#205). The verify gate prints `VERIFY FAILED:` and one `  - <step>: <why>` line per
// failure, and skips later steps while an earlier one fails, so the first line names the step that held the run up.
// Categories are fixed so reports can be compared across runs.
const CATEGORIES = ['typecheck', 'tests', 'coverage', 'test-quality', 'holdout', 'journeys', 'probes', 'mutation', 'pipeline', 'timeout', 'other'];

const RULES = [
  ['typecheck', /^type check\b/i],
  ['coverage', /^coverage\b/i],
  ['holdout', /^holdout\b/i],
  ['journeys', /^journeys\b/i],
  ['probes', /^probes\b/i],
  ['mutation', /^mutation\b/i],
  ['tests', /^(tests\b|flaky tests|\d+ skipped|only \d+ test)/i],
  ['test-quality', /\b(never references the source|assertion\(s\)|only \d+ assertion)/i],
];

const classify = (line) => (RULES.find(([, re]) => re.test(line)) ?? [])[0] ?? 'other';

function failureLines(output) {
  const text = String(output ?? '');
  const at = text.lastIndexOf('VERIFY FAILED:');
  if (at === -1) return [];
  return text.slice(at).split('\n').slice(1).map((l) => /^\s+- (.+)$/.exec(l)?.[1]).filter(Boolean);
}

// Returns { category, categories }: `category` is the first failing step (the one to fix first), `categories` every
// distinct one found. Without a `VERIFY FAILED` block the output is not the gate's own: a timeout is a timeout, a
// pipeline check is a pipeline phase, anything else is `other`.
function categorizeFailure(output, { timedOut = false, pipeline = false } = {}) {
  const categories = [...new Set(failureLines(output).map(classify))];
  if (categories.length > 0) return { category: categories[0], categories };
  const category = timedOut ? 'timeout' : pipeline ? 'pipeline' : 'other';
  return { category, categories: [category] };
}

module.exports = { categorizeFailure, CATEGORIES };
