# Glossary

The terms this product uses. Code, docs, issues and tests use these words; a change that introduces or changes a term updates this file in the same pull request.

**Spec issue**:
A GitHub issue holding the agreed spec for one feature. Its tickets are its sub-issues.
_Avoid_: PRD, epic

**Ticket**:
A sub-issue describing one vertical slice that one agent can build and check in one session.
_Avoid_: story, card

**Blocker**:
A ticket that must close before another can start.
_Avoid_: dependency

**AFK**:
A ticket an agent can finish alone (label `afk`).

**HITL**:
A ticket that needs a human: a product decision, credentials, manual QA or visual judgement (label `hitl`).

**Gate**:
The verify command and its checks. Work is done only when the gate passes.
_Avoid_: CI check (a gate also runs locally during a run)

**Holdout**:
Acceptance tests kept where the agent cannot read them. The agent is told only how many fail.
_Avoid_: hidden tests

**Run**:
One gated attempt to finish a ticket, from start until the gate passes or a budget halts it.
_Avoid_: session (a session is one conversation; a run can span several)

**Budget**:
A limit that halts a run: iterations, repeated identical failures, wall-clock time, or no progress.

**Worker**:
One agent working one ticket in its own worktree.

**One-way door**:
A decision that is hard to reverse. A human decides it.

**Dark run**:
A run the owner starts by writing "dark run" (or `harness: dark`) in their own prompt or comment. From then on the agent carries out all development, build and related work autonomously, with no owner intervention, until the product is complete. The owner grants this permission for the whole run. It skips the product gates (`spec-approved`, `accepted`), and the agent decides one-way items itself and logs each decision. The hard limits (hooks, deny rules in `.claude/settings.json`) and the merge rules in `.claude/rules/ecc-common/working.md` still apply, so work that needs a human merge ends the turn on a line starting `Owner decision:`. Only the owner starts or ends it; an agent never sets this state.
_Avoid_: unattended run (that is "run without me": it only stops the agent from asking permission inside agreed work and keeps the product gates)
