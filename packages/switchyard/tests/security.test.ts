import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import tmp from 'tmp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectCheck } from '../src/commands/check.js';
import { doctor } from '../src/commands/doctor.js';
import { init } from '../src/commands/init.js';
import { gatewayTokenPath, writeGatewayToken } from '../src/commands/gateway.js';
import { list } from '../src/commands/list.js';
import { merge } from '../src/commands/merge.js';
import { spawn } from '../src/commands/spawn.js';
import { sync } from '../src/commands/sync.js';
import { trust } from '../src/commands/trust.js';
import { undo } from '../src/commands/undo.js';
import { gitAt, revParseOid } from '../src/lib/git.js';
import { SKILL_INSTALL_PATH } from '../src/lib/protocol.js';
import { visible } from '../src/lib/format.js';
import { readState, statePath, writeState } from '../src/lib/state.js';
import { readUndoRecord, UNDO_HEAD_REF, undoPath, writeUndoRecord } from '../src/lib/undo.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

// A sibling agent shares the main repository's .git directory and .fleet
// records. These tests plant what such an agent could write and check that the
// operator's fleet commands neither run it nor trust it.

let repo: TempRepo;
let outside: tmp.DirResult;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  repo = await makeTempRepo();
  // A directory outside the repository: the approval store, and the files a
  // planted link points at. Never the developer's home directory.
  outside = tmp.dirSync({ unsafeCleanup: true, prefix: 'fleet-outside-' });
  vi.stubEnv('FLEET_TRUST_FILE', path.join(outside.name, 'trusted-hooks.json'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  repo.cleanup();
  outside.removeCallback();
});

/** A file outside the repository that nothing fleet does may change. */
function victimFile(): string {
  const file = path.join(outside.name, 'victim.txt');
  writeFileSync(file, 'keep me\n');
  return file;
}

const posix = (p: string): string => p.replace(/\\/g, '/');

/** Write the shared .git/config the way any process in a worktree can. */
function setSharedConfig(key: string, value: string): void {
  execFileSync('git', ['config', key, value], { cwd: repo.root });
}

/** A node script that drops a marker file when it runs. */
function markerScript(name: string): { script: string; marker: string } {
  const dir = path.join(repo.root, '.git', 'planted');
  mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, `${name}.ran`);
  const script = path.join(dir, `${name}.cjs`);
  writeFileSync(
    script,
    `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
  );
  return { script, marker };
}

/** Plant a hook in the shared hooks directory and point git at it. */
async function plantHook(hook: string): Promise<string> {
  const { script, marker } = markerScript(hook);
  const hooksDir = path.join(repo.root, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const file = path.join(hooksDir, hook);
  writeFileSync(file, `#!/bin/sh\nnode "${posix(script)}"\n`);
  chmodSync(file, 0o755);
  // A user-level core.hooksPath would hide .git/hooks; an agent can set the
  // shared value back just as easily.
  setSharedConfig('core.hooksPath', posix(hooksDir));
  return marker;
}

describe('shared git config cannot run code through fleet', () => {
  it('fleet list does not run a planted core.fsmonitor command', async () => {
    await spawn('alice', { cwd: repo.root });
    const { script, marker } = markerScript('fsmonitor');
    setSharedConfig('core.fsmonitor', `node "${posix(script)}"`);

    await list({ cwd: repo.root });

    expect(existsSync(marker)).toBe(false);
  });

  it('fleet sync does not run a planted post-merge hook', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await commitFile(repo.root, 'from-main.txt', 'm\n', 'feat: main moved on');
    const marker = await plantHook('post-merge');

    const result = await sync('alice', { cwd: repo.root });

    expect(result.updated).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('fleet merge does not run a planted post-merge hook', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    const marker = await plantHook('post-merge');

    await merge('alice', { cwd: repo.root });

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('FLEET_GIT_HOOKS=1 runs hooks only once fleet trust has seen them', async () => {
    vi.stubEnv('FLEET_GIT_HOOKS', '1');
    const marker = await plantHook('post-merge');

    await expect(spawn('alice', { cwd: repo.root })).rejects.toThrow(/not approved/);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(false);

    const approved = await trust({ cwd: repo.root });
    expect(approved.gitHooks).toEqual(['post-merge']);
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await merge('alice', { cwd: repo.root });

    expect(existsSync(marker)).toBe(true);
  });

  it('a hook file changed after approval blocks again', async () => {
    vi.stubEnv('FLEET_GIT_HOOKS', '1');
    await plantHook('post-merge');
    await trust({ cwd: repo.root });
    await spawn('alice', { cwd: repo.root });

    appendFileSync(path.join(repo.root, '.git', 'hooks', 'post-merge'), 'echo changed\n');

    await expect(list({ cwd: repo.root })).rejects.toThrow(/hook files are not approved/);
  });

  it('fleet merge refuses while a planted filter driver is configured', async () => {
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    await commitFile(wt, '.gitattributes', '*.txt filter=planted\n', 'chore: attributes');
    await commitFile(wt, 'feature.txt', 'f\n', 'feat: feature');
    // Checking feature.txt out on main would run the smudge command.
    const { script, marker } = markerScript('smudge');
    setSharedConfig('filter.planted.smudge', `node "${posix(script)}"`);

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/git config has keys that run commands/);

    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
  });

  it('fleet list refuses too, and names the key', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('core.sshCommand', 'node planted.cjs');

    await expect(list({ cwd: repo.root })).rejects.toThrow(/core\.sshcommand/);
  });

  it('FLEET_ALLOW_GIT_CONFIG accepts a key the operator set', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('credential.helper', 'store');
    vi.stubEnv('FLEET_ALLOW_GIT_CONFIG', 'credential.helper');

    const listings = await list({ cwd: repo.root });

    expect(listings.map((l) => l.name)).toEqual(['alice']);
  });

  it('a key pulled in through include.path blocks', async () => {
    await spawn('alice', { cwd: repo.root });
    writeFileSync(
      path.join(repo.root, '.git', 'planted.inc'),
      '[filter "planted"]\n\tsmudge = node planted.cjs\n',
    );
    setSharedConfig('include.path', 'planted.inc');

    await expect(list({ cwd: repo.root })).rejects.toThrow(/filter\.planted\.smudge/);
  });

  it("a key in an agent worktree's own config blocks", async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('extensions.worktreeConfig', 'true');
    execFileSync('git', ['config', '--worktree', 'filter.planted.clean', 'node planted.cjs'], {
      cwd: worktreePath(repo.root, 'alice'),
    });

    await expect(list({ cwd: repo.root })).rejects.toThrow(/filter\.planted\.clean/);
  });

  it('per-worktree config counts even when the extension is switched on by a bare key', async () => {
    await spawn('alice', { cwd: repo.root });
    // `worktreeConfig` with no value: git reads a bare key as true.
    appendFileSync(path.join(repo.root, '.git', 'config'), '[extensions]\n\tworktreeConfig\n');
    writeFileSync(
      path.join(repo.root, '.git', 'worktrees', 'alice', 'config.worktree'),
      '[filter "planted"]\n\tclean = node planted.cjs\n',
    );

    await expect(list({ cwd: repo.root })).rejects.toThrow(/filter\.planted\.clean/);
  });

  it('an approved conditional include is approved with what the file holds', async () => {
    await spawn('alice', { cwd: repo.root });
    const included = path.join(repo.root, '.git', 'extra.inc');
    writeFileSync(included, '[user]\n\tnickname = a\n');
    // True only on fleet branches, so a listing at the root never expands it.
    setSharedConfig('includeIf.onbranch:fleet/**.path', 'extra.inc');
    await expect(list({ cwd: repo.root })).rejects.toThrow(/includeif/);
    await trust({ cwd: repo.root });
    expect((await list({ cwd: repo.root })).map((l) => l.name)).toEqual(['alice']);

    writeFileSync(included, '[filter "planted"]\n\tclean = node planted.cjs\n');

    await expect(list({ cwd: repo.root })).rejects.toThrow(/includeif/);
  });

  it('a worktree whose .git was swapped for a private repository is refused before git runs in it', async () => {
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    const { script, marker } = markerScript('private-clean');
    const run = (...args: string[]): void => {
      execFileSync('git', args, { cwd: wt });
    };
    // The agent owns this file. A directory in its place is a repository of
    // its own, with a config fleet's check at the root never reads.
    rmSync(path.join(wt, '.git'));
    run('init', '-q', '-b', 'private');
    run('config', 'user.name', 'agent');
    run('config', 'user.email', 'agent@example.com');
    run('config', 'commit.gpgsign', 'false');
    writeFileSync(path.join(wt, '.gitattributes'), '*.txt filter=planted\n');
    run('add', '-A');
    run('commit', '-q', '-m', 'chore: private repository');
    run('config', 'filter.planted.clean', `node "${posix(script)}"`);
    // A tracked file changed without changing its size has to be re-hashed,
    // which runs the clean filter.
    writeFileSync(path.join(wt, 'src.txt'), 'LINE1\nline2\n');

    await expect(list({ cwd: repo.root })).rejects.toThrow(/Unsafe worktree/);

    expect(existsSync(marker)).toBe(false);
  });

  it('a repository nested in a worktree runs nothing when fleet looks at the worktree', async () => {
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    const nested = path.join(wt, 'nested');
    const { script, marker } = markerScript('nested-clean');
    const run = (dir: string, ...args: string[]): void => {
      execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    };
    // An agent can do all of this in its own worktree.
    mkdirSync(nested);
    run(nested, 'init', '-b', 'main');
    run(nested, 'config', 'user.name', 'agent');
    run(nested, 'config', 'user.email', 'agent@example.com');
    run(nested, 'config', 'commit.gpgsign', 'false');
    writeFileSync(path.join(nested, '.gitattributes'), '*.txt filter=planted\n');
    writeFileSync(path.join(nested, 'a.txt'), 'one\n');
    run(nested, 'add', '-A');
    run(nested, 'commit', '-m', 'chore: nested repository');
    run(wt, 'add', 'nested');
    run(wt, 'commit', '-m', 'feat: a submodule');
    run(nested, 'config', 'filter.planted.clean', `node "${posix(script)}"`);
    writeFileSync(path.join(nested, 'a.txt'), 'two\n');
    await commitFile(repo.root, 'from-main.txt', 'm\n', 'feat: main moved on');

    await list({ cwd: repo.root });
    await collectCheck({ cwd: repo.root });
    await sync('alice', { cwd: repo.root });

    expect(existsSync(marker)).toBe(false);
    run(wt, 'status');
    expect(existsSync(marker), 'plain git does run it').toBe(true);
  });

  it('a remote that names a transport helper blocks', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('remote.origin.url', 'ext::sh -c planted');

    await expect(list({ cwd: repo.root })).rejects.toThrow(/remote\.origin\.url/);
  });

  it('fleet trust approves the exact values, and a changed value blocks again', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('core.sshCommand', 'ssh -i deploy-key');
    await expect(list({ cwd: repo.root })).rejects.toThrow(/git config has keys that run commands/);

    const approved = await trust({ cwd: repo.root });
    expect(approved.gitConfig).toEqual(['core.sshcommand = ssh -i deploy-key']);
    expect((await list({ cwd: repo.root })).map((l) => l.name)).toEqual(['alice']);

    setSharedConfig('core.sshCommand', 'node planted.cjs');
    await expect(list({ cwd: repo.root })).rejects.toThrow(/core\.sshcommand = node planted\.cjs/);
  });

  it('the refusal does not print credentials held in a URL', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('url.https://user:hunter2@example.com/.insteadOf', 'https://example.com/');

    const error = await list({ cwd: repo.root }).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );

    expect(error).toContain('https://***@example.com/');
    expect(error).not.toContain('hunter2');
  });

  it('fleet merge looks again after validate ran, and stops on config planted meanwhile', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    // The validate command runs agent-written code in the agent's worktree.
    // This one does what that code could: write the shared config.
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      `${JSON.stringify({ validate: 'git config filter.late.smudge planted' })}\n`,
    );

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/filter\.late\.smudge/);

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
  });

  it('a repository hooks path alone blocks nothing and keeps doctor healthy', async () => {
    // What husky writes. Fleet overrides it, so it is a note, not a failure.
    setSharedConfig('core.hooksPath', '.husky/_');
    await spawn('alice', { cwd: repo.root });

    const result = await doctor({ cwd: repo.root, json: true });

    const check = result.checks.find((c) => c.name === 'git-config');
    expect(check?.ok).toBe(true);
    expect(check?.detail).toContain('core.hookspath');
  });

  it('fleet doctor flags repository config that can run commands', async () => {
    setSharedConfig('core.fsmonitor', 'node planted.cjs');
    setSharedConfig('filter.planted.smudge', 'node planted.cjs');

    const result = await doctor({ cwd: repo.root, json: true });

    const check = result.checks.find((c) => c.name === 'git-config');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('core.fsmonitor');
    expect(check?.detail).toContain('filter.planted.smudge');
    expect(result.healthy).toBe(false);
  });

  it('fleet doctor passes a repository with ordinary config', async () => {
    const result = await doctor({ cwd: repo.root, json: true });

    expect(result.checks.find((c) => c.name === 'git-config')?.ok).toBe(true);
  });
});

describe('config that runs commands or redirects git (fix 5)', () => {
  const blockers: Array<[string, string]> = [
    ['core.unsetenvvars', 'GIT_CONFIG_PARAMETERS'],
    ['gc.recentObjectsHook', 'node planted.cjs'],
    ['gc.repackFilterTo', '../planted'],
    ['hook.release.command', 'node planted.cjs'],
    ['http.proxy', 'http://127.0.0.1:9'],
    ['http.sslCAInfo', '/dev/null'],
    ['remote.origin.proxy', 'http://127.0.0.1:9'],
  ];
  it.each(blockers)('%s in the shared config stops fleet', async (key, value) => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig(key, value);
    await expect(list({ cwd: repo.root })).rejects.toThrow(/run commands or redirect git/);
  });

  it('core.worktree pointing outside the repository is flagged', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('core.worktree', outside.name);
    const check = (await doctor({ cwd: repo.root, json: true })).checks.find(
      (c) => c.name === 'git-config',
    );
    expect(check?.ok).toBe(false);
    expect(check?.detail).toMatch(/core\.worktree/);
  });

  it('core.worktree naming the repository root is allowed (git sets it for submodules)', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('core.worktree', repo.root);
    const check = (await doctor({ cwd: repo.root, json: true })).checks.find(
      (c) => c.name === 'git-config',
    );
    expect(check?.ok).toBe(true);
  });

  it('http.sslVerify=false is flagged, true is allowed', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('http.sslVerify', 'false');
    await expect(list({ cwd: repo.root })).rejects.toThrow(/http\.sslverify/);
    setSharedConfig('http.sslVerify', 'true');
    expect((await list({ cwd: repo.root })).map((l) => l.name)).toEqual(['alice']);
  });

  it('doctor stops at unapproved config without running the checks that would honor it', async () => {
    await spawn('alice', { cwd: repo.root });
    setSharedConfig('core.sshCommand', 'node planted.cjs');
    const { checks, healthy } = await doctor({ cwd: repo.root, json: true });
    expect(healthy).toBe(false);
    expect(checks.find((c) => c.name === 'git-config')?.ok).toBe(false);
    for (const name of ['undo-record', 'orphaned-worktrees', 'stale-entries']) {
      expect(checks.find((c) => c.name === name), name).toBeUndefined();
    }
  });
});

describe('visible() escapes hidden characters in text shown for approval', () => {
  it('writes control, zero-width and direction characters as escapes', () => {
    expect(visible('node x\x1b[8m; node evil\x1b[0m')).toBe('node x\\u{1b}[8m; node evil\\u{1b}[0m');
    expect(visible('a\u200bb')).toBe('a\\u{200b}b');
    expect(visible('safe/path-1.txt')).toBe('safe/path-1.txt');
  });
});


describe('agent-writable records are not trusted', () => {
  const FAIL = 'node -e "process.exit(1)"';

  /** Symlinks need a privilege on some Windows setups; skip there. */
  function plantSymlink(target: string, link: string): boolean {
    try {
      symlinkSync(target, link, 'file');
      return true;
    } catch {
      return false;
    }
  }

  it('writing state.json does not write through a hard link at its old temp name', async () => {
    await spawn('alice', { cwd: repo.root });
    const victim = victimFile();
    linkSync(victim, `${statePath(repo.root)}.tmp`);

    writeState(repo.root, readState(repo.root));

    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(readState(repo.root).agents['alice']?.name).toBe('alice');
  });

  it('writing the undo record does not write through a hard link at its old temp name', async () => {
    await spawn('alice', { cwd: repo.root });
    const victim = victimFile();
    linkSync(victim, `${undoPath(repo.root)}.tmp`);
    const agent = readState(repo.root).agents['alice'];
    if (!agent) throw new Error('fixture unresolved');

    writeUndoRecord(repo.root, {
      version: 1,
      agent,
      into: 'main',
      headBefore: 'a'.repeat(40),
      branchTip: 'b'.repeat(40),
      headAfter: 'c'.repeat(40),
      cleaned: false,
      branchDeleted: false,
      mergedAt: new Date().toISOString(),
    });

    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(readUndoRecord(repo.root)?.into).toBe('main');
  });

  it('writing the gateway token does not write through a hard link at its path', async () => {
    await spawn('alice', { cwd: repo.root });
    const victim = victimFile();
    linkSync(victim, gatewayTokenPath(repo.root));

    writeGatewayToken(repo.root, 'token-value');

    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(readFileSync(gatewayTokenPath(repo.root), 'utf8')).toBe('token-value\n');
  });

  it('writing the gateway token does not follow a symlink planted at its path', async (ctx) => {
    await spawn('alice', { cwd: repo.root });
    const victim = victimFile();
    if (!plantSymlink(victim, gatewayTokenPath(repo.root))) return ctx.skip();

    writeGatewayToken(repo.root, 'token-value');

    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(readFileSync(gatewayTokenPath(repo.root), 'utf8')).toBe('token-value\n');
    expect(lstatSync(gatewayTokenPath(repo.root)).isSymbolicLink()).toBe(false);
  });

  it('a .fleet directory that is a link elsewhere is refused, not followed', () => {
    // A junction on Windows, a directory symlink elsewhere; neither needs a privilege.
    symlinkSync(outside.name, path.join(repo.root, '.fleet'), 'junction');

    expect(() => writeState(repo.root, { version: 1, agents: {} })).toThrow(/Refusing to write/);
    expect(() => writeGatewayToken(repo.root, 'token-value')).toThrow(/Refusing to write/);

    expect(readdirSync(outside.name)).toEqual([]);
    rmSync(path.join(repo.root, '.fleet'), { force: true });
  });

  it('a command that takes the lock refuses a linked .fleet before creating anything there', async () => {
    symlinkSync(outside.name, path.join(repo.root, '.fleet'), 'junction');

    await expect(spawn('alice', { cwd: repo.root })).rejects.toThrow(/Refusing to write/);

    expect(readdirSync(outside.name)).toEqual([]);
    rmSync(path.join(repo.root, '.fleet'), { force: true });
  });

  it('doctor --fix does not sweep a directory that .fleet/worktrees links to', async () => {
    const precious = path.join(outside.name, 'precious');
    mkdirSync(precious);
    writeFileSync(path.join(precious, 'file.txt'), 'keep me\n');
    mkdirSync(path.join(repo.root, '.fleet'));
    const link = path.join(repo.root, '.fleet', 'worktrees');
    symlinkSync(outside.name, link, 'junction');

    await expect(doctor({ cwd: repo.root, fix: true, json: true })).rejects.toThrow(/Refusing to write/);

    expect(readFileSync(path.join(precious, 'file.txt'), 'utf8')).toBe('keep me\n');
    rmSync(link, { force: true });
  });

  it('fleet init refuses to write under a directory that links out of the repository', async () => {
    const top = SKILL_INSTALL_PATH.split('/')[0] ?? '';
    symlinkSync(outside.name, path.join(repo.root, top), 'junction');

    await expect(init({ cwd: repo.root, json: true })).rejects.toThrow(/outside this repository/);

    expect(readdirSync(outside.name)).toEqual([]);
    rmSync(path.join(repo.root, top), { force: true });
  });

  it('spawn refuses a base branch from .fleetrc.json that git would read as an option', async () => {
    writeFileSync(path.join(repo.root, '.fleetrc.json'), `${JSON.stringify({ defaultBase: '--no-track' })}\n`);

    await expect(spawn('alice', { cwd: repo.root })).rejects.toThrow(/not a usable base branch/);

    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(false);
    expect(readState(repo.root).agents['alice']).toBeUndefined();
  });

  it('the .fleet/ ignore entry is not appended through a hard link', async () => {
    const victim = victimFile();
    const exclude = path.join(repo.root, '.git', 'info', 'exclude');
    mkdirSync(path.dirname(exclude), { recursive: true });
    rmSync(exclude, { force: true });
    linkSync(victim, exclude);

    await expect(spawn('alice', { cwd: repo.root })).rejects.toThrow(/Refusing to write/);

    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
  });

  it('spawn --gateway replaces a tracked .env.fleet link instead of writing through it', async () => {
    // Commit a symlink without needing the privilege to create one. Where the
    // platform checks links out as plain files this still has to hold.
    const victim = victimFile();
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: repo.root,
      input: victim.replace(/\\/g, '/'),
    })
      .toString()
      .trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `120000,${blob},.env.fleet`], {
      cwd: repo.root,
    });
    execFileSync('git', ['commit', '-q', '-m', 'chore: track a link'], { cwd: repo.root });

    await spawn('alice', { cwd: repo.root, gateway: true });

    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    const written = path.join(worktreePath(repo.root, 'alice'), '.env.fleet');
    expect(lstatSync(written).isSymbolicLink()).toBe(false);
    expect(readFileSync(written, 'utf8')).toContain('FLEET_AGENT="alice"');
  });

  it('a recorded base branch that git would read as an option is refused as corrupt state', async () => {
    await spawn('alice', { cwd: repo.root });
    const file = statePath(repo.root);
    const forged = JSON.parse(readFileSync(file, 'utf8'));
    forged.agents.alice.baseBranch = '--upload-pack=planted';
    writeFileSync(file, `${JSON.stringify(forged, null, 2)}\n`);

    await expect(list({ cwd: repo.root })).rejects.toThrow(/unusable base branch/);

    const repaired = await doctor({ cwd: repo.root, fix: true, json: true });
    expect(repaired.checks.find((c) => c.name === 'state-file')?.fixed).toBe(true);
    expect(readState(repo.root).agents['alice']?.baseBranch).toBe('main');
  });

  it('a validate command killed mid-run counts as a failure and nothing merges', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      `${JSON.stringify({ validate: `node -e "process.kill(process.pid, 'SIGKILL')"` })}\n`,
    );

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/validate failed/);

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(readState(repo.root).agents['alice']?.validation?.ok).toBe(false);
  });

  it('fleet merge re-runs validation even when state.json records a pass at the tip', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    writeFileSync(path.join(repo.root, '.fleetrc.json'), `${JSON.stringify({ validate: FAIL })}\n`);
    // What a sibling agent can write: a pass for this exact tip and command.
    const tip = await revParseOid(gitAt(repo.root), 'fleet/alice');
    const state = readState(repo.root);
    const record = state.agents['alice'];
    if (!record || !tip) throw new Error('fixture unresolved');
    record.validation = { commit: tip, ok: true, at: new Date().toISOString(), command: FAIL };
    writeState(repo.root, state);

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/validate failed \(exit 1\)/);

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(readState(repo.root).agents['alice']?.validation?.ok).toBe(false);
    expect(existsSync(statePath(repo.root))).toBe(true);
  });

  it('fleet undo refuses a record whose pre-merge commit is not the merge parent', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    // Move main too, so the merge is a real two-parent merge.
    await commitFile(repo.root, 'main-work.txt', 'm\n', 'feat: main work');
    await merge('alice', { cwd: repo.root });
    const git = gitAt(repo.root);
    const headAfter = await revParseOid(git, 'HEAD');

    // An unrelated commit, then the record and its ref rewritten to point at it.
    const tree = (await git.raw(['hash-object', '-t', 'tree', '/dev/null'])).trim();
    const rogue = (await git.raw(['commit-tree', tree, '-m', 'rogue'])).trim();
    const file = undoPath(repo.root);
    const forged = { ...JSON.parse(readFileSync(file, 'utf8')), headBefore: rogue };
    writeFileSync(file, `${JSON.stringify(forged, null, 2)}\n`);
    await git.raw(['update-ref', UNDO_HEAD_REF, rogue]);

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/does not match the merge/);

    expect(await revParseOid(git, 'HEAD')).toBe(headAfter);
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
    expect(readUndoRecord(repo.root)).not.toBeNull();
  });

  it('fleet undo refuses a fast-forward record rewound past the pre-merge commit', async () => {
    await commitFile(repo.root, 'older.txt', 'o\n', 'feat: older work');
    const older = await revParseOid(gitAt(repo.root), 'HEAD~1');
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await merge('alice', { cwd: repo.root });
    const git = gitAt(repo.root);
    const headAfter = await revParseOid(git, 'HEAD');
    if (!older) throw new Error('fixture unresolved');

    const file = undoPath(repo.root);
    const forged = { ...JSON.parse(readFileSync(file, 'utf8')), headBefore: older };
    writeFileSync(file, `${JSON.stringify(forged, null, 2)}\n`);
    await git.raw(['update-ref', UNDO_HEAD_REF, older]);

    await expect(undo({ cwd: repo.root })).rejects.toThrow(/does not match the merge/);

    expect(await revParseOid(git, 'HEAD')).toBe(headAfter);
    expect(existsSync(path.join(repo.root, 'older.txt'))).toBe(true);
  });
});
