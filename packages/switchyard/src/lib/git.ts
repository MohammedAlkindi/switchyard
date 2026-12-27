import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { devNull, homedir } from 'node:os';
import path from 'node:path';
import { simpleGit } from 'simple-git';
import type { SimpleGit, StatusResult } from 'simple-git';
import { FleetError } from './errors.js';
import { visible } from './format.js';
import { unlinkDirectoryLinks } from './links.js';
import { programPath } from './proc.js';
import { assertNotLink } from './safefs.js';
import { commonGitDir, sameRealPath } from './state.js';
import { readTrustEntry } from './truststore.js';

/**
 * Config forced onto every git command fleet runs.
 *
 * Linked worktrees share the main repository's `.git/config` and hooks
 * directory, so any process in any agent worktree can write them. Without
 * this, a planted `core.fsmonitor` command runs on the operator's next
 * `fleet list`, and a planted hook runs on `fleet sync` or `fleet merge`.
 * Command-scope config wins over every file, so these values hold whatever
 * the repository says.
 *
 * Replace refs are ignored. `git replace` gives a commit other parents or
 * other files under the same ID, for every worktree at once, so work that was
 * never merged could look merged, and a merge could land files the agent did
 * not commit. `git merge-tree` reads this key only from Git 2.41 on, so
 * `predictMergeConflicts` repeats it on the command line. The older graft file
 * has no such switch: `assertRepoTrusted` refuses it.
 *
 * Submodules are left alone. Git enters one by running itself again inside it,
 * with that repository's own config, which `assertRepoTrusted` never lists,
 * and an agent can make any folder in its worktree a submodule. `git status`
 * and `git diff` on a worktree need an option as well: see `workTreeStatus`.
 *
 * `fleet pr` pushes one branch. `push.followTags` would send the tags an agent
 * put on it as well, and on many remotes a tag starts a release.
 *
 * Hooks are off for fleet's own git calls. An operator who wants their hooks
 * to run sets FLEET_GIT_HOOKS=1 in their own environment, which no repository
 * file can do for them, and approves the hook files with `fleet trust`
 * (`assertRepoTrusted` refuses until then).
 *
 * Only keys with a fixed name can be pinned this way. Filter drivers, merge
 * drivers and the rest have open-ended names, so `assertRepoTrusted` stops
 * fleet before git runs with them instead.
 */
export function hardenedGitConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  const config = [
    'core.fsmonitor=false',
    'core.useReplaceRefs=false',
    'submodule.recurse=false',
    'push.recurseSubmodules=no',
    'push.followTags=false',
    // An empty value clears push options an agent set, so `fleet pr` sends none
    // to the remote's hooks.
    'push.pushOption=',
    'diff.submodule=short',
  ];
  if (env['FLEET_GIT_HOOKS'] !== '1') config.push(`core.hooksPath=${devNull}`);
  return config;
}

/**
 * The same overrides as environment variables, for child processes that run
 * git themselves (`gh`).
 */
export function hardenedGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const entries = hardenedGitConfig(env);
  const base = Number.parseInt(env['GIT_CONFIG_COUNT'] ?? '0', 10);
  const start = Number.isInteger(base) && base > 0 ? base : 0;
  const out: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(start + entries.length) };
  entries.forEach((entry, i) => {
    const eq = entry.indexOf('=');
    out[`GIT_CONFIG_KEY_${start + i}`] = entry.slice(0, eq);
    out[`GIT_CONFIG_VALUE_${start + i}`] = entry.slice(eq + 1);
  });
  return out;
}

/** What to start for git: its full path on Windows, `git` elsewhere (see `programPath`). */
export function gitProgram(): string {
  const program = programPath('git');
  if (program === null) throw new FleetError('git is not installed or not on PATH.');
  return program;
}

/**
 * A simple-git handle with the hardened config applied. Use this, never
 * `simpleGit()`. `input` is what its commands read from stdin.
 */
export function gitAt(dir?: string, input?: string): SimpleGit {
  const config = hardenedGitConfig();
  return simpleGit({
    ...(dir === undefined ? {} : { baseDir: dir }),
    ...(input === undefined ? {} : { input: () => input }),
    binary: gitProgram(),
    config,
    // simple-git warns on stderr about a config key it does not know.
    allowConfig: config.map((entry) => entry.slice(0, entry.indexOf('='))),
    // simple-git refuses these keys by default because they can run code. We
    // set them only to the inert values above. It also refuses a path to git
    // with parentheses or accents in it, as in `Program Files (x86)`; ours
    // comes from PATH, never from a repository.
    unsafe: {
      allowUnsafeFsMonitor: true,
      allowUnsafeHooksPath: true,
      allowUnsafeCustomBinary: true,
    },
  });
}

/**
 * Resolve the root of the *main* repository from any directory inside it —
 * including from inside a linked worktree, so every `fleet` command works when
 * run from `.fleet/worktrees/<agent>/`.
 *
 * Every command starts here, so this is also where fleet refuses to go on
 * while the repository's git config can run commands, or redirect git, and
 * nobody approved it.
 */
export interface RepoRootOptions {
  /**
   * Skip the check that stops on unapproved repository config. Only for the
   * commands that report or approve it (`fleet doctor`, `fleet trust`) and for
   * callers that run no further git command.
   */
  skipTrustCheck?: boolean;
}

export async function getMainRepoRoot(cwd: string, options: RepoRootOptions = {}): Promise<string> {
  const root = await resolveMainRepoRoot(cwd);
  if (!options.skipTrustCheck) await assertRepoTrusted(root);
  return root;
}

async function resolveMainRepoRoot(cwd: string): Promise<string> {
  let out: string;
  try {
    out = await gitAt(cwd).raw([
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
    ]);
  } catch (err) {
    if (err instanceof FleetError) throw err; // no git on PATH
    throw new FleetError(
      `Not inside a git repository: ${cwd}\n` +
        'Switchyard manages worktrees of an existing repository. ' +
        '`cd` into one (or run `git init`) and try again.',
    );
  }
  const [toplevel, commonDir] = out
    .trim()
    .split('\n')
    .map((line) => line.trim());
  if (!toplevel) {
    throw new FleetError(`Could not resolve the repository root from ${cwd}.`);
  }
  // In a linked worktree, --show-toplevel is the worktree itself; the main
  // repo root is the parent of the shared .git directory.
  if (commonDir && path.basename(commonDir) === '.git') {
    return path.resolve(path.dirname(commonDir));
  }
  return path.resolve(toplevel);
}

/** How a repository config key that can run a command stands with fleet. */
export type ConfigEffect =
  /** Fleet's git calls would honour it, so fleet stops until it is approved. */
  | 'blocking'
  /** Fleet forces its own value on every call (see `hardenedGitConfig`). */
  | 'overridden'
  /** No git command fleet runs reads it. Plain `git` here still does. */
  | 'unused';

export interface ExecutionConfigEntry {
  key: string;
  value: string;
  scope: 'local' | 'worktree';
  effect: ConfigEffect;
}

/**
 * Repository config keys that make git run a command, load more config, or
 * send files or traffic somewhere else. Subsection names are matched loosely
 * on purpose. This is a list of known keys, not a proof that no other key can
 * do harm; git grows new ones.
 */
const BLOCKING_CONFIG_KEYS: RegExp[] = [
  /^core\.(sshcommand|askpass|gitproxy|alternaterefscommand|editor)$/,
  // Where git writes the files of the main checkout. See `isOwnWorktree`.
  /^core\.worktree$/,
  // Git for Windows drops the variables named here before it starts another
  // program. `hardenedGitConfig` reaches git's own child processes in one.
  /^core\.unsetenvvars$/,
  // `git merge` can start `git gc`, which reads these.
  /^gc\.(recentobjectshook|repackfilterto)$/,
  // Hooks defined in config, from Git 2.54 on. Git does not say that
  // `core.hooksPath` turns them off.
  /^hook\..+\.command$/,
  /^sequence\.editor$/,
  /^diff\.external$/,
  /^diff\..+\.(textconv|command)$/,
  /^filter\..+\.(clean|smudge|process)$/,
  /^merge\..+\.driver$/,
  /^credential\.(.+\.)?helper$/,
  /^gpg\.(.+\.)?program$/,
  /^gpg\.ssh\.defaultkeycommand$/,
  /^include\.path$/,
  /^includeif\..+\.path$/,
  /^remote\..+\.(receivepack|uploadpack|vcs|proxy)$/,
  // Together these can put another server between `fleet pr` and the remote,
  // with the operator's credentials in the request.
  /^http\.(.+\.)?(proxy|curloptresolve|sslcainfo|sslcapath|savecookies)$/,
  /^url\..+\.(insteadof|pushinsteadof)$/,
  /^protocol\.(.+\.)?allow$/,
  /^lfs\.(.+\.)?standalonetransferagent$/,
  /^lfs\.customtransfer\..+\.path$/,
  /^lfs\.extension\..+\.(clean|smudge)$/,
];

/** Read only by git commands fleet never runs, or only with a terminal. */
const UNUSED_CONFIG_KEYS: RegExp[] = [
  /^core\.pager$/,
  /^pager\..+$/,
  /^alias\..+$/,
  /^(mergetool|difftool)\..+\.cmd$/,
  /^uploadpack\.packobjectshook$/,
  /^trailer\..+\.(command|cmd)$/,
];

const TRUE_VALUES = new Set(['true', 'yes', 'on', '1']);
const BOOLEAN_VALUES = new Set([...TRUE_VALUES, '', 'false', 'no', 'off', '0']);

function classifyConfig(key: string, value: string, env: NodeJS.ProcessEnv): ConfigEffect | null {
  if (key === 'core.fsmonitor') {
    // A boolean selects git's built-in daemon, not a command.
    return BOOLEAN_VALUES.has(value.trim().toLowerCase()) ? null : 'overridden';
  }
  if (key === 'core.hookspath') {
    // With FLEET_GIT_HOOKS=1 fleet stops overriding it, so it decides what runs.
    return env['FLEET_GIT_HOOKS'] === '1' ? 'blocking' : 'overridden';
  }
  // `!command` is the only form that runs anything, and only `git submodule
  // update` reads it.
  if (/^submodule\..+\.update$/.test(key)) return value.trim().startsWith('!') ? 'unused' : null;
  // `helper::address` runs `git-remote-helper`; `ext::` runs any command.
  if (/^remote\..+\.(url|pushurl)$/.test(key)) {
    return /^[a-z0-9+.-]+::/i.test(value.trim()) ? 'blocking' : null;
  }
  // Harmless as long as it keeps the check on.
  if (/^http\.(.+\.)?sslverify$/.test(key)) {
    return TRUE_VALUES.has(value.trim().toLowerCase()) ? null : 'blocking';
  }
  if (BLOCKING_CONFIG_KEYS.some((re) => re.test(key))) return 'blocking';
  if (UNUSED_CONFIG_KEYS.some((re) => re.test(key))) return 'unused';
  return null;
}

/** Split `git config --list -z` output (`key LF value NUL`, repeated). */
function parseConfigList(out: string, withScope: boolean): Array<{ scope: string; key: string; value: string }> {
  const tokens = out.split('\0');
  const entries: Array<{ scope: string; key: string; value: string }> = [];
  const step = withScope ? 2 : 1;
  for (let i = 0; i + step - 1 < tokens.length; i += step) {
    const scope = withScope ? (tokens[i] ?? '') : 'worktree';
    const entry = tokens[i + step - 1] ?? '';
    if (entry === '') continue;
    const nl = entry.indexOf('\n');
    entries.push({
      scope,
      key: (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase(),
      value: nl === -1 ? '' : entry.slice(nl + 1),
    });
  }
  return entries;
}

/**
 * Per-worktree config files of the linked worktrees. Git reads one only when
 * a command runs inside that worktree, so a listing taken at the repository
 * root does not show them. They are read whenever they exist, whether or not
 * `extensions.worktreeConfig` looks switched on: deciding that from the
 * listing would mean re-implementing how git reads a boolean.
 */
function linkedWorktreeConfigFiles(repoRoot: string): string[] {
  const commonDir = commonGitDir(repoRoot);
  if (commonDir === null) return [];
  const worktrees = path.join(commonDir, 'worktrees');
  if (!existsSync(worktrees)) return [];
  return readdirSync(worktrees)
    .map((name) => path.join(worktrees, name, 'config.worktree'))
    .filter((file) => existsSync(file));
}

/**
 * Whether a `core.worktree` value names this repository's own folder. Git
 * writes one like that when it checks out a submodule. With any other value,
 * `fleet merge` and `fleet undo` would write the branch's files over there.
 */
function isOwnWorktree(repoRoot: string, value: string): boolean {
  const gitDir = commonGitDir(repoRoot);
  if (gitDir === null) return false;
  try {
    return sameRealPath(path.resolve(gitDir, value), repoRoot);
  } catch {
    return false; // No such folder.
  }
}

/**
 * For an `include.path` or `includeIf.*.path` entry, the value with a hash of
 * the file it names. A conditional include may only take effect inside one
 * worktree or on one branch, where the root listing never expands it, so the
 * approval has to cover what the file holds, not just where it is.
 */
function withIncludeHash(key: string, value: string, repoRoot: string): string {
  if (!/^include(if\..+)?\.path$/.test(key)) return value;
  const expanded = value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : value;
  const file = path.resolve(commonGitDir(repoRoot) ?? repoRoot, expanded);
  let digest: string;
  try {
    digest = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
  } catch {
    digest = 'missing';
  }
  return `${value} (file sha256 ${digest})`;
}

/**
 * Keys in the repository's own config (the shared `.git/config`, anything it
 * includes, and per-worktree config) that can run commands or redirect git.
 * Every agent worktree can write those files. `FLEET_ALLOW_GIT_CONFIG` (comma-separated
 * key names) drops keys the operator knows are theirs, whatever their value;
 * `fleet trust` is the stricter way, because it approves the values too.
 */
export async function executionConfig(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExecutionConfigEntry[]> {
  const allowed = new Set(
    (env['FLEET_ALLOW_GIT_CONFIG'] ?? '')
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean),
  );
  const git = gitAt(repoRoot);
  const listed = parseConfigList(await git.raw(['config', '--list', '--show-scope', '-z']), true).filter(
    (e) =>
      (e.scope === 'local' || e.scope === 'worktree') &&
      !(e.key === 'core.worktree' && isOwnWorktree(repoRoot, e.value)),
  );

  for (const file of linkedWorktreeConfigFiles(repoRoot)) {
    const out = await git.raw(['config', '--file', file, '--includes', '--list', '-z']);
    listed.push(...parseConfigList(out, false));
  }

  const seen = new Set<string>();
  const found: ExecutionConfigEntry[] = [];
  for (const { scope, key, value: listedValue } of listed) {
    if (allowed.has(key)) continue;
    const effect = classifyConfig(key, listedValue, env);
    if (effect === null) continue;
    const value = withIncludeHash(key, listedValue, repoRoot);
    const id = `${key}\n${value}`;
    if (seen.has(id)) continue;
    seen.add(id);
    found.push({ key, value, scope: scope as 'local' | 'worktree', effect });
  }
  return found.sort((a, b) => a.key.localeCompare(b.key) || a.value.localeCompare(b.value));
}

/** Names of every repository config key that can run a command. */
export async function executionConfigKeys(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  return [...new Set((await executionConfig(repoRoot, env)).map((e) => e.key))].sort();
}

/** Hash of the blocking keys and their values: what `fleet trust` approves. */
export function gitConfigFingerprint(entries: ExecutionConfigEntry[]): string {
  const payload = JSON.stringify(
    entries.filter((e) => e.effect === 'blocking').map((e) => [e.key, e.value]),
  );
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Hide `user:password@` in a URL before printing a config key or value. Only a
 * plain credential run is hidden: anything a shell would act on (`$`, backtick,
 * `(`, `;`, quotes and the like) is not credential-shaped, so it stays visible
 * rather than being masked into a harmless-looking `***`.
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[A-Za-z0-9._~%:+=,-]+@/gi, '$1***@');
}

export function describeConfigEntry(entry: ExecutionConfigEntry): string {
  return visible(`${redactUrlCredentials(entry.key)} = ${redactUrlCredentials(entry.value)}`);
}

/** The blocking entries the operator has not approved. Empty means go ahead. */
export async function unapprovedGitConfig(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExecutionConfigEntry[]> {
  const blocking = (await executionConfig(repoRoot, env)).filter((e) => e.effect === 'blocking');
  if (blocking.length === 0) return [];
  if (readTrustEntry(repoRoot, env).gitConfig === gitConfigFingerprint(blocking)) return [];
  return blocking;
}

export interface GitHooksInUse {
  dir: string;
  files: Array<{ name: string; sha256: string }>;
}

/** The hook files git would run from the hooks directory in effect. */
export async function gitHooksInUse(repoRoot: string): Promise<GitHooksInUse> {
  const dir = path.resolve(
    repoRoot,
    (await gitAt(repoRoot).raw(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])).trim(),
  );
  const files: GitHooksInUse['files'] = [];
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      if (name.endsWith('.sample')) continue;
      const file = path.join(dir, name);
      try {
        if (!statSync(file).isFile()) continue;
        files.push({ name, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') });
      } catch {
        // Unreadable or gone: git could not run it either.
      }
    }
  }
  return { dir, files };
}

export function gitHooksFingerprint(hooks: GitHooksInUse): string {
  const payload = JSON.stringify([hooks.dir, hooks.files.map((f) => [f.name, f.sha256])]);
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * With FLEET_GIT_HOOKS=1 fleet lets git run the repository's hooks. Agents can
 * write the shared hooks directory, so the hook files need the same approval
 * as everything else. Returns the unapproved set, or null when there is
 * nothing to approve or the current files are approved.
 */
export async function unapprovedGitHooks(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GitHooksInUse | null> {
  if (env['FLEET_GIT_HOOKS'] !== '1') return null;
  const hooks = await gitHooksInUse(repoRoot);
  if (hooks.files.length === 0) return null;
  if (readTrustEntry(repoRoot, env).gitHooks === gitHooksFingerprint(hooks)) return null;
  return hooks;
}

/**
 * The repository's graft file, when it has entries, or null. Each entry in
 * `.git/info/grafts` gives a commit other parents than the ones it was made
 * with, for every worktree at once, and git has no config key to ignore it.
 */
export function graftFileInUse(repoRoot: string): string | null {
  const commonDir = commonGitDir(repoRoot);
  if (commonDir === null) return null;
  const file = path.join(commonDir, 'info', 'grafts');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null; // Almost always: there is none.
  }
  // As git reads it: blank lines and lines starting with # are skipped.
  return text.split('\n').some((line) => line.trim() !== '' && !line.startsWith('#')) ? file : null;
}

/**
 * Stop before fleet runs git with repository config, or hooks, that can run
 * commands and that the operator has not approved, or with a graft file.
 *
 * This is a check, then a use. A process that rewrites the config between the
 * two is not stopped; only keeping agents from writing the shared `.git`
 * closes that.
 */
export async function assertRepoTrusted(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const config = await unapprovedGitConfig(repoRoot, env);
  if (config.length > 0) {
    throw new FleetError(
      "This repository's git config has keys that run commands or redirect git, and they are not approved:\n" +
        config.map((e) => `  ${describeConfigEntry(e)}`).join('\n') +
        '\nEvery agent worktree can write that config, so fleet stops before running git with it.\n' +
        'Remove the ones you did not set (`git config --unset <key>`), or read them and run ' +
        '`fleet trust` to approve exactly these values.',
    );
  }
  const hooks = await unapprovedGitHooks(repoRoot, env);
  if (hooks !== null) {
    throw new FleetError(
      'FLEET_GIT_HOOKS=1 lets git hooks run, and these hook files are not approved:\n' +
        hooks.files.map((f) => `  ${visible(path.join(hooks.dir, f.name))}`).join('\n') +
        '\nEvery agent worktree can write the shared hooks directory.\n' +
        'Read them, then run `fleet trust` (with FLEET_GIT_HOOKS=1 set) to approve exactly these files.',
    );
  }
  const grafts = graftFileInUse(repoRoot);
  if (grafts !== null) {
    throw new FleetError(
      `${grafts} gives commits other parents than the ones they were made with, ` +
        'so work that was never merged can look merged.\n' +
        'Every agent worktree can write that file, so fleet stops while it has entries.\n' +
        'Delete it, or run `git replace --convert-graft-file` to keep the entries for plain git. ' +
        'Fleet does not follow replace refs.',
    );
  }
}

/**
 * A local branch by its full name. Git reads a short name as a tag before it
 * reads it as a branch, and any agent can create a tag, so a tag named
 * `fleet/alice` would answer for the branch `fleet/alice`. Every git command
 * that looks up a branch's commits gets this name.
 */
export function branchRef(branch: string): string {
  return `refs/heads/${branch}`;
}

/**
 * The commit at the tip of a local branch, or null when there is no such
 * branch. Not `rev-parse`: when a branch is gone, that accepts a tag named
 * `refs/heads/<branch>` in its place. `show-ref --verify` takes the exact ref.
 */
export async function branchOid(git: SimpleGit, branch: string): Promise<string | null> {
  try {
    const out = await git.raw(['show-ref', '--verify', '--hash', branchRef(branch)]);
    return out.trim() || null;
  } catch {
    return null;
  }
}

export async function branchExists(git: SimpleGit, branch: string): Promise<boolean> {
  // Decide from stdout, not the exit code: quiet git commands exit non-zero
  // with empty stderr, which simple-git does not surface as an error.
  const out = await git.raw(['branch', '--list', branch, '--format=%(refname:short)']);
  return out.trim().length > 0;
}

export async function verifyBranch(git: SimpleGit, branch: string, label: string): Promise<void> {
  if (!(await branchExists(git, branch))) {
    throw new FleetError(`${label} branch "${branch}" does not exist in this repository.`);
  }
}

/** Current branch name, or null when HEAD is detached. */
export async function currentBranch(git: SimpleGit): Promise<string | null> {
  // The full name: `--abbrev-ref` answers `heads/main` when a tag `main` exists.
  // A detached HEAD prints nothing.
  const ref = (await git.raw(['symbolic-ref', '--quiet', 'HEAD'])).trim();
  const prefix = branchRef('');
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
}

/** Fall back to main/master when an agent has no recorded base branch. */
export async function defaultBaseBranch(git: SimpleGit): Promise<string> {
  for (const candidate of ['main', 'master']) {
    if (await branchExists(git, candidate)) return candidate;
  }
  throw new FleetError(
    'Could not find a "main" or "master" branch to diff against. Pass one explicitly with --base <branch>.',
  );
}

export async function addWorktree(
  git: SimpleGit,
  worktreePath: string,
  branch: string,
  base: string,
): Promise<void> {
  await git.raw(['worktree', 'add', worktreePath, '-b', branch, branchRef(base)]);
}

export async function removeWorktree(
  git: SimpleGit,
  worktreePath: string,
  force: boolean,
): Promise<void> {
  // git follows Windows junctions while deleting and empties their targets,
  // which can be anywhere on disk, so no link may be left for it to find. That
  // includes the path of a tracked symlink: a junction can take its place and
  // skip-worktree hides the swap. A locked worktree is left alone, because git
  // is about to refuse it.
  let acceptDeletedLinks = false;
  if (existsSync(worktreePath) && !(await worktreeLocked(worktreePath))) {
    const removed = new Set(unlinkDirectoryLinks(worktreePath));
    if (!force && removed.size > 0) {
      // A tracked symlink just unlinked makes the worktree dirty, and git would
      // refuse it. Overrule git only when nothing else is uncommitted.
      const dirty = await uncommittedFiles(worktreePath);
      acceptDeletedLinks =
        dirty.length > 0 &&
        dirty.every((f) => f.status === 'D' && removed.has(f.path)) &&
        !(await hasSubmodules(worktreePath));
    }
  }
  const args = ['worktree', 'remove'];
  if (force || acceptDeletedLinks) args.push('--force');
  args.push(worktreePath);
  await git.raw(args);
}

/** Work inside a submodule does not show in `uncommittedFiles`, so git keeps its say. */
async function hasSubmodules(worktreeDir: string): Promise<boolean> {
  return /^160000 /m.test(await gitAt(worktreeDir).raw(['ls-files', '--stage']));
}

/** Whether `git worktree lock` protects this worktree from removal. */
async function worktreeLocked(worktreeDir: string): Promise<boolean> {
  const file = (await gitAt(worktreeDir).raw(['rev-parse', '--git-path', 'locked'])).trim();
  return existsSync(path.resolve(worktreeDir, file));
}

/** Clear git's bookkeeping for worktrees whose directories were deleted manually. */
export async function pruneWorktrees(git: SimpleGit): Promise<void> {
  await git.raw(['worktree', 'prune']);
}

export async function deleteBranch(git: SimpleGit, branch: string, force: boolean): Promise<void> {
  await git.raw(['branch', force ? '-D' : '-d', branch]);
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

/** Commits on `branch` not on `base` (ahead) and vice versa (behind). */
export async function aheadBehind(
  git: SimpleGit,
  base: string,
  branch: string,
): Promise<AheadBehind> {
  const out = await git.raw(['rev-list', '--left-right', '--count', `${base}...${branch}`]);
  const parts = out.trim().split(/\s+/);
  return { behind: Number(parts[0] ?? 0), ahead: Number(parts[1] ?? 0) };
}

/** Files changed by commits on `branch` since it diverged from `base` (merge-base diff). */
export async function changedFilesVsBase(
  git: SimpleGit,
  base: string,
  branch: string,
): Promise<string[]> {
  // -z: without it core.quotePath octal-quotes non-ASCII names ("caf\303\251.txt"),
  // which then never match the raw names from status and merge-tree.
  // --no-renames: a rename lists both the old and the new path, so a rename
  // still collides with another agent's edit of the old name.
  const out = await git.raw(['diff', '--name-only', '--no-renames', '-z', `${base}...${branch}`]);
  return out.split('\0').filter(Boolean);
}

export interface UncommittedFile {
  path: string;
  /** Two-character porcelain status, trimmed (e.g. "M", "??", "A"). */
  status: string;
  /** For a rename or copy, the path it came from. */
  from?: string;
}

/** Keeps `git status` and a `git diff` of a worktree out of its submodules (see `hardenedGitConfig`). */
export const OUTSIDE_SUBMODULES = '--ignore-submodules=dirty';

/**
 * `git status`, without what is uncommitted inside a submodule. One that is on
 * another commit than the recorded one still shows. This has to be an option:
 * `.gitmodules` overrides the config key for it.
 */
export async function workTreeStatus(git: SimpleGit): Promise<StatusResult> {
  return git.status([OUTSIDE_SUBMODULES]);
}

/** Modified, staged, and untracked files in a worktree. */
export async function uncommittedFiles(worktreeDir: string): Promise<UncommittedFile[]> {
  const status = await workTreeStatus(gitAt(worktreeDir));
  return status.files.map((f) => {
    const entry: UncommittedFile = { path: f.path, status: `${f.index}${f.working_dir}`.trim() };
    if (f.from && f.from !== f.path) entry.from = f.from;
    return entry;
  });
}

/** ISO timestamp of the last commit on `ref`, or null if the ref has no commits. */
export async function lastCommitISO(git: SimpleGit, ref: string): Promise<string | null> {
  try {
    const out = await git.raw(['log', '-1', '--format=%cI', ref, '--']);
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** True when every commit on `branch` is already reachable from `base`. */
export async function isMergedInto(git: SimpleGit, branch: string, base: string): Promise<boolean> {
  // Not `merge-base --is-ancestor`: it answers via exit code with empty
  // stderr, which simple-git does not surface as an error. Count commits on
  // `branch` that `base` can't reach instead — zero means fully merged.
  const out = await git.raw(['rev-list', '--count', `${base}..${branch}`]);
  return Number(out.trim()) === 0;
}

/** OID of `ref`'s commit, or null when it doesn't resolve. */
export async function revParseOid(git: SimpleGit, ref: string): Promise<string | null> {
  try {
    const out = await git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return out.trim() || null;
  } catch {
    return null;
  }
}

export async function updateRef(git: SimpleGit, ref: string, oid: string): Promise<void> {
  await git.raw(['update-ref', ref, oid]);
}

export async function deleteRef(git: SimpleGit, ref: string): Promise<void> {
  await git.raw(['update-ref', '-d', ref]);
}

/** Create a branch at a commit without checking it out. */
export async function createBranchAt(git: SimpleGit, branch: string, oid: string): Promise<void> {
  await git.raw(['branch', branch, oid]);
}

/** Attach a worktree for an existing branch (addWorktree creates a new branch). */
export async function addWorktreeForBranch(
  git: SimpleGit,
  worktreePath: string,
  branch: string,
): Promise<void> {
  // The short name on purpose: `worktree add` looks for a branch first, and
  // would check a full name out as a detached HEAD.
  await git.raw(['worktree', 'add', worktreePath, branch]);
}

/**
 * Merge `oid`, the tip of `branch`, into the branch checked out in `dir`. Git
 * gets the commit and not the name, so what lands is the commit the caller
 * checked, whatever happens to the name since.
 *
 * The message is the one `git merge <branch>` writes. `fmt-merge-msg` knows
 * the branch, so it makes the title and the list `merge.log` asks for;
 * `git merge` would head that list with the commit ID. It also names the
 * authors in comment lines meant for an editor, which `strip` drops.
 */
export async function mergeBranchTip(dir: string, branch: string, oid: string): Promise<void> {
  // The line git itself hands to fmt-merge-msg for a local branch.
  const message = await gitAt(dir, `${oid}\t\tbranch '${branch}' of .\n`).raw(['fmt-merge-msg']);
  await gitAt(dir).merge(['--no-log', '--cleanup=strip', '-m', message.trim(), oid]);
}

export async function resetHardTo(git: SimpleGit, oid: string): Promise<void> {
  await git.raw(['reset', '--hard', oid]);
}

export interface GitVersion {
  major: number;
  minor: number;
}

/** Parse `git version` output ("git version 2.45.1.windows.1" → 2.45). */
export function parseGitVersion(raw: string): GitVersion | null {
  const m = /git version (\d+)\.(\d+)/.exec(raw);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

export function atLeast(v: GitVersion, min: GitVersion): boolean {
  return v.major > min.major || (v.major === min.major && v.minor >= min.minor);
}

/** Minimum git for `merge-tree --write-tree` (real in-memory merges). */
export const MERGE_TREE_MIN: GitVersion = { major: 2, minor: 38 };

let cachedGitVersion: GitVersion | null | undefined;

/** Installed git version, cached per process (one git binary per PATH). */
export async function gitVersion(git: SimpleGit): Promise<GitVersion | null> {
  if (cachedGitVersion === undefined) {
    try {
      cachedGitVersion = parseGitVersion(await git.raw(['version']));
    } catch {
      cachedGitVersion = null;
    }
  }
  return cachedGitVersion;
}

/** Whether `fleet check` can use merge simulation on this machine. */
export async function supportsMergeTree(git: SimpleGit): Promise<boolean> {
  const v = await gitVersion(git);
  return v !== null && atLeast(v, MERGE_TREE_MIN);
}

const FLEET_EXCLUDE_ENTRY = '.fleet/';

async function fleetExcludeFile(repoRoot: string): Promise<string> {
  const commonDirRaw = await gitAt(repoRoot).raw([
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  return path.join(commonDirRaw.trim(), 'info', 'exclude');
}

function hasFleetEntry(content: string): boolean {
  return content.split(/\r?\n/).some((line) => line.trim() === FLEET_EXCLUDE_ENTRY);
}

/** Read-only twin of `ensureFleetExcluded`, for `fleet init --check`. */
export async function isFleetExcluded(repoRoot: string): Promise<boolean> {
  const excludeFile = await fleetExcludeFile(repoRoot);
  return existsSync(excludeFile) && hasFleetEntry(readFileSync(excludeFile, 'utf8'));
}

/**
 * Ensure `.fleet/` is ignored via `.git/info/exclude` so Switchyard never dirties
 * the repos it manages — even ones whose .gitignore doesn't mention it.
 *
 * Returns whether the entry had to be added, so callers that report what they
 * did (`fleet init`) can tell "already ignored" from "just ignored it".
 */
export async function ensureFleetExcluded(repoRoot: string): Promise<boolean> {
  const excludeFile = await fleetExcludeFile(repoRoot);
  const current = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
  if (hasFleetEntry(current)) return false;
  mkdirSync(path.dirname(excludeFile), { recursive: true });
  // The shared .git is agent-writable: never append through a planted link.
  assertNotLink(excludeFile, 'the .fleet/ ignore entry');
  const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
  appendFileSync(excludeFile, `${prefix}# added by fleet\n${FLEET_EXCLUDE_ENTRY}\n`, 'utf8');
  return true;
}
