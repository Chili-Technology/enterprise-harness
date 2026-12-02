'use strict';
// Owner mode (#113, spec #109): states only the owner sets, kept in .harness/owner-mode.json.
//   stopped         - nothing is published, pushed or written to GitHub until the owner says "continue".
//                     It holds across turns the owner did not start (a finished background task, another session).
//   run-unattended  - the session does not end a turn to ask permission for a step inside the agreed work.
//                     It never lifts an owner gate, an owner-only decision (spend, secrets, legal, scope) or a
//                     hard-to-reverse action; those end the turn on a line starting "Owner decision:".
//   dark            - a dark run: the agents make the project's decisions and the owner gates are skipped (the
//                     pipeline logs each skipped gate in decisions.md). It sets run-unattended and clears stopped;
//                     "ask me first" or `harness: attended` ends it. The hard limits still stop for the owner.
// Phrases are a small fixed list (English only); every state also has an explicit command, `harness: <state>`
// typed as the first line of a prompt, and `bin/owner-mode.js` for a terminal. The prompt text is never stored.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseCommands } = require('./shell');
const { promptKind } = require('./trace');

const MODE_FILE = path.join('.harness', 'owner-mode.json');
const modePath = (projectDir) => path.join(projectDir, MODE_FILE);

// Matched against the first clause of the prompt's first line (text before . ! ? , ; :), lower-cased, whole.
const STOP = new Set(['stop', 'stop it', 'stop now', 'stop here', 'stop that', 'pause', 'halt']);
const CONTINUE = new Set(['continue', 'resume', 'carry on', 'go on', 'keep going', 'go ahead', 'unpause',
  'continue without me', 'go ahead without me', 'carry on without me', 'keep going without me']);
const ATTENDED = new Set(['ask me first', 'check with me first']);
// Matched anywhere in the prompt, as whole words; each names "me", so "don't ask the user" or a "Don't ask again"
// checkbox set nothing.
const UNATTENDED = ['run without me', 'go ahead without me', 'carry on without me', 'keep going without me', 'continue without me',
  'work without me', 'without asking me', "don't ask me", 'do not ask me', 'no need to ask me'];
// Matched as the whole first clause only ("Don't ask, just do it").
const UNATTENDED_CLAUSE = new Set(["don't ask", 'do not ask', 'no need to ask', 'without asking', 'just do it']);
// Matched as the whole first clause only, so a question about a dark run sets nothing.
const DARK_CLAUSE = new Set(['dark run', 'a dark run', 'start a dark run', 'do a dark run', 'go dark']);
const COMMAND = /^harness:\s*(stop|continue|unattended|attended|dark)\s*$/i;

const normal = (text) => String(text ?? '').replace(/[‘’]/g, "'").toLowerCase();
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasPhrase = (text, phrase) => new RegExp(`(?:^|[^\\w'])${escapeRe(phrase)}(?![\\w'])`).test(text);

// A prompt from the harness, a background task or another session is never an owner instruction.
const isOwnerPrompt = (prompt) => promptKind(prompt) === 'human' && !/^\s*</.test(String(prompt ?? ''));

// --- Which session a prompt came from (#194) ---
// A prompt that looks human is not enough: an agent can start `claude -p "continue"` from a command, and that child
// session's hook would see a "human" prompt in the same project. Instructions that LIFT a hold (continue,
// run-unattended) are applied only when the hook's own process has exactly one Claude process above it. More than one
// means a session started from inside another; none found means it cannot be told. Both fail safe: a lift is ignored
// and the owner is told; "stop" and "ask me first" only tighten, so they are always applied.
// Limit: an agent that detaches the child (double fork) breaks the chain; the guard that refuses to start a Claude
// session from a command (startsClaudeSession) is the second layer, and neither is an OS boundary (see ADR-0007).
const NODEISH = new Set(['node', 'bun', 'deno']);
const LIFTS = new Set(['continue', 'unattended', 'dark']);

function procInfo(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const open = stat.indexOf('(');
    const close = stat.lastIndexOf(')');
    const rest = stat.slice(close + 2).split(' ');
    let args = '';
    try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim(); } catch { /* optional */ }
    return { ppid: Number(rest[1]), comm: stat.slice(open + 1, close), args };
  } catch { /* no /proc here: use ps */ }
  const ps = (field) => execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return { ppid: Number(ps('ppid')), comm: ps('comm'), args: ps('args') };
}

// Exactly the executable's name, case-sensitive, so a desktop app called "Claude" or a parent whose arguments merely
// mention claude-code (an environment manager) does not count.
function isClaudeProcess({ comm, args }) {
  const exe = path.basename(String(comm ?? '').trim()).replace(/\.exe$/, '');
  if (exe === 'claude') return true;
  if (!NODEISH.has(exe)) return false;
  const script = String(args ?? '').trim().split(/\s+/)[1] ?? '';
  return /(?:^|[/\\])(?:@anthropic-ai[/\\])?claude-code[/\\]/.test(script);
}

// 'owner': one Claude process above the hook. 'nested': two or more. 'unknown': none found, or the tree cannot be read.
// stopPid ends the walk early (the hook's `--chain-root=<pid>` flag, for tests that run inside a real session; Claude Code
// takes the hook's command line from settings.json, which the agent cannot change during a run, so no session passes it).
function sessionKind(startPid = process.ppid, info = procInfo, stopPid = 0) {
  try {
    let pid = Number(startPid);
    let claudes = 0;
    for (let depth = 0; depth < 40 && pid > 1 && pid !== stopPid; depth += 1) {
      const p = info(pid);
      if (!p || !Number.isInteger(p.ppid)) return 'unknown';
      if (isClaudeProcess(p)) claudes += 1;
      pid = p.ppid;
    }
    if (claudes === 0) return 'unknown';
    return claudes === 1 ? 'owner' : 'nested';
  } catch { return 'unknown'; }
}

// Which owner instructions a prompt carries: any of 'stop', 'continue', 'unattended', 'attended', 'dark'.
function classifyPrompt(prompt) {
  const text = normal(prompt);
  const firstLine = (text.split('\n').find((l) => l.trim()) ?? '').trim();
  const command = COMMAND.exec(firstLine);
  if (command) return [command[1]];
  const clause = firstLine.split(/[.!?,;:]/)[0].replace(/\s+/g, ' ').trim();
  const actions = [];
  if (STOP.has(clause)) actions.push('stop');
  if (CONTINUE.has(clause)) actions.push('continue');
  if (DARK_CLAUSE.has(clause)) actions.push('dark');
  if (ATTENDED.has(clause)) actions.push('attended');
  else if (UNATTENDED_CLAUSE.has(clause) || UNATTENDED.some((p) => hasPhrase(text, p))) actions.push('unattended');
  return actions;
}

// A missing file is neither state. A corrupt one reads as stopped: damage must tighten the hold, never lift it.
function readMode(projectDir) {
  let raw;
  try { raw = fs.readFileSync(modePath(projectDir), 'utf8'); } catch { return { stopped: false, unattended: false }; }
  let m;
  try { m = JSON.parse(raw); } catch { m = null; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { stopped: true, unattended: false, corrupt: true };
  return { ...m, stopped: m.stopped === true, unattended: m.unattended === true };
}

function writeMode(projectDir, mode) {
  const file = modePath(projectDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(mode, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const STEP = {
  stop: (m, now) => ({ ...m, stopped: true, stoppedAt: now }),
  continue: ({ stoppedAt, ...m }) => ({ ...m, stopped: false }),
  unattended: (m, now) => ({ ...m, unattended: true, unattendedAt: now }),
  attended: ({ unattendedAt, darkAt, dark, ...m }) => ({ ...m, unattended: false }),
  dark: ({ stoppedAt, ...m }, now) => ({ ...m, stopped: false, unattended: true, unattendedAt: now, dark: true, darkAt: now }),
};

function setMode(projectDir, actions, now = Date.now()) {
  const { corrupt, ...current } = readMode(projectDir);
  const next = actions.reduce((m, a) => STEP[a](m, now), corrupt ? { stopped: true, unattended: false } : current);
  writeMode(projectDir, next);
  return next;
}

// kind is the session's kind ('owner', 'nested' or 'unknown'); without one, nothing can lift a hold.
function applyPrompt(projectDir, prompt, now = Date.now(), kind = 'unknown') {
  const owner = isOwnerPrompt(prompt);
  const wanted = owner ? classifyPrompt(prompt) : [];
  const ignored = kind === 'owner' ? [] : wanted.filter((a) => LIFTS.has(a));
  const actions = wanted.filter((a) => !ignored.includes(a));
  const mode = actions.length ? setMode(projectDir, actions, now) : readMode(projectDir);
  return { owner, actions, mode, ignored, kind };
}

const LIFT = '"continue" (or a first line `harness: continue`)';
const NOTICES = {
  stop: `[harness] Owner mode: stopped. Publishing, pushing and GitHub writes are blocked until the owner says ${LIFT}. `
    + 'Finish or park local work, say in one line where it stands, and end the turn.',
  continue: '[harness] Owner mode: no longer stopped. Publishing and pushing are allowed again.',
  unattended: '[harness] Owner mode: run-unattended. Do not end a turn to ask permission for a step inside the agreed work; do it. '
    + 'This never lifts an owner gate, an owner-only decision (spend, secrets, legal, scope) or a hard-to-reverse action that needs confirmation: '
    + 'for those, end the turn with a line starting `Owner decision:`. The owner clears this with "ask me first" or `harness: attended`.',
  attended: '[harness] Owner mode: run-unattended and dark run cleared. Ask before steps as you normally would.',
  dark: '[harness] Owner mode: dark run. The agents make the decisions and the owner gates are skipped; the pipeline logs each skipped gate in decisions.md. '
    + 'Decide one-way items yourself and log them there. This never lifts the hard limits (login and accounts, payments, user data, data migrations, deploy, secrets, spend, legal) '
    + 'or the merge rules: for those, end the turn with a line starting `Owner decision:`. The owner clears this with "ask me first" or `harness: attended`.',
};

// Text the UserPromptSubmit hook adds to the session's context; '' when there is nothing to say.
function noticeFor({ owner, actions, mode, ignored = [], kind = 'owner' }) {
  if (ignored.length) {
    const why = kind === 'nested' ? 'it came from a session started inside another session'
      : 'the harness could not confirm which session it came from';
    return `[harness] Ignored the owner instruction "${ignored.join('", "')}": ${why}. Only the owner's own session can `
      + 'lift a stop or start run-unattended. If this is the owner, they can run `node .claude/harness/bin/owner-mode.js '
      + `${ignored[0]}\` in their own terminal. Nothing else changed.`;
  }
  if (!owner && mode.stopped) {
    return '[harness] The owner stopped this session, and this turn was not started by the owner. Do not publish, push or write '
      + `to GitHub, and do not start new work from it; note in one line what arrived and end the turn. Only the owner lifts the stop with ${LIFT}.`;
  }
  const lines = actions.map((a) => NOTICES[a]);
  if (owner && mode.stopped && !actions.includes('stop')) {
    lines.push(`[harness] The session is still stopped: publishing, pushing and GitHub writes stay blocked until the owner says ${LIFT}. `
      + 'If this instruction needs one of those, say so to the owner in one line.');
  }
  return lines.join('\n');
}

// --- PreToolUse: the hold while stopped, and the agent may not lift the owner's state ---

const ok = Object.freeze({ block: false, reason: '' });
const deny = (reason) => ({ block: true, reason });
const STOP_REASON = `The owner stopped this session. Nothing is published, pushed or written to GitHub until the owner says ${LIFT}. `
  + 'Do not work around this: finish local work, say where it stands, and end the turn.';
const OWNER_ONLY = 'The stop, run-unattended and dark run states are set and cleared by the owner only (their own words, or `harness: <state>`). '
  + 'Tell the owner what you need in one line and end the turn.';

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const WRITE_VERBS = new Set(['rm', 'mv', 'cp', 'tee', 'truncate', 'ln', 'dd', 'install', 'touch', 'chmod', 'chown', 'rsync', 'sed', 'perl', 'unlink',
  'tar', 'unzip', 'patch', 'cpio', 'curl', 'wget']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'ruby', 'deno', 'bun', 'bash', 'sh', 'zsh']);
const GH_READ = new Set(['view', 'list', 'status', 'diff', 'checks', 'watch', 'download', 'checkout', 'clone']);
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);
const GH_AREAS = new Set(['pr', 'issue', 'release', 'repo', 'label', 'workflow', 'run', 'gist', 'secret', 'variable', 'project', 'cache']);
const GH_FIELD = /^(?:-[fF]|--field|--raw-field|--input)(?:$|=|(?<=^-[fF]).)/;

// The mode file's folder counts too: deleting .harness/ (or the file by a glob) would lift a stop. Its work folder
// (#112) stays writable.
const HARNESS_ARG = /(?:^|[\s/=('"])\.harness(?:$|[/\s*'")])/;
const DELEGATION_FILE = /delegation(?:-proposal)?\.json/;
const WORK_DIR = /\.harness\/work(?:\/|$)/;
// `.harness/work/../x` is `.harness/x`: fold the dots first, so the work folder's own name cannot hide a path outside it.
const foldWork = (t) => String(t).replace(/\.harness\/work\/(?:\.\.\/?)+/g, '.harness/');
const mentionsMode = (s) => {
  const t = foldWork(s);
  return t.includes('owner-mode.json') || DELEGATION_FILE.test(t) || (HARNESS_ARG.test(t) && !WORK_DIR.test(t));
};
// A path as the command's own directory would resolve it, so `cd .harness/work && cp x ../owner-mode.json`, a glob such
// as `.harness/owner?mode.json` and an absolute path are caught too. The work folder stays writable.
function resolvesToState(token, cwd, projectDir) {
  const t = String(token ?? '');
  if (!t || (t.startsWith('-') && !t.includes('/'))) return false;
  const rel = path.relative(projectDir, path.resolve(cwd, t)).split(path.sep).join('/');
  if (rel.startsWith('..')) return false;
  return rel === '.harness' || (rel.startsWith('.harness/') && rel !== '.harness/work' && !rel.startsWith('.harness/work/'));
}
// Writing commands that take the guarded path as an argument; interpreters only when they name the module.
function touchesModeFile(commands) {
  const cdsIn = commands.some(({ argv }) => ['cd', 'pushd'].includes(argv[0]) && mentionsMode(argv[1] ?? ''));
  return commands.some(({ argv, redirects }) => {
    const cmd = path.basename(argv[0] ?? '');
    const writes = WRITE_VERBS.has(cmd) || (cmd === 'git' && ['rm', 'mv', 'restore', 'checkout', 'clean'].includes(argv[1]));
    if (redirects.some(mentionsMode) || (cdsIn && (writes || redirects.length > 0))) return true;
    if (INTERPRETERS.has(cmd)) return argv.slice(1).some((a) => a.includes('owner-mode') && !a.endsWith('owner-mode.js') && !/owner-mode\.test\.js$/.test(a));
    return writes && argv.slice(1).some(mentionsMode);
  });
}

// The owner's state is set from the owner's own terminal. An agent may only read it or stop (tighten): anything else after
// the script's name, however it is built (a variable, `$(echo continue)`, a pipe into xargs), is refused.
const OWNER_SAFE = new Set(['status', 'stop']);
const runsOwnerSet = (commands) => commands.some(({ argv }) => {
  const i = argv.findIndex((a) => a.endsWith('owner-mode.js'));
  if (i < 0) return false;
  return argv[0] === 'xargs' || argv.slice(i + 1).some((a) => !OWNER_SAFE.has(a));
});

// gh's own flags (-R o/r, --repo=o/r) may come before the area; drop them first.
function ghArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (out.length === 0 && GH_VALUE_FLAGS.has(args[i])) i += 1;
    else if (!(out.length === 0 && /^-/.test(args[i]))) out.push(args[i]);
  }
  return out;
}

function ghWrites([cmd, ...args]) {
  if (cmd !== 'gh') return false;
  const [sub, ...rest] = ghArgs(args);
  if (sub === 'api') {
    const i = rest.findIndex((a) => a === '-X' || a === '--method');
    const inline = rest.find((a) => /^(?:-X|--method=)./.test(a ?? ''));
    const method = i >= 0 ? rest[i + 1] : inline?.replace(/^(?:-X|--method=)/, '');
    return method ? method.toUpperCase() !== 'GET' : rest.some((a) => GH_FIELD.test(a ?? ''));
  }
  const verb = rest.filter((a, i) => !/^-/.test(a) && !GH_VALUE_FLAGS.has(rest[i - 1]))[0];
  return GH_AREAS.has(sub) && Boolean(verb) && !GH_READ.has(verb);
}

// curl or wget to the GitHub API with a method other than GET, or with a body.
function curlWritesGitHub([cmd, ...args]) {
  if (!['curl', 'wget'].includes(cmd) || !args.some((a) => /api\.github\.com|uploads\.github\.com/.test(a))) return false;
  const i = args.findIndex((a) => a === '-X' || a === '--request' || a === '--method');
  const inline = args.find((a) => /^(?:-X.|--request=|--method=)/.test(a));
  const method = i >= 0 ? args[i + 1] : inline?.replace(/^(?:-X|--request=|--method=)/, '');
  if (method) return method.toUpperCase() !== 'GET';
  return args.some((a) => /^(?:-d|--data|--data-\w+|--json|-F|--form|-T|--upload-file|--post-data|--post-file)(?:$|=)/.test(a) || /^-d./.test(a));
}

// `xargs [flags] git push`: look at the command xargs runs.
function unwrapXargs(argv) {
  if (argv[0] !== 'xargs') return argv;
  const i = argv.findIndex((a, j) => j > 0 && !a.startsWith('-') && !/^-[nLPIEdsa]$/.test(argv[j - 1]));
  return i > 0 ? argv.slice(i) : [];
}

const GITHUB_READ = (name) => /^(?:get|list|search)_/.test(name) || /_read$/.test(name) || /^actions_(?:get|list)$/.test(name);
const PUBLISHES = (name) => /(?:^|_)(?:publish|deploy|push)(?:_|$)/.test(name);

function stoppedVerdict(event) {
  const name = event.tool_name ?? '';
  const input = event.tool_input ?? {};
  if (name === 'Artifact') return ['publish', 'delete'].includes(input.action ?? 'publish') ? deny(STOP_REASON) : ok;
  if (name === 'Bash') {
    const commands = parseCommands(String(input.command ?? ''));
    const writes = commands.map(({ argv }) => unwrapXargs(argv))
      .some((argv) => (argv[0] === 'git' && argv.includes('push')) || ghWrites(argv) || curlWritesGitHub(argv));
    return writes ? deny(STOP_REASON) : ok;
  }
  const [prefix, server, ...rest] = name.split('__');
  if (prefix !== 'mcp' || !server) return ok;
  const toolName = rest.join('__');
  if (/github/i.test(server)) return GITHUB_READ(toolName) ? ok : deny(STOP_REASON);
  return PUBLISHES(toolName) ? deny(STOP_REASON) : ok;
}

// --- Starting a Claude session from a command (#194) ---
// A child session's prompt hook would count its prompt as the owner's. No step of the process needs a command to
// start one, so it is refused. Commands that only report or configure (version, help, plugin, mcp, doctor, update) pass.
// Two layers: the parsed command, and the text of what it runs, because the parser does not unwrap every wrapper
// (nice -n 5, stdbuf -o L, env -S, exec -a, find -exec, a heredoc, a script).
const SESSION_WRAPPERS = new Set(['setsid', 'nohup', 'timeout', 'env', 'sudo', 'nice', 'ionice', 'stdbuf', 'exec', 'command', 'time',
  'xargs', 'npx', 'bunx', 'pnpm', 'node', 'bun', 'deno', 'script', 'unbuffer']);
const CLAUDE_SAFE = new Set(['--version', '-v', '--help', '-h', 'plugin', 'plugins', 'mcp', 'doctor', 'update']);
const isClaudeToken = (t) => path.basename(String(t)).replace(/\.exe$/, '') === 'claude'
  || /@anthropic-ai[/\\]claude-code/.test(String(t)) || /[/\\]claude-code[/\\][^\s]*cli\.m?js$/.test(String(t));
const CLAUDE_START = /(?:^|[\s'"`;&|(=/[,])claude(?:\.exe)?[\s'",\]]+(?:[^\n|;&]*?[\s'",])?(?:-p|--print|--resume|--continue|-c)(?![\w-])|@anthropic-ai[/\\]claude-code|claude-code[/\\][^\s'"]*cli\.m?js/;
const TEXT_EXEMPT = new Set(['git', 'gh', 'echo', 'printf', 'grep', 'rg', 'cat', 'sed', 'head', 'tail', 'less', 'wc', 'ls']);
const DETACHERS = new Set(['crontab', 'at', 'batch', 'tmux', 'screen', 'systemd-run', 'launchctl']);
const COPIERS = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'tar', 'dd', 'curl', 'wget']);
const CLAUDE_BINARY = /(?:^|[/\s"'`(=])claude(?:\.exe)?(?:$|[\s"'`)])|which claude|command -v claude|type -p claude|claude-code\//;
const HOOK_RUN = 'Running a harness hook from a command is refused: it would record whatever the command feeds it as the owner\'s prompt (#194). '
  + 'Tell the owner what you need in one line and end the turn.';
const START_SESSION = 'Starting a Claude session from a command is refused: its prompts would count as the owner\'s (#194). '
  + 'Tell the owner what you need in one line and end the turn.';
function startsClaudeSession(commands, command = '') {
  const structural = commands.some(({ argv }) => {
    const head = argv.slice(0, 8);
    const i = head.findIndex(isClaudeToken);
    if (i < 0) return false;
    if (i > 0 && !SESSION_WRAPPERS.has(path.basename(argv[0] ?? ''))) return false;
    const next = argv.slice(i + 1).find((a) => !/^--?(?:model|effort|permission-mode|settings|add-dir)=/.test(a));
    return !(next && CLAUDE_SAFE.has(next) && argv.slice(i + 1).length <= 2);
  });
  if (structural) return true;
  if (commands.some(({ argv }) => !TEXT_EXEMPT.has(path.basename(argv[0] ?? '')) && CLAUDE_START.test(argv.join(' ')))) return true;
  if (commands.some(({ argv }) => DETACHERS.has(path.basename(argv[0] ?? ''))) && /\bclaude\b/.test(command)) return true;
  // Copying or linking the binary under another name would hide it from the process-chain check.
  return commands.some(({ argv }) => COPIERS.has(path.basename(argv[0] ?? '')) && argv.slice(1).some((a) => CLAUDE_BINARY.test(a)));
}

// --- Running the prompt hook from a command (#194) ---
// `printf '{"prompt":"continue"}' | node hooks/user-prompt.js` runs the hook with the tool's shell above it.
const HOOK_FILE = /harness[/\\]hooks[/\\][\w-]+\.js/;
const NODEISH_RUNNERS = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node']);
const runsHook = (commands, command) => commands.some(({ argv }) => NODEISH_RUNNERS.has(path.basename(argv[0] ?? ''))) && HOOK_FILE.test(command);

// --- Code that writes the owner's state from the work folder, a script or inline (#193) ---
// The work folder is writable on purpose, so a script placed there and run with an interpreter could write the files the
// Write and Edit tools may not. Every script a command runs, a heredoc and inline code are read; one that names the
// owner's state, links into `.harness/`, or starts a Claude session is refused. This is a check on what the command
// says, not an OS boundary: where the sandbox does not enforce, an obfuscated path still gets through (ADR-0007).
const RUNNER_NAMES = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node', 'ruby', 'perl', 'php', 'lua', 'bash', 'sh', 'dash', 'zsh',
  'ksh', 'fish', 'source', '.', 'awk', 'gawk', 'mawk']);
const isRunner = (cmd) => RUNNER_NAMES.has(cmd) || /^python[\d.]*$/.test(cmd);
const PROGRAM_RUNNERS = new Set(['awk', 'gawk', 'mawk', 'perl']);
const HIGH_STATE = /owner-mode|delegation(?:-proposal)?\.json|\.harness\/pipeline/;
const GENERIC_STATE = /\.harness(?!\/work(?:\/|$))/;
const WRITE_WORDS = /\b(?:write|writeFile|writeFileSync|appendFile|appendFileSync|rename|renameSync|unlink|rmdir|rmSync|mkdir|copyFile|cp|mv|rm|tee|truncate|chmod|dump|symlink|link)\b|open\s*\([^)]*['"][wax]/;
const LINK_WORDS = /symlink|os\.link|\bln\s+-|fs\.link/;
const ESCAPES = /\.\.\/(?:pipeline|state|owner|delegation)/;
function refsState(raw, inWork) {
  const t = foldWork(raw);
  return HIGH_STATE.test(t) || (inWork && ESCAPES.test(t)) || (GENERIC_STATE.test(t) && (WRITE_WORDS.test(t) || LINK_WORDS.test(t)))
    || (LINK_WORDS.test(t) && /\.harness/.test(t));
}
const scanText = (text, inWork) => CLAUDE_START.test(text) || refsState(text, inWork);
const WORK_FILE_MAX = 512 * 1024;
const WORK_DIR_TOKEN = /(?:^|[\s='"(<])((?:\.{0,2}\/)?[^\s'"<>|;&]*\.harness\/work)(?=[\s'"|;&]|$)/g;
const WORK_FILE_TOKEN = /(?:^|[\s='"(<])((?:\.{0,2}\/)?[^\s'"<>|;&]*\.harness\/work\/[^\s'"<>|;&]+)/g;
const WORK_CODE = 'A script, heredoc or inline code that names the owner\'s state (.harness/ outside its work folder, owner-mode, '
  + 'delegation), links into .harness/, or starts a Claude session is refused: that state is set by the owner only. '
  + 'Tell the owner what you need and end the turn.';
const HEREDOC = /<<-?\s*['"]?\w+/;
const EVAL = new Set(['-e', '-c', '-p', '--eval', '--print']);
const EXEC_CONTEXT = /NODE_OPTIONS|PYTHONSTARTUP|BASH_ENV|--require|--import|-exec\b|\bxargs\b/;

function writesStateFromCode(command, commands, projectDir, cwd0 = projectDir) {
  let cwd = cwd0;
  const rel = (full) => path.relative(projectDir, full).split(path.sep).join('/');
  const inWork = (full) => { const r = rel(full); return r === '.harness/work' || r.startsWith('.harness/work/'); };
  // A script too large to read is treated as naming the state (refused): it cannot be checked.
  const hits = (file) => {
    const full = path.resolve(cwd, file);
    if (rel(full).startsWith('.claude/harness/')) return false;
    let text;
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) return false;
      if (st.size > WORK_FILE_MAX) return true;
      text = fs.readFileSync(full, 'utf8');
    } catch { return false; }
    return scanText(text, inWork(full));
  };
  let stdinRunner = false;
  for (const { argv } of commands) {
    const cmd = path.basename(argv[0] ?? '');
    if (['cd', 'pushd'].includes(argv[0])) { if (argv[1] && argv[1] !== '-') cwd = path.resolve(cwd, argv[1]); continue; }
    if (cmd === 'ln' && argv.slice(1).some((a) => /\.harness/.test(a) || /\.harness/.test(path.resolve(cwd, a)))) return true;
    const tokens = argv.slice(1).filter((a) => !a.startsWith('-')).map((a) => a.replace(/^<+/, '')).filter(Boolean);
    const files = [];
    if ((argv[0] ?? '').includes('/') && !isRunner(cmd)) files.push(argv[0]);
    if (isRunner(cmd)) {
      if (PROGRAM_RUNNERS.has(cmd) && tokens[0] && scanText(tokens[0], false)) return true;
      if (tokens.length === 0) stdinRunner = true;
      if (tokens.some((a) => resolvesToState(a, cwd, projectDir))) return true;
      if ((HEREDOC.test(command) || argv.some((a) => EVAL.has(a))) && scanText(command, false)) return true;
      files.push(...tokens);
    }
    if (files.some(hits)) return true;
  }
  if (/core\.hooksPath\s*=?\s*\S*\.harness/.test(command)) return true;
  if (stdinRunner || EXEC_CONTEXT.test(command)) {
    if (stdinRunner && scanText(command, false)) return true;
    for (const m of command.matchAll(WORK_FILE_TOKEN)) if (hits(m[1])) return true;
    // A command that runs everything in the folder (`find .harness/work -exec node {} ;`) runs every script in it.
    for (const m of command.matchAll(WORK_DIR_TOKEN)) {
      const walk = (d, depth) => {
        let names = [];
        try { names = fs.readdirSync(path.resolve(cwd, d)); } catch { return false; }
        return names.slice(0, 200).some((n) => {
          const f = path.join(d, n);
          try { return fs.statSync(path.resolve(cwd, f)).isDirectory() ? depth < 3 && walk(f, depth + 1) : hits(f); } catch { return false; }
        });
      };
      if (walk(m[1], 0)) return true;
    }
  }
  return false;
}

// Writing commands whose arguments or redirects resolve into the owner's state, from the command's own directory.
function writesResolvedState(commands, projectDir, cwd0 = projectDir) {
  let cwd = cwd0;
  for (const { argv, redirects } of commands) {
    const cmd = path.basename(argv[0] ?? '');
    if (['cd', 'pushd'].includes(argv[0])) { if (argv[1] && argv[1] !== '-') cwd = path.resolve(cwd, argv[1]); continue; }
    const writes = WRITE_VERBS.has(cmd) || (cmd === 'git' && ['rm', 'mv', 'restore', 'checkout', 'clean', 'apply'].includes(argv[1]))
      || (cmd === 'sed' && argv.some((a) => /^-[a-zA-Z]*i/.test(a)));
    const candidates = [...redirects, ...(writes ? argv.slice(1) : [])];
    if (candidates.some((c) => resolvesToState(c, cwd, projectDir))) return true;
  }
  return false;
}

const WRITING_MCP = /write|edit|create|move|copy|append|delete|remove|symlink/i;
function stringsIn(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsIn(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => stringsIn(x, out));
  return out;
}

function holdVerdict(event, mode, projectDir = process.cwd()) {
  const name = event.tool_name ?? '';
  const input = event.tool_input ?? {};
  const cwd = event.cwd ?? projectDir;
  if (EDIT_TOOLS.has(name)) {
    const file = input.file_path ?? input.notebook_path ?? '';
    if (mentionsMode(file) || resolvesToState(file, cwd, projectDir)) return deny(OWNER_ONLY);
  }
  if (name.startsWith('mcp__') && WRITING_MCP.test(name) && stringsIn(input).some((v) => mentionsMode(v) || resolvesToState(v, cwd, projectDir))) {
    return deny(OWNER_ONLY);
  }
  if (name === 'Bash') {
    const command = String(input.command ?? '');
    const commands = parseCommands(command);
    if (runsOwnerSet(commands) || touchesModeFile(commands) || writesResolvedState(commands, projectDir, cwd)) return deny(OWNER_ONLY);
    if (runsHook(commands, command)) return deny(HOOK_RUN);
    if (startsClaudeSession(commands, command)) return deny(START_SESSION);
    if (writesStateFromCode(command, commands, projectDir, cwd)) return deny(WORK_CODE);
  }
  return mode.stopped ? stoppedVerdict(event) : ok;
}

// --- Stop: a closing permission question while run-unattended ---

const PERMISSION = new RegExp(String.raw`\b(?:shall i|do you want me to|want me to|would you like me to|may i|can i|ready for me to|`
  + String.raw`should i (?:go ahead|proceed|continue|start|push|merge|publish|open|run|do|move on|begin|keep|carry on)|`
  + String.raw`ok(?:ay)? to (?:proceed|continue|go ahead|start|push|merge|publish))\b`, 'i');
const LET_ME_KNOW = /\blet me know (?:if|whether) (?:you(?:'d| would) like me to|you want me to|i should)\b/i;

// Only the closing paragraph counts: a question asked earlier and answered in the same message is not a stop to ask.
function asksPermission(text) {
  const paragraphs = normal(text).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const last = paragraphs[paragraphs.length - 1] ?? '';
  if (LET_ME_KNOW.test(last)) return true;
  return last.split(/(?<=[.?!])\s+/).some((s) => s.trim().endsWith('?') && PERMISSION.test(s));
}

const hasOwnerDecision = (text) => /^\s*(?:[-*>]\s*)?(?:\*\*)?owner decision(?:\*\*)?:/im.test(String(text ?? ''));

const textOf = (content) => (typeof content === 'string' ? content
  : (Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n') : ''));

// The closing message: the Stop event's own field where the host sends it, else the transcript's last assistant text.
function lastAssistantText(event) {
  if (typeof event.last_assistant_message === 'string') return event.last_assistant_message;
  if (!event.transcript_path) return '';
  let raw;
  try { raw = fs.readFileSync(event.transcript_path, 'utf8'); } catch { return ''; }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    const msg = entry?.message;
    if ((entry?.type === 'assistant' || msg?.role === 'assistant') && textOf(msg?.content).trim()) return textOf(msg.content);
  }
  return '';
}

const UNATTENDED_REASON = 'The owner said to run without asking (run-unattended). Do not end the turn to ask permission for a step inside '
  + 'the agreed work: do it now. If what you are asking is an owner gate, an owner-only decision (spend, secrets, legal, scope) '
  + 'or a hard-to-reverse action that needs confirmation, end the turn with a line starting `Owner decision:` that says exactly what is needed.';

module.exports = {
  MODE_FILE, classifyPrompt, isOwnerPrompt, readMode, setMode, applyPrompt, noticeFor, holdVerdict,
  asksPermission, hasOwnerDecision, lastAssistantText, UNATTENDED_REASON,
  sessionKind, isClaudeProcess, startsClaudeSession, writesStateFromCode,
};
