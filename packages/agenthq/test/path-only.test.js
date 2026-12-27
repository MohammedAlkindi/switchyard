"use strict";

const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

// Other systems look for a program only on PATH.
test("git runs from PATH, not from a session's folder", { skip: process.platform !== "win32" }, async () => {
  // Some shells set this, Claude Code's among them. Agent HQ has to set it itself.
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  const { gitExec } = require("../worktrees.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-planted-"));
  try {
    cp.execFileSync("git", ["init", "-q"], { cwd: dir });
    // A small, harmless program that ships with Windows, under git's name.
    fs.copyFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "HOSTNAME.EXE"), path.join(dir, "git.exe"));

    const r = await gitExec(["rev-parse", "--is-inside-work-tree"], dir);

    assert.equal(r.out.trim(), "true");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
