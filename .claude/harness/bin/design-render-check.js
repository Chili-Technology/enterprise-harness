#!/usr/bin/env node
'use strict';
// Usage: design-render-check.js --tokens <tokens.json> [--out <dir>] <file.html | folder> ...
//   Renders each page at 600, 768 and 1280px in Chromium (Playwright) and checks what the browser computed against
//   the design tokens: colours, font sizes, weights, letter-spacing, radii, shadows, contrast (text 4.5:1, ticks and
//   other symbols 3:1), horizontal overflow, overlapping or clipped text, struck-through text, external requests.
//   Misaligned repeated rows and small running text are printed as advisory only. Exit 1 on any failing page, 2 on
//   a usage or browser problem. The last lines are `# pass N` / `# fail M`, which design-check.js reads as a count,
//   so it can be a line in a direction.md `## Checks` section.
//   Needs Playwright with Chromium; set NODE_PATH to its modules when it is installed globally.
const { run } = require('../lib/render-check');

const loadBrowser = async () => require('playwright').chromium.launch({ args: ['--no-sandbox'] });

run(process.argv.slice(2), { loadBrowser }).then((code) => process.exit(code));
