import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';

/**
 * Remove every symlink and Windows junction under `root` (skipping the
 * worktree's `.git` file and the paths in `keep`), without following any of
 * them. Returns the relative paths removed.
 *
 * `git worktree remove` on Windows recurses through a junction and deletes
 * the files of its target, which can live anywhere on disk (`npm link` makes
 * exactly this shape under node_modules/). Unlinking the links first leaves
 * git nothing to follow. Tracked symlinks go in `keep` unless the removal is
 * forced: deleting those would make the worktree dirty, and git would refuse.
 */
export function unlinkDirectoryLinks(root: string, keep: ReadonlySet<string> = new Set()): string[] {
  const removed: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (dir === root && name === '.git') continue;
      const full = path.join(dir, name);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (keep.has(rel)) continue;
        try {
          unlinkSync(full);
        } catch {
          // A directory junction or symlink on Windows may need rmdir; it
          // removes the link itself, never the target's contents.
          rmdirSync(full);
        }
        removed.push(rel);
      } else if (stat.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return removed;
}
