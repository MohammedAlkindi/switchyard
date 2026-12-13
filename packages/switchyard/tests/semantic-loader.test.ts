import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type * as NodeModule from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
import type { TempRepo } from './helpers.js';

/**
 * `typescript` is not a runtime dependency, so a plain install of the CLI has
 * none next to it. The test tree does (it is a dev dependency), which would
 * hide the fallback lookup these tests are about. This stands in for the plain
 * install: only the lookup made from the CLI's own module URL is refused.
 * Lookups from a directory path, and loading by absolute path, stay real.
 */
vi.mock('node:module', async (importOriginal) => {
  const real = await importOriginal<typeof NodeModule>();
  const createRequire = (from: string | URL): NodeJS.Require => {
    const req = real.createRequire(from);
    if (!String(from).startsWith('file:')) return req;
    const fromCli = ((id: string) => req(id) as unknown) as NodeJS.Require;
    fromCli.resolve = ((id: string) => {
      if (id === 'typescript') {
        throw Object.assign(new Error("Cannot find module 'typescript'"), {
          code: 'MODULE_NOT_FOUND',
        });
      }
      return req.resolve(id);
    }) as NodeJS.RequireResolve;
    return fromCli;
  };
  const realDefault = (real as { default?: object }).default;
  return { ...real, createRequire, default: { ...realDefault, createRequire } };
});

let repo: TempRepo;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // The loaded compiler is cached per module instance; start each test fresh.
  vi.resetModules();
  repo = await makeTempRepo();
});

afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

/** A fake `typescript` package that writes `marker` when it is loaded. */
function plantTypescript(dir: string, marker: string, body = 'module.exports = {};'): void {
  const pkg = path.join(dir, 'node_modules', 'typescript');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), '{"name":"typescript","version":"0.0.0","main":"index.js"}\n');
  writeFileSync(
    path.join(pkg, 'index.js'),
    `require('fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');\n${body}\n`,
  );
}

/** Two agents whose committed TypeScript changes make `--semantic` parse something. */
async function twoAgentsWithTypeScript(): Promise<{ alice: string; bob: string }> {
  const { spawn } = await import('../src/commands/spawn.js');
  await spawn('alice', { cwd: repo.root });
  await spawn('bob', { cwd: repo.root });
  const alice = worktreePath(repo.root, 'alice');
  const bob = worktreePath(repo.root, 'bob');
  await commitFile(alice, 'lib.ts', 'export function total(a: number): number { return a; }\n', 'feat: lib');
  await commitFile(bob, 'use.ts', 'export const answer = 42;\n', 'feat: use');
  return { alice, bob };
}

describe('fleet check --semantic: where typescript is loaded from', () => {
  it('never loads a typescript planted in an agent worktree, even when run from inside it', async () => {
    const { alice } = await twoAgentsWithTypeScript();
    const marker = path.join(repo.root, 'PLANTED_TYPESCRIPT_RAN');
    plantTypescript(alice, marker);
    // The operator runs the command from inside the agent's worktree.
    vi.spyOn(process, 'cwd').mockReturnValue(alice);
    const { check } = await import('../src/commands/check.js');

    const outcome: unknown = await check({ semantic: true, cwd: alice }).then(
      () => 'completed',
      (err: unknown) => err,
    );

    expect(existsSync(marker)).toBe(false);
    // Unchanged behaviour when no trusted typescript exists: the command stops with guidance.
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/need the "typescript" package/);
  });

  it('loads typescript from the main repository root when the CLI has none', async () => {
    const { alice } = await twoAgentsWithTypeScript();
    const planted = path.join(repo.root, 'PLANTED_TYPESCRIPT_RAN');
    const fromRoot = path.join(repo.root, 'ROOT_TYPESCRIPT_RAN');
    plantTypescript(alice, planted);
    // The repository's own install: a thin wrapper around the real compiler.
    const { createRequire } = await vi.importActual<typeof NodeModule>('node:module');
    const realTs = createRequire(import.meta.url).resolve('typescript');
    plantTypescript(repo.root, fromRoot, `module.exports = require(${JSON.stringify(realTs)});`);
    vi.spyOn(process, 'cwd').mockReturnValue(alice);
    const { check } = await import('../src/commands/check.js');

    const result = await check({ semantic: true, cwd: alice });

    expect(existsSync(planted)).toBe(false);
    expect(existsSync(fromRoot)).toBe(true);
    expect(result.semanticHazards).toEqual([]);
  });
});
