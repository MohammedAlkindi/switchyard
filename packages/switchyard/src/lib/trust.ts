import { createHash } from 'node:crypto';
import { CONFIG_FILE } from './config.js';
import type { FleetConfig } from './config.js';
import { FleetError } from './errors.js';
import { dim, visible } from './format.js';
import { readTrustEntry, updateTrustEntry } from './truststore.js';

export { trustFilePath } from './truststore.js';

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

export type HooksApproval = 'none' | 'approved' | 'pinned' | 'waived' | 'unapproved';

/**
 * How the configured commands stand with the operator.
 *
 * `FLEET_TRUST_HOOKS` comes from the operator's own environment, which no
 * repository file can set. Set to the fingerprint `fleet trust --check`
 * prints, it approves exactly those commands and nothing else (`pinned`).
 * Set to `1` it waives the check for every repository and every command
 * (`waived`), so fleet says so each time it relies on it.
 */
export function hooksApproval(
  repoRoot: string,
  config: FleetConfig,
  env: NodeJS.ProcessEnv = process.env,
): HooksApproval {
  if (configuredHooks(config).length === 0) return 'none';
  const fingerprint = hooksFingerprint(config);
  if (readTrustEntry(repoRoot, env).hooks === fingerprint) return 'approved';
  const override = env['FLEET_TRUST_HOOKS'];
  if (override === fingerprint) return 'pinned';
  if (override === '1') return 'waived';
  return 'unapproved';
}

export function hooksTrusted(
  repoRoot: string,
  config: FleetConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return hooksApproval(repoRoot, config, env) !== 'unapproved';
}

/** Record approval of the current hook commands for this repository. */
export function trustHooks(
  repoRoot: string,
  config: FleetConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return updateTrustEntry(repoRoot, { hooks: hooksFingerprint(config) }, env);
}

const waiverWarned = new Set<string>();

/** Refuse to run a hook whose commands the operator has not approved. */
export function assertHooksTrusted(repoRoot: string, config: FleetConfig, about: HookName): void {
  const approval = hooksApproval(repoRoot, config);
  if (approval === 'waived') {
    // Once per repository per process: a blanket waiver should be visible.
    if (!waiverWarned.has(repoRoot)) {
      waiverWarned.add(repoRoot);
      console.error(
        dim(
          `FLEET_TRUST_HOOKS=1: running commands from ${CONFIG_FILE} that were not approved with \`fleet trust\`.`,
        ),
      );
    }
    return;
  }
  if (approval !== 'unapproved') return;
  const lines = configuredHooks(config)
    .map((h) => `  ${h.name}: ${visible(h.command)}`)
    .join('\n');
  throw new FleetError(
    `Refusing to run the ${about} command from ${CONFIG_FILE}: these commands are not approved for this repository.\n` +
      `${lines}\n` +
      'Read them, then run `fleet trust` to approve exactly these. ' +
      'A change to any of them needs a new approval.',
  );
}
