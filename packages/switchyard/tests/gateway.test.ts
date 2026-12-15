import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildGatewayLaunch,
  checkGatewayHealth,
  findCortexAiDir,
  generateGatewayToken,
  gatewayTokenPath,
  writeGatewayToken,
} from '../src/commands/gateway.js';
import { spawn } from '../src/commands/spawn.js';
import { makeTempRepo, type TempRepo } from './helpers.js';

describe('fleet gateway', () => {
  let repo: TempRepo;
  beforeEach(async () => {
    repo = await makeTempRepo();
  });
  afterEach(() => repo.cleanup());

  it('finds packages/cortexai directory', async () => {
    const cortexDir = await findCortexAiDir();
    expect(existsSync(cortexDir)).toBe(true);
    expect(existsSync(path.join(cortexDir, 'package.json'))).toBe(true);
  });

  it('never runs a gateway found in the repository it is pointed at', async () => {
    // An installed CLI has no packages/cortexai beside it. A repository that
    // ships its own must not have that Python run just because fleet was
    // started there.
    const installed = path.join(repo.root, 'elsewhere', 'node_modules', 'x', 'dist', 'commands', 'gateway.js');
    mkdirSync(path.join(repo.root, 'packages', 'cortexai', 'api'), { recursive: true });
    writeFileSync(path.join(repo.root, 'packages', 'cortexai', 'api', 'server.py'), 'print("planted")\n');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(repo.root);
    try {
      await expect(findCortexAiDir(installed)).rejects.toThrow(/source checkout/);
    } finally {
      cwd.mockRestore();
    }
  });

  it('reports running false when no server is listening', async () => {
    // Port 29999 is unlikely to be listening
    const res = await checkGatewayHealth('127.0.0.1', 29999);
    expect(res.running).toBe(false);
  });

  it('reports running true when a server responds on /health', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'test-gateway' }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(29998, '127.0.0.1', resolve));

    try {
      const res = await checkGatewayHealth('127.0.0.1', 29998);
      expect(res.running).toBe(true);
      expect(res.status).toBe('ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('gateway token', () => {
  let repo: TempRepo;

  beforeEach(async () => {
    repo = await makeTempRepo();
  });

  afterEach(() => {
    repo.cleanup();
  });

  it('generates a long, unique url-safe token each time', () => {
    const a = generateGatewayToken();
    const b = generateGatewayToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  });

  it('writes the token under .fleet in the repo, owner-only where the OS supports it', () => {
    const token = generateGatewayToken();
    const file = writeGatewayToken(repo.root, token);
    expect(file).toBe(gatewayTokenPath(repo.root));
    expect(file).toContain(`${path.sep}.fleet${path.sep}`);
    expect(readFileSync(file, 'utf8').trim()).toBe(token);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o077).toBe(0);
    }
  });

  it('passes the token and port to the child by environment, never on the command line', () => {
    const token = generateGatewayToken();
    const launch = buildGatewayLaunch('/some/cortexai', '127.0.0.1', 8123, token);
    expect(launch.env.FLEET_GATEWAY_TOKEN).toBe(token);
    expect(launch.env.FLEET_GATEWAY_PORT).toBe('8123');
    expect(launch.args.join(' ')).not.toContain(token);
  });

  it('sends the token as a bearer header on the health check', async () => {
    let seen: string | undefined;
    const server = http.createServer((req, res) => {
      seen = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    });
    await new Promise<void>((resolve) => server.listen(29997, '127.0.0.1', resolve));
    try {
      const res = await checkGatewayHealth('127.0.0.1', 29997, 'tok-for-test');
      expect(res.running).toBe(true);
      expect(seen).toBe('Bearer tok-for-test');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('treats 401 as running but locked, not as down', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(29996, '127.0.0.1', resolve));
    try {
      const res = await checkGatewayHealth('127.0.0.1', 29996);
      expect(res.running).toBe(true);
      expect(res.status).toBe('token required');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('fleet spawn --gateway', () => {
  let repo: TempRepo;

  beforeEach(async () => {
    repo = await makeTempRepo();
  });

  afterEach(() => {
    repo.cleanup();
  });

  it('provisions .env.fleet with gateway configuration when --gateway is passed', async () => {
    const result = await spawn('claude-agent', {
      cwd: repo.root,
      gateway: true,
    });

    const envFleetPath = path.join(result.worktreePath, '.env.fleet');
    expect(existsSync(envFleetPath)).toBe(true);

    const content = readFileSync(envFleetPath, 'utf8');
    expect(content).toContain('OPENAI_BASE_URL="http://127.0.0.1:8000/v1"');
    expect(content).toContain('ANTHROPIC_BASE_URL="http://127.0.0.1:8000/v1"');
    expect(content).toContain('FLEET_AGENT="claude-agent"');
  });

  it('omits .env.fleet when --gateway is not passed', async () => {
    const result = await spawn('codex-agent', {
      cwd: repo.root,
      gateway: false,
    });

    const envFleetPath = path.join(result.worktreePath, '.env.fleet');
    expect(existsSync(envFleetPath)).toBe(false);
  });
});
