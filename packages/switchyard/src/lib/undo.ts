import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './safefs.js';
import { fleetDir } from './state.js';
import type { AgentRecord } from './state.js';

/** Refs pinning the pre-merge commits so they survive branch deletion and GC. */
export const UNDO_HEAD_REF = 'refs/fleet/undo-head';
export const UNDO_BRANCH_REF = 'refs/fleet/undo-branch';

/** Everything `fleet undo` needs to roll back the last `fleet merge`. */
export interface UndoRecord {
  version: 1;
  agent: AgentRecord;
  /** Branch the merge went into. */
  into: string;
  headBefore: string;
  branchTip: string;
  /** Null from just before git moves the branch until the merge is recorded. */
  headAfter: string | null;
  /** Whether merge's cleanup removed the worktree (and state entry). */
  cleaned: boolean;
  branchDeleted: boolean;
  mergedAt: string;
}

export function undoPath(repoRoot: string): string {
  return path.join(fleetDir(repoRoot), 'undo.json');
}

/** Agents can write the record, and the ids in it reach git and the terminal. */
const isOid = (value: unknown): boolean =>
  typeof value === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value);

export function readUndoRecord(repoRoot: string): UndoRecord | null {
  const file = undoPath(repoRoot);
  if (!existsSync(file)) return null;
  try {
    // Strip a UTF-8 BOM, same as readState: Windows editors add one.
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as UndoRecord;
    if (parsed.version !== 1) return null;
    if (
      !isOid(parsed.headBefore) ||
      !isOid(parsed.branchTip) ||
      typeof parsed.agent?.name !== 'string' ||
      (parsed.headAfter !== null && !isOid(parsed.headAfter))
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeUndoRecord(repoRoot: string, record: UndoRecord): void {
  // Write-then-rename, same as state.json: a crash mid-write can't leave a
  // half-written record that `fleet undo` would then act on, and a link left
  // at the file's name is replaced, not followed.
  writeFileAtomic(undoPath(repoRoot), `${JSON.stringify(record, null, 2)}\n`, { root: repoRoot });
}

export function clearUndoRecord(repoRoot: string): void {
  rmSync(undoPath(repoRoot), { force: true });
}
