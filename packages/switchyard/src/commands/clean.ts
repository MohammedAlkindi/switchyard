import type { SimpleGit } from 'simple-git';
import { readConfig } from '../lib/config.js';
import { FleetError } from '../lib/errors.js';
import { dim, ok, plural } from '../lib/format.js';
import {
  branchExists,
  branchRef,
  deleteBranch,
  getMainRepoRoot,
  gitAt,
  isMergedInto,
  lastCommitISO,
  pruneWorktrees,
  removeWorktree,
  uncommittedFiles,
} from '../lib/git.js';
import {
  lossOnRemove,
  offAgentBranch,
  readWorktreeHead,
  removeEmptyLeftover,
  worktreeOnDisk,
} from '../lib/head.js';
import { riskyIgnoredFiles, submodulePaths } from '../lib/ignored.js';
import { withLock } from '../lib/lock.js';
import { readState, worktreeAbsPath, writeState } from '../lib/state.js';

export interface CleanOptions {
  /** List what would be cleaned without removing anything. */
  dryRun?: boolean;
  /**
   * Also remove agents with no commits for this many days and a clean
   * worktree. Their branches are kept, so the work stays recoverable.
   */
  stale?: number;
  cwd?: string;
}

export interface CleanCandidate {
  name: string;
  branch: string;
  baseBranch: string;
  reason: 'merged' | 'branch-missing' | 'stale';
}

export interface CleanResult {
  /** Agents removed (or, with --dry-run, that would be removed). */
  cleaned: CleanCandidate[];
  /** Agents kept, with the reason they were not safe to clean. */
  kept: { name: string; reason: string }[];
}

/**
 * Remove agents whose branches are fully merged into their base — worktree,
 * branch, and state entry. Never touches unmerged work or dirty worktrees.
 */
export async function clean(options: CleanOptions = {}): Promise<CleanResult> {
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd());
  return withLock(repoRoot, 'clean', () => cleanLocked(options, repoRoot));
}

async function cleanLocked(options: CleanOptions, repoRoot: string): Promise<CleanResult> {
  const git = gitAt(repoRoot);
  const state = readState(repoRoot);
  const config = readConfig(repoRoot);
  const agents = Object.values(state.agents).sort((a, b) => a.name.localeCompare(b.name));
  const dryRun = options.dryRun ?? false;

  if (options.stale !== undefined && (!Number.isFinite(options.stale) || options.stale <= 0)) {
    throw new FleetError('Invalid --stale. Pass a positive number of days, e.g. --stale 14.');
  }

  if (agents.length === 0) {
    console.log('Nothing to clean: no active agents.');
    return { cleaned: [], kept: [] };
  }

  const cleaned: CleanCandidate[] = [];
  const kept: { name: string; reason: string }[] = [];

  for (const record of agents) {
    const abs = worktreeAbsPath(repoRoot, record);

    if (!(await branchExists(git, record.branch))) {
      // Branch was deleted outside Switchyard; only the stale state entry is left.
      cleaned.push({
        name: record.name,
        branch: record.branch,
        baseBranch: record.baseBranch,
        reason: 'branch-missing',
      });
      if (!dryRun) {
        await pruneWorktrees(git);
        delete state.agents[record.name];
      }
      continue;
    }

    // An agent that moved its worktree off its branch is still working, and a
    // detached HEAD may hold the only copy of its commits: never clean it.
    const head = await readWorktreeHead(abs);
    const offBranch =
      lossOnRemove(head, abs) ??
      (head?.branch ? offAgentBranch(head, record.branch, null, abs) : null);
    if (offBranch) {
      kept.push({ name: record.name, reason: offBranch.split('\n')[0] as string });
      continue;
    }

    if (!(await branchExists(git, record.baseBranch))) {
      kept.push({
        name: record.name,
        reason: `base branch "${record.baseBranch}" no longer exists`,
      });
      continue;
    }

    if (!(await isMergedInto(git, branchRef(record.branch), branchRef(record.baseBranch)))) {
      // Unmerged agents are never cleaned by default; --stale removes their
      // worktree and state entry after long inactivity, but keeps the branch
      // so the work stays recoverable.
      if (options.stale !== undefined) {
        const dirty = worktreeOnDisk(abs) ? await uncommittedFiles(abs) : [];
        if (dirty.length > 0) {
          kept.push({
            name: record.name,
            reason: `stale check skipped: ${plural(dirty.length, 'uncommitted change')}`,
          });
          continue;
        }
        const staleAtRisk = worktreeOnDisk(abs)
          ? await riskyIgnoredFiles(abs, repoRoot, config.copyOnSpawn ?? [])
          : [];
        if (staleAtRisk.length > 0) {
          kept.push({
            name: record.name,
            reason: `stale check skipped: ${plural(staleAtRisk.length, 'git-ignored file')} found nowhere else`,
          });
          continue;
        }
        const staleSubs = worktreeOnDisk(abs) ? await submodulePaths(abs) : [];
        if (staleSubs.length > 0) {
          kept.push({
            name: record.name,
            reason: `stale check skipped: ${plural(staleSubs.length, 'submodule')} Fleet does not look inside`,
          });
          continue;
        }
        const last = await lastCommitISO(git, branchRef(record.branch));
        const ageDays = last
          ? (Date.now() - new Date(last).getTime()) / (24 * 60 * 60 * 1000)
          : Number.POSITIVE_INFINITY;
        if (ageDays > options.stale) {
          cleaned.push({
            name: record.name,
            branch: record.branch,
            baseBranch: record.baseBranch,
            reason: 'stale',
          });
          if (!dryRun) {
            const failure = await removeAgentWorktree(git, abs);
            if (failure) {
              cleaned.pop();
              kept.push({ name: record.name, reason: failure });
              continue;
            }
            delete state.agents[record.name];
          }
          continue;
        }
      }
      kept.push({ name: record.name, reason: `has unmerged commits vs ${record.baseBranch}` });
      continue;
    }

    const dirty = worktreeOnDisk(abs) ? await uncommittedFiles(abs) : [];
    if (dirty.length > 0) {
      kept.push({ name: record.name, reason: plural(dirty.length, 'uncommitted change') });
      continue;
    }

    const atRisk = worktreeOnDisk(abs)
      ? await riskyIgnoredFiles(abs, repoRoot, config.copyOnSpawn ?? [])
      : [];
    if (atRisk.length > 0) {
      kept.push({
        name: record.name,
        reason: `${plural(atRisk.length, 'git-ignored file')} found nowhere else`,
      });
      continue;
    }
    const subs = worktreeOnDisk(abs) ? await submodulePaths(abs) : [];
    if (subs.length > 0) {
      kept.push({
        name: record.name,
        reason: `${plural(subs.length, 'submodule')} Fleet does not look inside`,
      });
      continue;
    }

    cleaned.push({
      name: record.name,
      branch: record.branch,
      baseBranch: record.baseBranch,
      reason: 'merged',
    });
    if (!dryRun) {
      const failure = await removeAgentWorktree(git, abs);
      if (failure) {
        // Keep the branch and the state entry: the next clean retries.
        cleaned.pop();
        kept.push({ name: record.name, reason: failure });
        continue;
      }
      // Merged into base was verified above; -D avoids `git branch -d`'s
      // stricter merged-into-HEAD check, which depends on the current branch.
      await deleteBranch(git, record.branch, true);
      delete state.agents[record.name];
    }
  }

  if (!dryRun) {
    writeState(repoRoot, state);
  }

  const verb = dryRun ? 'Would clean' : 'Cleaned';
  if (cleaned.length === 0) {
    console.log(ok('Nothing to clean: no fully merged agents.'));
  } else {
    console.log(ok(`${verb} ${plural(cleaned.length, 'agent')}:`));
    for (const c of cleaned) {
      const why =
        c.reason === 'merged'
          ? `merged into ${c.baseBranch}`
          : c.reason === 'stale'
            ? `stale ${options.stale}+ days — worktree removed, branch kept`
            : 'branch already deleted';
      console.log(`  ${c.name} ${dim(`(${c.branch} — ${why})`)}`);
    }
  }
  for (const k of kept) {
    console.log(dim(`  kept ${k.name}: ${k.reason}`));
  }

  return { cleaned, kept };
}

/**
 * Remove an agent's worktree, or clear git's record of one already gone.
 * Returns why it could not, rather than throwing, so one locked worktree does
 * not stop the sweep halfway with the state file unwritten.
 */
async function removeAgentWorktree(git: SimpleGit, abs: string): Promise<string | null> {
  try {
    if (worktreeOnDisk(abs)) {
      await removeWorktree(git, abs, false);
    } else {
      await pruneWorktrees(git);
    }
    removeEmptyLeftover(abs);
    return null;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return /submodule/i.test(message)
      ? `could not remove the worktree: a submodule holds work (${message.split('\n')[0]}); check it, then run \`fleet remove <name> --force\``
      : `could not remove the worktree (${message.split('\n')[0]}); close anything using it and re-run`;
  }
}
