# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
See [docs/deployment.md](../../docs/deployment.md) for what patch/minor/major mean for
this package.

## [0.8.0] - 2026-12-28

Security hardening against a malicious coding agent or an untrusted repository,
with data-loss fixes.

To upgrade, run `npm install -g @switchyardhq/switchyard@latest`. A `^0.7.0`
dependency does not move to 0.8.0 on its own.

### Changed

- Fleet now asks you to approve more git settings before it runs, for example
  `core.worktree` pointing outside the repository, HTTP proxy and TLS settings,
  and `remote.<name>.proxy`. A repository that sets one stops with an
  unapproved-config message until you run `fleet trust` there.
- Uncommitted edits inside a submodule no longer count as changes in an agent's
  worktree, so they do not show in `fleet list` or `fleet status`, and do not
  block `fleet validate` or `fleet merge`. A submodule checked out at a commit
  other than the recorded one still shows. `fleet remove` names a worktree's
  filled submodules and refuses unless `--force`, since it does not look inside
  them.
- Fleet now overrides your git settings for updating or pushing submodules, for
  push options and for pushing tags with a branch: `fleet pr` sends only the
  branch, and submodules are not updated for you. Do those with git.
- While a repository has an unapproved git setting or a graft file, `fleet
  doctor` reports it and skips its other checks and repairs until you settle it:
  run `fleet trust` for a git setting, or delete the graft file (or run `git
  replace --convert-graft-file`) for grafts.

### Added

- `fleet check` says to sync first when an agent in a conflict is behind its base
  branch. A conflict with the base's newer commits can still be reported against
  a later-started agent, and Fleet now says which agent to sync first. `check
  --json` lists them in `syncFirst`.

### Security

Hardening against a malicious coding agent or an untrusted repository. Upgrading
is recommended if you run agents you do not fully trust, or work in cloned
repositories.
- `fleet pr` now names the branch it pushes to. Before, a git setting in the
  repository, which an agent can change, could send the agent's commits to
  another branch, such as `main`, and overwrite it.
- `fleet trust` shows each command in full. It hid text that looked like a
  password in an address, so part of a command could stay hidden. `fleet doctor`
  writes out control characters it finds in a repository's settings.
- On Windows, Fleet and AgentHQ now take `git` and `gh` from PATH, not from the
  repository or worktree they work in. `npx`, `fleet exec` and your hook commands
  are not covered.
- Fleet names each agent's branch in full (`refs/heads/...`) and merges the
  commit that passed its checks, so a same-named tag cannot redirect a merge, a
  clean or a validate. A commit the agent makes while `validate` runs counts as
  checked.
- Fleet ignores replace refs and refuses to run while a graft file has entries.
- Fleet keeps `git status` and `git diff` out of nested repositories in an
  agent's worktree. A merge that combines two submodule commits is not covered.
- AgentHQ's diff view now applies Fleet's configuration check: unapproved
  settings are listed instead of the diff until you run `fleet trust`.

### Fixed

- `fleet doctor --fix` no longer deletes an agent's worktree, and its uncommitted
  work, after the repository folder is moved or renamed. It changes nothing in
  that case. `fleet doctor` reports the move and prints the exact
  `git worktree repair` command that reconnects the worktrees or, in a copy, says
  that they belong to the original. A state file that is itself corrupt is still
  backed up and rebuilt from `git worktree list`.
- `fleet undo` no longer suggests `git stash`, which all worktrees of a
  repository share. When the main worktree has uncommitted changes it tells you
  to commit them on a new branch and switch back, then re-run it. Committing on
  the branch itself would move HEAD and make undo refuse.
- `fleet remove`, `fleet merge` and `fleet clean` no longer delete a worktree
  that still holds git-ignored files found nowhere else, such as a local `.env`
  or a results or model-output folder. `fleet remove --force` deletes them
  anyway, and `fleet merge` and `fleet clean` keep the worktree and its branch.
  Common dependency and cache folders (`node_modules`, `.venv`, `__pycache__`,
  and the like), build folders beside a package manifest, OS and tool droppings
  (`.DS_Store`, `*.tsbuildinfo`) and a copyOnSpawn file or folder still identical
  to its source are exempt. Other ignored files, including some tool caches and
  logs, still stop a removal.

## [0.7.0] - 2026-12-20

One package now has all three tools: Fleet, ContextBill and AgentHQ.

### Added

- ContextBill and AgentHQ are part of this package. The new `switchyard` command runs
  them: `switchyard cost` and `switchyard hq` (Node 22.12 or later). `fleet` is unchanged,
  and `switchyard` passes any other command to it.
- The `contextbill` package now forwards to this one. Its command, import and
  `prices.json` work as before. Installing it installs this package, which is larger and
  needs Node 18.17 instead of 18.0.
- `mcpName` in `package.json`, which the MCP Registry asks for. It changes nothing when you run it.

### Fixed

- A `fleet merge` killed after git moved the branch can be undone. `fleet undo` said there
  was nothing to undo and `fleet doctor` found no problem, because the undo record was
  written last. It is now written first. Running the same merge again finishes it, and
  another merge is refused until this one is settled.
- Running `fleet merge` again after `--no-clean` keeps the undo point of the first run.
- `fleet undo` works when `fleet sync` came right before the merge. It refused, because the
  agent's branch then ends in a merge commit.
- `fleet undo` also checks that the branch's reflog ends with a merge of that agent's branch, so a
  stale or planted record alone cannot take other work of yours off the branch. A plain
  `git merge` of that branch that you ran yourself looks the same. An agent that also edits or
  deletes the reflog can still get past this.
- `fleet undo` lists the commits it takes off the branch. All but a merge commit stay on the
  agent's branch. A merge refused because an earlier one was interrupted lists that one's
  commits too.
- `fleet undo` no longer says it undid a merge that had changed nothing.
- ContextBill's help and the status line it suggests name `switchyard cost` when you run it that
  way, not a `contextbill` command you may not have.

### Changed

- `fleet init` says which files to commit, so that new worktrees contain them.

### Removed

- The experimental gateway code, which no command could reach, is no longer in the package.

## [0.6.0] - 2026-12-15

Upgrade from 0.5.0 or earlier. Those versions can delete files outside a worktree, drop
commits, miss collisions, and run commands that an agent or a repository planted.

### Before you upgrade

Some commands now stop where 0.5.0 went ahead:

- `postSpawn`, `preMerge` and `validate` run only after you approve them with
  `fleet trust`, once per repository and again after a change. In CI, set
  `FLEET_TRUST_HOOKS` to the fingerprint that `fleet trust --check` prints.
- A repository whose git config can run commands, for example after
  `git lfs install --local` or with its own `core.sshCommand`, also needs `fleet trust`.
- Your own git hooks do not run during fleet commands unless you set `FLEET_GIT_HOOKS=1`
  and approve them with `fleet trust`.
- `fleet merge` runs `validate` every time, even after `fleet validate` passed.
- `fleet exec` no longer expands `$VAR` or `$(...)` on macOS and Linux.
- `merge`, `sync`, `remove` and `undo` refuse in the cases listed under Fixed.
- A `.fleet` folder that is a link to somewhere else is refused.

### Security

- Fleet's own git commands no longer run a `core.fsmonitor` command or a git
  hook planted in the shared `.git`. Agent worktrees share the main
  repository's config and hooks directory, so a `core.fsmonitor` command ran on
  the operator's next `fleet list` and a planted hook ran on `fleet sync` and
  `fleet merge`. Every git call fleet makes now forces `core.fsmonitor=false`
  and an empty hooks path.
  **Behaviour change:** your own git hooks no longer run during fleet commands
  unless you set `FLEET_GIT_HOOKS=1`, and then only after `fleet trust` has
  approved the hook files; a changed hook file needs a new approval.
- Fleet stops before running git while the repository's config holds other
  keys that run commands and that you have not approved: filter and merge
  drivers, `diff.external` and textconv, `core.sshCommand`, credential helpers,
  `gpg.program`, URL rewrites, `include.path`, git-lfs transfer agents and a
  remote that names a transport helper. Per-worktree config files are read
  too, and an include is approved together with a hash of the file it names.
  These keys cannot all be neutralised by overriding them, because their names
  are open-ended, so fleet refuses and names the keys. `fleet doctor` and
  `fleet trust` still run, so you can see and settle it; shell completion also
  skips the check and runs no other git command.
  `fleet merge` checks again after the `validate` and `preMerge` commands have
  run.
- Fleet refuses to run git inside an agent worktree whose `.git` is not the
  link `git worktree add` wrote. An agent owns that file; replaced with a
  directory or pointed elsewhere, it made `git status` and `git diff` read a
  private config with filter and diff commands of the agent's choosing.
  **Behaviour change:** a repository with such a key (for example
  `git lfs install --local`, or a per-repository `core.sshCommand`) needs
  `fleet trust` once, and again when a value changes.
  This is a list of known keys and a check before use. It does not cover
  submodule config, includes nested inside a conditionally included file, a
  key git adds later, a remote URL repointed at another ordinary server, or a
  process that rewrites the config between the check and the git command.
- Fleet no longer writes through links in `.fleet/`. The state file and the
  undo record were written to fixed names that any agent could replace with a
  symlink or hard link, so the next write overwrote the file it pointed at.
  They are now written to a new, unpredictably named file and renamed into
  place. Writes, the lock and the `fleet doctor --fix` sweep of leftover
  directories refuse when `.fleet` or `.fleet/worktrees` is a link to
  somewhere else; the sweep used to delete whatever such a link pointed at.
  `fleet init` refuses a file or parent directory that links out of the
  repository, `fleet spawn` skips a `copyOnSpawn` entry that is a symlink in
  the new worktree, and the `.fleet/` ignore entry is not appended through a
  link.
- `fleet merge` always runs the `validate` command at the agent's tip. A pass
  recorded in `.fleet/state.json` used to skip the run, and any agent could
  write that record. **Behaviour change:** validation runs at merge time even
  after `fleet validate` passed.
- `fleet undo` checks its record against the merge commit's parents and the
  branch reflog before moving the branch back. A rewritten `undo.json` and undo
  ref could point that reset at any commit.
- New `fleet trust`. The shell commands in `.fleetrc.json` (`postSpawn`,
  `preMerge`, `validate`) run only after the operator approves exactly those
  commands for that repository. **Behaviour change:** run `fleet trust` once per
  repository, and again after changing a command. For scripted use, set
  `FLEET_TRUST_HOOKS` to the fingerprint `fleet trust --check` prints to
  approve exactly those commands; `FLEET_TRUST_HOOKS=1` waives the check for
  everything and prints a notice each time it is relied on. The approval lives
  in your home directory: it holds against an agent confined to its worktree,
  not against a process that can write anywhere as you. It approves the
  command line, not the code that command runs: `npm test` still runs the
  agent's tests.
- `fleet doctor` has a `git-config` check that sorts repository config keys
  able to run commands into unapproved, approved, overridden by fleet and not
  read by fleet. `FLEET_ALLOW_GIT_CONFIG` accepts a key by name, whatever its
  value; `fleet trust` approves the value too.
- A base branch recorded in `.fleet/state.json` that git would read as an
  option, or that is not a valid ref name, is reported as a corrupted state
  file that `fleet doctor --fix` rebuilds. `fleet spawn` refuses such a name
  from `--from` or `defaultBase` before it creates anything.
- `fleet exec` passes each token to the program as typed. `$(...)`, backticks
  and `$VAR` in a token no longer expand on POSIX shells, and a `"` inside a
  token can no longer end the quoting on cmd.exe, including through `.cmd`
  shims. `%VAR%` is still expanded by cmd.exe.
- MCP tool results are cleaned before they reach the calling agent: ANSI
  escapes, control characters and bidi and zero-width characters are removed
  from names other agents wrote, strings and lists are capped, and the tool
  descriptions say those names are data, not instructions. This narrows a
  prompt-injection channel; it does not judge whether a name is hostile.
- `simple-git` 3.36 to 4.3.0, which clears the advisories `npm audit` reported
  against the runtime dependencies.

### Fixed

- **Data loss on Windows:** `remove`, `clean` and `merge` deleted the contents
  of folders reached through a junction inside a worktree, such as a package
  linked with `npm link`. Links are now removed without following them.
- **Lost commits:** `remove`, `clean` and `merge` dropped commits made on a
  detached HEAD. `remove` and `merge` now refuse and `clean` keeps the agent;
  `remove --force` still discards them.
- `undo` refuses when it would overwrite a file recreated since the merge, or
  when the agent name is in use again, and restores a worktree deleted by hand.
- `merge` refuses to overwrite an ignored or untracked file that the branch
  adds with different content, such as a local `.env`.
- `merge` and `sync` refuse when the worktree is not on `fleet/<name>`, and
  `merge` refuses when the branch moves while `validate` or `preMerge` runs.
- `check` simulates every pair of agents instead of only those that changed a
  file of the same name. It missed renames, a file against a folder, different
  or deleted base branches, and agents that had switched branch.
- `check` compares non-ASCII file names correctly, and reports names that
  differ only in case when `core.ignoreCase` is set.
- `check --lines` no longer depends on the user's git diff settings.
- A worktree in use on Windows no longer stops `clean` halfway or makes a
  successful `merge` exit 1. The agent is kept and the next `clean` finishes.
- `list` and `check` name worktrees fleet did not create as not checked;
  `check --json` lists them in `uncheckedWorktrees`.
- `spawn` explains a repository with no commits.

### Added

- `fleet trust`: shows the commands a repository asks fleet to run and approves exactly
  those. `--check` reports without approving.
- `--semantic` on `fleet check` and `fleet merge`, and `semantic` on the MCP check: also
  reports when one agent deletes a function, class or other symbol, or changes it in a way
  that can break callers, while another agent's changes use it. It reads TypeScript, JavaScript and Python. TypeScript and
  JavaScript need the `typescript` package, installed next to switchyard or in the main
  repository. It is a heuristic: it can miss a break or report one that is harmless, and
  a clean result does not prove that a merge works.

## [0.5.0] - 2026-10-23

### Added

- `fleet validate` (and `--all`, `--json`): run a repo-configured `validate`
  command inside an agent's worktree and record the outcome on the agent's
  state entry, pinned to the exact commit and command. Staleness is derived,
  never stored — a record only ever means "this commit got this result from
  this command". Dirty worktrees are refused: a record certifies a commit.
- `fleet list` now shows a `VALIDATED` column (`passed` / `failed` / `stale` /
  `—`), and its `--json` output — and therefore the read-only MCP tools —
  carries `validation` and `validatedAt` per agent, with no change to the MCP
  tool surface.
- `fleet merge` enforces the gate when `validate` is configured: a passing
  record at the agent's tip is trusted (the command is not re-run), a failing
  record at the tip refuses immediately, and a missing or stale record is run
  and recorded on the spot. `preMerge` is unchanged and still runs at merge
  time — `validate` is the recorded, skippable gate; `preMerge` the always-run
  hook.
- `fleet dashboard` (and `--once`, `--interval`): one live pane composing the
  agent table (validation column included), per-agent touched-file counts, a
  validation tally, and the full collision report with merge-simulation
  verdicts. `--once` prints a single frame for scripts and CI logs.
- `fleet check` results (human, `--json`, and MCP) now include `agentFiles`:
  how many files each agent touched vs its base, computed for any fleet size —
  including a single agent, which previously short-circuited before gathering
  anything.
- New `.fleetrc.json` key `validate`, validated like the other hook commands
  and covered by the shipped JSON schema.

### Fixed

- Shell completions now list `init` and `undo`, which were missing from the
  generated scripts.
- State and undo records can no longer direct Git operations at worktrees
  outside `.fleet/worktrees/<agent>` (including lookalike paths, symlinks, and
  Windows junctions). Unsafe state is refused before mutation and can be
  rebuilt safely with `fleet doctor --fix`.
- State and undo records must also keep the documented `fleet/<agent>` branch
  identity. A corrupted record can no longer redirect merge, validation, or
  branch-deletion operations to an unrelated branch.
- Validation now re-checks worktree cleanliness after the configured command.
  Commands that leave tracked or untracked changes no longer create a record
  or let `fleet merge` proceed, regardless of their exit code; commands that
  commit their changes and finish clean remain supported.
- Stale-lock recovery diagnostics now go to stderr, preserving the single
  parseable stdout payload promised by mutating commands with `--json`.
- Successful merges now persist undo metadata before post-merge cleanup. If
  worktree removal, branch deletion, or the state write is interrupted,
  `fleet undo` recovers from live branch/worktree state instead of losing the
  rollback path.

### Notes

- The state file gains an optional per-agent `validation` object; the schema
  version stays 1 and files written by older versions load unchanged.
  `fleet doctor --fix` rebuilds drop the record (it is re-derivable by
  re-running `fleet validate`), consistent with rebuilds re-deriving
  `baseBranch` and `createdAt`.
- The MCP surface is still read-only: validation state flows out through the
  existing tools; nothing new is invokable by an agent.

## [0.4.0] - 2026-07-22

### Added

- `fleet init --check`: verify the four onboarding artifacts without writing
  anything — read-only, lock-free, exit 1 on drift, `--json` for scripts. Wire
  it into CI so the agent-facing convention cannot silently rot after an
  upgrade. Broken `AGENTS.md` markers are reported as `broken` rather than
  thrown, so one damaged file still yields a full report.
- `fleet sync --all`: catch every registered agent up with its base in one
  sweep. Each agent gets the exact single-agent treatment (same dirty checks,
  same abort-on-conflict contract), but failures are collected and reported
  instead of thrown, so one dirty worktree or conflicting merge never strands
  the rest of the fleet. Exits 1 if any agent failed.
- `fleet init`: brings a repository into the fleet workflow in one command.
  Writes `.fleet/` into `.git/info/exclude`, a starter `.fleetrc.json` wired to
  the config schema, the Claude Code skill into `.claude/skills/switchyard/`,
  and an agent-neutral protocol block into `AGENTS.md` (created if absent).
  Idempotent — re-run after upgrading to refresh the agent-facing docs.
  `--force` overwrites an existing `.fleetrc.json`; `--json` prints the result.

### Changed

- **The shipped skill now installs itself.** 0.3.0 shipped it in the tarball and
  documented a manual `cp` into `.claude/skills/`, which meant the convention
  usually never reached the agents that needed it. `fleet init` installs it, and
  re-running refreshes it.
- Agents other than Claude Code can now learn the convention. The `AGENTS.md`
  block carries the short version for anything that reads that file — Codex,
  Cursor, and others — where previously only a Claude Code skill existed.

### Notes

- What `fleet init` overwrites is split on ownership. `.fleetrc.json` is your
  file and is never replaced without `--force`; the skill and the `AGENTS.md`
  block are package-managed and refreshed every run. In `AGENTS.md` only the
  region between `<!-- switchyard:begin -->` and `<!-- switchyard:end -->` is
  rewritten. Broken markers are an error, not a guess.
- No new runtime dependencies, and no change to `state.json` (still
  `version: 1`) — `fleet init` adds no persisted fleet state of its own.
- The MCP surface is unchanged and still read-only.
- Switchyard has a website: [switchyardhq.vercel.app](https://switchyardhq.vercel.app)
  (the `public/` directory of this repo; not part of the npm package).

## [0.3.0] - 2026-07-19

### Added

- `fleet mcp`: serves fleet state to AI agents over the Model Context Protocol
  (stdio transport, revision `2025-11-25`). Four read-only tools — `fleet_list`,
  `fleet_status`, `fleet_check`, `fleet_lock_status` — each returning the same
  object the matching `--json` flag prints, so the CLI and the MCP surface
  cannot disagree about state. Configure a client with
  `command: "fleet", args: ["mcp"]`.
- A Claude Code skill shipped in the package at `skills/switchyard/SKILL.md`:
  work in your own worktree, check before editing rather than before merging,
  how to read each collision verdict, and that provisioning is something to ask
  a human for. Install it by copying into your repo's `.claude/skills/`.
- Pure cores for `fleet check` and `fleet status` (`collectCheck`,
  `collectStatus`, and the matching `buildCheckReport` / `buildStatusReport`
  renderers), mirroring `collectListings` / `buildListTable`. Callers that need
  the data rather than the rendering no longer have to capture stdout.

### Notes

- **The MCP surface is read-only by design.** There is no tool to spawn, merge,
  remove, or clean — agents can observe the fleet but not join it, and
  provisioning stays a human action. The server states this at handshake time
  because an agent that hunts for a spawn tool, finds none, and falls back to a
  raw `git worktree add` recreates exactly the untracked state Switchyard
  prevents.
- No new runtime dependencies; the footprint is still `commander`,
  `simple-git`, `chalk`, `cli-table3`. The MCP SDK was declined — the surface
  needed here is one handshake and two methods over newline-delimited JSON.
- No change to `state.json` (still `version: 1`) and no change to `lock.ts`.
  The server never acquires the mutation lock, which is asserted by test.

## [0.2.0] - 2026-07-19

### Added

- Inter-process mutation lock (`.fleet/lock`): concurrent `fleet` commands
  from multiple processes no longer race on `state.json` (lost-update bug).
  `fleet doctor` reports the lock; `--fix` removes dead ones.
- Merge-conflict prediction: on git >= 2.38, `fleet check` and the
  `fleet merge` gate simulate each agent pair's merge with `git merge-tree`.
  Shared files that provably merge cleanly are informational instead of
  blocking. `--files-only` restores file-level behavior.
- `fleet undo`: one-command rollback of the last `fleet merge` — resets the
  target branch and restores the agent's branch, worktree, and state entry.
  `fleet doctor` reports when an undo is available.

### Changed

- **`fleet check` semantics on git >= 2.38:** overlapping files whose
  committed changes auto-merge no longer fail the check (exit 0) or block
  `fleet merge`. On older git, v0.1 file-level behavior is unchanged. Use
  `--files-only` to force the old semantics anywhere.

## [0.1.0] - 2026-07-17

### Added

- Initial `fleet` CLI: one isolated git worktree per AI coding agent
  (`.fleet/worktrees/<agent>/` on branch `fleet/<agent>`), tracked in a
  gitignored `.fleet/state.json`.
- Commands: `spawn`, `list`, `status`, `check`, `diff`, `merge`, `remove`,
  `clean`, `watch`, `doctor`, `completion`.
- File-level collision detection across agents: `fleet check` exits 1 when any
  file is touched by more than one agent (CI-friendly), and `fleet merge`
  refuses to merge a colliding agent.
- Safe merge semantics: a conflicting merge is aborted (`git merge --abort`),
  never left half-done.
- Optional `.fleetrc.json` per-repo config: `defaultBase`, `watchInterval`,
  `autoClean` (precedence: CLI flag > config file > built-in default).
- `fleet doctor --fix` state repair: rebuilds `state.json` from
  `git worktree list`, adopts orphaned worktrees, prunes stale entries.
- `fleet sync <agent>`: merge the agent's base branch into its branch inside
  the worktree, with the same abort-on-conflict guarantee as `fleet merge`.
- `fleet exec <agent> -- <cmd>`: run a shell command inside an agent's
  worktree without cd'ing; `--all` fans out over every worktree sequentially
  and exits 1 if any run fails.
- `fleet pr <agent>`: push the agent's branch to `origin` and open a pull
  request via the GitHub CLI (`--title`, `--base`, `--draft`).
- `--json` on `list`, `status`, `check`, and `doctor` for scripts, CI gates,
  and agents consuming Switchyard state directly.
- `fleet check --lines`: opt-in line-range collision refinement — same-file
  edits on disjoint lines are reported separately instead of blocking.
- `fleet clean --stale <days>`: also remove agents idle for that long (clean
  worktrees only; their branches are kept so the work stays recoverable).
- Worktree provisioning in `.fleetrc.json`: `copyOnSpawn` (files copied into
  every new worktree), `postSpawn` (setup command, e.g. `npm ci`), and
  `preMerge` (gate command, e.g. `npm test` — non-zero aborts `fleet merge`).
- `.fleetrc.json` accepts an editor `$schema` key, and the package ships
  `schema/fleetrc.schema.json` for it (autocomplete and validation).
- `fleet spawn` validates agent names up front: names that are invalid as git
  refs or reserved on Windows are rejected with a clear error.

### Changed

- Project name is **Switchyard**; it publishes to npm as
  `@switchyardhq/switchyard` (consolidated from `@switchyardhq/git-fleet`
  before first adoption — the scope makes the project's own name available
  even though unscoped `switchyard` is taken). The installed binary is
  `fleet`.

[Unreleased]: https://github.com/MohammedAlkindi/Switchyard/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/MohammedAlkindi/Switchyard/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/MohammedAlkindi/Switchyard/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/MohammedAlkindi/Switchyard/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/MohammedAlkindi/Switchyard/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/MohammedAlkindi/Switchyard/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/MohammedAlkindi/Switchyard/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MohammedAlkindi/Switchyard/releases/tag/v0.1.0
