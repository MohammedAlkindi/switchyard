import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import type { SimpleGit } from 'simple-git';
import { readConfig } from '../lib/config.js';
import { FleetError } from '../lib/errors.js';
import { dim, ok, plural, warn } from '../lib/format.js';
import {
  assertRepoTrusted,
  branchOid,
  currentBranch,
  deleteBranch,
  deleteRef,
  getMainRepoRoot,
  gitAt,
  mergeBranchTip,
  pruneWorktrees,
  removeWorktree,
  revParseOid,
  uncommittedFiles,
  updateRef,
  verifyBranch,
  workTreeStatus,
} from '../lib/git.js';
import { offAgentBranch, readWorktreeHead, removeEmptyLeftover, worktreeOnDisk } from '../lib/head.js';
import { riskyIgnoredFiles, submodulePaths } from '../lib/ignored.js';
import { mergedCommits, mergeProgress, recordMatchesMerge } from '../lib/interrupted.js';
import { withLock } from '../lib/lock.js';
import { sanitizeText } from '../lib/mcp.js';
import { runShell } from '../lib/proc.js';
import { getAgent, readState, worktreeAbsPath, writeState } from '../lib/state.js';
import { assertHooksTrusted } from '../lib/trust.js';
import {
  clearUndoRecord,
  readUndoRecord,
  UNDO_BRANCH_REF,
  UNDO_HEAD_REF,
  writeUndoRecord,
} from '../lib/undo.js';
import type { UndoRecord } from '../lib/undo.js';
import { assertValidationResultClean } from '../lib/validation.js';
import { check } from './check.js';
import { clean } from './clean.js';

export interface MergeOptions {
  /**
   * Explicitly request branch deletion after the merge. This is already the
   * default cleanup; the flag exists for symmetry with `fleet remove`.
   */
  deleteBranch?: boolean;
  /** commander maps --no-clean to clean: false. Default: full cleanup. */
  clean?: boolean;
  /** Refuse merge if AST symbol hazards exist with concurrent agents. */
  semantic?: boolean;
  cwd?: string;
}

export interface MergeResult {
  branch: string;
  /** Branch the agent was merged into (the main worktree's current branch). */
  into: string;
  cleaned: boolean;
  branchDeleted: boolean;
  /** Agents swept afterwards when .fleetrc.json sets autoClean: true. */
  autoCleaned: string[];
}

/**
 * Merge an agent's branch into the main worktree's current branch, guarded by
 * a collision check, and clean up the agent on success. Never leaves the repo
 * mid-merge: a conflicted merge is aborted before the error is reported.
 */
export async function merge(name: string, options: MergeOptions = {}): Promise<MergeResult> {
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd());
  return withLock(repoRoot, 'merge', () => mergeLocked(name, options, repoRoot));
}

async function mergeLocked(
  name: string,
  options: MergeOptions,
  repoRoot: string,
): Promise<MergeResult> {
  const git = gitAt(repoRoot);
  const state = readState(repoRoot);
  const config = readConfig(repoRoot);
  const record = getAgent(state, name);
  await verifyBranch(git, record.branch, 'Agent');

  // Refuse before any gate runs: nothing from .fleetrc.json executes until the
  // operator has approved its commands.
  if (config.validate) assertHooksTrusted(repoRoot, config, 'validate');
  else if (config.preMerge) assertHooksTrusted(repoRoot, config, 'preMerge');

  // Every gate below judges record.branch, and validate runs in the worktree.
  // If the worktree has moved off that branch, the gates would certify one
  // thing while the merge took another, and cleanup would drop the real work.
  const agentDir = worktreeAbsPath(repoRoot, record);
  const moved = offAgentBranch(
    await readWorktreeHead(agentDir),
    record.branch,
    await branchOid(git, record.branch),
    agentDir,
  );
  if (moved) {
    throw new FleetError(
      `Refusing to merge "${name}": ${moved}\n` +
        `Put the work on ${record.branch} (or switch back to it), then re-run.`,
    );
  }

  const doClean = options.clean ?? true;
  if (options.deleteBranch && !doClean) {
    throw new FleetError('--delete-branch and --no-clean contradict each other; pick one.');
  }

  const into = await currentBranch(git);
  if (!into) {
    throw new FleetError(
      'HEAD is detached in the main worktree. Check out the branch you want to merge into first.',
    );
  }

  // An earlier merge that was killed can still be undone. Starting another one
  // would overwrite the only record of it. Re-running the same merge finishes it.
  const previous = readUndoRecord(repoRoot);
  const progress = previous && (await mergeProgress(git, previous));
  if (previous && progress?.kind === 'merged') {
    const same =
      previous.agent.name === name &&
      previous.branchTip === (await branchOid(git, record.branch));
    if (!same) {
      throw new FleetError(
        `The merge of ${previous.agent.branch} into ${previous.into} was interrupted and is not settled. ` +
          `It put these commits on ${previous.into}:\n${await mergedCommits(git, progress.record)}\n` +
          `Take them off with \`fleet undo\`, which resets ${previous.into} to ${previous.headBefore.slice(0, 12)}, ` +
          'or keep them with `fleet doctor --fix`. Then re-run this merge.',
      );
    }
  }

  const mainStatus = await workTreeStatus(git);
  if (mainStatus.conflicted.length > 0) {
    throw new FleetError(
      `The main worktree already has an unresolved merge (${plural(
        mainStatus.conflicted.length,
        'conflicted file',
      )}). Resolve or abort it first.`,
    );
  }

  // Collision gate: refuse while another still-active agent touches the same
  // files. Reuses `fleet check` (which prints its table) rather than a second
  // implementation of the cross-reference.
  if (Object.keys(state.agents).length >= 2) {
    const { collisions, semanticHazards } = await check({ cwd: repoRoot, semantic: options.semantic });
    const blocking = collisions.filter((c) => c.agents.includes(name));
    if (blocking.length > 0) {
      const lines = blocking
        .map((c) => `  ${c.file} (${c.agents.filter((a) => a !== name).join(', ')})`)
        .join('\n');
      throw new FleetError(
        `Refusing to merge "${name}": ${plural(blocking.length, 'file is', 'files are')} also touched by other active agents:\n` +
          `${lines}\n` +
          'Merge or remove those agents first (or resolve the overlap), then re-run.',
      );
    }
    if (options.semantic && semanticHazards && semanticHazards.length > 0) {
      const blockingHazards = semanticHazards.filter(
        (h) => h.providerAgent === name || h.consumerAgent === name,
      );
      if (blockingHazards.length > 0) {
        const hazardLines = blockingHazards.map((h) => `  - [${h.type}] ${h.details}`).join('\n');
        throw new FleetError(
          `Refusing to merge "${name}": ${plural(blockingHazards.length, 'semantic hazard')} detected with concurrent agents:\n` +
            `${hazardLines}\n` +
            'Resolve contract modifications or synchronise concurrent agents before merging.',
        );
      }
    }
  }

  // The commit the gates below judge. Anything committed after this, other than
  // by the validate command itself, has passed no gate.
  let gatedTip = await branchOid(git, record.branch);

  // Validation gate: with a `validate` command configured, the agent's tip
  // must pass it here, now. A pass recorded in .fleet/state.json is never
  // enough to merge: every agent worktree can write that file, so a recorded
  // pass proves nothing about the commit. The run is recorded either way so
  // `fleet list` shows the outcome. Runs before preMerge so the recorded gate
  // fails first.
  if (config.validate) {
    const hookDir = worktreeAbsPath(repoRoot, record);
    const tip = await branchOid(git, record.branch);
    if (!tip) {
      throw new FleetError(`Could not resolve the tip of ${record.branch}; refusing to merge.`);
    }
    if (!existsSync(hookDir)) {
      throw new FleetError(
        `Cannot validate "${name}": no worktree to run the validate command in (${hookDir}).\n` +
          'Restore the worktree (`fleet doctor --fix`), then re-run the merge.',
      );
    }
    const dirtyFiles = await uncommittedFiles(hookDir);
    if (dirtyFiles.length > 0) {
      throw new FleetError(
        `Cannot validate "${name}": ${plural(dirtyFiles.length, 'uncommitted change')} in ${hookDir}.\n` +
          'A validation record certifies a commit; commit the work first, then re-run.',
      );
    }
    console.log(dim(`validate: ${config.validate}`));
    const exitCode = await runShell(config.validate, hookDir);
    await assertValidationResultClean(name, hookDir);
    // Re-resolve in case the command itself committed (e.g. an autofixer).
    const certified = (await branchOid(git, record.branch)) ?? tip;
    gatedTip = certified;
    record.validation = {
      commit: certified,
      ok: exitCode === 0,
      at: new Date().toISOString(),
      command: config.validate,
    };
    writeState(repoRoot, state);
    if (exitCode !== 0) {
      throw new FleetError(
        `validate failed (exit ${exitCode}): ${config.validate}\n` +
          `The merge was not started — ${into} is unchanged.`,
      );
    }
  }

  // preMerge hook: e.g. "npm test" in the agent's worktree. Runs after the
  // collision gate and before the merge starts, so a failure aborts cleanly.
  if (config.preMerge) {
    const hookDir = worktreeAbsPath(repoRoot, record);
    if (existsSync(hookDir)) {
      console.log(dim(`preMerge: ${config.preMerge}`));
      const exitCode = await runShell(config.preMerge, hookDir);
      if (exitCode !== 0) {
        throw new FleetError(
          `preMerge hook failed (exit ${exitCode}): ${config.preMerge}\n` +
            `The merge was not started — ${into} is unchanged.`,
        );
      }
    } else {
      console.log(warn(`preMerge hook skipped: worktree missing (${hookDir})`));
    }
  }

  const branchTip = await branchOid(git, record.branch);
  const head = await revParseOid(git, 'HEAD');
  // Re-running a merge that already landed (killed before cleanup, or kept with
  // --no-clean): the undo point is still where the branch stood before it.
  const headBefore = (await landedFrom(git, previous, name, into, branchTip, head)) ?? head;
  if (!headBefore || !branchTip) {
    throw new FleetError(
      'Could not resolve HEAD or the agent branch; refusing to merge without undo state.',
    );
  }
  if (branchTip !== gatedTip) {
    throw new FleetError(
      `Refusing to merge "${name}": ${record.branch} moved while the merge gates ran ` +
        `(${(gatedTip ?? 'none').slice(0, 12)} -> ${branchTip.slice(0, 12)}).\n` +
        `The new commits passed no gate. Re-run the merge. ${into} is unchanged.`,
    );
  }
  // The validate and preMerge commands just ran agent-written code in the
  // agent's worktree. Look at the shared config again before the merge that
  // checks files out on the target branch.
  await assertRepoTrusted(repoRoot);

  const overwritten = await ignoredFilesOverwritten(git, repoRoot, branchTip);
  if (overwritten.length > 0) {
    throw new FleetError(
      `Refusing to merge "${name}": ${record.branch} adds ${plural(overwritten.length, 'file')} that ` +
        `already exist untracked in the main worktree, and git would overwrite ignored ones without asking:\n` +
        overwritten.map((p) => `  ${p}`).join('\n') +
        `\nMove them aside (or drop them from ${record.branch}), then re-run. ${into} is unchanged.`,
    );
  }

  // Everything `fleet undo` needs goes to disk before git moves the branch, so a
  // merge killed at any later point can be rolled back. `headAfter` is filled in
  // once git is done. The refs keep the commits after the branch is deleted.
  // Any merge attempt replaces the previous single-slot record.
  const pendingUndo: UndoRecord = {
    version: 1,
    agent: record,
    into,
    headBefore,
    branchTip,
    headAfter: null,
    cleaned: false,
    branchDeleted: false,
    mergedAt: new Date().toISOString(),
  };
  writeUndoRecord(repoRoot, pendingUndo);
  await updateRef(git, UNDO_HEAD_REF, headBefore);
  await updateRef(git, UNDO_BRANCH_REF, branchTip);
  const forgetUndo = async (): Promise<void> => {
    clearUndoRecord(repoRoot);
    await deleteRef(git, UNDO_HEAD_REF);
    await deleteRef(git, UNDO_BRANCH_REF);
  };

  try {
    await mergeBranchTip(repoRoot, record.branch, branchTip);
  } catch (err) {
    const status = await workTreeStatus(git);
    if (status.conflicted.length > 0) {
      // Never leave the repo mid-merge: abort before reporting.
      await git.raw(['merge', '--abort']);
      await forgetUndo();
      throw new FleetError(
        `Merging ${record.branch} into ${into} conflicts in ${plural(status.conflicted.length, 'file')}:\n` +
          status.conflicted.map((f) => `  ${f}`).join('\n') +
          `\nThe merge was aborted — ${into} is unchanged. Resolve manually with \`git merge ${record.branch}\` when ready.`,
      );
    }
    await forgetUndo();
    const message = err instanceof Error ? err.message : String(err);
    throw new FleetError(`git merge failed before starting: ${message}`);
  }

  const headAfter = await revParseOid(git, 'HEAD');
  if (!headAfter) {
    throw new FleetError(
      `Merged ${record.branch} into ${into}, but could not resolve the new HEAD; cleanup was not started.\n` +
        `Undo refs were kept at ${UNDO_HEAD_REF} and ${UNDO_BRANCH_REF} for manual recovery.`,
    );
  }
  const provisionalUndo: UndoRecord = { ...pendingUndo, headAfter };
  try {
    // Persist before cleanup: remove-worktree, delete-branch, or state writes
    // can fail independently after the target branch has already moved.
    writeUndoRecord(repoRoot, provisionalUndo);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new FleetError(
      `Merged ${record.branch} into ${into}, but could not save undo metadata; cleanup was not started.\n` +
        `${message}\nUndo refs were kept for manual recovery.`,
    );
  }

  console.log(ok(`Merged ${record.branch} into ${into}.`));

  let cleaned = false;
  let branchDeleted = false;
  if (!doClean) {
    console.log(
      dim(`  --no-clean: worktree and ${record.branch} kept. Run \`fleet remove ${name} --delete-branch\` later.`),
    );
  } else {
    const abs = worktreeAbsPath(repoRoot, record);
    const dirty = worktreeOnDisk(abs) ? await uncommittedFiles(abs) : [];
    const atRisk = worktreeOnDisk(abs)
      ? await riskyIgnoredFiles(abs, repoRoot, config.copyOnSpawn ?? [])
      : [];
    const submodules = worktreeOnDisk(abs) ? await submodulePaths(abs) : [];
    if (dirty.length > 0 || atRisk.length > 0 || submodules.length > 0) {
      // The merge itself succeeded; don't fail it, and never discard work.
      if (dirty.length > 0) {
        console.log(warn(`  worktree kept: ${plural(dirty.length, 'uncommitted change')} in ${abs}`));
      }
      if (atRisk.length > 0) {
        console.log(
          warn(`  worktree kept: ${plural(atRisk.length, 'git-ignored file')} found nowhere else in ${abs}:`),
        );
        for (const p of atRisk) console.log(dim(`    ${sanitizeText(p)}`));
      }
      if (submodules.length > 0) {
        console.log(
          warn(`  worktree kept: ${plural(submodules.length, 'submodule')} Fleet does not look inside in ${abs}:`),
        );
        for (const p of submodules) console.log(dim(`    ${sanitizeText(p)}`));
      }
      console.log(
        dim(`  commit or move them, or run \`fleet remove ${name} --force\` to discard; ${record.branch} kept.`),
      );
    } else {
      let removed = true;
      try {
        if (worktreeOnDisk(abs)) {
          await removeWorktree(git, abs, false);
        } else {
          await pruneWorktrees(git);
        }
        removeEmptyLeftover(abs);
      } catch (err) {
        // The merge itself succeeded; a worktree in use (Windows) must not turn
        // that into a failure or leave the agent half-removed and forgotten.
        removed = false;
        const message = err instanceof Error ? err.message : String(err);
        console.log(warn(`  worktree not removed: ${message.split('\n')[0]}`));
        console.log(
          dim(
            /submodule/i.test(message)
              ? `  ${record.branch} kept. Check the submodules for work, then run \`fleet remove ${name} --force\`.`
              : `  ${record.branch} kept. Close anything using ${abs}, then run \`fleet clean\`.`,
          ),
        );
      }
      if (removed) {
        // Safe force-delete: the branch was just merged into `into`.
        await deleteBranch(git, record.branch, true);
        delete state.agents[name];
        writeState(repoRoot, state);
        cleaned = true;
        branchDeleted = true;
        console.log(`  removed worktree and deleted ${record.branch}`);
      }
    }
  }

  // The flags are useful history, but recovery inspects live state so the
  // provisional record remains sufficient if this update is interrupted.
  writeUndoRecord(repoRoot, { ...provisionalUndo, cleaned, branchDeleted });

  let autoCleaned: string[] = [];
  if (config.autoClean && doClean) {
    const swept = await clean({ cwd: repoRoot });
    autoCleaned = swept.cleaned.map((c) => c.name);
  }

  return { branch: record.branch, into, cleaned, branchDeleted, autoCleaned };
}

/**
 * Where `into` stood before this agent's branch was merged, when the previous
 * undo record shows that merge is the last thing that happened to it.
 */
async function landedFrom(
  git: SimpleGit,
  previous: UndoRecord | null,
  name: string,
  into: string,
  branchTip: string | null,
  head: string | null,
): Promise<string | null> {
  if (!previous || !head || previous.agent.name !== name) return null;
  if (previous.into !== into || previous.branchTip !== branchTip) return null;
  if (previous.headAfter !== null && previous.headAfter !== head) return null;
  return (await recordMatchesMerge(git, { ...previous, headAfter: head })) ? previous.headBefore : null;
}

/**
 * Paths the merge would add that already exist on disk without being tracked,
 * with different content. git refuses for plain untracked files but overwrites
 * ignored ones (a local .env) silently, and --no-overwrite-ignore only covers
 * fast-forwards.
 */
async function ignoredFilesOverwritten(
  git: SimpleGit,
  repoRoot: string,
  branchTip: string,
): Promise<string[]> {
  const added = async (range: string[]): Promise<string[]> =>
    (await git.raw(['diff', '--name-only', '--no-renames', '-z', '--diff-filter=A', ...range]))
      .split('\0')
      .filter(Boolean);
  // Added by the branch since it forked, and not tracked by the current branch.
  const missingFromHead = new Set(await added(['HEAD', branchTip]));
  const candidates = (await added([`HEAD...${branchTip}`])).filter((p) => missingFromHead.has(p));

  const result: string[] = [];
  for (const p of candidates) {
    try {
      lstatSync(path.join(repoRoot, p));
    } catch {
      continue;
    }
    const theirs = (await git.raw(['rev-parse', `${branchTip}:${p}`])).trim();
    let ours: string | null = null;
    try {
      ours = (await git.raw(['hash-object', '--', p])).trim();
    } catch {
      ours = null; // a directory or unreadable file: not the same content
    }
    if (ours !== theirs) result.push(p);
  }
  return result;
}
