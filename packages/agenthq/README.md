# AgentHQ

AgentHQ is a local dashboard for coding-agent sessions on one machine. It shows what each
Claude Code, Codex and Antigravity session is doing, the evidence for that, which sessions are
waiting on you, and what they cost. It is the observability view of Switchyard: Fleet owns
worktrees, ContextBill owns cost, and AgentHQ reads both.

AgentHQ does not start agents, answer approvals, or create, merge or delete worktrees. It can
send a message to, stop, or open a running Claude Code background session through the `claude`
CLI, and only when you click.

<p align="center">
  <img src="assets/hero-banner.svg" alt="AgentHQ office view" width="100%" />
</p>

## Run it

```sh
npm install -g @switchyardhq/switchyard
switchyard hq --open      # http://127.0.0.1:7787
switchyard hq --json      # one snapshot, then exit
```

From source:

```sh
npm run build -w contextbill            # cost engine
npm run build -w @switchyardhq/switchyard  # Fleet, for worktree data and diffs (optional)
node packages/agenthq/agent-dashboard.js --open   # http://127.0.0.1:7787
node packages/agenthq/agent-dashboard.js --json   # one snapshot, then exit
```

Node 22.12 or later. The server binds to 127.0.0.1 and checks the Host header. Actions need a
per-run token from the page.

## Where each figure comes from

Every session carries `evidence` (what decided its state) and `confidence`; the snapshot carries
`sources` with a status for each input.

| Figure | Source | Label |
|---|---|---|
| Claude Code state | `~/.claude/sessions/<pid>.json` (the runtime's own process record) plus a pid check; `claude agents --json` for background sessions, every 15 s | measured |
| Codex and Antigravity state | transcript only; no process record is readable | inferred |
| Waiting on you | a live process the runtime reports as `waiting` (permission prompt, question, input) or a live background session marked `blocked` | measured |
| Tokens | usage records in the transcript | measured |
| Dollars | ContextBill's dated `prices.json` applied to those tokens; the 5-minute and 1-hour cache-write split is priced as recorded | estimated |
| Unknown models | listed by name; the dollar total is a floor | partial |
| Gemini dollars | no sourced price table exists | unavailable |
| Worktrees | `<repo>/.fleet/state.json`, plus Fleet's `collectListings` once a minute | measured |

A session with no running process is shown as closed, whatever its transcript says. A reply that
ends in a question mark is not a request. A background session that ended while blocked is
listed under History, not under "needs you". Rules and their reasons: `lib/reconcile.js`.

A session's git diff is shown only where Fleet would work. When the repository's config names
commands that nobody approved, the page lists them instead, and `fleet trust` in that repository
approves them.

The Claude Code process record is internal to Claude Code, not a documented interface. If it
cannot be read, states fall back to the transcript and are labelled inferred.

## Layout

```text
agent-dashboard.js   HTTP + server-sent events, snapshot, /details page
lib/reconcile.js     state from evidence (pure)
lib/registry.js      Claude Code process records
lib/cost.js          ContextBill pricing
lib/fleet.js         Fleet worktree lifecycle (read-only)
adapters/            claude, codex, antigravity transcript readers
detectors.js         repeat-call and repeat-failure hints
worktrees.js         read-only diff for a session's files
agents-ui/           office view, "needs you" tray, timeline, cost panels
test/                node:test suites, hermetic (temp folders, stubbed CLI)
```

## Test

```sh
npm test -w @switchyardhq/agenthq
npm run lint -w @switchyardhq/agenthq
```

The Fleet and diff tests build real temporary git repositories. No test starts the real `claude` CLI.

## History

AgentHQ began as a separate repository and was merged here with its code history. Its research
notes are not part of this repository.
