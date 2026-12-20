import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, inject, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// What npm says would ship, from the pack in global-setup.ts. The `files` field is easy
// to get wrong, and a missing entry is only discovered after publishing.
const files = inject('packedFiles');

describe('published package contents', () => {
  it('ships the Claude Code skill', () => {
    // Shipping the skill is how the "check before editing" convention travels;
    // the tools alone cannot convey it.
    expect(files).toContain('skills/switchyard/SKILL.md');
  });

  it('ships a README and a LICENSE, with the README following the root one', () => {
    expect(files).toContain('README.md');
    expect(files).toContain('LICENSE');
    const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
    const root = path.join(ROOT, '..', '..');
    // npm resolves relative links against this package's folder, where docs/
    // and assets/ do not exist, so the copy points at GitHub instead.
    const repoUrl = 'https://github.com/MohammedAlkindi/switchyard';
    const expected = read(path.join(root, 'README.md'))
      .replace(/\]\((?!https?:|#|mailto:)([^)]+)\)/g, `](${repoUrl}/blob/main/$1)`)
      .replace(/src="(?!https?:)([^"]+)"/g, `src="${repoUrl}/raw/main/$1"`);
    expect(read(path.join(ROOT, 'README.md'))).toBe(expected);
    expect(read(path.join(ROOT, 'LICENSE'))).toBe(read(path.join(root, 'LICENSE')));
  });

  it('ships the compiled CLI and the config schema', () => {
    expect(files).toContain('dist/cli.js');
    expect(files).toContain('dist/commands/mcp.js');
    // `fleet init` reads the packaged skill at runtime; both must ship.
    expect(files).toContain('dist/commands/init.js');
    expect(files.some((f) => f.startsWith('schema/'))).toBe(true);
  });

  it('statically imports only declared runtime dependencies and node builtins', () => {
    // A devDependency imported at module top level crashes every command of an
    // installed CLI (`typescript` in semantic.js did exactly that). dist/ is
    // built by the global setup.
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const allowed = new Set([...Object.keys(pkg.dependencies), ...builtinModules]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (entry.name.endsWith('.js')) {
          const src = readFileSync(abs, 'utf8');
          // `import x from 'y'`, `import 'y'`, `export ... from 'y'` — not `import type` (erased) or dynamic import().
          for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm)) {
            const spec = (m[1] ?? m[2]) as string;
            if (spec.startsWith('.')) continue;
            const name = spec.startsWith('node:') ? spec.slice(5) : spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
            if (!allowed.has(name as string)) offenders.push(`${path.relative(ROOT, abs)}: ${spec}`);
          }
        }
      }
    };
    walk(path.join(ROOT, 'dist'));
    expect(offenders).toEqual([]);
  });

  it('does not ship tests, sources, or docs', () => {
    expect(files.some((f) => f.startsWith('tests/'))).toBe(false);
    expect(files.some((f) => f.startsWith('src/'))).toBe(false);
    expect(files.some((f) => f.startsWith('docs/'))).toBe(false);
  });
});

it('names this repository in both published packages, as npm provenance requires', () => {
  for (const directory of ['packages/switchyard', 'release/contextbill-forwarder']) {
    const manifest = path.join(ROOT, '..', '..', directory, 'package.json');
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { repository?: unknown };
    expect(pkg.repository, directory).toEqual({
      type: 'git',
      url: 'git+https://github.com/MohammedAlkindi/switchyard.git',
      directory,
    });
  }
});

// The package also carries ContextBill and AgentHQ, staged by `prepack`.
describe('the three parts in one package', () => {
  it('ships them, no gateway, and nothing AgentHQ writes locally', () => {
    // The setup leaves a stray secret in AgentHQ's .state folder while it packs.
    for (const needed of [
      'bin/switchyard.js',
      'contextbill/dist/cli.js',
      'contextbill/dist/index.d.ts',
      'contextbill/prices.json',
      'contextbill/package.json',
      'agenthq/agent-dashboard.js',
      'agenthq/package.json',
    ]) {
      expect(files).toContain(needed);
    }
    expect(files.filter((f) => /cortexai|gateway|(^|\/)\.|(^|\/)tests?\/|test-fixtures|\.map$|\.py$/.test(f))).toEqual([]);
  });
});
