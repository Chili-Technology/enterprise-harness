# Owner decisions

Decisions the owner made once, by category (see `.claude/rules/ecc-common/working.md`). An entry counts when the owner wrote it or approved the pull request that adds it.

## 2026-12-02: dark run may merge without owner supervision, size L and XL included

- **Source:** the owner's message that started the dark run: "harness: dark with PR size L or XL are also merge without owner supervise". Recorded by an agent; takes effect when the owner merges the pull request that adds this file.
- **Decision:** while a dark run is active (`.harness/owner-mode.json` has `dark: true`), an agent may merge its own pull requests when the required checks pass, including size L and XL. The owner does not supervise those merges.
- **Still needs a human, because the owner did not lift them:** one-way doors, and changes touching auth, payments, data migrations, `.github/`, deploy, secrets, settings or published user text. An agent ends the turn on a line starting `Owner decision:` for these.
- **Unchanged:** the hard limits (hooks, deny rules in `.claude/settings.json`), the `foundation-rule` ruleset (pull request and `harness-tests`, `secret-scan` required), the cap of 3 open PRs, and one ticket per session.
- **Ends:** when the owner clears the dark run (`harness: attended`) or says "stop".
