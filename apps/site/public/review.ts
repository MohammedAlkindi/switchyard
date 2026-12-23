import "./site.js";
import {
  decodeReport,
  gateFor,
  parseJSON,
  parseReports,
  planMarkdown,
} from "./report.js";
import type { Agent, Overlap, Report } from "./report.js";
const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;
const esc = (value: unknown) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] || c,
  );
const date = (value: string | null) =>
  value && Number.isFinite(Date.parse(value))
    ? new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(value))
    : "Not recorded";
/** A state word: a colored mark and the word, never color alone. */
const state = (tone: "conflict" | "clear" | "failed" | "quiet", word: string) =>
  `<span class="state ${tone}">${esc(word)}</span>`;
const gateState = (tone: "hold" | "review", label: string) =>
  state(tone === "hold" ? "conflict" : "clear", label);
const validationState = (value: Agent["validation"]) =>
  state(
    value === "passed"
      ? "clear"
      : value === "failed"
        ? "failed"
        : value === "stale"
          ? "conflict"
          : "quiet",
    value,
  );
const EXAMPLE_FAILED =
  "Could not load the example. Check your connection, then try again.";
let report: Report | undefined;
let synthetic = true;
let selected = new Set<string>();
let exported = false;
let filter = new URL(location.href).searchParams.get("filter") || "all";
let query = "";
let returnFocus: HTMLElement | null;
const dialogs = [
  $<HTMLDialogElement>("import-dialog"),
  $<HTMLDialogElement>("evidence-dialog"),
];
function openDialog(id: string) {
  returnFocus = document.activeElement as HTMLElement;
  $<HTMLDialogElement>(id).showModal();
}
for (const dialog of dialogs)
  dialog.addEventListener("close", () => {
    if (returnFocus?.isConnected) returnFocus.focus();
    else $("open-import").focus();
    if (dialog.id === "evidence-dialog") {
      const url = new URL(location.href);
      url.searchParams.delete("agent");
      history.replaceState({}, "", url);
    }
  });
function changed() {
  return (
    !exported &&
    (selected.size > 0 || !!$<HTMLTextAreaElement>("handoff-note").value)
  );
}
window.addEventListener("beforeunload", (event) => {
  if (changed()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
function progress() {
  const names = [...selected];
  $("plan-count").textContent = names.length
    ? `${names.length} agent${names.length === 1 ? "" : "s"} in the plan`
    : "No agents in the plan yet";
  $("plan-agents").textContent = names.length
    ? `In the plan: ${names.join(", ")}`
    : "Use “Add to plan” to choose agents.";
  $<HTMLButtonElement>("download-plan").disabled = !selected.size;
  document
    .querySelectorAll<HTMLInputElement>("[data-select]")
    .forEach(
      (input) => (input.checked = selected.has(input.dataset.select || "")),
    );
}
/** One word for each result, the same in the table and in an agent's details. */
const overlapState = (row: Overlap) =>
  state(
    "conflict",
    row.verdict === "conflicts"
      ? "Will conflict"
      : row.verdict === "uncommitted"
        ? "Uncommitted edits"
        : "Shared file",
  );
function overlapRows(rows: Overlap[], clean = false): string {
  return rows.length
    ? rows
        .map(
          (row) =>
            `<article class="overlap"><div class="item-heading"><code>${esc(row.file)}</code>${clean ? state("clear", "Merges cleanly") : overlapState(row)}</div><p>Agents: ${row.agents.map(esc).join(", ")}</p></article>`,
        )
        .join("")
    : "<p>No shared files recorded for this agent.</p>";
}
function showEvidence(name: string, restore = true) {
  if (!report) return;
  const agent = report.agents.find((agent) => agent.name === name);
  if (!agent) return;
  const gate = gateFor(agent, report);
  const collisions = report.check.collisions.filter((row) =>
    row.agents.includes(name),
  );
  const clean = (report.check.cleanMerges || []).filter((row) =>
    row.agents.includes(name),
  );
  $("evidence-body").innerHTML =
    `<div class="evidence-heading"><h2 id="evidence-title">${esc(agent.name)}</h2><p>${esc(agent.branch)} <span aria-hidden="true">→</span> ${esc(agent.baseBranch)}</p>${gateState(gate.tone, gate.label)}</div>
    <section class="gate-reasons" aria-label="Review findings"><ul>${gate.reasons.map((reason) => `<li>${esc(reason)}</li>`).join("")}</ul></section>
    <dl class="evidence-summary"><div><dt>Validation</dt><dd>${esc(agent.validation)}</dd></div><div><dt>Commits</dt><dd>${agent.ahead ?? "?"} ahead · ${agent.behind ?? "?"} behind</dd></div><div><dt>Uncommitted</dt><dd>${agent.uncommitted} files</dd></div></dl>
    <h3>Shared files</h3>${overlapRows(collisions)}${clean.length ? overlapRows(clean, true) : ""}
    <h3>Next checks</h3>${gate.commands.map((command, index) => `<div class="command-row"><code id="next-command-${index}">${esc(command)}</code><button class="copy" type="button" data-copy="next-command-${index}" aria-label="Copy ${esc(command)}">Copy</button></div>`).join("")}
    <p>Run in the original repository. This page executes nothing.</p>
    <details class="report-help"><summary>Snapshot details</summary><div><dl class="evidence-facts"><div><dt>Worktree</dt><dd><code>${esc(agent.worktreePath)}</code>${agent.worktreeMissing ? " · missing" : ""}</dd></div><div><dt>Validated</dt><dd>${esc(date(agent.validatedAt))}</dd></div><div><dt>Last activity</dt><dd>${esc(date(agent.lastActivity))}</dd></div><div><dt>Files touched</dt><dd>${report.check.agentFiles[name]} vs base</dd></div></dl><p>${report.check.prediction === "merge-tree" ? "Git tried each merge with committed work only. It cannot test uncommitted edits." : "Fleet listed the shared files and did not try the merges."} Export both reports again after changes.</p></div></details>
    <label class="selection"><input type="checkbox" data-select="${esc(name)}" ${selected.has(name) ? "checked" : ""}>Add to plan</label>`;
  if (synthetic) {
    const url = new URL(location.href);
    url.searchParams.set("agent", name);
    history.replaceState({}, "", url);
  }
  if (restore) openDialog("evidence-dialog");
}
function agentRow(agent: Agent) {
  if (!report) return "";
  const gate = gateFor(agent, report);
  const changes = agent.worktreeMissing
    ? state("conflict", "Missing worktree")
    : agent.uncommitted
      ? `${agent.uncommitted} uncommitted`
      : "Clean worktree";
  return `<tr><td class="gutter" aria-hidden="true"><span class="node ${gate.tone === "hold" ? "hold" : ""}"></span></td><th scope="row"><button type="button" class="agent-link" data-agent="${esc(agent.name)}">${esc(agent.name)}</button><span class="row-sub">${esc(agent.branch)}</span></th><td data-label="Review state">${gateState(gate.tone, gate.label)}</td><td data-label="Changes">${changes}<span class="row-sub">${agent.ahead ?? "?"} ahead / ${agent.behind ?? "?"} behind</span></td><td data-label="Validation">${validationState(agent.validation)}</td><td data-label="Files">${report.check.agentFiles[agent.name]}</td><td data-label="Plan"><label class="plan-add"><input type="checkbox" aria-label="Add to plan: ${esc(agent.name)}" data-select="${esc(agent.name)}" ${selected.has(agent.name) ? "checked" : ""}>Add to plan</label></td></tr>`;
}
function collisionStrip(current: Report) {
  const rows = current.check.collisions;
  if (!rows.length) {
    if (current.agents.length < 2) return "";
    const clean = current.check.cleanMerges?.length;
    const detail = clean
      ? `Git can merge the ${clean} shared file${clean === 1 ? "" : "s"} by itself`
      : clean === 0
        ? "No two agents changed the same file"
        : "";
    return `<ul class="strip"><li>${state("clear", current.check.prediction === "merge-tree" ? "No conflicts found" : "No shared files found")}<span>${detail}</span></li></ul>`;
  }
  return `<ul class="strip" aria-label="Files changed by more than one agent">${rows
    .map(
      (row) =>
        `<li>${overlapState(row)}<code>${esc(row.file)}</code><span>changed by ${row.agents.map(esc).join(" and ")}</span></li>`,
    )
    .join("")}</ul>`;
}
function renderRows() {
  if (!report) return;
  const rows = report.agents.filter(
    (agent) =>
      (filter === "all" ||
        (filter === "attention"
          ? gateFor(agent, report!).tone === "hold"
          : gateFor(agent, report!).tone === "review")) &&
      [agent.name, agent.branch]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const empty = $("board-empty");
  $("agent-rows").innerHTML = rows.map(agentRow).join("");
  $("board-table").hidden = rows.length === 0;
  empty.hidden = rows.length > 0;
  if (!rows.length) {
    empty.innerHTML = report.agents.length
      ? '<p>No agents match this view.</p><button type="button" class="btn btn-secondary" id="clear-filters">Clear filters</button>'
      : "<p>This report has no agents. Run <code>fleet spawn &lt;name&gt;</code> in your repository, then export both reports again.</p>";
  }
  $("row-count").textContent = report.agents.length
    ? `${rows.length} of ${report.agents.length} agents shown`
    : "No agents in this report.";
}
function render() {
  if (!report) return;
  const candidates = report.agents.filter(
    (agent) => gateFor(agent, report!).tone === "review",
  ).length;
  $("data-notice").textContent = synthetic
    ? "Example data. Each row is one agent's branch. Fleet makes this report, and this page only shows it."
    : "Your report, read in this tab only. Export both reports again after changes.";
  // The button brings the example back, so it is of no use while the example is shown.
  $("load-demo").hidden = synthetic;
  $("workspace").setAttribute("aria-busy", "false");
  $("workspace").innerHTML =
    `<h2 class="sr-only">Agent worktrees</h2><div class="filter-bar"><label><span class="sr-only">Show</span><select id="review-filter"><option value="all">All agents (${report.agents.length})</option><option value="attention">Needs attention (${report.agents.length - candidates})</option><option value="review">Review candidates (${candidates})</option></select></label><label><span class="sr-only">Find an agent</span><input id="agent-search" name="agent-search" autocomplete="off" type="search" placeholder="Find an agent…" value="${esc(query)}"></label><span class="detection-mode">How conflicts were found: ${report.check.prediction === "merge-tree" ? "Git tried each merge" : "shared files only"}</span></div>
  <div class="board"><div role="region" aria-label="Agent worktree snapshot" id="board-table" tabindex="0"><table><caption class="sr-only">Agent worktrees and evidence states. Select an agent name to inspect its recorded evidence.</caption><thead><tr><th scope="col"><span class="sr-only">Branch graph</span></th><th scope="col">Agent</th><th scope="col">Review state</th><th scope="col">Changes</th><th scope="col">Validation</th><th scope="col">Files</th><th scope="col">Plan</th></tr></thead><tbody id="agent-rows"></tbody></table></div><div class="board-empty" id="board-empty" hidden></div>${collisionStrip(report)}<div class="table-footer"><p id="row-count" role="status"></p><p>Select an agent to see the details.</p></div></div>
  <p class="legend"><strong>Needs attention:</strong> something is open, such as a conflict, uncommitted work, newer commits on the base branch, or no passing test run. The agent's details say what. <strong>Review candidate:</strong> nothing is open. <strong>Stale:</strong> the branch or the test command changed after the last test run.</p>`;
  $<HTMLDetailsElement>("plan-panel").hidden = false;
  if (!["all", "attention", "review"].includes(filter)) filter = "all";
  $<HTMLSelectElement>("review-filter").value = filter;
  $("review-filter").addEventListener("change", (event) => {
    filter = (event.target as HTMLSelectElement).value;
    const url = new URL(location.href);
    url.searchParams.set("filter", filter);
    history.replaceState({}, "", url);
    renderRows();
  });
  $("agent-search").addEventListener("input", (event) => {
    query = (event.target as HTMLInputElement).value;
    renderRows();
  });
  renderRows();
  if (!selected.size) $<HTMLDetailsElement>("plan-panel").open = false;
  progress();
}
function showLoadError() {
  $("data-notice").textContent = EXAMPLE_FAILED;
  $("workspace").setAttribute("aria-busy", "false");
  if (!report) {
    $("workspace").innerHTML =
      '<div class="state-box"><p>The example is not loaded.</p><button type="button" class="btn btn-secondary" id="retry-example">Try again</button></div>';
    $<HTMLDetailsElement>("plan-panel").hidden = true;
  }
}
async function loadExample() {
  if (
    changed() &&
    !confirm(
      "Replace this review? Download your plan first if you want to keep it.",
    )
  )
    return;
  $("data-notice").textContent = "Loading the example…";
  if (!report) $("workspace").setAttribute("aria-busy", "true");
  try {
    const response = await fetch("example.json");
    if (!response.ok) throw new Error(EXAMPLE_FAILED);
    const data = (await response.json()) as { agents: unknown; check: unknown };
    report = parseReports(data.agents, data.check);
    synthetic = true;
    selected = new Set();
    query = "";
    exported = false;
    $<HTMLTextAreaElement>("handoff-note").value = "";
    render();
    const name = new URL(location.href).searchParams.get("agent");
    if (name) showEvidence(name);
  } catch {
    showLoadError();
  }
}
$("load-demo").addEventListener("click", () => {
  void loadExample();
});
$("open-import").addEventListener("click", () => openDialog("import-dialog"));
$("handoff-note").addEventListener("input", () => (exported = false));
/** Read one report. The message names the file, because two are chosen at once. */
async function readReport(file: File, expected: string): Promise<unknown> {
  if (file.size > 1024 * 1024)
    throw new Error(
      `${file.name} is too large. Each report must be under 1 MB. Export a smaller fleet.`,
    );
  try {
    return parseJSON(decodeReport(new Uint8Array(await file.arrayBuffer())));
  } catch {
    throw new Error(
      `${file.name} is not valid JSON. Choose the ${expected} that Fleet wrote.`,
    );
  }
}
$("import-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const button =
    $("import-form").querySelector<HTMLButtonElement>("[type=submit]")!;
  const run = async () => {
    button.disabled = true;
    button.textContent = "Reading reports…";
    $("import-error").textContent = "";
    let wrong = "agents-file";
    try {
      const agentsFile = $<HTMLInputElement>("agents-file").files?.[0];
      const checkFile = $<HTMLInputElement>("check-file").files?.[0];
      if (!agentsFile || !checkFile) {
        if (agentsFile) wrong = "check-file";
        throw new Error("Choose both exported JSON reports.");
      }
      const agents = await readReport(agentsFile, "agents.json");
      wrong = "check-file";
      const check = await readReport(checkFile, "collisions.json");
      // fleet list writes a list, fleet check an object, so a swap is easy to tell.
      const listFirst = Array.isArray(agents);
      const listSecond = Array.isArray(check);
      if (!listFirst) wrong = "agents-file";
      if (!listFirst && listSecond)
        throw new Error(
          "The two files are swapped. Choose agents.json first and collisions.json second.",
        );
      if (!listFirst)
        throw new Error(
          `${agentsFile.name} is not an agent report. Choose the file that fleet list --json wrote.`,
        );
      if (listSecond)
        throw new Error(
          `${checkFile.name} is not a collision report. Choose the file that fleet check --json wrote.`,
        );
      wrong = "agents-file";
      const imported = parseReports(agents, check);
      if (
        changed() &&
        !confirm(
          "Replace this review? Download your plan first if you want to keep it.",
        )
      )
        return;
      report = imported;
      synthetic = false;
      selected = new Set();
      query = "";
      exported = false;
      $<HTMLTextAreaElement>("handoff-note").value = "";
      const url = new URL(location.href);
      url.searchParams.delete("agent");
      history.replaceState({}, "", url);
      render();
      $<HTMLDialogElement>("import-dialog").close();
    } catch (error) {
      $("import-error").textContent =
        error instanceof Error
          ? error.message
          : "Could not open reports. Export both again.";
      $(wrong).focus();
    } finally {
      button.disabled = false;
      button.textContent = "Inspect reports";
    }
  };
  void run();
});
document.addEventListener("click", (event) => {
  const target = event.target as Element;
  const close = target.closest<HTMLElement>("[data-close]");
  if (close) $<HTMLDialogElement>(close.dataset.close!).close();
  const agent = target.closest<HTMLElement>("[data-agent]");
  if (agent) showEvidence(agent.dataset.agent!);
  if (target.closest("#retry-example")) void loadExample();
  if (target.closest("#clear-filters")) {
    filter = "all";
    query = "";
    const url = new URL(location.href);
    url.searchParams.delete("filter");
    history.replaceState({}, "", url);
    $<HTMLSelectElement>("review-filter").value = "all";
    $<HTMLInputElement>("agent-search").value = "";
    renderRows();
    $<HTMLInputElement>("agent-search").focus();
  }
});
document.addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  if (input.dataset.select) {
    if (input.checked) selected.add(input.dataset.select);
    else selected.delete(input.dataset.select);
    exported = false;
    if (selected.size) $<HTMLDetailsElement>("plan-panel").open = true;
    progress();
  }
});
$("download-plan").addEventListener("click", () => {
  if (!report || !selected.size) return;
  const text = planMarkdown(
    report,
    [...selected],
    $<HTMLTextAreaElement>("handoff-note").value,
    synthetic,
  );
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/markdown;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "switchyard-review-plan.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  exported = true;
  $("download-status").textContent =
    "Plan downloaded. Run the checks again before you merge.";
});
// Keep imported data and notes out of URLs, browser storage and outbound requests.
void loadExample();
