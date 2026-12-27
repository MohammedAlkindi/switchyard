import { spawn as spawnChild } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';

/**
 * Where a program is installed, so that it can be started by its full path.
 *
 * Given a bare name, Windows looks in the folder the program is to run in
 * before it looks on PATH. Fleet runs git inside repositories and agent
 * worktrees, so a `git.exe` committed to one of them would run instead of git.
 * On Windows fleet therefore searches PATH itself, and skips entries that are
 * relative to that folder. Other systems look only on PATH, so there the name
 * is returned as it is.
 *
 * Null when PATH has no such program. Never start the bare name instead.
 */
export function programPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'win32' || /[\\/]/.test(name)) return name;
  // The endings Windows tries for a program started without a shell.
  const files = path.extname(name) ? [name] : [`${name}.com`, `${name}.exe`];
  for (const entry of (env.PATH ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    const found = files.map((file) => path.join(dir, file)).find(isProgram);
    if (found) return found;
  }
  return null;
}

function isProgram(file: string): boolean {
  try {
    // lstat, because a Store app's alias on PATH is a link that cannot be followed.
    return lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === false;
  } catch {
    return false;
  }
}

/**
 * Run a shell command string in `cwd`, streaming its output to the terminal.
 * Resolves with the exit code — a failing command is an expected outcome for
 * callers (hooks, `fleet exec`), not an exception.
 */
export function runShell(command: string, cwd: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawnChild(command, { cwd, shell: true, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/**
 * Run an executable with an argv array (no shell). Resolves with the exit
 * code, or -1 when the executable could not be started at all (e.g. not on
 * PATH) — callers turn that into a "not installed" message. A bare name is
 * looked up on PATH only, never in `cwd` (see `programPath`).
 */
export function runFile(
  file: string,
  args: string[],
  cwd: string,
  opts: { quiet?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const program = programPath(file);
  if (program === null) return Promise.resolve(-1);
  return new Promise((resolve) => {
    const child = spawnChild(program, args, {
      cwd,
      shell: false,
      stdio: opts.quiet ? 'ignore' : 'inherit',
      ...(opts.env ? { env: opts.env } : {}),
    });
    child.on('error', () => resolve(-1));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

// Tokens that survive both sh and cmd.exe without quoting.
const SAFE_TOKEN = /^[A-Za-z0-9_\-./:=@,+]+$/;

/** Single quotes: sh expands nothing inside them. */
function quotePosix(token: string): string {
  return `'${token.replace(/'/g, "'\\''")}'`;
}

/**
 * Double quotes for cmd.exe. A quote inside the token is written `""`. Every
 * quote flips cmd.exe's quote mode, so a pair leaves it and comes straight
 * back: the rest of the token stays quoted however often cmd.exe parses the
 * line, and it parses the arguments of a `.cmd` program (npm, npx) twice.
 * Windows programs read `""` inside quotes as one quote. Backslashes in front
 * of a quote are doubled, or the program would read them as escaping it.
 */
function quoteCmd(token: string): string {
  return `"${token.replace(/(\\*)"/g, '$1$1""').replace(/(\\*)$/, '$1$1')}"`;
}

/**
 * Join argv tokens back into one shell command line, quoting anything that
 * needs it, so each token reaches the program as it was typed. Nothing in a
 * token is expanded or run by sh. On cmd.exe a token cannot end its own
 * quoting; `%VAR%` inside a token is still expanded there.
 *
 * `platform` is a parameter so both forms can be tested on any host.
 */
export function shellJoin(tokens: string[], platform: NodeJS.Platform = process.platform): string {
  const quote = platform === 'win32' ? quoteCmd : quotePosix;
  return tokens.map((t) => (SAFE_TOKEN.test(t) ? t : quote(t))).join(' ');
}
