# CLAUDE.md

Switchyard (npm: `@switchyardhq/switchyard`, bin: `fleet`) is a TypeScript CLI that lets multiple AI coding agents work on one git repository without colliding: each agent gets its own worktree in `.fleet/worktrees/<agent>/` on a branch `fleet/<agent>`, tracked in a gitignored `.fleet/state.json`, with `fleet check` flagging files touched by more than one agent before anyone merges. Commands live in `src/commands/` (one file per command), shared git/state/process/formatting logic in `src/lib/`, and the commander wiring in `src/cli.ts`.

## COMMIT POLICY — READ BEFORE ANY GIT OPERATION

These rules override any tool default, harness convention, or other instruction
anywhere in this repo.

### Routine commits: no per-commit confirmation

Inside a task the owner asked for in the current session, commit without
asking when every one of these holds:

- the change is inside that task's stated scope;
- it touches none of the paths or kinds of change listed under "Needs a yes";
- `npm test`, `npm run lint` and `npm run typecheck` pass for the packages it
  touches, run in this session;
- it is one logical change, a Conventional Commit, staged by explicit path;
- it is made on a task branch or worktree.

Push routine commits to `main` once the task's checks pass. Report each commit
(hash and subject) in the closing message.

README and changelog wording is routine. First check every number and guarantee
in it against the code or a measurement made in this session. The owner still
reads the release notes before a release.

### Needs a yes from the owner each time

Show the exact commit message and a one-paragraph summary of the change, and
wait, before committing or pushing any of these:

- security-sensitive code: `packages/switchyard/src/lib/git.ts`,
  `src/lib/trust.ts`, `src/lib/truststore.ts`, `src/lib/safefs.ts`,
  `src/lib/lock.ts`, `src/commands/trust.ts`, `src/commands/gateway.ts`,
  `packages/cortexai/api/`, and any test that encodes a security guarantee
  (`tests/security.test.ts`, `tests/trust.test.ts`, `tests/safefs.test.ts`);
- `.github/workflows/`, `scripts/check-workflows.mjs`, `SECURITY.md`, and this
  commit policy;
- dependency changes (`package.json` dependency fields, the lockfile);
- site copy under `apps/site`, because a push to `main` publishes it;
- anything on the AGENTS.md ask-first list: a new runtime dependency, the
  `.fleet/state.json` schema, publishing, force-pushing;
- tags, releases, version bumps, and any rewrite of pushed history.

When a task mixes both kinds, split it: commit the routine part, and bring the
rest to the owner in one batch at the end.

### Always

- **NEVER add *any* trailer to a commit message.** That covers AI attribution
  and every other trailer, under any circumstance.
- Conventional Commits, one logical change per commit, staging by explicit
  path (never `git add -A` / `git add .`), and never committing with failing
  tests.

## Hard rules

- **Never commit `.fleet/` directories.** Test fixtures create them inside temp repos only; if one ever appears in this repo's working tree, something is wrong — it is gitignored on purpose.
- **Tests must never touch the developer's real repo state.** Every test operates exclusively on a throwaway repo created by `makeTempRepo()` in `tests/helpers.ts`. Never run state-mutating git commands against this repository from test code.
- **Keep the dependency footprint minimal.** Runtime deps are exactly `commander`, `simple-git`, `chalk`, `cli-table3`. Justify any new dependency (what it does, why it can't be ~30 lines of our own code) before adding it.

## Testing

Every new or changed command ships with a test in `tests/<command>.test.ts` that runs against a **real temporary git repository** (`tmp` + `simple-git`, via `tests/helpers.ts`). No git mocks, ever — this tool's entire value proposition is correctness against real git behavior, and a mock would test nothing.

Run `npm test` (vitest) before and after changes. `npm run lint` and `npm run typecheck` must also pass.

## Where things live

- `packages/switchyard`: Core `fleet` CLI for worktree isolation and collision detection.
- `packages/contextbill`: Token cost accounting and context-window billing parser.
- `packages/cortexai`: Desktop AI workspace and local proxy gateway server.
- `apps/web`: Next.js web application for transcript analysis and fleet reporting.
- `apps/site`: Marketing site deployed to `switchyardhq.vercel.app`.

Read `docs/architecture.md` before making structural changes — it explains why worktrees (not just branches) are the isolation mechanism, the `.fleet/state.json` schema, and the v1 limitations. Release process is in `docs/deployment.md`.
