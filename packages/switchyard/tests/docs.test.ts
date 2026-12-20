import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Documented commands once drifted far enough from the CLI that eleven of them failed as
// written. These checks read the docs a user follows and compare them with the built CLI.

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO, file), 'utf8').replace(/\r\n/g, '\n');
const help = (...args: string[]) =>
  execFileSync(process.execPath, [CLI, ...args, '--help'], { encoding: 'utf8' });

const commands = new Map<string, string>();
for (const m of (help().split('Examples:')[0] ?? '').matchAll(/^ {2}([a-z]+) /gm)) {
  if (m[1] && m[1] !== 'help') commands.set(m[1], help(m[1]));
}

/** Code a reader could copy: fenced blocks line by line, and inline code spans. */
function code(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1] ?? '');
  const inline = [...markdown.replace(/^```[\s\S]*?^```/gm, '').matchAll(/`([^`\n]+)`/g)];
  return [...blocks.flatMap((b) => b.split('\n')), ...inline.map((m) => m[1] ?? '')];
}

/** What a reader could copy from a website page: the text of every code element, by line. */
function pageCode(html: string): string[] {
  return [...html.matchAll(/<code(?: [^>]*)?>([\s\S]*?)<\/code>/g)].flatMap((m) =>
    (m[1] ?? '')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .split('\n'),
  );
}

/** `fleet` commands and options in these lines that the CLI does not have. */
function unknownFleet(lines: string[]): string[] {
  const wrong: string[] = [];
  for (const line of lines) {
    const m = /^(?:\$ )?fleet ([a-z]+)\b(.*)$/.exec(line.trim());
    if (!m?.[1]) continue;
    const text = commands.get(m[1]);
    // What follows `--` belongs to the command being run, and # starts a comment.
    const own = (m[2] ?? '').split(/ -- | #/)[0] ?? '';
    const flags = own.match(/--[a-z-]+/g) ?? [];
    if (!text) wrong.push(`fleet ${m[1]}`);
    else wrong.push(...flags.filter((f) => !text.includes(f)).map((f) => `${m[1]} ${f}`));
  }
  return wrong;
}

// The changelog page is left out: it may name what a version removed.
const PAGES = readdirSync(path.join(REPO, 'apps/site/public')).filter(
  (f) => f.endsWith('.html') && f !== 'changelog.html',
);
const COST_CLI = path.join(REPO, 'packages/contextbill/dist/cli.js');

describe('documentation', () => {
  it.each(PAGES)('website page %s shows only fleet commands and options that exist', (page) => {
    expect(unknownFleet(pageCode(read(`apps/site/public/${page}`)))).toEqual([]);
  });

  it.skipIf(!existsSync(COST_CLI))('website pages show only contextbill options that exist', () => {
    const text = execFileSync(process.execPath, [COST_CLI, '--help'], { encoding: 'utf8' });
    const wrong = PAGES.flatMap((page) =>
      pageCode(read(`apps/site/public/${page}`))
        .filter((line) => /^(?:\$ )?(?:contextbill|switchyard cost) /.test(line.trim()))
        .flatMap((line) => line.match(/--[a-z-]+/g) ?? [])
        .filter((flag) => !text.includes(flag))
        .map((flag) => `${page}: ${flag}`),
    );
    expect(wrong).toEqual([]);
  });

  it.each(['README.md', 'docs/deployment.md', 'packages/switchyard/skills/switchyard/SKILL.md'])(
    '%s names only commands and options the CLI has',
    (file) => {
      expect(unknownFleet(code(read(file)))).toEqual([]);
    },
  );

  it('the README command table covers every command, with options that exist', () => {
    const rows = [...read('README.md').matchAll(/^\| `fleet ([a-z]+)[^`]*` \|(.*)\|$/gm)];
    expect(rows.map((r) => r[1]).sort()).toEqual([...commands.keys()].sort());
    const wrong = rows.flatMap((r) =>
      [...(r[2] ?? '').matchAll(/`(--[a-z-]+)/g)]
        .map((m) => m[1] ?? '')
        .filter((f) => !commands.get(r[1] ?? '')?.includes(f))
        .map((f) => `${r[1]} ${f}`),
    );
    expect(wrong).toEqual([]);
  });

  it.each([
    'README.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'docs/architecture.md',
    'docs/deployment.md',
    'packages/switchyard/CHANGELOG.md',
    'packages/contextbill/README.md',
    'packages/agenthq/README.md',
    'apps/web/README.md',
  ])('%s links only to files that exist', (file) => {
    const targets = [...read(file).matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)].map((m) => m[1]);
    const missing = targets.filter((t) => !existsSync(path.join(REPO, path.dirname(file), t ?? '')));
    expect(missing).toEqual([]);
  });
});
