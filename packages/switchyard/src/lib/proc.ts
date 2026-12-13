import { spawn as spawnChild } from 'node:child_process';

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
 * PATH) — callers turn that into a "not installed" message.
 */
export function runFile(
  file: string,
  args: string[],
  cwd: string,
  opts: { quiet?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnChild(file, args, {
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
