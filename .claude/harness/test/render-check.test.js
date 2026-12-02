'use strict';
// The render check compares what a browser computed for a page with the design tokens.
// Most tests use a fake browser so they run where no Chromium is installed (CI); one drives a real one when present.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rc = require('../lib/render-check');

const BIN = path.join(__dirname, '..', 'bin', 'design-render-check.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'harness-render-check-'));
const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); return path.join(dir, rel); };

const TOKENS = {
  color: {
    surface: { $value: '#FBFAF8' }, text: { $value: '#030303' }, 'text-muted': { $value: '#6B6A66' },
    accent: { $value: '#4B73FF' }, 'accent-text': { $value: '#3B5FE8' },
  },
  border: { hairline: { $value: '1px' }, focus: { $value: '2px' } },
  font: { weight: { heading: { $value: 600 }, body: { $value: 400 } } },
  text: {
    body: { $value: { fontSize: '16px', letterSpacing: '0', fontWeight: 400 } },
    h1: { $value: { fontSize: '52px', letterSpacing: '-2.08px', fontWeight: 600 } },
  },
  radius: { full: { $value: '9999px' }, lg: { $value: '4px' } },
  shadow: { card: { $value: '0 1px 2px #000' } },
};
const tokensFile = (dir, tokens = TOKENS) => write(dir, 'tokens.json', JSON.stringify(tokens));

const CLEAN = {
  allowed: { color: ['rgb(3, 3, 3)'], shadow: ['x'], radius: ['9999px', '4px'] },
  textColors: { 'rgb(3, 3, 3)': 3 }, bgColors: {}, fontSizes: { '16px': 2, '52px': 1 }, weights: { 400: 2, 600: 1 },
  tracking: { normal: 2, '-2.08px': 1 }, radii: { '9999px': 1 }, shadows: {}, lowContrast: [], overlaps: [], clipped: [], struck: [], ragged: [], small: [],
};

// A stand-in for a Playwright browser: records screenshots and answers the two kinds of evaluate call.
function fakeBrowser(raw, { overflowAt = [], external = [], shots = [] } = {}) {
  return {
    async newContext() {
      return {
        async newPage() {
          let width = 1280; const handlers = {};
          return {
            on(event, fn) { handlers[event] = fn; },
            async goto() { external.forEach((url) => handlers.request({ url: () => url })); handlers.request({ url: () => 'file:///page.html' }); },
            async setViewportSize(v) { width = v.width; },
            async evaluate(src) { return typeof src === 'string' && src.startsWith('({ s:') ?{ s: overflowAt.includes(width) ? width + 40 : width, i: width } : raw; },
            async screenshot(o) { shots.push(o.path); },
          };
        },
        async close() {},
      };
    },
    async close() {},
  };
}

test('loads token sets and reports which required tokens are missing', () => {
  const dir = tmp();
  const t = rc.loadTokens(tokensFile(dir));
  assert.deepEqual(t.fontSizes, [16, 52]);
  assert.deepEqual(t.weights, [600, 400]);
  assert.deepEqual(rc.missingTokens(t.raw), []);
  const thin = { ...TOKENS, color: { surface: TOKENS.color.surface }, border: {} };
  assert.deepEqual(rc.missingTokens(thin), ['color.text', 'color.text-muted', 'color.accent', 'color.accent-text', 'border.hairline', 'border.focus']);
});

test('a page that uses only token values passes', () => {
  const r = rc.judge(CLEAN, rc.loadTokens(tokensFile(tmp())));
  assert.equal(r.pass, true);
  assert.equal(r.total, 0);
});

test('values off the token set are counted per category', () => {
  const tokens = rc.loadTokens(tokensFile(tmp()));
  const bad = { ...CLEAN, textColors: { 'rgb(1, 2, 3)': 1 }, bgColors: { 'rgb(9, 9, 9)': 1 }, fontSizes: { '13px': 1 }, weights: { 700: 1 }, tracking: { '-5px': 1 }, radii: { '7px': 1 }, shadows: { 'y': 1 }, lowContrast: [{ text: 'a', ratio: 3, need: 4.5 }], overlaps: ['a / b'], clipped: ['c'], struck: ['d'] };
  const r = rc.judge(bad, tokens, { overflow: [600], external: ['https://x'] });
  assert.equal(r.pass, false);
  assert.deepEqual(r.violations, { color: 2, fontSize: 1, weight: 1, tracking: 1, radius: 1, shadow: 1, contrast: 1, overflow: 1, external: 1, overlap: 1, clipped: 1, struck: 1 });
  assert.equal(r.total, 13);
});

test('letter-spacing of normal or zero, and font sizes within a hair of a token, are accepted', () => {
  const tokens = rc.loadTokens(tokensFile(tmp()));
  const r = rc.judge({ ...CLEAN, fontSizes: { '52.004px': 1 }, tracking: { normal: 1, '0px': 1, '-2.09px': 1 } }, tokens);
  assert.equal(r.pass, true);
});

test('advisory findings are reported but do not fail a page', () => {
  const tokens = rc.loadTokens(tokensFile(tmp()));
  const r = rc.judge({ ...CLEAN, ragged: ['pill (off by 40px)'], small: ['tiny text here'] }, tokens);
  assert.equal(r.pass, true);
  assert.deepEqual(r.warnings, { ragged: ['pill (off by 40px)'], smallText: ['tiny text here'] });
});

test('the report ends with a pass and fail count that design-check can read', () => {
  const tokens = rc.loadTokens(tokensFile(tmp()));
  const ok = { name: 'a', ...rc.judge(CLEAN, tokens) };
  const bad = { name: 'b', ...rc.judge({ ...CLEAN, fontSizes: { '13px': 1 }, ragged: ['x'] }, tokens) };
  const text = rc.formatResults([ok, bad]);
  assert.match(text, /^ok - a$/m);
  assert.match(text, /^not ok - b: fontSize 1$/m);
  assert.match(text, /advisory: ragged 1, small text 0/);
  assert.match(text, /# pass 1\n# fail 1$/);
  const { countFrom } = require('../lib/design-checks');
  assert.deepEqual(countFrom(text), { passed: 1, total: 2 });
});

test('collects html files from files and folders, in order, ignoring other files', () => {
  const dir = tmp();
  write(dir, 'b.html', ''); write(dir, 'sub/a.html', ''); write(dir, 'notes.md', '');
  assert.deepEqual(rc.collectFiles([dir]).map((f) => path.relative(dir, f)), ['b.html', path.join('sub', 'a.html')]);
  assert.deepEqual(rc.collectFiles([path.join(dir, 'b.html')]).length, 1);
});

test('parses the tokens file, the screenshot folder and the inputs', () => {
  assert.deepEqual(rc.parseArgs(['--tokens', 't.json', '--out', 'o', 'a.html', 'dir']), { tokens: 't.json', out: 'o', inputs: ['a.html', 'dir'] });
});

test('inspecting a page measures overflow at each width, takes screenshots and records outside requests', async () => {
  const tokens = rc.loadTokens(tokensFile(tmp()));
  const shots = [];
  const r = await rc.inspectFile(fakeBrowser(CLEAN, { overflowAt: [768], external: ['https://cdn.example/x.css'], shots }), '/a/page.html', { tokens, pageSrc: '() => ({})', outDir: '/out' });
  assert.equal(r.name, 'page');
  assert.deepEqual(r.detail.overflow, [768]);
  assert.deepEqual(r.detail.external, ['https://cdn.example/x.css']);
  assert.deepEqual(shots.map((s) => path.basename(s)), ['page-600.png', 'page-768.png', 'page-1280.png']);
});

test('the command exits 0 for clean pages and prints the count', async () => {
  const dir = tmp(); const out = [];
  const code = await rc.run(['--tokens', tokensFile(dir), write(dir, 'p.html', '<p>x</p>')], { loadBrowser: async () => fakeBrowser(CLEAN), log: (m) => out.push(m) });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /# pass 1\n# fail 0/);
});

test('the command exits 1 when a page breaks a token rule, and writes screenshots when asked', async () => {
  const dir = tmp(); const out = []; const shots = [];
  const code = await rc.run(['--tokens', tokensFile(dir), '--out', path.join(dir, 'shots'), write(dir, 'p.html', '<p>x</p>')], {
    loadBrowser: async () => fakeBrowser({ ...CLEAN, fontSizes: { '13px': 1 } }, { shots }), log: (m) => out.push(m),
  });
  assert.equal(code, 1);
  assert.match(out.join('\n'), /not ok - p: fontSize 1/);
  assert.ok(fs.existsSync(path.join(dir, 'shots')));
  assert.equal(shots.length, 3);
});

test('the command fails when the tokens file lacks tokens the rules rely on', async () => {
  const dir = tmp(); const out = [];
  const code = await rc.run(['--tokens', tokensFile(dir, { ...TOKENS, border: {} }), write(dir, 'p.html', '<p>x</p>')], { loadBrowser: async () => fakeBrowser(CLEAN), log: (m) => out.push(m) });
  assert.equal(code, 1);
  assert.match(out.join('\n'), /tokens incomplete: border\.hairline, border\.focus/);
});

test('the command stops with a usage message, a read error or a missing browser, never with a stack trace', async () => {
  const dir = tmp(); const page = write(dir, 'p.html', '<p>x</p>'); let out = [];
  const log = (m) => out.push(m);
  assert.equal(await rc.run([], { loadBrowser: async () => null, log }), 2);
  assert.match(out.join('\n'), /usage:/);
  out = []; assert.equal(await rc.run(['--tokens', path.join(dir, 'missing.json'), page], { loadBrowser: async () => null, log }), 2);
  assert.match(out.join('\n'), /design-render-check:/);
  out = []; assert.equal(await rc.run(['--tokens', tokensFile(dir), path.join(dir, 'empty')].slice(0, 2).concat([write(dir, 'empty/n.txt', '')]), { loadBrowser: async () => null, log }), 2);
  assert.match(out.join('\n'), /no \.html files/);
  out = []; assert.equal(await rc.run(['--tokens', tokensFile(dir), page], { loadBrowser: async () => { throw new Error('no chromium'); }, log }), 2);
  assert.match(out.join('\n'), /cannot start a browser \(no chromium\)/);
});

test('the command line tool prints its usage when called with no arguments', () => {
  const r = spawnSync('node', [BIN], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /usage: design-render-check\.js/);
});

// One end-to-end test with a real browser, only where Chromium is installed (not on the CI test job).
const hasChromium = (() => { try { return fs.existsSync(require('playwright').chromium.executablePath()); } catch { return false; } })();
test('a real browser accepts a token page and rejects one with a stray colour, size and an overflow', { skip: !hasChromium }, async () => {
  const dir = tmp(); const out = [];
  const css = ':root{--c:#030303;--s:#FBFAF8}body{margin:0;background:var(--s);color:var(--c);font:400 16px/1.5 sans-serif}';
  const good = write(dir, 'good.html', `<!doctype html><style>${css}</style><body><p>Hello pantry</p></body>`);
  const bad = write(dir, 'bad.html', `<!doctype html><style>${css}p{color:#123456;font-size:13px;width:2000px}</style><body><p>Hello pantry</p></body>`);
  const code = await rc.run(['--tokens', tokensFile(dir), good, bad], { loadBrowser: async () => require('playwright').chromium.launch({ args: ['--no-sandbox'] }), log: (m) => out.push(m) });
  const text = out.join('\n');
  assert.equal(code, 1);
  assert.match(text, /ok - good/);
  assert.match(text, /not ok - bad: color 1, fontSize 1, overflow 3/);
});
