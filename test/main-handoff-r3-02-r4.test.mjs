import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { parseHeader } from '../workstream-router/bin/delivery.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { DEFAULT_MAIN_RECORD } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 25000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const MIN = 60 * 1000;
const COMP_A = 'comp-r302';
const MODEL_HELP_OUT = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n';

const FAKE_KEY = 'fk-' + 'r302k'.repeat(8);
const headerOf = (raw) => parseHeader(String(raw ?? '').replace(/\r\n/g, '\n').split('\n')[0]);

const SEAT_RECORD = {
  task: 'Deliver seat work',
  status: 'Checkpoint ready',
  work_state_ref: 'branch:work/r302',
  evidence_ref: 'tests:pass',
  next_step: 'Finish remaining checks',
};

async function withTempDir(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-r302-'));
  try {
    return await fn(root);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

function makeEnv(home, { routes = {}, env = {}, clock, uuidStart = 300 }) {
  const binDir = path.join(home, 'fake-bin');
  const binName = process.platform === 'win32' ? 'droid.exe' : 'droid';
  const droidBin = path.join(binDir, binName);
  const norm = (p) => (process.platform === 'win32' ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
  const droidNorm = norm(droidBin);
  const out = [], err = [], calls = [];
  let seq = uuidStart;

  const wrappedFs = {
    ...fsp,
    stat: async (p, ...a) => (norm(p) === droidNorm
      ? { isFile: () => true, isDirectory: () => false, mtimeMs: 1700000000000, size: 1234 }
      : fsp.stat(p, ...a)),
    access: async (p, ...a) => (norm(p) === droidNorm ? undefined : fsp.access(p, ...a)),
  };

  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const rec = { method, path: u.pathname, body };
    calls.push(rec);
    const handler = routes[`${method} ${u.pathname}`] ?? routes[`${method} *`] ?? { status: 200, json: { ok: true } };
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : JSON.stringify(spec.json ?? {});
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };

  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
    fs: wrappedFs,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, PATH: binDir, ...env },
    fetch,
    execFile: async () => ({ stdout: MODEL_HELP_OUT, stderr: '' }),
    sleep: async () => {},
    now: () => new Date(clock.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { deps, out, err, calls, posts: () => calls.filter((c) => c.method === 'POST') };
}

async function seedFormat6WithExpiredSeatOffer(root) {
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const stateDir = path.join(home, STATE_DIR_NAME);
  await fsp.mkdir(work, { recursive: true });

  const pid = uid(10);
  const mainId = uid(11);
  const mainRoleId = uid(12);
  const seatRole = uid(20);
  const seatSess = uid(21);
  const oldSuccId = uid(30);
  const newTargetId = uid(31);
  const expHandoffId = uid(40);
  const expEvId = uid(41);
  const kw = `handoff-${seatRole.slice(0, 8)}-11223344`;

  await writeJson(path.join(stateDir, 'format.json'), {
    formatVersion: FORMAT_VERSION,
    stateDirId: uid(1),
    codeVersion: '1.0.0',
  });
  await writeJson(path.join(stateDir, 'config.json'), {
    formatVersion: FORMAT_VERSION,
    hostComputerId: COMP_A,
  });
  const projFile = path.join(stateDir, 'projects', `${pid}.json`);
  await writeJson(projFile, {
    formatVersion: FORMAT_VERSION,
    projectId: pid,
    name: 'R302Proj',
    status: 'ACTIVE',
    stateHost: COMP_A,
    main: {
      roleId: mainRoleId,
      sessionId: mainId,
      models: { orchestrator: 'model-orch' },
      handoffSeq: 0,
    },
    slots: [
      {
        roleId: seatRole,
        name: 'Seat0',
        sessionId: seatSess,
        hostComputerId: COMP_A,
        state: 'ACTIVE',
        models: { orchestrator: 'model-orch', agent: 'model-orch' },
        handoffSeq: 1,
        request: {
          passcode: kw,
          from: seatSess,
          eventId: uid(39),
          at: new Date(T0 - 60 * MIN).toISOString(),
          beforeStart: [],
          openAtStart: [],
        },
        events: [
          {
            eventId: expEvId,
            typ: 'HANDOFF',
            kind: 'slot',
            projectId: pid,
            roleId: seatRole,
            handoffId: expHandoffId,
            target: { sessionId: oldSuccId, name: 'OldSucc' },
            header: `[wsr/1 HANDOFF e=${expEvId} p=${pid} f=${mainId} t=${oldSuccId} r=${seatRole} len=1 sha=0000000000000000]`,
            body: 'expired offer',
            state: 'PLANNED',
            endState: null,
            attempts: [{ at: new Date(T0 - 55 * MIN).toISOString(), class: 'ok', status: 200 }],
            createdAt: new Date(T0 - 55 * MIN).toISOString(),
            deadlineAt: new Date(T0 + 5 * MIN).toISOString(),
          },
        ],
      },
    ],
    handoffs: [
      {
        handoffId: expHandoffId,
        seq: 1,
        roleId: seatRole,
        from: seatSess,
        to: oldSuccId,
        toHost: COMP_A,
        until: new Date(T0 - 5 * MIN).toISOString(),
        record: null,
        openAtStart: [],
        beforeStart: [],
        state: 'OFFER',
        reason: null,
        createdAt: new Date(T0 - 55 * MIN).toISOString(),
        switchedAt: null,
      },
    ],
    questions: [],
    createdAt: new Date(T0 - 90 * MIN).toISOString(),
  });

  return { home, work, stateDir, projFile, pid, mainId, seatRole, seatSess, newTargetId, expHandoffId, expEvId, kw };
}

test('R3-02: handoff start on format 6 with valid credentials does not skip expiry maintenance for an expired seat offer and reject with HANDOFF_OPEN', { timeout: CASE_MS }, async () => {
  await withTempDir(async (root) => {
    const clock = { t: T0 };
    const { home, work, stateDir, projFile, mainId, newTargetId, expHandoffId, expEvId, kw } = await seedFormat6WithExpiredSeatOffer(root);
    const recFile = path.join(work, 'seat-rec.json');
    await writeJson(recFile, SEAT_RECORD);

    const routes = {
      [`GET /api/v0/sessions/${newTargetId}`]: {
        status: 200,
        json: { sessionId: newTargetId, title: 'Fresh User Session', status: 'idle', computerId: COMP_A },
      },
      [`POST /api/v0/sessions/${newTargetId}/messages`]: { status: 200, json: { ok: true } },
    };

    const e = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    const code = await runCli(
      ['handoff', 'start', 'Seat0', '--to', newTargetId, '--file', recFile, '--passcode', kw],
      e.deps,
    );
    assert.equal(code, EXIT.PENDING, `expected EXIT.PENDING (3), got ${code}: err=${JSON.stringify(e.err)}`);
    assert.equal(e.err.some((l) => l.includes('HANDOFF_OPEN')), false, `must not reject with HANDOFF_OPEN: ${JSON.stringify(e.err)}`);

    const offerPost = e.posts().find((p) => p.path === `/api/v0/sessions/${newTargetId}/messages` && headerOf(p.body?.text)?.typ === 'HANDOFF');
    assert.ok(offerPost, 'expected new HANDOFF offer POST to newTargetId');

    const fmt = await readJson(path.join(stateDir, 'format.json'));
    assert.equal(fmt.formatVersion, FORMAT_VERSION, 'format.json must step forward to current format version');

    const proj = await readJson(projFile);
    const expired = proj.handoffs.find((h) => h.handoffId === expHandoffId);
    assert.equal(expired.state, 'DISCARDED');
    assert.equal(expired.reason, 'DEADLINE');
    const expEv = proj.slots[0].events.find((ev) => ev.eventId === expEvId);
    assert.equal(expEv.endState, 'FAILED(DEADLINE)');
    assert.equal(proj.handoffs.some((h) => h.seq === 2 && h.state === 'OFFER' && h.to === newTargetId), true);
  });
});

test('R3-02 control: handoff new --main on format 6 with valid credentials also expires an expired seat offer cleanly instead of rejecting HANDOFF_OPEN', { timeout: CASE_MS }, async () => {
  await withTempDir(async (root) => {
    const clock = { t: T0 };
    const { home, work, stateDir, projFile, mainId, expHandoffId } = await seedFormat6WithExpiredSeatOffer(root);
    const recFile = path.join(work, 'main-rec.json');
    await writeJson(recFile, DEFAULT_MAIN_RECORD);
    const succMainId = uid(90);
    let checkBody = null;

    const routes = {
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succMainId, computerId: COMP_A } },
      [`PATCH /api/v0/sessions/${succMainId}`]: { status: 200, json: { ok: true } },
      [`POST /api/v0/sessions/${succMainId}/messages`]: (rec) => {
        if (headerOf(rec.body?.text)?.typ === 'CHECK') checkBody = rec.body.text;
        return { status: 200, json: { ok: true } };
      },
      [`GET /api/v0/sessions/${succMainId}/messages`]: () => ({
        status: 200,
        json: {
          messages: checkBody
            ? [{ role: 'user', seq: 1, text: checkBody }, { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' }]
            : [],
          pagination: { hasMore: false, nextCursor: null },
        },
      }),
    };

    const e = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    const code = await runCli(
      ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'],
      e.deps,
    );
    assert.equal(code, EXIT.PENDING, `expected EXIT.PENDING (3), got ${code}: err=${JSON.stringify(e.err)}`);
    assert.equal(e.err.some((l) => l.includes('HANDOFF_OPEN')), false);

    const fmt = await readJson(path.join(stateDir, 'format.json'));
    assert.equal(fmt.formatVersion, FORMAT_VERSION);
    const proj = await readJson(projFile);
    const expired = proj.handoffs.find((h) => h.handoffId === expHandoffId);
    assert.equal(expired.state, 'DISCARDED');
    assert.equal(expired.reason, 'DEADLINE');
    assert.equal(proj.handoffs.some((h) => h.kind === 'main' && h.seq === 1 && h.state === 'OFFER'), true);
  });
});
