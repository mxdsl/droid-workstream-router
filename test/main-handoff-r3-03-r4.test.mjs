import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { parseHeader } from '../workstream-router/bin/delivery.mjs';
import { HANDOFF_DATA_MAX_BYTES } from '../workstream-router/bin/receive.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { DEFAULT_MAIN_RECORD, mainMarker } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 25000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const MIN = 60 * 1000;
const COMP_A = 'comp-r303';
const MODEL_HELP_OUT = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n';

const PROBE_UUID = uid(0);
const FAKE_KEY = 'fk-' + 'r303k'.repeat(8);
const headerOf = (raw) => parseHeader(String(raw ?? '').replace(/\r\n/g, '\n').split('\n')[0]);
const bodyTextOf = (raw) => String(raw ?? '').replace(/\r\n/g, '\n').split('\n').slice(4).join('\n');

async function withTempDir(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-r303-'));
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

function buildSizedMainRecord(proj, { targetBytes, seq }) {
  const seats = proj.slots
    .filter((s) => s.state === 'ACTIVE')
    .map((s) => ({ role: s.roleId, name: s.name, session: s.sessionId }));
  const baseRec = {
    ...DEFAULT_MAIN_RECORD,
    project_rules: 'p'.repeat(8000),
    approvals: 'f'.repeat(2000),
    user_questions: 'n',
  };
  const probeOf = (nLen) => {
    const rec = {
      ...baseRec,
      user_questions: 'n'.repeat(nLen),
      handoff_id: PROBE_UUID,
      seq,
      project: proj.projectId,
      role: proj.main.roleId,
      predecessor: proj.main.sessionId,
      successor: PROBE_UUID,
      open_questions: [],
      seats,
    };
    return Buffer.byteLength(`handoff=${PROBE_UUID} seq=${seq}\n\n${JSON.stringify(rec)}`, 'utf8');
  };
  const len1 = probeOf(1);
  const needed = targetBytes - len1 + 1;
  assert.ok(needed >= 1 && needed <= 4000, `user_questions length ${needed} out of range`);
  assert.equal(probeOf(needed), targetBytes);
  return { ...baseRec, user_questions: 'n'.repeat(needed) };
}

async function seedProjectWithUnclearM9(root, { seatCount = 185 } = {}) {
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const stateDir = path.join(home, STATE_DIR_NAME);
  await fsp.mkdir(work, { recursive: true });

  const pid = uid(10);
  const mainId = uid(11);
  const mainRoleId = uid(12);
  const h9Id = uid(9009);
  const slots = [];
  for (let i = 0; i < seatCount; i += 1) {
    slots.push({
      roleId: uid(1000 + i),
      name: `Seat${String(i).padStart(3, '0')}-${'x'.repeat(72)}`,
      sessionId: uid(2000 + i),
      hostComputerId: COMP_A,
      state: 'ACTIVE',
      models: { orchestrator: 'model-orch', agent: 'model-orch' },
      events: [],
    });
  }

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
  const proj = {
    formatVersion: FORMAT_VERSION,
    projectId: pid,
    name: 'R303Proj',
    status: 'ACTIVE',
    stateHost: COMP_A,
    main: {
      roleId: mainRoleId,
      sessionId: mainId,
      models: { orchestrator: 'model-orch' },
      handoffSeq: 9,
    },
    slots,
    handoffs: [
      {
        handoffId: h9Id,
        seq: 9,
        kind: 'main',
        roleId: mainRoleId,
        from: mainId,
        to: null,
        toHost: null,
        startHost: COMP_A,
        started: true,
        startOpen: true,
        attempt: 1,
        model: 'model-orch',
        d1: DEFAULT_MAIN_RECORD,
        beforeStart: [],
        openAtStart: [],
        until: null,
        record: null,
        state: 'UNCLEAR',
        reason: null,
        createdAt: new Date(T0 - 15 * MIN).toISOString(),
        switchedAt: null,
      },
    ],
    questions: [],
    createdAt: new Date(T0 - 90 * MIN).toISOString(),
  };
  await writeJson(projFile, proj);
  return { home, work, stateDir, projFile, proj, mainId, mainRoleId, h9Id };
}

function modelCheckRoutes(succId) {
  let checkBody = null;
  return {
    [`PATCH /api/v0/sessions/${succId}`]: { status: 200, json: { ok: true } },
    [`POST /api/v0/sessions/${succId}/messages`]: (rec) => {
      if (headerOf(rec.body?.text)?.typ === 'CHECK') checkBody = rec.body.text;
      return { status: 200, json: { ok: true } };
    },
    [`GET /api/v0/sessions/${succId}/messages`]: () => ({
      status: 200,
      json: {
        messages: checkBody
          ? [{ role: 'user', seq: 1, text: checkBody }, { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' }]
          : [],
        pagination: { hasMore: false, nextCursor: null },
      },
    }),
  };
}

test('R3-03: --replace on /m9 with empty search rechecks size for /m10 BEFORE starting /m10 and rejects with exit 2 and 0 createWorkstream POSTs', { timeout: CASE_MS }, async () => {
  await withTempDir(async (root) => {
    const clock = { t: T0 };
    const { home, work, projFile, proj, mainId, h9Id } = await seedProjectWithUnclearM9(root);
    const recFile = path.join(work, 'rec-48000-at-seq9.json');
    // 48,000 B at seq=9 -> 48,002 B at seq=10
    await writeJson(recFile, buildSizedMainRecord(proj, { targetBytes: HANDOFF_DATA_MAX_BYTES, seq: 9 }));

    let createCalls = 0;
    const routes = {
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
      'POST /api/v0/sessions/workstreams': () => {
        createCalls += 1;
        return { status: 201, json: { sessionId: uid(99), computerId: COMP_A } };
      },
    };

    const e = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    const code = await runCli(
      ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'],
      e.deps,
    );
    assert.equal(code, EXIT.USAGE, `expected exit 2 before starting /m10, got ${code}: err=${JSON.stringify(e.err)}`);
    assert.equal(
      e.err.join('\n').includes('invalid handoff record: too large with 185 seats; shorten project_rules, user_questions or approvals'),
      true,
      `expected exact E2 size rejection line, got ${JSON.stringify(e.err)}`,
    );
    assert.equal(createCalls, 0, 'must NOT call createWorkstream for /m10 when seq=10 exceeds 48,000 B');

    const pAfter = await readJson(projFile);
    assert.equal(pAfter.main.handoffSeq, 9, 'main.handoffSeq must remain 9');
    assert.equal(pAfter.handoffs.some((h) => h.seq === 10), false, 'must not create an seq=10 handoff entry');
    const h9 = pAfter.handoffs.find((h) => h.handoffId === h9Id);
    assert.equal(h9.state, 'UNCLEAR', '/m9 must remain UNCLEAR when /m10 was not started');
  });
});

test('R3-03 control: --replace on /m9 with 48,000 B record still takes over /m9 when found, and starts /m10 when empty search + record fits at seq=10', { timeout: CASE_MS }, async () => {
  // 1) Takeover when /m9 is found -> fits at 48,000 B with seq=9, 0 createWorkstream POSTs
  await withTempDir(async (root) => {
    const clock = { t: T0 };
    const succ9Id = uid(89);
    const { home, work, proj, mainId, mainRoleId } = await seedProjectWithUnclearM9(root);
    const recFile = path.join(work, 'rec-48000-at-seq9.json');
    await writeJson(recFile, buildSizedMainRecord(proj, { targetBytes: HANDOFF_DATA_MAX_BYTES, seq: 9 }));

    let createCalls = 0;
    const routes = {
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [{ sessionId: succ9Id, title: `R303Proj main ${mainMarker(mainRoleId, 9)}`, computerId: COMP_A, status: 'idle' }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
      'POST /api/v0/sessions/workstreams': () => { createCalls += 1; return { status: 201, json: { sessionId: uid(99), computerId: COMP_A } }; },
      ...modelCheckRoutes(succ9Id),
    };

    const e = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const code = await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'], e.deps);
    assert.equal(code, EXIT.PENDING, `takeover of /m9 at 48,000 B must succeed: ${JSON.stringify(e.err)}`);
    assert.equal(createCalls, 0, 'takeover must not start a new workstream');
    const offerPost = e.posts().find((p) => p.path === `/api/v0/sessions/${succ9Id}/messages` && headerOf(p.body?.text)?.typ === 'HANDOFF');
    assert.ok(offerPost && bodyTextOf(offerPost.body.text).includes('seq=9'));
  });

  // 2) Replacement when /m9 search is empty and record is exactly 48,000 B at seq=10 -> starts /m10
  await withTempDir(async (root) => {
    const clock = { t: T0 };
    const succ10Id = uid(90);
    const { home, work, projFile, proj, mainId, mainRoleId } = await seedProjectWithUnclearM9(root);
    const recFile = path.join(work, 'rec-48000-at-seq10.json');
    await writeJson(recFile, buildSizedMainRecord(proj, { targetBytes: HANDOFF_DATA_MAX_BYTES, seq: 10 }));

    const createdTitles = [];
    const routes = {
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
      'POST /api/v0/sessions/workstreams': (rec) => {
        createdTitles.push(rec.body?.title ?? '');
        return { status: 201, json: { sessionId: succ10Id, computerId: COMP_A } };
      },
      ...modelCheckRoutes(succ10Id),
    };

    const e = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    const code = await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'], e.deps);
    assert.equal(code, EXIT.PENDING, `replacement /m10 at 48,000 B must succeed: ${JSON.stringify(e.err)}`);
    assert.equal(createdTitles.length, 1);
    assert.equal(createdTitles[0].includes(mainMarker(mainRoleId, 10)), true);
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.main.handoffSeq, 10);
    assert.equal(pAfter.handoffs.find((h) => h.seq === 9).reason, 'REPLACED');
    assert.equal(pAfter.handoffs.find((h) => h.seq === 10).state, 'OFFER');
  });
});
