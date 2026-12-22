# Governance

Switchyard is an independent, research-driven, open-source project with one maintainer, Mohammed Alkindi.
This file says who decides and how to propose a change. It will change when the project has more
maintainers.

## Who decides

The maintainer decides what is merged and released, and sets the roadmap. Changes to how Switchyard
behaves are recorded in the commit history and in the changelog, with the reason.

## How to propose a change

- Bugs, confusing first runs and feature ideas: open an issue with one of the
  [issue forms](https://github.com/MohammedAlkindi/switchyard/issues/new/choose). Issues are the one channel.
- A change to how Fleet behaves, to its state file (`.fleet/state.json`) or to its dependencies: open an issue
  before writing code. [CONTRIBUTING.md](CONTRIBUTING.md) says what a pull request needs.
- A claim backed by measurement, such as how often a check is wrong: bring the data and the method, so that
  someone else can rerun it. The [research](research/) folder shows the form.
- Security problems: follow [SECURITY.md](SECURITY.md), never a public issue.

## What comes first before 1.0

New features wait. Fixes, documentation, tests, outside validation and research come first. The research
questions are in [research/2026-12-research-roadmap.md](research/2026-12-research-roadmap.md).

## Releases

Only the maintainer publishes. [docs/deployment.md](docs/deployment.md) has the process.

## Conduct

Everyone taking part follows [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
