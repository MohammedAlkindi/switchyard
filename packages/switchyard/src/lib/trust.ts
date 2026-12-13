import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { CONFIG_FILE } from './config.js';
import type { FleetConfig } from './config.js';
import { FleetError } from './errors.js';

/**
 * Approval for the shell commands in `.fleetrc.json`.
 *
 * `postSpawn`, `preMerge` and `validate` are shell commands read from a file
 * in the repository. A cloned repository can ship them, and any agent worktree
 * can rewrite them, so fleet runs them only after the operator has approved
 * that exact set of commands for that repository with `fleet trust`. The
 * approval is a hash kept in the operator's home directory, outside every
 * repository and worktree. Changing a command invalidates it.
 */

export type HookName = 'postSpawn' | 'preMerge' | 'validate';
const HOOKS: HookName[] = ['postSpawn', 'preMerge', 'validate'];

/** The configured hook commands, in a fixed order. */
export function configuredHooks(config: FleetConfig): Array<{ name: HookName; command: string }> {
  const out: Array<{ name: HookName; command: string }> = [];
  for (const name of HOOKS) {
    const command = config[name];
    if (command) out.push({ name, command });
  }
  return out;
}

export function hooksFingerprint(config: FleetConfig): string {
  const payload = JSON.stringify(configuredHooks(config).map((h) => [h.name, h.command]));
  return createHash('sha256').update(payload).digest('hex');
}

/** Where approvals are kept. FLEET_TRUST_FILE overrides it (used by tests). */
export function trustFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env['FLEET_TRUST_FILE'] ?? path.join(homedir(), '.switchyard', 'trusted-hooks.json');
}

function repoKey(repoRoot: string): string {
  let resolved = path.resolve(repoRoot);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // Keep the unresolved path.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function readTrustStore(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch {
    // An unreadable store approves nothing.
    return {};
  }
}

export function hooksTrusted(
  repoRoot: string,
  config: FleetConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (configuredHooks(config).length === 0) return true;
  // The operator's own environment can waive the check (CI, scripted use).
  if (env['FLEET_TRUST_HOOKS'] === '1') return true;
  return readTrustStore(trustFilePath(env))[repoKey(repoRoot)] === hooksFingerprint(config);
}

/** Record approval of the current hook commands for this repository. */
export function trustHooks(
  repoRoot: string,
  config: FleetConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = trustFilePath(env);
  const store = readTrustStore(file);
  store[repoKey(repoRoot)] = hooksFingerprint(config);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmpFile = `${file}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, file);
  return file;
}

/** Refuse to run a hook whose commands the operator has not approved. */
export function assertHooksTrusted(repoRoot: string, config: FleetConfig, about: HookName): void {
  if (hooksTrusted(repoRoot, config)) return;
  const lines = configuredHooks(config)
    .map((h) => `  ${h.name}: ${h.command}`)
    .join('\n');
  throw new FleetError(
    `Refusing to run the ${about} command from ${CONFIG_FILE}: these commands are not approved for this repository.\n` +
      `${lines}\n` +
      'Read them, then run `fleet trust` to approve exactly these. ' +
      'A change to any of them needs a new approval.',
  );
}
