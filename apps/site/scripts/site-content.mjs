// The parts of the website that are written from somewhere else, so they cannot drift:
// the header, footer and side navigation, released versions, the command reference from
// the CLIs, and the changelog and security pages from the Markdown files in the repository.
//
// A page marks a generated part with <!-- gen:name --> ... <!-- /gen:name -->.

export const SITE = "https://switchyardhq.vercel.app";
export const REPO = "https://github.com/MohammedAlkindi/switchyard";

const NAV = [
  ["fleet", "Fleet"],
  ["contextbill", "ContextBill"],
  ["agenthq", "AgentHQ"],
  ["docs", "Docs"],
  ["review", "Review"],
  ["changelog", "Changelog"],
];
const FOOTER = [
  ["docs", "Docs"],
  ["changelog", "Changelog"],
  ["security", "Security"],
  ["research", "Research"],
  ["privacy", "Privacy"],
  ["terms", "Terms"],
];

export const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const links = (list, page) =>
  list
    .map(([name, label]) => {
      const current = name === page ? ' aria-current="page"' : "";
      return `<a href="${name}.html"${current}>${label}</a>`;
    })
    .concat(`<a href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>`);

export const header = (page) => `<header class="topbar">
        <a class="brand" href="/" translate="no">
          <svg class="brand-icon" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
            <path d="M5 3v10a4 4 0 0 0 4 4h6M15 3v4a4 4 0 0 1-4 4H5" fill="none" stroke="currentColor" stroke-width="2" />
            <circle cx="5" cy="3" r="2" />
            <circle cx="15" cy="3" r="2" />
            <circle cx="15" cy="17" r="2" />
          </svg>
          Switchyard
        </a>
        <nav aria-label="Primary">
          ${links(NAV, page).join("\n          ")}
        </nav>
      </header>`;

export const footer = (page) => `<footer class="footer">
        <a class="brand" href="/">Switchyard</a>
        <p>Local tools for running several coding agents on one repository.</p>
        <div class="footer-links">
          ${links(FOOTER, page).join("\n          ")}
        </div>
      </footer>`;

/** Text of a heading, without its markup. */
const plain = (html) => html.replace(/<[^>]+>/g, "").trim();

/** Side navigation built from the page's own h2 headings. */
export function sideNav(html) {
  const items = [...html.matchAll(/<h2 id="([^"]+)">([\s\S]*?)<\/h2>/g)].map(
    ([, id, text]) => `<li><a class="docs-nav-link" href="#${id}">${plain(text)}</a></li>`,
  );
  return `<div class="docs-nav-group">
              <span class="docs-group-title">On this page</span>
              <ul class="docs-nav-links">
                ${items.join("\n                ")}
              </ul>
            </div>`;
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
    const m = /^ {2}(-[-\w]+(?:,? ?-[-\w]+)?(?: <[^>]+>)?)(?:\s{2,}(.*))?$/.exec(line);
    if (m) out.push({ option: m[1], text: m[2] ?? "" });
    else if (out.length && line.trim()) out[out.length - 1].text += ` ${line.trim()}`;
  }
  return out;
}

export function region(html, name, content) {
  const re = new RegExp(`(<!-- gen:${name} -->)[\\s\\S]*?(<!-- /gen:${name} -->)`, "g");
  return html.replace(re, (_, open, close) => `${open}\n      ${content}\n      ${close}`);
}
