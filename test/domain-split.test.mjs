import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FORMAT_VERSION, StateError } from '../workstream-router/bin/state.mjs';
import { createRest } from '../workstream-router/bin/rest.mjs';
import { fixedPrefixUid as uid } from '../test-helpers/session-api.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = path.join(REPO_ROOT, 'workstream-router', 'bin');

async function withTempDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('D1 domain modules exist and load cleanly', async () => {
  for (const name of ['project.mjs', 'questions.mjs', 'handoff.mjs', 'team.mjs', 'maintenance.mjs']) {
    const mod = await import(`../workstream-router/bin/${name}`);
    assert.ok(mod && typeof mod === 'object', `${name} must load as an ES module`);
  }
});

test('D2 all 12 bin/*.mjs modules form an acyclic import DAG', async () => {
  const files = (await fsp.readdir(BIN_DIR)).filter((f) => f.endsWith('.mjs')).sort();
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]\.\/([^'"]+)['"]/g;
  const graph = new Map();
  for (const f of files) {
    const src = await fsp.readFile(path.join(BIN_DIR, f), 'utf8');
    const deps = new Set();
    for (const m of src.matchAll(importRe)) deps.add(m[1]);
    graph.set(f, [...deps]);
  }
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const cycles = [];
  const visit = (node, stack) => {
    state.set(node, 1);
    for (const dep of graph.get(node) ?? []) {
      const s = state.get(dep) ?? 0;
      if (s === 1) cycles.push([...stack.slice(stack.indexOf(dep)), dep].join(' -> '));
      else if (s === 0) visit(dep, [...stack, dep]);
    }
    state.set(node, 2);
  };
  for (const f of files) {
    if ((state.get(f) ?? 0) === 0) visit(f, [f]);
  }
  assert.deepEqual(cycles, [], `circular imports detected:\n${cycles.join('\n')}`);
});

test('D3 zero prepare* exports remain on domain modules and zero UsageError back-passing in wsr.mjs', async () => {
  const prepExports = [];
  for (const name of ['project.mjs', 'questions.mjs', 'handoff.mjs', 'team.mjs']) {
    const mod = await import(`../workstream-router/bin/${name}`);
    for (const key of Object.keys(mod)) {
      if (key.startsWith('prepare')) prepExports.push(`${name}:${key}`);
    }
  }
  assert.deepEqual(prepExports, [], `legacy prepare* exports remain: ${prepExports.join(', ')}`);

  const wsrSrc = await fsp.readFile(path.join(BIN_DIR, 'wsr.mjs'), 'utf8');
  const withoutImportExport = wsrSrc
    .replace(/^(?:import|export)\s[\s\S]*?;\s*$/gm, '');
  assert.equal(/[{,]\s*UsageError\b/.test(withoutImportExport), false, 'wsr.mjs must not back-pass UsageError into domain modules');
});

test('D4 { dry: true } command seam validates preconditions with zero state writes', async () => {
  const { startCommand } = await import('../workstream-router/bin/project.mjs');
  const { teamManageCommand } = await import('../workstream-router/bin/team.mjs');
  const { questionCommand } = await import('../workstream-router/bin/questions.mjs');
  const { handoffAskCommand } = await import('../workstream-router/bin/handoff.mjs');

  await withTempDir('wsr-ds-dry-', async (dir) => {
    const mainId = uid(1);
    const seatId = uid(2);
    const projId = uid(10);
    const roleId = uid(11);
    const seatRoleId = uid(12);
    await fsp.mkdir(path.join(dir, 'projects'), { recursive: true });
    await fsp.mkdir(path.join(dir, 'sessions'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: 'comp-1' }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(dir, 'projects', `${projId}.json`),
      JSON.stringify({
        formatVersion: FORMAT_VERSION,
        projectId: projId,
        name: 'Demo',
        status: 'ACTIVE',
        stateHost: 'comp-1',
        main: { roleId, sessionId: mainId },
        slots: [{ roleId: seatRoleId, name: 'Alpha', sessionId: seatId, state: 'ACTIVE', events: [] }],
        questions: [],
        handoffs: [],
      }),
      'utf8',
    );

    const env = { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId };
    const fetch = async (url) => ({
      ok: true,
      status: 200,
      text: async () => (String(url).includes('/workstreams/home')
        ? JSON.stringify({ workstreams: [{ sessionId: mainId, title: 'Main', access: 'owner' }], pagination: { hasMore: false } })
        : String(url).includes('/computers')
          ? JSON.stringify({ computers: [{ id: 'comp-1' }] })
          : JSON.stringify({ id: mainId, title: 'Main', computerId: 'comp-1' })),
    });
    const rest = createRest({ fetch, env });
    const deps = {
      fs: fsp,
      platform: process.platform,
      env,
      now: () => new Date('2026-06-01T12:00:00.000Z'),
      randomUUID: () => uid(99),
    };

    // startCommand with dry: true validates preconditions and returns commit: null with zero writes
    const st = await startCommand({ dir, opts: {}, rest, deps }, { ownId: mainId, dry: true });
    assert.equal(st.dry, true);
    assert.equal(st.commit, null);

    // teamManageCommand with dry: true validates and returns commit: null
    const tm = await teamManageCommand(
      { dir, cmd: 'team show', opts: { seat: 'Alpha' }, rest, deps },
      { ownId: mainId, key: 'test-key-not-real', dry: true },
    );
    assert.equal(tm.dry, true);
    assert.equal(tm.commit, null);
    assert.equal(tm.seat.roleId, seatRoleId);

    // handoffAskCommand with dry: true validates and returns commit: null
    const ha = await handoffAskCommand(
      { dir, opts: { seat: 'Alpha' }, rest, deps },
      { ownId: mainId, key: 'test-key-not-real', dry: true },
    );
    assert.equal(ha.dry, true);
    assert.equal(ha.commit, null);

    // questionCommand rejects non-member with dry: true
    await assert.rejects(
      () => questionCommand({ dir, opts: {}, rest, deps }, { ownId: mainId, text: 'hi', key: 'test-key-not-real', dry: true }),
      (err) => err instanceof StateError && err.code === 'NO_MAIN',
    );
  });
});
