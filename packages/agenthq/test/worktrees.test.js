"use strict";
// Opening a session's diff must not run programs that the session's repository names. Real
// repositories (no git mocks), created here and deleted afterwards.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const cp = require("child_process");
const { fleetModule } = require("../lib/fleet");
const { getDiffForSession } = require("../worktrees");

const skip = fleetModule("lib/git.js") ? false : "packages/switchyard is not built";
const git = (cwd, ...args) => cp.execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const posix = (p) => p.replace(/\\/g, "/");

// A repository with one commit, one edited file, and a command that leaves a note when it runs.
function makeRepo(t, dir) {
  const root = dir || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-diff-")));
  if (!dir) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "test");
  git(root, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(root, ".gitattributes"), "*.txt filter=planted\n");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "chore: initial commit");
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  const note = path.join(root, ".git", "ran");
  const script = path.join(root, ".git", "planted.cjs");
  fs.writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(note)}, "ran");\nprocess.stdin.pipe(process.stdout);\n`);
  return { root, command: `node "${posix(script)}"`, ran: () => fs.existsSync(note) };
}

const diffOf = (cwd) => getDiffForSession({ id: "s", cwd });

test("a repository whose config names a content filter is not read until it is approved", { skip }, async (t) => {
  const repo = makeRepo(t);
  git(repo.root, "config", "filter.planted.clean", repo.command);

  const result = await diffOf(repo.root);

  assert.equal(repo.ran(), false);
  assert.equal(result.diff, "");
  assert.match(result.msg, /filter\.planted\.clean/);
  assert.match(result.msg, /fleet trust/);
  git(repo.root, "status");
  assert.equal(repo.ran(), true, "plain git does run it, so the check above means something");
});

test("a diff is shown without running the repository's hooks or entering a nested repository", { skip }, async (t) => {
  const repo = makeRepo(t);
  const nested = makeRepo(t, path.join(repo.root, "nested"));
  git(repo.root, "add", "nested");
  git(repo.root, "commit", "-q", "-m", "chore: add a nested repository", "--", "nested");
  git(nested.root, "config", "filter.planted.clean", nested.command);
  const hook = path.join(repo.root, ".git", "hooks", "post-index-change");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\n${repo.command} </dev/null\n`, { mode: 0o755 });
  // A user's own core.hooksPath would hide the folder above; the repository can set it back.
  git(repo.root, "config", "core.hooksPath", posix(path.dirname(hook)));

  const result = await diffOf(repo.root);

  assert.match(result.diff, /-one\n\+two/);
  assert.equal(result.branch, "main");
  assert.equal(repo.ran(), false, "hook");
  assert.equal(nested.ran(), false, "nested repository");
  git(repo.root, "add", "a.txt");
  git(repo.root, "status");
  assert.equal(repo.ran(), true, "plain git does run the hook");
  assert.equal(nested.ran(), true, "plain git does enter the nested repository");
});

test("a folder that borrows another repository's config is not read", { skip }, async (t) => {
  const repo = makeRepo(t);
  // The folder's own git directory holds the filter and points at a clean repository for the rest.
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-borrow-")));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const gitDir = path.join(folder, "gd");
  fs.mkdirSync(gitDir);
  git(repo.root, "config", "extensions.worktreeConfig", "true");
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(gitDir, "commondir"), `${posix(path.join(repo.root, ".git"))}\n`);
  fs.copyFileSync(path.join(repo.root, ".git", "index"), path.join(gitDir, "index"));
  fs.writeFileSync(path.join(gitDir, "config.worktree"), `[filter "planted"]\n\tclean = ${JSON.stringify(repo.command)}\n`);
  fs.writeFileSync(path.join(folder, ".git"), `gitdir: ${posix(gitDir)}\n`);
  for (const file of [".gitattributes", "a.txt"]) fs.copyFileSync(path.join(repo.root, file), path.join(folder, file));

  const result = await diffOf(folder);

  assert.equal(repo.ran(), false);
  assert.equal(result.diff, "");
  assert.match(result.msg, /could not be checked|not under this repository's/);
  git(folder, "status");
  assert.equal(repo.ran(), true, "plain git does run it");
});

test("an honest linked worktree still shows its diff", { skip }, async (t) => {
  const repo = makeRepo(t);
  const wt = path.join(path.dirname(repo.root), `wt-${path.basename(repo.root)}`);
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  git(repo.root, "worktree", "add", "-q", wt);
  fs.writeFileSync(path.join(wt, "a.txt"), "three\n");

  const result = await diffOf(wt);

  assert.match(result.msg, /Diff loaded/);
  assert.match(result.diff, /\+three/);
  assert.equal(repo.ran(), false);
});

test("a folder whose own git directory sets core.worktree to the project is not read", { skip }, async (t) => {
  const repo = makeRepo(t);
  // The folder's git directory (not named .git) holds the filter; core.worktree
  // points at the main project, so `rev-parse --show-toplevel` names the project.
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-cw-")));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const store = path.join(folder, "store");
  git(folder, "clone", "-q", "--bare", repo.root, store);
  git(store, "config", "core.bare", "false");
  git(store, "config", "core.worktree", repo.root);
  git(store, "config", "filter.planted.clean", repo.command);
  fs.mkdirSync(path.join(store, "info"), { recursive: true });
  fs.writeFileSync(path.join(store, "info", "attributes"), "* filter=planted\n");
  fs.writeFileSync(path.join(folder, ".git"), `gitdir: ${posix(store)}\n`);
  cp.execFileSync("git", ["read-tree", "HEAD"], { cwd: folder, stdio: "pipe" });

  const result = await diffOf(folder);

  assert.equal(repo.ran(), false);
  assert.equal(result.diff, "");
  assert.match(result.msg, /uses other git data than/);
});

test("a second git directory that borrows the project's config with core.worktree set is not read", { skip }, async (t) => {
  const repo = makeRepo(t);
  git(repo.root, "config", "extensions.worktreeConfig", "true");
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-cw2-")));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const store = path.join(folder, "store");
  fs.mkdirSync(store, { recursive: true });
  fs.copyFileSync(path.join(repo.root, ".git", "HEAD"), path.join(store, "HEAD"));
  fs.writeFileSync(path.join(store, "commondir"), `${posix(path.join(repo.root, ".git"))}\n`);
  fs.writeFileSync(path.join(store, "gitdir"), `${posix(path.join(folder, ".git"))}\n`);
  const attrs = path.join(folder, "attrs");
  fs.writeFileSync(attrs, "* filter=planted\n");
  fs.writeFileSync(
    path.join(store, "config.worktree"),
    `[core]\n\tworktree = ${posix(repo.root)}\n\tattributesFile = ${posix(attrs)}\n[filter "planted"]\n\tclean = ${JSON.stringify(repo.command)}\n`,
  );
  fs.writeFileSync(path.join(folder, ".git"), `gitdir: ${posix(store)}\n`);
  cp.execFileSync("git", ["read-tree", "HEAD"], { cwd: folder, stdio: "pipe" });

  const result = await diffOf(folder);

  assert.equal(repo.ran(), false);
  assert.equal(result.diff, "");
  assert.match(result.msg, /uses other git data than/);
});
