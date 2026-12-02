# Roadmap

Each phase ends on a measured result. If the numbers do not improve, stay in the phase.

Track these from the start, per ticket: human interventions, rework after review, defects found after merge, cost, and time to accepted.

| Phase | Build | Exit criterion |
|---|---|---|
| 0. Make the foundation green (done: all 1047 harness tests pass locally; CI `harness-tests` runs them on pull requests) | Fixed or removed the 17 inherited tests that referenced claude-setup-only files. Added CI that runs the harness tests. | The harness test suite passes in this repository, in CI, on a pull request. |
| 1. One team, one repo, tickets only | Run the single-ticket loop on well-specified tickets in a real repository. | A few dozen gated tickets, and most pass human review without rework. |
| 2. Raise the gate | Hidden holdout, contract tests, integration tests on the merged result, security and dependency scans. | Measure how often a green ticket still fails review or production. Drive that rate down. |
| 3. Parallelize | Isolated workers, merge queue, conflict policy, dollar cap. | Merged results do not break each other, and spend stays inside the cap. |
| 4. Spec layer | Agents draft specs and ticket graphs from a human-approved architecture. | Humans approve drafts with few changes. |
| 5. Scale outward | More repositories and teams, audit trail, access controls. | Compliance review passes. |

## Engine

Start on Claude Code with this harness. Revisit an agent engine you control (for example deepseek-harness, whose `agent/turn-stopping` event can host a Stop gate, see [ADR-0001](adr/0001-engine-choice.md)) only when a measured bottleneck needs replayable logs, swappable parts or control of the loop.
