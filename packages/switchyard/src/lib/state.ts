import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { FleetError } from './errors.js';
import { writeFileAtomic } from './safefs.js';

/**
 * Result of the last `fleet validate` run for an agent, pinned to a commit.
 * Staleness is never stored — readers compare `commit` against the live branch
 * tip (and `command` against the configured one), so the record cannot claim
 * more than "this exact commit got this exact result".
 */
export interface ValidationRecord {
  /** Branch tip the run certifies. */
  commit: string;
  ok: boolean;
  /** ISO 8601 timestamp of the run. */
  at: string;
  /** The command that ran, so changing the configured command invalidates the record. */
  command: string;
}

/** One Switchyard-managed agent: a branch plus the worktree it is checked out in. */
export interface AgentRecord {
  name: string;
  /** Branch the agent works on, always `fleet/<name>`. */
  branch: string;
  /** Branch the agent was spawned from; used as the diff/merge base. */
  baseBranch: string;
  /** Worktree location relative to the repo root, with forward slashes. */
  worktreePath: string;
  /** ISO 8601 timestamp of when the agent was spawned. */
  createdAt: string;
  /** Last `fleet validate` outcome; absent until the agent is first validated. */
  validation?: ValidationRecord;
}

/** Shape of `.fleet/state.json` — the source of truth for all Switchyard commands. */
export interface FleetState {
  version: 1;
  agents: Record<string, AgentRecord>;
}

export function fleetDir(repoRoot: string): string {
  return path.join(repoRoot, '.fleet');
}

export function statePath(repoRoot: string): string {
  return path.join(fleetDir(repoRoot), 'state.json');
}

export function worktreesDir(repoRoot: string): string {
  return path.join(fleetDir(repoRoot), 'worktrees');
}

function corruptedState(file: string, detail?: string): FleetError {
  return new FleetError(
    `Switchyard state file is corrupted: ${file}` +
      (detail ? `\n${detail}` : '') +
      '\nRun `fleet doctor --fix` to rebuild it from registered worktrees. ' +
      'Your worktrees and branches are not modified by this refusal.',
  );
}

/**
 * Whether a recorded branch name is safe to hand to git as a revision. The
 * record is agent-writable, so a value that starts with `-` (read as an
 * option) or holds characters git forbids in ref names is refused up front
 * instead of failing somewhere inside a command.
 */
export function isSafeBranchName(name: unknown): name is string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name.endsWith('.lock') || name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  // Control characters, space and the characters git check-ref-format rejects.
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u0020\u007f~^:?*[\\]/.test(name);
}

export function readState(repoRoot: string): FleetState {
  const file = statePath(repoRoot);
  if (!existsSync(file)) {
    return { version: 1, agents: {} };
  }
  // Strip a UTF-8 BOM: Windows editors add one and JSON.parse rejects it.
  const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    typeof (parsed as FleetState).agents !== 'object' ||
    (parsed as FleetState).agents === null
  ) {
    throw corruptedState(file);
  }

  for (const [key, value] of Object.entries((parsed as FleetState).agents)) {
    if (
      value === null ||
      typeof value !== 'object' ||
      typeof (value as AgentRecord).name !== 'string' ||
      typeof (value as AgentRecord).worktreePath !== 'string' ||
      (value as AgentRecord).name !== key
    ) {
      throw corruptedState(file, `Agent record "${key}" has an invalid name or worktree path.`);
    }
    if (!isSafeBranchName((value as AgentRecord).baseBranch)) {
      throw corruptedState(
        file,
        `Agent record "${key}" has an unusable base branch: ${JSON.stringify((value as AgentRecord).baseBranch)}.`,
      );
    }
    try {
      worktreeAbsPath(repoRoot, value as AgentRecord);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw corruptedState(file, detail);
    }
  }
  return parsed as FleetState;
}

export function writeState(repoRoot: string, state: FleetState): void {
  // Write-then-rename so a crash mid-write never leaves a half-written state
  // file, through a helper that will not write through a link an agent left
  // at the file's name or redirect through a linked `.fleet`.
  writeFileAtomic(statePath(repoRoot), `${JSON.stringify(state, null, 2)}\n`, { root: repoRoot });
}

/** Look up an agent by name, with a helpful error listing known agents. */
export function getAgent(state: FleetState, name: string): AgentRecord {
  const record = state.agents[name];
  if (!record) {
    const known = Object.keys(state.agents).sort();
    const hint =
      known.length > 0
        ? `Known agents: ${known.join(', ')}.`
        : 'No agents are registered. Run `fleet spawn <name>` to create one.';
    throw new FleetError(`No agent named "${name}". ${hint}`);
  }
  return record;
}

export function sameRealPath(left: string, right: string): boolean {
  const a = realpathSync.native(left);
  const b = realpathSync.native(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The repository's common git directory, read from disk. Null when it cannot be found. */
export function commonGitDir(repoRoot: string): string | null {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const stat = lstatSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      // `git init --separate-git-dir` leaves a gitfile in the main checkout.
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
      if (match?.[1]) return path.resolve(repoRoot, match[1]);
    }
  } catch {
    // Fall through.
  }
  return null;
}

/**
 * Why `worktree` is not safe to run git in, or null when it is.
 *
 * Fleet runs `git status`, `git diff` and `git merge` with an agent worktree
 * as the working directory. Git finds its repository through `<worktree>/.git`,
 * a file the agent owns. Replaced with a directory, or pointed somewhere else,
 * it makes git read a config fleet never looked at, with filter and diff
 * commands of the agent's choosing. So the link has to be the one
 * `git worktree add` wrote: a gitfile naming an entry of this repository's
 * `.git/worktrees/`, whose own `commondir` leads back to this repository.
 *
 * A directory with no `.git` at all is left to the callers, which already
 * treat it as a missing worktree.
 */
export function linkedWorktreeProblem(repoRoot: string, worktree: string): string | null {
  const dotGit = path.join(worktree, '.git');
  let stat;
  try {
    stat = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return `${dotGit} is a ${stat.isDirectory() ? 'directory' : 'link'}, not the gitfile git wrote`;
  }
  const common = commonGitDir(repoRoot);
  if (common === null) return null; // An unusual layout this check cannot read.
  try {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!match?.[1]) return `${dotGit} has no gitdir line`;
    const admin = path.resolve(worktree, match[1]);
    if (!sameRealPath(path.dirname(admin), path.join(common, 'worktrees'))) {
      return `${dotGit} points at ${admin}, which is not under this repository's .git/worktrees`;
    }
    const commondir = readFileSync(path.join(admin, 'commondir'), 'utf8').trim();
    if (!sameRealPath(path.resolve(admin, commondir), common)) {
      return `${path.join(admin, 'commondir')} does not lead back to this repository`;
    }
  } catch (err) {
    return `${dotGit} could not be checked (${err instanceof Error ? err.message : String(err)})`;
  }
  return null;
}

export function worktreeAbsPath(repoRoot: string, record: AgentRecord): string {
  const expectedBranch = `fleet/${record.name}`;
  if (record.branch !== expectedBranch) {
    throw new FleetError(
      `Unsafe agent branch for "${record.name}": "${String(record.branch)}".\n` +
        `Expected "${expectedBranch}"; refusing to redirect this agent's Git operations.`,
    );
  }

  const managedRoot = path.resolve(worktreesDir(repoRoot));
  const candidate = path.resolve(repoRoot, record.worktreePath);
  const relative = path.relative(managedRoot, candidate);
  const directChild =
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    !relative.includes(path.sep);

  if (!directChild || relative !== record.name) {
    const expected = path.join('.fleet', 'worktrees', record.name).split(path.sep).join('/');
    throw new FleetError(
      `Unsafe worktree path for agent "${record.name}": "${record.worktreePath}".\n` +
        `Expected "${expected}"; refusing to access a path outside the agent's managed worktree.`,
    );
  }

  // Lexical containment also has to survive filesystem indirection. A symlink
  // or Windows junction at either the managed root or agent directory must not
  // redirect a destructive Git command outside the repository.
  if (existsSync(managedRoot) && existsSync(candidate)) {
    try {
      const repoReal = realpathSync.native(repoRoot);
      const managedReal = realpathSync.native(managedRoot);
      const candidateReal = realpathSync.native(candidate);
      const expectedManagedReal = path.join(repoReal, '.fleet', 'worktrees');
      const expectedCandidateReal = path.join(managedReal, record.name);
      const samePath = (left: string, right: string): boolean =>
        process.platform === 'win32'
          ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
          : path.resolve(left) === path.resolve(right);
      if (
        !samePath(managedReal, expectedManagedReal) ||
        !samePath(candidateReal, expectedCandidateReal)
      ) {
        throw new FleetError(
          `Unsafe worktree path for agent "${record.name}": "${record.worktreePath}" resolves outside .fleet/worktrees.`,
        );
      }
    } catch (err) {
      // A concurrent manual deletion can race this diagnostic. Let the caller
      // handle the now-missing worktree as it did before; every other failure
      // (including the explicit containment error above) is safety-relevant.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  if (existsSync(candidate)) {
    const problem = linkedWorktreeProblem(repoRoot, candidate);
    if (problem !== null) {
      throw new FleetError(
        `Unsafe worktree for agent "${record.name}": ${problem}.\n` +
          'Fleet runs git inside agent worktrees, so each one must be linked to this repository the way ' +
          '`git worktree add` linked it. Repair it (`git worktree repair`) or remove it by hand, then re-run.',
      );
    }
  }

  return candidate;
}
