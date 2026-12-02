'use strict';
// Render check: renders HTML pages in a browser and compares what the browser computed with design tokens.
// The page-side measuring is in render-check-page.js (read as text); everything here is plain Node.
const fs = require('node:fs');
const path = require('node:path');

const WIDTHS = [600, 768, 1280];
const REQUIRED_TOKENS = [['color', 'surface'], ['color', 'text'], ['color', 'text-muted'], ['color', 'accent'], ['color', 'accent-text'], ['border', 'hairline'], ['border', 'focus']];
const CATEGORIES = ['color', 'fontSize', 'weight', 'tracking', 'radius', 'shadow', 'contrast', 'overflow', 'external', 'overlap', 'clipped', 'struck'];

const keys = (o) => Object.keys(o || {});
const px = (s) => parseFloat(s);
const near = (list, n, tol) => list.some((x) => Math.abs(x - n) <= tol);
const values = (group) => Object.values(group || {});

function loadTokens(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const type = values(raw.text).map((t) => t.$value || {});
  return {
    raw,
    colors: values(raw.color).map((c) => c.$value),
    shadows: values(raw.shadow).map((s) => s.$value),
    radii: values(raw.radius).map((r) => r.$value),
    fontSizes: type.map((t) => px(t.fontSize)),
    tracking: type.map((t) => px(t.letterSpacing)),
    weights: values((raw.font || {}).weight).map((w) => w.$value),
  };
}

// Tokens the design rules rely on; a missing one makes workers improvise values.
function missingTokens(raw) {
  return REQUIRED_TOKENS.filter(([group, name]) => !(raw[group] && raw[group][name])).map(([group, name]) => `${group}.${name}`);
}

// Turns the page's raw measurements into violations (counted) and warnings (advisory).
function judge(raw, tokens, ctx = {}) {
  const allowed = raw.allowed || {};
  const off = (used, ok) => keys(used).filter((k) => !(ok || []).includes(k));
  const detail = {
    color: [...off(raw.textColors, allowed.color), ...off(raw.bgColors, allowed.color)],
    fontSize: keys(raw.fontSizes).filter((s) => !near(tokens.fontSizes, px(s), 0.01)),
    weight: keys(raw.weights).filter((w) => !tokens.weights.includes(Number(w))),
    tracking: keys(raw.tracking).filter((t) => t !== 'normal' && t !== '0px' && !near(tokens.tracking, px(t), 0.02)),
    radius: off(raw.radii, allowed.radius),
    shadow: off(raw.shadows, allowed.shadow),
    contrast: raw.lowContrast || [],
    overflow: ctx.overflow || [],
    external: ctx.external || [],
    overlap: raw.overlaps || [],
    clipped: raw.clipped || [],
    struck: raw.struck || [],
  };
  const violations = Object.fromEntries(CATEGORIES.map((c) => [c, detail[c].length]));
  const total = Object.values(violations).reduce((a, b) => a + b, 0);
  return { pass: total === 0, total, violations, detail, warnings: { ragged: raw.ragged || [], smallText: raw.small || [] } };
}

function formatResults(results) {
  const lines = [];
  for (const r of results) {
    if (r.pass) lines.push(`ok - ${r.name}`);
    else {
      const counts = CATEGORIES.filter((c) => r.violations[c]).map((c) => `${c} ${r.violations[c]}`).join(', ');
      lines.push(`not ok - ${r.name}: ${counts}`);
      for (const c of CATEGORIES.filter((k) => r.violations[k])) lines.push(`  ${c}: ${JSON.stringify(r.detail[c].slice(0, 3))}`);
    }
    const w = r.warnings;
    if (w.ragged.length || w.smallText.length) lines.push(`  advisory: ragged ${w.ragged.length}, small text ${w.smallText.length}`);
  }
  const failed = results.filter((r) => !r.pass).length;
  lines.push(`# tests ${results.length}`, `# pass ${results.length - failed}`, `# fail ${failed}`);
  return lines.join('\n');
}

function collectFiles(inputs) {
  const found = [];
  const walk = (p) => {
    if (fs.statSync(p).isDirectory()) fs.readdirSync(p).sort().forEach((name) => walk(path.join(p, name)));
    else if (p.endsWith('.html')) found.push(p);
  };
  inputs.forEach(walk);
  return found;
}

function parseArgs(argv) {
  const opts = { tokens: null, out: null, inputs: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tokens') opts.tokens = argv[++i];
    else if (argv[i] === '--out') opts.out = argv[++i];
    else opts.inputs.push(argv[i]);
  }
  return opts;
}

// Opens one page at each width, measures it, and judges the result.
async function inspectFile(browser, file, { tokens, pageSrc, outDir, widths = WIDTHS }) {
  const context = await browser.newContext({ viewport: { width: widths[widths.length - 1], height: 900 } });
  const page = await context.newPage();
  const external = [];
  page.on('request', (req) => { const u = req.url(); if (!u.startsWith('file:') && !u.startsWith('data:')) external.push(u); });
  await page.goto(`file://${path.resolve(file)}`);
  const overflow = [];
  const name = path.basename(file, '.html');
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const m = await page.evaluate('({ s: document.documentElement.scrollWidth, i: window.innerWidth })');
    if (m.s > m.i) overflow.push(width);
    if (outDir) await page.screenshot({ path: path.join(outDir, `${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: widths[widths.length - 1], height: 900 });
  const arg = JSON.stringify({ colors: tokens.colors, shadows: tokens.shadows, radii: tokens.radii });
  const raw = await page.evaluate(`(${pageSrc})(${arg})`);
  await context.close();
  return { name, ...judge(raw, tokens, { overflow, external }) };
}

// The command: returns an exit code. `deps.loadBrowser` starts a Playwright browser (replaced in tests).
async function run(argv, deps) {
  const log = deps.log || console.log;
  const opts = parseArgs(argv);
  if (!opts.tokens || !opts.inputs.length) { log('usage: design-render-check.js --tokens <tokens.json> [--out <dir>] <file.html | folder> ...'); return 2; }
  let tokens, files;
  try { tokens = loadTokens(opts.tokens); files = collectFiles(opts.inputs); } catch (err) { log(`design-render-check: ${err.message}`); return 2; }
  if (!files.length) { log('design-render-check: no .html files found'); return 2; }
  const missing = missingTokens(tokens.raw);
  if (missing.length) { log(`not ok - tokens incomplete: ${missing.join(', ')}`); }
  let browser;
  try { browser = await deps.loadBrowser(); } catch (err) { log(`design-render-check: cannot start a browser (${err.message}). Install Playwright and Chromium, and set NODE_PATH to its modules.`); return 2; }
  const pageSrc = fs.readFileSync(path.join(__dirname, 'render-check-page.js'), 'utf8');
  if (opts.out) fs.mkdirSync(opts.out, { recursive: true });
  const results = [];
  try { for (const file of files) results.push(await inspectFile(browser, file, { tokens, pageSrc, outDir: opts.out })); } finally { await browser.close(); }
  log(formatResults(results));
  return results.some((r) => !r.pass) || missing.length ? 1 : 0;
}

module.exports = { WIDTHS, REQUIRED_TOKENS, loadTokens, missingTokens, judge, formatResults, collectFiles, parseArgs, inspectFile, run };
