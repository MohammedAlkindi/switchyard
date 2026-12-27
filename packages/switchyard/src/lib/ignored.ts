import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gitAt } from './git.js';

/**
 * Dependency and cache directories a project regenerates from tracked sources,
 * or that only ever hold downloaded/derived caches. Matched as a path SEGMENT
 * at ANY depth: monorepos (`packages/<pkg>/node_modules`) and Python trees
 * (`a/b/__pycache__`) nest them, and matching only the top segment refused
 * those worktrees every time — which just teaches people to pass `--force`
 * always, reopening the hole this guard exists to close.
 */
const REGENERABLE_ANY_DEPTH = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.pnpm-store',
  '.yarn',
  '.gradle',
  '.turbo',
  '.cache',
  '.ruff_cache',
  '.tox',
  '.nox',
]);

/**
 * Build-output directory names. A directory with one of these names is a build
 * artifact only when a package manifest sits beside it (same parent), so that a
 * monorepo's `packages/<pkg>/dist` is skipped while a user's own folder that
 * merely happens to be named `dist`, with no manifest beside it, is still kept.
 * (Bare `out` is not listed: too often a results directory.)
 */
const BUILD_OUTPUT_DIRS = new Set([
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.output',
  'coverage',
]);

/**
 * Package manifests whose presence beside a build-output directory marks that
 * directory as regenerable from tracked sources.
 */
const PACKAGE_MANIFESTS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'build.gradle',
  'build.gradle.kts',
  'pom.xml',
];

/**
 * OS and tool droppings that are never the agent's irreplaceable work, so
 * blocking a removal over them only trains people to pass `--force`. Matched by
 * basename (and the `.tsbuildinfo` incremental-build suffix).
 */
const JUNK_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/**
 * Files Fleet itself writes into a worktree and rewrites on demand, so losing
 * them with the worktree costs nothing. `.env.fleet` is (re)written by every
 * `spawn --gateway` / `fleet gateway`.
 */
const FLEET_OWN_FILES = new Set(['.env.fleet']);

/**
 * Never read a candidate larger than this just to compare it against its
 * source: treat a bigger file as at-risk (keep it) instead of loading it whole.
 */
const MAX_COMPARE_BYTES = 16 * 1024 * 1024;

/** Cap the per-directory fan-out of a copyOnSpawn tree comparison. */
const MAX_COMPARE_ENTRIES = 4096;

/** Path segments of a forward-slash relative path, empties dropped. */
function segments(rel: string): string[] {
  return rel.split('/').filter((s) => s !== '');
}

/**
 * A cheap, regenerable path a removal need not protect: a dependency/cache
 * segment at any depth, or a build-output directory that sits beside a package
 * manifest (so it is this package's own build, not a user's data folder).
 */
function isRegenerable(rel: string, worktreeDir: string): boolean {
  const segs = segments(rel);
  if (segs.length === 0) return false;
  if (segs.some((s) => REGENERABLE_ANY_DEPTH.has(s))) return true;
  // A build-output directory anywhere in the path, with a package manifest beside
  // it (same parent), is this package's own build; exempt it and anything under
  // it (git reports `dist/` when empty-of-tracked, or `dist/foo` when `dist`
  // holds a tracked file like a .gitkeep).
  for (let i = 0; i < segs.length; i += 1) {
    if (!BUILD_OUTPUT_DIRS.has(segs[i] as string)) continue;
    const parent = path.join(worktreeDir, ...segs.slice(0, i));
    if (PACKAGE_MANIFESTS.some((m) => existsSync(path.join(parent, m)))) return true;
  }
  return false;
}

/** An OS/editor/tool file that is never the agent's irreplaceable work. */
function isJunk(rel: string): boolean {
  const base = segments(rel).pop() ?? '';
  return JUNK_BASENAMES.has(base) || base.endsWith('.tsbuildinfo');
}

/**
 * True only when both paths are regular files (never a symlink, so a worktree
 * link is not read through), the same size, small enough to read, and
 * byte-identical. Any doubt returns false — "not the same" — so the file counts
 * as at-risk and is kept rather than silently removed.
 */
function sameContent(a: string, b: string): boolean {
  try {
    const sa = lstatSync(a);
    const sb = lstatSync(b);
    if (!sa.isFile() || !sb.isFile()) return false;
    if (sa.size !== sb.size) return false;
    if (sa.size > MAX_COMPARE_BYTES) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    // Missing, a directory, or unreadable: treat as not-the-same (so: at risk).
    return false;
  }
}

/**
 * True when `a` and `b` are the same regular file, or two directories whose
 * entries match name-for-name and compare equal all the way down (so a
 * copyOnSpawn folder still identical to its source is not kept). Symlinks and
 * any type mismatch return false — "not the same" — erring toward keeping.
 */
function sameCopy(a: string, b: string): boolean {
  try {
    const sa = lstatSync(a);
    const sb = lstatSync(b);
    if (sa.isFile() && sb.isFile()) return sameContent(a, b);
    if (sa.isDirectory() && sb.isDirectory()) {
      const ea = readdirSync(a).sort();
      const eb = readdirSync(b).sort();
      if (ea.length !== eb.length || ea.length > MAX_COMPARE_ENTRIES) return false;
      if (ea.some((name, i) => name !== eb[i])) return false;
      return ea.every((name) => sameCopy(path.join(a, name), path.join(b, name)));
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * A config/display path normalized to how `git status -z` reports it: forward
 * slashes, no `./` segments, no trailing slash.
 */
function normalizeRel(p: string): string {
  const norm = path.posix.normalize(p.split(/[\\/]/).join('/'));
  return norm.replace(/\/$/, '');
}

/**
 * Git-ignored files in a worktree that would be lost for good if the worktree
 * directory were deleted — i.e. that exist nowhere else. Neither `git status`
 * (what `uncommittedFiles` runs) nor `git worktree remove` without `--force`
 * counts ignored files, so `fleet remove`/`merge`/`clean` delete them silently;
 * this is the list those commands must see before they remove a worktree.
 *
 * Every git mode is pinned so repository or global `status.*` config cannot
 * change the result. In particular `status.showUntrackedFiles=no` would make
 * `--ignored` report nothing and silently disable this guard; passing
 * `--untracked-files=normal` on the command line overrides that, and
 * `--ignore-submodules=dirty` stops the status from recursing into a submodule,
 * where it would run under that submodule's own untrusted config. (A submodule's
 * own uncommitted work is guarded separately, by `remove`, from the index.)
 *
 * Excluded (cheap to lose, or not the agent's to lose, so not reported):
 *  - any path with a dependency/cache segment (`REGENERABLE_ANY_DEPTH`) at any
 *    depth, or a build-output directory beside a package manifest;
 *  - OS/editor/tool droppings (`.DS_Store`, `*.tsbuildinfo`, ...);
 *  - Fleet's own files (`FLEET_OWN_FILES`);
 *  - a `copyOnSpawn` file or folder still identical to its source in the main
 *    repo (so it still exists there), compared without following symlinks.
 *
 * Returns repo-relative, forward-slash paths, sorted. A wholly-ignored
 * directory is reported by git as a single `dir/` entry; that entry is what is
 * listed — its contents are never read or printed (an ignored `.env` holds
 * secrets). Callers display these paths through `sanitizeText`, since a
 * `-z` path is unquoted and an agent can name a file with terminal escapes.
 *
 * What this still misses, on purpose (smallest-rule trade-off, always erring
 * toward keeping the worktree):
 *  - an irreplaceable file directly under a build-output dir beside a manifest
 *    (`dist/model.bin`) is not protected;
 *  - a `copyOnSpawn` file inside an otherwise-untracked directory git collapses
 *    to `dir/` is reported, not matched to its source entry (safe over-refusal);
 *  - a `copyOnSpawn` entry whose source changed after spawn is reported (safe:
 *    the worktree copy may hold the only old value);
 *  - it prevents silent *deletion*; it does not back anything up.
 */
export async function riskyIgnoredFiles(
  worktreeDir: string,
  repoRoot: string,
  copyOnSpawn: readonly string[] = [],
): Promise<string[]> {
  const out = await gitAt(worktreeDir).raw([
    'status',
    '--porcelain=v1',
    '--ignored=traditional',
    '--untracked-files=normal',
    // Never descend into a submodule: a `git status` there runs under that
    // submodule's own (untrusted) config, which can carry a `filter.*.clean`
    // command that would then run as the operator. The rest of the codebase
    // pins this on every worktree status; this guard must too.
    '--ignore-submodules=dirty',
    '-z',
  ]);
  const copySet = new Set(copyOnSpawn.map(normalizeRel));
  const risky: string[] = [];
  for (const entry of out.split('\0')) {
    // Porcelain v1 -z: each record is `XY PATH`; ignored records are `!! PATH`.
    if (!entry.startsWith('!! ')) continue;
    const rel = entry.slice(3);
    if (rel === '') continue;
    const clean = rel.replace(/\/$/, '');
    if (FLEET_OWN_FILES.has(clean)) continue;
    if (isJunk(clean)) continue;
    if (isRegenerable(clean, worktreeDir)) continue;
    // A copyOnSpawn entry, or anything under one (git lists the ignored file
    // inside a copied folder, not the folder), that is still identical to its
    // source in the main repo still exists there, so it is not at risk.
    const copied = copySet.has(clean) || [...copySet].some((c) => clean.startsWith(`${c}/`));
    if (copied && sameCopy(path.join(worktreeDir, clean), path.join(repoRoot, clean))) {
      continue;
    }
    risky.push(rel);
  }
  return risky.sort();
}

/**
 * Submodule (gitlink) paths recorded in a worktree's index that are actually
 * checked out — their folder exists and is not empty. Read from the index alone
 * (mode 160000) so no git ever runs inside a submodule's own config. Fleet's
 * status pins `--ignore-submodules=dirty`, so work inside a filled submodule is
 * invisible to the other removal checks; removal names these. An unfilled
 * submodule (empty or missing folder) is not counted: `git worktree remove`
 * handles it without `--force`, as 0.7.0 did.
 */
export async function submodulePaths(worktreeDir: string): Promise<string[]> {
  const out = await gitAt(worktreeDir).raw(['ls-files', '--stage', '-z']);
  const paths: string[] = [];
  for (const entry of out.split('\0')) {
    // Each record is `<mode> <object> <stage>\t<path>`; 160000 is a gitlink.
    if (!entry.startsWith('160000 ')) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const rel = entry.slice(tab + 1);
    try {
      const dir = path.join(worktreeDir, rel);
      if (lstatSync(dir).isDirectory() && readdirSync(dir).length > 0) paths.push(rel);
    } catch {
      // Missing folder: nothing is checked out there, so it blocks nothing.
    }
  }
  return paths.sort();
}
