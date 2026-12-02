#!/usr/bin/env node
'use strict';
// Records that a human sent a prompt (length only, never the text), and applies the owner's "stop", "continue",
// "run without me" and "ask me first" instructions to .harness/owner-mode.json (#113). It never blocks a prompt;
// what it prints is added to the session's context (the new state, or a reminder that the session is stopped).
// Instructions that lift a hold are applied only from the owner's own session, not one started inside another (#194).
const { readEvent, projectDirOf } = require('../lib/hook-io');
const { logHuman, recordHookError } = require('../lib/trace');
const { applyPrompt, noticeFor, sessionKind } = require('../lib/owner-mode');

const chainRoot = () => Number((process.argv.find((a) => a.startsWith('--chain-root=')) ?? '').slice(13)) || 0;

try {
  const event = readEvent();
  const projectDir = projectDirOf(event);
  logHuman(projectDir, event);
  try {
    const notice = noticeFor(applyPrompt(projectDir, event.prompt, Date.now(), sessionKind(process.ppid, undefined, chainRoot())));
    if (notice) process.stdout.write(`${notice}\n`);
  } catch (err) {
    recordHookError('user-prompt', err, projectDir); // the PreToolUse hold still reads whatever state is on disk
  }
} catch { /* tracing is best-effort */ }
