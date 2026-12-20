#!/usr/bin/env node
// `switchyard`: one command for the three parts of the package.
//
//   switchyard fleet <args>   Fleet, the same as `fleet <args>`
//   switchyard cost <args>    ContextBill, the same as `contextbill <args>`
//   switchyard hq <args>      AgentHQ, the local dashboard
//
// Anything else goes to Fleet unchanged. That keeps `npx @switchyardhq/switchyard mcp`
// working: npx runs the bin named like the package, and that is this file.
//
// Plain JavaScript on purpose, so the Node version check below runs on any Node.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const at = (rel) => fileURLToPath(new URL(rel, root));
const version = JSON.parse(readFileSync(at('package.json'), 'utf8')).version;

const HQ_NODE = [22, 12];

const HELP = `switchyard ${version}

Usage: switchyard <part> [arguments]

Parts:
  fleet   worktrees and conflict checks for several agents (also: fleet)
  cost    what your coding-agent sessions cost at API prices (also: contextbill)
  hq      a local dashboard of your agent sessions (needs Node ${HQ_NODE.join('.')} or later)

Run \`switchyard <part> --help\` for a part's own commands.
Any other command goes to Fleet, so \`switchyard check\` is \`fleet check\`.
`;

function run(target, args) {
  process.argv = [process.argv[0], target, ...args];
  return import(pathToFileURL(target).href);
}

const [sub, ...rest] = process.argv.slice(2);

if (sub === undefined || sub === '--help' || sub === '-h' || sub === 'help') {
  process.stdout.write(HELP);
} else if (sub === '--version' || sub === '-V' || sub === '-v') {
  process.stdout.write(`${version}\n`);
} else if (sub === 'cost') {
  process.env.CONTEXTBILL_COMMAND = 'switchyard cost';
  await run(at('contextbill/dist/cli.js'), rest);
} else if (sub === 'hq') {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < HQ_NODE[0] || (major === HQ_NODE[0] && minor < HQ_NODE[1])) {
    process.stderr.write(
      `switchyard hq needs Node ${HQ_NODE.join('.')} or later; this is Node ${process.versions.node}.\n` +
        'Fleet and ContextBill still work on this Node.\n',
    );
    process.exit(1);
  }
  // AgentHQ keeps its secrets next to its code unless told otherwise. In an installed
  // package that is inside node_modules, which an upgrade replaces and may be read-only.
  process.env.AGENT_HQ_STATE_DIR ??= path.join(os.homedir(), '.switchyard', 'agenthq');
  process.env.AGENT_HQ_COMMAND = 'switchyard hq';
  const child = spawn(process.execPath, [at('agenthq/agent-dashboard.js'), ...rest], {
    stdio: 'inherit',
  });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
} else if (sub === 'fleet') {
  await run(at('dist/cli.js'), rest);
} else {
  await run(at('dist/cli.js'), [sub, ...rest]);
}
