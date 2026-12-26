import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RestError } from '../workstream-router/bin/rest.mjs';
import { FORMAT_VERSION } from '../workstream-router/bin/state.mjs';
import { MAX_DUE_RETRIES, listDue } from '../workstream-router/bin/delivery.mjs';
import { TICK_BUDGET_MS as WSR_TICK_BUDGET_MS } from '../workstream-router/bin/wsr.mjs';
import { fixedPrefixUid as uid } from '../test-helpers/session-api.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withTempDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('M1 maintenance.mjs exports TICK_BUDGET_MS matching wsr.mjs re-export', async () => {
  const mod = await import('../workstream-router/bin/maintenance.mjs');
  assert.equal(mod.TICK_BUDGET_MS, 20000);
  assert.equal(WSR_TICK_BUDGET_MS, mod.TICK_BUDGET_MS);
});

test('M2 listDryDueItems aggregates outbox + slots and uncaps outbox for uninstall', async () => {
  const { listDryDueItems } = await import('../workstream-router/bin/maintenance.mjs');
  const now = new Date('2026-06-01T12:00:00.000Z');
  const past = new Date('2026-06-01T11:40:00.000Z').toISOString();
  const future = new Date('2026-06-01T12:40:00.000Z').toISOString();
  const total = MAX_DUE_RETRIES + 3;
  const outbox = Array.from({ length: total }, (_, i) => ({
    formatVersion: FORMAT_VERSION,
    eventId: uid(i + 1),
    typ: 'MSG',
    kind: 'free',
    projectId: '-',
    target: { sessionId: uid(99), name: 'Peer' },
    createdAt: past,
    firstAttemptAt: past,
    deadlineAt: future,
    attempts: [{ k: 1, at: past, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    state: 'OPEN',
    endState: null,
  }));

  await withTempDir('wsr-maint-dry-', async (dir) => {
    const ctx = {
      dir,
      outbox,
      deps: {
        fs: fsp,
        platform: process.platform,
        now: () => now,
        listDue,
        listDueSlots: async () => [{ id: 'slot-1', summary: 'slot retry' }],
      },
    };
    const normal = await listDryDueItems(ctx, { cmd: 'status' });
    assert.equal(normal.length, MAX_DUE_RETRIES + 1);

    const uninst = await listDryDueItems(ctx, { cmd: 'uninstall' });
    assert.equal(uninst.length, total + 1);
  });
});

test('M3 runPreCommandMaintenance skips due work on handoff abort, runs normal pass, and handles RestError on uninstall', async () => {
  const { runPreCommandMaintenance } = await import('../workstream-router/bin/maintenance.mjs');
  await withTempDir('wsr-maint-pre-', async (dir) => {
    let dueCalls = 0;
    let slotCalls = 0;
    const baseCtx = {
      argv: [],
      dir,
      outbox: [],
      deps: {
        fs: fsp,
        platform: process.platform,
        env: {},
        now: () => new Date('2026-06-01T12:00:00.000Z'),
        processDue: async () => { dueCalls += 1; return [{ eventId: 'e1', exit: 3 }]; },
        processDueSlots: async () => { slotCalls += 1; return [{ eventId: 'e2', exit: 1 }]; },
      },
    };

    // 1) handoff abort skips due work
    const abortReports = [];
    const abortExit = await runPreCommandMaintenance(baseCtx, {
      cmd: 'handoff abort',
      ownId: '',
      parsed: null,
      onReport: (r) => abortReports.push(r),
      onHint: () => {},
      onReportPartial: () => {},
      onFlushRest: () => {},
    });
    assert.equal(dueCalls, 0);
    assert.equal(slotCalls, 0);
    assert.equal(abortReports.length, 0);
    assert.equal(abortExit, 0);

    // 2) normal command runs both phases and returns max exit
    const normalReports = [];
    const normalExit = await runPreCommandMaintenance(baseCtx, {
      cmd: 'status',
      ownId: '',
      parsed: null,
      onReport: (r) => normalReports.push(r),
      onHint: () => {},
      onReportPartial: () => {},
      onFlushRest: () => {},
    });
    assert.equal(dueCalls, 1);
    assert.equal(slotCalls, 1);
    assert.equal(normalReports.length, 2);
    assert.equal(normalExit, 3);

    // 3) uninstall catches RestError from processDueSlots via onFlushRest without throwing
    const flushed = [];
    await runPreCommandMaintenance({
      ...baseCtx,
      deps: {
        ...baseCtx.deps,
        processDueSlots: async () => { throw new RestError('NETWORK', 'offline'); },
      },
    }, {
      cmd: 'uninstall',
      ownId: '',
      parsed: null,
      onReport: () => {},
      onHint: () => {},
      onReportPartial: () => {},
      onFlushRest: (err) => flushed.push(err.code),
    });
    assert.deepEqual(flushed, ['NETWORK']);
  });
});

test('M4 runTick returns 0 with zero fetch and no state dir created when state is absent', async () => {
  const { runTick } = await import('../workstream-router/bin/maintenance.mjs');
  await withTempDir('wsr-maint-tick-', async (home) => {
    const stateDir = path.join(home, '.droid-workstream-router');
    let fetches = 0;
    const code = await runTick([], {
      os: { userInfo: () => ({ homedir: home }), homedir: () => home },
      fs: fsp,
      env: {},
      platform: process.platform,
      pid: process.pid,
      now: () => new Date('2026-06-01T12:00:00.000Z'),
      randomUUID: () => uid(1),
      fetch: async () => { fetches += 1; throw new Error('unexpected fetch'); },
      listDue,
      listDueSlots: async () => [],
      processDue: async () => [],
      processDueSlots: async () => [],
      tickBudgetMs: 0,
    });
    assert.equal(code, 0);
    assert.equal(fetches, 0);
    await assert.rejects(() => fsp.stat(stateDir), { code: 'ENOENT' });
  });
});

test('M5 wsr.mjs delegates maintenance to maintenance.mjs and imports no low-level tick/hint workers', async () => {
  const src = await fsp.readFile(path.join(REPO_ROOT, 'workstream-router', 'bin', 'wsr.mjs'), 'utf8');
  assert.match(src, /from '\.\/maintenance\.mjs'/);
  const forbidden = [
    'finalizeBlockedOutbox', 'takeHeldReports', 'takeHeldSlotReports',
    'clearCompletedMainReservation', 'findArchiveCheckCandidates', 'findMainCheckCandidates',
    'hasMissingHandoffOk', 'hasPendingMainCompletions', 'inspectClosingWork', 'needsRestart',
    'processArchiveChecks', 'processClosingCompletion', 'processClosingWork', 'processMainChecks',
    'processMainCompletions', 'processNotices', 'processRestarts', 'processSuccessorHandoffs',
    'takeArchiveHints', 'takeMainwechselHints', 'takeSuccessorHandoffHints',
  ];
  const found = forbidden.filter((name) => new RegExp(`\\b${name}\\b`).test(src));
  assert.deepEqual(found, [], `wsr.mjs still references low-level maintenance workers: ${found.join(', ')}`);
});
