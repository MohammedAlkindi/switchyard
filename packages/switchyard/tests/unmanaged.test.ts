import { realpathSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCheckReport, collectCheck } from '../src/commands/check.js';
import { list } from '../src/commands/list.js';
import { spawn } from '../src/commands/spawn.js';
import { makeTempRepo } from './helpers.js';
import type { TempRepo } from './helpers.js';

// Worktrees made outside fleet (by hand, or in the layout Claude Code uses
// under .claude/worktrees/) are not in .fleet/state.json. `list` and `check`
// must say they were not looked at instead of reporting a clean fleet.

let repo: TempRepo;
let logged: string[];

beforeEach(async () => {
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

async function addForeignWorktree(rel: string, branch: string): Promise<string> {
  const dir = path.join(repo.root, rel);
  await repo.git.raw(['worktree', 'add', '-b', branch, dir]);
  return realpathSync.native(dir);
}

describe('worktrees fleet did not create', () => {
  it('fleet check names them instead of a bare "nothing to check"', async () => {
    const foreign = await addForeignWorktree('.claude/worktrees/happy-x', 'claude/happy-x');

    const result = await collectCheck({ cwd: repo.root });
    const report = buildCheckReport(result, { capable: true });

    expect(result.uncheckedWorktrees).toEqual([foreign]);
    expect(report).toMatch(/1 worktree fleet did not create was not checked/);
    expect(report).toContain(foreign);
  });

  it('fleet check warns alongside a clean result for its own agents', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    const foreign = await addForeignWorktree('../by-hand-' + path.basename(repo.root), 'by-hand');

    const result = await collectCheck({ cwd: repo.root });
    const report = buildCheckReport(result, { capable: true });

    expect(result.collisions).toEqual([]);
    expect(result.uncheckedWorktrees).toEqual([foreign]);
    expect(report).toMatch(/not checked/);
    await repo.git.raw(['worktree', 'remove', '--force', foreign]);
  });

  it('omits the field when every worktree is fleet-managed', async () => {
    await spawn('alice', { cwd: repo.root });

    const result = await collectCheck({ cwd: repo.root });

    expect(result.uncheckedWorktrees).toBeUndefined();
  });

  it('fleet list names them when it has no agents to show', async () => {
    const foreign = await addForeignWorktree('.claude/worktrees/happy-x', 'claude/happy-x');

    await list({ cwd: repo.root });

    const out = logged.join('\n');
    expect(out).toMatch(/not created by fleet/);
    expect(out).toContain(foreign);
  });
});
