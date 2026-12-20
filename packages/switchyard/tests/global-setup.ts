import { execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GlobalSetupContext } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    packedFiles: string[];
  }
}

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Pack once, before any test. Packing builds dist/, which several tests run as
 * real subprocesses, and gives tests/package.test.ts the files npm would
 * publish. Packing during the tests would rewrite dist/ while other test files
 * run the CLI from it, and they would fail at random.
 */
export default function pack({ provide }: GlobalSetupContext): void {
  // A stray file of the kind AgentHQ keeps its secrets in. It must not be packed.
  const state = path.join(ROOT, '..', 'agenthq', '.state');
  const stray = path.join(state, 'package-test-secret');
  mkdirSync(state, { recursive: true });
  writeFileSync(stray, 'not-a-secret');
  try {
    // A single command string, not an argv array: npm is a .cmd shim on Windows,
    // which Node refuses to spawn without a shell, and passing separate args
    // through a shell is deprecated. The string is a constant: nothing is
    // interpolated into it.
    const raw = execSync('npm pack --dry-run --json', { cwd: ROOT, encoding: 'utf8' });
    const [result] = JSON.parse(raw) as { files: { path: string }[] }[];
    if (result === undefined) throw new Error('npm pack returned no tarball description');
    provide('packedFiles', result.files.map((f) => f.path.replace(/\\/g, '/')));
  } finally {
    rmSync(stray, { force: true });
  }
}
