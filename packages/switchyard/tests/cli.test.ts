import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

let repo: TempRepo;

beforeEach(async () => {
  repo = await makeTempRepo();
});

afterEach(() => repo.cleanup());

function fleet(...args: string[]): { status: number | null; out: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: repo.root,
    encoding: 'utf8',
    timeout: 30_000, // a command that starts a server must fail the test, not hang it
  });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

// The gateway needs packages/cortexai, which the npm package does not include,
// so the CLI does not offer it. The source and its own tests stay in the repo.
describe('the released CLI leaves the gateway out', () => {
  it.each(['--help', 'spawn --help', 'completion bash'])('does not mention it in: fleet %s', (args) => {
    const { status, out } = fleet(...args.split(' '));
    expect(status).toBe(0);
    expect(out).not.toMatch(/gateway/i);
  });

  it.each(['gateway', 'serve'])('rejects "fleet %s" with a plain error', (command) => {
    const { status, out } = fleet(command);
    expect(status).toBe(1);
    expect(out).toContain(`unknown command '${command}'`);
    expect(out).not.toMatch(/\n\s+at /);
  });

  it('rejects "fleet spawn --gateway" before creating anything', () => {
    const { status, out } = fleet('spawn', 'alice', '--gateway');
    expect(status).toBe(1);
    expect(out).toContain("unknown option '--gateway'");
    expect(existsSync(worktreePath(repo.root, 'alice'))).toBe(false);
  });
});
