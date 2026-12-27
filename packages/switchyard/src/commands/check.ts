import { existsSync } from 'node:fs';
import type { SimpleGit } from 'simple-git';
import { dim, fail, ok, plural, table, warn } from '../lib/format.js';
import {
  aheadBehind,
  branchExists,
  branchOid,
  branchRef,
  changedFilesVsBase,
  getMainRepoRoot,
  gitAt,
  OUTSIDE_SUBMODULES,
  supportsMergeTree,
  uncommittedFiles,
} from '../lib/git.js';
import { readWorktreeHead } from '../lib/head.js';
import { unmanagedWorktrees } from '../lib/worktrees.js';
import { formatRanges, parseUnifiedDiff, rangesOverlap } from '../lib/lines.js';
import type { FileRanges } from '../lib/lines.js';
import { predictMergeConflicts } from '../lib/mergetree.js';
import { PRECISE_SEMANTIC, predictSemanticConflicts } from '../lib/semantic.js';
import type { SemanticHazard } from '../lib/semantic.js';
import { readState, worktreeAbsPath } from '../lib/state.js';
import type { AgentRecord } from '../lib/state.js';

export interface CheckOptions {
  /** Print machine-readable JSON instead of the table. */
  json?: boolean;
  /**
   * Line-level refinement: only count files where the agents' edited line
   * ranges actually overlap; report disjoint same-file edits separately.
   */
  lines?: boolean;
  /**
   * AST-level semantic hazard prediction: detect breaking contract mutations
   * or deleted exports across agents.
   */
  semantic?: boolean;
  /** Skip merge simulation entirely; flag any shared file (v0.1 behavior). */
  filesOnly?: boolean;
  cwd?: string;
}

export interface Collision {
  file: string;
  agents: string[];
  /**
   * --lines only: overlapping line ranges in merge-base coordinates, or
   * 'whole-file' when line info is unknowable (binary/untracked files, …).
   */
  overlap?: string;
  /** merge-tree mode only: why this shared file is still a collision. */
  verdict?: 'conflicts' | 'uncommitted';
}

/** An agent to catch up before trusting a conflict it is named in. */
export interface SyncFirst {
  agent: string;
  base: string;
  /** Commits on the base branch that the agent's work does not have. */
  behind: number;
}

export interface CheckResult {
  collisions: Collision[];
  /** --lines only: multi-agent files whose edits touch disjoint lines. */
  disjoint?: Collision[];
  /** merge-tree mode only: shared files whose committed changes auto-merge. */
  cleanMerges?: Collision[];
  /** --semantic only: breaking contract mutations or deleted exports across agents. */
  semanticHazards?: SemanticHazard[];
  /** Which detection semantics ran. */
  prediction: 'merge-tree' | 'files';
  agentsChecked: number;
  /**
   * Files each agent touched (committed vs base plus uncommitted), by name —
   * the raw material the collision cross-reference is computed from. Present
   * for any fleet size, including a single agent with nothing to collide with.
   */
  agentFiles: Record<string, number>;
  /**
   * Linked worktrees fleet did not create (by hand, another agent tool). They
   * are not in .fleet/state.json, so nothing here compared them. Present only
   * when there are some.
   */
  uncheckedWorktrees?: string[];
  /**
   * merge-tree mode only: agents named in a `conflicts` collision whose work is
   * behind their base branch. Each pair is merged from the commit where the two
   * branches split, so when the base moved after one agent started, that
   * agent's conflict with the new base commits is reported against any agent
   * that started later. Syncing it first tells the two apart. Present only
   * when there are some.
   */
  syncFirst?: SyncFirst[];
}

/**
 * Compute the collision report without printing anything. Mirrors
 * `collectListings` in list.ts: callers that need the data rather than the
 * rendering — `--json`, and any transport where stdout is not free-form — use
 * this instead of `check()`.
 */
export async function collectCheck(options: CheckOptions = {}): Promise<CheckResult> {
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd());
  const git = gitAt(repoRoot);
  const state = readState(repoRoot);
  const agents = Object.values(state.agents).sort((a, b) => a.name.localeCompare(b.name));
  const capable = await supportsMergeTree(git);
  const useMergeTree = capable && !(options.filesOnly ?? false);
  const prediction: 'merge-tree' | 'files' = useMergeTree ? 'merge-tree' : 'files';

  const agentsByFile = new Map<string, string[]>();
  // --lines only: file -> agent -> edited ranges (merge-base coordinates).
  const rangesByFile = new Map<string, Map<string, FileRanges>>();

  // merge-tree mode: simulation can't see uncommitted work, and can't run at
  // all when a branch is missing — both fail closed rather than silently clean.
  const uncommittedByAgent = new Map<string, Set<string>>();
  const unsimulatable = new Set<string>();
  // Agents whose base branch is gone: their file list is diffed against the
  // current branch instead, so shared files fail closed.
  const baseMissing = new Set<string>();
  // The commit each agent's work is on: its branch, or the worktree HEAD
  // when the agent switched or renamed branches inside its worktree.
  const refByAgent = new Map<string, string>();
  const agentFiles: Record<string, number> = {};
  // Line ranges exist to intersect agents against each other; with fewer than
  // two there is nothing to intersect, so skip the diff parsing.
  const needRanges = (options.lines ?? false) && agents.length >= 2;

  for (const record of agents) {
    const files = new Set<string>();
    const uncommitted = new Set<string>();
    const abs = worktreeAbsPath(repoRoot, record);
    const ref = await agentRef(git, record, abs);
    if (ref) {
      refByAgent.set(record.name, ref);
      let base = branchRef(record.baseBranch);
      if (!(await branchExists(git, record.baseBranch))) {
        baseMissing.add(record.name);
        base = 'HEAD';
      }
      for (const f of await changedFilesVsBase(git, base, ref)) files.add(f);
    } else {
      unsimulatable.add(record.name);
    }
    if (existsSync(abs)) {
      for (const f of await uncommittedFiles(abs)) {
        for (const p of f.from ? [f.path, f.from] : [f.path]) {
          files.add(p);
          uncommitted.add(p);
        }
      }
    }
    agentFiles[record.name] = files.size;
    uncommittedByAgent.set(record.name, uncommitted);
    for (const file of files) {
      const touchers = agentsByFile.get(file) ?? [];
      touchers.push(record.name);
      agentsByFile.set(file, touchers);
    }
    if (needRanges) {
      const ranges = await collectAgentRanges(git, repoRoot, record, files, ref);
      for (const [file, fileRanges] of ranges) {
        const perAgent = rangesByFile.get(file) ?? new Map<string, FileRanges>();
        perAgent.set(record.name, fileRanges);
        rangesByFile.set(file, perAgent);
      }
    }
  }

  const unchecked = await unmanagedWorktrees(repoRoot, state);

  if (agents.length < 2) {
    const result: CheckResult = {
      collisions: [],
      prediction,
      agentsChecked: agents.length,
      agentFiles,
    };
    if (options.lines) result.disjoint = [];
    if (unchecked.length > 0) result.uncheckedWorktrees = unchecked;
    return result;
  }

  const multiAgent = [...agentsByFile.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([file, names]) => ({ file, agents: [...names].sort() }))
    .sort((a, b) => a.file.localeCompare(b.file));

  // Merge simulation: every unordered pair of agents gets a real in-memory
  // three-way merge, whether or not their changed-file lists share a name.
  // Renames, file/directory clashes and different base branches conflict
  // without a shared name, so whatever git reports is a collision. Each shared
  // file inherits the strongest verdict (conflicts > uncommitted > clean).
  let working: Collision[] = multiAgent;
  let cleanMerges: Collision[] | undefined;
  if (useMergeTree) {
    const conflictedBy = new Map<string, Set<string>>();
    for (let i = 0; i < agents.length; i += 1) {
      for (let j = i + 1; j < agents.length; j += 1) {
        const a = agents[i];
        const b = agents[j];
        const refA = a && refByAgent.get(a.name);
        const refB = b && refByAgent.get(b.name);
        if (!a || !b || !refA || !refB) continue;
        const res = await predictMergeConflicts(git, refA, refB);
        for (const f of res.conflictedFiles) {
          const names = conflictedBy.get(f) ?? new Set<string>();
          names.add(a.name).add(b.name);
          conflictedBy.set(f, names);
        }
      }
    }
    const verdicted: Collision[] = [];
    cleanMerges = [];
    for (const c of multiAgent) {
      const conflictAgents = conflictedBy.get(c.file);
      if (conflictAgents) {
        const names = [...new Set([...c.agents, ...conflictAgents])].sort();
        verdicted.push({ file: c.file, agents: names, verdict: 'conflicts' });
      } else if (
        c.agents.some(
          (n) => unsimulatable.has(n) || baseMissing.has(n) || uncommittedByAgent.get(n)?.has(c.file),
        )
      ) {
        // Simulation can't see uncommitted work or missing branches: fail closed.
        verdicted.push({ ...c, verdict: 'uncommitted' });
      } else {
        cleanMerges.push(c);
      }
    }
    const listed = new Set(multiAgent.map((c) => c.file));
    for (const [file, names] of conflictedBy) {
      if (!listed.has(file)) verdicted.push({ file, agents: [...names].sort(), verdict: 'conflicts' });
    }
    verdicted.sort((a, b) => a.file.localeCompare(b.file));
    working = verdicted;
  }

  // An agent named in a simulated conflict may only be behind its base: the
  // pair was merged from where the two branches split, not from the base now.
  const syncFirst: SyncFirst[] = [];
  if (useMergeTree) {
    const named = new Set(working.filter((c) => c.verdict === 'conflicts').flatMap((c) => c.agents));
    for (const record of agents) {
      const ref = refByAgent.get(record.name);
      if (!named.has(record.name) || !ref || baseMissing.has(record.name)) continue;
      const { behind } = await aheadBehind(git, branchRef(record.baseBranch), ref);
      if (behind > 0) syncFirst.push({ agent: record.name, base: record.baseBranch, behind });
    }
  }

  /** Overlapping edited ranges for one file, or undefined when disjoint. */
  const lineOverlap = (file: string, names: string[]): string | undefined => {
    const perAgent = rangesByFile.get(file);
    // An agent with no parsed ranges has no net change vs merge-base.
    const entries = names.map((n) => perAgent?.get(n) ?? []);
    const overlap = rangesOverlap(entries);
    if (overlap === 'whole') return 'whole-file';
    return overlap.length > 0 ? formatRanges(overlap) : undefined;
  };

  let collisions: Collision[];
  let disjoint: Collision[] | undefined;
  if (options.lines) {
    if (useMergeTree) {
      // Verdict decides collision-ness; lines are extra context on each row.
      collisions = working.map((c) => ({ ...c, overlap: lineOverlap(c.file, c.agents) ?? '' }));
    } else {
      collisions = [];
      disjoint = [];
      for (const { file, agents: names } of working) {
        const overlap = lineOverlap(file, names);
        if (overlap !== undefined) {
          collisions.push({ file, agents: names, overlap });
        } else {
          disjoint.push({ file, agents: names });
        }
      }
    }
  } else {
    collisions = working;
  }
  if (await ignoresCase(git)) {
    for (const { file, agents: names } of caseCollisions(agentsByFile)) {
      const c: Collision = { file, agents: names };
      if (useMergeTree) c.verdict = 'conflicts';
      if (options.lines) c.overlap = 'whole-file';
      collisions.push(c);
    }
  }

  let semanticHazards: SemanticHazard[] | undefined;
  if (options.semantic && agents.length >= 2) {
    semanticHazards = [];
    for (let i = 0; i < agents.length; i += 1) {
      for (let j = i + 1; j < agents.length; j += 1) {
        const a = agents[i];
        const b = agents[j];
        if (!a || !b || unsimulatable.has(a.name) || unsimulatable.has(b.name)) continue;
        const res = await predictSemanticConflicts(
          git,
          { name: a.name, branch: branchRef(a.branch) },
          { name: b.name, branch: branchRef(b.branch) },
          PRECISE_SEMANTIC,
          { cwd: repoRoot },
        );
        if (res.hasHazards) {
          semanticHazards.push(...res.hazards);
        }
      }
    }
  }

  const result: CheckResult = { collisions, prediction, agentsChecked: agents.length, agentFiles };
  if (disjoint !== undefined) result.disjoint = disjoint;
  if (cleanMerges !== undefined) result.cleanMerges = cleanMerges;
  if (semanticHazards !== undefined) result.semanticHazards = semanticHazards;
  if (unchecked.length > 0) result.uncheckedWorktrees = unchecked;
  if (syncFirst.length > 0) result.syncFirst = syncFirst;
  return result;
}

/**
 * Render a check result as the `fleet check` human report. `capable` reports
 * whether the installed git supports merge-tree at all, which only affects the
 * hint text — it is not part of `CheckResult`, so the JSON shape is unchanged.
 */
export function buildCheckReport(
  result: CheckResult,
  opts: { lines?: boolean; semantic?: boolean; capable: boolean },
): string {
  const { collisions, disjoint, cleanMerges, semanticHazards, prediction, agentsChecked } = result;
  const useMergeTree = prediction === 'merge-tree';

  const unchecked = result.uncheckedWorktrees ?? [];
  const uncheckedNote = (): string[] =>
    unchecked.length === 0
      ? []
      : [
          warn(
            `${plural(unchecked.length, 'worktree fleet did not create was', 'worktrees fleet did not create were')} not checked:`,
          ),
          ...unchecked.map((p) => warn(`  ${p}`)),
        ];

  if (agentsChecked < 2) {
    return [
      `Nothing to check: ${plural(agentsChecked, 'active agent')} ` +
        '(collisions need at least 2).',
      ...uncheckedNote(),
    ].join('\n');
  }

  const out: string[] = [];
  if (collisions.length === 0) {
    out.push(ok(`No collisions across ${agentsChecked} agents.`));
  } else {
    out.push(fail(`${plural(collisions.length, 'collision risk')} detected:`));
    const headers = ['FILE', 'AGENTS'];
    if (opts.lines) headers.push('LINES');
    if (useMergeTree) headers.push('VERDICT');
    out.push(
      table(
        headers,
        collisions.map((c) => {
          const row = [c.file, c.agents.join(', ')];
          if (opts.lines) row.push(c.overlap ?? '');
          if (useMergeTree) {
            row.push(c.verdict === 'conflicts' ? 'will conflict' : 'uncommitted edits');
          }
          return row;
        }),
      ),
    );
    out.push(
      dim(
        useMergeTree
          ? "Verdicts from git merge-tree simulation of each agent pair's committed work; uncommitted edits can't be simulated and stay blocking."
          : opts.lines
            ? 'Line ranges are relative to the merge base — exact when the agents share a base, a heuristic otherwise.'
            : 'These files are touched by more than one agent (committed or uncommitted). ' +
              'Coordinate before merging.' +
              (opts.capable ? '' : ' (file-level only: git < 2.38 lacks merge-tree)'),
      ),
    );
    for (const s of result.syncFirst ?? []) {
      out.push(
        warn(
          `${s.agent} is ${plural(s.behind, 'commit')} behind ${s.base}: its conflicts above may come ` +
            `from ${s.base}, not another agent. Sync first: fleet sync ${s.agent}, then fleet check again.`,
        ),
      );
    }
  }
  if (cleanMerges && cleanMerges.length > 0) {
    out.push(
      dim(
        `${plural(cleanMerges.length, 'shared file')} whose committed changes merge cleanly (not counted):`,
      ),
    );
    for (const c of cleanMerges) out.push(dim(`  ${c.file} (${c.agents.join(', ')})`));
  }
  if (disjoint && disjoint.length > 0) {
    out.push(
      dim(
        `${plural(disjoint.length, 'shared file')} with disjoint line edits (not counted as collisions):`,
      ),
    );
    for (const d of disjoint) {
      out.push(dim(`  ${d.file} (${d.agents.join(', ')})`));
    }
  }

  if (semanticHazards && semanticHazards.length > 0) {
    out.push('');
    out.push(fail(`${plural(semanticHazards.length, 'semantic hazard')} detected:`));
    out.push(
      table(
        ['TYPE', 'SYMBOL', 'PROVIDER', 'CONSUMER'],
        semanticHazards.map((h) => [
          h.type,
          h.symbol,
          `${h.providerAgent} (${h.providerFile})`,
          `${h.consumerAgent} (${h.consumerFile})`,
        ]),
      ),
    );
    for (const h of semanticHazards) {
      out.push(dim(`  - ${h.details}`));
    }
  }

  out.push(...uncheckedNote());
  return out.join('\n');
}

/**
 * Cross-reference every agent branch's changed files (committed vs base, plus
 * uncommitted edits in the worktree) and flag files touched by more than one
 * agent — the collision risks to resolve before anyone merges.
 */
export async function check(options: CheckOptions = {}): Promise<CheckResult> {
  const repoRoot = await getMainRepoRoot(options.cwd ?? process.cwd());
  const result = await collectCheck({ ...options, cwd: repoRoot });

  if (options.json ?? false) {
    console.log(JSON.stringify(result, null, 2));
    return result;
  }

  const capable = await supportsMergeTree(gitAt(repoRoot));
  console.log(buildCheckReport(result, { lines: options.lines, semantic: options.semantic, capable }));
  return result;
}

/**
 * Edited line ranges for every file an agent touched, in merge-base
 * coordinates: one `git diff -U0 <merge-base>` run inside the worktree covers
 * committed and uncommitted work at once; untracked files (and anything else
 * whose lines can't be resolved) are marked 'whole'.
 */
async function collectAgentRanges(
  git: SimpleGit,
  repoRoot: string,
  record: AgentRecord,
  files: Set<string>,
  ref: string | null,
): Promise<Map<string, FileRanges>> {
  const abs = worktreeAbsPath(repoRoot, record);
  const worktreeExists = existsSync(abs);

  if (!ref || !(await branchExists(git, record.baseBranch))) {
    // No merge base to anchor line numbers to — fall back to whole-file.
    return new Map([...files].map((f) => [f, 'whole' as const]));
  }

  const mergeBase = (await git.raw(['merge-base', branchRef(record.baseBranch), ref])).trim();
  // Pin the a/ b/ prefixes the parser expects: diff.mnemonicPrefix or
  // diff.noprefix in the user's config would otherwise change them.
  // core.quotePath=false keeps non-ASCII names in the headers as written.
  const diffArgs = ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'];
  const diffText = worktreeExists
    ? await gitAt(abs).raw([...diffArgs, OUTSIDE_SUBMODULES, mergeBase])
    : await git.raw([...diffArgs, mergeBase, ref]);
  const ranges = parseUnifiedDiff(diffText);

  if (worktreeExists) {
    for (const f of await uncommittedFiles(abs)) {
      // Untracked files never appear in `git diff`; both agents adding the
      // same new file is a real collision, so mark them whole-file.
      if (f.status === '??') ranges.set(f.path, 'whole');
    }
  }
  return ranges;
}

/**
 * The commit an agent's work is on. Normally its branch; but an agent runs its
 * own git, and may have switched or renamed branches, or committed on a
 * detached HEAD. Then the worktree HEAD holds the work and the recorded branch
 * would hide it. Null when neither resolves.
 */
async function agentRef(git: SimpleGit, record: AgentRecord, abs: string): Promise<string | null> {
  const tip = await branchOid(git, record.branch);
  const head = await readWorktreeHead(abs);
  if (head && head.branch !== record.branch) {
    const moved = head.branch !== null || head.unreachable > 0 || !tip;
    if (moved) return head.oid;
  }
  return tip ? branchRef(record.branch) : null;
}

/** True when git treats this checkout's filesystem as case-insensitive (Windows, default macOS). */
async function ignoresCase(git: SimpleGit): Promise<boolean> {
  try {
    const out = await git.raw(['config', '--type=bool', '--get', 'core.ignoreCase']);
    return out.trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Files whose names differ only in case, touched by different agents. git
 * tracks both and merges them without conflict, but a case-insensitive disk
 * holds one: the second merge overwrites the first agent's file on checkout.
 */
function caseCollisions(agentsByFile: Map<string, string[]>): { file: string; agents: string[] }[] {
  const groups = new Map<string, Map<string, string[]>>();
  for (const [file, names] of agentsByFile) {
    const key = file.toLowerCase();
    const spellings = groups.get(key) ?? new Map<string, string[]>();
    spellings.set(file, names);
    groups.set(key, spellings);
  }
  const out: { file: string; agents: string[] }[] = [];
  for (const spellings of groups.values()) {
    if (spellings.size < 2) continue;
    const agents = [...new Set([...spellings.values()].flat())].sort();
    if (agents.length < 2) continue;
    out.push({ file: [...spellings.keys()].sort().join(' / '), agents });
  }
  return out;
}
