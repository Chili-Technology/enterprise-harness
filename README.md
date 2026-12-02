# enterprise-harness

A setup for running coding agents on large software work, built around one idea: **agents do ticket-sized work, a gate they cannot tamper with decides when it is done, and humans own the irreversible decisions.**

## Status

Early foundation. Nothing here has been proven at enterprise scale, and this repository makes no such claim. The roadmap below says what has to be measured before each phase counts as done.

What exists today is the single-ticket loop, inherited from [jyeann/claude-setup](https://github.com/jyeann/claude-setup): a Stop gate, loop budgets, command guards and a strong verify command. What does not exist yet is everything that makes work scale past one agent: parallel workers, merge orchestration, integration and contract verification, and cost caps. See the [roadmap](docs/roadmap.md).

## What is included

| Path | What it is |
|---|---|
| `.claude/harness/` | Guard hooks, the Stop gate, the verify command, loop budgets, checkpoints, tracing. Dependency-free Node. |
| `.claude/rules/` | Five short always-loaded rules (security, testing, working agreement, model routing, git, agents). |
| `.claude/agents/` | `planner`, `architect`, `tdd-guide`, `code-reviewer`, `spec-reviewer`, `security-reviewer`, `harness-improver`. |
| `.claude/commands/` | `/harness-build` and `/harness-improve`. |
| `.claude/skills/engineering-reference/` | On-demand reference the code reviewer reads. |
| `docs/` | [Architecture](docs/architecture.md), [roadmap](docs/roadmap.md), decision records in `docs/adr/`. |
| `.github/ISSUE_TEMPLATE/` | Spec and ticket templates. |
| `GLOSSARY.md` | The terms these docs use. |

## Use it

Copy the harness into a project and start a gated run (this is the claude-setup flow, unchanged):

```bash
node .claude/harness/bin/install.js /path/to/your-project
cd /path/to/your-project
node .claude/harness/bin/harness.js init --verify "npm test" --max 10 --stall 3 --max-minutes 60
```

Restart Claude Code in that project so the hooks load. The agent cannot stop until the verify command exits 0, or a budget halts the run.

## Known issues

- **17 inherited harness tests fail in this repository.** They were copied from claude-setup and check files that only exist there (CI workflows, the standards catalogue, the marketplace manifest, the `design-sessions` skill). Each needs either the file it expects or removal. All 1035 pass in claude-setup. Tracked in the first ticket.
- **Guard false positive across repositories.** When a Claude Code session's primary project is a different repository, the guard that scans scripts for owner state does not recognise this repository's harness files as exempt, and blocks running its own tests. Run sessions with this repository as the primary project.
- **No dollar cap.** Time and iterations are capped. Spend is not.
- **Sandbox needs `bwrap` and `socat`.** Without them only deny rules and shell guards apply.

## Licence and attribution

The harness is copied from claude-setup. Some agents derive from Everything Claude Code (MIT, see `.claude/ECC-LICENSE`).
