# A 10-minute test

For someone who has never used Switchyard. Use a spare repository or a copy: this is early
software. Stop at the first step that confuses you, because that is the most useful report.

You need Node.js 18.17 or later, Git 2.38 or later, and two terminals. Fleet also runs on Git 2.31 to
2.37, but it cannot try a merge in advance there, so what you see differs from the table.

| # | Do this | You should see |
| --- | --- | --- |
| 1 | `npm install -g @switchyardhq/switchyard`, then `fleet --version` | A version number |
| 2 | In a Git repository with at least one commit: `fleet init`, then commit the files it made | A list of created files |
| 3 | `fleet spawn one`, then `fleet spawn two` | A folder for each |
| 4 | Ask an agent in each folder to change the same function, or edit it yourself. Commit in both folders | |
| 5 | `fleet check` | The shared file, marked `will conflict` |
| 6 | `fleet merge one` | A refusal that names the file |
| 7 | `fleet remove two`. It keeps the branch. Add `--force` only if the folder still has uncommitted changes, which it would throw away | `Removed agent two` |
| 8 | `fleet merge one` | `Merged fleet/one into` your branch |
| 9 | `fleet undo` | Your branch back where it was, and the folder for `one` restored |

Cost report: `switchyard cost` in any folder. It reads the logs Claude Code keeps on your computer
and sends nothing anywhere. With Node.js 22.12 or later, `switchyard hq --open` shows your agent
sessions on a local page.

## What to report

[Open an issue](https://github.com/MohammedAlkindi/switchyard/issues/new/choose) with:

- the step where you stopped, what you expected, and what you saw;
- your operating system, and the output of `fleet --version`, `node --version` and `git --version`;
- whether you would use it again on real work, and what is missing if not.

Remove private paths, code and prompts first. Issues are public. For a security problem, follow
[SECURITY.md](../SECURITY.md) instead.

## No agent at hand

[scripts/demo.sh](../scripts/demo.sh) plays both agents in a temporary folder. On Windows, run it
in Git Bash:

```sh
bash scripts/demo.sh
```
