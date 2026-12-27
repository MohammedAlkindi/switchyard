import { existsSync, readdirSync, rmdirSync } from 'node:fs';
import path from 'node:path';
import { gitAt } from './git.js';

/**
 * Where an agent's worktree HEAD points. Agents run their own git commands, so
 * a worktree can leave `fleet/<name>`: detached, or on another branch. Commands
 * that act on the recorded branch must look first, or they act on the wrong
 * commits and drop the real ones.
 */
export interface WorktreeHead {
  /** Branch checked out in the worktree, or null when HEAD is detached. */
  branch: string | null;
  oid: string;
  /** When detached, commits reachable from HEAD that no local branch holds; else 0. */
  unreachable: number;
}

/**
 * True when `dir` is still a worktree: it has the `.git` file git writes there.
 * A removal that failed halfway (a file in use on Windows) can leave the
 * directory without it; git run inside such a directory would walk up and
 * answer for the main checkout instead.
 */
export function worktreeOnDisk(dir: string): boolean {
  return existsSync(path.join(dir, '.git'));
}

/** Remove what a half-finished worktree removal left behind, if it is empty. */
export function removeEmptyLeftover(dir: string): void {
  if (!existsSync(dir) || worktreeOnDisk(dir)) return;
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // Still in use or not empty: leave it for the operator.
  }
}

/** HEAD of the worktree at `dir`, or null when the directory or its HEAD is gone. */
export async function readWorktreeHead(dir: string): Promise<WorktreeHead | null> {
  if (!worktreeOnDisk(dir)) return null;
  const git = gitAt(dir);
  let oid: string;
  let full: string;
  try {
    // One call for both: the commit, then the branch ref, or "HEAD" when detached.
    const out = await git.raw(['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD']);
    [oid = '', full = ''] = out.trim().split('\n').map((l) => l.trim());
    // rev-parse gives no name when a tag is called HEAD as well.
    if (oid && !full) full = (await git.raw(['symbolic-ref', '--quiet', 'HEAD'])).trim();
  } catch {
    return null;
  }
  if (!oid) return null;
  if (full.startsWith('refs/heads/')) {
    return { branch: full.slice('refs/heads/'.length), oid, unreachable: 0 };
  }
  const count = await git.raw(['rev-list', '--count', 'HEAD', '--not', '--branches']);
  return { branch: null, oid, unreachable: Number(count.trim()) || 0 };
}

/**
 * Why removing this worktree would lose commits, or null when it would not.
 * Only a detached HEAD can hold commits that no branch keeps.
 */
export function lossOnRemove(head: WorktreeHead | null, dir: string): string | null {
  if (!head || head.branch !== null || head.unreachable === 0) return null;
  return (
    `HEAD in ${dir} is detached with ${head.unreachable} commit(s) that no branch holds (${head.oid.slice(0, 7)}).\n` +
    `Removing the worktree would lose them. Save them first, e.g. \`git -C "${dir}" switch -c <new-branch>\`.`
  );
}

/**
 * Why `branch` does not describe the worktree's work, or null when it does:
 * HEAD on `branch`, or detached exactly at its tip.
 */
export function offAgentBranch(
  head: WorktreeHead | null,
  branch: string,
  branchTip: string | null,
  dir: string,
): string | null {
  if (!head || head.branch === branch) return null;
  if (head.branch === null) {
    if (head.oid === branchTip) return null;
    return (
      `HEAD in ${dir} is detached at ${head.oid.slice(0, 7)}, not on ${branch}` +
      (head.unreachable > 0 ? ` (${head.unreachable} commit(s) no branch holds).` : '.')
    );
  }
  return `the worktree ${dir} is on branch "${head.branch}", not ${branch}.`;
}
