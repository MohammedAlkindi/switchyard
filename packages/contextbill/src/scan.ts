import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { parseCodexRollout } from './codex-parse.js';
import { parseTranscript } from './parse.js';
import type { SessionStat, UnreadableFile } from './types.js';

/**
 * Filesystem side of transcript reading.
 *
 * This module owns everything that touches disk. The actual parsing lives in
 * `parse.ts` and `codex-parse.ts`, both of which are Node-free so the browser
 * can run the identical code — importing `node:fs` from a shared module would
 * break the web bundle.
 */

/** Recursively collect paths under a root whose name matches. */
function listFiles(dir: string, name: RegExp, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, name, out);
    else if (name.test(entry.name)) out.push(full);
  }
  return out;
}

/** Recursively collect *.jsonl paths under a root. */
export function listTranscripts(dir: string): string[] {
  return listFiles(dir, /\.jsonl$/);
}

/**
 * Read one transcript from disk and parse it.
 *
 * @param file      Absolute path to the .jsonl transcript.
 * @param relDepth  Path depth below the projects root. Main sessions live at
 *                  `<project>/<id>.jsonl` (depth 2); subagents nest deeper.
 */
export function scanFile(
  file: string,
  relDepth: number,
  project: string,
  sessionDepth = 2,
  onUnreadable?: (reason: string) => void,
): SessionStat {
  const id = path.basename(file, '.jsonl');
  const isSubagent = relDepth > sessionDepth;

  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    // Returning an empty stat here is why an unreadable transcript used to be
    // indistinguishable from one containing no usage. The empty stat is still
    // returned so the signature holds for any existing caller, but the reason is
    // handed out so `scanCorpus` can drop the file and report it instead of
    // quietly counting it.
    onUnreadable?.(err instanceof Error ? err.message : 'unknown read error');
    return parseTranscript('', { id, project, isSubagent, bytes: 0, file });
  }

  return parseTranscript(text, {
    id,
    project,
    isSubagent,
    bytes: Buffer.byteLength(text, 'utf8'),
    file,
  });
}

/** What shape of directory `--root` turned out to be pointing at. */
export interface CorpusLayout {
  /** Relative path depth at which main-session transcripts sit. */
  sessionDepth: number;
  /**
   * True when `--root` names one project directory rather than the projects
   * root. Callers should say so: the numbers are right for that project, but a
   * user who believes they measured everything has measured one slug.
   */
  singleProject: boolean;
  /** Transcripts found. Zero means the shape could not be determined. */
  transcripts: number;
}

/**
 * Work out where session transcripts sit relative to `root`.
 *
 * At `~/.claude/projects` the layout is `<project>/<id>.jsonl`, so sessions are
 * at depth 2 and anything deeper is a subagent. Pointing `--root` one level in,
 * at a single project, shifts every file up by one — and the old fixed depth
 * then misreported it twice over without erroring: every project resolved to
 * `'unknown'`, and subagent transcripts landed at depth 2 and were counted as
 * sessions, inflating sessionCount. Deriving the depth from the corpus makes
 * both cases correct instead of making one of them silently wrong.
 */
export function detectLayout(root: string, files: readonly string[]): CorpusLayout {
  let shallowest = Number.POSITIVE_INFINITY;
  for (const file of files) {
    shallowest = Math.min(shallowest, path.relative(root, file).split(path.sep).length);
  }
  const sessionDepth = Number.isFinite(shallowest) ? shallowest : 2;
  return { sessionDepth, singleProject: sessionDepth < 2, transcripts: files.length };
}

/** Scan every transcript under `root`, with the layout that was inferred. */
export function scanCorpus(root: string): {
  stats: SessionStat[];
  layout: CorpusLayout;
  unreadable: UnreadableFile[];
} {
  const files = listTranscripts(root);
  const layout = detectLayout(root, files);
  const stats: SessionStat[] = [];
  const unreadable: UnreadableFile[] = [];

  for (const file of files) {
    const rel = path.relative(root, file);
    const parts = rel.split(path.sep);
    // The project is the segment one level above the session file, wherever that
    // turned out to be: index 0 at a projects root, index 1 if --root was aimed a
    // level higher. A subagent nests deeper but belongs to the same project, so
    // the index is taken from the layout rather than from this file's own depth.
    // With a single project directory there is no such segment at all and the
    // directory's own name is the slug, which beats labelling everything
    // 'unknown' — what the previous fixed depth did to every file in that case.
    const project = layout.singleProject
      ? path.basename(root) || 'unknown'
      : (parts[layout.sessionDepth - 2] ?? 'unknown');
    let reason: string | null = null;
    const stat = scanFile(file, parts.length, project, layout.sessionDepth, (r) => {
      reason = r;
    });

    // A file that could not be read is not a transcript with nothing in it, and
    // counting it as one inflates transcriptCount and hides the failure.
    if (reason !== null) unreadable.push({ path: file, reason });
    else stats.push(stat);
  }

  return { stats, layout, unreadable };
}

/** Scan every transcript under `root`. */
export function scanAll(root: string): SessionStat[] {
  return scanCorpus(root).stats;
}

/** Plain rollouts, and the ones Codex has compressed. */
const ROLLOUT = /\.jsonl(\.zst)?$/;

/** Largest rollout to decompress. The largest real one measured was 42 MB. */
const MAX_ROLLOUT_BYTES = 512 * 1024 * 1024;

type Inflate = (data: Buffer, options: { maxOutputLength: number }) => Buffer;

/**
 * A rollout's text, decompressed when the file is `.jsonl.zst`.
 *
 * Zstandard arrived in Node 22.15 and this package supports Node 18, so on an older
 * Node `inflate` is null. The throw puts the file in the "could not be read"
 * list, which the CLI prints above the totals.
 */
export function readRollout(
  file: string,
  inflate: Inflate | null = (zlib.zstdDecompressSync as Inflate | undefined) ?? null,
): string {
  const data = fs.readFileSync(file);
  if (!file.endsWith('.zst')) return data.toString('utf8');
  if (inflate === null) throw new Error('compressed rollout; reading it needs Node 22.15 or later');
  return inflate(data, { maxOutputLength: MAX_ROLLOUT_BYTES }).toString('utf8');
}

/**
 * Every rollout under `roots`, each once.
 *
 * Codex moves a closed session between folders and compresses older files in place,
 * so one rollout can briefly exist twice under one name. The first root wins, and
 * within a root the plain file wins over its compressed copy.
 */
function listRollouts(roots: readonly string[]): string[] {
  const byName = new Map<string, string>();
  for (const root of roots) {
    const files = listFiles(root, ROLLOUT);
    const plainFirst = [
      ...files.filter((f) => !f.endsWith('.zst')),
      ...files.filter((f) => f.endsWith('.zst')),
    ];
    for (const file of plainFirst) {
      const name = path.basename(file).replace(ROLLOUT, '');
      if (!byName.has(name)) byName.set(name, file);
    }
  }
  return [...byName.values()];
}

/**
 * Read one Codex rollout from disk and parse it.
 *
 * Deliberately far simpler than `scanFile`. A Codex rollout is filed by DATE
 * (`YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl`), not by project, so there is no
 * directory layout to infer and no depth that means "subagent" — the project
 * comes from inside the file, out of `session_meta.payload.cwd`. Inferring a
 * project from `.../2026/09/01/` would label every session `01`.
 */
export function scanCodexFile(file: string, onUnreadable?: (reason: string) => void): SessionStat {
  const id = path.basename(file).replace(ROLLOUT, '');

  let text: string;
  try {
    text = readRollout(file);
  } catch (err) {
    onUnreadable?.(err instanceof Error ? err.message : 'unknown read error');
    return parseCodexRollout('', { id, bytes: 0, file });
  }

  return parseCodexRollout(text, { id, bytes: Buffer.byteLength(text, 'utf8'), file });
}

/**
 * Scan every Codex rollout under `roots` (normally `~/.codex/sessions` and
 * `~/.codex/archived_sessions`, which is where Codex moves closed sessions).
 *
 * Returns no `CorpusLayout`: the single-project ambiguity `detectLayout` exists
 * to catch cannot arise here, because the date tree carries no project
 * information for `--root` to be pointed at the wrong level of.
 *
 * Any `.jsonl` or `.jsonl.zst` under a root is read rather than only `rollout-*.jsonl`. A file
 * that is not a rollout parses to zero turns and contributes nothing, which is a
 * cheaper failure than skipping a renamed or archived session.
 */
export function scanCodexCorpus(roots: string | readonly string[]): {
  stats: SessionStat[];
  unreadable: UnreadableFile[];
} {
  const stats: SessionStat[] = [];
  const unreadable: UnreadableFile[] = [];

  for (const file of listRollouts(typeof roots === 'string' ? [roots] : roots)) {
    let reason: string | null = null;
    const stat = scanCodexFile(file, (r) => {
      reason = r;
    });
    // Same rule as the Claude corpus: a file that could not be read is not a
    // transcript with nothing in it, and counting it as one hides the failure.
    if (reason !== null) unreadable.push({ path: file, reason });
    else stats.push(stat);
  }

  return { stats, unreadable };
}

export { parseTranscript } from './parse.js';
export type { ParseOptions } from './parse.js';
export { parseCodexRollout } from './codex-parse.js';
export type { CodexParseOptions } from './codex-parse.js';
