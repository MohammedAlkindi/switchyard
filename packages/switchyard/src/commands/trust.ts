import { CONFIG_FILE, readConfig } from '../lib/config.js';
import { dim, ok } from '../lib/format.js';
import { getMainRepoRoot } from '../lib/git.js';
import { configuredHooks, hooksTrusted, trustHooks } from '../lib/trust.js';
import type { HookName } from '../lib/trust.js';

export interface TrustOptions {
  /** Report whether the current commands are approved, without approving. */
  check?: boolean;
  cwd?: string;
}

export interface TrustResult {
  hooks: Array<{ name: HookName; command: string }>;
  /** Whether the commands are approved once this call returns. */
  trusted: boolean;
}

/**
 * Show the shell commands `.fleetrc.json` asks fleet to run and approve
 * exactly those for this repository. Fleet refuses to run them until then.
 */
export async function trust(options: TrustOptions = {}): Promise<TrustResult> {
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd());
  const config = readConfig(repoRoot);
  const hooks = configuredHooks(config);

  if (hooks.length === 0) {
    console.log(dim(`${CONFIG_FILE} configures no commands; nothing to approve.`));
    return { hooks, trusted: true };
  }

  console.log(`${CONFIG_FILE} asks fleet to run:`);
  for (const hook of hooks) console.log(`  ${hook.name}: ${hook.command}`);

  if (options.check) {
    const trusted = hooksTrusted(repoRoot, config);
    console.log(trusted ? ok('Approved.') : dim('Not approved. Run `fleet trust` to approve them.'));
    return { hooks, trusted };
  }

  const file = trustHooks(repoRoot, config);
  console.log(ok('Approved these commands for this repository.'));
  console.log(dim(`  recorded in ${file}; a change to any command needs a new approval`));
  return { hooks, trusted: true };
}
