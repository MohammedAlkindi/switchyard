# Research roadmap, 2026-12

Five questions for the next 6 to 12 months. Each names the evidence that would answer it. Protocols are
written before outcomes, every number comes with the command or data that produced it, and a result is
reported whichever way it goes.

## 1. When two coding-agent pull requests are in flight together, what share of shared-file warnings fall on pairs that Git merges cleanly?

Why: the README says Fleet tries the merge "instead of warning about every shared file". The evidence for that
so far is a replay of merges written mostly by people ([scripts/merge-replay](../scripts/merge-replay/README.md)).

Evidence: Git's merge verdicts, computed first-hand, on the pairs of agent pull requests that were open at the
same time in Xu et al. 2026 ([arXiv 2607.04697](https://arxiv.org/abs/2607.04697), a preprint), compared with
Fleet's `--files-only` rule rebuilt from GitHub data, under a protocol fixed before any outcome and checked by
an outside reader. The design has been reviewed; it has not run.

## 2. How many conflicts between agent branches come from the base each branch carries, rather than from the agents' own edits, and does syncing first remove them?

Evidence: the breakdown of conflicts by cause from question 1, then a run inside Fleet with agents spawned from
one base, checked with and without `fleet sync` before `fleet check`.

## 3. Can a new user reach a first `fleet check` result unaided in under 10 minutes?

Evidence: timed sessions with at least five people from outside the project, on their own machines, following
the README. Recorded per person: the time to the first result and the step where they stopped, if they did.

## 4. Can Fleet keep its undo records where an agent working in a worktree cannot change them unnoticed?

Evidence: adversarial tests in which a process running as the agent edits Fleet's records and branches, with
each attempt recorded as detected or not, against the trust boundary in
[docs/architecture.md](../docs/architecture.md).

## 5. What does idle time cost in cache-billed agent sessions?

Evidence: ContextBill's accounting on session transcripts under a fixed protocol, at the providers' published
prices on a stated date, with the transcripts' selection written down before the totals are computed.
