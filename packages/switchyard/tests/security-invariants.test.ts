import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Source-level guards for the classes of bug found in the 2026-12 audit. They
// read `src/` as text and run no git. Each one fails when new code steps
// around a safeguard, so the next such bug is caught by `npm test`, not by
// another manual review. When a guard fires on a change that is right, add the
// file to its list here with the reason, in the same commit.

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function sourceFiles(dir: string = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

const rel = (file: string): string => path.relative(SRC, file).split(path.sep).join('/');

/** Source with comments removed, so a guard never trips on prose. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function filesMatching(pattern: RegExp): string[] {
  return sourceFiles()
    .filter((file) => pattern.test(code(file)))
    .map(rel)
    .sort();
}

describe('every git call is hardened', () => {
  it('only lib/git.ts builds a simple-git handle', () => {
    // gitAt() forces core.fsmonitor=false and an empty hooks path. A bare
    // simpleGit() would run a command or hook planted in the shared .git.
    expect(filesMatching(/\bsimpleGit\s*\(/)).toEqual(['lib/git.ts']);
  });

  it('only known files start child processes', () => {
    // proc.ts runs operator-approved commands; gateway.ts starts the Python
    // gateway; semantic.ts runs `git cat-file` with hardenedGitEnv().
    expect(filesMatching(/from 'node:child_process'/)).toEqual([
      'commands/gateway.ts',
      'lib/proc.ts',
      'lib/semantic.ts',
    ]);
  });

  it('a file that spawns git itself passes the hardened environment', () => {
    for (const file of sourceFiles()) {
      const text = code(file);
      if (!/spawn\w*\(\s*'git'/.test(text)) continue;
      expect(text, rel(file)).toMatch(/hardenedGitEnv\(\)/);
    }
  });
});

describe('the repository trust check is not skipped', () => {
  it('only the commands that report or approve config, or run no git, skip it', () => {
    // getMainRepoRoot() refuses while repository config can run unapproved
    // commands. doctor and trust exist to show and settle that. completion
    // and the two gateway lookups read a path and run no further git.
    expect(filesMatching(/skipTrustCheck:\s*true/)).toEqual([
      'commands/completion.ts',
      'commands/doctor.ts',
      'commands/gateway.ts',
      'commands/trust.ts',
    ]);
  });

  it('every command that runs git resolves the repository first', () => {
    const commands = sourceFiles(path.join(SRC, 'commands'));
    for (const file of commands) {
      const text = code(file);
      if (!/\bgitAt\(/.test(text)) continue;
      expect(text, rel(file)).toMatch(/\bgetMainRepoRoot\(/);
    }
  });

  it('fleet merge looks at the config again right before it merges', () => {
    const text = code(path.join(SRC, 'commands', 'merge.ts'));
    const recheck = text.indexOf('await assertRepoTrusted(repoRoot)');
    const lastHook = text.lastIndexOf('runShell(');
    const mergeCall = text.indexOf('git.merge(');
    expect(recheck).toBeGreaterThan(lastHook);
    expect(mergeCall).toBeGreaterThan(recheck);
  });
});

describe('writes do not follow links', () => {
  it('only reviewed files write to disk without writeFileAtomic', () => {
    // .fleet/ and the shared .git are agent-writable. A new plain write to a
    // fixed name there follows a planted symlink or hard link.
    //   init.ts    writes operator files in place, after assertLinkStaysInside
    //   spawn.ts   copies copyOnSpawn entries, after the isLink check
    //   git.ts     appends the ignore entry, after assertNotLink
    //   lock.ts    exclusive create ('wx') and renames of the lock itself
    //   safefs.ts  the helper
    const writers =
      /\b(writeFileSync|appendFileSync|renameSync|copyFileSync|cpSync|createWriteStream|truncateSync)\s*\(/;
    expect(filesMatching(writers)).toEqual([
      'commands/init.ts',
      'commands/spawn.ts',
      'lib/git.ts',
      'lib/lock.ts',
      'lib/safefs.ts',
    ]);
  });

  it('the in-place writers keep their link checks', () => {
    expect(code(path.join(SRC, 'commands', 'init.ts'))).toMatch(/assertLinkStaysInside\(file, repoRoot\)/);
    expect(code(path.join(SRC, 'commands', 'spawn.ts'))).toMatch(/isLink\(dest\)/);
    expect(code(path.join(SRC, 'lib', 'git.ts'))).toMatch(/assertNotLink\(excludeFile/);
    expect(code(path.join(SRC, 'lib', 'lock.ts'))).toMatch(/flag:\s*'wx'/);
  });
});

describe('git only runs inside worktrees fleet has checked', () => {
  it('worktreeAbsPath verifies the worktree link before handing out the path', () => {
    // Every command gets an agent's directory from worktreeAbsPath. A swapped
    // `.git` there would make git read a config the trust check never saw.
    const text = code(path.join(SRC, 'lib', 'state.ts'));
    const body = text.slice(text.indexOf('export function worktreeAbsPath('));
    expect(body).toMatch(/linkedWorktreeProblem\(repoRoot, candidate\)/);
  });

  it('commands take worktree paths from worktreeAbsPath, not from the raw record', () => {
    for (const file of sourceFiles(path.join(SRC, 'commands'))) {
      // `record.worktreePath` is agent-writable text; joining it by hand
      // would skip both the containment and the link checks.
      expect(code(file), rel(file)).not.toMatch(/path\.(join|resolve)\([^)]*\.worktreePath\b/);
    }
  });

  it('doctor checks the worktrees directory is not a link before it sweeps', () => {
    const text = code(path.join(SRC, 'commands', 'doctor.ts'));
    const guard = text.indexOf('assertDirNotRedirected(wtDir, repoRoot)');
    const sweep = text.indexOf('rmSync(abs, { recursive: true');
    expect(guard).toBeGreaterThan(-1);
    expect(sweep).toBeGreaterThan(guard);
  });
});

describe('agent-written records are not trusted', () => {
  it('merge never reads the recorded validation to decide', () => {
    // A recorded pass in state.json is writable by every agent. merge.ts may
    // write the record; it must not branch on one.
    const text = code(path.join(SRC, 'commands', 'merge.ts'));
    expect(text).not.toMatch(/validation\??\.ok\b(?!\s*:)/);
    expect(text).not.toMatch(/validationStatus\(/);
  });

  it('undo checks its record against the merge before moving a branch', () => {
    const text = code(path.join(SRC, 'commands', 'undo.ts'));
    const check = text.indexOf('await recordMatchesMerge(');
    const reset = text.indexOf('await resetHardTo(');
    expect(check).toBeGreaterThan(-1);
    expect(reset).toBeGreaterThan(check);
  });
});
