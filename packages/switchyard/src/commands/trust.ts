import { CONFIG_FILE, readConfig } from '../lib/config.js';
import { dim, ok, visible } from '../lib/format.js';
import {
  describeConfigEntry,
  executionConfig,
  getMainRepoRoot,
  gitConfigFingerprint,
  gitHooksFingerprint,
  gitHooksInUse,
  unapprovedGitConfig,
  unapprovedGitHooks,
} from '../lib/git.js';
import { configuredHooks, hooksApproval, hooksFingerprint } from '../lib/trust.js';
import type { HookName } from '../lib/trust.js';
import { updateTrustEntry } from '../lib/truststore.js';
import type { TrustEntry } from '../lib/truststore.js';

export interface TrustOptions {
  /** Report whether the current commands are approved, without approving. */
  check?: boolean;
  cwd?: string;
}

export interface TrustResult {
  hooks: Array<{ name: HookName; command: string }>;
  /** Repository git config keys that run commands or redirect git, as `key = value`. */
  gitConfig: string[];
  /** Git hook files fleet may run. Listed only when FLEET_GIT_HOOKS=1. */
  gitHooks: string[];
  /** Whether everything listed is approved once this call returns. */
  trusted: boolean;
}

/**
 * Show what this repository asks fleet to run and approve exactly that:
 * the shell commands in `.fleetrc.json`, the repository git config keys that
 * run commands or redirect git, and, when FLEET_GIT_HOOKS=1, the git hook files. Fleet
 * refuses to run any of them until then, and again after any of them changes.
 */
export async function trust(options: TrustOptions = {}): Promise<TrustResult> {
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd(), { skipTrustCheck: true });
  const config = readConfig(repoRoot);
  const hooks = configuredHooks(config);
  const blocking = (await executionConfig(repoRoot)).filter((e) => e.effect === 'blocking');
  const gitConfig = blocking.map(describeConfigEntry);
  const hookFiles = process.env['FLEET_GIT_HOOKS'] === '1' ? await gitHooksInUse(repoRoot) : null;
  const gitHooks = hookFiles?.files.map((f) => f.name) ?? [];

  if (hooks.length === 0 && gitConfig.length === 0 && gitHooks.length === 0) {
    console.log(dim('Nothing here asks fleet to run a command; nothing to approve.'));
    return { hooks, gitConfig, gitHooks, trusted: true };
  }

  if (hooks.length > 0) {
    console.log(`${CONFIG_FILE} asks fleet to run:`);
    for (const hook of hooks) console.log(`  ${hook.name}: ${visible(hook.command)}`);
    console.log(dim(`  fingerprint: ${hooksFingerprint(config)}`));
  }
  if (gitConfig.length > 0) {
    console.log('The repository git config has keys that run commands or redirect git:');
    for (const line of gitConfig) console.log(`  ${line}`);
  }
  if (hookFiles !== null && gitHooks.length > 0) {
    console.log(`FLEET_GIT_HOOKS=1 lets git run the hooks in ${visible(hookFiles.dir)}:`);
    for (const name of gitHooks) console.log(`  ${visible(name)}`);
  }

  if (options.check) {
    const trusted =
      hooksApproval(repoRoot, config) !== 'unapproved' &&
      (await unapprovedGitConfig(repoRoot)).length === 0 &&
      (await unapprovedGitHooks(repoRoot)) === null;
    console.log(trusted ? ok('Approved.') : dim('Not approved. Run `fleet trust` to approve them.'));
    return { hooks, gitConfig, gitHooks, trusted };
  }

  // Each part is recorded only when there is something to approve, so an
  // approval never covers a kind of thing the operator was not shown.
  const patch: TrustEntry = {};
  if (hooks.length > 0) patch.hooks = hooksFingerprint(config);
  if (blocking.length > 0) patch.gitConfig = gitConfigFingerprint(blocking);
  if (hookFiles !== null && gitHooks.length > 0) patch.gitHooks = gitHooksFingerprint(hookFiles);
  const file = updateTrustEntry(repoRoot, patch);
  console.log(ok('Approved exactly these for this repository.'));
  console.log(dim(`  recorded in ${file}; any change to them needs a new approval`));
  return { hooks, gitConfig, gitHooks, trusted: true };
}
