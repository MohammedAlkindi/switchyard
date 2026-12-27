import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { FleetError } from '../lib/errors.js';
import { dim, ok, plural, warn } from '../lib/format.js';
import {
  addWorktreeForBranch,
  branchExists,
  branchRef,
  createBranchAt,
  currentBranch,
  deleteRef,
  getMainRepoRoot,
  gitAt,
  isMergedInto,
  pruneWorktrees,
  resetHardTo,
  revParseOid,
  uncommittedFiles,
} from '../lib/git.js';
import type { SimpleGit } from 'simple-git';
import { mergedCommits, mergeProgress, recordMatchesMerge } from '../lib/interrupted.js';
import type { MergedRecord } from '../lib/interrupted.js';
import { withLock } from '../lib/lock.js';
import { readState, worktreeAbsPath, writeState } from '../lib/state.js';
import { clearUndoRecord, readUndoRecord, UNDO_BRANCH_REF, UNDO_HEAD_REF } from '../lib/undo.js';

export interface UndoOptions {
  cwd?: string;
}

export interface UndoResult {
  agent: string;
  into: string;
  restoredBranch: boolean;
  restoredWorktree: boolean;
}

/**
 * Roll back the last `fleet merge`: reset the target branch to its pre-merge
 * commit, recreate the agent's branch and worktree if the merge cleaned them
 * up, and restore the state entry. Single level — a newer merge overwrites
 * the record. Every precondition is checked before anything is touched.
 */
export async function undo(options: UndoOptions = {}): Promise<UndoResult> {
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd());
  return withLock(repoRoot, 'undo', () => undoLocked(repoRoot));
}

/** The record to undo, completed from git history if its merge was killed. */
async function recordToUndo(git: SimpleGit, repoRoot: string): Promise<MergedRecord> {
  const record = readUndoRecord(repoRoot);
  if (!record) {
    const headBefore = await revParseOid(git, UNDO_HEAD_REF);
    throw new FleetError(
      'Nothing to undo: no fleet merge has been recorded.' +
        (headBefore
          ? `\nA merge by fleet 0.6.0 or earlier may have been interrupted here. ` +
            `Its target branch stood at ${headBefore} before the merge.`
          : ''),
    );
  }
  const progress = await mergeProgress(git, record);
  switch (progress.kind) {
    case 'done':
      return record as MergedRecord;
    case 'merged':
      console.log(
        warn(`The merge of ${record.agent.branch} into ${record.into} was interrupted; undoing it.`),
      );
      return progress.record;
    case 'mid-merge':
      throw new FleetError(
        `The merge of ${record.agent.branch} into ${record.into} was interrupted while git was merging.\n` +
          'Run `git merge --abort` in the main worktree to go back, then re-run the merge.',
      );
    case 'not-moved':
      throw new FleetError(
        `Nothing to undo: the merge of ${record.agent.branch} was interrupted before ${record.into} moved.\n` +
          'Check `git status` in the main worktree for files git had already written.',
      );
    case 'moved-on':
      throw new FleetError(
        `The merge of ${record.agent.branch} into ${record.into} was interrupted, and ${record.into} has changed since.\n` +
          `Undo would discard newer work — refusing. Before the merge it stood at ${record.headBefore}.`,
      );
  }
}

async function undoLocked(repoRoot: string): Promise<UndoResult> {
  const git = gitAt(repoRoot);
  const record = await recordToUndo(git, repoRoot);
  // The undo record is persisted input. Resolve and validate its path before
  // reset --hard or ref restoration touches anything.
  const abs = worktreeAbsPath(repoRoot, record.agent);

  const undoHead = await revParseOid(git, UNDO_HEAD_REF);
  const undoBranch = await revParseOid(git, UNDO_BRANCH_REF);
  if (undoHead !== record.headBefore || undoBranch !== record.branchTip) {
    throw new FleetError(
      'Undo refs are missing or do not match the recorded merge — refusing to guess.\n' +
        'Delete .fleet/undo.json to discard the record.',
    );
  }

  const branch = await currentBranch(git);
  if (branch !== record.into) {
    throw new FleetError(
      `The merge went into "${record.into}" but the current branch is ${branch ?? '(detached HEAD)'}.\n` +
        `Check out ${record.into} first, then re-run fleet undo.`,
    );
  }

  const head = await revParseOid(git, 'HEAD');
  if (head !== record.headAfter) {
    throw new FleetError(
      'History moved since the merge: HEAD is no longer the recorded post-merge commit.\n' +
        'Undo would discard newer work — refusing. Revert manually if you still need to.',
    );
  }

  // undo.json and the undo refs live where every agent worktree can write
  // them, so agreeing with each other proves nothing. Check the record
  // against what the merge commit itself says before resetting to it.
  if (!(await recordMatchesMerge(git, record))) {
    throw new FleetError(
      'The undo record does not match the merge it claims to undo: its pre-merge commit is not ' +
        `where ${record.into} was before the merge.\n` +
        'Refusing to reset. Delete .fleet/undo.json to discard the record, and revert manually if needed.',
    );
  }

  // Untracked files are untouched by reset --hard; only tracked changes block.
  const dirty = (await uncommittedFiles(repoRoot)).filter((f) => f.status !== '??');
  if (dirty.length > 0) {
    throw new FleetError(
      `The main worktree has ${plural(dirty.length, 'uncommitted change')}. ` +
        'Commit them on a new branch (git switch -c <name>) and switch back, then ' +
        're-run fleet undo — committing them on this branch instead would move HEAD ' +
        'and make undo refuse. ' +
        'Do not stash: all worktrees of a repository share one stash list, so a ' +
        'hook in another worktree can drop your stash entry and lose the work.',
    );
  }

  // reset --hard recreates every path the merge deleted, overwriting whatever
  // file now sits there, untracked or ignored. The status check above cannot
  // see those, so look for each one on disk.
  const deleted = (
    await git.raw([
      'diff', '--name-only', '--no-renames', '-z', '--diff-filter=D', record.headBefore, record.headAfter,
    ])
  )
    .split('\0')
    .filter(Boolean);
  const inTheWay = deleted.filter((p) => {
    try {
      lstatSync(path.join(repoRoot, p));
      return true;
    } catch {
      return false;
    }
  });
  if (inTheWay.length > 0) {
    throw new FleetError(
      `Undo would overwrite ${plural(inTheWay.length, 'file')} the merge deleted and that exist again in the main worktree:\n` +
        inTheWay.map((p) => `  ${p}`).join('\n') +
        '\nMove them aside first, then re-run fleet undo.',
    );
  }

  // The agent may have been spawned again under the same name since the merge.
  // Restoring then would skip the existing branch, leave the merged commits on
  // no branch, and overwrite the new agent's record.
  const name = record.agent.name;
  const current = readState(repoRoot).agents[name];
  if (current && current.createdAt !== record.agent.createdAt) {
    throw new FleetError(
      `An agent named "${name}" exists again since the merge. Undo would replace it and leave the ` +
        `merged commits on no branch.\nRemove or rename that agent first, then re-run fleet undo.`,
    );
  }
  if (
    (await branchExists(git, record.agent.branch)) &&
    !(await isMergedInto(git, record.branchTip, branchRef(record.agent.branch)))
  ) {
    throw new FleetError(
      `${record.agent.branch} now points somewhere that does not contain the merged commits ` +
        `(${record.branchTip.slice(0, 12)}).\nUndo would leave them on no branch. ` +
        `Rename or delete ${record.agent.branch} first, then re-run fleet undo.`,
    );
  }

  if (record.headBefore !== record.headAfter) {
    const which = record.headAfter === record.branchTip ? 'They' : 'All but the merge commit';
    console.log(`Taking these commits off ${record.into}. ${which} stay on ${record.agent.branch}:`);
    console.log(await mergedCommits(git, record));
  }
  await resetHardTo(git, record.headBefore);

  // Cleanup may have been interrupted before its final flags were persisted.
  // Recover from live branch/worktree state rather than trusting those flags.
  let restoredBranch = false;
  if (!(await branchExists(git, record.agent.branch))) {
    await createBranchAt(git, record.agent.branch, record.branchTip);
    restoredBranch = true;
  }

  let restoredWorktree = false;
  if (!existsSync(abs)) {
    // A worktree deleted by hand is still registered; git refuses to add it
    // again until the stale record is pruned.
    await pruneWorktrees(git);
    await addWorktreeForBranch(git, abs, record.agent.branch);
    restoredWorktree = true;
  }

  const state = readState(repoRoot);
  state.agents[record.agent.name] = record.agent;
  writeState(repoRoot, state);

  await deleteRef(git, UNDO_HEAD_REF);
  await deleteRef(git, UNDO_BRANCH_REF);
  clearUndoRecord(repoRoot);

  if (record.headBefore === record.headAfter) {
    console.log(
      warn(
        `${record.agent.branch} was already in ${record.into} when that merge ran, so ${record.into} is unchanged.`,
      ),
    );
  } else {
    console.log(ok(`Undid the merge of ${record.agent.branch} into ${record.into}.`));
    console.log(`  ${record.into} reset to ${record.headBefore.slice(0, 12)}`);
  }
  if (restoredBranch) console.log(`  branch ${record.agent.branch} restored`);
  if (restoredWorktree) console.log(`  worktree restored at ${abs}`);
  console.log(dim('  single-level: the undo record is now cleared'));

  return {
    agent: record.agent.name,
    into: record.into,
    restoredBranch,
    restoredWorktree,
  };
}
