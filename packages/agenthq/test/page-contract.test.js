"use strict";
// The page is plain script with no build step, so nothing else notices when the server
// stops sending a field the page reads. That happened once: one missing field threw in the
// middle of render(), and everything drawn after it, the "needs you" tray included, stopped.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agenthq-page-"));
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, ".claude");
process.env.AGENTHQ_CLAUDE_BIN = path.join(TMP, "no-such-bin", "claude");
process.env.AGENT_HQ_STATE_DIR = path.join(TMP, "state");
process.env.CODEX_SESSIONS_DIR = path.join(TMP, "codex");
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const UI = path.join(__dirname, "..", "agents-ui");
const { snapshot } = require("../agent-dashboard.js");

// Source of one top-level function: it starts in column 0 and ends at the first "}" there.
function body(file, name) {
  const s = fs.readFileSync(path.join(UI, file), "utf8").replace(/\r\n/g, "\n");
  const a = s.indexOf(`\nfunction ${name}(d`);
  assert.ok(a >= 0, `${file} has function ${name}(d`);
  return s.slice(a, s.indexOf("\n}\n", a));
}

for (const [file, name] of [["world.html", "render"], ["tray.js", "needsYou"], ["tray.js", "trayRender"], ["alerts.js", "alertsDiff"], ["timeline.js", "timelineRender"]]) {
  test(`${file} ${name}() reads only fields the server sends`, () => {
    const sent = new Set(Object.keys(snapshot()));
    const read = new Set([...body(file, name).matchAll(/(?<![\w.$])d\.([a-zA-Z]+)/g)].map((m) => m[1]));
    assert.ok(read.size > 0);
    assert.deepEqual([...read].filter((f) => !sent.has(f)), []);
  });
}
