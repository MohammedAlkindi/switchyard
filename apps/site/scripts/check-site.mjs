// Fails on what a visitor would hit: a link or anchor that goes nowhere, an internal link that
// still ends in .html (it would cost a redirect), a repeated id, a page without a title,
// description, canonical address or single h1, raw Markdown, a table rule that leaks to every
// table, and a second :root.
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

export async function checkPages(dir) {
  const problems = [];
  const pages = new Map();
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".html"))) {
    const html = (await readFile(path.join(dir, file), "utf8")).replace(/<!--[\s\S]*?-->/g, "");
    pages.set(file, { html, ids: [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]) });
  }
  for (const [file, { html, ids }] of pages) {
    const bad = (message) => problems.push(`${file}: ${message}`);
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) bad(`id "${id}" is used twice`);
    if (!/<html lang="en">/.test(html)) bad("no lang");
    if (!/<meta\s+name="viewport"/.test(html)) bad("no viewport");
    if (!/<title>[^<]+<\/title>/.test(html)) bad("no title");
    if (!/<meta\s+name="description"\s+content="[^"]{20,}"/.test(html)) bad("no description");
    if (!/<link\s+rel="canonical"\s+href="https:\/\//.test(html)) bad("no canonical address");
    const h1 = html.match(/<h1[\s>]/g)?.length ?? 0;
    if (h1 !== 1) bad(`${h1} h1 headings`);
    const prose = html.replace(/<(pre|code|script|style)[\s>][\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, "");
    const raw = /\]\(|\[[^\]\n]+\]: *\S|\*\*\S/.exec(prose);
    if (raw) bad(`raw Markdown: ${prose.slice(raw.index, raw.index + 60)}`);
    for (const [, target] of html.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
      if (/^(https?:|mailto:|data:)/.test(target)) continue;
      const [address, anchor] = target.split("#");
      const name = (address ?? "").split("?")[0] ?? "";
      if (/\.html$/.test(name)) bad(`internal link ends in .html: ${target}`);
      const clean = name === "" ? file.replace(/\.html$/, "") : name === "/" ? "index" : name.replace(/^\//, "");
      const to = pages.has(`${clean}.html`) ? `${clean}.html` : clean;
      if (pages.has(to)) {
        if (anchor && !pages.get(to).ids.includes(anchor)) bad(`no anchor ${target}`);
      } else if (!existsSync(path.join(dir, to))) bad(`no file ${target}`);
    }
  }
  try {
    const css = (await readFile(path.join(dir, "styles.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
    // One block of tokens. A media query may change a token, so only a top-level :root counts.
    if ((css.match(/^:root\s*\{/gm) ?? []).length !== 1) problems.push("styles.css: not exactly one top-level :root");
    for (const rule of css.matchAll(/([^{}]+)\{/g)) {
      for (const selector of (rule[1] ?? "").split(",")) {
        const s = selector.trim();
        if (/(^|\s)(td|th)(:first-child|:last-child)/.test(s) && !/\.(t-[a-z]+|table-wrap|board|viewer)\b/.test(s))
          problems.push(`styles.css: "${s}" is not scoped to a table class`);
      }
    }
  } catch {
    problems.push("styles.css is missing");
  }
  return problems;
}
