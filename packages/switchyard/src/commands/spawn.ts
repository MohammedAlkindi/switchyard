import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { readConfig } from '../lib/config.js';
import { FleetError } from '../lib/errors.js';
import { bold, dim, ok, warn } from '../lib/format.js';
import { runShell } from '../lib/proc.js';
import { assertDirNotRedirected, isLink, writeFileAtomic } from '../lib/safefs.js';
import { assertHooksTrusted } from '../lib/trust.js';
import { gatewayTokenPath } from './gateway.js';
import {
  addWorktree,
  branchExists,
  currentBranch,
  ensureFleetExcluded,
  getMainRepoRoot,
  gitAt,
  revParseOid,
  verifyBranch,
} from '../lib/git.js';
import { withLock } from '../lib/lock.js';
import { isSafeBranchName, readState, worktreesDir, writeState } from '../lib/state.js';
import type { AgentRecord } from '../lib/state.js';

export interface SpawnOptions {
  /** Base branch to spawn from. Defaults to the current branch. */
  from?: string;
  /** Whether to write gateway environment (.env.fleet) pointing agent to local proxy. */
  gateway?: boolean;
  cwd?: string;
}

export interface SpawnResult {
  record: AgentRecord;
  /** Absolute path of the new worktree. */
  worktreePath: string;
  /** `copyOnSpawn` entries actually copied into the worktree. */
  copied: string[];
  /** Exit code of the `postSpawn` hook; undefined when none is configured. */
  postSpawnExitCode?: number;
}

// Names become branch names and directory names, so keep them filesystem- and
// ref-safe: no slashes, no leading dots, no whitespace.
const AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

// Windows refuses these as file names (even with an extension), which would
// break the worktree directory. Rejected on every platform so a fleet set up
// on macOS/Linux stays usable from Windows checkouts of the same repo.
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function validateAgentName(name: string): void {
  if (!AGENT_NAME_RE.test(name)) {
    throw new FleetError(
      `Invalid agent name "${name}". Use letters, digits, ".", "_" or "-" ` +
        '(max 64 chars, starting with a letter or digit).',
    );
  }
  // git check-ref-format rules the character set alone doesn't catch: catching
  // them here gives a clean error instead of a raw `git worktree add` failure.
  if (name.includes('..') || name.endsWith('.') || name.endsWith('.lock')) {
    throw new FleetError(
      `Invalid agent name "${name}". It must form a valid branch name: ` +
        'no "..", and no trailing "." or ".lock".',
    );
  }
  if (WINDOWS_RESERVED_RE.test(name)) {
    throw new FleetError(
      `Invalid agent name "${name}". It is a reserved device name on Windows ` +
        '(CON, PRN, AUX, NUL, COM1-9, LPT1-9) and cannot be a worktree directory.',
    );
  }
}

export async function spawn(name: string, options: SpawnOptions = {}): Promise<SpawnResult> {
  validateAgentName(name);
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd());
  return withLock(repoRoot, 'spawn', () => spawnLocked(name, options, repoRoot));
}

async function spawnLocked(
  name: string,
  options: SpawnOptions,
  repoRoot: string,
): Promise<SpawnResult> {
  const git = gitAt(repoRoot);
  const state = readState(repoRoot);
  const branch = `fleet/${name}`;

  const existing = state.agents[name];
  if (existing) {
    throw new FleetError(
      `Agent "${name}" already exists (branch ${existing.branch}, worktree ${existing.worktreePath}).\n` +
        `Pick a different name, or remove it first with \`fleet remove ${name}\`.`,
    );
  }
  if (await branchExists(git, branch)) {
    throw new FleetError(
      `Branch "${branch}" already exists but is not tracked by Switchyard.\n` +
        `Delete it (\`git branch -d ${branch}\`) or pick a different agent name.`,
    );
  }
  const worktreeAbs = path.join(worktreesDir(repoRoot), name);
  if (existsSync(worktreeAbs)) {
    throw new FleetError(
      `Worktree directory already exists: ${worktreeAbs}\n` +
        'Remove it or pick a different agent name.',
    );
  }

  const config = readConfig(repoRoot);
  // Refuse before creating anything: an unapproved postSpawn must not leave a
  // half-provisioned worktree behind.
  if (config.postSpawn) assertHooksTrusted(repoRoot, config, 'postSpawn');
  // Precedence: --from flag > .fleetrc.json defaultBase > current branch.
  let base = options.from ?? config.defaultBase;
  if (!(await revParseOid(git, 'HEAD')) && !(base && (await branchExists(git, base)))) {
    throw new FleetError(
      'This repository has no commits yet, so there is nothing to base an agent on.\n' +
        'Make a first commit, then re-run `fleet spawn`.',
    );
  }
  if (base) {
    await verifyBranch(git, base, 'Base');
  } else {
    base = (await currentBranch(git)) ?? undefined;
    if (!base) {
      throw new FleetError(
        'HEAD is detached, so there is no branch to base the agent on. ' +
          'Pass one explicitly with --from <branch>.',
      );
    }
  }

  if (!isSafeBranchName(base)) {
    throw new FleetError(
      `"${base}" is not a usable base branch name. Check --from, or defaultBase in .fleetrc.json.`,
    );
  }

  await ensureFleetExcluded(repoRoot);
  mkdirSync(worktreesDir(repoRoot), { recursive: true });
  await addWorktree(git, worktreeAbs, branch, base);

  const record: AgentRecord = {
    name,
    branch,
    baseBranch: base,
    worktreePath: path.relative(repoRoot, worktreeAbs).split(path.sep).join('/'),
    createdAt: new Date().toISOString(),
  };
  state.agents[name] = record;
  writeState(repoRoot, state);

  console.log(ok(`Spawned agent ${bold(name)}`));
  console.log(`  branch:   ${branch} ${dim(`(from ${base})`)}`);
  console.log(`  worktree: ${worktreeAbs}`);

  // Provision the worktree: gitignored essentials first, then the hook, so
  // e.g. `postSpawn: "npm ci"` can rely on a copied .npmrc or .env.
  const copied: string[] = [];
  for (const entry of config.copyOnSpawn ?? []) {
    const source = path.join(repoRoot, entry);
    if (!existsSync(source)) {
      console.log(dim(`  copyOnSpawn: ${entry} not found in the repo root — skipped`));
      continue;
    }
    const dest = path.join(worktreeAbs, entry);
    // The branch can carry a tracked symlink at this name. Copying onto it
    // would write the operator's file to wherever the link points.
    if (isLink(dest)) {
      console.log(warn(`  copyOnSpawn: ${entry} is a symlink in the new worktree, so it was not copied`));
      continue;
    }
    mkdirSync(path.dirname(dest), { recursive: true });
    assertDirNotRedirected(path.dirname(dest), worktreeAbs);
    cpSync(source, dest, { recursive: true });
    copied.push(entry);
    console.log(`  copied:   ${entry}`);
  }

  // Gateway environment file if requested
  if (options.gateway) {
    const envPath = path.join(worktreeAbs, '.env.fleet');
    const content = [
      '# Switchyard Fleet Gateway Environment',
      'OPENAI_BASE_URL="http://127.0.0.1:8000/v1"',
      'ANTHROPIC_BASE_URL="http://127.0.0.1:8000/v1"',
      '# Every gateway request needs the token in this file, as a bearer token or API key.',
      '# The file is rewritten each time `fleet gateway` starts.',
      `FLEET_GATEWAY_TOKEN_FILE="${gatewayTokenPath(repoRoot)}"`,
      `FLEET_AGENT="${name}"`,
      `FLEET_WORKTREE="${worktreeAbs}"`,
      '',
    ].join('\n');
    // Replaces anything checked out at that name instead of writing through it.
    writeFileAtomic(envPath, content, { root: repoRoot });
    console.log(dim(`  gateway:  written ${envPath}`));
  }

  let postSpawnExitCode: number | undefined;
  if (config.postSpawn) {
    console.log(dim(`  postSpawn: ${config.postSpawn}`));
    postSpawnExitCode = await runShell(config.postSpawn, worktreeAbs);
    if (postSpawnExitCode !== 0) {
      console.log(
        warn(`  postSpawn hook failed (exit ${postSpawnExitCode}) — the worktree was kept; finish setting it up manually.`),
      );
    }
  }

  console.log('');
  console.log('Point your agent at it:');
  console.log(`  cd ${worktreeAbs}`);
  if (options.gateway) {
    console.log(dim('  export OPENAI_BASE_URL="http://127.0.0.1:8000/v1"'));
  }

  return { record, worktreePath: worktreeAbs, copied, postSpawnExitCode };
}
