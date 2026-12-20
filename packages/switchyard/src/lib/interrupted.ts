import type { SimpleGit } from 'simple-git';
import { isMergedInto, revParseOid } from './git.js';
import { sanitizeText } from './mcp.js';
import type { UndoRecord } from './undo.js';

/**
 * Where a `fleet merge` got to. Merge writes its undo record before git moves
 * the branch and fills in `headAfter` afterwards, so a record without one
 * belongs to a merge that was killed, or that is running right now.
 */
export type MergeProgress =
  /** The record is complete: the merge finished. */
  | { kind: 'done' }
  /** Git finished; only the bookkeeping is missing. `record` is complete. */
  | { kind: 'merged'; record: UndoRecord }
  /** Git stopped inside the merge: MERGE_HEAD is still there. */
  | { kind: 'mid-merge' }
  /** The target branch never moved. */
  | { kind: 'not-moved' }
  /** The target branch moved, but not to the result of this merge alone. */
  | { kind: 'moved-on' };

/**
 * Judged from the branch the record names, not from whatever is checked out
 * now, and from git history rather than from the record alone: agents can
 * write `.fleet/undo.json`.
 */
export async function mergeProgress(git: SimpleGit, record: UndoRecord): Promise<MergeProgress> {
  if (record.headAfter !== null) return { kind: 'done' };
  const tip = await revParseOid(git, `refs/heads/${record.into}`);
  if (tip === record.headBefore) {
    // Only our own merge: `git merge --abort` on one the operator started loses work.
    const merging = await revParseOid(git, 'MERGE_HEAD');
    return { kind: merging === record.branchTip ? 'mid-merge' : 'not-moved' };
  }
  if (tip === null) return { kind: 'moved-on' };
  const complete = { ...record, headAfter: tip };
  return (await recordMatchesMerge(git, complete))
    ? { kind: 'merged', record: complete }
    : { kind: 'moved-on' };
}

const MAX_COMMITS_SHOWN = 10;

/**
 * The agent's commits that `fleet undo` takes off the target branch, one per
 * line. Git cannot prove a fast-forward was a merge, so showing them is how the
 * operator notices a commit of their own. Agents write these subjects.
 */
export async function mergedCommits(git: SimpleGit, record: UndoRecord): Promise<string> {
  const raw = await git.raw(['rev-list', '--oneline', `${record.headBefore}..${record.branchTip}`]);
  const commits = raw.split('\n').filter(Boolean);
  const shown = commits.slice(0, MAX_COMMITS_SHOWN).map((line) => `  ${sanitizeText(line)}`);
  if (commits.length > shown.length) shown.push(`  and ${commits.length - shown.length} more`);
  return shown.join('\n');
}

/**
 * Whether `headBefore` really is where the target branch stood before the
 * recorded merge, judged from git history instead of the record alone.
 */
export async function recordMatchesMerge(
  git: SimpleGit,
  record: UndoRecord & { headAfter: string },
): Promise<boolean> {
  // "Already up to date": nothing moved, so the reset is a no-op.
  if (record.headBefore === record.headAfter) return true;

  const line = (await git.raw(['rev-list', '--parents', '-n', '1', record.headAfter])).trim();
  const parents = line.split(/\s+/).slice(1);
  if (parents.length >= 2) {
    // A real merge commit names both sides itself.
    return parents[0] === record.headBefore && parents[1] === record.branchTip;
  }

  // Fast-forward: the target simply moved to the agent's tip.
  if (record.headAfter !== record.branchTip) return false;
  if (!(await isMergedInto(git, record.headBefore, record.headAfter))) return false;
  // A fast-forward leaves no merge commit, so an operator's own last commit
  // looks the same to the checks above. The reflog tells them apart: its last
  // entry names the merge, and the one before it is the pre-merge commit. With
  // no reflog to consult, the ancestry check is all git can offer.
  const target = `refs/heads/${record.into}`;
  const previous = await revParseOid(git, `${target}@{1}`);
  if (previous === null) return true;
  const how = await git.raw(['reflog', 'show', '-1', '--format=%gs', target]);
  return previous === record.headBefore && how.startsWith(`merge ${record.agent.branch}:`);
}
