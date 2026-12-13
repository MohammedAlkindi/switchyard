import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exec } from '../src/commands/exec.js';
import { spawn } from '../src/commands/spawn.js';
import { shellJoin } from '../src/lib/proc.js';
import { makeTempRepo, worktreePath } from './helpers.js';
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

/** A script that records the arguments it received, as JSON, in `out`. */
function writeArgvScript(): { script: string; out: string } {
  const script = path.join(repo.root, 'argv.cjs');
  const out = path.join(repo.root, 'argv.json');
  writeFileSync(
    script,
    "require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n",
  );
  return { script, out };
}

/** A real POSIX shell: `sh` on PATH, or the one Git for Windows ships. */
function findPosixShell(): string | undefined {
  const candidates = ['sh'];
  if (process.platform === 'win32') {
    const execPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout;
    if (typeof execPath === 'string' && execPath.trim() !== '') {
      // <git root>/mingw64/libexec/git-core -> <git root>/bin/sh.exe
      candidates.push(path.resolve(execPath.trim(), '..', '..', '..', 'bin', 'sh.exe'));
    }
  }
  return candidates.find((sh) => spawnSync(sh, ['-c', 'exit 0']).status === 0);
}

const posixShell = findPosixShell();

describe('shellJoin quoting', () => {
  const posix = (tokens: string[]) => shellJoin(tokens, 'linux');
  const win = (tokens: string[]) => shellJoin(tokens, 'win32');

  it('leaves plain tokens unquoted on both platforms', () => {
    expect(posix(['npm', 'run', 'lint'])).toBe('npm run lint');
    expect(win(['npm', 'run', 'lint'])).toBe('npm run lint');
  });

  it('POSIX: single quotes, so substitutions and variables stay literal', () => {
    expect(posix(['echo', '$(echo INJECTED)'])).toBe("echo '$(echo INJECTED)'");
    expect(posix(['echo', '`echo INJECTED`'])).toBe("echo '`echo INJECTED`'");
    expect(posix(['echo', '$HOME'])).toBe("echo '$HOME'");
    expect(posix(['echo', 'two words'])).toBe("echo 'two words'");
    expect(posix(['echo', ''])).toBe("echo ''");
  });

  it("POSIX: an embedded single quote is written as '\\''", () => {
    expect(posix(['echo', "it's"])).toBe("echo 'it'\\''s'");
    expect(posix(['echo', "'; echo INJECTED; '"])).toBe("echo ''\\''; echo INJECTED; '\\'''");
  });

  it('Windows: keeps plain double quoting for tokens without a quote', () => {
    expect(win(['echo', 'two words'])).toBe('echo "two words"');
    expect(win(['node', '-e', 'console.log(1)'])).toBe('node -e "console.log(1)"');
    expect(win(['echo', ''])).toBe('echo ""');
  });

  it('Windows: a quote inside a token cannot end the quoting', () => {
    const token = 'a" & echo INJECTED & "b';
    const out = win([token]);
    expect(out).toBe('"a"" & echo INJECTED & ""b"');
    // Read it the way cmd.exe does, where every quote flips quote mode:
    // nothing between the first and last quote is ever outside it.
    let quoted = false;
    const outside: string[] = [];
    for (const ch of out) {
      if (ch === '"') quoted = !quoted;
      else if (!quoted) outside.push(ch);
    }
    expect(quoted).toBe(false);
    expect(outside).toEqual([]);
  });

  it('Windows: backslashes in front of a quote are doubled for the program', () => {
    // A trailing backslash would otherwise escape the closing quote.
    expect(win(['echo', 'C:\\dir with space\\'])).toBe('echo "C:\\dir with space\\\\"');
    expect(win(['echo', 'a\\"b'])).toBe('echo "a\\\\""b"');
  });

  it('a multi-word single token stays one token, it is not split into a command line', () => {
    expect(posix(['npm test && npm run lint'])).toBe("'npm test && npm run lint'");
    expect(win(['npm test && npm run lint'])).toBe('"npm test && npm run lint"');
  });

  it.skipIf(posixShell === undefined)(
    'POSIX quoting holds in a real sh: $(...) and backticks reach the program as typed',
    () => {
      const { script, out } = writeArgvScript();
      const hostile = ['$(echo INJECTED)', '`echo INJECTED`', '$HOME', "it's", 'a"b', 'two words'];
      const command = shellJoin([process.execPath, script, out, ...hostile], 'linux');

      const run = spawnSync(posixShell as string, ['-c', command], { cwd: repo.root });

      expect(run.status).toBe(0);
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(hostile);
    },
  );
});

describe('fleet exec passes tokens literally (host shell)', () => {
  it('does not expand or run anything inside a token', async () => {
    await spawn('alice', { cwd: repo.root });
    const { script, out } = writeArgvScript();
    // $(...) and backticks are the POSIX case; the quoted `&` is the cmd.exe case.
    const hostile = [
      '$(echo INJECTED)',
      '`echo INJECTED`',
      'a" & echo INJECTED> injected.txt & "b',
      "it's",
    ];

    const result = await exec('alice', ['node', script, out, ...hostile], { cwd: repo.root });

    expect(existsSync(path.join(worktreePath(repo.root, 'alice'), 'injected.txt'))).toBe(false);
    expect(result.outcomes).toEqual([{ name: 'alice', exitCode: 0 }]);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(hostile);
  });

  // npm, npx and friends are .cmd files on Windows. cmd.exe parses the
  // arguments of a .cmd program a second time when it expands %*.
  it.skipIf(process.platform !== 'win32')(
    'holds when the program is a .cmd shim, which cmd.exe parses twice',
    async () => {
      await spawn('alice', { cwd: repo.root });
      const { script, out } = writeArgvScript();
      const worktree = worktreePath(repo.root, 'alice');
      writeFileSync(path.join(worktree, 'shim.cmd'), `@node "${script}" %*\r\n`);
      const hostile = ['a" & echo INJECTED> injected.txt & "b', 'x\\"y', '"', 'two words'];

      const result = await exec('alice', ['.\\shim.cmd', out, ...hostile], { cwd: repo.root });

      expect(existsSync(path.join(worktree, 'injected.txt'))).toBe(false);
      expect(result.outcomes).toEqual([{ name: 'alice', exitCode: 0 }]);
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(hostile);
    },
  );
});
