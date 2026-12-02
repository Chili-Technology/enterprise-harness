# Git

- Commit messages: `<type>: <description>` with types feat, fix, refactor, docs, test, chore, perf, ci.
- PR descriptions cover the full branch (`git diff <base>...HEAD`), not just the last commit, and include a test plan.
- Never push to the default branch directly; work on a feature branch.
- A PR that fixes a defect in an earlier merged PR has a line `Repairs #<N>` on its own in the PR body (one line per PR repaired). The run record counts these (#207). A revert is a commit that starts `Revert "` and names the PR as `#<N>`.
- Open PRs as drafts (fast checks only) and mark them ready when the work is pushed; that starts the full gate (ADR-0004).
