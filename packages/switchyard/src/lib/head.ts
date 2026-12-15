import { existsSync } from 'node:fs';
import { gitAt, revParseOid } from './git.js';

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
  /** Commits reachable from HEAD that no local branch holds. */
  unreachable: number;
}

/** HEAD of the worktree at `dir`, or null when the directory or its HEAD is gone. */
export async function readWorktreeHead(dir: string): Promise<WorktreeHead | null> {
  if (!existsSync(dir)) return null;
  const git = gitAt(dir);
  const oid = await revParseOid(git, 'HEAD');
  if (!oid) return null;
  let branch: string | null = null;
  try {
    branch = (await git.raw(['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim() || null;
  } catch {
    branch = null;
  }
  const count = await git.raw(['rev-list', '--count', 'HEAD', '--not', '--branches']);
  return { branch, oid, unreachable: Number(count.trim()) || 0 };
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
