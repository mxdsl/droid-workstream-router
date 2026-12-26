import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODE_VERSION } from '../workstream-router/bin/state.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function collectMjsFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return out;
    throw err;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...await collectMjsFiles(full));
    } else if (ent.isFile() && ent.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

test('test fixtures must not hardcode the current plugin CODE_VERSION as a literal codeVersion', async () => {
  assert.ok(CODE_VERSION, 'CODE_VERSION must be non-empty');
  const escaped = CODE_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const literalRe = new RegExp(`(?:["']?codeVersion["']?\\s*[:=]\\s*["']${escaped}["'])`);

  const files = [
    ...await collectMjsFiles(path.join(REPO_ROOT, 'test')),
    ...await collectMjsFiles(path.join(REPO_ROOT, 'test-helpers')),
  ];

  const hits = [];
  for (const file of files) {
    const src = await fsp.readFile(file, 'utf8');
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (literalRe.test(lines[i])) {
        hits.push(`${path.relative(REPO_ROOT, file)}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }

  assert.deepEqual(
    hits,
    [],
    `Found test fixture(s) pinning current CODE_VERSION (${CODE_VERSION}) as a literal codeVersion; import CODE_VERSION from state.mjs instead:\n${hits.join('\n')}`,
  );
});
