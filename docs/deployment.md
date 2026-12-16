# Deployment

Switchyard publishes to npm as [`@switchyardhq/switchyard`](https://www.npmjs.com/package/@switchyardhq/switchyard) — unscoped `switchyard` is taken, but the `@switchyardhq` scope makes the project's own name available, so the package name matches the project. The installed binary is `fleet`.

## Before any release

Every release requires all CI checks green on `main` — lint, typecheck, build, and tests (see `.github/workflows/ci.yml`). Locally that's:

```sh
npm run lint
npm run typecheck
npm run build
npm test
```

`prepublishOnly` re-runs lint, typecheck, and tests automatically, so `npm publish` refuses to ship a broken build — but don't rely on it as your first line of defense.

## Testing a local build before publishing

```sh
npm run build
npm link                 # installs the local build globally as `fleet`

mkdir /tmp/fleet-scratch && cd /tmp/fleet-scratch
git init -b main && git commit --allow-empty -m "init"
fleet spawn test-agent   # run through spawn → list → check → remove → clean
cd - && npm unlink -g @switchyardhq/switchyard
```

Walk the full command loop in the scratch repo, not just `--help` — the failure modes worth catching are git-behavior ones.

## Publishing a new version

First, move the `Unreleased` entries in [CHANGELOG.md](../packages/switchyard/CHANGELOG.md) under a
new version heading (dated, matching the version you're about to publish) and
commit that — the tag `npm version` creates should include the changelog.

```sh
npm version patch --workspace=packages/switchyard --no-git-tag-version   # or: minor | major
git commit -m "chore(release): 0.6.1" packages/switchyard package-lock.json
git push origin main
# wait for CI on main to pass, then:
git tag -a v0.6.1 -m "0.6.1"
git push origin v0.6.1
```

One version covers the whole package, ContextBill and AgentHQ included. After npm serves it, tag
the same commit `contextbill-v<version>`: `release-contextbill.yml` then publishes the `contextbill`
forwarding package from `release/contextbill-forwarder`, and refuses if the main package is not on
npm yet. `packages/contextbill` is private, so it cannot be published over the forwarder.
ContextBill's price tests fail 60 days after the prices were last read, so re-read them first if
they are close to that.

After npm serves the new version, update the site: `version` and `releasedContextbill` in
`apps/site/package.json`, then run `npm run build -w @switchyardhq/site`, which writes the
versions, changelog and command tables into the pages. Release status in words is hand-written.
Pushing `apps/site` to `main` deploys it, so doing this earlier would advertise a version nobody
can install. A command or option on `main` but not on npm goes in `sourceOnly` in that file.

The version lives in `packages/switchyard/package.json`. The root `package.json` has none, and
`npm version` does not commit or tag from a workspace, so the last two steps are by hand.

> [!IMPORTANT]
> If you bypass `npm version`'s git step — e.g. `npm version <type> --no-git-tag-version`
> to land the bump and the changelog move as one commit — you must create the tag
> **annotated**: `git tag -a v0.2.0 -m "0.2.0"`. `git push --follow-tags` pushes
> annotated tags *only*, so a lightweight `git tag v0.2.0` is silently left behind,
> the release workflow never fires, and nothing publishes — with no error to tell you.
> Either tag annotated, or push it explicitly with `git push origin v0.2.0`.

Pushing the `v*` tag triggers the release workflow (`.github/workflows/release-switchyard.yml`): it re-runs lint, typecheck, and the test suite, verifies the tag matches `package.json`, and publishes to npm with [provenance](https://docs.npmjs.com/generating-provenance-statements). It authenticates through npm trusted publishing: npmjs.com must name `release-switchyard.yml` as the trusted workflow (it was `release.yml` before the rename; check this before the next release), so no token is stored. If trusted publishing is not configured, it falls back to the `NPM_TOKEN` repository secret, a granular npm token with publish rights on `@switchyardhq/switchyard`. Those tokens expire, so rotate it from npmjs.com → Access Tokens when a publish fails with E404. A manual `npm publish` from a clean checkout still works as a fallback (`prepublishOnly` runs the same checks), but the workflow is the normal path — it can't publish uncommitted work.

Semver conventions for this package:

- **patch** — bug fixes, error-message improvements, doc-only changes shipped in the package.
- **minor** — new commands or new flags on existing commands, backwards-compatible.
- **minor, while the version is 0.x** — also anything that breaks existing usage, listed first in the changelog.
- **major, from 1.0 on** — anything that breaks existing usage: renamed/removed commands or flags, changed exit-code semantics, or a `state.json` schema change without a migration path (`version` field in the schema exists for this).

What ships to npm is the `files` list in `package.json`; `prepack` copies ContextBill and AgentHQ in.
`node scripts/smoke-pack.mjs` installs and upgrades the packed packages as a user would. `prepare` rebuilds `dist/` on publish, so there is no manual build step to forget.
