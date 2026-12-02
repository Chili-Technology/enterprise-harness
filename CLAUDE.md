# enterprise-harness

A setup for running coding agents on large work: ticket-sized tasks, a verify gate the agent cannot edit, and humans owning irreversible decisions. See `README.md`, `docs/architecture.md` and `docs/roadmap.md`.

- Always-loaded rules are in `.claude/rules/`; shared terms are in `GLOSSARY.md`.
- Run the harness tests with `node --test .claude/harness/test/*.test.js`.
