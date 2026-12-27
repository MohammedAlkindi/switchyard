import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import tmp from 'tmp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pr } from '../src/commands/pr.js';
import { spawn } from '../src/commands/spawn.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

let repo: TempRepo;
let bare: tmp.DirResult;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
  // A local bare repository stands in for GitHub as the push target; the gh
  // CLI itself is a network tool, so tests substitute a recording stub via
  // the FLEET_GH hook instead of mocking git.
  bare = tmp.dirSync({ unsafeCleanup: true, prefix: 'fleet-origin-' });
  await simpleGit({ baseDir: bare.name }).init(true);
});

afterEach(() => {
  delete process.env.FLEET_GH;
  vi.restoreAllMocks();
  bare.removeCallback();
  repo.cleanup();
});

async function addOrigin(): Promise<void> {
  await repo.git.addRemote('origin', bare.name);
}

/** Stub gh: records its argv into gh-args.json next to itself and exits 0. */
function stubGh(): string {
  const script = path.join(repo.root, 'fake-gh.cjs');
  writeFileSync(
    script,
    "require('fs').writeFileSync(require('path').join(__dirname, 'gh-args.json'), JSON.stringify(process.argv.slice(2)));\n",
  );
  process.env.FLEET_GH = `node ${script}`;
  return path.join(repo.root, 'gh-args.json');
}

async function branchOnOrigin(branch: string): Promise<boolean> {
  const out = await simpleGit({ baseDir: bare.name }).raw(['branch', '--list', branch]);
  return out.trim().length > 0;
}

describe('fleet pr', () => {
  it('pushes the branch to origin and calls gh pr create', async () => {
    await addOrigin();
    const argsFile = stubGh();
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    const result = await pr('alice', { cwd: repo.root });

    expect(result).toEqual({ branch: 'fleet/alice', base: 'main', pushed: true, created: true });
    expect(await branchOnOrigin('fleet/alice')).toBe(true);
    const ghArgs = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(ghArgs).toEqual(['pr', 'create', '--head', 'fleet/alice', '--base', 'main', '--fill']);
  });

  it('passes --title, --base, and --draft through to gh', async () => {
    await addOrigin();
    const argsFile = stubGh();
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    await pr('alice', { title: 'feat: my feature', base: 'dev', draft: true, cwd: repo.root });

    const ghArgs = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    expect(ghArgs).toEqual([
      'pr', 'create',
      '--head', 'fleet/alice',
      '--base', 'dev',
      '--title', 'feat: my feature',
      '--body', '',
      '--draft',
    ]);
  });

  it('fails before pushing when gh is not available', async () => {
    await addOrigin();
    process.env.FLEET_GH = 'fleet-test-no-such-binary-xyz';
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    await expect(pr('alice', { cwd: repo.root })).rejects.toThrow(/GitHub CLI \(gh\) not found/);
    expect(await branchOnOrigin('fleet/alice')).toBe(false);
  });

  it('refuses without an origin remote', async () => {
    stubGh();
    await spawn('alice', { cwd: repo.root });
    await expect(pr('alice', { cwd: repo.root })).rejects.toThrow(/No "origin" remote/);
  });

  it('errors clearly for an unknown agent', async () => {
    await addOrigin();
    stubGh();
    await expect(pr('ghost', { cwd: repo.root })).rejects.toThrow(/No agent named "ghost"/);
  });

  // A push that names only a source branch takes its target from the
  // repository's config, which an agent can set. These three configs would each
  // send the agent's commits to another branch (main) on a bare `git push`.
  // fleet pr writes both sides of the refspec, so only the agent's own branch
  // may change on the remote; a refusal is acceptable too.
  it('remote.<name>.push cannot force the agent commits onto main', async () => {
    await addOrigin();
    stubGh();
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await repo.git.addConfig('remote.origin.push', '+refs/heads/fleet/alice:refs/heads/main');

    await pr('alice', { cwd: repo.root }).catch(() => undefined);

    expect(await branchOnOrigin('main')).toBe(false);
    expect(await branchOnOrigin('fleet/alice')).toBe(true);
  });

  it('push.default=upstream cannot redirect the push to another branch', async () => {
    await addOrigin();
    stubGh();
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await repo.git.addConfig('push.default', 'upstream');
    await repo.git.addConfig('branch.fleet/alice.remote', 'origin');
    await repo.git.addConfig('branch.fleet/alice.merge', 'refs/heads/main');

    await pr('alice', { cwd: repo.root }).catch(() => undefined);

    expect(await branchOnOrigin('main')).toBe(false);
  });

  it('remote.<name>.mirror cannot change a branch other than the agent branch', async () => {
    await addOrigin();
    stubGh();
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    await repo.git.addConfig('remote.origin.mirror', 'true');

    await pr('alice', { cwd: repo.root }).catch(() => undefined);

    expect(await branchOnOrigin('main')).toBe(false);
  });

  it('sends no push options to the remote, even when the repo configures one', async () => {
    await addOrigin();
    stubGh();
    // The bare remote advertises push options and records how many it receives.
    const bareGit = simpleGit({ baseDir: bare.name });
    await bareGit.addConfig('receive.advertisePushOptions', 'true');
    // Point the remote at its own hooks dir, so a developer's global core.hooksPath
    // cannot hide the pre-receive hook below. simple-git blocks setting this key, so
    // write it into the bare repo's own config, which overrides the global one.
    appendFileSync(
      path.join(bare.name, 'config'),
      `[core]\n\thooksPath = ${path.join(bare.name, 'hooks').split(path.sep).join('/')}\n`,
    );
    const countFile = path.join(bare.name, 'push-option-count.txt').split(path.sep).join('/');
    writeFileSync(
      path.join(bare.name, 'hooks', 'pre-receive'),
      `#!/bin/sh\nprintf '%s' "\${GIT_PUSH_OPTION_COUNT:-0}" > '${countFile}'\ncat >/dev/null\n`,
      { mode: 0o755 },
    );
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    // An agent-set push option would otherwise be sent on every push.
    await repo.git.addConfig('push.pushOption', 'agent-chosen');

    await pr('alice', { cwd: repo.root });

    expect(readFileSync(countFile, 'utf8').trim()).toBe('0');
  });
});
