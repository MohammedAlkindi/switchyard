import type { SimpleGit } from 'simple-git';
import { branchOid, branchRef, isMergedInto, revParseOid } from './git.js';
import { sanitizeText } from './mcp.js';
import type { UndoRecord } from './undo.js';

/** A record of a merge that git finished. */
export type MergedRecord = UndoRecord & { headAfter: string };

/**
 * Where a `fleet merge` got to. Merge writes its undo record before git moves
 * the branch and fills in `headAfter` afterwards, so a record without one
 * belongs to a merge that was killed, or that is running right now.
 */
export type MergeProgress =
  /** The record is complete: the merge finished. */
  | { kind: 'done' }
  /** Git finished; only the bookkeeping is missing. `record` is complete. */
  | { kind: 'merged'; record: MergedRecord }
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
  const tip = await branchOid(git, record.into);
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
 * The commits `fleet undo` takes off the target branch, one per line, the tip
 * first. The checks below can be fooled by whoever writes to `.git`, so this is
 * how the operator notices a commit of their own. Agents write these subjects.
 */
export async function mergedCommits(git: SimpleGit, record: MergedRecord): Promise<string> {
  const raw = await git.raw(['rev-list', '--oneline', `${record.headBefore}..${record.headAfter}`]);
  const commits = raw.split('\n').filter(Boolean);
  const shown = commits.slice(0, MAX_COMMITS_SHOWN).map((line) => `  ${sanitizeText(line)}`);
  if (commits.length > shown.length) shown.push(`  and ${commits.length - shown.length} more`);
  return shown.join('\n');
}

/**
 * Whether `headBefore` really is where the target branch stood before the
 * recorded merge, judged from git history instead of the record alone.
 */
export async function recordMatchesMerge(git: SimpleGit, record: MergedRecord): Promise<boolean> {
  // "Already up to date": nothing moved, so the reset is a no-op.
  if (record.headBefore === record.headAfter) return true;

  if (record.headAfter === record.branchTip) {
    // Fast-forward: the target simply moved to the agent's tip, which can be a
    // merge commit itself (`fleet sync` makes one).
    if (!(await isMergedInto(git, record.headBefore, record.headAfter))) return false;
  } else {
    // A merge commit names both sides itself.
    const line = await git.raw(['rev-list', '--parents', '-n', '1', record.headAfter]);
    if (line.trim() !== `${record.headAfter} ${record.headBefore} ${record.branchTip}`) return false;
  }

  // An operator's own commit, or a merge they made by hand and added work to,
  // passes the checks above. The reflog tells them apart: its last entry names
  // the merge, and the one before it is the pre-merge commit. With no reflog to
  // consult, those checks are all git can offer.
  const target = branchRef(record.into);
  const previous = await revParseOid(git, `${target}@{1}`);
  if (previous === null) return true;
  const how = await git.raw(['reflog', 'show', '-1', '--format=%gs', target]);
  // Fleet merges by commit; fleet 0.7.0 and earlier, and an operator, by name.
  const merged = [record.branchTip, record.agent.branch].some((what) => how.startsWith(`merge ${what}:`));
  return previous === record.headBefore && merged;
}
