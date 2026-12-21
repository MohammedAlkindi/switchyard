import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCheckReport, check, collectCheck } from '../src/commands/check.js';
import { spawn } from '../src/commands/spawn.js';
import { gitAt } from '../src/lib/git.js';
import { commitFile, makeTempRepo, worktreePath } from './helpers.js';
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

describe('fleet check', () => {
  it('flags a file committed by two different agents', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: alice edit');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: bob edit');

    const result = await check({ cwd: repo.root });

    expect(result.agentsChecked).toBe(2);
    // Both agents rewrite the whole two-line fixture: a genuine predicted conflict.
    expect(result.collisions).toEqual([
      { file: 'src.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });

  it('counts uncommitted edits as collision risk', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: alice edit');
    // bob touches the same file but has not committed yet — still a risk.
    writeFileSync(path.join(worktreePath(repo.root, 'bob'), 'src.txt'), 'bob wip\n');

    const result = await check({ cwd: repo.root });
    expect(result.collisions).toEqual([
      { file: 'src.txt', agents: ['alice', 'bob'], verdict: 'uncommitted' },
    ]);
  });

  it('reports no collisions when agents touch disjoint files', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'a.txt', 'a\n', 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), 'b.txt', 'b\n', 'feat: b');

    const result = await check({ cwd: repo.root });
    expect(result.collisions).toEqual([]);
  });

  it('skips the check when fewer than two agents exist', async () => {
    await spawn('alice', { cwd: repo.root });
    const result = await check({ cwd: repo.root });
    expect(result).toEqual({
      collisions: [],
      prediction: 'merge-tree',
      agentsChecked: 1,
      agentFiles: { alice: 0 },
    });
  });

  it('--semantic predicts breaking symbol contract modifications across agents', async () => {
    // Seed base file in repo root
    await commitFile(
      repo.root,
      'service.ts',
      'export function calculate(a: number, b: number): number { return a + b; }\n',
      'feat: add service',
    );
    await commitFile(
      repo.root,
      'consumer.ts',
      'import { calculate } from "./service";\nexport function run() { return calculate(1, 2); }\n',
      'feat: add consumer',
    );

    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });

    // Alice mutates the signature of calculate to take only 1 parameter
    await commitFile(
      worktreePath(repo.root, 'alice'),
      'service.ts',
      'export function calculate(a: number): number { return a * 2; }\n',
      'feat: update calculate signature',
    );

    // Bob modifies consumer.ts still using calculate
    await commitFile(
      worktreePath(repo.root, 'bob'),
      'consumer.ts',
      'import { calculate } from "./service";\nexport function run() { return calculate(5, 10); }\n',
      'feat: update consumer calculation',
    );

    const result = await check({ semantic: true, cwd: repo.root });

    expect(result.semanticHazards).toBeDefined();
    expect(result.semanticHazards!.length).toBeGreaterThan(0);
    const hazard = result.semanticHazards![0]!;
    expect(hazard.symbol).toBe('calculate');
    expect(hazard.type).toBe('breaking_contract_change');
    expect(hazard.providerAgent).toBe('alice');
    expect(hazard.consumerAgent).toBe('bob');

    const report = buildCheckReport(result, { semantic: true, capable: true });
    expect(report).toContain('semantic hazard');
    expect(report).toContain('calculate');
  });

  it('--json prints the result as parseable JSON', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: alice edit');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: bob edit');

    const result = await check({ json: true, cwd: repo.root });

    const printed = JSON.parse(
      vi.mocked(console.log).mock.calls.at(-1)?.[0] as string,
    ) as typeof result;
    expect(printed).toEqual(result);
    expect(printed.collisions).toEqual([
      { file: 'src.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });
});

describe('merge-tree verdicts', () => {
  const EIGHT_LINES = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n';

  it('classifies a same-line overlap as a conflicts collision', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: b');

    const result = await check({ cwd: repo.root });

    expect(result.prediction).toBe('merge-tree');
    expect(result.collisions).toEqual([
      { file: 'src.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
    expect(result.cleanMerges).toEqual([]);
  });

  it('demotes a cleanly merging overlap to cleanMerges (no collision)', async () => {
    await commitFile(repo.root, 'many.txt', EIGHT_LINES, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(
      worktreePath(repo.root, 'alice'),
      'many.txt',
      EIGHT_LINES.replace('l1\n', 'l1 alice\n'),
      'feat: top',
    );
    await commitFile(
      worktreePath(repo.root, 'bob'),
      'many.txt',
      EIGHT_LINES.replace('l8\n', 'l8 bob\n'),
      'feat: bottom',
    );

    const result = await check({ cwd: repo.root });

    expect(result.collisions).toEqual([]);
    expect(result.cleanMerges).toEqual([{ file: 'many.txt', agents: ['alice', 'bob'] }]);
  });

  it('keeps overlaps with uncommitted edits blocking (fail closed)', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: a');
    writeFileSync(path.join(worktreePath(repo.root, 'bob'), 'src.txt'), 'bob uncommitted\n');

    const result = await check({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'src.txt', agents: ['alice', 'bob'], verdict: 'uncommitted' },
    ]);
  });

  it('--files-only restores v0.1 semantics', async () => {
    await commitFile(repo.root, 'many.txt', EIGHT_LINES, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(
      worktreePath(repo.root, 'alice'),
      'many.txt',
      EIGHT_LINES.replace('l1\n', 'l1 alice\n'),
      'feat: top',
    );
    await commitFile(
      worktreePath(repo.root, 'bob'),
      'many.txt',
      EIGHT_LINES.replace('l8\n', 'l8 bob\n'),
      'feat: bottom',
    );

    const result = await check({ filesOnly: true, cwd: repo.root });

    expect(result.prediction).toBe('files');
    expect(result.collisions).toEqual([{ file: 'many.txt', agents: ['alice', 'bob'] }]);
    expect(result.cleanMerges).toBeUndefined();
  });

  it('--lines combines: verdict plus line overlap on the same collision', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: b');

    const result = await check({ lines: true, cwd: repo.root });

    expect(result.prediction).toBe('merge-tree');
    expect(result.collisions).toHaveLength(1);
    const [collision] = result.collisions;
    expect(collision).toMatchObject({ file: 'src.txt', verdict: 'conflicts' });
    expect(collision?.overlap).toBeDefined();
  });
});

// The line-refinement layer owns the `disjoint` bucket, which only exists when
// merge simulation is off — on capable git a cleanly-merging overlap is decided
// by its verdict and lands in `cleanMerges` instead. These tests therefore pin
// the files-only path explicitly; the combined path is covered by the
// '--lines combines' case in 'merge-tree verdicts' above.
describe('fleet check --lines (files-only mode)', () => {
  const numberedLines = (): string[] => Array.from({ length: 12 }, (_, i) => `line${i + 1}`);

  async function seedNumberedFile(): Promise<void> {
    await commitFile(repo.root, 'big.txt', `${numberedLines().join('\n')}\n`, 'feat: fixture');
  }

  function editLine(agent: string, lineNo: number): string {
    const lines = numberedLines();
    lines[lineNo - 1] = `edited by ${agent}`;
    return `${lines.join('\n')}\n`;
  }

  it('treats same-file edits on disjoint lines as non-collisions', async () => {
    await seedNumberedFile();
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'big.txt', editLine('alice', 2), 'feat: alice edit');
    await commitFile(worktreePath(repo.root, 'bob'), 'big.txt', editLine('bob', 10), 'feat: bob edit');

    const result = await check({ lines: true, filesOnly: true, cwd: repo.root });

    expect(result.collisions).toEqual([]);
    expect(result.disjoint).toEqual([{ file: 'big.txt', agents: ['alice', 'bob'] }]);
  });

  it('flags overlapping edits with their line ranges, including uncommitted ones', async () => {
    await seedNumberedFile();
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'big.txt', editLine('alice', 5), 'feat: alice edit');
    // bob's overlapping edit is uncommitted — still measured from the merge base.
    writeFileSync(path.join(worktreePath(repo.root, 'bob'), 'big.txt'), editLine('bob', 5));

    const result = await check({ lines: true, filesOnly: true, cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'big.txt', agents: ['alice', 'bob'], overlap: '5' },
    ]);
    expect(result.disjoint).toEqual([]);
  });

  it('marks files without line info (untracked on both sides) as whole-file', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    writeFileSync(path.join(worktreePath(repo.root, 'alice'), 'new.txt'), 'a\n');
    writeFileSync(path.join(worktreePath(repo.root, 'bob'), 'new.txt'), 'b\n');

    const result = await check({ lines: true, filesOnly: true, cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'new.txt', agents: ['alice', 'bob'], overlap: 'whole-file' },
    ]);
  });
});

describe('collectCheck (pure core)', () => {
  it('returns the same result as check() while writing nothing to stdout', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: alice edit');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: bob edit');

    const printed = await check({ cwd: repo.root });
    vi.mocked(console.log).mockClear();

    const collected = await collectCheck({ cwd: repo.root });

    expect(console.log).not.toHaveBeenCalled();
    expect(collected).toEqual(printed);
  });

  it('stays silent on the fewer-than-two-agents early return', async () => {
    await spawn('alice', { cwd: repo.root });
    vi.mocked(console.log).mockClear();

    const result = await collectCheck({ cwd: repo.root });

    expect(console.log).not.toHaveBeenCalled();
    expect(result.agentsChecked).toBe(1);
    expect(result.collisions).toEqual([]);
  });

  it('stays silent with --lines and --files-only', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\nline2\n', 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'line1\nbob\n', 'feat: b');

    const printed = await check({ lines: true, filesOnly: true, cwd: repo.root });
    vi.mocked(console.log).mockClear();

    const collected = await collectCheck({ lines: true, filesOnly: true, cwd: repo.root });

    expect(console.log).not.toHaveBeenCalled();
    expect(collected).toEqual(printed);
  });
});

describe('buildCheckReport (pure renderer)', () => {
  it('renders the collision table without writing to stdout', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'src.txt', 'alice\n', 'feat: alice edit');
    await commitFile(worktreePath(repo.root, 'bob'), 'src.txt', 'bob\n', 'feat: bob edit');
    const result = await collectCheck({ cwd: repo.root });
    vi.mocked(console.log).mockClear();

    const report = buildCheckReport(result, { capable: true });

    expect(console.log).not.toHaveBeenCalled();
    expect(report).toContain('src.txt');
    expect(report).toContain('will conflict');
  });
});

describe('agentFiles (per-agent touched-file counts)', () => {
  it('counts committed and uncommitted files for a single agent, before the collision early-return', async () => {
    await spawn('alice', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'a.txt', 'a\n', 'feat: a');
    writeFileSync(path.join(worktreePath(repo.root, 'alice'), 'b.txt'), 'b\n');

    const result = await collectCheck({ cwd: repo.root });

    // One agent: no collisions to compute, but the file counts still land.
    expect(result.agentsChecked).toBe(1);
    expect(result.collisions).toEqual([]);
    expect(result.agentFiles).toEqual({ alice: 2 });
  });

  it('is empty for an empty fleet', async () => {
    const result = await collectCheck({ cwd: repo.root });
    expect(result.agentFiles).toEqual({});
  });
});

describe('conflicts a filename match misses (merge-tree mode)', () => {
  const TWENTY = Array.from({ length: 20 }, (_, i) => `${i + 1}`).join('\n') + '\n';
  const line5 = (text: string): string => TWENTY.replace('\n5\n', `\n${text}\n`);
  const alice = (): string => worktreePath(repo.root, 'alice');
  const bob = (): string => worktreePath(repo.root, 'bob');

  async function seedAndSpawn(): Promise<void> {
    await commitFile(repo.root, 'a.txt', TWENTY, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
  }

  async function commitAll(dir: string, message: string): Promise<void> {
    await gitAt(dir).raw(['add', '-A']);
    await gitAt(dir).raw(['commit', '-q', '-m', message]);
  }

  it('reports a conflict in a non-ASCII filename (committed on both sides)', async () => {
    await commitFile(repo.root, 'café.txt', 'base\n', 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(alice(), 'café.txt', 'from-a\n', 'feat: a');
    await commitFile(bob(), 'café.txt', 'from-b\n', 'feat: b');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'café.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });

  it('reports a rename against an edit of the same lines', async () => {
    await seedAndSpawn();
    await gitAt(alice()).raw(['mv', 'a.txt', 'renamed.txt']);
    writeFileSync(path.join(alice(), 'renamed.txt'), line5('A5'));
    await commitAll(alice(), 'feat: rename and edit');
    await commitFile(bob(), 'a.txt', line5('B5'), 'feat: edit');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions.length).toBeGreaterThan(0);
    expect(result.collisions.every((c) => c.verdict === 'conflicts')).toBe(true);
    expect(result.collisions[0]?.agents).toEqual(['alice', 'bob']);
  });

  it('reports a rename/rename conflict', async () => {
    await seedAndSpawn();
    await gitAt(alice()).raw(['mv', 'a.txt', 'x.txt']);
    await commitAll(alice(), 'feat: to x');
    await gitAt(bob()).raw(['mv', 'a.txt', 'y.txt']);
    await commitAll(bob(), 'feat: to y');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions.length).toBeGreaterThan(0);
  });

  it('reports a file against a directory of the same name', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(alice(), 'lib', 'a file\n', 'feat: lib file');
    await commitFile(bob(), 'lib/util.js', 'x\n', 'feat: lib dir');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions.length).toBeGreaterThan(0);
  });

  it('still reports the conflict after an agent base branch is deleted', async () => {
    await commitFile(repo.root, 'a.txt', TWENTY, 'chore: seed');
    await repo.git.raw(['branch', 'feature']);
    await spawn('alice', { cwd: repo.root, from: 'feature' });
    await spawn('bob', { cwd: repo.root });
    await commitFile(alice(), 'a.txt', line5('A5'), 'feat: a');
    await commitFile(bob(), 'a.txt', line5('B5'), 'feat: b');
    await repo.git.raw(['branch', '-D', 'feature']);

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'a.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });

  it('follows an agent that switched branch inside its worktree', async () => {
    await seedAndSpawn();
    await gitAt(alice()).raw(['switch', '-c', 'feature/thing']);
    await commitFile(alice(), 'a.txt', line5('A5'), 'feat: a');
    await commitFile(bob(), 'a.txt', line5('B5'), 'feat: b');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'a.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });

  it('follows an agent that renamed its branch', async () => {
    await seedAndSpawn();
    await commitFile(alice(), 'a.txt', line5('A5'), 'feat: a');
    await gitAt(alice()).raw(['branch', '-m', 'better-name']);
    await commitFile(bob(), 'a.txt', line5('B5'), 'feat: b');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'a.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });

  it('says to sync first when a conflict involves an agent behind its base', async () => {
    await commitFile(repo.root, 'a.txt', TWENTY, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await commitFile(alice(), 'a.txt', line5('A5'), 'feat: a');
    // main moves on after alice started; bob starts from the new main and
    // never touches a.txt, yet the pair simulation names him.
    await commitFile(repo.root, 'a.txt', line5('M5'), 'feat: main');
    await spawn('bob', { cwd: repo.root });
    await commitFile(bob(), 'other.txt', 'x\n', 'feat: unrelated');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'a.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
    expect(result.syncFirst).toEqual([{ agent: 'alice', base: 'main', behind: 1 }]);
    const report = buildCheckReport(result, { capable: true });
    expect(report).toContain('alice is 1 commit behind main');
    expect(report).toContain('fleet sync alice');
  });

  it('gives no sync hint when the agents in a conflict are up to date', async () => {
    await seedAndSpawn();
    await commitFile(alice(), 'a.txt', line5('A5'), 'feat: a');
    await commitFile(bob(), 'a.txt', line5('B5'), 'feat: b');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toHaveLength(1);
    expect(result.syncFirst).toBeUndefined();
    expect(buildCheckReport(result, { capable: true })).not.toContain('fleet sync');
  });

  it('gives no sync hint for an agent that is behind but in no conflict', async () => {
    await seedAndSpawn();
    await commitFile(alice(), 'b.txt', 'a\n', 'feat: a');
    await commitFile(repo.root, 'c.txt', 'main\n', 'feat: main');
    await commitFile(bob(), 'd.txt', 'b\n', 'feat: b');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([]);
    expect(result.syncFirst).toBeUndefined();
  });

  it('reports a conflict carried in by a different base branch', async () => {
    await commitFile(repo.root, 'a.txt', TWENTY, 'chore: seed');
    await repo.git.raw(['switch', '-c', 'dev']);
    await commitFile(repo.root, 'a.txt', line5('dev5'), 'feat: dev');
    await repo.git.raw(['switch', 'main']);
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root, from: 'dev' });
    await commitFile(alice(), 'a.txt', line5('A5'), 'feat: a');
    await commitFile(bob(), 'other.txt', 'x\n', 'feat: unrelated');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'a.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });
});

describe('fleet check --lines --files-only: diff parsing', () => {
  const TWENTY = Array.from({ length: 20 }, (_, i) => `${i + 1}`).join('\n') + '\n';
  const edit = (pairs: Record<number, string>): string =>
    TWENTY.split('\n')
      .map((l, i) => pairs[i + 1] ?? l)
      .join('\n');

  async function both(file: string, a: string, b: string): Promise<void> {
    await commitFile(repo.root, file, TWENTY, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), file, a, 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), file, b, 'feat: b');
  }

  it('ignores diff.mnemonicPrefix in the user config', async () => {
    await both('a.txt', edit({ 5: 'A5' }), edit({ 5: 'B5' }));
    await repo.git.addConfig('diff.mnemonicPrefix', 'true');

    const result = await collectCheck({ cwd: repo.root, lines: true, filesOnly: true });

    expect(result.collisions.map((c) => c.file)).toEqual(['a.txt']);
  });

  it('does not read an added line starting with "++" as a file header', async () => {
    await both('a.txt', edit({ 2: '++ counter', 15: 'A15' }), edit({ 15: 'B15' }));

    const result = await collectCheck({ cwd: repo.root, lines: true, filesOnly: true });

    expect(result.collisions.map((c) => c.file)).toEqual(['a.txt']);
  });
});

describe('names that differ only in case', () => {
  it('reports a collision where the filesystem folds case', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'Notes.txt', 'from-a\n', 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), 'notes.txt', 'from-b\n', 'feat: b');
    await repo.git.addConfig('core.ignoreCase', 'true');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'Notes.txt / notes.txt', agents: ['alice', 'bob'], verdict: 'conflicts' },
    ]);
  });

  it('does not on a case-sensitive repository', async () => {
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'Notes.txt', 'from-a\n', 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), 'notes.txt', 'from-b\n', 'feat: b');
    await repo.git.addConfig('core.ignoreCase', 'false');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([]);
  });
});

describe('changed-file names git would quote or split', () => {
  const TWENTY = Array.from({ length: 20 }, (_, i) => `${i + 1}`).join('\n') + '\n';
  const edit = (pairs: Record<number, string>): string =>
    TWENTY.split('\n')
      .map((l, i) => pairs[i + 1] ?? l)
      .join('\n');

  async function both(file: string, a: string, b: string): Promise<void> {
    await commitFile(repo.root, file, TWENTY, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), file, a, 'feat: a');
    await commitFile(worktreePath(repo.root, 'bob'), file, b, 'feat: b');
  }

  it('flags a non-ASCII file committed by one agent and edited, uncommitted, by another', async () => {
    await commitFile(repo.root, 'café.txt', 'base\n', 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await commitFile(worktreePath(repo.root, 'alice'), 'café.txt', 'from-a\n', 'feat: a');
    writeFileSync(path.join(worktreePath(repo.root, 'bob'), 'café.txt'), 'from-b\n');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions).toEqual([
      { file: 'café.txt', agents: ['alice', 'bob'], verdict: 'uncommitted' },
    ]);
  });

  it('--files-only names a shared non-ASCII file as git wrote it, unquoted', async () => {
    await both('café.txt', 'from-a\n', 'from-b\n');

    const result = await collectCheck({ cwd: repo.root, filesOnly: true });

    expect(result.collisions).toEqual([{ file: 'café.txt', agents: ['alice', 'bob'] }]);
  });

  it('flags an uncommitted rename against a committed edit of the old name', async () => {
    await commitFile(repo.root, 'a.txt', TWENTY, 'chore: seed');
    await spawn('alice', { cwd: repo.root });
    await spawn('bob', { cwd: repo.root });
    await gitAt(worktreePath(repo.root, 'alice')).raw(['mv', 'a.txt', 'renamed.txt']);
    await commitFile(worktreePath(repo.root, 'bob'), 'a.txt', edit({ 5: 'B5' }), 'feat: b');

    const result = await collectCheck({ cwd: repo.root });

    expect(result.collisions.map((c) => c.file)).toContain('a.txt');
  });

  it('matches same-line edits in a non-ASCII filename', async () => {
    await both('café.txt', edit({ 5: 'A5' }), edit({ 5: 'B5' }));

    const result = await collectCheck({ cwd: repo.root, lines: true, filesOnly: true });

    expect(result.collisions.map((c) => c.file)).toEqual(['café.txt']);
  });
});
