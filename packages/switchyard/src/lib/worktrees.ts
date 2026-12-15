import path from 'node:path';
import type { SimpleGit } from 'simple-git';
import { gitAt } from './git.js';
import type { FleetState } from './state.js';
import { worktreeAbsPath } from './state.js';

export interface GitWorktree {
  path: string;
  branch: string | null;
}

/** Parse `git worktree list --porcelain` into path/branch pairs. The first entry is the main worktree. */
export async function listGitWorktrees(git: SimpleGit): Promise<GitWorktree[]> {
  const out = await git.raw(['worktree', 'list', '--porcelain']);
  const result: GitWorktree[] = [];
  let current: GitWorktree | null = null;
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('worktree ')) {
      if (current) result.push(current);
      current = { path: path.resolve(trimmed.slice('worktree '.length)), branch: null };
    } else if (trimmed.startsWith('branch refs/heads/') && current) {
      current.branch = trimmed.slice('branch refs/heads/'.length);
    } else if (trimmed === '' && current) {
      result.push(current);
      current = null;
    }
  }
  if (current) result.push(current);
  return result;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/**
 * Linked worktrees that fleet did not create, such as ones made by hand or by
 * another agent tool (`.claude/worktrees/…`, Codex). `list` and `check` only
 * read `.fleet/state.json`, so these are never compared; callers say so
 * instead of reporting a clean result over work they never looked at.
 */
export async function unmanagedWorktrees(repoRoot: string, state: FleetState): Promise<string[]> {
  const all = await listGitWorktrees(gitAt(repoRoot));
  const known: string[] = [];
  for (const record of Object.values(state.agents)) {
    try {
      known.push(worktreeAbsPath(repoRoot, record));
    } catch {
      // An unsafe record is refused by the commands that act on it.
    }
  }
  return all
    .slice(1)
    .map((w) => w.path)
    .filter((p) => !samePath(p, repoRoot) && !known.some((k) => samePath(k, p)))
    .sort((a, b) => a.localeCompare(b));
}
