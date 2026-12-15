import { classify, isMutatingTool, mcpServer } from './classify.js';
import { addUsage, maxUsage, zeroUsage } from './cost.js';
import { promptTier } from './tiers.js';
import type { BilledMessage, ModelUsage, RawUsage, SessionStat, ToolCategory } from './types.js';

/**
 * Transcript parsing — pure, and deliberately free of Node built-ins.
 *
 * This module is imported by BOTH the CLI (which reads text off disk) and the
 * web app (which reads it from a File in the browser), so the two cannot
 * produce different numbers from the same transcript. Importing `node:fs` here
 * would break the browser bundle, which is why the filesystem walker lives in
 * `scan.ts` instead.
 *
 * The bookkeeping below looks fussier than it needs to be and each piece is
 * load-bearing:
 *
 *  - A `tool_result` block names only `tool_use_id`, never the tool. The tool
 *    name lives on the earlier `tool_use` block, so results can only be
 *    attributed by carrying a pending id -> name map across lines.
 *  - Malformed lines are skipped, not thrown on. Transcripts are appended to by
 *    a live process and the final line is routinely a partial write.
 *  - The startup prefix is read from the FIRST turn only. On later turns the
 *    same tokens reappear as cache reads and would be counted repeatedly.
 *  - Every usage row carries the UTC day its turns happened on, and a session
 *    that runs past midnight produces one row per day per model. A row is an
 *    aggregate, so a single timestamp on a row spanning a price change would
 *    bill both sides of the change at one rate; cutting on the day is finer
 *    than any boundary a `YYYY-MM-DD` rate period can express, so no row can
 *    span one. See `rateInForce` in cost.ts.
 *  - Usage is deduplicated by `message.id`. A streamed assistant message is
 *    written to the transcript several times as it grows, and every one of
 *    those lines repeats that message's CUMULATIVE usage. Summing them is not
 *    an approximation, it is a multiplication. Measured 2026-09-03 over 1,884
 *    real transcripts and 413,702 lines: 150,662 usage-bearing lines collapse
 *    to 65,474 messages, inflating input 3.44x, cache writes 2.83x, cache reads
 *    2.23x and output 2.16x, and the priced total 2.43x.
 *  - Every message that carries both an id and a line `uuid` is also emitted on
 *    `billedMessages`, which is the only thing a corpus-level pass can use to
 *    tell a resumed session's copied history from two independent sessions that
 *    happen to share an id. Nothing here acts on it: this file sees one
 *    transcript and cannot know what any other one holds.
 */

/**
 * Typed `unknown` and narrowed by `tokenCount`: a transcript is other people's
 * JSON, and a count can arrive as a string, null, a negative or 1e999.
 */
interface TranscriptUsage {
  input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  output_tokens?: unknown;
  /** Per-TTL split of the cache writes: `ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`. */
  cache_creation?: unknown;
  speed?: string;
}

/**
 * Upper bound for one token count on one message. Far above any real request
 * (context windows are around 1e6) and low enough that sums over a whole corpus
 * stay exact integers and finite.
 */
export const MAX_TOKENS_PER_MESSAGE = 1e9;

/**
 * A usable token count, or 0.
 *
 * Only positive numbers count, and Infinity clamps to the bound. Strings, null, objects, NaN and
 * negatives become 0 rather than being coerced, because a guessed number is
 * worse than a missing one. Fractions are floored and huge values clamped.
 */
export function tokenCount(v: unknown): number {
  if (typeof v !== 'number' || Number.isNaN(v) || v <= 0) return 0;
  return Math.min(Math.floor(v), MAX_TOKENS_PER_MESSAGE);
}

/** The recorded 5m/1h split, or null when the message carries none. */
function cacheSplit(v: unknown): { m5: number; h1: number } | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const has5 = typeof o.ephemeral_5m_input_tokens === 'number';
  const has1 = typeof o.ephemeral_1h_input_tokens === 'number';
  if (!has5 && !has1) return null;
  return { m5: tokenCount(o.ephemeral_5m_input_tokens), h1: tokenCount(o.ephemeral_1h_input_tokens) };
}

interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  tool_use_id?: string;
  content?: unknown;
}

interface TranscriptLine {
  timestamp?: string;
  /**
   * Line-level identifier, minted by whoever wrote the line.
   *
   * Distinct from `message.id`: one streamed message spans several lines and
   * each gets its own `uuid`. It matters here because a resumed session copies
   * its parent's lines forward with this value intact, which is what makes a
   * copy provable across files. Typed as `unknown` and narrowed, like
   * `message.id`, because a transcript is other people's JSON.
   */
  uuid?: unknown;
  message?: {
    id?: unknown;
    model?: string;
    usage?: TranscriptUsage;
    content?: ContentBlock[] | string;
  };
}

/**
 * One assistant message's usage, after its rewrites have been collapsed.
 *
 * Held by reference in both `records` and the id map so a later rewrite raises
 * the same object the totals are eventually summed from.
 */
interface UsageRecord {
  usage: RawUsage;
  /** `message.id`, or null when the record carried none. */
  id: string | null;
  /**
   * The `uuid` of the FIRST line written for this message, or null when that
   * line carried none.
   *
   * Not raised by a later rewrite. A copy that stops earlier than the original
   * still shares the opening line, so the opening line is the stable identity;
   * taking the last would make the same message look different in the file that
   * copied it.
   */
  uuid: string | null;
  /** Null when the line carried no model; such a record still counts as a turn. */
  model: string | null;
  speed: 'standard' | 'fast';
  /**
   * When the message was written, epoch ms, or null when none of its lines
   * carried a parseable timestamp. This is what dates the priced row. An
   * undated record stays undated rather than borrowing a neighbouring line's
   * clock: file order is not evidence of when a turn ran, and an undated row is
   * already priced at the current rate by documented default.
   */
  at: number | null;
}

/**
 * `YYYY-MM-DD` in UTC, or the empty string for an undated record.
 *
 * Built by hand rather than through `toISOString`, which throws on an instant it
 * cannot represent. This value is only ever compared for equality, so a strange
 * timestamp has to produce a stable string rather than an exception.
 *
 * Exported because it defines where one `byModel` row ends and the next begins.
 * A corpus-level pass that subtracts a message from a transcript has to find the
 * row that message was summed into, and re-deriving that boundary in a second
 * place is how the two would eventually disagree about which row to touch.
 */
export function utcDayKey(at: number | null): string {
  if (at === null) return '';
  const d = new Date(at);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${String(d.getUTCFullYear())}-${mm}-${dd}`;
}

// U+0000 as the separator: it cannot occur inside a model id, so the composite
// key is unambiguous. Declared as an escape rather than written as a literal
// byte, which would make this file read as binary to grep and diff tools.
const KEY_SEP = '\u0000';

/**
 * The bucket a record's usage is summed into.
 *
 * The UTC day is part of the key so that a row never spans a rate change. Rate
 * periods start on a `YYYY-MM-DD` boundary in UTC, so a row confined to one day
 * sits wholly inside exactly one period whatever the table says. Without the
 * day, a session running past midnight on the day a price moved would carry one
 * timestamp for turns billed at two different rates, and nothing would fail.
 */
function usageKey(model: string, speed: string, day: string, tier: 'long' | undefined): string {
  return `${model}${KEY_SEP}${speed}${KEY_SEP}${day}${KEY_SEP}${tier ?? ''}`;
}

export interface ParseOptions {
  /** Session identifier — the transcript's basename. */
  id: string;
  /** Project label. Already redacted, or redacted by the caller. */
  project: string;
  /** Subagent transcripts nest deeper than `<project>/<id>.jsonl`. */
  isSubagent: boolean;
  /** Size of the transcript in bytes; the dead-run signal. */
  bytes: number;
  /** Opaque origin, carried through onto the stat. Empty in the browser. */
  file?: string;
}

export function parseTranscript(text: string, opts: ParseOptions): SessionStat {
  const stat: SessionStat = {
    file: opts.file ?? '',
    project: opts.project,
    id: opts.id,
    turns: 0,
    usage: zeroUsage(),
    byModel: [],
    startupPrefix: 0,
    isSubagent: opts.isSubagent,
    toolBytes: {},
    connectorBytes: {},
    connectorCalls: {},
    producedFile: false,
    fileWrites: 0,
    startedAt: null,
    endedAt: null,
    bytes: opts.bytes,
    usageRewrites: 0,
    unidentifiedUsage: 0,
    messageIds: [],
    billedMessages: [],
  };

  const pending: Record<string, string> = Object.create(null) as Record<string, string>;
  const models = new Map<string, ModelUsage>();

  // One entry per billed message, in first-appearance order. `byId` indexes the
  // same objects so a rewrite raises the record it restates. The map is local to
  // this call, which is what scopes deduplication to a single transcript.
  const records: UsageRecord[] = [];
  const byId = new Map<string, UsageRecord>();

  for (const line of text.split('\n')) {
    if (!line) continue;
    let parsed: TranscriptLine;
    try {
      parsed = JSON.parse(line) as TranscriptLine;
    } catch {
      continue;
    }
    // Valid JSON is not always an object (`null`, a number, an array).
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;

    let lineAt: number | null = null;
    if (parsed.timestamp) {
      const ts = Date.parse(parsed.timestamp);
      if (!Number.isNaN(ts)) {
        lineAt = ts;
        if (stat.startedAt === null) stat.startedAt = ts;
        stat.endedAt = ts;
      }
    }

    const content = parsed.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block) continue;
        if (
          block.type === 'tool_use' &&
          typeof block.id === 'string' &&
          typeof block.name === 'string'
        ) {
          pending[block.id] = block.name;
          const server = mcpServer(block.name);
          if (server !== null) {
            stat.connectorCalls[server] = (stat.connectorCalls[server] ?? 0) + 1;
          }
          if (isMutatingTool(block.name)) {
            stat.producedFile = true;
            stat.fileWrites += 1;
          }
        } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const name = pending[block.tool_use_id] ?? 'unknown';
          const size =
            typeof block.content === 'string'
              ? block.content.length
              : JSON.stringify(block.content ?? '').length;
          const category: ToolCategory = classify(name);
          stat.toolBytes[category] = (stat.toolBytes[category] ?? 0) + size;
          // Tracked alongside the category rather than instead of it: a browser
          // tool is an MCP tool, so it belongs to a server here and to `browser`
          // there. The two tables cut the same spend along different lines.
          const resultServer = mcpServer(name);
          if (resultServer !== null) {
            stat.connectorBytes[resultServer] = (stat.connectorBytes[resultServer] ?? 0) + size;
          }
        }
      }
    }

    const u = parsed.message?.usage;
    if (!u) continue;

    const turn: RawUsage = {
      input: tokenCount(u.input_tokens),
      cacheWrite: tokenCount(u.cache_creation_input_tokens),
      cacheRead: tokenCount(u.cache_read_input_tokens),
      output: tokenCount(u.output_tokens),
    };
    // The split is carried when the message recorded one. The total never drops
    // below the parts it is made of. A message with no split keeps the total
    // alone, and cost.ts prices it at the `--cache-ttl` assumption.
    const split = cacheSplit(u.cache_creation);
    if (split !== null) {
      turn.cacheWrite5m = split.m5;
      turn.cacheWrite1h = split.h1;
      turn.cacheWrite = Math.max(turn.cacheWrite, split.m5 + split.h1);
    }

    const rawId = parsed.message?.id;
    const id = typeof rawId === 'string' && rawId.length > 0 ? rawId : null;
    const rawUuid = parsed.uuid;
    const uuid = typeof rawUuid === 'string' && rawUuid.length > 0 ? rawUuid : null;
    const model = parsed.message?.model ?? null;
    const speed: 'standard' | 'fast' = u.speed === 'fast' ? 'fast' : 'standard';

    if (id === null) {
      // Nothing to deduplicate against, so it is its own record. Keeping it is
      // the safe direction: dropping it loses spend that was really billed,
      // while keeping a rewrite that lost its id overstates by one message.
      stat.unidentifiedUsage += 1;
      records.push({ usage: turn, id: null, uuid, model, speed, at: lineAt });
      continue;
    }

    const seen = byId.get(id);
    if (seen === undefined) {
      const record: UsageRecord = { usage: turn, id, uuid, model, speed, at: lineAt };
      byId.set(id, record);
      records.push(record);
      stat.messageIds.push(id);
      continue;
    }

    // A rewrite of a message already recorded. Each rewrite restates that
    // message's running totals, so the billed figure is the MAXIMUM per field:
    // not the sum, which multiplies; not the last line, because the rewrites
    // are cumulative while their arrival order is not guaranteed; and not the
    // first, which is usually a partial write.
    seen.usage = maxUsage(seen.usage, turn);
    // A rewrite can carry fields the first line of the same message did not.
    if (seen.model === null) seen.model = model;
    if (speed === 'fast') seen.speed = 'fast';
    // The message is dated by its EARLIEST line. A rewrite is the same message
    // still being written, so a later rewrite must not push the message's date
    // forward — on the one night a year it matters, that would move a turn onto
    // the wrong side of a rate change.
    if (lineAt !== null && (seen.at === null || lineAt < seen.at)) seen.at = lineAt;
    stat.usageRewrites += 1;
  }

  // Totals are summed from the collapsed records rather than accumulated line
  // by line, so every consumer of `usage`, `byModel` and `turns` sees one entry
  // per billed message. `turns` in particular feeds the startup-prefix re-read
  // count in aggregate.ts, where a rewrite is not a re-read.
  const billed: BilledMessage[] = [];
  for (const record of records) {
    // Only a record that has BOTH an id and a line uuid can be recognised in
    // another transcript. Anything else is invisible to the corpus pass and so
    // is never merged away — the same safe direction the id-less records take.
    if (record.id !== null && record.uuid !== null) {
      billed.push({
        id: record.id,
        uuid: record.uuid,
        // Copied, not aliased: `record.usage` is the object the totals below are
        // summed from, and a corpus-level pass must not be able to reach in and
        // change what this transcript reported.
        usage: { ...record.usage },
        model: record.model,
        speed: record.speed,
        at: record.at,
      });
    }

    stat.usage = addUsage(stat.usage, record.usage);

    if (record.model === null) continue;
    // Decided on the collapsed record: a long-prompt tier prices the whole request,
    // so the request has to cross the threshold, not the sum of a day's requests.
    const tier = promptTier(record.model, record.usage);
    const key = usageKey(record.model, record.speed, utcDayKey(record.at), tier);
    let entry = models.get(key);
    if (!entry) {
      entry = {
        model: record.model,
        speed: record.speed,
        usage: zeroUsage(),
        turns: 0,
        at: record.at,
        ...(tier !== undefined ? { tier } : {}),
      };
      models.set(key, entry);
    }
    entry.usage = addUsage(entry.usage, record.usage);
    entry.turns += 1;
    // Every record in this bucket shares a UTC day, so any of their timestamps
    // resolves to the same rate period. The earliest is kept because it is the
    // one a reader can check against the transcript's own first line.
    if (record.at !== null && (entry.at == null || record.at < entry.at)) entry.at = record.at;
  }

  stat.turns = records.length;

  // The fixed cost paid before the user typed anything, from the FIRST message
  // only — on later turns these same tokens return as cache reads. Taken from
  // the collapsed record, because the first LINE of that message is typically a
  // partial rewrite and reading it understates the prefix.
  const first = records[0];
  if (first !== undefined && !stat.isSubagent) {
    stat.startupPrefix = first.usage.cacheRead + first.usage.cacheWrite + first.usage.input;
  }

  stat.byModel = [...models.values()];
  stat.billedMessages = billed;
  return stat;
}
