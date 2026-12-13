import { spawn as spawnProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetError } from '../lib/errors.js';
import { bold, dim, ok, warn } from '../lib/format.js';
import { getMainRepoRoot } from '../lib/git.js';
import { writeFileAtomic } from '../lib/safefs.js';

export interface GatewayOptions {
  port?: number;
  host?: string;
  status?: boolean;
  cwd?: string;
}

/** A fresh random bearer token for one gateway run. */
export function generateGatewayToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Where the token of the gateway started from this repo is kept (gitignored `.fleet/`). */
export function gatewayTokenPath(repoRoot: string): string {
  return path.join(repoRoot, '.fleet', 'gateway-token');
}

/** Write the token to `.fleet/gateway-token`, readable by the owner only where the OS allows. */
export function writeGatewayToken(repoRoot: string, token: string): string {
  return writeTokenFile(gatewayTokenPath(repoRoot), token, repoRoot);
}

/**
 * `.fleet/` is agent-writable, so the token is never written through whatever
 * sits at the file's name: a planted symlink or hard link would otherwise
 * send the token into, and overwrite, a file of the agent's choosing.
 */
function writeTokenFile(file: string, token: string, root?: string): string {
  writeFileAtomic(file, `${token}\n`, { mode: 0o600, ...(root === undefined ? {} : { root }) });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Not supported on every filesystem.
  }
  return file;
}

/** Command, args and environment for the Python gateway. The token travels in the environment only. */
export function buildGatewayLaunch(
  cortexDir: string,
  host: string,
  port: number,
  token: string,
): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } {
  const isWindows = process.platform === 'win32';
  const uvicorn = ['-m', 'uvicorn', 'api.server:app', '--host', host, '--port', String(port)];
  return {
    cmd: isWindows ? 'py' : 'python3',
    args: isWindows ? ['-3', ...uvicorn] : uvicorn,
    env: {
      ...process.env,
      PYTHONPATH: cortexDir,
      FLEET_GATEWAY_TOKEN: token,
      FLEET_GATEWAY_PORT: String(port),
    },
  };
}

/** Check if the gateway is running and responding on the specified port. */
export async function checkGatewayHealth(
  host = '127.0.0.1',
  port = 8000,
  token?: string,
): Promise<{ running: boolean; status?: string; details?: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host,
        port,
        path: '/health',
        timeout: 1500,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const data = JSON.parse(raw);
              resolve({ running: true, status: data.status, details: data });
            } catch {
              resolve({ running: true, status: 'ok' });
            }
          } else if (res.statusCode === 401) {
            resolve({ running: true, status: 'token required' });
          } else {
            resolve({ running: false, status: `HTTP ${res.statusCode}` });
          }
        });
      },
    );

    req.on('error', () => {
      resolve({ running: false });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ running: false });
    });
  });
}

/** Find the absolute path to packages/cortexai in the repository. */
export async function findCortexAiDir(startDir?: string): Promise<string> {
  const currentFile = fileURLToPath(import.meta.url);
  // Try relative to current source file: packages/switchyard/src/commands -> packages/cortexai
  const relativeSibling = path.resolve(path.dirname(currentFile), '../../../cortexai');
  if (existsSync(relativeSibling)) {
    return relativeSibling;
  }

  // Try from repo root
  try {
    // Path lookup only; no further git command runs from here.
    const repoRoot = await getMainRepoRoot(startDir ?? process.cwd(), { skipTrustCheck: true });
    const monorepoPath = path.join(repoRoot, 'packages', 'cortexai');
    if (existsSync(monorepoPath)) {
      return monorepoPath;
    }
  } catch {
    // Ignore and proceed
  }

  throw new FleetError(
    'Could not locate `packages/cortexai`. Ensure you are inside the Switchyard repository.',
  );
}

async function tokenFileFor(startDir?: string): Promise<{ file: string; root?: string }> {
  try {
    const root = await getMainRepoRoot(startDir ?? process.cwd(), { skipTrustCheck: true });
    return { file: gatewayTokenPath(root), root };
  } catch {
    return { file: path.join(os.homedir(), '.switchyard', 'gateway-token') };
  }
}

async function readSavedToken(startDir?: string): Promise<string | undefined> {
  try {
    return readFileSync((await tokenFileFor(startDir)).file, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Start the CortexAI local model proxy and fleet gateway.
 */
export async function gateway(opts: GatewayOptions = {}): Promise<void> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 8000;

  if (opts.status) {
    const health = await checkGatewayHealth(host, port, await readSavedToken(opts.cwd));
    if (health.running) {
      console.log(ok(`Switchyard Fleet Gateway is running on http://${host}:${port}`));
      console.log(`  Health: ${health.status ?? 'ok'}`);
      console.log(`  OpenAI Base URL:    http://${host}:${port}/v1`);
      console.log(`  Anthropic Base URL: http://${host}:${port}/v1`);
      console.log(`  Fleet Agents API:   http://${host}:${port}/fleet/agents`);
    } else {
      console.log(warn(`Switchyard Fleet Gateway is NOT running on http://${host}:${port}`));
      console.log(dim('Run `fleet gateway` to start it.'));
    }
    return;
  }

  const cortexDir = await findCortexAiDir(opts.cwd);

  const token = generateGatewayToken();
  const target = await tokenFileFor(opts.cwd);
  const tokenFile = writeTokenFile(target.file, token, target.root);

  console.log(bold('Starting Switchyard Fleet Gateway (CortexAI Proxy)...'));
  console.log(`  Directory: ${cortexDir}`);
  console.log(`  Endpoint:  http://${host}:${port}`);
  console.log(`  Base URL:  http://${host}:${port}/v1`);
  console.log(`  Token:     ${tokenFile} (send as "Authorization: Bearer <token>")`);
  console.log(dim('  Press Ctrl+C to stop.\n'));

  const launch = buildGatewayLaunch(cortexDir, host, port, token);

  return new Promise((resolve, reject) => {
    const child = spawnProcess(launch.cmd, launch.args, {
      cwd: cortexDir,
      stdio: 'inherit',
      env: launch.env,
    });

    child.on('error', (err) => {
      reject(
        new FleetError(
          `Failed to launch Python gateway: ${err.message}. ` +
            'Ensure Python 3.11+ and uvicorn are installed (`pip install -r packages/cortexai/requirements.txt`).',
        ),
      );
    });

    const shutdown = () => {
      child.kill('SIGINT');
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    child.on('close', (code) => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      if (code === 0 || code === null) {
        resolve();
      } else {
        reject(new FleetError(`Gateway exited with code ${code}`));
      }
    });
  });
}
