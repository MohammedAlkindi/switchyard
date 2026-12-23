// The parts of the website that are written from somewhere else, so they cannot drift:
// the head, header, footer and documentation navigation, released versions, the command
// reference from the CLIs, and the changelog and security pages from the Markdown files in
// the repository.
//
// A page marks a generated part with <!-- gen:name --> ... <!-- /gen:name -->.

export const SITE = "https://switchyardhq.vercel.app";
export const REPO = "https://github.com/MohammedAlkindi/switchyard";
export const ISSUES = `${REPO}/issues/new/choose`;

const DESCRIPTION_HOME =
  "Give each coding agent its own folder and branch, see conflicts before you merge, and see what your sessions would cost. Free, open source and local.";

/** Every page: its title and description, its place in the documentation, and what it loads. */
export const PAGES = {
  index: { title: "Switchyard | Run several coding agents on one repository", description: DESCRIPTION_HOME },
  docs: {
    title: "Documentation | Switchyard",
    description: "Install Switchyard, run your first conflict check, and see what each of its three tools is for.",
    label: "Overview",
    product: true,
  },
  "ten-minute-test": {
    title: "A 10-minute test | Switchyard",
    description: "Try Switchyard on a spare repository. Each step says what you should see, so you know where it stops matching.",
    label: "Ten-minute test",
    product: true,
  },
  fleet: {
    title: "Fleet | Switchyard",
    description: "Give each coding agent its own folder and branch, find conflicts before you merge, then merge and clean up.",
    label: "Fleet",
    product: true,
  },
  contextbill: {
    title: "ContextBill | Switchyard",
    description: "Read the session logs Claude Code and Codex keep and estimate what that usage would cost at published API prices.",
    label: "ContextBill",
    product: true,
  },
  agenthq: {
    title: "AgentHQ | Switchyard",
    description: "A local page showing each Claude Code, Codex and Antigravity session, which are waiting for you, and their estimated cost.",
    label: "AgentHQ",
    product: true,
  },
  changelog: {
    title: "Changelog | Switchyard",
    description: "Released versions of Switchyard Fleet and ContextBill, and what changed in each.",
    label: "Changelog",
    group: "Project",
  },
  research: {
    title: "Research | Switchyard",
    description: "What has been measured about Switchyard, how it is designed, and where the limits are.",
    label: "Research",
    group: "Project",
  },
  security: {
    title: "Security | Switchyard",
    description: "How to report a security problem in Switchyard, which versions get fixes, and what is in scope.",
    label: "Security",
    group: "Project",
  },
  privacy: {
    title: "Privacy Policy | Switchyard",
    description: "What Switchyard reads, what it writes on your computer, and what this website does. The tools send no usage data.",
    label: "Privacy",
    group: "Project",
  },
  terms: {
    title: "Terms of Service | Switchyard",
    description: "Terms and license for Switchyard, a set of local tools for running several coding agents on one repository.",
    label: "Terms",
    group: "Project",
  },
  review: {
    title: "Fleet review | Switchyard",
    description:
      "Inspect agent worktrees, collision evidence and validation states. Build a deliberate review plan from a synthetic example or local fleet JSON reports.",
    script: "review.js",
  },
  404: {
    title: "Page not found | Switchyard",
    description: "This page does not exist. Go to the home page, the documentation or Fleet.",
    noindex: true,
  },
};

/** The pages that use the documentation layout, in reading order (the pager follows it). */
export const DOC_PAGES = ["docs", "ten-minute-test", "fleet", "contextbill", "agenthq", "changelog", "research", "security", "privacy", "terms"];

/** The documentation navigation. An entry is [label, "page" or "page#section"]. */
const DOCS_NAV = [
  ["Get started", [["Overview", "docs"], ["Install", "docs#install"], ["First run", "docs#quickstart"], ["Ten-minute test", "ten-minute-test"], ["Troubleshooting", "docs#troubleshooting"], ["Uninstall", "docs#uninstall"]]],
  ["Fleet", [["What it adds to git worktree", "fleet"], ["What a check tells you", "fleet#collision-engine"], ["Commands", "fleet#fleet-cli"], ["Configuration", "fleet#configuration"], ["Connect an agent (MCP)", "fleet#mcp-server"], ["Review viewer", "review"]]],
  ["ContextBill", [["Run it", "contextbill"], ["What the figures mean", "contextbill#contextbill-limits"], ["Options", "contextbill#options"]]],
  ["AgentHQ", [["Run it", "agenthq"], ["What it reads and changes", "agenthq#reads"]]],
  ["Project", [["Changelog", "changelog"], ["Research", "research"], ["Security", "security"], ["Privacy", "privacy"], ["Terms", "terms"]]],
];

const NAV = [
  ["fleet", "Fleet"],
  ["contextbill", "ContextBill"],
  ["agenthq", "AgentHQ"],
  ["docs", "Docs"],
  ["changelog", "Changelog"],
];
/** Pages that sit under a primary navigation item. */
const NAV_PARENT = { "ten-minute-test": "docs" };

const FOOTER_COLUMNS = [
  ["Tools", [["Fleet", "/fleet"], ["ContextBill", "/contextbill"], ["AgentHQ", "/agenthq"], ["Review viewer", "/review"]]],
  ["Docs", [["Install", "/docs#install"], ["First run", "/docs#quickstart"], ["Commands", "/fleet#fleet-cli"], ["Troubleshooting", "/docs#troubleshooting"]]],
  ["Project", [["Changelog", "/changelog"], ["Research", "/research"], ["Security", "/security"], ["GitHub", REPO, true]]],
  ["Legal", [["Privacy", "/privacy"], ["Terms", "/terms"]]],
];

export const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The address of a page, the way the site serves it: no extension. */
export const urlOf = (name) => (name === "index" ? "/" : `/${name}`);

/** Text of a heading, without its markup. */
const plain = (html) => html.replace(/<[^>]+>/g, "").trim();

const MARK = `<svg viewBox="0 0 26 26" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 13h6"/><path d="M8 13c4 0 5.5-6.5 9.5-6.5H24"/><path d="M8 13h16"/><path d="M8 13c4 0 5.5 6.5 9.5 6.5H24"/><circle cx="8" cy="13" r="1.6" fill="currentColor" stroke="none"/></svg>`;

export const head = (page) => {
  const p = PAGES[page];
  const address = page === "404" ? SITE : `${SITE}${urlOf(page)}`;
  const t = escapeHtml(p.title);
  const d = escapeHtml(p.description);
  return `<meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="theme-color" content="#ffffff" />
    <title>${t}</title>
    <meta name="description" content="${d}" />
    <link rel="canonical" href="${address}" />${p.noindex ? '\n    <meta name="robots" content="noindex" />' : ""}
    <meta property="og:title" content="${t}" />
    <meta property="og:description" content="${d}" />
    <meta property="og:url" content="${address}" />
    <meta property="og:type" content="website" />
    <meta property="og:image" content="${SITE}/og.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="Two coding agents on separate tracks that join at one file marked will conflict." />
    <meta name="twitter:card" content="summary_large_image" />
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="preload" href="/fonts/dm-sans-latin.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/styles.css" />
    <script type="module" src="/${p.script ?? "site.js"}"></script>`;
};

const navLinks = (page, ext) => {
  const current = NAV_PARENT[page] ?? page;
  return NAV.map(([name, label]) => `<a href="${urlOf(name)}"${name === current ? ' aria-current="page"' : ""}>${label}</a>`).concat(
    ext ? [`<a class="ext" href="${REPO}">GitHub</a>`] : [],
  );
};

export const header = (page) => `<header class="site-header">
        <div class="wrap header-row">
          <a class="brand" href="/" translate="no"${page === "index" ? ' aria-current="page"' : ""}>
            ${MARK}
            <span>Switchyard</span>
          </a>
          <nav class="nav-desktop" aria-label="Primary">
            ${navLinks(page, false).join("\n            ")}
          </nav>
          <details class="nav-mobile" data-menu>
            <summary>${`<svg viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2 5h14M2 9h14M2 13h14"/></svg>`}Menu</summary>
            <nav class="menu-panel" aria-label="Primary menu">
              ${navLinks(page, true).join("\n              ")}
            </nav>
          </details>
          <div class="header-actions">
            <a class="text-link ext" href="${REPO}">GitHub</a>
            <a class="btn btn-primary btn-sm" href="${DOC_PAGES.includes(page) ? "/docs#install" : "/#install"}">Install</a>
          </div>
        </div>
      </header>`;

export const footer = (page) => {
  const docs = DOC_PAGES.includes(page);
  const base = `<div class="footer-base${docs ? " flush" : ""}"><span>MIT license · Early release, before 1.0</span>${
    docs
      ? `<span><a href="/changelog">Changelog</a> · <a href="/security">Security</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></span>`
      : ""
  }</div>`;
  if (docs)
    return `<footer class="site-footer slim">
        <div class="wrap">
          ${base}
        </div>
      </footer>
      <p id="live" class="sr-only" role="status"></p>`;
  const columns = FOOTER_COLUMNS.map(
    ([title, items]) => `<div><h2>${title}</h2><ul>${items
      .map(([label, href, ext]) => `<li><a${ext ? ' class="ext"' : ""} href="${href}">${label}</a></li>`)
      .join("")}</ul></div>`,
  ).join("\n          ");
  return `<footer class="site-footer">
        <div class="wrap">
          <div class="footer-grid">
            <div>
              <a class="brand" href="/">${MARK}<span>Switchyard</span></a>
              <p>Switchyard is an independent, research-driven, open-source AI infrastructure project. Local tools for running several coding agents on one repository. No account, no telemetry.</p>
            </div>
            ${columns}
          </div>
          ${base}
        </div>
      </footer>
      <p id="live" class="sr-only" role="status"></p>`;
};

const entryHref = (target) => {
  const [name, hash] = target.split("#");
  return `${urlOf(name)}${hash ? `#${hash}` : ""}`;
};

/** The left navigation of the documentation. The first entry of a page that has no section is its own. */
export const docsNav = (page) =>
  DOCS_NAV.map(
    ([title, items]) => `<h2>${title}</h2>
      <ul>${items
        .map(([label, target]) => {
          const current = target === page ? ' aria-current="page"' : "";
          return `<li><a href="${entryHref(target)}"${current}>${label}</a></li>`;
        })
        .join("")}</ul>`,
  ).join("\n      ");

/** Docs / group / page, above the title. */
export const crumbs = (page) => {
  const p = PAGES[page];
  const parts = [`<a href="/docs">Docs</a>`];
  if (page === "docs") return `<p class="crumbs"><span>Docs</span></p>`;
  if (p.group) parts.push(`<span>${p.group}</span>`);
  parts.push(`<span>${p.label}</span>`);
  return `<p class="crumbs">${parts.join('<span aria-hidden="true">/</span>')}</p>`;
};

/**
 * The line under the title: which version the page describes, and where to report a problem.
 * The security page has none, because that link opens a public issue.
 */
export const pageTools = (page, version) => {
  if (page === "security") return "";
  const p = PAGES[page];
  const parts = [];
  if (p.product) parts.push(`<span>Describes <code>@switchyardhq/switchyard</code> ${version}, the version on npm.</span>`);
  parts.push(`<a class="ext" href="${ISSUES}">Report a problem with this page</a>`);
  return `<div class="page-tools">${parts.join("")}</div>`;
};

/** Previous and next page in reading order. */
export const pager = (page) => {
  const i = DOC_PAGES.indexOf(page);
  const link = (name, kind, word) =>
    `<a class="${kind}" href="${urlOf(name)}"><small>${word}</small><strong>${PAGES[name].label}</strong></a>`;
  const prev = i > 0 ? link(DOC_PAGES[i - 1], "prev", "Previous") : "";
  const next = i < DOC_PAGES.length - 1 ? link(DOC_PAGES[i + 1], "next", "Next") : "";
  return `<nav class="pager" aria-label="Previous and next page">${prev}${next}</nav>`;
};

/** "On this page", built from the page's own h2 headings (and, on the changelog, its versions). */
export function sideNav(page, html) {
  const groups = [];
  for (const m of html.matchAll(/<h2 id="([^"]+)">([\s\S]*?)<\/h2>|<summary id="([^"]+)">\s*([^<\s]+)/g)) {
    if (m[1]) groups.push({ id: m[1], text: plain(m[2]), subs: [] });
    else if (groups.length) groups[groups.length - 1].subs.push({ id: m[3], text: m[4] });
  }
  const items = groups
    .map(
      (g) =>
        `<li><a href="#${g.id}">${g.text}</a>${
          g.subs.length ? `<ul>${g.subs.map((s) => `<li><a href="#${s.id}">${s.text}</a></li>`).join("")}</ul>` : ""
        }</li>`,
    )
    .join("\n          ");
  return `<h2>On this page</h2>
        <ul>
          ${items}
        </ul>${page === "security" ? "" : `
        <div class="toc-extra"><a class="ext" href="${ISSUES}">Report a problem</a></div>`}`;
}

export const slug = (text) =>
  plain(text)
    .toLowerCase()
    .replace(/&[a-z]+;/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** A link written in a repository Markdown file, made to work on the site. */
function href(target, base) {
  if (/^(https?:|mailto:|#)/.test(target)) return target;
  return `${REPO}/blob/main/${new URL(target, `file:///${base}`).pathname.slice(1)}`;
}

function inline(text, base) {
  const code = [];
  return escapeHtml(text.replace(/`([^`]+)`/g, (_, c) => `\u0000${code.push(c) - 1}\u0000`))
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, to) => `<a href="${href(to, base)}">${label}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${escapeHtml(code[Number(i)])}</code>`);
}

/**
 * The Markdown these files use: headings, paragraphs, lists (one level of nesting), fenced
 * code and inline code, links and bold. `base` is the file's folder in the repository.
 * `heading(level, html)` renders a heading.
 */
export function markdown(source, base, heading) {
  const out = [];
  const lists = [];
  let para = [];
  let item = null;
  let code = null;

  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "), base)}</p>`);
    para = [];
  };
  const flushItem = () => {
    if (item !== null) out.push(`<li>${inline(item, base)}`);
    item = null;
  };
  const closeLists = (depth) => {
    flushItem();
    while (lists.length > depth) out.push(`</li></${lists.pop()}>`);
  };

  for (const line of source.replace(/\r\n/g, "\n").split("\n")) {
    if (code !== null) {
      if (/^\s*```/.test(line)) {
        out.push(`<pre tabindex="0"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
        code = null;
      } else code.push(line);
      continue;
    }
    // A link definition, like the list of version links that ends a changelog, is not text.
    if (/^\[[^\]]+\]: *\S/.test(line)) continue;
    const fence = /^\s*```/.test(line);
    const head = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (fence || head || line.trim() === "") {
      flushPara();
      if (line.trim() !== "" || item !== null) flushItem();
      if (fence) code = [];
      if (head) {
        closeLists(0);
        out.push(heading(head[1].length, inline(head[2], base)));
      }
      continue;
    }
    if (bullet) {
      flushPara();
      const tag = /\d/.test(bullet[2]) ? "ol" : "ul";
      const depth = bullet[1].length >= 2 && lists.length ? 2 : 1;
      flushItem();
      if (depth > lists.length) {
        lists.push(tag);
        out.push(`<${tag}>`);
      } else {
        closeLists(depth);
        out.push("</li>");
      }
      item = bullet[3];
      continue;
    }
    if (item !== null && /^\s+/.test(line)) item += ` ${line.trim()}`;
    else {
      closeLists(0);
      para.push(line.trim());
    }
  }
  flushPara();
  closeLists(0);
  return out.join("\n");
}

/** Released sections of a Keep a Changelog file, newest first. `Unreleased` is left out. */
export function releasedNotes(changelog, released) {
  return changelog
    .replace(/\r\n/g, "\n")
    .split(/^## /m)
    .slice(1)
    .map((block) => {
      const m = /^\[(\d+\.\d+\.\d+)\](?:\([^)]*\))?\s*-\s*(\d{4}-\d{2}-\d{2})\n([\s\S]*)$/.exec(block);
      return m && { version: m[1], date: m[2], body: m[3] };
    })
    .filter((r) => r && !newer(r.version, released));
}

export function newer(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** Commands and options from commander's `--help` text. `run(args)` returns that text. */
export function fleetCommands(run) {
  const list = run(["--help"]).split(/^Commands:\n/m)[1].split(/^\S/m)[0];
  const names = [...list.matchAll(/^ {2}([a-z][a-z-]*)/gm)].map((m) => m[1]).filter((n) => n !== "help");
  return names.map((name) => {
    const help = run([name, "--help"]);
    const usage = /^Usage: (.*)$/m.exec(help)[1].replace(/ \[options\]/, "");
    const summary = help.split("\n\n")[1].replace(/\n/g, " ").trim();
    const block = help.split(/^Options:\n/m)[1] ?? "";
    const options = [...block.split(/^\S/m)[0].matchAll(/^ {2}(?:-\w, )?(--[a-z-]+(?: <[^>]+>)?)/gm)]
      .map((m) => m[1])
      .filter((o) => o !== "--help");
    return { name, usage, summary, options };
  });
}

/** Options from ContextBill's own help text. */
export function contextbillOptions(help) {
  const block = help.replace(/\r\n/g, "\n").split(/^OPTIONS\n/m)[1].split(/^[A-Z]/m)[0];
  const out = [];
  for (const line of block.split("\n")) {
    // A long option leaves one space before its text, not two.
    const m = /^ {2}(-[-\w]+(?:,? ?-[-\w]+)?(?: <[^>]+>)?)(?:(?:\s{2,}|(?<=>) )(.*))?$/.exec(line);
    if (m) out.push({ option: m[1], text: m[2] ?? "" });
    else if (out.length && line.trim()) out[out.length - 1].text += ` ${line.trim()}`;
  }
  return out;
}

export function region(html, name, content) {
  const re = new RegExp(`(<!-- gen:${name} -->)[\\s\\S]*?(<!-- /gen:${name} -->)`, "g");
  return html.replace(re, (_, open, close) => `${open}\n      ${content}\n      ${close}`);
}

/**
 * A line may break after a hyphen, which turns "--source" into "--" and "source". Keep each
 * flag inside a code span whole. Blocks scroll instead, and spans already marked are left alone.
 */
export function keepFlags(html) {
  return html.replace(/(<pre\b[\s\S]*?<\/pre>)|<code>([^<]*)<\/code>/g, (all, block, text) =>
    block ? all : `<code>${text.replace(/(^|\s)(--?[a-z][\w-]*)/gi, '$1<span class="nb">$2</span>')}</code>`,
  );
}

/**
 * Give each cell of a table the name of its column, so that a table that stacks on a phone
 * still says what each value is. Tables that already have names are left alone.
 */
export function labelCells(html) {
  return html.replace(/<table\b[^>]*>[\s\S]*?<\/table>/g, (table) => {
    const heads = [...(/<thead>([\s\S]*?)<\/thead>/.exec(table)?.[1] ?? "").matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) => plain(m[1]));
    if (!heads.length || table.includes("data-label=")) return table;
    return table.replace(/<tbody>[\s\S]*<\/tbody>/, (body) =>
      body.replace(/<tr>[\s\S]*?<\/tr>/g, (row) => {
        let i = 0;
        return row.replace(/<td>/g, () => `<td data-label="${escapeHtml(heads[i++] ?? "")}">`);
      }),
    );
  });
}
