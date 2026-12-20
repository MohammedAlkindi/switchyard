// Replays real merge commits and asks what a conflict check before the merge would have said.
// Method, results and limits: README.md beside this file.
//
//   node scripts/merge-replay/replay.mjs --clones <dir> [--limit 2000] [--out results]
//
// <dir> holds bare clones named <repo>.git; the commits replayed are pinned in repos.json.
// The git calls use the same merge (`git merge-tree --write-tree`) and the same
// changed-file rule (merge base to tip, no rename detection) as `fleet check`, in batch
// mode, so thousands of merges need a handful of processes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};

function git(dir, args, input) {
  const r = spawnSync('git', ['-C', dir, ...args], { input, maxBuffer: 2 ** 31 - 1, encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.slice(0, 400)}`);
  return r.stdout;
}

/** The commit graph, with a best-common-ancestor search that needs no process per merge. */
export function loadGraph(dir, head) {
  const commits = new Map();
  const lines = git(dir, ['log', '--topo-order', '--format=%H %T %P', head]).trim().split('\n');
  lines.forEach((line, order) => {
    const [oid, tree, ...parents] = line.split(' ');
    commits.set(oid, { tree, parents, order });
  });
  return commits;
}

/** Best common ancestors of two commits. Children come before parents in `order`. */
export function mergeBases(commits, a, b) {
  const LEFT = 1;
  const RIGHT = 2;
  const STALE = 4;
  const flags = new Map();
  const heap = [];
  const push = (oid, flag) => {
    const before = flags.get(oid) ?? 0;
    if ((before | flag) === before) return;
    flags.set(oid, before | flag);
    if (before !== 0) return;
    heap.push(oid);
    for (let i = heap.length - 1; i > 0; ) {
      const up = (i - 1) >> 1;
      if (commits.get(heap[up]).order <= commits.get(heap[i]).order) break;
      [heap[up], heap[i]] = [heap[i], heap[up]];
      i = up;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        let least = i;
        for (const c of [2 * i + 1, 2 * i + 2]) {
          if (c < heap.length && commits.get(heap[c]).order < commits.get(heap[least]).order) least = c;
        }
        if (least === i) break;
        [heap[least], heap[i]] = [heap[i], heap[least]];
        i = least;
      }
    }
    return top;
  };
  push(a, LEFT);
  push(b, RIGHT);
  const bases = [];
  while (heap.some((oid) => !(flags.get(oid) & STALE))) {
    const oid = pop();
    let flag = flags.get(oid);
    if ((flag & (LEFT | RIGHT)) === (LEFT | RIGHT)) {
      if (!(flag & STALE)) bases.push(oid);
      flag |= STALE;
    }
    for (const parent of commits.get(oid).parents) if (commits.has(parent)) push(parent, flag);
  }
  return bases;
}

/** `git merge-tree --stdin` for [base, ours, theirs] triples: { clean, tree, files }. */
export function mergeAll(dir, triples) {
  if (triples.length === 0) return [];
  const input = triples.map(([base, ours, theirs]) => `${base} -- ${ours} ${theirs}\n`).join('');
  const out = git(dir, ['merge-tree', '--write-tree', '--stdin', '-z', '--name-only', '--no-messages'], input);
  const fields = out.split('\0');
  const results = [];
  for (let i = 0; i < fields.length - 1; ) {
    const clean = fields[i++] === '1';
    const tree = fields[i++];
    const files = [];
    while (fields[i] !== '') files.push(fields[i++]);
    i++;
    results.push({ clean, tree, files });
  }
  if (results.length !== triples.length) {
    throw new Error(`merge-tree answered ${results.length} of ${triples.length} merges`);
  }
  return results;
}

/** Files that differ between each pair of trees, no rename detection. */
export function changedAll(dir, pairs) {
  const unique = [...new Set(pairs.map((p) => p.join(' ')))].filter((p) => {
    const [x, y] = p.split(' ');
    return x !== y;
  });
  const sets = new Map();
  if (unique.length > 0) {
    const out = git(dir, ['diff-tree', '--stdin', '-r', '-z', '--name-only', '--no-renames'], unique.join('\n') + '\n');
    // Each answer starts with the pair it belongs to, on a line of its own.
    let current;
    for (let field of out.split('\0')) {
      const header = /^([0-9a-f]{40} [0-9a-f]{40})\n/.exec(field);
      if (header) {
        current = new Set();
        sets.set(header[1], current);
        field = field.slice(header[0].length);
      }
      if (field !== '') current.add(field);
    }
  }
  return pairs.map((p) => sets.get(p.join(' ')) ?? new Set());
}

const overlap = (a, b) => [...a].filter((f) => b.has(f));

/** Files many unrelated changes touch: changelogs, lockfiles, configuration, CI, docs. By name only. */
const HOUSEKEEPING =
  /(^|\/)(change(s|log)|history|news|authors)[^/]*$|(^|\/)\.[^/]+|lock(file)?(\.[a-z]+)?$|\.(md|rst|txt|toml|cfg|ini|ya?ml|json|lock)$|(^|\/)(docs?|changelog)\//i;

/** 95% Wilson interval for k of n. */
export function wilson(k, n) {
  if (n === 0) return null;
  const z = 1.959964;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (mid - half) / d), Math.min(1, (mid + half) / d)];
}

function replayRepo(dir, head, limit) {
  const commits = loadGraph(dir, head);
  const counts = { merges: 0, skippedOctopus: 0, skippedBases: 0, notConcurrent: 0 };

  const merges = [];
  for (let oid = head; oid && merges.length + counts.notConcurrent < limit; oid = commits.get(oid).parents[0]) {
    const { parents } = commits.get(oid);
    if (parents.length < 2) continue;
    counts.merges++;
    if (parents.length > 2) {
      counts.skippedOctopus++;
      continue;
    }
    const bases = mergeBases(commits, parents[0], parents[1]);
    if (bases.length !== 1) {
      counts.skippedBases++;
      continue;
    }
    // The target had not moved since the branch forked: nothing to conflict with.
    if (bases[0] === parents[0] || bases[0] === parents[1]) {
      counts.notConcurrent++;
      continue;
    }
    merges.push({ oid, base: bases[0], ours: parents[0], theirs: parents[1] });
  }

  // Part 1: file overlap against a simulated merge, for each merge that really happened.
  const tree = (oid) => commits.get(oid).tree;
  const ours = changedAll(dir, merges.map((m) => [tree(m.base), tree(m.ours)]));
  const theirs = changedAll(dir, merges.map((m) => [tree(m.base), tree(m.theirs)]));
  const simulated = mergeAll(dir, merges.map((m) => [m.base, m.ours, m.theirs]));
  const pairs = merges.map((m, i) => ({
    merge: m.oid,
    shared: overlap(ours[i], theirs[i]).length,
    housekeeping: overlap(ours[i], theirs[i]).every((f) => HOUSEKEEPING.test(f)),
    conflict: !simulated[i].clean,
    conflictOutsideShared:
      !simulated[i].clean && overlap(new Set(simulated[i].files), new Set(overlap(ours[i], theirs[i]))).length === 0,
    sameTree: simulated[i].tree === tree(m.oid),
  }));

  // Part 2: three branches that were open at the same time, taken from three merges in a
  // row. All three forked from commits already on the target when the first was merged.
  const triples = [];
  for (let i = 0; i + 2 < merges.length; i += 3) {
    const [third, second, first] = [merges[i], merges[i + 1], merges[i + 2]];
    const start = first.ours;
    const heads = [first.theirs, second.theirs, third.theirs];
    const bases = heads.map((h) => mergeBases(commits, start, h));
    const pairBases = [[0, 1], [0, 2], [1, 2]].map(([a, b]) => mergeBases(commits, heads[a], heads[b]));
    if ([...bases, ...pairBases].some((b) => b.length !== 1)) continue;
    // A head built on another head is not a separate agent.
    if (bases.some((b, k) => b[0] === heads[k]) || pairBases.some(([b]) => heads.includes(b))) continue;
    triples.push({ start, heads, bases: bases.map((b) => b[0]), pairBases: pairBases.map((b) => b[0]) });
  }
  const pairwise = mergeAll(
    dir,
    triples.flatMap((t) => [
      [t.pairBases[0], t.heads[0], t.heads[1]],
      [t.pairBases[1], t.heads[0], t.heads[2]],
      [t.pairBases[2], t.heads[1], t.heads[2]],
    ]),
  );
  const headFiles = changedAll(dir, triples.flatMap((t) => t.heads.map((h, k) => [tree(t.bases[k]), tree(h)])));
  const branchPairs = triples.flatMap((t, i) =>
    [[0, 1], [0, 2], [1, 2]].map(([a, b], k) => ({
      shared: overlap(headFiles[3 * i + a], headFiles[3 * i + b]).length,
      clean: pairwise[3 * i + k].clean,
    })),
  );
  // Merge them onto the target one after another, each onto the result of the last.
  const one = mergeAll(dir, triples.map((t) => [t.bases[0], t.start, t.heads[0]]));
  const two = mergeAll(dir, triples.map((t, i) => [t.bases[1], one[i].tree, t.heads[1]]));
  const three = mergeAll(dir, triples.map((t, i) => [t.bases[2], two[i].tree, t.heads[2]]));
  const alone = mergeAll(
    dir,
    triples.flatMap((t) => [[t.bases[1], t.start, t.heads[1]], [t.bases[2], t.start, t.heads[2]]]),
  );
  const sequences = triples.map((t, i) => ({
    heads: t.heads,
    pairsClean: pairwise.slice(3 * i, 3 * i + 3).every((r) => r.clean),
    aloneClean: one[i].clean && alone[2 * i].clean && alone[2 * i + 1].clean,
    sequenceClean: one[i].clean && two[i].clean && three[i].clean,
  }));
  return { head, counts, pairs, sequences, branchPairs };
}

function summarize(repo, { head, counts, pairs, sequences, branchPairs }) {
  const shared = pairs.filter((p) => p.shared > 0);
  const conflicts = pairs.filter((p) => p.conflict);
  const clean = pairs.filter((p) => !p.conflict);
  const safe = sequences.filter((s) => s.pairsClean && s.aloneClean);
  return {
    repo,
    head,
    ...counts,
    concurrent: pairs.length,
    shared: shared.length,
    conflicts: conflicts.length,
    sharedButClean: shared.filter((p) => !p.conflict).length,
    sharedButCleanHousekeeping: shared.filter((p) => !p.conflict && p.housekeeping).length,
    conflictsWithoutSharedFile: conflicts.filter((p) => p.shared === 0).length,
    cleanMatchingHistory: clean.filter((p) => p.sameTree).length,
    branchPairsClean: branchPairs.filter((p) => p.clean).length,
    branchPairsCleanShared: branchPairs.filter((p) => p.clean && p.shared > 0).length,
    branchPairsConflict: branchPairs.filter((p) => !p.clean).length,
    branchPairsConflictNoShared: branchPairs.filter((p) => !p.clean && p.shared === 0).length,
    triples: sequences.length,
    triplesAllChecksClean: safe.length,
    triplesThatStillConflict: safe.filter((s) => !s.sequenceClean).length,
  };
}

const pct = (x) => `${(100 * x).toFixed(1)}%`;
const share = (k, n) => {
  const ci = wilson(k, n);
  return ci ? `${k} / ${n} (${pct(k / n)}, ${pct(ci[0])} to ${pct(ci[1])})` : `${k} / 0`;
};

function report(rows, meta) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  const landed = (r) => r.concurrent - r.conflicts;
  const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
  const rates = rows.map((r) => r.sharedButClean / landed(r)).sort((a, b) => a - b);
  const table = (head, body) => [line(head), line(head.map(() => '---')), ...body.map(line)].join('\n');
  return `# Merge replay results

Generated by \`scripts/merge-replay/replay.mjs\`. Do not edit by hand.

${meta.git}; Node ${meta.node}; ${meta.platform}; up to ${meta.limit} two-parent merges per repository,
newest first, from the pinned commit. Brackets are 95% Wilson intervals within one repository.

## Primary: needless warnings

Merges that git can do by itself. A false alarm is one of these where both sides changed a common
file. Housekeeping: every shared file is a changelog, lockfile, configuration, CI or docs file, by name.

${table(
  ['Repository', 'Clean merges', 'False alarms, shared-file rule', 'Of those, only housekeeping files'],
  rows.map((r) => [
    r.repo,
    landed(r),
    share(r.sharedButClean, landed(r)),
    `${r.sharedButCleanHousekeeping} / ${r.sharedButClean} (${pct(r.sharedButCleanHousekeeping / r.sharedButClean)})`,
  ]),
)}

Per repository: ${pct(rates[0])} to ${pct(rates.at(-1))}. All repositories together: ${sum((r) => r.sharedButClean)} of ${sum(landed)}.

## Added after seeing the first table: two branches open at the same time

Above, one side is everything that landed on the target since the branch forked. Here each side is
one branch, taken from the triples below, which is closer to two agents.

${table(
  ['Repository', 'Pairs that merge clean', 'False alarms, shared-file rule', 'Pairs that conflict', 'Conflicts with no shared file'],
  rows.map((r) => [
    r.repo,
    r.branchPairsClean,
    share(r.branchPairsCleanShared, r.branchPairsClean),
    r.branchPairsConflict,
    r.branchPairsConflictNoShared,
  ]),
)}

All repositories together: ${share(sum((r) => r.branchPairsCleanShared), sum((r) => r.branchPairsClean))}.
Pairs from one triple are not independent, so the brackets are too narrow.

## The merges that do conflict

Not an estimate of how often conflicts happen: see "Limits" in the README.

${table(
  ['Repository', 'Concurrent merges', 'Conflicted', 'Conflicted with no shared file'],
  rows.map((r) => [r.repo, r.concurrent, r.conflicts, r.conflictsWithoutSharedFile]),
)}

## Check on the method

When the simulated merge was clean, how often it equals the tree the project committed.

${table(
  ['Repository', 'Same tree', 'Skipped: more than one merge base', 'Skipped: octopus', 'Not concurrent'],
  rows.map((r) => [
    r.repo,
    share(r.cleanMatchingHistory, landed(r)),
    r.skippedBases,
    r.skippedOctopus,
    r.notConcurrent,
  ]),
)}

## Three branches

Every pair merges clean and each branch merges clean with the target, but merging all three in
order conflicts.

${table(
  ['Repository', 'Triples', 'All checks clean', 'Still conflicted in sequence'],
  rows.map((r) => [r.repo, r.triples, r.triplesAllChecksClean, share(r.triplesThatStillConflict, r.triplesAllChecksClean)]),
)}
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const clones = arg('--clones');
  if (!clones) throw new Error('usage: replay.mjs --clones <dir with bare clones>');
  const limit = Number(arg('--limit', '2000'));
  const out = path.resolve(here, arg('--out', 'results'));
  mkdirSync(out, { recursive: true });
  const rows = [];
  for (const { repo, head } of JSON.parse(readFileSync(path.join(here, 'repos.json'), 'utf8'))) {
    const started = Date.now();
    const row = summarize(repo, replayRepo(path.join(clones, `${path.basename(repo)}.git`), head, limit));
    rows.push(row);
    console.log(`${repo}: ${row.concurrent} merges, ${row.triples} triples, ${Math.round((Date.now() - started) / 1000)} s`);
  }
  const meta = {
    git: spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout.trim(),
    node: process.version,
    platform: process.platform,
    limit,
  };
  writeFileSync(path.join(out, 'summary.json'), `${JSON.stringify({ meta, rows }, null, 2)}\n`);
  writeFileSync(path.join(out, 'summary.md'), report(rows, meta));
}
