# Merge replay: shared files against a simulated merge

The simplest check for parallel agents is "did two of them change the same file?". `fleet check`
goes further and merges the branches in memory. This replays real merges to see what the extra
step buys.

**Answer.** It saves a lot of needless warnings. Git can merge 5,058 of these 5,168 merges by itself.
A rule that blocks on any shared file would have stopped 21.5% to 50.8% of those 5,058, depending on
the repository, or 6.8% to 35.1% when each side is a single branch. The rule missed none of the 110
conflicts in the main comparison, but 7 of the 12 between single branches, explained below.
Full tables: [results/summary.md](results/summary.md).

## Method

- Six public repositories that keep merge commits, pinned in [repos.json](repos.json): requests,
  flask, pytest, webpack, cargo and clap. They were chosen for their merge histories and for mixing
  languages, before any result was seen. They are not a random sample.
- Up to 2,000 two-parent merges each, newest first along the main line. A merge counts when both sides had
  moved since they split. Merges with several merge bases or more than two parents are skipped, and
  do not use up the 2,000.
- For each one: the files each side changed since the merge base, and `git merge-tree --write-tree`
  on the two parents. Both follow the rules in `packages/switchyard/src/lib/git.ts` and
  `mergetree.ts`.
- **False alarm:** the two sides share a changed file, but Git merges them by itself. The simulated
  merge cannot raise a false alarm by this definition, so no rate is given for it.
- **Check on the method:** the simulated result should equal the tree the project committed. It did
  for all 5,058 clean merges. This is a weak check, because the original merges used closely related
  Git code. It shows that the replay is set up correctly, not that the merged code works.

The first table was fixed as the main result after a 200-merge trial and before the full run. The
trial showed that conflict rates from this data would mislead, so the question became false alarms.

## Two closer looks

**Two branches open at the same time.** In the main table one side is everything that landed since
the branch split, which is more than one agent's work. Comparing single branches instead gives a
lower rate: 377 of 1,758 pairs (21.4%), from 6.8% to 35.1% by repository. This table was added after
seeing the first one.

**Three branches.** Branches can be clean in pairs and still conflict when merged one after another.
That did not happen in the 581 triples where every check was clean. It can happen, so Fleet still
tells you to check again after each merge, but this data suggests it is rare.

**A conflict between two agents can come from neither.** 12 of the 1,770 branch pairs conflict, and 7
of those 12 share no changed file. In the five from flask, one branch conflicts with newer main-line
commits that the other already contains. `fleet check` reports this as a conflict between the two
agents. `fleet sync` on the older one is the fix. The other two were not examined.

## Limits

- **This does not say how often conflicts happen.** Projects usually ask for conflicts to be fixed on
  the branch before merging, or use a merge queue that enforces it, so merges that landed are the
  easy ones. Three of the six repositories show no conflict at all. Flask has 90 of the 110.
- The authors are mostly people, not coding agents, and the branches were not written at the same
  moment.
- A clean merge is not working code. Nothing here was compiled or tested.
- In 17.9% to 64.8% of the false alarms, by repository, every shared file is a changelog, lockfile,
  configuration, CI or docs file, judged by name. A rule that skipped such files would raise fewer
  false alarms than the one tested here.
- Pairs from one repository, and above all from one triple, are not independent. Read the range across
  repositories, not the pooled figure.

## Reproduce

About 600 MB of clones and a few minutes. Needs Git 2.45 or later, for merging trees in batch mode.

```sh
mkdir clones
for r in psf/requests pallets/flask pytest-dev/pytest webpack/webpack rust-lang/cargo clap-rs/clap; do
  git clone --bare --single-branch --no-tags https://github.com/$r.git clones/$(basename $r).git
done
node scripts/merge-replay/replay.mjs --clones clones
```

Other tools do pairwise merge checks too. [The survey](../../research/2026-11-switchyard-landscape.md)
lists them.
