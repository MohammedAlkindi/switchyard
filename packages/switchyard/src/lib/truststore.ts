import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from './safefs.js';

/**
 * What the operator has approved for one repository with `fleet trust`.
 *
 * Each value is a sha256 of the thing approved, so the store never holds the
 * commands themselves and any change to them stops matching. The store lives
 * in the operator's home directory, outside every repository and worktree.
 * That keeps it out of reach of an agent confined to its worktree. It does
 * not protect against a process that runs as the same user and writes
 * anywhere it likes; only OS-level isolation does.
 */
export interface TrustEntry {
  /** The `postSpawn`, `preMerge` and `validate` commands in `.fleetrc.json`. */
  hooks?: string;
  /** Repository git config keys that run commands, with their values. */
  gitConfig?: string;
  /** The git hook files fleet may run when FLEET_GIT_HOOKS=1. */
  gitHooks?: string;
}

/** Where approvals are kept. FLEET_TRUST_FILE overrides it (used by tests). */
export function trustFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env['FLEET_TRUST_FILE'] ?? path.join(homedir(), '.switchyard', 'trusted-hooks.json');
}

export function repoKey(repoRoot: string): string {
  let resolved = path.resolve(repoRoot);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // Keep the unresolved path.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readStore(file: string): Record<string, TrustEntry> {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, TrustEntry> = {};
    for (const [key, value] of Object.entries(parsed)) {
      // The first format stored the hooks hash as a bare string.
      if (typeof value === 'string') {
        out[key] = { hooks: value };
      } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const entry: TrustEntry = {};
        for (const field of ['hooks', 'gitConfig', 'gitHooks'] as const) {
          const hash = (value as Record<string, unknown>)[field];
          if (typeof hash === 'string') entry[field] = hash;
        }
        out[key] = entry;
      }
    }
    return out;
  } catch {
    // An unreadable store approves nothing.
    return {};
  }
}

export function readTrustEntry(repoRoot: string, env: NodeJS.ProcessEnv = process.env): TrustEntry {
  return readStore(trustFilePath(env))[repoKey(repoRoot)] ?? {};
}

/** Merge `patch` into this repository's entry. Returns the store's path. */
export function updateTrustEntry(
  repoRoot: string,
  patch: TrustEntry,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = trustFilePath(env);
  const store = readStore(file);
  const key = repoKey(repoRoot);
  store[key] = { ...store[key], ...patch };
  writeFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  return file;
}
