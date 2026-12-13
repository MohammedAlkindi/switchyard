#!/usr/bin/env node
// Guards the GitHub Actions hardening rules so they cannot regress quietly.
//
// Usage: node scripts/check-workflows.mjs [dir]   (default: .github/workflows)
//
// Fails when a workflow file in the directory:
//   a) uses an action that is not pinned to a full 40-character commit SHA
//      (local "./" references are exempt)
//   b) has no top-level "permissions:" key
//   c) grants "id-token: write" at workflow level instead of on one job
//   d) has an actions/checkout step without "persist-credentials: false".
//      A job that must push with git can opt out by putting
//      "# check-workflows: allow-credentials" on the "uses:" line.
//
// Zero dependencies and line based. It reads only the YAML shapes that
// workflow files use; it is not a full YAML parser.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import process from 'node:process';

const DEFAULT_DIR = '.github/workflows';
const ALLOW_CREDENTIALS = '# check-workflows: allow-credentials';
const SHA_PIN = /@[0-9a-f]{40}$/;
const DOCKER_DIGEST = /@sha256:[0-9a-f]{64}$/;
const BLOCK_SCALAR = /^[|>][+-]?[0-9]?[+-]?\s*(#.*)?$/;
const KEY_VALUE = /^(["']?)([A-Za-z0-9_.-]+)\1\s*:(?:\s+(.*))?\s*$/;

// Plain value of a scalar: quotes removed, trailing comment dropped.
function scalar(value) {
  const v = (value ?? '').trim();
  if (v === '' || v.startsWith('#')) return '';
  const quote = v[0];
  if (quote === '"' || quote === "'") {
    const end = v.indexOf(quote, 1);
    return end > 0 ? v.slice(1, end) : v.slice(1);
  }
  return v.replace(/\s+#.*$/, '').trim();
}

// One record per source line. Lines inside a block scalar (run: |) and blank
// or comment lines are marked inert so shell text is never read as YAML.
function parseLines(text) {
  const lines = [];
  let scalarCol = -1;
  for (const raw of text.split(/\r?\n/)) {
    const content = raw.trimStart();
    const indent = raw.length - content.length;
    const blank = content === '';

    if (scalarCol >= 0) {
      if (blank || indent > scalarCol) {
        lines.push({ raw, inert: true });
        continue;
      }
      scalarCol = -1;
    }
    if (blank || content.startsWith('#')) {
      lines.push({ raw, inert: true });
      continue;
    }

    const dashMatch = /^-\s+/.exec(content);
    const dash = dashMatch !== null;
    const rest = dash ? content.slice(dashMatch[0].length) : content;
    const keyCol = dash ? indent + dashMatch[0].length : indent;
    const kv = KEY_VALUE.exec(rest);
    const key = kv ? kv[2] : null;
    const value = kv ? (kv[3] ?? '') : '';

    if (BLOCK_SCALAR.test(kv ? value.trim() : rest.trim())) {
      scalarCol = kv ? keyCol : indent;
    }
    lines.push({ raw, inert: false, indent, dash, keyCol, key, value });
  }
  return lines;
}

// Index one past the last line that belongs to the block opened at `from`,
// where the block is every following line indented deeper than `col`.
function blockEnd(lines, from, col) {
  let i = from + 1;
  while (i < lines.length && (lines[i].inert || lines[i].indent > col)) i += 1;
  return i;
}

function checkPermissions(lines, report) {
  const tops = [];
  lines.forEach((line, i) => {
    if (!line.inert && line.indent === 0 && !line.dash && line.key === 'permissions') {
      tops.push(i);
    }
  });
  if (tops.length === 0) {
    report(0, 'no top-level "permissions:" key (add "permissions: {}" or "permissions: contents: read")');
    return;
  }
  const workflowLevel = '"id-token: write" is granted at workflow level; grant it only on the job that publishes';
  for (const start of tops) {
    const inline = scalar(lines[start].value);
    if (inline === 'write-all') {
      report(start + 1, 'workflow-level "permissions: write-all" includes id-token: write; grant it only on the job that publishes');
      continue;
    }
    if (/id-token["']?\s*:\s*["']?write/.test(lines[start].value)) {
      report(start + 1, workflowLevel);
      continue;
    }
    const end = blockEnd(lines, start, 0);
    for (let i = start + 1; i < end; i += 1) {
      const line = lines[i];
      if (!line.inert && line.key === 'id-token' && scalar(line.value) === 'write') {
        report(i + 1, workflowLevel);
      }
    }
  }
}

// True when the step that owns the `uses:` line at index `at` sets
// persist-credentials: false under its `with:` key.
function stepDropsCredentials(lines, at) {
  const col = lines[at].keyCol;
  const opensStep = (line) => !line.inert && line.dash && line.keyCol === col;
  let start = at;
  while (start > 0 && !opensStep(lines[start])) {
    const prev = lines[start - 1];
    if (!prev.inert && prev.indent < col && !opensStep(prev)) break;
    start -= 1;
  }
  let end = at + 1;
  while (end < lines.length && (lines[end].inert || lines[end].indent >= col)) end += 1;

  for (let i = start; i < end; i += 1) {
    const line = lines[i];
    if (line.inert || line.keyCol !== col || line.key !== 'with') continue;
    if (/persist-credentials["']?\s*:\s*["']?false\b/i.test(line.value)) return true;
    const withEnd = blockEnd(lines, i, col);
    for (let j = i + 1; j < withEnd; j += 1) {
      const inner = lines[j];
      if (
        !inner.inert &&
        inner.key === 'persist-credentials' &&
        scalar(inner.value).toLowerCase() === 'false'
      ) {
        return true;
      }
    }
  }
  return false;
}

function checkUses(lines, report) {
  let refs = 0;
  lines.forEach((line, i) => {
    if (line.inert || line.key !== 'uses') return;
    const ref = scalar(line.value);
    if (ref.startsWith('./')) return;
    refs += 1;

    if (ref.startsWith('docker://')) {
      if (!DOCKER_DIGEST.test(ref)) report(i + 1, `"${ref}" is not pinned to a sha256 digest`);
    } else if (!SHA_PIN.test(ref)) {
      report(i + 1, `"${ref}" is not pinned to a full 40-character commit SHA`);
    }

    const isCheckout = /^actions\/checkout(@|\/|$)/i.test(ref);
    if (isCheckout && !line.raw.includes(ALLOW_CREDENTIALS) && !stepDropsCredentials(lines, i)) {
      report(
        i + 1,
        `actions/checkout step lacks "persist-credentials: false" (or mark the uses line with "${ALLOW_CREDENTIALS}")`,
      );
    }
  });
  return refs;
}

function main() {
  const dir = (process.argv[2] ?? DEFAULT_DIR).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    console.error(`check-workflows: "${dir}" is not a directory`);
    return 2;
  }
  const files = readdirSync(dir)
    .filter((name) => /\.ya?ml$/i.test(name))
    .sort();
  if (files.length === 0) {
    console.error(`check-workflows: no workflow files (*.yml, *.yaml) found in "${dir}"`);
    return 2;
  }

  const problems = [];
  let refs = 0;
  for (const name of files) {
    const path = `${dir}/${name}`;
    const lines = parseLines(readFileSync(path, 'utf8'));
    const report = (lineNo, message) => {
      problems.push(lineNo > 0 ? `${path}:${lineNo}: ${message}` : `${path}: ${message}`);
    };
    checkPermissions(lines, report);
    refs += checkUses(lines, report);
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error(`check-workflows: ${problems.length} problem(s) in ${files.length} workflow file(s)`);
    return 1;
  }
  console.log(`check-workflows: ${files.length} workflow file(s) OK, ${refs} action reference(s) pinned`);
  return 0;
}

process.exitCode = main();
