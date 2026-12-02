#!/usr/bin/env node
'use strict';
// Usage: node .claude/harness/bin/run-record.js --slug <product> --run-id <id> [--repo owner/name] [--pr-json saved.json] [--since ISO] [--until ISO] [--sessions-since ISO] [--finals agent-runs.json]
// GitHub is read live unless --pr-json names a saved copy. --since/--until pick the merged PRs; --sessions-since keeps only traced sessions active since then.
// Retro step: writes the KPI file (with the escaped-defect counts) and the redacted trace summaries to
// docs/product/<slug>/runs/<run-id>/ in the product repository. Commit and push the folder afterwards.
const fs = require('node:fs');
const path = require('node:path');
const { buildKpi } = require('../lib/agents-kpi');
const { loadEscapes } = require('../lib/escapes');
const { saveRunRecord } = require('../lib/run-record');

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i > -1 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();

try {
  const slug = flag('--slug');
  const runId = flag('--run-id');
  if (!slug || !runId) throw new Error('Need --slug <product> and --run-id <id>');
  const finalsFile = flag('--finals');
  const finals = finalsFile ? JSON.parse(fs.readFileSync(finalsFile, 'utf8')) : [];
  const sinceArg = flag('--sessions-since');
  const sessionsSince = sinceArg === undefined ? null : Date.parse(sinceArg);
  if (Number.isNaN(sessionsSince)) throw new Error('--sessions-since needs an ISO date');
  const kpi = buildKpi(root, path.join(root, '.claude', 'agents'), { finals, sessionsSince });
  const prJson = flag('--pr-json');
  kpi.escapes = loadEscapes({ prJson, live: !prJson, repo: flag('--repo'), since: flag('--since'), until: flag('--until') });
  const saved = saveRunRecord({ projectDir: root, slug, runId, kpi, sessionsSince });
  process.stdout.write(`Run record written to ${saved.dir} (${saved.files.join(', ')}). Commit and push it.\n`);
  if (kpi.escapes.unavailable) process.stdout.write(`Escaped-defect counts unavailable: ${kpi.escapes.unavailable}\n`);
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
