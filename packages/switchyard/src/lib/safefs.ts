import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { FleetError } from './errors.js';

/**
 * File writes for places an agent can also write.
 *
 * Fleet keeps its records under `.fleet/`, next to the agent worktrees. Any
 * process in a worktree can put a symlink, a hard link or a Windows junction
 * at a name fleet is about to write. A plain `writeFileSync` follows it and
 * overwrites whatever it points at, with the operator's permissions.
 */

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `target` exists and is a symlink or a Windows junction. */
export function isLink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Refuse when `dir` does not sit where its path says under `root`: a link at
 * `dir` or at any directory between it and `root` would send the write
 * somewhere else. `root` itself may be reached through links (that is the
 * operator's own path).
 */
export function assertDirNotRedirected(dir: string, root: string): void {
  const expected = path.join(realpathSync.native(root), path.relative(root, dir));
  const actual = realpathSync.native(dir);
  if (!samePath(actual, expected)) {
    throw new FleetError(
      `Refusing to write under ${dir}: it resolves to ${actual}, not ${expected}.\n` +
        'A symlink or junction sits in that path. Remove it and re-run.',
    );
  }
}

export interface WriteOptions {
  /** Permission bits for the new file, where the OS honours them. */
  mode?: number;
  /**
   * Directory the path must stay inside without passing through a link.
   * Defaults to the file's own directory, which checks nothing above it.
   */
  root?: string;
}

/**
 * Replace `file` with `content` without writing through anything already at
 * that name.
 *
 * The content goes to a new file with an unpredictable name, opened so that
 * the call fails if anything exists there, and is then renamed over `file`.
 * A rename replaces the name itself: a symlink or hard link planted at `file`
 * is dropped and its target is left alone. A crash mid-write leaves the old
 * file intact.
 */
export function writeFileAtomic(file: string, content: string, options: WriteOptions = {}): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  assertDirNotRedirected(dir, options.root ?? dir);

  let existing;
  try {
    existing = lstatSync(file);
  } catch {
    existing = undefined;
  }
  if (existing?.isDirectory()) {
    throw new FleetError(`Refusing to replace ${file}: it is a directory, not a file fleet wrote.`);
  }

  const tmpFile = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpFile, 'wx', options.mode ?? 0o666);
    writeSync(fd, content, null, 'utf8');
    // On disk before the rename, so a power loss cannot leave an empty file.
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpFile, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
    rmSync(tmpFile, { force: true });
    if (isLink(file)) {
      // A junction (a directory link) cannot be replaced by a rename.
      throw new FleetError(
        `Refusing to replace ${file}: it is a link to a directory. Remove it and re-run.`,
      );
    }
    throw err;
  }
}

/**
 * Refuse to write to `file` in place (append, copy onto) when it is a link.
 * For files fleet does not own and so cannot replace by rename.
 */
export function assertNotLink(file: string, what: string): void {
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return; // Nothing there yet.
  }
  // More than one name for a regular file means a hard link: the bytes are
  // shared with a file somewhere else.
  if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
    throw new FleetError(
      `Refusing to write ${what}: ${file} is a link to another file. Remove it and re-run.`,
    );
  }
}
