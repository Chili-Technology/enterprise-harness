# ADR-0002: A gate the agent cannot edit decides when work is done

Status: accepted

## Context

An agent declares work finished when it believes it is. At enterprise scale, with many tickets running unattended, that belief is the main source of unreviewed wrong work.

## Decision

A ticket is done only when its verify command exits 0. The agent cannot stop earlier, cannot edit the verify command or acceptance tests, and cannot read hidden holdout tests. Loop budgets (iterations, repeated identical failures, wall-clock, no progress) halt a run that is stuck instead of letting it continue.

Running with a weaker gate than the project's standard requires a recorded decision naming who decided and why.

## Consequences

- The gate is the product's most important component. It needs an owner and regular audit.
- Anything the gate cannot test, such as design quality or fitness for purpose, still needs a human.
