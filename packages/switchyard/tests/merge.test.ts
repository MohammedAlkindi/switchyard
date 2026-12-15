import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { merge } from '../src/commands/merge.js';
import { spawn } from '../src/commands/spawn.js';
import { branchExists, gitAt, revParseOid } from '../src/lib/git.js';
import { readState, writeState } from '../src/lib/state.js';
import { readUndoRecord, UNDO_BRANCH_REF, UNDO_HEAD_REF } from '../src/lib/undo.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

function readNormalized(file: string): string {
  return readFileSync(path.join(repo.root, file), 'utf8').replace(/\r\n/g, '\n');
}

/** Seed a validation record directly, bypassing the validate command. */
function seedValidation(
  name: string,
  record: { commit: string; ok: boolean; command: string },
): void {
  const state = readState(repo.root);
  const agent = state.agents[name];
  if (!agent) throw new Error(`no agent ${name} in state`);
  agent.validation = { ...record, at: new Date().toISOString() };
  writeState(repo.root, state);
}

describe('fleet merge', () => {
  it('merges into the current branch and cleans up the agent', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    const result = await merge('alice', { cwd: repo.root });

    expect(result).toMatchObject({
      branch: 'fleet/alice',
      into: 'main',
      cleaned: true,
      branchDeleted: true,
    });
    // The work landed on main…
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
    // …and the agent is fully gone: worktree, branch, state entry.
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(false);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(false);
    expect(readState(repo.root).agents).toEqual({});
  });

  it('keeps everything with --no-clean', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    const result = await merge('alice', { clean: false, cwd: repo.root });

    expect(result).toMatchObject({ cleaned: false, branchDeleted: false });
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(true);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('refuses when another active agent touches the same file', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: alice edit');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: bob edit');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/Refusing to merge/);

    // Nothing happened: main unchanged, both agents intact. (Normalize line
    // endings: git may rewrite the file with CRLF on Windows checkouts.)
    expect(readNormalized('src.txt')).toBe('line1\nline2\n');
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
    expect(readState(repo.root).agents['bob']).toBeDefined();
  });

  it('merges when the shared file merges cleanly (verdict-based gate)', async () => {
    const EIGHT_LINES = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n';
    await commitFile(repo.root, 'many.txt', EIGHT_LINES, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(
      worktreePath(repo.root, 'alice'),
      'many.txt',
      EIGHT_LINES.replace('l1\n', 'l1 alice\n'),
      'feat: top',
    );
    await commitFile(
      worktreePath(repo.root, 'bob'),
      'many.txt',
      EIGHT_LINES.replace('l8\n', 'l8 bob\n'),
      'feat: bottom',
    );

    // v0.1 refused this; with verdicts the committed sides provably auto-merge.
    const result = await merge('alice', { cwd: repo.root });
    expect(result.cleaned).toBe(true);
    expect(readState(repo.root).agents['bob']).toBeDefined();
  });

  it('still refuses when the other agent has uncommitted edits to the shared file', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: a');
    writeFileSync(path.join(worktreePath(repo.root, 'bob'), 'src.txt'), 'bob uncommitted\n');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/Refusing to merge/);
  });

  it('aborts a conflicting merge and leaves the repo unconflicted', async () => {
    await spawn('alice', { cwd: repo.root });
    // Both sides change the same line: guaranteed conflict, no collision
    // (main is not an agent, so the check gate does not block it).
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'agent version\n', 'feat: agent edit');
    await commitFile(repo.root, 'src.txt', 'main version\n', 'feat: main edit');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/conflicts in 1 file/);

    // The merge was aborted: no conflict markers, main's content restored,
    // agent untouched, nothing half-merged.
    const status = await gitAt(repo.root).status();
    expect(status.conflicted).toEqual([]);
    expect(readNormalized('src.txt')).toBe('main version\n');
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('keeps a dirty worktree after a successful merge instead of discarding work', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    writeFileSync(path.join(worktreePath(repo.root, 'alice'), 'wip.txt'), 'uncommitted\n');

    const result = await merge('alice', { cwd: repo.root });

    // Merge succeeded but cleanup was skipped to protect the uncommitted file.
    expect(result).toMatchObject({ cleaned: false, branchDeleted: false });
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'wip.txt'))).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('sweeps other merged agents afterwards when autoClean is set', async () => {
    writeFileSync(path.join(repo.root, '.fleetrc.json'), '{ "autoClean": true }');
    await spawn('alice', { cwd: repo.root });
    await spawn('idle', { cwd: repo.root }); // no commits: trivially merged
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    const result = await merge('alice', { cwd: repo.root });

    expect(result.autoCleaned).toEqual(['idle']);
    expect(readState(repo.root).agents).toEqual({});
  });

  it('errors clearly for an unknown agent', async () => {
    await expect(merge('ghost', { cwd: repo.root })).rejects.toThrow(/No agent named "ghost"/);
  });

  it('a failing preMerge hook aborts before the merge starts', async () => {
    const script = path.join(repo.root, 'failing-hook.cjs');
    writeFileSync(script, 'process.exit(1);\n');
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      JSON.stringify({ preMerge: `node ${script}` }),
    );
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(
      /preMerge hook failed \(exit 1\)/,
    );

    // Nothing was merged and the agent is intact.
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(await branchExists(gitAt(repo.root), 'fleet/alice')).toBe(true);
    expect(readState(repo.root).agents['alice']).toBeDefined();
  });

  it('a passing preMerge hook runs in the worktree and the merge proceeds', async () => {
    const marker = path.join(repo.root, 'hook-ran.txt');
    const script = path.join(repo.root, 'passing-hook.cjs');
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok');\n`);
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      JSON.stringify({ preMerge: `node ${script}` }),
    );
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');

    const result = await merge('alice', { cwd: repo.root });

    expect(existsSync(marker)).toBe(true);
    expect(result.cleaned).toBe(true);
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
  });
});

describe('undo recording', () => {
  it('a successful merge records refs and an undo record', async () => {
    await spawn('alice', { cwd: repo.root });
    const headBefore = await revParseOid(gitAt(repo.root), 'HEAD');
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    const branchTip = await revParseOid(gitAt(repo.root), 'fleet/alice');

    await merge('alice', { cwd: repo.root });

    const record = readUndoRecord(repo.root);
    expect(record).toMatchObject({
      version: 1,
      into: 'main',
      headBefore,
      branchTip,
      cleaned: true,
      branchDeleted: true,
    });
    expect(record?.agent.name).toBe('alice');
    expect(await revParseOid(gitAt(repo.root), UNDO_HEAD_REF)).toBe(headBefore);
    expect(await revParseOid(gitAt(repo.root), UNDO_BRANCH_REF)).toBe(branchTip);
    expect(await revParseOid(gitAt(repo.root), 'HEAD')).toBe(record?.headAfter);
  });

  it('an aborted (conflicting) merge leaves no undo state', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'agent version\n', 'feat: a');
    await commitFile(repo.root, 'src.txt', 'main version\n', 'feat: main edit');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/conflicts in 1 file/);

    expect(readUndoRecord(repo.root)).toBeNull();
    expect(await revParseOid(gitAt(repo.root), UNDO_HEAD_REF)).toBeNull();
    expect(await revParseOid(gitAt(repo.root), UNDO_BRANCH_REF)).toBeNull();
  });

  it('a gate refusal leaves no undo state', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: b');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/Refusing to merge/);

    expect(readUndoRecord(repo.root)).toBeNull();
    expect(await revParseOid(gitAt(repo.root), UNDO_HEAD_REF)).toBeNull();
  });
});

describe('fleet merge validation gate', () => {
  const PASS = 'node -e "process.exit(0)"';
  const FAIL = 'node -e "process.exit(1)"';

  function configureValidate(command: string): void {
    writeFileSync(
      path.join(repo.root, '.fleetrc.json'),
      `${JSON.stringify({ validate: command })}\n`,
    );
  }

  it('runs the validate command when the tip has no record, and records the failure', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    configureValidate(FAIL);

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/validate failed \(exit 1\)/);

    // Nothing merged, and the failure is now on the record for `fleet list`.
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    const record = readState(repo.root).agents['alice']?.validation;
    expect(record?.ok).toBe(false);
  });

  it('does not trust a passing record at the tip: the command runs and its failure refuses', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    // state.json is writable by every agent worktree, so a recorded pass for
    // this exact tip and command must not stand in for running the command.
    configureValidate(FAIL);
    const tip = await revParseOid(gitAt(repo.root), 'fleet/alice');
    seedValidation('alice', { commit: tip ?? '', ok: true, command: FAIL });

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/validate failed \(exit 1\)/);

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(readState(repo.root).agents['alice']?.validation?.ok).toBe(false);
  });

  it('re-runs past a failing record at the tip: a now-passing command merges', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    // The record is advisory in both directions. What decides the merge is
    // the command's result at merge time.
    configureValidate(PASS);
    const tip = await revParseOid(gitAt(repo.root), 'fleet/alice');
    seedValidation('alice', { commit: tip ?? '', ok: false, command: PASS });

    const result = await merge('alice', { cwd: repo.root });

    expect(result).toMatchObject({ branch: 'fleet/alice', into: 'main' });
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
  });

  it('re-runs when the record is stale (tip moved on)', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    configureValidate(PASS);
    // A passing record for an older commit does not count.
    seedValidation('alice', { commit: '0'.repeat(40), ok: true, command: PASS });

    const result = await merge('alice', { cwd: repo.root });

    expect(result).toMatchObject({ into: 'main' });
    // The re-run refreshed the record to the real tip before the merge.
    // (The agent record was cleaned up on merge; the undo record kept a copy.)
    expect(readUndoRecord(repo.root)?.agent.validation?.ok).toBe(true);
  });

  it('refuses to certify a dirty worktree when a run is needed', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    configureValidate(PASS);
    writeFileSync(path.join(worktreePath(repo.root, 'alice'), 'wip.txt'), 'w\n');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/uncommitted change/);
    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
  });

  it('refuses when the validation command itself leaves the worktree dirty', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    configureValidate(`node -e "require('fs').writeFileSync('validate-ran.txt','1')"`);

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/left.*uncommitted/i);

    expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(false);
    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'validate-ran.txt'))).toBe(true);
    expect(readState(repo.root).agents['alice']?.validation).toBeUndefined();
  });
});

describe('fleet merge gates the commit it merges', () => {
  it('refuses when the agent branch moves while the preMerge hook runs', async () => {
    // The hook stands in for an agent that commits while the gates run.
    const script = path.join(repo.root, 'late-commit.cjs');
    writeFileSync(
      script,
      [
        "const { execFileSync } = require('child_process');",
        "require('fs').writeFileSync('late.txt', 'unvalidated\\n');",
        "execFileSync('git', ['add', 'late.txt']);",
        "execFileSync('git', ['commit', '-q', '-m', 'feat: late']);",
      ].join('\n'),
    );
    writeFileSync(path.join(repo.root, '.fleetrc.json'), JSON.stringify({ preMerge: `node ${script}` }));
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
    const mainBefore = await revParseOid(gitAt(repo.root), 'main');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/moved while/);

    expect(await revParseOid(gitAt(repo.root), 'main')).toBe(mainBefore);
    expect(existsSync(path.join(repo.root, 'late.txt'))).toBe(false);
  });
});

describe('fleet merge cleanup with a worktree in use', () => {
  it.skipIf(process.platform !== 'win32')(
    'reports the merge as done and keeps the agent for a later clean',
    async () => {
      const { spawn: spawnProcess } = await import('node:child_process');
      await spawn('alice', { cwd: repo.root });
      await commitFile(worktreePath(repo.root, 'alice'), 'feature.txt', 'f\n', 'feat: feature');
      const holder = spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: worktreePath(repo.root, 'alice'),
        stdio: 'ignore',
      });
      try {
        const result = await merge('alice', { cwd: repo.root });
        expect(result.cleaned).toBe(false);
        expect(existsSync(path.join(repo.root, 'feature.txt'))).toBe(true);
        expect(readState(repo.root).agents['alice']).toBeDefined();
      } finally {
        holder.kill();
        await new Promise((resolve) => holder.once('exit', resolve));
      }
    },
    120_000,
  );
});

describe('fleet merge and files the main worktree ignores', () => {
  /** main ignores local.env and has its own; alice force-adds one. */
  async function ignoredFileOnBothSides(content: string): Promise<void> {
    await commitFile(repo.root, '.gitignore', 'local.env\n', 'chore: ignore local env');
    await spawn('alice', { cwd: repo.root });
    const wt = worktreePath(repo.root, 'alice');
    writeFileSync(path.join(wt, 'local.env'), 'agent=1\n');
    await gitAt(wt).raw(['add', '-f', 'local.env']);
    await gitAt(wt).raw(['commit', '-q', '-m', 'feat: env']);
    writeFileSync(path.join(repo.root, 'local.env'), content);
  }

  it.each([
    ['fast-forward', false],
    ['true merge', true],
  ])('refuses to overwrite an ignored file (%s)', async (_kind, diverge) => {
    await ignoredFileOnBothSides('secret=mine\n');
    if (diverge) await commitFile(repo.root, 'other.txt', 'x\n', 'feat: main moves');
    const before = await revParseOid(gitAt(repo.root), 'main');

    await expect(merge('alice', { cwd: repo.root })).rejects.toThrow(/local\.env/);

    expect(readNormalized('local.env')).toBe('secret=mine\n');
    expect(await revParseOid(gitAt(repo.root), 'main')).toBe(before);
  });

  it('still merges when the ignored file already has the same content', async () => {
    await ignoredFileOnBothSides('agent=1\n');

    const result = await merge('alice', { cwd: repo.root });

    expect(result.cleaned).toBe(true);
  });
});
