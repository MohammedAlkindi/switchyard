# Architecture

## The model: one worktree per agent

```
your-project/                        <- main repo, your own checkout (e.g. main)
├── .git/
│   └── info/exclude                 <- fleet adds ".fleet/" here on first spawn
├── .fleet/                          <- never committed, lives only on disk
│   ├── state.json                   <- coordination layer (source of truth)
│   └── worktrees/
│       ├── claude/                  <- full checkout of branch fleet/claude
│       └── codex/                   <- full checkout of branch fleet/codex
└── src/ ...                         <- your files, untouched by any agent
```

```mermaid
graph TD
    R["main repo<br/>(your checkout)"] -- "git worktree add" --> A[".fleet/worktrees/claude/<br/>branch: fleet/claude"]
    R -- "git worktree add" --> B[".fleet/worktrees/codex/<br/>branch: fleet/codex"]
    S[".fleet/state.json<br/>agent → branch → base"] -. tracks .-> A
    S -. tracks .-> B
    C["fleet check"] -- "diff main...fleet/claude<br/>+ uncommitted files" --> A
    C -- "diff main...fleet/codex<br/>+ uncommitted files" --> B
    C --> O["collision table:<br/>file × agents that touched it"]
```

`fleet spawn <name>` runs `git worktree add .fleet/worktrees/<name> -b fleet/<name> <base>`, records the mapping in `state.json`, then provisions the worktree (`copyOnSpawn` files first, `postSpawn` hook second, so the hook can rely on the copied files). `fleet check` walks every recorded agent, collects the files each one changed (`git diff --name-only <base>...<branch>` for committed work, `git status --porcelain` in the worktree for uncommitted work), and reports any file that appears under more than one agent. `fleet merge` runs that same check first, refuses while the target agent collides with another active agent, runs the `preMerge` hook, merges into the main worktree's current branch, and aborts cleanly (`git merge --abort`) on conflict — the repo is never left mid-merge. `fleet sync` is the same abort-on-conflict merge in the other direction: base into agent branch, run inside the agent's worktree. `fleet sync --all` runs that catch-up across every registered agent under one lock, isolating per-agent failures — a dirty worktree or conflicting merge is reported and skipped so it never strands the rest of the fleet.

`fleet exec <agent> -- <cmd>` re-joins the argv into one shell command (`src/lib/proc.ts` `shellJoin`, a pragmatic quoting heuristic for sh and cmd.exe) and runs it with the worktree as cwd; `--all` fans out sequentially so output never interleaves. `fleet pr` never bundles GitHub logic: it verifies the `gh` binary exists (before pushing anything), pushes the branch to `origin`, and shells out to `gh pr create`.

### Refinements: line ranges and merge simulation

File-level overlap stays the default signal, but `--lines` refines it: for each agent, one `git diff -U0 <merge-base>` inside the worktree yields the edited line ranges of committed *and* uncommitted work at once, in old-side (merge-base) coordinates — the only coordinate system two agents' diffs share. Ranges are intersected per file across agents; files whose edits are disjoint are reported informationally instead of counting as collisions (and don't affect the exit code). Untracked and binary files have no line info and stay whole-file collisions. Caveat: when two agents were spawned from different bases their merge bases differ, so cross-agent line numbers are a heuristic, not a guarantee — which is why `--lines` is opt-in.

On git >= 2.38 `fleet check` adds a stronger layer by default: for every pair
of agents, whether or not they share a file, it runs `git merge-tree --write-tree` — a real
in-memory three-way merge over the shared object database, touching no
worktree or index. Shared files then carry a verdict: **will conflict**
(simulation found conflict markers), **uncommitted edits** (a sharer has
uncommitted changes there, or a branch is missing — simulation can't see
those, so they fail closed), or clean (committed sides auto-merge; reported
informationally, exit 0). `fleet merge`'s gate filters `check`'s collisions,
so it inherits these semantics: provably clean overlaps stop blocking merges,
while predicted conflicts and uncommitted overlaps still refuse. A wrong
"clean" verdict is caught by the merge's own abort-on-conflict safety net —
prediction sharpens the signal; the safety guarantee never rested on it.
`--files-only` opts out; git < 2.38 falls back automatically (`fleet doctor`
reports which mode you get).

`list`, `status`, `check`, and `doctor` accept `--json` and print their result object verbatim — the same data the human output renders, for scripts, CI gates, and the agents themselves. `fleet dashboard` composes those same pure collectors — the listing table, per-agent touched-file counts from `check`, a validation tally, and the collision report — into one frame, re-rendered live like `watch` (chained timeouts, so a slow frame can never overlap the next) or printed once with `--once`.

Switchyard needs git >= 2.31 (`rev-parse --path-format=absolute`, used to resolve the main repo root from inside any worktree); `fleet doctor` verifies this.

## Why worktrees, not just branches

Branches alone don't isolate anything — they share one working directory and one index. This project started after several agents collided in one repository and it took hours to trace each one's changes and resolve the merge conflicts. Sharing a checkout can also lose work outright: if one agent runs `git reset` while another is in the middle of a merge, the merge state is gone.

Worktrees give each agent a **real, separate directory on disk** with its own checked-out files, its own index, and its own HEAD. A `git reset`, `git checkout`, or half-finished merge inside `.fleet/worktrees/codex/` physically cannot disturb the files in `.fleet/worktrees/claude/` or in your main checkout. The only shared surface is the object database and refs — which is precisely what makes `fleet check` cheap: all branches are visible from the main repo without fetching or copying anything.

Switchyard also writes `.fleet/` into `.git/info/exclude` (not `.gitignore`) on first spawn, so it never needs to modify — or dirty — the repository it manages.

## State file schema

`.fleet/state.json` is the source of truth for every command:

```json
{
  "version": 1,
  "agents": {
    "claude": {
      "name": "claude",
      "branch": "fleet/claude",
      "baseBranch": "main",
      "worktreePath": ".fleet/worktrees/claude",
      "createdAt": "2026-07-16T09:30:00.000Z"
    }
  }
}
```

- `version` — schema version, bump on breaking changes to this file.
- `branch` — always `fleet/<name>`; the prefix is what makes `fleet clean` safe to scope.
- `baseBranch` — the branch the agent was spawned from; the default base for `fleet diff`, the merge target checked by `fleet clean`, and the comparison point for ahead/behind counts.
- `worktreePath` — relative to the repo root, forward slashes, so the state file survives the repo being moved or shared across OSes.
- `validation` — optional: the last `fleet validate` outcome, as
  `{ commit, ok, at, command }`. Staleness is deliberately not stored:
  readers compare `commit` against the live branch tip and `command` against
  the configured command, so the record can never claim more than "this exact
  commit got this exact result". Doctor rebuilds drop it — it is re-derivable
  by re-running `fleet validate`.

Writes go through a write-then-rename (a new, randomly named temp file → `state.json`) in `src/lib/safefs.ts`, so a crash mid-write can't corrupt the file and a link left at either name is not followed. Commands tolerate drift between state and reality (a manually deleted worktree shows as `worktree missing` in `fleet list`; a manually deleted branch becomes a `fleet clean` candidate) rather than crashing — and `fleet doctor --fix` actively repairs drift: it rebuilds a corrupted `state.json` from real `git worktree list` output, adopts orphaned worktrees back into state, removes leftover non-worktree directories under `.fleet/worktrees/`, and prunes entries whose worktree is gone (branches are never deleted by doctor). Rebuilt entries carry re-derived `baseBranch`/`createdAt` values, not the originals.

Persisted agent identity is treated as a safety boundary, not trusted as an
arbitrary filesystem location or branch. Every record must resolve to the
direct child `.fleet/worktrees/<agent>` (including through symlinks and Windows
junctions), its branch must be exactly `fleet/<agent>`, and the state key,
record name, directory name, and branch suffix must agree. An escaping or
lookalike path such as `.fleet/worktrees-old/alice`, or a redirected branch,
makes the state corrupted; mutating commands refuse before touching Git, and
`fleet doctor --fix` rebuilds state only from registered `fleet/*` worktrees
inside the managed directory. The same checks are applied to an undo record
before `reset --hard` runs.

## Mutation lock

Every mutating command (`spawn`, `merge`, `remove`, `clean`, `sync`,
`validate`, `doctor --fix`, `undo`) runs under `.fleet/lock` — an atomically created file
holding the holder's PID, command, and start time (`src/lib/lock.ts`). This
serializes read→modify→write cycles on `state.json` across processes, which
matters because agents themselves run `fleet` commands concurrently. Waiters
retry for up to 10 s, then fail naming the holder. A lock whose PID is dead is
taken over automatically; `fleet doctor` reports lock state and `--fix`
removes dead locks. Read-only commands and `fleet exec` never take the lock
(exec runs long agent workloads). The lock is same-machine only — consistent
with state being local by design — and reentrant within one process
(merge → autoClean → clean). In-process parallel mutation remains unsupported.

## Validation gate

With a `validate` command in `.fleetrc.json`, "the tests pass" becomes
recorded state instead of a convention. `fleet validate <agent>` runs the
command inside the worktree and writes the outcome onto the agent's state
entry, pinned to the branch tip; `--all` sweeps the fleet with the same
per-agent failure isolation as `sync --all`. The worktree must be clean both
before and after the command: a command that leaves uncommitted content cannot
certify a commit, regardless of its exit code, so no result is recorded. A
command that commits its changes and leaves the worktree clean is supported;
the tip is re-resolved after the run and that new commit is recorded.

`fleet merge` does not rely on the record. `.fleet/state.json` is writable by
every agent worktree, so a recorded pass proves nothing about the commit, and
merge runs the `validate` command itself at the tip every time, then records
the outcome. The record is what `fleet list` shows, and what tells an agent
(or CI) whether the fleet is green before merge time. `preMerge` still runs at
merge time as well.

## Trust boundary

Worktrees isolate working directories. They are not a security boundary: every
agent worktree shares the main repository's `.git` directory and can reach
`.fleet/` and `.fleetrc.json`. Fleet therefore treats all of them as input it
does not trust:

- Every git command fleet runs forces `core.fsmonitor=false` and an empty hooks
  path, so a `core.fsmonitor` command or a hook planted in the shared `.git`
  does not run on the operator's `fleet list`, `fleet sync` or `fleet merge`.
  `FLEET_GIT_HOOKS=1` in your own environment lets hooks run again, but only
  the hook files `fleet trust` has approved; a changed file blocks until it is
  approved again.
- Other config keys also run commands: filter and merge drivers,
  `diff.external` and textconv, `core.sshCommand`, credential helpers,
  `gpg.program`, URL rewrites, `include.path`, git-lfs transfer agents, a
  remote that names a transport helper. Their names are open-ended, so they
  cannot all be overridden. Instead every command resolves the repository
  through one function (`getMainRepoRoot` in `src/lib/git.ts`) that lists the
  repository's own config and the per-worktree config files, and refuses
  while a key fleet's git calls would honour is not approved. `fleet trust`
  approves the keys together with their values; for an include, the value
  carries a hash of the included file. `fleet merge` repeats the check after
  `validate` and `preMerge` have run, because those run agent-written code.
  `fleet doctor` (`git-config` check) and `fleet trust` skip the check so the
  operator can see and settle it. Shell completion skips it too and runs no
  other git command.
- Windows looks for a program in the folder it is to run in before it looks on
  PATH, so a `git.exe` committed to a repository could run instead of git.
  On Windows, Fleet finds `git` and `gh` on PATH itself and starts them by their
  full path (`programPath` in `src/lib/proc.ts`).
- Git reads a short name as a tag before it reads it as a branch, and every
  worktree shares the tags. Fleet gives git full names (`refs/heads/...`), and
  `fleet merge` and `fleet sync` merge the commit they checked, not a name.
- `git push` with only a source branch takes its target from `remote.<name>.push`
  or `push.default`, and every worktree shares that config. `fleet pr` writes out
  both sides, so it updates only the branch of the same name.
- `git replace` and `.git/info/grafts` give a commit other parents, or other
  files, under the same ID and for every worktree at once, so unmerged work
  could look merged. Fleet has git ignore replace refs. Git has no setting for
  the graft file, so fleet refuses while that file has entries.
- An agent can make any folder in its worktree a repository of its own and add
  it as a submodule. Git then runs `git status` and `git diff` again inside it,
  with that repository's config, which the check above does not list. Fleet has
  git stay outside. So uncommitted edits inside a submodule do not show in
  `fleet list` or `fleet status` and do not stop `fleet validate` or
  `fleet merge`. A submodule on another commit than the recorded one shows.
- Fleet runs `git status`, `git diff` and `git merge` inside agent worktrees.
  Git finds its repository through `<worktree>/.git`, a file the agent owns,
  so `worktreeAbsPath` (`src/lib/state.ts`) accepts a worktree only when that
  file is the gitfile `git worktree add` wrote: it must name an entry of this
  repository's `.git/worktrees/`, whose `commondir` leads back here. A
  directory in its place would be a private repository with its own config.
- The shell commands in `.fleetrc.json` (`postSpawn`, `preMerge`, `validate`)
  run only after `fleet trust` has approved exactly those commands for that
  repository. The approval is a hash stored under the operator's home
  directory, and any change to a command needs a new approval. For scripted
  use, `FLEET_TRUST_HOOKS=<fingerprint>` approves exactly the commands with
  that fingerprint (`fleet trust --check` prints it). `FLEET_TRUST_HOOKS=1`
  waives the check for every repository and command, and fleet prints a
  notice when it relies on it.
- `fleet merge` re-runs validation, and `fleet undo` checks its record against
  the merge commit and the branch reflog, whose last entry must be a merge of
  that agent's branch, before moving the branch back.
- Files under `.fleet/` are written through `writeFileAtomic`
  (`src/lib/safefs.ts`): the content goes to a new file with an unpredictable
  name, opened so the call fails if anything is already there, and is renamed
  into place. A symlink or hard link left at the file's name is replaced, not
  followed. A `.fleet` that is itself a link to another directory is refused
  by those writes, by the lock, and by the `fleet doctor --fix` sweep of
  leftover directories. The lock file itself is created with an exclusive
  create, which does not follow a link either.

What this does not do:

- It is a list of known keys and a check before use. A key git adds later, the
  config of a submodule when a merge has to combine two of its commits,
  includes nested inside a conditionally included file, and a process that
  rewrites the config, a hook or a worktree's `.git` between fleet's check and
  the git command are not covered. Nor are object and commit-graph files that
  were forged inside `.git`.
- The `validate` command may commit, so what counts as validated is the
  branch's commit when the command ends. A commit the agent makes while it runs
  counts too.
- A remote URL repointed at another ordinary server is not flagged. `fleet pr`
  pushes to the remote the config names.
- With `FLEET_GIT_HOOKS=1` the approval covers the hook files in the hooks
  directory as seen from the main checkout when the command starts. A
  repository-relative hooks path (husky) is resolved per worktree, and a
  hook file that the merge itself changes runs in its new form.
- The reflog is in `.git`, where agents can write. So `fleet undo` catches a
  stale or careless record, not one whose author also edited or deleted the
  reflog. Nor can it tell `fleet merge` from a plain `git merge` of the same
  branch that the operator ran. It lists the commits it takes off the target
  branch: check that list for commits of your own. All but a merge commit stay
  on the agent's branch.
- Approving `validate` or `preMerge` approves the command line. The code it
  runs comes from the agent's branch.
- On Windows `cmd.exe` also looks in the current folder first. `fleet exec` and
  the approved commands go through it in the agent's worktree, so `npm test`
  would start an `npm.exe` placed there. Setting
  `NoDefaultCurrentDirectoryInExePath=1` in your own environment stops that. A
  script in the worktree then has to be named with its path, `.\build.cmd`.
- `npx` puts the repository's own `node_modules/.bin` first on PATH for
  everything it starts. In a repository you do not trust, run an installed
  `fleet`, not `npx`, and on Windows set that variable first.
- `FLEET_ALLOW_GIT_CONFIG` accepts a key by name whatever its value, so a key
  listed there can be repointed by an agent.
- The approval store is in the operator's home directory. That keeps it from
  an agent confined to its worktree, for example by a vendor sandbox. It does
  not keep it from a process that runs as the same OS user and writes where
  it likes; such a process can approve its own commands, or skip fleet and do
  the harm directly.
- `validate` and `preMerge` run code from the agent's branch with the
  operator's permissions. That is their purpose. A hung command holds the
  fleet lock until it is stopped; a command that is killed or cannot start
  counts as a failure and nothing merges. There is no timeout.
- Reads are not guarded: fleet reads `.fleet/state.json` through whatever is at
  that name. The content is agent-writable either way and is validated.

Separate OS users or containers are the real boundary.

## Undo model

`fleet merge` records its pre-merge world before touching anything.
`.fleet/undo.json` stores the agent record, the target branch and both commits,
and two refs — `refs/fleet/undo-head` (target branch HEAD) and
`refs/fleet/undo-branch` (agent branch tip) — pin the commits against GC even
after the branch is deleted. Immediately after Git succeeds — before worktree
removal, branch deletion, or state writes — the post-merge HEAD is added. Cleanup finalizes its historical flags, but undo
inspects live branch/worktree state so even the provisional record recovers an
interrupted cleanup. A failed or aborted Git merge deletes the refs and writes
no record, so `fleet undo` can never act on a failed merge. A merge
that was killed leaves a record without a post-merge HEAD: undo, merge and doctor
then work out from the named target branch and its history how far git got
(`src/lib/interrupted.ts`). Undo refuses unless
the current branch, HEAD, and refs all match the record, the main worktree
has no tracked changes, no recreated file would be overwritten, and the agent
name is not in use again; then it hard-resets the target branch, recreates any
missing agent branch/worktree, restores the state entry, and clears the record.
Single-level by design: any new merge overwrites the slot. `fleet doctor`
reports a pending record and an interrupted merge.

## MCP surface

`fleet mcp` (`src/commands/mcp.ts`) serves four read-only tools —
`fleet_list`, `fleet_status`, `fleet_check`, `fleet_lock_status` — over MCP's
stdio transport, so the agents themselves can read fleet state. Three
constraints shaped the implementation.

**stdout is the protocol channel.** Any stray write corrupts the JSON-RPC
stream and kills the client session. The command functions compute *and* print,
so they cannot be called from a tool handler; the tools call the pure
collectors instead (`collectListings`, `collectStatus`, `collectCheck`, plus
`lockStatus`, which never printed). That separation — data-gathering split from
rendering, mirroring `collectListings`/`buildListTable` — is the mechanism.
Rerouting `console` to stderr is layered on top as a net for anything that
writes without going through them, not as the mechanism itself.

**Requests are handled strictly one at a time** (`src/lib/jsonrpc.ts`). No v0.3
tool mutates anything, so the process-global reentrancy counter in
`withLock` cannot be re-entered today; the subprocess test asserts the server
never creates `.fleet/lock` at all. Serialization is forward-protection: the
guarantee is cheaper to build in now than to retrofit into a server written
assuming concurrency. `lock.ts` is unmodified.

**State is re-read on every call.** The server is long-lived while agents spawn
and merge underneath it, so any caching would serve stale answers; a test
spawns an agent through the CLI mid-session and asserts it appears.

The protocol layer (`src/lib/mcp.ts`) is transport-agnostic and targets
revision `2025-11-25`, verified against the published spec rather than assumed
— notably that stdio framing is newline-delimited JSON, not `Content-Length`
headers, and that an unsupported version is a negotiation rather than an error.
Tool payloads are JSON-stringified into a text content block. The spec's
`structuredContent` is declined because it must be a JSON *object* while
`fleet_list` returns an array: honoring it would mean either wrapping that one
result in a new envelope or making one tool answer unlike the other three.

Errors split along whether a model could recover: an unknown tool is a JSON-RPC
error (no retry fixes it), while every execution failure is an `isError` result
carrying the `FleetError` message, which is already written to be acted on.
Unexpected failures land there too, deliberately — a branch deleted or worktree
removed in another terminal must not take down the calling agent's session.

No mutating tool is exposed, which also means the `postSpawn` hook is not
reachable from an agent. Adding `fleet_spawn` later reopens that trust boundary
and would need saying so.

## Onboarding: `fleet init`

Every guarantee above is reachable only if the agents in the repo know the
convention exists. Before `fleet init` that knowledge travelled by manual file
copy, which meant it usually did not travel at all: the MCP tools report state
but cannot convey that checking belongs *before* the edit, and an agent that
finds no spawn tool and was never told why falls back to raw `git worktree add`
— the exact untracked state Switchyard exists to prevent.

`fleet init` (`src/commands/init.ts`) writes four things, in this order:

1. `.fleet/` into `.git/info/exclude`, so a repo that has never spawned still
   ignores the directory.
2. A starter `.fleetrc.json` carrying only `$schema`, which is what makes every
   valid key discoverable through editor autocomplete.
3. `.claude/skills/switchyard/SKILL.md`, copied from the packaged skill.
4. A protocol block in `AGENTS.md`, created if the file is absent.

**Two artifacts, not one generated from the other.** A skill loaded on demand
can afford a hundred lines; a file every agent reads up front cannot. Rendering
a summary out of the skill automatically produces a worse block than writing the
short version directly, so `AGENTS_BLOCK` in `src/lib/protocol.ts` is maintained
as its own text — a TypeScript constant rather than a shipped file, so it needs
no `files` entry and has no runtime resolution failure mode. The skill *is* read
from disk, because Claude Code requires it as a file at a fixed path anyway.

**What init overwrites is split on ownership.** `.fleetrc.json` is the user's
file and is never replaced without `--force`. The skill and the `AGENTS.md`
block are package-managed content, refreshed on every run — a stale convention
is the failure this command exists to fix, so re-running after an upgrade is the
intended way to stay current.

Idempotence rests on the `<!-- switchyard:begin -->` / `<!-- switchyard:end -->`
markers: `upsertMarkedBlock` (pure, so the placement rules test without a
filesystem) replaces the marked region when the pair is present and appends when
it is not. A half-present or inverted pair is a hard error rather than a guess,
because guessing where the user's content ends risks eating it. Files are
written only when the content would actually change, so a second `init` reports
`unchanged` and touches no mtimes.

Init takes the mutation lock even though it never reads or writes
`state.json` — two concurrent runs would otherwise interleave their
read-modify-write of `AGENTS.md` and could duplicate the block.

`fleet init --check` verifies the same four artifacts without writing any of
them — read-only and lock-free, exit 1 on drift — so CI can enforce what init
installs. `.fleetrc.json` follows the ownership split here too: it is the
user's file, so only its absence counts as drift, never its content. Broken
`AGENTS.md` markers, which init refuses to touch, are reported as `broken`
rather than thrown so the rest of the report still lands.

## Config file

An optional `.fleetrc.json` at the repo root (committed or not — the user's choice) provides per-repo defaults, read by `src/lib/config.ts`:

```json
{
  "defaultBase": "main",
  "watchInterval": 3,
  "autoClean": false,
  "copyOnSpawn": [".env"],
  "postSpawn": "npm ci",
  "preMerge": "npm run lint",
  "validate": "npm test"
}
```

| Key | Type | Used by | Built-in default |
| --- | --- | --- | --- |
| `defaultBase` | string | `fleet spawn` base when `--from` is absent | current branch |
| `watchInterval` | number (seconds) | `fleet watch` refresh rate | 3 |
| `autoClean` | boolean | run a `fleet clean` sweep after each successful `fleet merge` | false |
| `copyOnSpawn` | string[] (repo-root-relative) | `fleet spawn` copies these into every new worktree (gitignored essentials: `.env`, local config). Absolute paths and `..` segments are rejected at parse time | none |
| `postSpawn` | string (shell command) | `fleet spawn` runs it inside the new worktree after copying. Failure is reported, worktree kept | none |
| `preMerge` | string (shell command) | `fleet merge` runs it inside the agent's worktree after the collision gate; non-zero exit aborts before the merge starts | none |
| `validate` | string (shell command) | `fleet validate` runs it inside the agent's worktree and records the result for that commit. When set, `fleet merge` also runs it every time and stops if it fails, whatever the record says | none |

Precedence is always CLI flag > `.fleetrc.json` > built-in default. Unknown keys and wrong types are hard errors (typo protection), a missing file is not. Note the distinction around merge cleanup: removing the merged agent itself is `fleet merge`'s default behavior (opt out per-invocation with `--no-clean`); `autoClean` only controls the *additional* sweep of other fully merged agents.

## Current limitations

- **Single-repo scope.** State lives per-repository; there is no cross-repo view of agents.
- **No submodule support.** Worktrees of repos with submodules are untested and likely broken; don't rely on them.
- **No remote/multi-machine coordination.** `state.json` is local disk only — two machines managing the same clone don't see each other's agents. Nothing syncs, nothing locks.
- **Collision detection is purely textual.** Even on Git 2.38+ with in-memory merge-trees, the simulation detects syntax/textual conflicts only. It does not detect semantic integration failures (e.g., changes to exported function signatures where callers in other files remain unchanged). Full semantic safety requires language-level build gates via `fleet validate`.
- **`--semantic` is a heuristic symbol filter, not a type checker.** For TypeScript/JavaScript and Python it flags a symbol one agent removed or changed incompatibly (new required parameter, removed or renamed parameter, lost default, keyword-only move; for TypeScript also parameter, return and declared types) when the other agent added or changed a line that references it, through an import of the provider module or in the same file. It cannot follow re-exports, bare/aliased module specifiers, dynamic attribute access, or receiver types (a method is matched by name once the class is imported), and it judges a signature change without reading the other agent's call arguments, so a breaking change the caller happens to survive is still flagged. `typescript` is loaded only when TS/JS files are checked; Python needs nothing extra. Precision, recall and latency on 300 SWE-bench Lite instances are in `research/2026-11-switchyard-roadmap.md` and `scripts/p3/results/`.
- **Collision detection is file-level on git older than 2.38, or with `--files-only`.** In that mode two agents editing disjoint parts of one file are still flagged. `fleet check --lines` opts into line-range intersection, with the merge-base caveat described above. On git 2.38 or newer the default merge simulation stops blocking on overlaps that merge cleanly.
- **The MCP surface is read-only.** Agents can observe the fleet but not join it: there is no tool to spawn, merge, remove, or clean. If early use shows agents ignoring the tools because they cannot act on what they see, that is the signal to promote `fleet_spawn` — a contained change, and one far easier to widen than to narrow once agents depend on it.
- **`clean --stale` judges idleness by the branch's last commit date.** Uncommitted-but-untouched-for-weeks worktrees are protected by the dirty check instead (never removed), since file mtimes are too easy to disturb to trust for deletion.
