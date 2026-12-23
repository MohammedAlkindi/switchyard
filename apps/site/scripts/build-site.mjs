// Writes the generated parts of public/*.html, compiles the scripts and checks the pages.
// The output is committed; CI runs this again and fails if it changes anything.
import fs from "node:fs";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";
import * as c from "./site-content.mjs";
import { checkPages } from "./check-site.mjs";

const root = new URL("../", import.meta.url);
const repo = new URL("../../", root);
const read = async (url) => (await readFile(url, "utf8")).replace(/\r\n/g, "\n");

// The versions on npm. Raise them only after npm serves the new release.
const pkg = JSON.parse(await read(new URL("package.json", root)));
const released = { switchyard: pkg.version, contextbill: pkg.releasedContextbill };
for (const [name, version] of Object.entries(released)) {
  const source = JSON.parse(await read(new URL(`packages/${name}/package.json`, repo))).version;
  if (c.newer(version, source)) throw new Error(`the site says ${name} ${version}, the source is ${source}`);
}

const table = (cls, head, rows) => `<div class="table-wrap">
        <table class="${cls}">
          <thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead>
          <tbody>
            ${rows.map((r) => `<tr>${r.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("\n            ")}
          </tbody>
        </table>
      </div>`;
const code = (s) => `<code>${c.escapeHtml(s)}</code>`;
const prose = (s) => c.escapeHtml(s).replace(/`([^`]+)`/g, "<code>$1</code>");
// Every command's usage line in one block, above the table that explains them.
const synopsis = (usages) => `<div class="code">
        <div class="code-bar"><span>Usage of every command</span></div>
<pre tabindex="0" role="group" aria-label="Usage of every fleet command"><code><span class="out">${usages.map((u) => c.escapeHtml(u)).join("\n")}</span></code></pre>
      </div>`;

// The tables are read from the source build. A command or option that is on main but not
// on npm yet goes in `sourceOnly` (such as "fleet export" or "--since <date>") so it is marked.
const sourceOnly = new Set(pkg.sourceOnly ?? []);
const mark = (key, html) => (sourceOnly.has(key) ? `${html} (not released)` : html);

// The command reference needs the built CLIs. CI builds both; a deploy that has not keeps
// the committed tables, which CI has already compared.
const cli = (name) => fileURLToPath(new URL(`packages/${name}/dist/cli.js`, repo));
const help = (file) => (args) =>
  execFileSync(process.execPath, [file, ...args], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", COLUMNS: "200" },
  });
const references = {};
if (fs.existsSync(cli("switchyard"))) {
  const commands = c.fleetCommands(help(cli("switchyard")));
  references["fleet-commands"] =
    synopsis(commands.map((x) => x.usage)) +
    "\n      " +
    table(
      "t-cmd",
      ["Command", "What it does", "Options"],
      commands.map((x) => [
        mark(`fleet ${x.name}`, code(x.usage)),
        prose(x.summary),
        x.options.map((o) => mark(o, code(o))).join(" "),
      ]),
    );
} else console.warn("Fleet is not built: keeping the committed command table");
if (fs.existsSync(cli("contextbill"))) {
  references["contextbill-options"] = table(
    "t-opt",
    ["Option", "What it does"],
    c.contextbillOptions(help(cli("contextbill"))(["--help"])).map((x) => [mark(x.option, code(x.option)), prose(x.text)]),
  );
} else console.warn("ContextBill is not built: keeping the committed option table");

const changelog = [];
for (const [name, label] of [
  ["switchyard", "Switchyard (Fleet)"],
  ["contextbill", "ContextBill"],
]) {
  const notes = c.releasedNotes(await read(new URL(`packages/${name}/CHANGELOG.md`, repo)), released[name]);
  changelog.push(`<h2 id="${name}">${label}</h2>`);
  for (const [i, note] of notes.entries()) {
    const body = c.markdown(note.body, `packages/${name}/`, (_, html) => `<h3>${html}</h3>`);
    // The newest release is open; older ones are one step deeper.
    changelog.push(`<details class="release"${i === 0 ? " open" : ""}>
<summary id="${name}-${note.version}">${note.version} <span>${note.date}</span></summary>
${body}
</details>`);
  }
}

// The page has its own title, so the file's first heading is left out. The address gets a link.
const security = c
  .markdown(await read(new URL("SECURITY.md", repo)), "", (level, html) =>
    level === 1 ? "" : `<h2 id="${c.slug(html)}">${html}</h2>`,
  )
  .replace(/\bemail ([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/, 'email <a href="mailto:$1">$1</a>');

const publicDir = new URL("public/", root);
for (const file of (await readdir(publicDir)).filter((f) => f.endsWith(".html"))) {
  const page = file.replace(/\.html$/, "");
  if (!c.PAGES[page]) throw new Error(`${file} is not listed in PAGES (site-content.mjs)`);
  const url = new URL(file, publicDir);
  let html = await read(url);
  html = c.region(html, "head", c.head(page));
  html = c.region(html, "header", c.header(page));
  html = c.region(html, "footer", c.footer(page));
  if (c.DOC_PAGES.includes(page)) {
    html = c.region(html, "docsnav", c.docsNav(page));
    html = c.region(html, "crumbs", c.crumbs(page));
    html = c.region(html, "pagetools", c.pageTools(page, released.switchyard));
    html = c.region(html, "pager", c.pager(page));
  }
  for (const [name, content] of Object.entries(references)) html = c.region(html, name, content);
  html = c.region(html, "changelog", changelog.join("\n"));
  html = c.region(html, "security", security);
  html = c.region(html, "sidenav", c.sideNav(page, html));
  html = html.replace(
    /(<!-- v:(switchyard|contextbill) -->)[^<]*(<!-- \/v -->)/g,
    (_, open, name, close) => `${open}${released[name]}${close}`,
  );
  await writeFile(url, c.keepFlags(c.labelCells(html)));
}

// Search engines: every page, at its address without the extension.
const pages = (await readdir(publicDir)).filter((f) => f.endsWith(".html")).map((f) => f.slice(0, -5)).filter((p) => p !== "404");
const address = (page) => (page === "index" ? `${c.SITE}/` : `${c.SITE}/${page}`);
await writeFile(new URL("sitemap.xml", publicDir), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.sort().map((p) => `  <url><loc>${address(p)}</loc></url>`).join("\n")}
</urlset>
`);
await writeFile(new URL("robots.txt", publicDir), `User-agent: *\nAllow: /\nSitemap: ${c.SITE}/sitemap.xml\n`);

const tsc = ["node_modules/typescript/bin/tsc", "../../node_modules/typescript/bin/tsc"]
  .map((p) => fileURLToPath(new URL(p, root)))
  .find((p) => fs.existsSync(p));
execFileSync(process.execPath, [tsc, "-p", fileURLToPath(new URL("public/tsconfig.json", root))], {
  stdio: "inherit",
});

const problems = await checkPages(fileURLToPath(publicDir));
if (problems.length) throw new Error(`site check failed:\n  ${problems.join("\n  ")}`);
