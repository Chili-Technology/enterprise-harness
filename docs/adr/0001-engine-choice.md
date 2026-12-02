# ADR-0001: Start on Claude Code, defer a custom engine

Status: accepted

## Context

Two options were compared. A large TypeScript agent engine (deepseek-harness) gives replayable session logs, swappable parts, cache-aware history and control of the loop. It needs Node 24, a large install and a model key, is a developer preview with breaking changes expected, and has no definition of done. A harness layered on Claude Code (claude-setup) runs on plain Node today and implements an external judge of done and loop budgets, but can only constrain the agent through hooks and settings.

A Stop hook written for Claude Code maps onto deepseek-harness's `agent/turn-stopping` event through its experimental `dsh-hooks-claude-code` adapter. The gate script returned the expected block and release decisions against that adapter's payload in a toy test. The full model loop was not run.

## Decision

Build on Claude Code and this harness first. Do not adopt a custom engine until a measured bottleneck requires one.

## Consequences

- Running quickly, with logic that can be read in full.
- Limited to hooks and settings. History building, cache behaviour and tool dispatch cannot be changed.
- Known adapter gaps if the engine is revisited: it always sends `stop_hook_active: false`, so a hook relying on that flag can force continuation indefinitely; the payload carries no `cwd` and an empty `transcript_path`.
