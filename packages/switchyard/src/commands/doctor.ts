import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { SimpleGit } from 'simple-git';
import { dim, fail, ok, relativeTime, visible, warn } from '../lib/format.js';
import {
  atLeast,
  currentBranch,
  defaultBaseBranch,
  deleteRef,
  executionConfig,
  getMainRepoRoot,
  gitAt,
  gitVersion,
  graftFileInUse,
  MERGE_TREE_MIN,
  pruneWorktrees,
  unapprovedGitConfig,
  unapprovedGitHooks,
} from '../lib/git.js';
import { mergeProgress } from '../lib/interrupted.js';
import { holdingLock, lockPath, lockStatus, withLock } from '../lib/lock.js';
import { assertDirNotRedirected } from '../lib/safefs.js';
import { readState, worktreeAbsPath, worktreesDir, writeState } from '../lib/state.js';
import type { AgentRecord, FleetState } from '../lib/state.js';
import {
  clearUndoRecord,
  readUndoRecord,
  UNDO_BRANCH_REF,
  UNDO_HEAD_REF,
  writeUndoRecord,
} from '../lib/undo.js';
import { listGitWorktrees } from '../lib/worktrees.js';
import type { GitWorktree } from '../lib/worktrees.js';

/** Minimum git version Switchyard needs (`--path-format=absolute` support). */
export const MIN_GIT = { major: 2, minor: 31 };

export interface DoctorOptions {
  /** Repair what can be repaired instead of only reporting. */
  fix?: boolean;
  /** Print machine-readable JSON instead of the human report. */
  json?: boolean;
  cwd?: string;
}

export interface DoctorCheck {
  name:
    | 'git-version'
    | 'conflict-prediction'
    | 'repository'
    | 'git-config'
    | 'lock'
    | 'undo-record'
    | 'state-file'
    | 'orphaned-worktrees'
    | 'stale-entries';
  /** Whether the check was healthy before any fixing. */
  ok: boolean;
  detail: string;
  /** True when --fix repaired the problem this run. */
  fixed: boolean;
}

export interface DoctorResult {
  checks: DoctorCheck[];
  /** True when every check is ok or was fixed. */
  healthy: boolean;
}

/**
 * Diagnose (and with --fix, repair) drift between `.fleet/state.json` and
 * reality: corrupted state, orphaned worktrees, stale entries. Repairs are
 * re-derived from actual `git worktree list` output, never guessed.
 */
export async function doctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  if (!(options.fix ?? false)) return doctorRun(options);
  let repoRoot: string;
  try {
    repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd(), { skipTrustCheck: true });
  } catch {
    // Not in a repo: doctorRun's repository check reports it; nothing to lock.
    return doctorRun(options);
  }
  return withLock(repoRoot, 'doctor --fix', () => doctorRun(options));
}

async function doctorRun(options: DoctorOptions = {}): Promise<DoctorResult> {
  const fix = options.fix ?? false;
  const checks: DoctorCheck[] = [];

  checks.push(await checkGitVersion());

  {
    const git = gitIfInstalled();
    const v = git && (await gitVersion(git));
    const capable = v !== null && atLeast(v, MERGE_TREE_MIN);
    checks.push({
      name: 'conflict-prediction',
      ok: true, // informational: old git is a capability note, not ill health
      detail: capable
        ? `available (git ${v.major}.${v.minor}; merge-tree needs ${MERGE_TREE_MIN.major}.${MERGE_TREE_MIN.minor}+)`
        : `unavailable — file-level checks only (git ${v ? `${v.major}.${v.minor}` : 'unknown'} < ${MERGE_TREE_MIN.major}.${MERGE_TREE_MIN.minor})`,
      fixed: false,
    });
  }

  let repoRoot: string;
  try {
    repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd(), { skipTrustCheck: true });
    checks.push({ name: 'repository', ok: true, detail: `inside a git repository (${repoRoot})`, fixed: false });
  } catch {
    checks.push({
      name: 'repository',
      ok: false,
      detail: 'not inside a git repository — run fleet from within the repo it should manage',
      fixed: false,
    });
    return finish(checks, options.json ?? false);
  }

  // --- shared git config -----------------------------------------------------
  // Agent worktrees share .git/config with the main repository. Fleet refuses
  // to run while a key its git calls would honour is unapproved; doctor is
  // where the operator sees which keys those are.
  try {
    const entries = await executionConfig(repoRoot);
    const unapproved = new Set((await unapprovedGitConfig(repoRoot)).map((e) => e.key));
    const names = (list: typeof entries): string => [...new Set(list.map((e) => e.key))].join(', ');
    const blocking = entries.filter((e) => e.effect === 'blocking');
    const parts: string[] = [];
    const pending = blocking.filter((e) => unapproved.has(e.key));
    const approved = blocking.filter((e) => !unapproved.has(e.key));
    if (pending.length > 0) {
      parts.push(
        `runs commands or redirects git, and is not approved: ${names(pending)}. Fleet commands stop until you ` +
          'remove what you did not set (`git config --unset <key>`) or approve the values with `fleet trust`',
      );
    }
    if (approved.length > 0) parts.push(`approved with fleet trust: ${names(approved)}`);
    const overridden = entries.filter((e) => e.effect === 'overridden');
    if (overridden.length > 0) parts.push(`set, but overridden in fleet's own git calls: ${names(overridden)}`);
    const unused = entries.filter((e) => e.effect === 'unused');
    if (unused.length > 0) parts.push(`not read by fleet's git calls (plain git still honours them): ${names(unused)}`);
    const hooks = await unapprovedGitHooks(repoRoot);
    if (hooks !== null) {
      parts.push(
        `FLEET_GIT_HOOKS=1 and these hook files are not approved: ${hooks.files.map((f) => f.name).join(', ')} in ${hooks.dir}`,
      );
    }
    const grafts = graftFileInUse(repoRoot);
    if (grafts !== null) {
      parts.push(
        `${grafts} gives commits other parents than the ones they were made with. Fleet commands stop until ` +
          'you delete it or run `git replace --convert-graft-file`',
      );
    }
    checks.push({
      name: 'git-config',
      ok: pending.length === 0 && hooks === null && grafts === null,
      detail: parts.length === 0 ? 'no repository config that runs commands or redirects git' : parts.join('; '),
      fixed: false,
    });
  } catch (err) {
    checks.push({
      name: 'git-config',
      ok: false,
      detail: `could not read repository config: ${err instanceof Error ? err.message : String(err)}`,
      fixed: false,
    });
  }

  // The checks below run git against the repository (undo lookup, `worktree
  // list`, status). If its config can run commands or redirect git and is not
  // approved, those commands would execute it — a missing object in a partial
  // clone, say, makes git fetch it over the unapproved core.sshCommand. Stop
  // here rather than report a health we could only learn by running that config.
  const gitConfigCheck = checks.find((c) => c.name === 'git-config');
  if (gitConfigCheck && !gitConfigCheck.ok) {
    gitConfigCheck.detail +=
      '. Other checks were skipped — running them would execute this config';
    return finish(checks, options.json ?? false);
  }

  // --- mutation lock ---------------------------------------------------------
  const lock = lockStatus(repoRoot);
  if (lock.state === 'none' || holdingLock()) {
    // Our own lock (doctor --fix runs locked) is not a finding.
    checks.push({ name: 'lock', ok: true, detail: 'no mutation lock held', fixed: false });
  } else if (lock.state === 'live') {
    checks.push({
      name: 'lock',
      ok: true,
      detail: `held by live pid ${lock.info?.pid ?? '?'} (${lock.info?.command ?? 'unknown'}, ${Math.round(lock.ageMs / 1000)}s)`,
      fixed: false,
    });
  } else if (fix) {
    rmSync(lockPath(repoRoot), { force: true });
    checks.push({
      name: 'lock',
      ok: false,
      detail: `stale lock removed (pid ${lock.info?.pid ?? 'unknown'} is gone)`,
      fixed: true,
    });
  } else {
    checks.push({
      name: 'lock',
      ok: false,
      detail: `stale lock: pid ${lock.info?.pid ?? 'unknown'} is gone — --fix will remove it`,
      fixed: false,
    });
  }

  // --- pending undo ----------------------------------------------------------
  const git = gitAt(repoRoot);
  checks.push(await checkUndo(git, repoRoot, fix));

  const worktrees = await listGitWorktrees(git);
  const fleetWorktrees = worktrees.filter((w) => isManagedFleetWorktree(repoRoot, w));

  // --- state file -----------------------------------------------------------
  let state: FleetState | null = null;
  let stateModified = false;
  try {
    state = readState(repoRoot);
    checks.push({
      name: 'state-file',
      ok: true,
      detail: `.fleet/state.json is valid (${Object.keys(state.agents).length} agents)`,
      fixed: false,
    });
  } catch {
    if (fix) {
      state = { version: 1, agents: {} };
      for (const w of fleetWorktrees) {
        const record = await adoptRecord(git, repoRoot, w.path, w.branch as string);
        state.agents[record.name] = record;
      }
      stateModified = true;
      checks.push({
        name: 'state-file',
        ok: false,
        detail: `.fleet/state.json was corrupted — rebuilt from \`git worktree list\` (${Object.keys(state.agents).length} agents re-adopted; base branches and timestamps are re-derived, not original)`,
        fixed: true,
      });
    } else {
      checks.push({
        name: 'state-file',
        ok: false,
        detail: '.fleet/state.json is corrupted (invalid JSON, record shape, or worktree path) — run `fleet doctor --fix` to rebuild it from `git worktree list`',
        fixed: false,
      });
    }
  }

  if (state === null) {
    // Without a readable state the remaining cross-checks are meaningless.
    checks.push({
      name: 'orphaned-worktrees',
      ok: false,
      detail: 'skipped: state file unreadable',
      fixed: false,
    });
    checks.push({
      name: 'stale-entries',
      ok: false,
      detail: 'skipped: state file unreadable',
      fixed: false,
    });
    return finish(checks, options.json ?? false);
  }

  // --- orphaned worktrees (on disk, not in state) ----------------------------
  const trackedPaths = Object.values(state.agents).map((r) => worktreeAbsPath(repoRoot, r));
  const orphanDetails: string[] = [];
  let orphanCount = 0;
  let orphansFixed = 0;
  const wtDir = worktreesDir(repoRoot);
  // --fix deletes leftover directories found here. If .fleet or .fleet/worktrees
  // is a link, "here" is somewhere else: refuse instead of sweeping it.
  if (existsSync(wtDir)) assertDirNotRedirected(wtDir, repoRoot);
  const entries = existsSync(wtDir) ? readdirSync(wtDir, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const abs = path.join(wtDir, entry.name);
    if (trackedPaths.some((p) => samePath(p, abs))) continue;
    orphanCount += 1;

    const registered = worktrees.find((w) => samePath(w.path, abs));
    if (registered && isManagedFleetWorktree(repoRoot, registered)) {
      if (fix) {
        const record = await adoptRecord(git, repoRoot, abs, registered.branch as string);
        state.agents[record.name] = record;
        stateModified = true;
        orphansFixed += 1;
        orphanDetails.push(`${entry.name}: adopted (branch ${registered.branch})`);
      } else {
        orphanDetails.push(`${entry.name}: valid fleet worktree not in state — --fix will adopt it`);
      }
    } else if (registered) {
      // A real worktree whose path and branch identify different agents is
      // not safe for Switchyard to adopt or delete.
      orphanDetails.push(
        `${entry.name}: worktree on branch ${registered.branch ?? '(detached)'} does not match fleet/${entry.name}; repair or remove it with git`,
      );
    } else {
      if (fix) {
        rmSync(abs, { recursive: true, force: true });
        orphansFixed += 1;
        orphanDetails.push(`${entry.name}: not a git worktree — directory removed`);
      } else {
        orphanDetails.push(`${entry.name}: not a git worktree (leftover directory) — --fix will remove it`);
      }
    }
  }
  checks.push({
    name: 'orphaned-worktrees',
    ok: orphanCount === 0,
    detail:
      orphanCount === 0
        ? 'no untracked directories in .fleet/worktrees/'
        : orphanDetails.join('; '),
    fixed: orphanCount > 0 && orphansFixed === orphanCount,
  });

  // --- stale state entries (in state, gone on disk) --------------------------
  const staleNames = Object.values(state.agents)
    .filter((r) => !existsSync(worktreeAbsPath(repoRoot, r)))
    .map((r) => r.name);
  if (staleNames.length > 0 && fix) {
    for (const name of staleNames) {
      delete state.agents[name];
    }
    await pruneWorktrees(git);
    stateModified = true;
  }
  checks.push({
    name: 'stale-entries',
    ok: staleNames.length === 0,
    detail:
      staleNames.length === 0
        ? 'every state entry has a worktree on disk'
        : `worktree directory missing for: ${staleNames.join(', ')}` +
          (fix ? ' — entries pruned (branches kept)' : ' — --fix will prune the entries (branches are kept)'),
    fixed: staleNames.length > 0 && fix,
  });

  if (fix && stateModified) {
    writeState(repoRoot, state);
  }

  return finish(checks, options.json ?? false);
}

/** A pending undo is information. A merge that was killed part-way is a problem. */
async function checkUndo(git: SimpleGit, repoRoot: string, fix: boolean): Promise<DoctorCheck> {
  const check = (healthy: boolean, detail: string, fixed = false): DoctorCheck => ({
    name: 'undo-record',
    ok: healthy,
    detail,
    fixed,
  });
  const record = readUndoRecord(repoRoot);
  if (!record) return check(true, 'no pending undo record');
  const { agent, into } = record;
  // A merge that is running right now looks the same as one that was killed.
  if (record.headAfter === null && !holdingLock() && lockStatus(repoRoot).state === 'live') {
    return check(true, `a merge of ${agent.branch} into ${into} is running`);
  }
  const progress = await mergeProgress(git, record);
  switch (progress.kind) {
    case 'done':
      return check(
        true,
        `fleet undo available: merge of ${agent.branch} into ${into} (${relativeTime(record.mergedAt)})`,
      );
    case 'merged':
      if (fix) writeUndoRecord(repoRoot, progress.record);
      return check(
        false,
        `the merge of ${agent.branch} into ${into} was interrupted after ${into} moved: ` +
          (fix
            ? 'kept, and `fleet undo` can still roll it back'
            : `\`fleet merge ${agent.name}\` finishes it, \`fleet undo\` rolls it back, --fix keeps it as it is`),
        fix,
      );
    case 'mid-merge':
      return check(
        false,
        `the merge of ${agent.branch} into ${into} was interrupted while git was merging: ` +
          'run `git merge --abort` in the main worktree',
      );
    case 'not-moved':
      if (fix) {
        clearUndoRecord(repoRoot);
        await deleteRef(git, UNDO_HEAD_REF);
        await deleteRef(git, UNDO_BRANCH_REF);
      }
      return check(
        false,
        `the merge of ${agent.branch} was interrupted before ${into} moved: check \`git status\` in the ` +
          `main worktree for files git had already written (${fix ? 'record cleared' : '--fix clears the record'})`,
        fix,
      );
    case 'moved-on':
      return check(
        true,
        `the merge of ${agent.branch} into ${into} was interrupted and ${into} has changed since, ` +
          `so it cannot be undone automatically. Before it, ${into} stood at ${record.headBefore}`,
      );
  }
}

function finish(checks: DoctorCheck[], json: boolean): DoctorResult {
  const healthy = checks.every((c) => c.ok || c.fixed);
  if (json) {
    console.log(JSON.stringify({ checks, healthy }, null, 2));
    return { checks, healthy };
  }
  for (const c of checks) {
    const mark = c.ok ? ok('ok    ') : c.fixed ? warn('fixed ') : fail('fail  ');
    // A detail can carry text taken from the repository (config keys, agent
    // names, paths, a git error). Make control and format characters visible so
    // a crafted name or setting cannot write escape sequences to the terminal,
    // while keeping a detail's own newlines (the moved-repo repair command).
    const safeDetail = c.detail.split('\n').map(visible).join('\n');
    console.log(`${mark} ${c.name.padEnd(20)} ${safeDetail}`);
  }
  console.log('');
  if (healthy) {
    console.log(ok('No problems found.') + (checks.some((c) => c.fixed) ? dim(' (after fixes)') : ''));
  } else {
    console.log(fail('Problems found.') + dim(' Re-run with --fix to repair what can be repaired.'));
  }
  return { checks, healthy };
}

/** On Windows `gitAt` looks for git itself and throws when there is none. */
function gitIfInstalled(): SimpleGit | null {
  try {
    return gitAt();
  } catch {
    return null;
  }
}

async function checkGitVersion(): Promise<DoctorCheck> {
  const version = await gitIfInstalled()?.version();
  if (!version?.installed) {
    return { name: 'git-version', ok: false, detail: 'git is not installed or not on PATH', fixed: false };
  }
  const okVersion =
    version.major > MIN_GIT.major ||
    (version.major === MIN_GIT.major && version.minor >= MIN_GIT.minor);
  return {
    name: 'git-version',
    ok: okVersion,
    detail: okVersion
      ? `git ${version.major}.${version.minor} (minimum ${MIN_GIT.major}.${MIN_GIT.minor})`
      : `git ${version.major}.${version.minor} is older than the required ${MIN_GIT.major}.${MIN_GIT.minor} — upgrade git`,
    fixed: false,
  };
}

/** Build a state record for an existing worktree found via `git worktree list`. */
async function adoptRecord(
  git: SimpleGit,
  repoRoot: string,
  worktreeAbs: string,
  branch: string,
): Promise<AgentRecord> {
  return {
    name: path.basename(worktreeAbs),
    branch,
    baseBranch: await fallbackBase(git),
    worktreePath: path.relative(repoRoot, worktreeAbs).split(path.sep).join('/'),
    createdAt: new Date().toISOString(),
  };
}

/** Best guess at a base branch when the original one is unknowable. */
async function fallbackBase(git: SimpleGit): Promise<string> {
  try {
    return await defaultBaseBranch(git);
  } catch {
    return (await currentBranch(git)) ?? 'main';
  }
}

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isManagedFleetWorktree(repoRoot: string, worktree: GitWorktree): boolean {
  if (worktree.branch === null) return false;
  const relative = path.relative(worktreesDir(repoRoot), worktree.path);
  const directChild =
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    !relative.includes(path.sep);
  return directChild && worktree.branch === `fleet/${relative}`;
}
