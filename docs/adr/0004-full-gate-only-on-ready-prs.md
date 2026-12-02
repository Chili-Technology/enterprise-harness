# ADR-0004: The full gate runs only on ready pull requests

Status: accepted (inherited from claude-setup, where it was recorded as #105)

## Context

CI minutes cost money, and an agent pushing to a draft pull request many times would re-run an expensive gate each time.

## Decision

Fast checks (`harness-tests`, `secret-scan`, and `protected-files` in a product) run on every pull request event and on pushes to `main`. The full gate runs only on a pull request that is not a draft, and on a manual run. Open pull requests as drafts and mark them ready once the work is pushed. A push to `main` after a merge runs the fast checks only, because the ruleset's strict up-to-date setting means the merged tree already passed.

A pull request that changes only documentation (`docs/`, `*.md`, never a protected path) skips the gate's steps through `bin/docs-only.js`.

## Consequences

- Job names stay stable, so the ruleset's required checks keep matching.
- `strict_required_status_checks_policy` must stay true; the skip after a merge relies on it.
- This repository has no full-gate job yet. Today the fast checks are the whole CI; a heavier gate is a roadmap phase 2 item.
