import { subUsage } from './cost.js';
import { utcDayKey } from './parse.js';
import type { CodexInherited, ModelUsage, SessionStat } from './types.js';

/**
 * Continued Codex threads, counted once across a corpus. Pure and Node-free.
 *
 * Continuing a Codex thread writes a new rollout whose counter starts at the parent
 * rollout's running total, so the parent's tokens are in both files. The parser
 * reads one file and cannot see that. It splits the inherited part off the first
 * event (`SessionStat.codexThread`), and the correction happens here.
 *
 * WHAT COUNTS AS PROOF. Another rollout with the same session id showed exactly the
 * inherited counter: total, input, cached input, cache writes and output. On
 * 2026-12-14 that held for 8 of the 10 continued rollouts on one machine, including
 * threads continued from the middle of a parent that kept running. The other two had
 * no parent rollout on disk.
 *
 * WHAT IS KEPT. An inherited total nothing matches stays counted, once per distinct
 * counter: those tokens were spent and no other file holds them. Its model, day and
 * request sizes are unknown, so it prices as the continuing rollout's first event at
 * the standard rate, and the report states the amount. Two threads continued from
 * different points of one missing parent still count the shared part twice.
 */
export interface ContinuedMerge {
  stats: SessionStat[];
  /** Inherited totals removed because another rollout already carries them. */
  merged: CodexInherited[];
  /** Inherited totals kept because no rollout in the corpus accounts for them. */
  unmatched: CodexInherited[];
}

/** One inherited total as a priceable row. It is many requests, so it has no tier. */
export function inheritedRow(inherited: CodexInherited): ModelUsage[] {
  const { model, usage, at } = inherited;
  return model === null ? [] : [{ model, speed: 'standard', usage, turns: 0, at }];
}

/** The same rollout without the total it inherited: what this file itself spent. */
export function withoutInherited(stat: SessionStat): SessionStat {
  const inherited = stat.codexThread?.inherited;
  if (stat.codexThread === undefined || inherited === undefined) return stat;
  const { session, readings } = stat.codexThread;
  const day = utcDayKey(inherited.at);
  return {
    ...stat,
    codexThread: { session, readings },
    usage: subUsage(stat.usage, inherited.usage),
    byModel: stat.byModel
      .map((row) =>
        row.model === inherited.model &&
        row.speed === 'standard' &&
        row.tier === undefined &&
        utcDayKey(row.at ?? null) === day
          ? { ...row, usage: subUsage(row.usage, inherited.usage) }
          : row,
      )
      .filter((row) => row.turns > 0),
  };
}

/**
 * Order rollouts by start, then path, so of two sharing one missing parent the same
 * one keeps the inherited total however the corpus was listed.
 */
function byStart(a: SessionStat, b: SessionStat): number {
  const aAt = a.startedAt ?? Number.MAX_SAFE_INTEGER;
  const bAt = b.startedAt ?? Number.MAX_SAFE_INTEGER;
  if (aAt !== bAt) return aAt - bAt;
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
}

export function mergeContinuedThreads(stats: readonly SessionStat[]): ContinuedMerge {
  const merged: CodexInherited[] = [];
  const unmatched: CodexInherited[] = [];
  if (!stats.some((s) => s.codexThread?.inherited !== undefined)) {
    return { stats: [...stats], merged, unmatched };
  }

  const sessions = new Map<string, SessionStat[]>();
  for (const stat of stats) {
    const id = stat.codexThread?.session;
    if (id === undefined || id === '') continue;
    const group = sessions.get(id);
    if (group === undefined) sessions.set(id, [stat]);
    else group.push(stat);
  }
  for (const group of sessions.values()) group.sort(byStart);

  const corrected = stats.map((stat) => {
    const thread = stat.codexThread;
    const inherited = thread?.inherited;
    if (thread === undefined || inherited === undefined) return stat;
    const group = sessions.get(thread.session) ?? [];
    const self = group.indexOf(stat);
    const covered = group.some((other, i) => {
      if (i === self) return false;
      if (other.codexThread?.readings.includes(inherited.counter)) return true;
      return i < self && other.codexThread?.inherited?.counter === inherited.counter;
    });
    (covered ? merged : unmatched).push(inherited);
    return covered ? withoutInherited(stat) : stat;
  });

  return { stats: corrected, merged, unmatched };
}
