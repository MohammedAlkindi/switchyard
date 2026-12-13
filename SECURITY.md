# Security Policy

## Supported versions

Switchyard is pre-1.0. Only the latest published version of
[`@switchyardhq/switchyard`](https://www.npmjs.com/package/@switchyardhq/switchyard) receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems. Instead, either:

- use GitHub's private vulnerability reporting on this repository
  ([Security → Report a vulnerability](https://github.com/MohammedAlkindi/Switchyard/security/advisories/new)), or
- email alkndymhmd692@gmail.com with `@switchyardhq/switchyard security` in the subject.

Include the `@switchyardhq/switchyard` version, your OS, a reproduction, and the impact as you
understand it. This is a solo-maintained project: you'll get an acknowledgment
within a few days, and confirmed issues ship as a patch release. You'll be
credited in the release notes unless you ask not to be.

## Scope

Switchyard shells out to `git` against repositories on the user's machine, so
the reports that matter most are:

- command or argument injection through agent names, branch names, file paths,
  or the contents of `.fleetrc.json` / `.fleet/state.json`;
- Switchyard writing or deleting files outside `.fleet/` and the repository it
  manages, without an explicit flag asking for it;
- any way a crafted repository (state file, worktree layout, or config) can
  make Switchyard execute commands the user didn't intend. `.fleetrc.json`
  commands (`postSpawn`, `preMerge`, `validate`) run shell commands by design,
  but only after the operator approves them with `fleet trust`. The same
  approval covers repository git config keys that run commands and, with
  `FLEET_GIT_HOOKS=1`, git hook files;
- Switchyard writing through a symlink, hard link or junction placed under
  `.fleet/`.

Worktrees are not a security boundary. An agent that is not sandboxed runs as
the operator, and can do directly what these checks stop fleet from doing on
its behalf. "Trust boundary" in `docs/architecture.md` lists what is and is
not covered.

A missed collision in `fleet check` is a correctness bug, not a vulnerability —
please file a regular issue for those.
