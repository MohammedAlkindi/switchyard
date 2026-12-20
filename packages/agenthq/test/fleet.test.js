"use strict";
// Fleet lifecycle against a real temporary git repository (no git mocks, as in the rest of
// the monorepo). The repository and its worktree are created here and deleted afterwards.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const cp = require("child_process");
const fleet = require("../lib/fleet");

const git = (cwd, ...args) => cp.execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const BUILT = fs.existsSync(path.resolve(__dirname, "..", "..", "switchyard", "dist", "commands", "list.js"));

function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-fleet-")));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "test");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "chore: initial commit");
  const wt = path.join(root, ".fleet", "worktrees", "claude");
  git(root, "worktree", "add", "-q", "-b", "fleet/claude", wt, "main");
  fs.writeFileSync(path.join(wt, "b.txt"), "two\n");
  git(wt, "add", "b.txt");
  git(wt, "commit", "-q", "-m", "feat: add b");
  fs.writeFileSync(path.join(wt, "c.txt"), "dirty\n");
  fs.writeFileSync(path.join(root, ".fleet", "state.json"), JSON.stringify({
    version: 1,
    agents: { claude: { name: "claude", branch: "fleet/claude", baseBranch: "main", worktreePath: ".fleet/worktrees/claude", createdAt: "2026-12-14T00:00:00.000Z" } },
  }));
  return { root, wt };
}

test("locate maps the main checkout and an agent worktree to the Fleet repository", (t) => {
  const { root, wt } = makeRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const norm = (p) => p.replace(/\\/g, "/");
  assert.deepEqual(fleet.locate(path.join(root, "sub", "dir")) && fleet.locate(root), { root: norm(root), agent: "" });
  assert.deepEqual(fleet.locate(path.join(wt, "deep")), { root: norm(root), agent: "claude" });
  assert.equal(fleet.locate(os.tmpdir()), null);
});

test("repoLifecycle reads state.json at once and Fleet's own listing on the next read", { skip: BUILT ? false : "packages/switchyard is not built" }, async (t) => {
  const { root } = makeRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = fleet.repoLifecycle(root);
  assert.equal(first.error, "");
  assert.equal(first.agents.length, 1);
  assert.equal(first.agents[0].name, "claude");
  assert.equal(first.agents[0].ahead, null, "not measured until Fleet answers");
  // Until Fleet answers, however slow the machine is at starting git.
  for (let i = 0; i < 6000 && !(fleet._cache.get(root) || {}).at; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal((fleet._cache.get(root) || {}).error, "");
  const second = fleet.repoLifecycle(root);
  const a = second.agents[0];
  assert.equal(a.ahead, 1);
  assert.equal(a.behind, 0);
  assert.equal(a.uncommitted, 1);
  assert.equal(a.worktreeMissing, false);
  assert.equal(a.validation, "none");
  assert.equal(a.detail.source, "fleet collectListings");
});

test("a repository without Fleet state reports why", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-nofleet-"));
  const r = fleet.repoLifecycle(root);
  assert.equal(r.agents.length, 0);
  assert.match(r.error, /state\.json/);
  fs.rmSync(root, { recursive: true, force: true });
});
