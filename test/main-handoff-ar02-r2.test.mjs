import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';

// AR-02 (G6a): When h.from is active as main or seat in another local project, archive hints
// must NOT print "ask the user to archive it ..." — print the exact G6a/G3a line instead.

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';

async function withTempHome(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-ar02-r2-'));
  const home = path.join(root, 'home');
  await fsp.mkdir(home, { recursive: true });
  try {
    return await fn({ root, home });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, { routes = {}, env = {}, clock = { t: T0 }, uuidStart = 100 } = {}) {
  const stateDir = pathMod(process.platform).join(homeDir, STATE_DIR_NAME);
  const out = [], err = [], calls = [];
  let seq = uuidStart;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push({ method, path: u.pathname });
    const handler = routes[`${method} ${u.pathname}`] ?? routes['*'];
    if (!handler) return { ok: false, status: 404, text: async () => '{"error":"unhandled"}' };
    const spec = typeof handler === 'function' ? await handler() : handler;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : JSON.stringify(spec.json ?? {});
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: fsp,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch,
    sleep: async (ms) => { clock.t += ms; },
    now: () => new Date(clock.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { deps, out, err, calls, stateDir };
}

function makeHomeRoutes(sessions) {
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP_MAIN }] } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: sessions.map((s) => ({
          sessionId: s.id, title: s.title, access: 'owner', status: 'idle', computerId: COMP_MAIN,
        })),
        pagination: { hasMore: false, nextCursor: null },
      },
    },
  };
  for (const s of sessions) {
    routes[`GET ${sessPath(s.id)}`] = {
      status: 200, json: { sessionId: s.id, title: s.title, status: 'idle', computerId: COMP_MAIN },
    };
    routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
    routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } };
  }
  return routes;
}

async function seedMainHandoffState(home, {
  p1MainId, fromId, handoffId, secondProject = null, stand = null,
}) {
  const stateDir = pathMod(process.platform).join(home, STATE_DIR_NAME);
  const p1Id = uid(100), p1MainRoleId = uid(101);
  const atIso = new Date(T0).toISOString();

  await writeJson(path.join(stateDir, 'format.json'), {
    formatVersion: FORMAT_VERSION, stateDirId: uid(90), createdAt: atIso, updatedAt: atIso,
    ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
  });
  await writeJson(path.join(stateDir, 'config.json'), { formatVersion: FORMAT_VERSION, hostComputerId: COMP_MAIN });
  await writeJson(path.join(stateDir, 'projects', `${p1Id}.json`), {
    formatVersion: FORMAT_VERSION,
    projectId: p1Id,
    name: 'Project One',
    status: 'ACTIVE',
    stateHost: COMP_MAIN,
    createdAt: atIso,
    main: { sessionId: p1MainId, roleId: p1MainRoleId, predecessors: [fromId] },
    slots: [],
    questions: [],
    handoffs: [{
      handoffId,
      seq: 1,
      kind: 'main',
      roleId: p1MainRoleId,
      from: fromId,
      to: p1MainId,
      toHost: COMP_MAIN,
      state: 'SWITCHED',
      createdAt: atIso,
      switchedAt: atIso,
      completedAt: atIso,
      ...(stand ? { archive: { stand, since: atIso, at: atIso, reported: false } } : {}),
    }],
  });

  if (secondProject) {
    const p2Id = uid(200);
    await writeJson(path.join(stateDir, 'projects', `${p2Id}.json`), {
      formatVersion: FORMAT_VERSION,
      projectId: p2Id,
      name: secondProject.name,
      status: secondProject.status ?? 'ACTIVE',
      stateHost: COMP_MAIN,
      createdAt: atIso,
      main: { sessionId: secondProject.mainId, roleId: uid(201) },
      slots: secondProject.slots ?? [],
      questions: [],
      handoffs: [],
    });
  }
}

test('AR-02 (G6a): main handoff W6 — h.from as main of project 2, seat in project 2, and free', { timeout: CASE_MS }, async () => {
  // 1) h.from is the main of another active local project ("Project Two")
  await withTempHome(async ({ home }) => {
    const clock = { t: T0 };
    const fromId = uid(1), succId = uid(2), handoffId = uid(601);
    const from8 = fromId.slice(0, 8).toLowerCase();
    const routes = makeHomeRoutes([
      { id: succId, title: 'Project One main' },
      { id: fromId, title: 'Project Two' },
    ]);
    await seedMainHandoffState(home, {
      p1MainId: succId, fromId, handoffId,
      secondProject: { name: 'Project Two', mainId: fromId },
    });

    // Tick at +10 min (OPEN) then +70 min (NOT_ARCHIVED)
    clock.t = T0 + 10 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);
    clock.t = T0 + 70 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);

    const eS = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assertStateInTemp(home, ['status'], eS.deps);
    assert.equal(await runCli(['status'], eS.deps), EXIT.OK);
    assert.deepEqual(eS.out, [
      `do not archive ${from8}: it is the main of project Project Two`,
      'no open events',
    ]);
    assert.deepEqual(eS.err, []);

    // Reported only once
    const eS2 = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assert.equal(await runCli(['status'], eS2.deps), EXIT.OK);
    assert.deepEqual(eS2.out, ['no open events']);
  });

  // 2) h.from is an active seat in another active local project ("Project Two")
  await withTempHome(async ({ home }) => {
    const clock = { t: T0 };
    const fromId = uid(11), succId = uid(12), p2MainId = uid(13), handoffId = uid(602);
    const from8 = fromId.slice(0, 8).toLowerCase();
    const routes = makeHomeRoutes([
      { id: succId, title: 'Project One main' },
      { id: p2MainId, title: 'Project Two' },
      { id: fromId, title: 'Worker' },
    ]);
    await seedMainHandoffState(home, {
      p1MainId: succId, fromId, handoffId,
      secondProject: {
        name: 'Project Two',
        mainId: p2MainId,
        slots: [{ roleId: uid(211), name: 'Worker', sessionId: fromId, hostComputerId: COMP_MAIN, state: 'ACTIVE', events: [] }],
      },
    });

    clock.t = T0 + 10 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);
    clock.t = T0 + 70 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);

    const eS = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assertStateInTemp(home, ['status'], eS.deps);
    assert.equal(await runCli(['status'], eS.deps), EXIT.OK);
    assert.deepEqual(eS.out, [
      `do not archive ${from8}: it is already a seat in project Project Two`,
      'no open events',
    ]);
    assert.deepEqual(eS.err, []);
  });

  // 3) h.from is free (no active project holds it; even if a closed project lists it as main) -> archive line stays
  await withTempHome(async ({ home }) => {
    const clock = { t: T0 };
    const fromId = uid(21), succId = uid(22), handoffId = uid(603);
    const id8 = handoffId.slice(0, 8).toLowerCase();
    const routes = makeHomeRoutes([
      { id: succId, title: 'Project One main' },
      { id: fromId, title: 'Old Main' },
    ]);
    await seedMainHandoffState(home, {
      p1MainId: succId, fromId, handoffId,
      secondProject: { name: 'Closed Project', status: 'CLOSED', mainId: fromId },
    });

    clock.t = T0 + 10 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);
    clock.t = T0 + 70 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);

    const eS = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assertStateInTemp(home, ['status'], eS.deps);
    assert.equal(await runCli(['status'], eS.deps), EXIT.OK);
    assert.deepEqual(eS.out, [
      `handoff ${id8}: predecessor ${fromId} is not archived; ask the user to archive it in the Factory app`,
      'no open events',
    ]);
    assert.deepEqual(eS.err, []);
  });
});

test('AR-02 (G6a): child-seat handoff (V4/V5) shares helper — h.from as main or seat of project 2 prints do not archive', { timeout: CASE_MS }, async () => {
  for (const mode of ['main', 'seat']) {
    await withTempHome(async ({ home }) => {
      const clock = { t: T0 };
      const p1MainId = uid(31), oldChildId = uid(32), newChildId = uid(33), p2MainId = uid(34), handoffId = uid(610);
      const from8 = oldChildId.slice(0, 8).toLowerCase();
      const stateDir = pathMod(process.platform).join(home, STATE_DIR_NAME);
      const atIso = new Date(T0).toISOString();
      const p1Id = uid(300), p2Id = uid(301), seatRoleId = uid(302), entEvId = uid(303);

      await writeJson(path.join(stateDir, 'format.json'), {
        formatVersion: FORMAT_VERSION, stateDirId: uid(90), createdAt: atIso, updatedAt: atIso,
        ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
      });
      await writeJson(path.join(stateDir, 'config.json'), { formatVersion: FORMAT_VERSION, hostComputerId: COMP_MAIN });
      await writeJson(path.join(stateDir, 'projects', `${p1Id}.json`), {
        formatVersion: FORMAT_VERSION,
        projectId: p1Id,
        name: 'Project One',
        status: 'ACTIVE',
        stateHost: COMP_MAIN,
        createdAt: atIso,
        main: { sessionId: p1MainId, roleId: uid(304) },
        slots: [{
          roleId: seatRoleId, name: 'Worker', sessionId: newChildId, hostComputerId: COMP_MAIN,
          state: 'ACTIVE', predecessors: [oldChildId],
          events: [{
            eventId: entEvId, typ: 'PREDECESSOR_RELEASE', kind: 'slot',
            target: { sessionId: oldChildId, name: 'Worker' },
            state: 'DONE', endState: 'CONFIRMED', endedAt: atIso, attempts: [], log: [],
          }],
        }],
        questions: [],
        handoffs: [{
          handoffId, seq: 1, roleId: seatRoleId, from: oldChildId, fromHost: COMP_MAIN,
          to: newChildId, toHost: COMP_MAIN, predecessorRelease: entEvId,
          state: 'SWITCHED', createdAt: atIso, switchedAt: atIso,
          archive: { status: 'NOT_ARCHIVED', since: atIso, at: atIso, reported: false },
        }],
      });
      await writeJson(path.join(stateDir, 'projects', `${p2Id}.json`), {
        formatVersion: FORMAT_VERSION,
        projectId: p2Id,
        name: 'Project Beta',
        status: 'ACTIVE',
        stateHost: COMP_MAIN,
        createdAt: atIso,
        main: { sessionId: mode === 'main' ? oldChildId : p2MainId, roleId: uid(305) },
        slots: mode === 'seat'
          ? [{ roleId: uid(306), name: 'Helper', sessionId: oldChildId, hostComputerId: COMP_MAIN, state: 'ACTIVE', events: [] }]
          : [],
        questions: [],
        handoffs: [],
      });

      const eMain = makeEnv(home, { env: { FACTORY_SESSION_ID: p1MainId }, clock });
      assertStateInTemp(home, ['status'], eMain.deps);
      assert.equal(await runCli(['status'], eMain.deps), EXIT.OK);
      const expected = mode === 'main'
        ? `do not archive ${from8}: it is the main of project Project Beta`
        : `do not archive ${from8}: it is already a seat in project Project Beta`;
      assert.deepEqual(eMain.out, [expected, 'no open events']);
      assert.deepEqual(eMain.err, []);
    });
  }
});

test('AR-02 (G6a): h.from is main of Project 2 AND seat in Project 3 -> prints both lines with main line first', { timeout: CASE_MS }, async () => {
  await withTempHome(async ({ home }) => {
    const clock = { t: T0 };
    const fromId = uid(41), succId = uid(42), p3MainId = uid(43), handoffId = uid(620);
    const from8 = fromId.slice(0, 8).toLowerCase();
    const stateDir = pathMod(process.platform).join(home, STATE_DIR_NAME);
    const atIso = new Date(T0).toISOString();
    const routes = makeHomeRoutes([
      { id: succId, title: 'Project One main' },
      { id: fromId, title: 'Project Two' },
      { id: p3MainId, title: 'Project Three' },
    ]);

    await seedMainHandoffState(home, { p1MainId: succId, fromId, handoffId });
    // Put Project 3 (seat) at a smaller projectId than Project 2 (main) to verify main-first ordering
    await writeJson(path.join(stateDir, 'projects', `${uid(150)}.json`), {
      formatVersion: FORMAT_VERSION,
      projectId: uid(150),
      name: 'Project Three',
      status: 'ACTIVE',
      stateHost: COMP_MAIN,
      createdAt: atIso,
      main: { sessionId: p3MainId, roleId: uid(151) },
      slots: [{ roleId: uid(152), name: 'Worker', sessionId: fromId, hostComputerId: COMP_MAIN, state: 'ACTIVE', events: [] }],
      questions: [],
      handoffs: [],
    });
    await writeJson(path.join(stateDir, 'projects', `${uid(250)}.json`), {
      formatVersion: FORMAT_VERSION,
      projectId: uid(250),
      name: 'Project Two',
      status: 'ACTIVE',
      stateHost: COMP_MAIN,
      createdAt: atIso,
      main: { sessionId: fromId, roleId: uid(251) },
      slots: [],
      questions: [],
      handoffs: [],
    });

    clock.t = T0 + 10 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);
    clock.t = T0 + 70 * MIN;
    await runCli(['tick'], makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock }).deps);

    const eS = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assertStateInTemp(home, ['status'], eS.deps);
    assert.equal(await runCli(['status'], eS.deps), EXIT.OK);
    assert.deepEqual(eS.out, [
      `do not archive ${from8}: it is the main of project Project Two`,
      `do not archive ${from8}: it is already a seat in project Project Three`,
      'no open events',
    ]);
    assert.deepEqual(eS.err, []);

    // Reported only once
    const eS2 = makeEnv(home, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assert.equal(await runCli(['status'], eS2.deps), EXIT.OK);
    assert.deepEqual(eS2.out, ['no open events']);
  });
});
