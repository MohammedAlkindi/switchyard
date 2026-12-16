// Copies the built ContextBill and AgentHQ into this package so one tarball carries all
// three parts. Run by `prepack`; `postpack` removes the copies. The sources stay in
// packages/contextbill and packages/agenthq, each tested on its own.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, '..');
const repo = path.resolve(pkgDir, '..', '..');
const outCost = path.join(pkgDir, 'contextbill');
const outHq = path.join(pkgDir, 'agenthq');

const clean = () => {
  rmSync(outCost, { recursive: true, force: true });
  rmSync(outHq, { recursive: true, force: true });
};

if (process.argv[2] === 'clean') {
  clean();
  process.exit(0);
}

clean();
const built = spawnSync('npm', ['run', 'build', '--workspace=packages/contextbill'], {
  cwd: repo,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (built.status !== 0) {
  console.error('stage-parts: building ContextBill failed');
  process.exit(1);
}

const mainPkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));

// ContextBill: compiled JavaScript and type declarations, the price table, and a
// package.json so `contextbill --version` reads the one shared version.
const cbSrc = path.join(repo, 'packages', 'contextbill');
cpSync(path.join(cbSrc, 'dist'), path.join(outCost, 'dist'), {
  recursive: true,
  filter: (src) => !src.endsWith('.map'),
});
cpSync(path.join(cbSrc, 'prices.json'), path.join(outCost, 'prices.json'));
writeFileSync(
  path.join(outCost, 'package.json'),
  JSON.stringify({ name: 'contextbill', version: mainPkg.version, type: 'module' }, null, 2) + '\n',
);

// AgentHQ: an allow list, so a developer's own `.state/` (AgentHQ's secrets) or any
// other stray file can never be packed.
const hqSrc = path.join(repo, 'packages', 'agenthq');
mkdirSync(outHq, { recursive: true });
for (const entry of ['agent-dashboard.js', 'detectors.js', 'worktrees.js', 'adapters', 'agents-ui', 'lib']) {
  cpSync(path.join(hqSrc, entry), path.join(outHq, entry), {
    recursive: true,
    filter: (src) => !path.basename(src).startsWith('.'),
  });
}
// The package is ESM; AgentHQ is CommonJS.
writeFileSync(path.join(outHq, 'package.json'), '{ "type": "commonjs" }\n');
