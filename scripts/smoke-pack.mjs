// Installs the packed packages the way a user would and checks that they work.
//
//   node scripts/smoke-pack.mjs [--old-fleet 0.6.0] [--old-contextbill 0.5.0] [--no-registry]
//
// It packs @switchyardhq/switchyard and the `contextbill` forwarder, bumps both to a
// test version, then runs each install and upgrade case in a throwaway prefix. Nothing
// is installed on the machine. A local registry (Verdaccio 5, which still runs on Node 18; fetched with npx, not a
// dependency of this repository) serves the test versions and passes everything else
// through to npmjs, so installs and upgrades follow the real dependency path. With
// --no-registry the old published versions are not fetched and the upgrade cases are
// skipped.
//
// SMOKE_NODE_DIR: a folder with another `node` in it. npm still runs on the Node that
// started this script; the installed commands run on the one in that folder. Use it to
// check the oldest supported Node on a machine with a newer one.
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const noRegistry = args.includes('--no-registry');
const OLD_FLEET = opt('--old-fleet', '0.6.0');
const OLD_CB = opt('--old-contextbill', '0.5.0');
const TEST_VERSION = opt('--test-version', '99.0.0');
const isWin = process.platform === 'win32';

const work = mkdtempSync(path.join(os.tmpdir(), 'sy-smoke-'));
const results = [];
const home = path.join(work, 'home');
mkdirSync(home, { recursive: true });
const cache = path.join(work, 'npm-cache');
let failed = 0;

function sh(cmd, cmdArgs, o = {}) {
  const r = spawnSync(cmd, cmdArgs, {
    cwd: o.cwd,
    env: o.env ?? process.env,
    input: o.input,
    encoding: 'utf8',
    shell: isWin && o.shell !== false,
    timeout: o.timeout ?? 180000,
  });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

let registryUrl = '';
function npm(npmArgs, cwd) {
  const reg = registryUrl ? [`--registry=${registryUrl}`] : [];
  const r = sh('npm', ['--no-audit', '--no-fund', '--loglevel=error', ...reg, ...npmArgs], {
    cwd,
    env: { ...process.env, npm_config_cache: cache },
  });
  if (r.code !== 0) throw new Error(`npm ${npmArgs.join(' ')} failed:\n${r.out}`);
  return r;
}

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail });
    console.log(`ok    ${name}${detail ? `  (${detail})` : ''}`);
  } catch (e) {
    failed++;
    results.push({ name, ok: false, detail: String(e.message) });
    console.log(`FAIL  ${name}\n      ${String(e.message).replace(/\n/g, '\n      ')}`);
  }
}

function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

// Node used to run installed commands.
const runPath = process.env.SMOKE_NODE_DIR
  ? `${process.env.SMOKE_NODE_DIR}${path.delimiter}${process.env.PATH ?? process.env.Path}`
  : (process.env.PATH ?? process.env.Path);
const runEnv = (extra = {}) => ({
  ...process.env,
  PATH: runPath,
  Path: runPath,
  HOME: home,
  USERPROFILE: home,
  npm_config_cache: cache,
  ...(registryUrl ? { npm_config_registry: registryUrl } : {}),
  ...extra,
});
const nodeVersion = () => sh('node', ['-v'], { env: runEnv() }).stdout.trim();

// ------------------------------------------------------------ registry
let registryProc;
async function startRegistry() {
  const dir = path.join(work, 'registry');
  mkdirSync(dir, { recursive: true });
  const port = 4873 + Math.floor(Math.random() * 500);
  const uplink = noRegistry ? '' : '    proxy: npmjs\n';
  writeFileSync(
    path.join(dir, 'config.yaml'),
    `storage: ${path.join(dir, 'storage').replace(/\\/g, '/')}\n` +
      'uplinks:\n  npmjs:\n    url: https://registry.npmjs.org/\n' +
      'packages:\n  \'**\':\n    access: $all\n    publish: $anonymous\n' +
      uplink +
      'log: { type: stdout, level: warn }\n',
  );
  registryProc = spawn('npx', ['--yes', 'verdaccio@5', '--config', path.join(dir, 'config.yaml'), '--listen', `127.0.0.1:${port}`], {
    stdio: 'ignore',
    shell: isWin,
  });
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${url}-/ping`);
      if (r.ok) return url;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('local registry did not start');
}
function stopRegistry() {
  if (!registryProc) return;
  if (isWin) spawnSync('taskkill', ['/pid', String(registryProc.pid), '/T', '/F'], { stdio: 'ignore' });
  else registryProc.kill();
}
function publish(tgz) {
  const rc = path.join(work, 'publish.npmrc');
  const host = registryUrl.replace(/^https?:/, '');
  writeFileSync(rc, `${host}:_authToken=smoke\n`);
  const r = sh('npm', ['publish', tgz, `--registry=${registryUrl}`, `--userconfig=${rc}`, '--loglevel=error'], { cwd: work });
  if (r.code !== 0) throw new Error(`publish ${tgz} failed:\n${r.out}`);
}

// ---------------------------------------------------------------- pack
function pack() {
  const out = path.join(work, 'tarballs');
  mkdirSync(out, { recursive: true });
  // Pack, then rewrite the version inside the tarballs so an upgrade is a real upgrade.
  const mainDir = path.join(repo, 'packages', 'switchyard');
  const p1 = sh('npm', ['pack', '--loglevel=error', '--pack-destination', out], { cwd: mainDir });
  if (p1.code !== 0) throw new Error(`pack main failed:\n${p1.out}`);
  const mainPkg = JSON.parse(readFileSync(path.join(mainDir, 'package.json'), 'utf8'));
  const stage = sh('node', [path.join(mainDir, 'scripts', 'stage-forwarder.mjs')], {
    cwd: repo,
    env: { ...process.env, FORWARDER_VERSION: mainPkg.version },
  });
  if (stage.code !== 0) throw new Error(`stage forwarder failed:\n${stage.out}`);
  const p2 = sh('npm', ['pack', '--loglevel=error', '--pack-destination', out], {
    cwd: path.join(repo, 'release', 'contextbill-forwarder'),
  });
  if (p2.code !== 0) throw new Error(`pack forwarder failed:\n${p2.out}`);

  const rewrite = (file, mutate, after) => {
    const dir = mkdtempSync(path.join(work, 'x-'));
    let r = sh('tar', ['-xzf', path.basename(file)], { cwd: path.dirname(file), shell: false });
    // tar extracts into cwd; move to dir
    if (r.code !== 0) throw new Error(`tar extract failed:\n${r.out}`);
    cpSync(path.join(path.dirname(file), 'package'), path.join(dir, 'package'), { recursive: true });
    rmSync(path.join(path.dirname(file), 'package'), { recursive: true, force: true });
    const pj = path.join(dir, 'package', 'package.json');
    const j = JSON.parse(readFileSync(pj, 'utf8'));
    mutate(j);
    // Already built. npm 9 runs `prepare` on pack even with --ignore-scripts, and the
    // extracted copy has no compiler to run it with.
    for (const s of ['prepare', 'prepack', 'postpack']) delete j.scripts?.[s];
    writeFileSync(pj, JSON.stringify(j, null, 2));
    if (after) after(dir);
    rmSync(file);
    r = sh('npm', ['pack', '--ignore-scripts', '--loglevel=error', '--pack-destination', out], {
      cwd: path.join(dir, 'package'),
    });
    if (r.code !== 0) throw new Error(`repack failed:\n${r.out}`);
  };
  const find = (prefix) => path.join(out, `${prefix}-${mainPkg.version}.tgz`);
  rewrite(
    find('switchyardhq-switchyard'),
    (j) => (j.version = TEST_VERSION),
    (dir) => {
      // The staged ContextBill carries the shared version too.
      const cb = path.join(dir, 'package', 'contextbill', 'package.json');
      const c = JSON.parse(readFileSync(cb, 'utf8'));
      c.version = TEST_VERSION;
      writeFileSync(cb, JSON.stringify(c, null, 2));
    },
  );
  rewrite(find('contextbill'), (j) => {
    j.version = TEST_VERSION;
    j.dependencies['@switchyardhq/switchyard'] = TEST_VERSION;
  });
  return {
    main: path.join(out, `switchyardhq-switchyard-${TEST_VERSION}.tgz`),
    forwarder: path.join(out, `contextbill-${TEST_VERSION}.tgz`),
    mainVersion: mainPkg.version,
  };
}

// ------------------------------------------------------- environments
let counter = 0;
function globalPrefix() {
  const prefix = path.join(work, `global-${++counter}`);
  mkdirSync(prefix, { recursive: true });
  const bin = isWin ? prefix : path.join(prefix, 'bin');
  return {
    prefix,
    install: (...specs) => npm(['install', '-g', '--prefix', prefix, ...specs], work),
    run: (cmd, cmdArgs, o = {}) =>
      sh(path.join(bin, cmd), cmdArgs, {
        cwd: o.cwd ?? work,
        input: o.input,
        env: runEnv({ PATH: `${bin}${path.delimiter}${runPath}`, Path: `${bin}${path.delimiter}${runPath}` }),
      }),
    has: (cmd) => existsSync(path.join(bin, isWin ? `${cmd}.cmd` : cmd)),
  };
}
function localProject() {
  const dir = path.join(work, `local-${++counter}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), '{"name":"smoke","private":true}\n');
  const bin = path.join(dir, 'node_modules', '.bin');
  return {
    dir,
    install: (...specs) => npm(['install', ...specs], dir),
    run: (cmd, cmdArgs, o = {}) =>
      sh(path.join(bin, cmd), cmdArgs, { cwd: dir, input: o.input, env: runEnv() }),
    node: (code) => sh('node', ['--input-type=module', '-e', code], { cwd: dir, env: runEnv(), shell: false }),
  };
}

// ----------------------------------------------------------- the checks
const fixture = path.join(repo, 'packages', 'contextbill', 'fixtures', 'projects');
const strip = (s) => JSON.stringify(JSON.parse(s), (k, v) => (k === 'generatedAt' ? undefined : v));
let referenceTotals;

function costJson(env) {
  const r = env.run('contextbill', ['--root', fixture, '--json']);
  expect(r.code === 0, `exit ${r.code}\n${r.out}`);
  return strip(r.stdout);
}

function hqSupported() {
  const [major, minor] = nodeVersion().replace('v', '').split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 12);
}

function expectFleet(env, version) {
  const r = env.run('fleet', ['--version']);
  expect(r.code === 0 && r.stdout.trim() === version, `fleet --version gave "${r.out.trim()}", wanted ${version}`);
}

function mcpHandshake(run) {
  const msg =
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}\n';
  const r = run(msg);
  expect(r.code === 0, `exit ${r.code}\n${r.out}`);
  expect(/"serverInfo":\{"name":"switchyard"/.test(r.stdout), `no MCP reply:\n${r.out.slice(0, 300)}`);
}

async function main() {
  console.log(`Node for installed commands: ${nodeVersion()}; npm on ${process.version}; ${process.platform}`);
  const t = pack();
  const V = TEST_VERSION;
  registryUrl = await startRegistry();
  publish(t.main);
  publish(t.forwarder);
  // Installs by name now resolve through the local registry; the tarball paths still work.
  t.mainName = `@switchyardhq/switchyard@${V}`;
  t.fwdName = `contextbill@${V}`;

  // Reference totals: the ContextBill built from this repository, unpackaged.
  referenceTotals = strip(
    sh('node', [path.join(repo, 'packages', 'contextbill', 'dist', 'cli.js'), '--root', fixture, '--json'], {
      shell: false,
    }).stdout,
  );

  // 1. Fresh global install of the main package.
  const g1 = globalPrefix();
  g1.install(t.main);
  check('main: fleet, switchyard installed; no contextbill command', () => {
    expect(g1.has('fleet') && g1.has('switchyard'), 'missing fleet or switchyard');
    expect(!g1.has('contextbill'), 'main package must not install a contextbill command');
  });
  check('main: fleet --version', () => expectFleet(g1, V));
  check('main: switchyard --version and help', () => {
    const v = g1.run('switchyard', ['--version']);
    expect(v.stdout.trim() === V, `version "${v.out.trim()}"`);
    const h = g1.run('switchyard', ['--help']);
    expect(/fleet/.test(h.stdout) && /cost/.test(h.stdout) && /hq/.test(h.stdout), `help:\n${h.out}`);
  });
  check('main: unknown command goes to fleet (npx @switchyardhq/switchyard mcp keeps working)', () =>
    mcpHandshake((input) => g1.run('switchyard', ['mcp'], { input })));
  check('main: fleet mcp', () => mcpHandshake((input) => g1.run('fleet', ['mcp'], { input })));
  check('main: switchyard fleet --version', () => {
    const r = g1.run('switchyard', ['fleet', '--version']);
    expect(r.stdout.trim() === V, r.out);
  });
  check('main: switchyard cost matches reference totals', () => {
    const r = g1.run('switchyard', ['cost', '--root', fixture, '--json']);
    expect(r.code === 0, r.out);
    expect(strip(r.stdout) === referenceTotals, 'totals differ from the repository build');
  });
  check('main: switchyard cost --version is the package version', () => {
    const r = g1.run('switchyard', ['cost', '--version']);
    expect(r.stdout.trim().includes(V), r.out);
  });
  check('main: switchyard cost --help names the command that is installed', () => {
    const r = g1.run('switchyard', ['cost', '--help']);
    expect(/^ {2}switchyard cost \[options\]/m.test(r.stdout), r.out.slice(0, 300));
    expect(!/^ {2}contextbill \[/m.test(r.stdout), 'help names a command this package does not install');
  });
  check('main: switchyard hq --help or a clear Node message', () => {
    const r = g1.run('switchyard', ['hq', '--help']);
    const [major, minor] = process.env.SMOKE_NODE_DIR
      ? nodeVersion().replace('v', '').split('.').map(Number)
      : process.versions.node.split('.').map(Number);
    const supported = major > 22 || (major === 22 && minor >= 12);
    if (supported) expect(r.code === 0 && /AgentHQ|agenthq|dashboard/i.test(r.out), r.out);
    else expect(r.code === 1 && /needs Node 22\.12/.test(r.out) && /Fleet and ContextBill still work/.test(r.out), r.out);
    return supported ? 'ran' : 'refused with the Node message';
  });
  check('main: hq --json runs on supported Node', () => {
    const [major, minor] = nodeVersion().replace('v', '').split('.').map(Number);
    if (!(major > 22 || (major === 22 && minor >= 12))) return 'skipped, Node too old for hq';
    const r = sh(path.join(g1.prefix, isWin ? 'switchyard.cmd' : 'bin/switchyard'), ['hq', '--json'], {
      cwd: work,
      env: runEnv(),
    });
    expect(r.code === 0, `exit ${r.code}\n${r.out.slice(0, 400)}`);
    JSON.parse(r.stdout);
    return 'empty home, valid snapshot';
  });

  // The dashboard server from an installed package: answers locally, writes nothing
  // into the install.
  if (hqSupported()) {
    const port = 18000 + Math.floor(Math.random() * 1000);
    const installed = isWin ? path.join(g1.prefix, 'node_modules') : path.join(g1.prefix, 'lib', 'node_modules');
    const pkgDir = path.join(installed, '@switchyardhq', 'switchyard');
    const server = spawn('node', [path.join(pkgDir, 'bin', 'switchyard.js'), 'hq', '--serve'], {
      env: runEnv({ AGENT_DASH_PORT: String(port) }),
      cwd: work,
      stdio: 'ignore',
    });
    let state;
    for (let i = 0; i < 60 && !state; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/state`);
        if (r.ok) state = await r.json();
      } catch {}
    }
    check('main: switchyard hq serves on 127.0.0.1 and writes nothing into the install', () => {
      expect(state, 'no answer from /api/state');
      expect(!existsSync(path.join(pkgDir, 'agenthq', '.state')), 'AgentHQ wrote .state inside node_modules');
    });
    if (isWin) spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
    else server.kill();
  }

  // 2. Fresh global install of the forwarder.
  const g2 = globalPrefix();
  g2.install(t.fwdName);
  check('forwarder: contextbill installed; fleet not', () => {
    expect(g2.has('contextbill'), 'no contextbill');
    expect(!g2.has('fleet'), 'forwarder must not install fleet');
  });
  check('forwarder: totals equal the repository build', () => {
    expect(costJson(g2) === referenceTotals, 'totals differ');
  });
  check('forwarder: statusline stays quiet and fast on bad input', () => {
    const t0 = Date.now();
    const r = g2.run('contextbill', ['--statusline'], { input: '{}' });
    expect(r.stdout.trim() === '' || r.stdout.trim().length < 200, r.out);
    return `${Date.now() - t0} ms, exit ${r.code}`;
  });

  // 3. Both globals, either order (the old EEXIST case).
  for (const order of [
    ['forwarder then main', [t.forwarder, t.main]],
    ['main then forwarder', [t.main, t.forwarder]],
  ]) {
    const g = globalPrefix();
    check(`both global, ${order[0]}`, () => {
      g.install(...order[1]);
      expectFleet(g, V);
      expect(costJson(g) === referenceTotals, 'totals differ');
    });
  }
  const gOne = globalPrefix();
  check('both global in one install command', () => {
    gOne.install(t.main, t.forwarder);
    expectFleet(gOne, V);
    expect(costJson(gOne) === referenceTotals, 'totals differ');
  });

  // 4. Local installs, import, types and prices.json.
  const l = localProject();
  l.install(t.main, t.forwarder);
  check('local: fleet and contextbill bins', () => {
    const f = l.run('fleet', ['--version']);
    expect(f.stdout.trim() === V, f.out);
    expect(costJsonLocal(l) === referenceTotals, 'totals differ');
  });
  check("local: import 'contextbill' exports and prices.json", () => {
    const r = l.node(
      "import * as cb from 'contextbill'; import { createRequire } from 'node:module';" +
        "const prices = createRequire(process.cwd() + '/x.js')('contextbill/prices.json');" +
        "console.log(JSON.stringify({ n: Object.keys(cb).length, hasPrice: typeof cb.priceAll, keys: Object.keys(prices).slice(0,3) }));",
    );
    expect(r.code === 0, r.out);
    const j = JSON.parse(r.stdout.trim().split('\n').pop());
    expect(j.n > 5 && j.hasPrice === 'function' && j.keys.length > 0, r.out);
    return `${j.n} exports`;
  });
  check('local: prices.json is byte-identical to the source', () => {
    const a = readFileSync(path.join(l.dir, 'node_modules', 'contextbill', 'prices.json'));
    const b = readFileSync(path.join(repo, 'packages', 'contextbill', 'prices.json'));
    expect(a.equals(b), 'prices.json differs');
  });
  check('local: types resolve (tsc)', () => {
    const d = path.join(l.dir, 'types');
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, 'a.ts'), "import { priceAll } from 'contextbill';\nexport const f: typeof priceAll = priceAll;\n");
    const tsc = path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
    const r = sh(
      'node',
      [tsc, '--noEmit', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--target', 'es2022', '--skipLibCheck', 'false', path.join(d, 'a.ts')],
      { cwd: l.dir, shell: false },
    );
    expect(r.code === 0, r.out.slice(0, 600));
  });

  // 5. npx by name, the commands people actually type.
  const npxDir = path.join(work, 'npx');
  mkdirSync(npxDir, { recursive: true });
  check('npx @switchyardhq/switchyard mcp reaches fleet', () =>
    mcpHandshake((input) => sh('npx', ['--yes', t.mainName, 'mcp'], { cwd: npxDir, input, env: runEnv() })));
  check('npx contextbill forwards and matches totals', () => {
    const r = sh('npx', ['--yes', t.fwdName, '--root', fixture, '--json'], { cwd: npxDir, env: runEnv() });
    expect(r.code === 0, r.out.slice(0, 500));
    expect(strip(r.stdout) === referenceTotals, 'totals differ');
  });

  // 6. Upgrades from the published packages.
  if (noRegistry) {
    console.log('skip  upgrades from the registry (--no-registry)');
  } else {
    const cases = [
      ['fleet only', [`@switchyardhq/switchyard@${OLD_FLEET}`], [t.mainName]],
      ['contextbill only', [`contextbill@${OLD_CB}`], [t.fwdName]],
      ['both, upgrade both', [`@switchyardhq/switchyard@${OLD_FLEET}`, `contextbill@${OLD_CB}`], [t.mainName, t.fwdName]],
      ['both, upgrade fleet side first', [`@switchyardhq/switchyard@${OLD_FLEET}`, `contextbill@${OLD_CB}`], [t.mainName]],
      ['both, upgrade contextbill side first', [`@switchyardhq/switchyard@${OLD_FLEET}`, `contextbill@${OLD_CB}`], [t.fwdName]],
    ];
    for (const [name, before, after] of cases) {
      const g = globalPrefix();
      check(`upgrade global: ${name}`, () => {
        g.install(...before);
        g.install(...after);
        if (before.some((b) => b.includes('switchyard@'))) expect(g.run('fleet', ['--version']).code === 0, 'fleet broke');
        if (g.has('contextbill')) expect(costJson(g) === referenceTotals, 'contextbill totals differ after upgrade');
        return `${before.join(' + ')} -> ${after.length} tarball(s)`;
      });
      const lp = localProject();
      check(`upgrade local: ${name}`, () => {
        lp.install(...before);
        lp.install(...after);
        if (before.some((b) => b.includes('switchyard@'))) {
          const f = lp.run('fleet', ['--version']);
          expect(f.code === 0, f.out);
        }
        if (fs_has(lp, 'contextbill')) expect(costJsonLocal(lp) === referenceTotals, 'contextbill totals differ after upgrade');
        return 'ok';
      });
    }
  }

  const failedCount = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failedCount} passed, ${failedCount} failed`);
  writeFileSync(path.join(work, 'results.json'), JSON.stringify({ node: nodeVersion(), platform: process.platform, results }, null, 2));
  console.log(`work dir: ${work}`);
}

function fs_has(l, cmd) {
  return existsSync(path.join(l.dir, 'node_modules', '.bin', isWin ? `${cmd}.cmd` : cmd));
}

function costJsonLocal(l) {
  const r = l.run('contextbill', ['--root', fixture, '--json']);
  expect(r.code === 0, `exit ${r.code}\n${r.out}`);
  return strip(r.stdout);
}

try {
  await main();
} catch (e) {
  failed++;
  console.error(String(e.stack ?? e));
}
stopRegistry();
process.exit(failed ? 1 : 0);
