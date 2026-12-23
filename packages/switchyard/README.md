<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/MohammedAlkindi/switchyard/raw/main/assets/logo-dark.svg">
    <img src="https://github.com/MohammedAlkindi/switchyard/raw/main/assets/logo.svg" alt="Switchyard logo" width="140">
  </picture>
</p>

# Switchyard

> Switchyard is an independent, research-driven, open-source AI infrastructure project: local tools for running several coding agents on one Git repository. Give each agent its own worktree, see conflicts and run your tests before you merge, and see what each session is doing and what it would cost.

[![npm version](https://img.shields.io/npm/v/@switchyardhq/switchyard)](https://www.npmjs.com/package/@switchyardhq/switchyard)
[![license](https://img.shields.io/github/license/MohammedAlkindi/Switchyard)](https://github.com/MohammedAlkindi/switchyard/blob/main/LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/MohammedAlkindi/Switchyard/ci.yml?branch=main&label=CI)](https://github.com/MohammedAlkindi/Switchyard/actions/workflows/ci.yml)

| Part | What it does | Status |
| --- | --- | --- |
| **Fleet** (`fleet`) | Gives each agent its own worktree and branch, and reports conflicts between agents before you merge | Released on npm, before 1.0 |
| **[ContextBill](https://github.com/MohammedAlkindi/switchyard/blob/main/packages/contextbill/README.md)** (`switchyard cost`) | Reads your agents' session logs and works out what they would cost at API prices | Released on npm, before 1.0 |
| **[Review viewer](https://switchyardhq.vercel.app/review)** | Shows a Fleet report in your browser. Nothing is uploaded | Available |
| **[AgentHQ](https://github.com/MohammedAlkindi/switchyard/blob/main/packages/agenthq/README.md)** (`switchyard hq`) | A local page showing each session, whether it is waiting for you, and its estimated cost | Released on npm from 0.7.0, before 1.0 |
| [ContextBill web app](https://github.com/MohammedAlkindi/switchyard/blob/main/apps/web/README.md) | The same cost report in a browser | Not deployed. Source only |
| [CortexAI and its gateway](https://github.com/MohammedAlkindi/switchyard/blob/main/packages/cortexai/README.md) | Experiments. The gateway can answer with made-up text, so do not use it for real work | Not released |

Each part works alone. Together, Fleet owns the worktrees, ContextBill owns the prices, and AgentHQ reads both. There is no account and no telemetry.

This README describes the source on `main`, which can be ahead of npm. The [documentation](https://switchyardhq.vercel.app/docs) describes the released versions.

## Install

You need Node.js 18.17 or later and Git 2.31 or later. Git 2.38 or later is better: it lets Fleet test whether two branches would really conflict. Fleet's tests run on Windows, macOS and Linux.

```sh
npm install -g @switchyardhq/switchyard
fleet --version
switchyard --version
```

That one package has all three tools and both commands, `fleet` and `switchyard`. The npm package named `fleet` is a different project. Only AgentHQ needs a newer Node.js: 22.12 or later. If you already use the `contextbill` package, its command keeps working: it now installs this package and forwards to it.

The commands are the same in PowerShell, macOS Terminal and Linux shells.

## First run

```sh
cd your-repo
fleet init
git add .fleetrc.json .claude/skills/switchyard/SKILL.md AGENTS.md
git commit -m "Add Switchyard files"
fleet spawn claude
fleet spawn codex
```

`fleet init` adds a `.fleetrc.json`, a Claude Code skill and a short block in `AGENTS.md`. Commit them before you spawn: each agent's folder starts from your last commit, so files you have not committed are not in it. `fleet spawn` prints the folder it made for each agent. Start each agent in its own folder, then let them work and commit.

No agent at hand? Play both yourself: in each agent's folder, change the same line of the same file and commit it (`git commit -am "change"`), then run `fleet check` in your repository. [docs/try-it.md](https://github.com/MohammedAlkindi/switchyard/blob/main/docs/try-it.md) walks through it step by step, and [scripts/demo.sh](https://github.com/MohammedAlkindi/switchyard/blob/main/scripts/demo.sh) does it in a temporary folder.

```console
$ fleet list
┌────────┬──────────────┬──────┬───────┬─────────┬───────────┬───────────────┬─────────────────────────┐
│ AGENT  │ BRANCH       │ BASE │ +/-   │ CHANGES │ VALIDATED │ LAST ACTIVITY │ WORKTREE                │
├────────┼──────────────┼──────┼───────┼─────────┼───────────┼───────────────┼─────────────────────────┤
│ claude │ fleet/claude │ main │ +1/-0 │ clean   │ passed    │ just now      │ .fleet/worktrees/claude │
├────────┼──────────────┼──────┼───────┼─────────┼───────────┼───────────────┼─────────────────────────┤
│ codex  │ fleet/codex  │ main │ +1/-0 │ clean   │ —         │ just now      │ .fleet/worktrees/codex  │
└────────┴──────────────┴──────┴───────┴─────────┴───────────┴───────────────┴─────────────────────────┘

$ fleet check
1 collision risk detected:
┌───────────────┬───────────────┬───────────────┐
│ FILE          │ AGENTS        │ VERDICT       │
├───────────────┼───────────────┼───────────────┤
│ src/routes.ts │ claude, codex │ will conflict │
└───────────────┴───────────────┴───────────────┘
Verdicts from git merge-tree simulation of each agent pair's committed work; uncommitted edits can't be simulated and stay blocking.
```

`fleet check` exits with code 1 when it finds a collision, so scripts can stop on it.

When the check is clear, merge one agent at a time:

```sh
fleet diff claude      # read the changes
fleet merge claude     # merge into your current branch and remove the worktree
fleet undo             # roll that merge back if it was a mistake
```

To see what your sessions would cost, run `switchyard cost`. It reads Claude Code logs by default and writes `contextbill-report.html`; add `--source all` to include Codex. The figures are estimates at published API prices, not your bill.

## Which agents it works with

| | Claude Code | Codex | Cursor and others | Antigravity |
| --- | --- | --- | --- | --- |
| Fleet worktrees and checks | Yes | Yes | Any tool that works in a folder | Any tool that works in a folder |
| Instructions from `fleet init` | Skill and `AGENTS.md` | `AGENTS.md` | If it reads `AGENTS.md` | If it reads `AGENTS.md` |
| ContextBill cost | Yes | Yes, with `--source` | No | No |
| AgentHQ state | Read from its process record | Inferred from logs | No | Inferred from logs |

## Commands

| Command | What it does | Options |
| --- | --- | --- |
| `fleet init` | Set up the repository. Safe to run again after an upgrade | `--check` only verify, exit 1 if something is out of date; `--force` replace `.fleetrc.json`; `--json` |
| `fleet spawn <agent>` | Make a worktree in `.fleet/worktrees/<agent>` on a new branch `fleet/<agent>` | `--from <branch>` start from another branch |
| `fleet list` | Show every agent. Also names worktrees Fleet did not create | `--json` |
| `fleet status <agent>` | Show one agent in detail | `--json` |
| `fleet check` | Report files where two agents' work collides. Exits 1 if there are any | `--lines` only overlapping lines; `--semantic` also look for changed or deleted functions the other agent uses; `--files-only` flag any shared file; `--json` |
| `fleet diff <agent>` | Show an agent's changes | `--base <branch>` compare with another branch |
| `fleet sync <agent>` | Merge the base branch into an agent's branch. A conflict is undone, never left half-merged | `--all` |
| `fleet validate <agent>` | Run your `validate` command in the worktree and record the result for that commit | `--all`, `--json` |
| `fleet exec <agent> -- <command>` | Run a command in an agent's worktree | `--all` |
| `fleet merge <agent>` | Check for collisions, run `validate` and `preMerge`, merge into the current branch, then remove the agent | `--no-clean` keep the worktree and branch; `--semantic` refuse on `--semantic` findings; `--delete-branch` the default, spelled out |
| `fleet undo` | Roll back the last merge. One level only | |
| `fleet pr <agent>` | Push the branch and open a pull request with the [GitHub CLI](https://cli.github.com) | `--title <title>`, `--base <branch>`, `--draft` |
| `fleet remove <agent>` | Remove an agent's worktree. Keeps the branch | `--force` discard unsaved work; `--delete-branch` |
| `fleet clean` | Remove agents whose branches are already merged | `--dry-run`; `--stale <days>` also idle agents |
| `fleet watch` | `fleet list`, refreshed until you press Ctrl+C | `--interval <seconds>` |
| `fleet dashboard` | Agents, validation and collisions in one live view | `--once` print once and exit; `--interval <seconds>` |
| `fleet doctor` | Find differences between Fleet's records and your folders | `--fix` repair them, which can remove folders; `--json` |
| `fleet trust` | Show the commands this repository asks Fleet to run, and approve exactly those | `--check` |
| `fleet completion <shell>` | Print a completion script for `bash`, `zsh` or `fish` | |
| `fleet mcp` | Let an agent read Fleet's state. See [below](#use-it-from-an-ai-agent-mcp) | |

`--semantic` reads TypeScript, JavaScript and Python. TypeScript and JavaScript need the `typescript` package in your repository or next to Switchyard. ContextBill's options are in [its README](https://github.com/MohammedAlkindi/switchyard/blob/main/packages/contextbill/README.md).

### What a check can and cannot tell you

- With Git 2.38 or later, Fleet merges every pair of agents in memory. A file both changed that merges cleanly is listed but does not fail the check.
- Uncommitted changes cannot be merged in memory, so a shared file with uncommitted changes always counts as a collision.
- Two agents changing the same file is often fine, so Fleet tries the merge instead of warning about every shared file. [A replay of real merges](https://github.com/MohammedAlkindi/switchyard/blob/main/scripts/merge-replay/README.md) shows how many false alarms that saves.
- A clean check means the text merges. It does not mean the code works: one agent can change a function while another adds a call to the old version. Set `validate` to your tests so `fleet merge` runs them.
- Three agents can be clean in pairs and still conflict when you merge them one after another. Run `fleet check` again after each merge.
- Fleet merges each pair from the commit where the two branches split. If the base branch moved after one agent started, that agent's conflict with the new base commits shows up as a conflict with any agent that started later. Fleet then says which agent is behind: run `fleet sync` on it and check again.
- Fleet checks only the worktrees it made. It names the others but does not check them.

## Configuration

`.fleetrc.json` in the repository root is optional. An option on the command line wins over the file.

```json
{
  "$schema": "https://unpkg.com/@switchyardhq/switchyard/schema/fleetrc.schema.json",
  "defaultBase": "main",
  "copyOnSpawn": [".env"],
  "postSpawn": "npm ci",
  "validate": "npm test"
}
```

| Key | Meaning | Default |
| --- | --- | --- |
| `defaultBase` | Branch that `fleet spawn` starts from | The current branch |
| `copyOnSpawn` | Files to copy into each new worktree, such as an ignored `.env` | None |
| `postSpawn` | Command to run in a new worktree. If it fails, the worktree is kept | None |
| `preMerge` | Command to run before a merge. If it fails, nothing is merged | None |
| `validate` | Command to run for `fleet validate`, and before every `fleet merge` | None |
| `watchInterval` | Seconds between refreshes in `fleet watch` | 3 |
| `autoClean` | Also run `fleet clean` after each merge | `false` |

> [!NOTE]
> `postSpawn`, `preMerge` and `validate` run commands on your computer. Fleet runs them only after you approve them with `fleet trust`, and asks again if they change. Read them first in a repository you did not write. A worktree is not a sandbox: an agent can still do anything your account can. See [SECURITY.md](https://github.com/MohammedAlkindi/switchyard/blob/main/SECURITY.md).

## Use it from an AI agent (MCP)

`fleet mcp` lets an agent check for collisions before it edits a file. Add it to your MCP client:

```json
{
  "mcpServers": {
    "switchyard": { "command": "fleet", "args": ["mcp"] }
  }
}
```

Without a global install, use `"command": "npx"` and `"args": ["-y", "@switchyardhq/switchyard", "mcp"]`.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `fleet_list` | None | Every agent |
| `fleet_status` | `agent` | One agent in detail |
| `fleet_check` | `lines`, `semantic`, `filesOnly`, all optional | Collisions |
| `fleet_lock_status` | None | Whether a `fleet` command is changing the repository now |

The tools only read. An agent cannot create, merge or remove a worktree through them, so it has to ask you.

## Scripts and CI

`init`, `list`, `status`, `check`, `validate` and `doctor` take `--json`.

```sh
fleet check              # exits 1 when there is a collision
fleet validate --all     # exits 1 unless every agent passes
fleet dashboard --once   # one snapshot for a CI log
```

To look at a report in the [review viewer](https://switchyardhq.vercel.app/review), export both files together and open them there:

```sh
fleet list --json > agents.json
fleet check --json > collisions.json
```

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `Refusing to merge` | The message gives the reason. Usually another agent changed the same file: merge or remove that agent first, or resolve the overlap |
| `fleet list` shows no agents, but you have worktrees | Fleet tracks only folders made with `fleet spawn` |
| `fleet list` and your folders disagree | Run `fleet doctor`. Commit your work before `fleet doctor --fix` |
| `fleet undo` refuses | Something changed since the merge, such as a new commit, or a file it would overwrite. The message says which |
| A `fleet` command seems stuck | `fleet check` and `fleet merge` run Git for every pair of agents, which can take minutes on a slow or busy machine. Look for running `git` processes before you stop one |
| A `fleet` command was killed part-way | Run `fleet doctor`. It says what was left behind and how to finish or go back |
| `contextbill: no transcripts at`, from `switchyard cost` | The message names ContextBill even when you ran `switchyard cost`. Claude Code keeps its logs in `~/.claude/projects`. If yours are elsewhere, use `--root <dir>` |

## Uninstall

`npm uninstall -g @switchyardhq/switchyard contextbill` removes the commands. It leaves your repositories alone, so clean those up first, while you still have `fleet`:

1. Merge or save each agent's work, then run `fleet remove <agent>` for each one. Branches are kept unless you add `--delete-branch`.
2. Delete `.fleet/`, `.fleetrc.json`, `.claude/skills/switchyard/` and the block between the `switchyard:begin` and `switchyard:end` markers in `AGENTS.md`.
3. Delete `~/.switchyard/` if it exists. It holds the commands you approved with `fleet trust`, and the token AgentHQ makes for scripts that call it.

## AgentHQ

```sh
switchyard hq --open
```

It needs Node.js 22.12 or later. To run it from source instead:

```sh
git clone https://github.com/MohammedAlkindi/switchyard.git
cd switchyard
npm install
npm run build --workspace=packages/contextbill
npm run build --workspace=packages/switchyard
node packages/agenthq/agent-dashboard.js --open
```

It opens `http://127.0.0.1:7787`, which only your computer can reach. It does not start agents or answer their approval prompts.

## Try it and tell me

The most useful thing you can send is where you got stuck. [docs/try-it.md](https://github.com/MohammedAlkindi/switchyard/blob/main/docs/try-it.md) is a 10-minute test with the expected result of each step, and [scripts/demo.sh](https://github.com/MohammedAlkindi/switchyard/blob/main/scripts/demo.sh) runs the same story in a temporary folder. Report [a bug, a confusing first run, or a missing feature](https://github.com/MohammedAlkindi/switchyard/issues/new/choose).

## Contributing

Run `npm install`, then `npm test`. Tests use real temporary Git repositories, never mocks. See [CONTRIBUTING.md](https://github.com/MohammedAlkindi/switchyard/blob/main/CONTRIBUTING.md), [docs/architecture.md](https://github.com/MohammedAlkindi/switchyard/blob/main/docs/architecture.md) for the design, and [docs/deployment.md](https://github.com/MohammedAlkindi/switchyard/blob/main/docs/deployment.md) for releases.

## License

MIT © Mohammed Alkindi. See [LICENSE](https://github.com/MohammedAlkindi/switchyard/blob/main/LICENSE).
