"use strict";

const fs = require("fs");
const path = require("path");
const {
  HOME,
  MIN,
  HOUR,
  DAY,
  short,
  one,
  plain,
  verdict,
  pruneMetrics,
  BaseAdapter,
} = require("./base");
const cost = require("../lib/cost");
const { reconcile } = require("../lib/reconcile");

const CODEX_DIR =
  process.env.CODEX_SESSIONS_DIR ||
  process.env.CODEX_TRANSCRIPTS_DIR ||
  path.join(HOME, ".codex", "sessions");

const CODEX_CLI = process.env.CODEX_CLI || "codex";
const FULL_READ_MAX = 20 * 1024 * 1024;
const WINDOW = DAY;

// Tokens and dollars come from ContextBill's Codex parser and price table (lib/cost.js).
// codexCostOf reads the figure that scan() stores on each session's summary call.
function codexCostOf(c) {
  return c && typeof c.usd === "number" ? c.usd : 0;
}

function openTurn(st, at) {
  const t = st.turns[st.turns.length - 1];
  if (!t || t.e) {
    st.turns.push({ s: at, e: 0 });
    if (st.turns.length > 120) st.turns.shift();
  }
}

function closeTurn(st, at) {
  const t = st.turns[st.turns.length - 1];
  if (t && !t.e) t.e = Math.max(at, t.s);
}

class CodexAdapter extends BaseAdapter {
  constructor(options = {}) {
    super("codex", options);
    this.sessionsDir = options.sessionsDir || CODEX_DIR;
    this.cli = options.cli || CODEX_CLI;
    this.S = new Map();
    this.listing = [];
    this.listedAt = 0;
  }

  owns(sid) {
    return (
      [...this.S.values()].some((st) => st.id === sid) ||
      this.listing.some((f) => f.id === sid)
    );
  }

  fresh(file, id) {
    return {
      file,
      id,
      harness: "codex",
      off: 0,
      partial: false,
      mtime: 0,
      size: 0,
      title: "",
      agent: "",
      first: "",
      prompt: "",
      promptFull: "",
      promptAt: 0,
      cwd: "",
      branch: "",
      entry: "codex-cli",
      model: "gpt-4o",
      ctx: 0,
      ids: new Set(),
      tool: null,
      text: "",
      textAt: 0,
      last: null,
      asking: 0,
      errors: [],
      sched: "",
      peer: 0,
      doneAt: 0,
      calls: new Map(),
      pending: new Map(),
      tools: new Map(),
      peers: [],
      turns: [],
      lastEvt: 0,
      errLog: [],
      outs: [],
    };
  }

  feed(st, o) {
    if (!o || typeof o !== "object") return;
    const at = o.timestamp ? Date.parse(o.timestamp) || st.mtime : st.mtime;
    // Codex CLI and Desktop rollouts: {timestamp, type, payload}.
    if (o.payload && typeof o.payload === "object" && typeof o.type === "string") {
      this.feedRollout(st, o.type, o.payload, at);
      return;
    }

    const role = o.role || o.source;
    if (role === "user") {
      const text = typeof o.content === "string" ? o.content : JSON.stringify(o.content || "");
      if (!st.first) st.first = one(text, 240);
      st.prompt = one(text, 240);
      st.promptFull = text.slice(0, 4000);
      st.promptAt = at;
      st.last = { k: "prompt", at };
      st.lastEvt = at;
      openTurn(st, at);
      return;
    }

    if (role === "assistant") {
      const stepId = `step-${st.ids.size + 1}`;
      st.ids.add(stepId);
      if (o.model) st.model = o.model;

      const u = o.usage || {};
      const inp = u.prompt_tokens || u.input_tokens || 0;
      const out = u.completion_tokens || u.output_tokens || 0;
      const c = u.cached_tokens || u.cache_read_tokens || 0;
      const ctx = inp + c;
      if (ctx) st.ctx = ctx;

      st.calls.set(stepId, {
        at,
        model: st.model,
        inp,
        cw: 0,
        i: inp,
        c,
        o: out,
        lat: 0,
      });

      if (Array.isArray(o.tool_calls) && o.tool_calls.length) {
        for (const tc of o.tool_calls) {
          const fn = tc.function || tc;
          const tn = fn.name || "tool";
          st.tool = { name: tn, what: one(fn.arguments || "", 90), at };
          let t = st.tools.get(tn);
          if (!t) {
            t = { uses: [], done: [] };
            st.tools.set(tn, t);
          }
          t.uses.push(at);
        }
        st.last = { k: "tool", at };
      }

      if (o.content && typeof o.content === "string" && o.content.trim()) {
        st.text = o.content.trim();
        st.textAt = at;
        if (!o.tool_calls || !o.tool_calls.length) {
          const isDone = /\[done\]/i.test(o.content);
          st.last = { k: isDone ? "done" : "done_turn", at };
          st.doneAt = at;
          closeTurn(st, at);
        }
      }
      st.lastEvt = at;
      return;
    }

    if (role === "tool" || role === "function") {
      st.last = { k: "result", at };
      st.lastEvt = at;
    }
  }

  feedRollout(st, type, p, at) {
    if (type === "session_meta") {
      if (p.id) st.id = String(p.id);
      if (p.cwd) st.cwd = p.cwd;
      if (p.originator) st.entry = String(p.originator);
      return;
    }
    if (type === "turn_context") {
      if (p.cwd) st.cwd = p.cwd;
      if (p.model) st.model = String(p.model);
      return;
    }
    if (type === "event_msg") {
      if (p.type === "task_started") {
        const trig = p.turn_attribution && p.turn_attribution.turn_trigger;
        if (trig && /review|auto|schedul/i.test(trig) && !st.title) st.title = `Codex ${String(trig).replace(/_/g, " ")}`;
        st.last = { k: "prompt", at };
        st.lastEvt = at;
        st.promptAt = at;
        openTurn(st, at);
      } else if (p.type === "task_complete") {
        if (typeof p.last_agent_message === "string" && p.last_agent_message.trim()) {
          st.text = p.last_agent_message.trim();
          st.textAt = at;
        }
        st.last = { k: "done_turn", at };
        st.doneAt = at;
        closeTurn(st, at);
      } else if (p.type === "turn_aborted") {
        st.last = { k: "aborted", at };
        closeTurn(st, at);
      } else if (/approval_request$/.test(String(p.type || ""))) {
        st.last = { k: "approval", at };
        st.asking = at;
      } else if (p.type === "user_message" && typeof p.message === "string") {
        if (!st.first) st.first = one(p.message, 240);
        st.prompt = one(p.message, 240);
      }
      return;
    }
    if (type === "response_item") {
      if (p.type === "message" && p.role === "user" && Array.isArray(p.content)) {
        let text = p.content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join(" ").trim();
        // Codex prepends injected context (AGENTS.md, environment, mentioned files) as user
        // messages; the person's own words follow a "My request for Codex" heading when present.
        const req = /##\s*My request for Codex:?\s*([\s\S]*)$/i.exec(text);
        if (req) text = req[1].trim();
        else if (/^(#\s*AGENTS\.md instructions|#\s*Files mentioned|<)/i.test(text)) text = "";
        if (text) {
          if (!st.first) st.first = one(text, 240);
          st.prompt = one(text, 240);
        }
      } else if (p.type === "function_call" || p.type === "custom_tool_call") {
        const tn = String(p.name || "tool");
        st.tool = { name: tn, what: "", at };
        let t = st.tools.get(tn);
        if (!t) { t = { uses: [], done: [] }; st.tools.set(tn, t); }
        t.uses.push(at);
        st.last = { k: "tool", at };
        if (st.asking && st.last.k !== "approval") st.asking = 0;
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        st.last = { k: "result", at };
        st.asking = 0;
      }
      st.lastEvt = at;
    }
  }

  readNew(st) {
    if (st.size <= st.off) return;
    let start = st.off;
    if (start === 0 && st.size > FULL_READ_MAX) {
      start = st.size - FULL_READ_MAX;
      st.partial = true;
    }
    let fd;
    try {
      fd = fs.openSync(st.file, "r");
      const buf = Buffer.alloc(st.size - start);
      const n = fs.readSync(fd, buf, 0, buf.length, start);
      const lastNl = buf.subarray(0, n).lastIndexOf(10);
      if (lastNl < 0) return;
      for (const line of buf.subarray(0, lastNl).toString("utf8").split("\n")) {
        if (!line || line.length < 5) continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        this.feed(st, o);
      }
      st.off = start + lastNl + 1;
    } catch {
    } finally {
      if (fd !== undefined)
        try {
          fs.closeSync(fd);
        } catch {}
    }
  }

  // Rollouts live in <sessions>/YYYY/MM/DD/rollout-*.jsonl; older builds wrote them flat.
  // Only day folders inside the window are opened, so the walk stays a few readdirs.
  relist(now) {
    if (now - this.listedAt < 20e3 && this.listing.length) return;
    this.listedAt = now;
    const out = [];
    const add = (file, name) => {
      let st;
      try { st = fs.statSync(file); } catch { return; }
      if (now - st.mtimeMs > WINDOW) return;
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(name);
      out.push({ id: m ? m[1] : name.replace(/\.jsonl?$/, ""), file, mtime: st.mtimeMs });
    };
    const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
    for (const e of ls(this.sessionsDir)) if (e.isFile() && /\.jsonl?$/.test(e.name)) add(path.join(this.sessionsDir, e.name), e.name);
    const cutoff = new Date(now - WINDOW - DAY);
    const keyOf = (y, m, d) => y * 10000 + m * 100 + d;
    const minKey = keyOf(cutoff.getFullYear(), cutoff.getMonth() + 1, cutoff.getDate());
    for (const y of ls(this.sessionsDir)) {
      if (!y.isDirectory() || !/^\d{4}$/.test(y.name) || Number(y.name) < cutoff.getFullYear()) continue;
      for (const m of ls(path.join(this.sessionsDir, y.name))) {
        if (!m.isDirectory() || !/^\d{2}$/.test(m.name)) continue;
        for (const d of ls(path.join(this.sessionsDir, y.name, m.name))) {
          if (!d.isDirectory() || !/^\d{2}$/.test(d.name)) continue;
          if (keyOf(Number(y.name), Number(m.name), Number(d.name)) < minKey) continue;
          const dir = path.join(this.sessionsDir, y.name, m.name, d.name);
          // .jsonl.zst rollouts are compressed; reading them needs a decoder we do not ship.
          for (const f of ls(dir)) if (f.isFile() && /^rollout-.*\.jsonl$/.test(f.name)) add(path.join(dir, f.name), f.name);
        }
      }
    }
    this.listing = out;
  }

  scan(now, board = new Map()) {
    this.relist(now);
    const sessions = [];

    for (const f of this.listing) {
      if (now - f.mtime > WINDOW) continue;
      let st = this.S.get(f.file);
      if (!st) {
        st = this.fresh(f.file, f.id);
        this.S.set(f.file, st);
      }
      try {
        const s = fs.statSync(f.file);
        st.size = s.size;
        st.mtime = s.mtimeMs;
      } catch {
        continue;
      }
      this.readNew(st);

      const age = now - st.mtime;
      const L = st.last || {};
      let state;

      if (L.k === "done") state = "finished";
      else if (L.k === "done_turn") state = age < 6 * HOUR ? "waiting" : "idle";
      else if (L.k === "aborted") state = "stopped";
      else if (L.k === "tool" || L.k === "prompt" || L.k === "result" || L.k === "approval") state = age < 10 * MIN ? "working" : "stopped";
      else state = age < 10 * MIN ? "working" : "closed";
      if (state === "idle" && st.turns.length <= 1) continue;
      // Codex exposes no process registry we can read, so every Codex state is inferred.
      const v = reconcile({ transcriptState: state, askPending: L.k === "approval" && age < 6 * HOUR });
      state = v.state;
      // Tokens and dollars: ContextBill over the whole rollout, re-read only when it grew.
      if (st.priced === undefined || st.pricedSize !== st.size) {
        st.pricedSize = st.size;
        st.priced = null;
        if (st.size <= FULL_READ_MAX) {
          try { st.priced = cost.priceCodexRollout(fs.readFileSync(st.file, "utf8"), st.id); } catch { st.priced = null; }
        }
      }

      const turns = Math.max(st.ids.size, 1);
      pruneMetrics(st, now);

      const pr = st.priced;
      const u = pr ? pr.usage : null;
      const costInfo = pr ? cost.costLabel(pr) : { kind: "unavailable", text: st.size > FULL_READ_MAX ? "rollout too large to price here" : cost.loadError() || "not priced" };
      st.calls = new Map(pr ? [["total", { at: st.mtime, model: pr.models[0] || st.model, inp: u.input, cw: u.cacheWrite, i: u.input + u.cacheWrite, c: u.cacheRead, o: u.output, lat: 0, usd: pr.usd }]] : []);

      sessions.push({
        id: st.id,
        harness: "codex",
        kind: "codex",
        short: st.id.slice(0, 8),
        blocked: false,
        waitingFor: "",
        room: short(st.cwd || this.sessionsDir),
        repo: "",
        cwd: st.cwd || this.sessionsDir,
        helpers: [],
        attention: v.attention,
        note: v.note,
        evidence: v.evidence,
        confidence: v.confidence,
        metrics: {
          reqs: pr ? pr.turns : 0,
          in: u ? u.input + u.cacheWrite : 0,
          out: u ? u.output : 0,
          cache: u ? u.cacheRead : 0,
          tools: [],
          cost: pr ? pr.usd : 0,
          costKind: costInfo.kind,
          costNote: costInfo.text,
          toolN: 0,
          toolErr: 0,
          commits: 0,
          prs: 0,
          add: 0,
          del: 0,
        },
        stuck: null,
        errLog: [],
        tl: st.turns
          .filter((t) => !t.e || now - t.e < 12 * HOUR)
          .map((t) => [t.s, t.e || st.mtime]),
        errAt: [],
        outAt: [],
        peers: [],
        title: st.title || st.agent || one(st.first, 70) || `Codex Agent (${st.id.slice(0, 8)})`,
        where: short(st.cwd || this.sessionsDir),
        branch: "",
        entry: "codex",
        model: st.model,
        state,
        question: !!v.attention,
        since: st.promptAt || L.at || st.mtime,
        lastActive: st.mtime,
        activity:
          st.tool && state === "working"
            ? { name: st.tool.name, what: st.tool.what, at: st.tool.at }
            : null,
        said: one(plain(st.text), 420),
        prompt: one(st.prompt, 300),
        first: one(st.first, 300),
        turns,
        partial: st.partial,
        verdict: verdict(turns),
        ctx: st.ctx,
        errors10m: 0,
        subagents: 0,
        sched: "",
        peer: 0,
        files: [],
        transcript: short(st.file),
      });
    }

    return sessions;
  }

  // Agent HQ has no working channel into a Codex session yet (the supported ones are `codex app-server` and
  // hooks). These used to return ok: true without doing anything, so the UI reported messages as sent that
  // never were. Say so instead, and let the caller show the text for pasting.
  async deliver(sid, text) {
    return { ok: false, unsupported: true, msg: "Agent HQ cannot send messages to Codex sessions yet. Paste it into Codex yourself." };
  }

  async stop(sid) {
    return { ok: false, unsupported: true, msg: "Agent HQ cannot stop Codex sessions yet. Stop it in Codex." };
  }
}

module.exports = {
  CodexAdapter,
  codexCostOf,
};
