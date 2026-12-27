import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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
import { assertDirNotRedirected, writeFileAtomic } from '../lib/safefs.js';
import {
  commonGitDir,
  isSafeBranchName,
  readState,
  statePath,
  worktreeAbsPath,
  worktreesDir,
  writeState,
} from '../lib/state.js';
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
  } catch (stateErr) {
    if (stateFileParses(repoRoot)) {
      // The file is well-formed, so reading it failed on a stale worktree link:
      // the repository folder was moved or copied. Doctor never rewrites these
      // links itself (`git worktree repair`, run in a copy, would take over the
      // original's worktrees), so it diagnoses and prints the command for the
      // operator. doctor and doctor --fix say the same thing and change nothing.
      checks.push({
        name: 'state-file',
        ok: false,
        detail: diagnoseStaleLinks(repoRoot, stateErr instanceof Error ? stateErr.message : String(stateErr)),
        fixed: false,
      });
    } else if (fix) {
      // The file itself is unreadable (bad JSON, record shape, an unusable branch
      // or an out-of-tree path): back it up, then rebuild, adopting only worktrees
      // that are safe to run git in.
      const backup = `${statePath(repoRoot)}.corrupt-backup`;
      let backedUp = false;
      try {
        // Preserve the unreadable file's bytes through the atomic, link-safe
        // helper: it renames a temp over the target (dropping any planted link at
        // the backup name) and refuses a redirected .fleet, which a raw copy would
        // follow.
        writeFileAtomic(backup, readFileSync(statePath(repoRoot), 'utf8'), { root: repoRoot });
        backedUp = true;
      } catch {
        // Still rebuild (the file is unusable); report honestly below.
      }
      state = { version: 1, agents: {} };
      for (const w of fleetWorktrees) {
        try {
          const record = await adoptRecord(git, repoRoot, w.path, w.branch as string);
          worktreeAbsPath(repoRoot, record);
          state.agents[record.name] = record;
        } catch {
          // Skip a worktree that is not safe to run git in.
        }
      }
      stateModified = true;
      checks.push({
        name: 'state-file',
        ok: false,
        detail: `.fleet/state.json was unreadable${backedUp ? ' (backed up to state.json.corrupt-backup)' : ' (could not be backed up)'}, rebuilt from \`git worktree list\` (${Object.keys(state.agents).length} agents re-adopted; base branches and timestamps are re-derived, not original)`,
        fixed: true,
      });
    } else {
      checks.push({
        name: 'state-file',
        ok: false,
        detail:
          '.fleet/state.json could not be read. If the repository was moved or copied, its worktree links are stale: run `fleet doctor --fix` to see the git command that reconnects them. If the file itself is corrupt, --fix rebuilds it from `git worktree list`.',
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
    } else if (existsSync(path.join(abs, '.git'))) {
      // The directory carries its own .git but `git worktree list` did not report
      // it here. It may be a worktree whose repository moved, or a stray/foreign
      // checkout whose .git names another repository's entry. Fleet never rewrites
      // such a link from the folder's own .git: that is how one folder could take
      // another agent's registration over, or damage another repository. Keep it
      // and leave it to the operator.
      orphanDetails.push(
        `${entry.name}: a git worktree not tracked here (a moved repository, or not Fleet's) — kept; move it out of .fleet/worktrees, or remove it with git yourself`,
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

/**
 * The state file is well-formed, but reading it failed because at least one
 * worktree's `.git` link is stale, which happens when the repository folder is
 * moved or copied. Doctor never rewrites these links itself: `git worktree
 * repair`, run inside a copy, takes over the original's worktrees, the exact
 * damage we refuse to risk. Instead it names the situation and, when the repair
 * is safe, prints the git command for the operator to run. Three cases, and
 * --fix changes nothing in any of them:
 *   1. Moved  — the original location is gone: print one `git worktree repair`
 *      naming every agent folder, to run in the project folder.
 *   2. Copied — the original location still exists: the agents belong to it;
 *      print no command.
 *   3. A link that does not name this repository's own entry for that agent on
 *      its branch (a foreign or hand-edited link): name the agent, no command.
 *
 * Each agent is classified from this repository's own admin entry for its branch
 * (`.git/worktrees/<id>/HEAD` and `gitdir`) against the worktree's `.git`.
 * Nothing on disk is written.
 */
function diagnoseStaleLinks(repoRoot: string, stateError: string): string {
  // Map this repository's admin entries by the branch their HEAD names, keeping
  // the original worktree root each one still records in its `gitdir` file.
  const adminByBranch = new Map<string, { id: string; oldRoot: string | null }>();
  const common = commonGitDir(repoRoot);
  const adminRoot = common === null ? null : path.join(common, 'worktrees');
  if (adminRoot !== null && existsSync(adminRoot)) {
    for (const entry of readdirSync(adminRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(adminRoot, entry.name);
      let branch: string | null = null;
      try {
        const m = /^ref:\s*refs\/heads\/(.+?)\s*$/.exec(readFileSync(path.join(dir, 'HEAD'), 'utf8'));
        if (m?.[1]) branch = m[1];
      } catch {
        continue; // A detached or unreadable entry cannot be matched to a branch.
      }
      if (branch === null) continue;
      let oldRoot: string | null = null;
      try {
        // The admin gitdir may be relative (git's worktree.useRelativePaths).
        const g = path.resolve(dir, readFileSync(path.join(dir, 'gitdir'), 'utf8').trim());
        if (
          path.basename(g) === '.git' &&
          path.basename(path.dirname(path.dirname(g))) === 'worktrees' &&
          path.basename(path.dirname(path.dirname(path.dirname(g)))) === '.fleet'
        ) {
          oldRoot = path.dirname(path.dirname(path.dirname(path.dirname(g))));
        }
      } catch {
        // Leave oldRoot null; the agent falls into the mismatch case below.
      }
      adminByBranch.set(branch, { id: entry.name, oldRoot });
    }
  }

  let names: string[] = [];
  try {
    const raw = readFileSync(statePath(repoRoot), 'utf8').replace(/^\uFEFF/, '');
    names = Object.keys((JSON.parse(raw) as FleetState).agents).sort();
  } catch {
    // stateFileParses already read it; treat an unexpected failure as no agents.
  }

  const safeName = /^[A-Za-z0-9._-]+$/;
  const moved: string[] = [];
  const mismatched: string[] = [];
  const copyRoots: string[] = [];
  for (const name of names) {
    // A name that is not a plain token must never reach the printed command: flag
    // it instead of pasting shell metacharacters into advice the operator runs.
    if (!safeName.test(name)) {
      mismatched.push(name);
      continue;
    }
    const wtGit = path.join(worktreesDir(repoRoot), name, '.git');
    // A missing worktree is a stale entry, not a relocation or a foreign link:
    // reading the state failed on some other agent. Leave it to the operator's
    // next run, which prunes it once the stale links are repaired.
    if (!existsSync(wtGit)) continue;
    let refRoot: string | null = null;
    let refId: string | null = null;
    try {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(wtGit, 'utf8'));
      if (m?.[1]) {
        const admin = path.resolve(path.dirname(wtGit), m[1]);
        refId = path.basename(admin);
        if (
          path.basename(path.dirname(admin)) === 'worktrees' &&
          path.basename(path.dirname(path.dirname(admin))) === '.git'
        ) {
          refRoot = path.dirname(path.dirname(path.dirname(admin)));
        }
      }
    } catch {
      // Unreadable link: handled as a mismatch below.
    }
    const admin = adminByBranch.get(`fleet/${name}`);
    // A genuine agent of this repository: an admin entry on fleet/<name> whose
    // own id the worktree names, at the same original root the entry records.
    // Anything else is a link that does not name our own entry for this agent.
    if (
      admin === undefined ||
      admin.oldRoot === null ||
      refRoot === null ||
      refId !== admin.id ||
      !samePath(refRoot, admin.oldRoot)
    ) {
      mismatched.push(name);
      continue;
    }
    const oldRoot = admin.oldRoot;
    // An entry that still records THIS repository is a healthy agent in place,
    // not a relocation: reading the state failed on some other agent's link.
    if (samePath(oldRoot, repoRoot)) continue;
    if (existsSync(oldRoot)) {
      if (!copyRoots.some((r) => samePath(r, oldRoot))) copyRoots.push(oldRoot);
    } else {
      moved.push(name);
    }
  }

  if (mismatched.length > 0) {
    const which = mismatched.join(', ');
    const subject =
      mismatched.length === 1
        ? `the worktree link for agent ${which} does`
        : `the worktree links for agents ${which} do`;
    return (
      `.fleet/state.json is intact, but ${subject} not name a worktree this repository owns for that ` +
      'agent. Nothing was changed. Reconnect or remove it with git yourself, then re-run fleet doctor.'
    );
  }
  if (copyRoots.length > 0) {
    return (
      `.fleet/state.json is intact, but this folder looks like a copy of ${copyRoots[0]}. Its agents' ` +
      'worktrees still belong to that original, so nothing was changed. Work in the original, or re-create ' +
      'the agents here with fleet spawn.'
    );
  }
  if (moved.length > 0) {
    const cmd = `git worktree repair ${moved.map((n) => `.fleet/worktrees/${n}`).join(' ')}`;
    return (
      '.fleet/state.json is intact, but the repository was moved and its worktree links are stale. ' +
      `Nothing was changed. From the project folder run:\n  ${cmd}\nthen run fleet doctor again.`
    );
  }
  return (
    `.fleet/state.json could not be read (${stateError}), and the cause could not be pinned to a move ` +
    'or a copy. Nothing was changed. Re-run fleet doctor; if it persists, inspect .fleet/state.json and the ' +
    'agent worktrees, and repair them with git.'
  );
}

/** Does state.json parse to a well-shaped object, ignoring worktree-link health? */
function stateFileParses(repoRoot: string): boolean {
  try {
    const raw = readFileSync(statePath(repoRoot), 'utf8').replace(/^\uFEFF/, '');
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return false;
    const agents = (parsed as { agents?: unknown }).agents;
    if (typeof agents !== 'object' || agents === null) return false;
    for (const [key, value] of Object.entries(agents as Record<string, unknown>)) {
      if (
        value === null ||
        typeof value !== 'object' ||
        typeof (value as AgentRecord).name !== 'string' ||
        typeof (value as AgentRecord).worktreePath !== 'string' ||
        (value as AgentRecord).name !== key ||
        (value as AgentRecord).branch !== `fleet/${key}` ||
        !isSafeBranchName((value as AgentRecord).baseBranch)
      ) {
        return false;
      }
      // The worktree path must be the lexical `.fleet/worktrees/<name>` child,
      // the same check readState makes. A branch or path that fails here is a
      // corrupt state file to rebuild, not a stale link to diagnose.
      const managedRoot = path.resolve(worktreesDir(repoRoot));
      const candidate = path.resolve(repoRoot, (value as AgentRecord).worktreePath);
      const rel = path.relative(managedRoot, candidate);
      const directChild =
        rel !== '' &&
        rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel) &&
        !rel.includes(path.sep);
      if (!directChild || rel !== key) return false;
    }
    return true;
  } catch {
    return false;
  }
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
