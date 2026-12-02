# Architecture

This is a design, not a description of working software. The status column says what exists.

## Principle

An enterprise product is larger than one agent's context. Scale comes from three things, not from a smarter agent:

1. **Decomposition.** Split work into tickets small enough for one agent, along module boundaries with written contracts.
2. **Verification that can be trusted.** Every ticket passes a gate the agent cannot edit, read around or talk past.
3. **Humans at irreversible decisions.** Architecture, security, data and releases get a human. Typing code does not.

## Layers

```
Humans       architecture · contracts · security · acceptance · release
   |
Spec layer   spec issue -> ticket graph with blockers · ADRs · glossary · interface contracts
   |
Scheduler    picks unblocked tickets, runs several in parallel
   |
Workers      one agent per ticket, own worktree and container, one gated loop each
   |
Gate         unit · contract · integration · e2e · mutation · hidden holdout · security scan · perf budget
   |
Integration  PR -> CI -> merge queue -> staged rollout behind feature flags
   |
Telemetry    cost, interventions, failure categories per ticket -> improve the harness
```

| Layer | Needs | Status |
|---|---|---|
| Spec layer | Specs as issues, tickets as sub-issues with blockers, ADRs, glossary | Templates and glossary here. Task-list generation is in the inherited harness (`tasks-sync`). |
| Single-ticket loop | Stop gate, iteration cap, stall breaker, time budget, no-progress breaker, commit gate, checkpoints | Inherited from claude-setup. Gate behaviour was exercised on a toy repo; see Known issues in the README for what does not yet pass here. |
| Gate: strong verify | Skipped-test rejection, replicate runs, type check, coverage, test quality, hidden holdout, mutation | Inherited. Node `node:test` projects; a JUnit adapter covers Vitest and Playwright. |
| Gate: contract and integration | Tests of the merged result, not just each ticket | **Not built.** |
| Gate: security and performance | SAST, dependency scan, performance budgets | **Not built.** |
| Parallel workers | Fan-out with isolated worktrees and containers | **Not built.** |
| Merge orchestration | Merge queue, conflict handling between parallel tickets | **Not built.** |
| Isolation | Container or microVM per worker, least-privilege credentials, audit log | **Not built.** Deny rules and the Claude Code sandbox only. |
| Cost control | Per-ticket cost, dollar cap | Per-phase cost measurement inherited. **No dollar cap.** |
| Harness feedback | Find recurring failures, change one rule or agent, re-measure | Inherited (`/harness-improve`, `tune.js`). |

## What this does not solve

- **Cross-cutting design.** Agents work well inside a contract and poorly at inventing it. Humans own module boundaries and data models.
- **Integration drift.** Tickets that each pass their own gate can still break each other.
- **Legacy behaviour.** Characterization tests must exist before agents change code nobody understands.
- **Compliance and access.** Audit trails and approvals are organisation-specific.
- **Gate quality.** The system is as trustworthy as its gate, so the gate needs an owner.
