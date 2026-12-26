import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { HANDOFF_DATA_MAX_BYTES } from '../workstream-router/bin/receive.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import {
  DEFAULT_MAIN_RECORD, mainMarker, openMainByHand, writeMainRecord,
} from './helpers/main-handoff.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp, isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';
import { extractBodyText, extractReply } from '../test-helpers/message-text.mjs';
import { makeProjectWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { hashStateDir, readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for main handoff — S1 (start: E1, E3, E5, A8), S2 (refused before start: E1, E2),
// and S3 (building blocks: E0, E3, B1, L1).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT_A = 'comp-seat-a';
const COMP_SEAT_B = 'comp-seat-b';

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-alt    Alternate model',
  '',
].join('\n');

const A8_BRIEF = [
  'You were started by the Workstream Router as the successor of the main of a project. Reply only with READY and wait.',
  'Do not start any work until a router message hands you the main. When a message begins with "[wsr/1 ", write it unchanged to a file with a file tool, never through a shell string, run `wsr receive --file <path>` and follow the result. Store message files in the folder printed by `wsr messages` using the first 8 characters of your session id and a random part in the filename; never overwrite an existing file, and use one file per target.',
  'If the router shows a handoff record for the main, check that you can reach work_state_ref, tell the user which user questions and approvals you take over, then run the confirm command it shows.',
].join('\n');

const MAIN_RECORD_KEYS = [
  'task', 'status', 'work_state_ref', 'evidence_ref', 'next_step',
  'project_rules', 'user_questions', 'approvals',
];

const uidWithPrefix = (p8, n) => [p8.toLowerCase(), '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-new-'));
  const mainHome = path.join(root, 'home-main');
  const childAHome = path.join(root, 'home-child-a');
  const childBHome = path.join(root, 'home-child-b');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childAHome, { recursive: true }),
    fsp.mkdir(childBHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childAHome, childBHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeFakeFetch(routes = {}, timeline = null) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, searchParams: u.searchParams, body };
    calls.push(rec);
    if (timeline) timeline.push({ kind: 'fetch', method, path: u.pathname, query: u.search, body });
    const key = `${method} ${u.pathname}`;
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*'];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    if (spec?.throw) throw spec.throw;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => raw,
      json: async () => JSON.parse(raw),
    };
  };
  return { fetch, calls };
}

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100,
  fsOverrides = {}, helpText = HELP_MODELS, timeline = null, extraDeps = {},
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(stateDir, mergedOverrides, timeline);
  const recFetch = makeFakeFetch(routes, timeline);
  const out = [];
  const err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const hasPathKey = Object.keys(env).some((k) => (platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...(!hasPathKey ? { PATH: defaultBin } : {}), ...env },
    fetch: recFetch.fetch,
    execFile: async () => ({ stdout: helpText, stderr: '' }),
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...extraDeps,
  };
  return {
    deps,
    out,
    err,
    stateDir,
    clk,
    renames: recFs.renames,
    projWrites: recFs.projWrites,
    calls: recFetch.calls,
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
  };
}

function makeModelCheckRoutes(targetId, { answerModelId = 'model-orch', patchSpec, postSpec, getSpec } = {}) {
  let checkText = null;
  return {
    [`PATCH ${sessPath(targetId)}`]: patchSpec ?? { status: 200, json: { ok: true } },
    [`POST ${msgsPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) {
        checkText = rec.body.text;
        if (typeof postSpec === 'function') return postSpec(rec, { isCheck: true });
        return { status: 200, json: { ok: true } };
      }
      if (typeof postSpec === 'function') return postSpec(rec, { isCheck: false });
      return postSpec ?? { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(targetId)}`]: (rec) => {
      if (typeof getSpec === 'function') return getSpec(rec, { checkText });
      if (getSpec) return getSpec;
      const msgs = [];
      if (checkText) {
        msgs.push({ role: 'user', seq: 1, text: checkText });
        msgs.push({ role: 'assistant', seq: 2, modelId: answerModelId, text: 'ok' });
      }
      return { status: 200, json: { messages: msgs, pagination: { hasMore: false, nextCursor: null } } };
    },
  };
}

function makeSessionRoutes(sessions, extraRoutes = {}) {
  const computers = [...new Set(sessions.map((s) => s.computerId).filter(Boolean))];
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: computers.map((id) => ({ computerId: id })) } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: sessions.map((s) => ({
          sessionId: s.id, title: s.title ?? s.id, access: 'owner', status: 'idle',
          ...(s.computerId ? { computerId: s.computerId } : {}),
        })),
        pagination: { hasMore: false, nextCursor: null },
      },
    },
    'GET /api/v0/sessions/workstreams': {
      status: 200,
      json: { sessions: [], pagination: { hasMore: false, nextCursor: null } },
    },
  };
  for (const s of sessions) {
    routes[`GET ${sessPath(s.id)}`] = {
      status: 200,
      json: { sessionId: s.id, title: s.title ?? s.id, status: 'idle', ...(s.computerId ? { computerId: s.computerId } : {}) },
    };
    if (s.modelAnswer) {
      Object.assign(routes, makeModelCheckRoutes(s.id, { answerModelId: s.modelAnswer }));
    } else {
      routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
      routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } };
    }
  }
  return { ...routes, ...extraRoutes };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides, timeline } = {}) {
  const msgFile = path.join(workDir, `mh-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides, timeline });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

async function addActiveSeat(ws, {
  mainId, childId, childHome, routes, clock, taskText, model = 'unchanged', uuidBase = 120,
}) {
  const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
  await fsp.writeFile(taskFile, taskText, 'utf8');
  const addArgv = model === 'unchanged'
    ? ['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile]
    : ['team', 'add', '--existing', childId, '--model', model, '--text-file', taskFile, '--force'];
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase });
  assertStateInTemp(ws.mainHome, addArgv, eAdd.deps);
  assert.equal(await runCli(addArgv, eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));
  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  assert.ok(assignPost, 'expected ASSIGN POST');
  const rAssign = await deliverText(childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: uuidBase + 10 });
  assert.equal(rAssign.code, EXIT.OK, JSON.stringify(rAssign.err));
  const rAckAssign = await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 20 });
  assert.equal(rAckAssign.code, EXIT.OK, JSON.stringify(rAckAssign.err));

  const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase + 30 });
  assertStateInTemp(ws.mainHome, ['status'], eSt.deps);
  await runCli(['status'], eSt.deps);
  const workPost = eSt.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'WORK');
  assert.ok(workPost, 'expected initial WORK POST');
  const rWork = await deliverText(childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: uuidBase + 40 });
  assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
  const rAckWork = await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 50 });
  assert.equal(rAckWork.code, EXIT.OK, JSON.stringify(rAckWork.err));
}

const reuse = reuseSetup();
async function setupProjectWithSeats(ws, {
  projectName = 'MainProj',
  clock = { t: T0 },
  seatCount = 1,
  includeReleasedSeat = false,
  extraSessions = [],
  extraRoutes = {},
} = {}) {
  const mainId = uid(1);
  const childAId = uid(2);
  const childBId = uid(3);
  const childCId = uid(4);
  const sessions = [
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    ...(seatCount >= 1 ? [{ id: childAId, title: 'SeatA', computerId: COMP_SEAT_A, modelAnswer: 'model-orch' }] : []),
    ...(seatCount >= 2 ? [{ id: childBId, title: 'SeatB', computerId: COMP_SEAT_B, modelAnswer: 'model-orch' }] : []),
    ...(includeReleasedSeat ? [{ id: childCId, title: 'SeatReleased', computerId: COMP_SEAT_B }] : []),
    ...extraSessions,
  ];
  const routes = makeSessionRoutes(sessions, extraRoutes);

  await reuse({
    key: { projectName, seatCount, includeReleasedSeat, extraSessions, extraRoutes },
    root: ws.root,
    routes,
    clock,
  }, async (routes) => {
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    if (seatCount >= 1) {
      await addActiveSeat(ws, { mainId, childId: childAId, childHome: ws.childAHome, routes, clock, taskText: 'Task A', model: 'model-orch', uuidBase: 120 });
    }
    if (seatCount >= 2) {
      await addActiveSeat(ws, { mainId, childId: childBId, childHome: ws.childBHome, routes, clock, taskText: 'Task B', model: 'model-orch', uuidBase: 200 });
    }
    if (includeReleasedSeat) {
      await addActiveSeat(ws, { mainId, childId: childCId, childHome: ws.childBHome, routes, clock, taskText: 'Task C', uuidBase: 280 });
      const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
      assert.equal(await runCli(['team', 'release', 'SeatReleased'], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
      const relPost = eRel.posts().find((p) => p.path === msgsPath(childCId) && headerOf(p.body.text)?.typ === 'RELEASE');
      assert.ok(relPost);
      const rRel = await deliverText(ws.childBHome, ws.workDir, childCId, relPost.body.text, { routes, clock, uuidStart: 360 });
      assert.equal(rRel.code, EXIT.OK);
      await deliverText(ws.mainHome, ws.workDir, mainId, rRel.posts()[0].body.text, { routes, clock, uuidStart: 370 });
    }
  });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  return { routes, mainStateDir, projFile, proj, mainId, childAId, childBId, childCId, clock };
}

function makeSyntheticActiveSeats(count, startIdx = 5000) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const n = startIdx + i;
    const rid = uid(n);
    const sid = uid(n + 10000);
    out.push({
      roleId: rid,
      name: `Worker-${String(i + 1).padStart(3, '0')}`,
      source: { kind: 'existing', id: sid },
      sessionId: sid,
      hostComputerId: COMP_SEAT_A,
      models: { orchestrator: 'model-orch', agent: null },
      state: 'ACTIVE',
      workText: 'Synthetic seat task',
      events: [],
    });
  }
  return out;
}

// 80-codepoint ASCII seat names; E5 keeps them unchanged (1 to 80 code points).
function longSeatName(i) {
  return `Worker-${String(i + 1).padStart(3, '0')}-`.padEnd(80, 'x');
}
function makeOversizeSeats() {
  return makeSyntheticActiveSeats(200).map((s, i) => ({ ...s, name: longSeatName(i) }));
}
// E5 text for 200 such seats with this record is about 61,800 bytes. The values alone
// (no keys, quotes or header) are 54,000 bytes, 6,000 over the limit. Each part alone stays
// under it (record without seats about 24,200 B, seats with the default record about 38,400 B),
// so a size check that leaves out either part fails these tests.
const OVERSIZE_RECORD = Object.freeze({
  status: 's'.repeat(7900),
  project_rules: 'p'.repeat(7900),
  user_questions: 'n'.repeat(3900),
  approvals: 'f'.repeat(3900),
});
function oversizeValueBytes() {
  return Object.values(OVERSIZE_RECORD).reduce((n, v) => n + Buffer.byteLength(v, 'utf8'), 0)
    + makeOversizeSeats().reduce((n, s) => n + Buffer.byteLength(s.name, 'utf8') + s.roleId.length + s.sessionId.length, 0);
}

function makeTimeoutError() {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

// ===========================================================================
// S1: Start (E1, E3, E5, A8)
// ===========================================================================

test('main handoff S1a: wsr handoff new --main starts on p.stateHost with A8 brief, STARTING+startOpen before POST, MODEL->PATCH->CHECK->HANDOFF in p.mainEvents, p.slots byte-identical, state=OFFER, --json, and E5 HANDOFF_DATA with >50 open questions cut', { timeout: CASE_MS }, async () => {
  // 1) Full start + HANDOFF -> S ACK -> HANDOFF_DATA (E5 with >50 open questions across seats + 1 answered excluded)
  await withTempWorkspace(async (ws) => {
    const succId = uid(30);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, {
      projectName: 'Alpha Main',
      clock,
      seatCount: 2,
      includeReleasedSeat: true,
    });
    const { routes: baseRoutes, projFile, proj, mainId, childAId, childBId } = ctx;
    const seatA = proj.slots.find((s) => s.sessionId === childAId);
    const seatB = proj.slots.find((s) => s.sessionId === childBId);
    assert.equal(seatA.hostComputerId, COMP_SEAT_A);
    assert.equal(seatB.hostComputerId, COMP_SEAT_B);

    // Create 55 open questions across SeatA (30) and SeatB (25), plus 1 answered question on SeatA
    // First 2 via real child wsr question; remaining via real wsr receive at M1
    const eQ1 = makeEnv(ws.childAHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childAId }, clock, uuidStart: 410 });
    assertStateInTemp(ws.childAHome, ['question', 'Question A-01 for main'], eQ1.deps);
    assert.equal(await runCli(['question', 'Question A-01 for main'], eQ1.deps), EXIT.PENDING, JSON.stringify(eQ1.err));
    const rQ1 = await deliverText(ws.mainHome, ws.workDir, mainId, eQ1.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 420 });
    assert.equal(rQ1.code, EXIT.OK);

    const eQ2 = makeEnv(ws.childBHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childBId }, clock, uuidStart: 430 });
    assertStateInTemp(ws.childBHome, ['question', 'Question B-01 for main'], eQ2.deps);
    assert.equal(await runCli(['question', 'Question B-01 for main'], eQ2.deps), EXIT.PENDING, JSON.stringify(eQ2.err));
    const rQ2 = await deliverText(ws.mainHome, ws.workDir, mainId, eQ2.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 440 });
    assert.equal(rQ2.code, EXIT.OK);

    // Answer one extra question on SeatA so answered questions are proven excluded
    const ansQEvId = uid(2000);
    const ansQBody = buildMessage({
      typ: 'QUESTION', eventId: ansQEvId, projectId: proj.projectId, from: childAId, target: mainId,
      roleId: seatA.roleId, name: seatA.name, text: 'Already answered question',
    }).body;
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, ansQBody, { routes: baseRoutes, clock, uuidStart: 450 })).code, EXIT.OK);
    const pWithAnsQ = await readJson(projFile);
    const ansQ = pWithAnsQ.questions.find((q) => q.eventId === ansQEvId);
    const eAns = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 460 });
    assert.equal(await runCli(['answer', ansQ.questionId.slice(0, 8), '--source', 'user', 'Done'], eAns.deps), EXIT.PENDING);
    const ansPost = eAns.posts().find((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'ANSWER');
    const rAnsChild = await deliverText(ws.childAHome, ws.workDir, childAId, ansPost.body.text, { routes: baseRoutes, clock, uuidStart: 470 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAnsChild.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 480 });

    // Deliver 53 more open questions across SeatA and SeatB (total 55 open)
    const seatAQuestionIds = new Set([headerOf(eQ1.posts()[0].body.text).eventId]);
    const seatBQuestionIds = new Set([headerOf(eQ2.posts()[0].body.text).eventId]);
    for (let i = 2; i <= 30; i += 1) {
      const evId = uid(2100 + i);
      seatAQuestionIds.add(evId);
      const qBody = buildMessage({
        typ: 'QUESTION', eventId: evId, projectId: proj.projectId, from: childAId, target: mainId,
        roleId: seatA.roleId, name: seatA.name, text: `Question A-${String(i).padStart(2, '0')} for main`,
      }).body;
      assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes: baseRoutes, clock, uuidStart: 2200 + i })).code, EXIT.OK);
    }
    for (let i = 2; i <= 25; i += 1) {
      const evId = uid(2300 + i);
      seatBQuestionIds.add(evId);
      const qBody = buildMessage({
        typ: 'QUESTION', eventId: evId, projectId: proj.projectId, from: childBId, target: mainId,
        roleId: seatB.roleId, name: seatB.name, text: `Question B-${String(i).padStart(2, '0')} for main`,
      }).body;
      assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes: baseRoutes, clock, uuidStart: 2400 + i })).code, EXIT.OK);
    }

    const projBefore = await readJson(projFile);
    assert.equal(projBefore.questions.filter((q) => !q.answer).length, 55, 'fixture must have 55 unanswered questions');
    const slotsBeforeJson = JSON.stringify(projBefore.slots);

    const recFile = path.join(ws.workDir, 's1a-main-rec.json');
    const recObj = await writeMainRecord(recFile);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_MAIN } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };

    const timeline = [];
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 3000, timeline });
    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    assertStateInTemp(ws.mainHome, argv, eNew.deps);
    const code = await runCli(argv, eNew.deps);

    assert.equal(code, EXIT.PENDING, `handoff new --main must exit 3 while HANDOFF is open, got ${code}: ${JSON.stringify(eNew.err)}`);

    // Exactly 1 createWorkstream on p.stateHost (COMP_MAIN), exact title and A8 brief
    const createCalls = eNew.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
    assert.equal(createCalls.length, 1, `expected 1 createWorkstream, got ${createCalls.length}`);
    assert.deepEqual(createCalls[0].body.target, { kind: 'computer', computerId: COMP_MAIN });
    assert.equal(createCalls[0].body.title, `${projBefore.name} main ${mainMarker(projBefore.main.roleId, 1)}`);
    assert.equal(createCalls[0].body.brief, A8_BRIEF);

    // FS + fetch timeline order: STARTING -> createWorkstream -> MODEL -> PATCH -> CHECK -> HANDOFF
    const idxStarting = timeline.findIndex((t) => t.kind === 'projWrite'
      && t.snap.handoffs?.some((h) => h.kind === 'main' && h.roleId === projBefore.main.roleId && h.state === 'STARTING' && h.startOpen === true));
    const idxCreate = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === '/api/v0/sessions/workstreams');
    const idxModel = timeline.findIndex((t) => t.kind === 'projWrite'
      && t.snap.handoffs?.some((h) => h.kind === 'main' && h.state === 'MODEL' && h.to === succId && h.startOpen === false));
    const idxPatch = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'PATCH' && t.path === sessPath(succId));
    const idxCheck = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(succId) && String(t.body?.text ?? '').startsWith('[wsr/1 CHECK '));
    const idxHandoff = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(succId) && headerOf(t.body?.text)?.typ === 'HANDOFF');

    assert.equal(idxStarting >= 0, true, 'must write STARTING with kind=main, roleId=p.main.roleId, startOpen=true before createWorkstream');
    assert.equal(idxCreate > idxStarting, true, 'STARTING write must precede createWorkstream POST');
    assert.equal(idxModel > idxCreate, true, 'MODEL write must follow createWorkstream POST');
    assert.equal(idxPatch > idxModel, true, 'PATCH must follow MODEL write');
    assert.equal(idxCheck > idxPatch, true, 'CHECK must follow PATCH');
    assert.equal(idxHandoff > idxCheck, true, 'HANDOFF must follow CHECK');

    // p.slots byte-identical in every recorded version of the project file
    assert.ok(eNew.projWrites.length >= 2, 'expected multiple recorded project writes');
    for (let i = 0; i < eNew.projWrites.length; i += 1) {
      assert.equal(JSON.stringify(eNew.projWrites[i].snap.slots), slotsBeforeJson, `p.slots changed in recorded write ${i}`);
    }

    const pOffer = await readJson(projFile);
    assert.equal(pOffer.main.handoffSeq, 1);
    assert.equal(pOffer.main.sessionId, mainId);
    const hOffer = pOffer.handoffs.find((h) => h.kind === 'main');
    assert.ok(hOffer);
    assert.equal(hOffer.roleId, projBefore.main.roleId);
    assert.equal(hOffer.state, 'OFFER');
    assert.equal(hOffer.to, succId);
    const offerEvs = (pOffer.mainEvents ?? []).filter((e) => e.typ === 'HANDOFF');
    assert.equal(offerEvs.length, 1, 'expected exactly 1 HANDOFF event in p.mainEvents');
    assert.equal(offerEvs[0].target.sessionId, succId);

    const id8 = hOffer.handoffId.slice(0, 8).toLowerCase();
    assert.equal(eNew.out.at(-1), `handoff ${id8} state=OFFER`, `last stdout line mismatch:\n${eNew.out.join('\n')}`);

    // Carry HANDOFF to S (same home, S's session id) and ACK back to M1 -> HANDOFF_DATA (E5)
    const handoffPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    assert.ok(handoffPost);
    const rSuccOffer = await deliverText(ws.mainHome, ws.workDir, succId, handoffPost.body.text, { routes, clock, uuidStart: 3100 });
    assert.equal(rSuccOffer.code, EXIT.OK, JSON.stringify(rSuccOffer.err));
    const ackToM1 = rSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK');
    assert.ok(ackToM1, 'S must ACK valid main HANDOFF');

    const rM1Ack = await deliverText(ws.mainHome, ws.workDir, mainId, ackToM1.body.text, { routes, clock, uuidStart: 3200 });
    assert.equal(rM1Ack.code, EXIT.OK, JSON.stringify(rM1Ack.err));
    for (const w of rM1Ack.projWrites) {
      assert.equal(JSON.stringify(w.snap.slots), slotsBeforeJson, 'p.slots must remain identical after HANDOFF ACK');
    }

    const dataPosts = rM1Ack.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.equal(dataPosts.length, 1, 'expected exactly 1 HANDOFF_DATA POST to S');
    const dataMsg = extractBodyText(dataPosts[0].body.text);
    assert.equal(Buffer.byteLength(dataMsg.text, 'utf8') <= HANDOFF_DATA_MAX_BYTES, true);
    const lines = dataMsg.text.split('\n');
    assert.equal(lines[0], `handoff=${hOffer.handoffId} seq=1`);
    assert.equal(lines[1], '');
    const payload = JSON.parse(lines.slice(2).join('\n'));

    const expectedKeys = [
      ...MAIN_RECORD_KEYS,
      'handoff_id', 'seq', 'project', 'role', 'predecessor', 'successor',
      'open_questions', 'more_questions', 'seats',
    ].sort();
    assert.deepEqual(Object.keys(payload).sort(), expectedKeys, 'HANDOFF_DATA JSON must carry exact E5 keys');
    for (const k of MAIN_RECORD_KEYS) {
      assert.equal(payload[k], recObj[k], `record key ${k} must be unchanged`);
    }
    assert.equal(payload.handoff_id, hOffer.handoffId);
    assert.equal(payload.seq, 1);
    assert.equal(payload.project, projBefore.projectId);
    assert.equal(payload.role, projBefore.main.roleId);
    assert.equal(payload.predecessor, mainId);
    assert.equal(payload.successor, succId);

    // open_questions: <= 50, cut from 55 with more_questions, spans both SeatA and SeatB, excludes answered question
    assert.equal(Array.isArray(payload.open_questions), true);
    assert.equal(payload.open_questions.length <= 50, true);
    assert.equal(payload.open_questions.length + payload.more_questions, 55);
    assert.equal(payload.more_questions >= 5, true);
    assert.equal(payload.open_questions.some((q) => q.question === ansQEvId), false, 'answered question must be excluded');
    assert.equal(payload.open_questions.some((q) => seatAQuestionIds.has(q.question)), true, 'must include SeatA open questions');
    assert.equal(payload.open_questions.some((q) => seatBQuestionIds.has(q.question)), true, 'must include SeatB open questions');

    // seats: exactly the 2 ACTIVE seats as { role, name, session }
    assert.deepEqual(payload.seats, [
      { role: seatA.roleId, name: seatA.name, session: seatA.sessionId },
      { role: seatB.roleId, name: seatB.name, session: seatB.sessionId },
    ]);
  });

  // 2) --json output (like child handoff G1)
  await withTempWorkspace(async (ws) => {
    const succId = uid(31);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes: baseRoutes, mainId } = ctx;
    const recFile = path.join(ws.workDir, 's1a-json.json');
    await writeMainRecord(recFile);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_MAIN } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };
    const eJson = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 3300 });
    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--json'];
    assertStateInTemp(ws.mainHome, argv, eJson.deps);
    const code = await runCli(argv, eJson.deps);
    assert.equal(code, EXIT.PENDING, JSON.stringify(eJson.err));
    const parsed = JSON.parse(eJson.out[0]);
    assert.equal(typeof parsed.handoffId, 'string');
    assert.equal(parsed.seq, 1);
    assert.equal(parsed.state, 'OFFER');
    assert.equal(parsed.to, succId);
    assert.equal(typeof parsed.event?.eventId, 'string');
  });
});

test('main handoff S1b: createWorkstream 400 -> DISCARDED reason=START_REFUSED, exit 1, exact E3 line, p.main unchanged (except handoffSeq if allocated) and p.slots unchanged', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes: baseRoutes, projFile, proj: projBefore, mainId } = ctx;
    const recFile = path.join(ws.workDir, 's1b-400.json');
    await writeMainRecord(recFile);
    const slotsBeforeJson = JSON.stringify(projBefore.slots);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 400, json: { error: 'bad request' } },
    };
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 3400 });
    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    assertStateInTemp(ws.mainHome, argv, eNew.deps);
    const code = await runCli(argv, eNew.deps);

    assert.equal(code, EXIT.FAIL, `createWorkstream 400 must exit 1, got ${code}: ${JSON.stringify(eNew.err)}`);
    const pAfter = await readJson(projFile);
    const h = pAfter.handoffs.find((x) => x.kind === 'main');
    assert.ok(h, 'expected main handoff entry');
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'START_REFUSED');
    assert.equal(h.startOpen, false);

    const id8 = h.handoffId.slice(0, 8).toLowerCase();
    const combined = [...eNew.out, ...eNew.err].join('\n');
    assert.equal(
      combined.includes(`handoff ${id8}: start refused; this session stays the main; try again later`),
      true,
      `missing exact E3 start-refused line:\n${combined}`,
    );
    assert.equal(eNew.out.at(-1), `handoff ${id8} state=DISCARDED reason=START_REFUSED`);

    // M1 remains main; identity/predecessors/models of p.main stay byte-identical (handoffSeq follows E0/G2)
    const { handoffSeq: _seqBefore, ...mainIdentityBefore } = projBefore.main;
    const { handoffSeq: _seqAfter, ...mainIdentityAfter } = pAfter.main;
    assert.deepEqual(mainIdentityAfter, mainIdentityBefore);
    assert.equal(JSON.stringify(pAfter.slots), slotsBeforeJson);
  });
});

test('main handoff S1c: ACTIVE seats named 80-codepoint multibyte (240B) and 100-char ASCII pass E2, reach createWorkstream, and E5 HANDOFF_DATA keeps 80-codepoint unchanged and trims 100-char to 80 (R2-03)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(77);
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 2 });
    const { routes: baseRoutes, projFile, proj, mainId } = ctx;

    const multi80 = '開'.repeat(80);
    const ascii100 = 'a'.repeat(100);
    const ascii80 = 'a'.repeat(80);
    assert.equal(Buffer.byteLength(multi80, 'utf8'), 240);

    // Hand-write stored seat names (simulating clean 80-codepoint title and 100-char template-id fallback)
    const pMod = await readJson(projFile);
    pMod.slots[0].name = multi80;
    pMod.slots[1].name = ascii100;
    await writeJson(projFile, pMod);
    const role0 = pMod.slots[0].roleId;
    const role1 = pMod.slots[1].roleId;

    const recFile = path.join(ws.workDir, 's1c-record.json');
    await writeMainRecord(recFile);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': (rec) => ({
        status: 201,
        json: { sessionId: succId, computerId: rec.body?.computerId ?? COMP_MAIN, title: rec.body?.title ?? 'Succ' },
      }),
      [`GET ${sessPath(succId)}`]: { status: 200, json: { sessionId: succId, title: 'Succ', computerId: COMP_MAIN, status: 'idle' } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };

    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 3600 });
    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    assertStateInTemp(ws.mainHome, argv, eNew.deps);
    const code = await runCli(argv, eNew.deps);
    assert.equal(code, EXIT.PENDING, `handoff new --main must pass E2 and reach createWorkstream: out=${JSON.stringify(eNew.out)} err=${JSON.stringify(eNew.err)}`);

    const creates = eNew.posts().filter((p) => p.path === '/api/v0/sessions/workstreams');
    assert.equal(creates.length, 1, 'must call createWorkstream once');

    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    assert.ok(offerPost, 'must send HANDOFF offer to S');

    // Deliver HANDOFF to S -> ACK back to M1 -> inspect HANDOFF_DATA seats[].name
    const rOfferS = await deliverText(ws.mainHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 3650 });
    assert.equal(rOfferS.code, EXIT.OK, JSON.stringify(rOfferS.err));
    const ackPost = rOfferS.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(ackPost);

    const rAckM1 = await deliverText(ws.mainHome, ws.workDir, mainId, ackPost.body.text, { routes, clock, uuidStart: 3700 });
    assert.equal(rAckM1.code, EXIT.OK, JSON.stringify(rAckM1.err));
    const dataPost = rAckM1.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.ok(dataPost, 'M1 must send HANDOFF_DATA after offer ACK');

    const dataText = extractBodyText(dataPost.body.text).text;
    const nlIdx = dataText.indexOf('\n\n');
    const payload = JSON.parse(dataText.slice(nlIdx + 2));
    const seat0Out = payload.seats.find((s) => s.role === role0);
    const seat1Out = payload.seats.find((s) => s.role === role1);
    assert.ok(seat0Out && seat1Out, `expected both seats in seats: ${JSON.stringify(payload.seats)}`);
    assert.equal(seat0Out.name, multi80, '80-codepoint multibyte seat name must stay unchanged in HANDOFF_DATA');
    assert.equal(seat1Out.name, ascii80, '100-char stored seat name must be cut to its first 80 chars in HANDOFF_DATA');
  });
});

// ===========================================================================
// S2: Refused before the start (E1, E2)
// ===========================================================================

test('main handoff S2a: E1 parser rejections (--main with seat, --passcode, missing/empty --file; ask/start --main; abort --main <seat>) -> exit 2 usage:, 0 HTTP, byte-identical; valid --main --dry passes parser', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, projFile, mainId } = ctx;
    const recFile = path.join(ws.workDir, 's2a-rec.json');
    await writeMainRecord(recFile);
    const rawBefore = await fsp.readFile(projFile);

    // Positive counter-probe so this test is red on an earlier version (where --main is unknown option)
    const eDry = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4000 });
    const dryArgv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--dry'];
    assertStateInTemp(ws.mainHome, dryArgv, eDry.deps);
    assert.equal(await runCli(dryArgv, eDry.deps), EXIT.OK, `valid --main --dry must pass parser: ${JSON.stringify(eDry.err)}`);
    assert.equal(eDry.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);

    const badInvocations = [
      ['--main with seat after', ['handoff', 'new', '--main', 'SeatA', '--file', recFile, '--model', 'model-orch']],
      ['--main with seat before', ['handoff', 'new', 'SeatA', '--main', '--file', recFile, '--model', 'model-orch']],
      ['--main with --passcode', ['handoff', 'new', '--main', '--file', recFile, '--passcode', 'handoff-00000001-0000beef', '--model', 'model-orch']],
      ['--main missing --file', ['handoff', 'new', '--main', '--model', 'model-orch']],
      ['--main empty --file', ['handoff', 'new', '--main', '--file', '', '--model', 'model-orch']],
      ['--main empty --file=', ['handoff', 'new', '--main', '--file=', '--model', 'model-orch']],
      ['handoff ask --main', ['handoff', 'ask', '--main']],
      ['handoff start --main', ['handoff', 'start', '--main', '--to', uid(40), '--file', recFile]],
      ['handoff start seat --main', ['handoff', 'start', 'SeatA', '--main', '--to', uid(40), '--file', recFile, '--passcode', 'handoff-00000001-0000beef']],
      ['handoff abort --main seat', ['handoff', 'abort', '--main', 'SeatA']],
    ];

    for (const [label, argv] of badInvocations) {
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4050 });
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.USAGE, `${label}: expected exit 2, got ${code}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^usage:/m, `${label}: stderr must start with usage:`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must stay byte-identical`);
    }
  });
});

test('main handoff S2b: E2 record checks (7/9 keys, project_rules >8000B, empty user_questions, control char, U+200B, U+FFFD, redaction rule, too large with 200 seats) -> exit 2 with field/exact line, 0 HTTP, byte-identical', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, projFile, mainId } = ctx;
    const rawBefore = await fsp.readFile(projFile);

    const zwsp = String.fromCharCode(0x200b);
    const fffd = String.fromCharCode(0xfffd);
    const fkLike = ['refs/heads/', 'f', 'k', '-installer'].join('');

    const fieldCases = [
      ['7 keys (missing approvals)', { approvals: undefined }, 'approvals'],
      ['9 keys (extra key)', { extra_field: 'unexpected' }, 'extra_field'],
      ['project_rules > 8000 bytes', { project_rules: 'p'.repeat(8001) }, 'project_rules'],
      ['user_questions > 4000 bytes', { user_questions: 'q'.repeat(4001) }, 'user_questions'],
      ['approvals > 4000 bytes', { approvals: 'f'.repeat(4001) }, 'approvals'],
      ['empty user_questions', { user_questions: '   ' }, 'user_questions'],
      ['control character in project_rules', { project_rules: 'Rule\u0007bell' }, 'project_rules'],
      ['U+200B in approvals', { approvals: `Approved${zwsp}scope` }, 'approvals'],
      ['U+FFFD in user_questions', { user_questions: `Open${fffd}question` }, 'user_questions'],
    ];

    for (let i = 0; i < fieldCases.length; i += 1) {
      const [label, overrides, fieldName] = fieldCases[i];
      const recFile = path.join(ws.workDir, `s2b-${i}.json`);
      await writeMainRecord(recFile, overrides);
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4100 + i });
      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.USAGE, `${label}: expected exit 2, got ${code}: ${JSON.stringify(e.err)}`);
      const stderrText = e.err.join('\n');
      assert.equal(stderrText.includes('invalid handoff record'), true, `${label}: stderr missing invalid handoff record:\n${stderrText}`);
      assert.equal(stderrText.includes(fieldName), true, `${label}: stderr must name field ${fieldName}:\n${stderrText}`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must stay byte-identical`);
    }

    // E2 redaction rule: value changed by redact(value, key) -> exact E2 line
    const redactCases = [
      ['fk-like token in work_state_ref', { work_state_ref: fkLike }, 'work_state_ref'],
      ['API key value in project_rules', { project_rules: `Do not leak ${FAKE_KEY} here` }, 'project_rules'],
    ];
    for (let i = 0; i < redactCases.length; i += 1) {
      const [label, overrides, fieldName] = redactCases[i];
      const recFile = path.join(ws.workDir, `s2b-redact-${i}.json`);
      await writeMainRecord(recFile, overrides);
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4150 + i });
      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.USAGE, `${label}: expected exit 2, got ${code}: ${JSON.stringify(e.err)}`);
      const exactLine = `invalid handoff record: ${fieldName} contains a part the router hides on the way; replace it with a reference without it, such as a commit id`;
      assert.equal(e.err.some((l) => l.includes(exactLine)), true, `${label}: missing exact E2 redaction line:\n${e.err.join('\n')}`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must stay byte-identical`);
    }

    // E2 size limit with 200 hand-written ACTIVE seats -> exact too large line
    const p200 = await readJson(projFile);
    p200.slots = makeOversizeSeats();
    await writeJson(projFile, p200);
    const raw200 = await fsp.readFile(projFile);

    const bigRecFile = path.join(ws.workDir, 's2b-big-200.json');
    await writeMainRecord(bigRecFile, OVERSIZE_RECORD);
    assert.ok(oversizeValueBytes() >= HANDOFF_DATA_MAX_BYTES + 6000, `fixture must exceed the limit by its values alone, got ${oversizeValueBytes()}`);
    const eBig = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4180 });
    const bigArgv = ['handoff', 'new', '--main', '--file', bigRecFile, '--model', 'model-orch'];
    assertStateInTemp(ws.mainHome, bigArgv, eBig.deps);
    const bigCode = await runCli(bigArgv, eBig.deps);
    assert.equal(bigCode, EXIT.USAGE, `too large with 200 seats must exit 2, got ${bigCode}: ${JSON.stringify(eBig.err)}`);
    const exactSizeLine = 'invalid handoff record: too large with 200 seats; shorten project_rules, user_questions or approvals';
    assert.equal(eBig.err.some((l) => l.includes(exactSizeLine)), true, `missing exact E2 size line:\n${eBig.err.join('\n')}`);
    assert.equal(eBig.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), raw200);
  });
});

test('main handoff S2c: E2 201 ACTIVE seats -> TOO_MANY_SEATS, NO_PROJECT (child / no project), CLOSING, MODEL_MISSING — all exit 7, 0 HTTP, byte-identical', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, projFile, mainId, childAId } = ctx;
    const recFile = path.join(ws.workDir, 's2c-rec.json');
    await writeMainRecord(recFile);

    // 1) Child session -> NO_PROJECT
    const childStateDir = pathMod(process.platform).join(ws.childAHome, STATE_DIR_NAME);
    const childHashBefore = await hashStateDir(childStateDir);
    const eChild = makeEnv(ws.childAHome, { routes, env: { FACTORY_SESSION_ID: childAId }, clock, uuidStart: 4200 });
    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    assertStateInTemp(ws.childAHome, argv, eChild.deps);
    assert.equal(await runCli(argv, eChild.deps), EXIT.REJECTED, JSON.stringify(eChild.err));
    assert.match(eChild.err.join('\n'), /^NO_PROJECT:/m);
    assert.equal(eChild.calls.length, 0);
    assert.deepEqual(await hashStateDir(childStateDir), childHashBefore);

    // 2) Session without any project -> NO_PROJECT
    const freeId = uid(99);
    for (const apiKey of [FAKE_KEY, '']) {
      for (const dry of [false, true]) {
        const label = `no-project (key=${apiKey ? 'set' : 'empty'}, dry=${dry})`;
        const mainHashBefore = await hashStateDir(ctx.mainStateDir);
        const freeArgv = dry ? [...argv, '--dry'] : argv;
        const eFree = makeEnv(ws.mainHome, {
          routes,
          env: { FACTORY_SESSION_ID: freeId, FACTORY_API_KEY: apiKey },
          clock,
          uuidStart: 4210,
        });
        assertStateInTemp(ws.mainHome, freeArgv, eFree.deps);
        assert.equal(await runCli(freeArgv, eFree.deps), EXIT.REJECTED, `${label}: ${JSON.stringify(eFree.err)}`);
        assert.match(eFree.err.join('\n'), /^NO_PROJECT:/m, label);
        assert.equal(eFree.calls.length, 0, label);
        assert.deepEqual(await hashStateDir(ctx.mainStateDir), mainHashBefore, label);
      }
    }

    // 3) No --model and no p.main.models.orchestrator -> MODEL_MISSING
    const rawNoModel = await fsp.readFile(projFile);
    const eNoMod = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4220 });
    const noModArgv = ['handoff', 'new', '--main', '--file', recFile];
    assertStateInTemp(ws.mainHome, noModArgv, eNoMod.deps);
    assert.equal(await runCli(noModArgv, eNoMod.deps), EXIT.REJECTED, JSON.stringify(eNoMod.err));
    assert.match(eNoMod.err.join('\n'), /^MODEL_MISSING:/m);
    assert.equal(eNoMod.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawNoModel);

    // 4) 201 ACTIVE seats (hand-written) -> TOO_MANY_SEATS with exact line
    const p201 = await readJson(projFile);
    p201.slots = makeSyntheticActiveSeats(201);
    await writeJson(projFile, p201);
    const raw201 = await fsp.readFile(projFile);
    const e201 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4230 });
    assertStateInTemp(ws.mainHome, argv, e201.deps);
    assert.equal(await runCli(argv, e201.deps), EXIT.REJECTED, JSON.stringify(e201.err));
    assert.match(e201.err.join('\n'), /^TOO_MANY_SEATS:/m);
    const out201 = [...e201.out, ...e201.err].join('\n');
    assert.equal(
      out201.includes('the project has 201 active seats; a main handoff supports at most 200'),
      true,
      `missing exact TOO_MANY_SEATS line:\n${out201}`,
    );
    assert.equal(e201.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), raw201);

    // 5) Closing project -> CLOSING
    const pClose = await readJson(projFile);
    pClose.slots = pClose.slots.slice(0, 1);
    pClose.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
    await writeJson(projFile, pClose);
    const rawClose = await fsp.readFile(projFile);
    const eClose = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4240 });
    assertStateInTemp(ws.mainHome, argv, eClose.deps);
    assert.equal(await runCli(argv, eClose.deps), EXIT.REJECTED, JSON.stringify(eClose.err));
    assert.match(eClose.err.join('\n'), /^CLOSING:/m);
    assert.equal(eClose.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawClose);
  });
});

test('main handoff S2d: E2 open main handoff in all 5 states -> HANDOFF_OPEN; open seat handoff -> HANDOFF_OPEN with seat line; 4 rebuild seat states -> TEAM_REBUILDING; unconfirmed mainSwitch -> MAIN_SWITCH_OPEN — all exit 7, 0 HTTP, byte-identical', { timeout: CASE_MS }, async () => {
  // 1) Open main handoff in each of the 5 open states
  for (const st of ['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes, mainStateDir, projFile, proj, mainId } = ctx;
      const recFile = path.join(ws.workDir, `s2d-${st}.json`);
      await writeMainRecord(recFile);

      await openMainByHand({
        stateDir: mainStateDir,
        projectId: proj.projectId,
        successorId: st === 'STARTING' || st === 'UNCLEAR' ? null : uid(60),
        handoffId: uid(61),
        state: st,
        at: new Date(clock.t).toISOString(),
        model: 'model-orch',
      });
      const rawBefore = await fsp.readFile(projFile);
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4300 });
      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, `${st}: expected exit 7: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^HANDOFF_OPEN:/m, `${st}: expected HANDOFF_OPEN`);
      assert.equal(e.calls.length, 0, `${st}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${st}: project file must stay byte-identical`);
    });
  }

  // 2) Open seat handoff -> HANDOFF_OPEN with exact seat line
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, projFile, proj, mainId, childAId } = ctx;
    const seat = proj.slots[0];
    const pOpenSeat = await readJson(projFile);
    pOpenSeat.handoffs = [{
      handoffId: uid(62), seq: 1, roleId: seat.roleId, from: childAId, to: uid(63), toHost: COMP_SEAT_A,
      startHost: COMP_SEAT_A, started: true, startOpen: false, attempt: 1, model: 'model-orch',
      beforeStart: [], openAtStart: [], state: 'OFFER', reason: null,
      createdAt: new Date(clock.t).toISOString(), until: new Date(clock.t + 50 * MIN).toISOString(), switchedAt: null,
    }];
    await writeJson(projFile, pOpenSeat);
    const rawBefore = await fsp.readFile(projFile);
    const recFile = path.join(ws.workDir, 's2d-seat-open.json');
    await writeMainRecord(recFile);

    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4320 });
    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    assertStateInTemp(ws.mainHome, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /^HANDOFF_OPEN:/m);
    const allOut = [...e.out, ...e.err].join('\n');
    assert.match(
      allOut,
      /a seat handoff is open; wait for its result or run `wsr handoff abort [^`]+` first/,
      `missing exact E2 open-seat-handoff line:\n${allOut}`,
    );
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 3) Each of the 4 rebuild seat states -> TEAM_REBUILDING with seat <slot8> state=<state>
  for (const badState of ['ASSIGNING', 'RELEASING', 'MODEL', 'MODEL_FAILED']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes, projFile, proj, mainId } = ctx;
      const slot8 = proj.slots[0].roleId.slice(0, 8).toLowerCase();
      const pMod = await readJson(projFile);
      pMod.slots[0].state = badState;
      await writeJson(projFile, pMod);
      const rawBefore = await fsp.readFile(projFile);
      const recFile = path.join(ws.workDir, `s2d-rebuild-${badState}.json`);
      await writeMainRecord(recFile);

      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4340 });
      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, `${badState}: expected exit 7: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^TEAM_REBUILDING:/m, `${badState}: expected TEAM_REBUILDING`);
      const allOut = [...e.out, ...e.err].join('\n');
      assert.equal(allOut.includes(`seat ${slot8} state=${badState}`), true, `${badState}: missing exact E2 line:\n${allOut}`);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    });
  }

  // 4) ACTIVE seat with mainSwitch.status OPEN or FAILED(DEADLINE) -> MAIN_SWITCH_OPEN
  for (const status of ['OPEN', 'FAILED(DEADLINE)']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes, projFile, proj, mainId, childAId } = ctx;
      const slot8 = proj.slots[0].roleId.slice(0, 8).toLowerCase();
      const pMw = await readJson(projFile);
      pMw.slots[0].mainSwitch = {
        handoffId: uid(64), eventId: uid(65), from: uid(66), to: childAId, newMain: mainId, status, reported: false,
      };
      await writeJson(projFile, pMw);
      const rawBefore = await fsp.readFile(projFile);
      const recFile = path.join(ws.workDir, `s2d-mw-${status.replace(/[^a-z0-9]/gi, '_')}.json`);
      await writeMainRecord(recFile);

      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4360 });
      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, `${status}: expected exit 7: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^MAIN_SWITCH_OPEN:/m, `${status}: expected MAIN_SWITCH_OPEN`);
      const allOut = [...e.out, ...e.err].join('\n');
      assert.equal(allOut.includes(`seat ${slot8} has not confirmed the main change`), true, `${status}: missing exact E2 line:\n${allOut}`);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    });
  }
});

test('main handoff S2e: E2 under-lock re-checks (breakpoint between pre-check and lock acquisition) refuse with same code, 0 HTTP, and no further write', { timeout: CASE_MS }, async (t) => {
  if (!OS_LOCK) {
    t.skip('under-lock breakpoint requires an OS lock');
    return;
  }

  const scenarios = [
    {
      label: 'main switched under lock -> NO_PROJECT',
      code: 'NO_PROJECT',
      exit: EXIT.REJECTED,
      passModel: true,
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.main.sessionId = uid(70);
        await writeJson(projFile, p);
      },
    },
    {
      label: 'project closing under lock -> CLOSING',
      code: 'CLOSING',
      exit: EXIT.REJECTED,
      passModel: true,
      mutate: async ({ projFile, mainId, clock }) => {
        const p = await readJson(projFile);
        p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
        await writeJson(projFile, p);
      },
    },
    {
      label: 'stored orchestrator model cleared under lock -> MODEL_MISSING',
      code: 'MODEL_MISSING',
      exit: EXIT.REJECTED,
      passModel: false,
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.main.models = { orchestrator: null };
        await writeJson(projFile, p);
      },
    },
    {
      label: 'open main handoff appears under lock -> HANDOFF_OPEN',
      code: 'HANDOFF_OPEN',
      exit: EXIT.REJECTED,
      passModel: true,
      mutate: async ({ mainStateDir, proj, clock }) => {
        await openMainByHand({
          stateDir: mainStateDir, projectId: proj.projectId, successorId: uid(71),
          handoffId: uid(72), state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
        });
      },
    },
    {
      label: 'open seat handoff appears under lock -> HANDOFF_OPEN',
      code: 'HANDOFF_OPEN',
      exit: EXIT.REJECTED,
      passModel: true,
      mutate: async ({ projFile, proj, childAId, clock }) => {
        const p = await readJson(projFile);
        p.handoffs = [{
          handoffId: uid(73), seq: 1, roleId: proj.slots[0].roleId, from: childAId, to: uid(74),
          toHost: COMP_SEAT_A, startHost: COMP_SEAT_A, started: true, startOpen: false,
          attempt: 1, model: 'model-orch', beforeStart: [], openAtStart: [],
          state: 'STARTING', reason: null, createdAt: new Date(clock.t).toISOString(),
        }];
        await writeJson(projFile, p);
      },
    },
    {
      label: 'seat enters rebuild state RELEASING under lock -> TEAM_REBUILDING',
      code: 'TEAM_REBUILDING',
      exit: EXIT.REJECTED,
      passModel: true,
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.slots[0].state = 'RELEASING';
        await writeJson(projFile, p);
      },
    },
    {
      label: 'unconfirmed mainSwitch appears under lock -> MAIN_SWITCH_OPEN',
      code: 'MAIN_SWITCH_OPEN',
      exit: EXIT.REJECTED,
      passModel: true,
      mutate: async ({ projFile, mainId, childAId }) => {
        const p = await readJson(projFile);
        p.slots[0].mainSwitch = {
          handoffId: uid(75), eventId: uid(76), from: uid(77), to: childAId, newMain: mainId, status: 'OPEN', reported: false,
        };
        await writeJson(projFile, p);
      },
    },
    {
      label: '201 ACTIVE seats appear under lock -> TOO_MANY_SEATS',
      code: 'TOO_MANY_SEATS',
      exit: EXIT.REJECTED,
      passModel: true,
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.slots = makeSyntheticActiveSeats(201);
        await writeJson(projFile, p);
      },
    },
    {
      label: '200 ACTIVE seats make large record exceed 48000B under lock -> exit 2 too large',
      code: null,
      exactLine: 'invalid handoff record: too large with 200 seats; shorten project_rules, user_questions or approvals',
      exit: EXIT.USAGE,
      passModel: true,
      bigRecord: true,
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.slots = makeOversizeSeats();
        await writeJson(projFile, p);
      },
    },
  ];

  for (const sc of scenarios) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes, mainStateDir, projFile, mainId } = ctx;

      // Store p.main.models.orchestrator so pre-check passes even when --model is omitted
      const pInit = await readJson(projFile);
      pInit.main.models = { orchestrator: 'model-orch' };
      await writeJson(projFile, pInit);

      const recFile = path.join(ws.workDir, 's2e-rec.json');
      await writeMainRecord(recFile, sc.bigRecord ? OVERSIZE_RECORD : {});

      const locksPath = path.join(mainStateDir, 'locks');
      let fired = false;
      let rawAfterMutate = null;
      const e = makeEnv(ws.mainHome, {
        routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 4400,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              fired = true;
              await sc.mutate(ctx);
              rawAfterMutate = await fsp.readFile(projFile);
            }
            return orig(p, ...rest);
          },
        },
      });
      const argv = ['handoff', 'new', '--main', '--file', recFile, ...(sc.passModel ? ['--model', 'model-orch'] : [])];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(fired, true, `${sc.label}: lock breakpoint did not fire (err=${JSON.stringify(e.err)})`);
      assert.equal(code, sc.exit, `${sc.label}: expected exit ${sc.exit}, got ${code}: ${JSON.stringify(e.err)}`);
      if (sc.code) {
        assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'), `${sc.label}: expected ${sc.code}`);
      }
      if (sc.exactLine) {
        assert.equal(e.err.some((l) => l.includes(sc.exactLine)), true, `${sc.label}: missing line:\n${e.err.join('\n')}`);
      }
      assert.equal(e.calls.length, 0, `${sc.label}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawAfterMutate, `${sc.label}: project file must stay byte-identical after mutation`);
    });
  }
});

test('main handoff S2f: preflight rejects missing/empty/malformed FACTORY_API_KEY (NO_KEY, exit 1) and invalid FACTORY_API_BASE_URL (BAD_BASE, exit 2) incl. --dry with 0 writes and 0 HTTP, while local E1/E2 validation runs before preflight', { timeout: CASE_MS }, async () => {
  // 1) Missing/empty/malformed FACTORY_API_KEY (NO_KEY, exit 1) and invalid FACTORY_API_BASE_URL (BAD_BASE, exit 2) on normal & --dry
  const preflightCases = [
    { label: 'missing FACTORY_API_KEY (empty)', env: { FACTORY_API_KEY: '' }, code: 'NO_KEY', exit: EXIT.FAIL },
    { label: 'missing FACTORY_API_KEY (unset)', env: { FACTORY_API_KEY: undefined }, code: 'NO_KEY', exit: EXIT.FAIL },
    { label: 'malformed FACTORY_API_KEY (newline)', env: { FACTORY_API_KEY: 'bad\nkey' }, code: 'NO_KEY', exit: EXIT.FAIL },
    { label: 'invalid FACTORY_API_BASE_URL (http)', env: { FACTORY_API_BASE_URL: 'http://insecure.example.invalid' }, code: 'BAD_BASE', exit: EXIT.USAGE },
    { label: 'invalid FACTORY_API_BASE_URL (malformed)', env: { FACTORY_API_BASE_URL: 'not a url' }, code: 'BAD_BASE', exit: EXIT.USAGE },
  ];
  for (const sc of preflightCases) {
    for (const dry of [false, true]) {
      await withTempWorkspace(async (ws) => {
        const clock = { t: T0 };
        const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
        const { routes, mainStateDir, projFile, mainId } = ctx;
        const recFile = path.join(ws.workDir, 's2f-preflight.json');
        await writeMainRecord(recFile);
        const snapBefore = await hashStateDir(mainStateDir);
        const rawBefore = await fsp.readFile(projFile);

        const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', ...(dry ? ['--dry'] : [])];
        const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, ...sc.env }, clock, uuidStart: 4500 });
        assertStateInTemp(ws.mainHome, argv, e.deps);
        const code = await runCli(argv, e.deps);

        const tag = `${sc.label} (dry=${dry})`;
        assert.equal(code, sc.exit, `${tag}: expected exit ${sc.exit}, got ${code}: ${JSON.stringify(e.err)}`);
        assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'), `${tag}: expected ${sc.code}`);
        assert.equal(e.calls.length, 0, `${tag}: expected 0 HTTP calls`);
        assert.equal(e.renames.length, 0, `${tag}: expected 0 state writes`);
        assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${tag}: project file must stay byte-identical`);
        assert.deepEqual(await hashStateDir(mainStateDir), snapBefore, `${tag}: state dir must stay untouched`);
      });
    }
  }

  // 2) Local validation precedence (E1/E2) still wins over preflight even when FACTORY_API_KEY is missing/malformed
  // 2a) Invalid A7 record file (normal and --dry, with and without key) -> exit 2 naming field, NOT NO_KEY
  for (const apiKey of [FAKE_KEY, '']) {
    for (const dry of [false, true]) {
      await withTempWorkspace(async (ws) => {
        const clock = { t: T0 };
        const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
        const { routes, mainStateDir, projFile, mainId } = ctx;
        const badRecFile = path.join(ws.workDir, 's2f-bad-rec.json');
        await writeMainRecord(badRecFile, { approvals: undefined });
        const snapBefore = await hashStateDir(mainStateDir);
        const rawBefore = await fsp.readFile(projFile);

        const label = `bad record (key=${apiKey ? 'set' : 'empty'}, dry=${dry})`;
        const argv = ['handoff', 'new', '--main', '--file', badRecFile, '--model', 'model-orch', ...(dry ? ['--dry'] : [])];
        const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: apiKey }, clock, uuidStart: 4520 });
        assertStateInTemp(ws.mainHome, argv, e.deps);
        assert.equal(await runCli(argv, e.deps), EXIT.USAGE, `${label}: ${JSON.stringify(e.err)}`);
        const errText = e.err.join('\n');
        assert.match(errText, /invalid handoff record.*approvals/, label);
        assert.equal(/^NO_KEY:/m.test(errText), false, label);
        assert.equal(e.calls.length, 0, label);
        assert.equal(e.renames.length, 0, label);
        assert.deepEqual(await fsp.readFile(projFile), rawBefore, label);
        assert.deepEqual(await hashStateDir(mainStateDir), snapBefore, label);
      });
    }
  }

  // 2b) CLOSING (normal and --dry)
  for (const dry of [false, true]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes, projFile, mainId } = ctx;
      const p = await readJson(projFile);
      p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
      await writeJson(projFile, p);
      const recFile = path.join(ws.workDir, 's2f-closing.json');
      await writeMainRecord(recFile);
      const rawBefore = await fsp.readFile(projFile);

      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', ...(dry ? ['--dry'] : [])];
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' }, clock, uuidStart: 4530 });
      assertStateInTemp(ws.mainHome, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, `CLOSING (dry=${dry}): ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^CLOSING:/m);
      assert.equal(e.calls.length, 0);
      assert.equal(e.renames.length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    });
  }

  // 2c) MODEL_MISSING
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, projFile, mainId } = ctx;
    const p = await readJson(projFile);
    delete p.main.models;
    await writeJson(projFile, p);
    const recFile = path.join(ws.workDir, 's2f-model.json');
    await writeMainRecord(recFile);
    const rawBefore = await fsp.readFile(projFile);

    const argv = ['handoff', 'new', '--main', '--file', recFile];
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' }, clock, uuidStart: 4540 });
    assertStateInTemp(ws.mainHome, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /^MODEL_MISSING:/m);
    assert.equal(e.calls.length, 0);
    assert.equal(e.renames.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 2d) HANDOFF_OPEN
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, mainStateDir, projFile, proj, mainId } = ctx;
    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: null,
      handoffId: uid(4545), state: 'UNCLEAR', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const recFile = path.join(ws.workDir, 's2f-open.json');
    await writeMainRecord(recFile);
    const rawBefore = await fsp.readFile(projFile);

    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: 'bad\nkey' }, clock, uuidStart: 4550 });
    assertStateInTemp(ws.mainHome, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /^HANDOFF_OPEN:/m);
    assert.equal(e.calls.length, 0);
    assert.equal(e.renames.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});

test('main handoff S2g: expired main offer is due and FACTORY_API_KEY is missing -> exit 1 (NO_KEY) without acquiring state lock, writing due expiry, or making HTTP calls', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(64);
    const handoffId = uid(65);
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, mainStateDir, projFile, proj, mainId } = ctx;
    const recFile = path.join(ws.workDir, 's2g-due.json');
    await writeMainRecord(recFile);

    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const pOffer = await readJson(projFile);
    const untilMs = Date.parse(pOffer.handoffs[0].until);
    assert.equal(Number.isFinite(untilMs), true, 'expected finite handoff offer deadline (until)');

    // Advance clock past until so maintainDueHandoffs would expire the main offer if reached
    clock.t = untilMs + MIN;
    const rawBefore = await fsp.readFile(projFile);
    const snapBefore = await hashStateDir(mainStateDir);
    const locksDir = path.join(mainStateDir, 'locks');
    const lockOps = [];

    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    const eNoKey = makeEnv(ws.mainHome, {
      routes,
      env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' },
      clock,
      uuidStart: 4600,
      fsOverrides: {
        mkdir: async (orig, p, ...rest) => {
          if (isInsideDir(p, locksDir)) lockOps.push(`mkdir:${p}`);
          return orig(p, ...rest);
        },
        open: async (orig, p, ...rest) => {
          if (isInsideDir(p, locksDir)) lockOps.push(`open:${p}`);
          return orig(p, ...rest);
        },
      },
    });
    assertStateInTemp(ws.mainHome, argv, eNoKey.deps);
    const code = await runCli(argv, eNoKey.deps);

    assert.equal(code, EXIT.FAIL, `expected exit 1 (NO_KEY), got ${code}: ${JSON.stringify(eNoKey.err)}`);
    assert.match(eNoKey.err.join('\n'), /^NO_KEY:/m);
    assert.equal(eNoKey.calls.length, 0, 'expected 0 HTTP calls');
    assert.equal(eNoKey.renames.length, 0, 'expected 0 state writes');
    assert.deepEqual(lockOps, [], `expected 0 state lock acquisitions, got ${JSON.stringify(lockOps)}`);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore, 'project file must stay byte-identical (due main offer must not be expired)');
    assert.deepEqual(await hashStateDir(mainStateDir), snapBefore, 'state dir must stay untouched');
  });
});

// ===========================================================================
// S3: Building blocks from the child handoff (E0, E3, B1, L1)
// ===========================================================================

test('main handoff S3a: createWorkstream timeout -> UNCLEAR (exit 3), --replace search too early -> SEARCH_TOO_EARLY, 1 hit [wsr:<main8>/m1] -> takeover without 2nd start, empty search -> DISCARDED(REPLACED) + /m2; p.slots unchanged', { timeout: CASE_MS }, async () => {
  // 1) Timeout -> UNCLEAR -> too early SEARCH_TOO_EARLY -> 1 hit takeover without second start
  await withTempWorkspace(async (ws) => {
    const foundSuccId = uid(80);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes: baseRoutes, projFile, proj, mainId } = ctx;
    const slotsBeforeJson = JSON.stringify(proj.slots);
    const marker1 = mainMarker(proj.main.roleId, 1);
    const recFile = path.join(ws.workDir, 's3a-1.json');
    await writeMainRecord(recFile);

    // Timeout on createWorkstream -> UNCLEAR (exit 3)
    const timeoutRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': () => ({ throw: makeTimeoutError() }),
    };
    const eUnk = makeEnv(ws.mainHome, { routes: timeoutRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5000 });
    const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
    assertStateInTemp(ws.mainHome, argv, eUnk.deps);
    assert.equal(await runCli(argv, eUnk.deps), EXIT.PENDING, JSON.stringify(eUnk.err));
    const pUnk = await readJson(projFile);
    const h1 = pUnk.handoffs.find((h) => h.kind === 'main');
    assert.equal(h1.state, 'UNCLEAR');
    assert.equal(h1.startOpen, true);
    assert.equal(h1.seq, 1);
    assert.equal(eUnk.out.at(-1), `handoff ${h1.handoffId.slice(0, 8).toLowerCase()} state=UNCLEAR`);
    assert.equal(JSON.stringify(pUnk.slots), slotsBeforeJson);

    // After 5 min (< 10 min) with empty search -> SEARCH_TOO_EARLY (exit 3), 0 createWorkstream POST
    clock.t = T0 + 5 * MIN;
    const emptySearchRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
    };
    const eEarly = makeEnv(ws.mainHome, { routes: emptySearchRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5020 });
    const repArgv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'];
    assertStateInTemp(ws.mainHome, repArgv, eEarly.deps);
    assert.equal(await runCli(repArgv, eEarly.deps), EXIT.PENDING, JSON.stringify(eEarly.err));
    assert.equal([...eEarly.out, ...eEarly.err].join('\n').includes('SEARCH_TOO_EARLY'), true, `expected SEARCH_TOO_EARLY:\n${eEarly.err.join('\n')}`);
    assert.equal(eEarly.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0);
    assert.equal(JSON.stringify((await readJson(projFile)).slots), slotsBeforeJson);

    // Search finds 1 hit with [wsr:<main8>/m1] -> adopts it without a second start, reaches OFFER
    const hitRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [{ sessionId: foundSuccId, title: `${proj.name} main ${marker1}`, computerId: COMP_MAIN }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
      ...makeModelCheckRoutes(foundSuccId, { answerModelId: 'model-orch' }),
    };
    const eHit = makeEnv(ws.mainHome, { routes: hitRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5040 });
    assertStateInTemp(ws.mainHome, repArgv, eHit.deps);
    assert.equal(await runCli(repArgv, eHit.deps), EXIT.PENDING, JSON.stringify(eHit.err));
    assert.equal(eHit.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0, 'must adopt hit without 2nd createWorkstream');
    const pHit = await readJson(projFile);
    const hHit = pHit.handoffs.find((h) => h.handoffId === h1.handoffId);
    assert.equal(hHit.state, 'OFFER');
    assert.equal(hHit.to, foundSuccId);
    assert.equal(hHit.startOpen, false);
    assert.equal((pHit.mainEvents ?? []).filter((e) => e.typ === 'HANDOFF').length, 1);
    assert.equal(JSON.stringify(pHit.slots), slotsBeforeJson);
  });

  // 2) Timeout -> UNCLEAR -> after 11 min empty search -> DISCARDED(REPLACED) + new start with /m2
  await withTempWorkspace(async (ws) => {
    const succ2Id = uid(81);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes: baseRoutes, projFile, proj, mainId } = ctx;
    const slotsBeforeJson = JSON.stringify(proj.slots);
    const recFile = path.join(ws.workDir, 's3a-2.json');
    await writeMainRecord(recFile);

    const eUnk = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': () => ({ throw: makeTimeoutError() }) },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5060,
    });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eUnk.deps), EXIT.PENDING);

    clock.t = T0 + 11 * MIN;
    const retryRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2Id, computerId: COMP_MAIN } },
      ...makeModelCheckRoutes(succ2Id, { answerModelId: 'model-orch' }),
    };
    const eRep = makeEnv(ws.mainHome, { routes: retryRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5080 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'], eRep.deps), EXIT.PENDING, JSON.stringify(eRep.err));

    const createCalls = eRep.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
    assert.equal(createCalls.length, 1, 'empty search after wait must start new session');
    assert.equal(createCalls[0].body.title.includes(mainMarker(proj.main.roleId, 2)), true, `new start must carry /m2, got: ${createCalls[0].body.title}`);

    const pAfter = await readJson(projFile);
    assert.equal(pAfter.main.handoffSeq, 2);
    const [h1, h2] = pAfter.handoffs.filter((h) => h.kind === 'main');
    assert.equal(h1.state, 'DISCARDED');
    assert.equal(h1.reason, 'REPLACED');
    assert.equal(h1.startOpen, false);
    assert.equal(h2.seq, 2);
    assert.equal(h2.state, 'OFFER');
    assert.equal(h2.to, succ2Id);
    assert.equal(JSON.stringify(pAfter.slots), slotsBeforeJson);
  });
});

test('main handoff S3b: marker distinction (M18) — seat with same first 8 chars as p.main.roleId has [wsr:<8>/1] != [wsr:<8>/m1]; main search ignores seat session and seat search ignores main session', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const sharedPrefix = 'aabbccdd';
    const seatSuccId = uid(82);
    const mainSuccId = uid(83);
    const mainSucc2Id = uid(84);
    const seatSucc2Id = uid(85);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes: baseRoutes, mainStateDir, projFile, mainId, childAId } = ctx;

    // Align p.main.roleId and seat.roleId to share the exact same first 8 hex characters (hand-written roleId alignment)
    const pAligned = await readJson(projFile);
    const mainRoleId = uidWithPrefix(sharedPrefix, 1);
    const seatRoleId = uidWithPrefix(sharedPrefix, 2);
    pAligned.main.roleId = mainRoleId;
    pAligned.slots[0].roleId = seatRoleId;
    pAligned.slots[0].hostComputerId = COMP_MAIN;
    // Add a finished seat handoff with seq 1 so its marker is [wsr:aabbccdd/1]
    pAligned.slots[0].handoffSeq = 1;
    pAligned.handoffs = [{
      handoffId: uid(86), seq: 1, roleId: seatRoleId, from: childAId, to: seatSuccId, toHost: COMP_MAIN,
      startHost: COMP_MAIN, started: true, startOpen: false, attempt: 1, model: 'model-orch',
      beforeStart: [], openAtStart: [], state: 'DISCARDED', reason: 'ABORTED',
      createdAt: new Date(T0 - 20 * MIN).toISOString(),
    }];
    await writeJson(projFile, pAligned);
    const slotsBeforeMainSearch = JSON.stringify(pAligned.slots);

    const mainM1 = mainMarker(mainRoleId, 1);
    const seatM1 = `[wsr:${sharedPrefix}/1]`;
    assert.notEqual(mainM1, seatM1);

    // 1) Main has UNCLEAR seq 1; search returns ONLY the seat session titled [wsr:aabbccdd/1] -> main search must NOT match it
    const mainRecFile = path.join(ws.workDir, 's3b-main.json');
    await writeMainRecord(mainRecFile);
    const eMainUnk = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': () => ({ throw: makeTimeoutError() }) },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5100,
    });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', mainRecFile, '--model', 'model-orch'], eMainUnk.deps), EXIT.PENDING);

    clock.t = T0 + 11 * MIN;
    const onlySeatMarkerRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [{ sessionId: seatSuccId, title: `SeatA ${seatM1}`, computerId: COMP_MAIN }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: mainSucc2Id, computerId: COMP_MAIN } },
      ...makeModelCheckRoutes(mainSucc2Id, { answerModelId: 'model-orch' }),
    };
    const eMainRep = makeEnv(ws.mainHome, { routes: onlySeatMarkerRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5120 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', mainRecFile, '--model', 'model-orch', '--replace'], eMainRep.deps), EXIT.PENDING, JSON.stringify(eMainRep.err));
    const pAfterMain = await readJson(projFile);
    const mainHandoffs = pAfterMain.handoffs.filter((h) => h.kind === 'main');
    assert.equal(mainHandoffs[0].state, 'DISCARDED');
    assert.equal(mainHandoffs[0].reason, 'REPLACED');
    assert.equal(mainHandoffs[1].to, mainSucc2Id, 'main search must not adopt seat session [wsr:<8>/1]');
    assert.equal(JSON.stringify(pAfterMain.slots), slotsBeforeMainSearch);

    // Abort main handoff so seat handoff can run for the reverse direction check
    const eAbort = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5140 });
    assert.equal(await runCli(['handoff', 'abort', '--main'], eAbort.deps), EXIT.OK);

    // 2) Vice versa: seat has UNCLEAR seq 2 ([wsr:aabbccdd/2]); search returns ONLY main session [wsr:aabbccdd/m2] -> seat search must NOT match it
    const kw = await writeHandoffRequest({ stateDir: mainStateDir, projectId: pAligned.projectId, seat: seatRoleId });
    const seatRecFile = path.join(ws.workDir, 's3b-seat.json');
    await writeJson(seatRecFile, {
      task: DEFAULT_MAIN_RECORD.task,
      status: DEFAULT_MAIN_RECORD.status,
      work_state_ref: DEFAULT_MAIN_RECORD.work_state_ref,
      evidence_ref: DEFAULT_MAIN_RECORD.evidence_ref,
      next_step: DEFAULT_MAIN_RECORD.next_step,
    });
    const eSeatUnk = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': () => ({ throw: makeTimeoutError() }) },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5160,
    });
    assert.equal(await runCli(['handoff', 'new', 'SeatA', '--file', seatRecFile, '--passcode', kw], eSeatUnk.deps), EXIT.PENDING);

    clock.t = T0 + 23 * MIN;
    const onlyMainMarkerRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [{ sessionId: mainSuccId, title: `MainProj main ${mainMarker(mainRoleId, 2)}`, computerId: COMP_MAIN }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: seatSucc2Id, computerId: COMP_MAIN } },
      ...makeModelCheckRoutes(seatSucc2Id, { answerModelId: 'model-orch' }),
    };
    const eSeatRep = makeEnv(ws.mainHome, { routes: onlyMainMarkerRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5180 });
    assert.equal(await runCli(['handoff', 'new', 'SeatA', '--file', seatRecFile, '--passcode', kw, '--replace'], eSeatRep.deps), EXIT.PENDING, JSON.stringify(eSeatRep.err));
    const pAfterSeat = await readJson(projFile);
    const seatHLast = pAfterSeat.handoffs.filter((h) => !h.kind && h.roleId === seatRoleId).at(-1);
    assert.equal(seatHLast.to, seatSucc2Id, 'seat search must not adopt main session [wsr:<8>/m2]');
  });
});

test('main handoff S3c: unsuitable search hit -> DISCARDED(INELIGIBLE); model check refused -> DISCARDED(MODEL); p.slots unchanged', { timeout: CASE_MS }, async () => {
  // 1) Unsuitable hit (session already occupied as active seat) -> DISCARDED(INELIGIBLE)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes: baseRoutes, projFile, proj, mainId, childAId } = ctx;
    const slotsBeforeJson = JSON.stringify(proj.slots);
    const recFile = path.join(ws.workDir, 's3c-unsuit.json');
    await writeMainRecord(recFile);

    const eUnk = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': () => ({ throw: makeTimeoutError() }) },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5200,
    });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eUnk.deps), EXIT.PENDING);

    const occRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [{ sessionId: childAId, title: `${proj.name} main ${mainMarker(proj.main.roleId, 1)}`, computerId: COMP_MAIN }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };
    const eRep = makeEnv(ws.mainHome, { routes: occRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5220 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'], eRep.deps), EXIT.REJECTED, JSON.stringify(eRep.err));
    assert.match(eRep.err.join('\n'), /^OCCUPIED:/m);
    assert.equal(eRep.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0);

    const pAfter = await readJson(projFile);
    const h = pAfter.handoffs.find((x) => x.kind === 'main');
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'INELIGIBLE');
    assert.equal(h.startOpen, false);
    assert.equal(JSON.stringify(pAfter.slots), slotsBeforeJson);
  });

  // 2) Model check refused (PATCH 500) -> DISCARDED(MODEL), exit 1
  await withTempWorkspace(async (ws) => {
    const badModSucc = uid(88);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes: baseRoutes, projFile, proj, mainId } = ctx;
    const slotsBeforeJson = JSON.stringify(proj.slots);
    const recFile = path.join(ws.workDir, 's3c-model.json');
    await writeMainRecord(recFile);

    const badModRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: badModSucc, computerId: COMP_MAIN } },
      [`PATCH ${sessPath(badModSucc)}`]: { status: 500, json: { error: 'model patch failed' } },
    };
    const eMod = makeEnv(ws.mainHome, { routes: badModRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5240 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eMod.deps), EXIT.FAIL, JSON.stringify(eMod.err));

    const pAfter = await readJson(projFile);
    const h = pAfter.handoffs.find((x) => x.kind === 'main');
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'MODEL');
    assert.equal(h.to, badModSucc);
    assert.equal(eMod.out.at(-1), `handoff ${h.handoffId.slice(0, 8).toLowerCase()} state=DISCARDED reason=MODEL`);
    assert.equal(JSON.stringify(pAfter.slots), slotsBeforeJson);
  });
});

test('main handoff S3d: wsr handoff abort --main in all 5 open states -> DISCARDED(ABORTED) and open p.mainEvents FAILED(ABORTED) in 1 write, 0 HTTP; late HANDOFF_OK -> NACK HANDOFF_DISCARDED; p.slots unchanged', { timeout: CASE_MS }, async () => {
  for (const st of ['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']) {
    await withTempWorkspace(async (ws) => {
      const succId = uid(90);
      const handoffId = uid(91);
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes, mainStateDir, projFile, proj, mainId } = ctx;
      const slotsBeforeJson = JSON.stringify(proj.slots);

      const opened = await openMainByHand({
        stateDir: mainStateDir,
        projectId: proj.projectId,
        successorId: st === 'STARTING' || st === 'UNCLEAR' ? null : succId,
        handoffId,
        state: st,
        at: new Date(clock.t).toISOString(),
        model: 'model-orch',
      });

      const eAbort = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5300 });
      assertStateInTemp(ws.mainHome, ['handoff', 'abort', '--main'], eAbort.deps);
      const code = await runCli(['handoff', 'abort', '--main'], eAbort.deps);

      assert.equal(code, EXIT.OK, `${st}: abort --main must exit 0, got ${code}: ${JSON.stringify(eAbort.err)}`);
      assert.equal(eAbort.calls.length, 0, `${st}: abort --main must make 0 HTTP`);
      const relProj = `projects/${proj.projectId}.json`;
      const writes = eAbort.projWrites.filter((w) => w.rel === relProj);
      assert.equal(writes.length, 1, `${st}: abort --main must write project file exactly once, got ${writes.length}`);

      const snap = writes[0].snap;
      const h = snap.handoffs.find((x) => x.handoffId === handoffId);
      assert.equal(h.state, 'DISCARDED', `${st}: entry must become DISCARDED`);
      assert.equal(h.reason, 'ABORTED', `${st}: entry reason must be ABORTED`);
      if (st === 'OFFER') {
        const ev = snap.mainEvents.find((e) => e.eventId === opened.offerEventId);
        assert.equal(ev.state, 'DONE');
        assert.equal(ev.endState, 'FAILED(ABORTED)');
      }
      if (st === 'RECORD') {
        const offerEv = snap.mainEvents.find((e) => e.eventId === opened.offerEventId);
        const dataEv = snap.mainEvents.find((e) => e.eventId === opened.dataEventId);
        assert.equal(offerEv.endState, 'CONFIRMED', 'already-confirmed HANDOFF must stay CONFIRMED');
        assert.equal(dataEv.state, 'DONE');
        assert.equal(dataEv.endState, 'FAILED(ABORTED)');
      }
      assert.equal(JSON.stringify(snap.slots), slotsBeforeJson, `${st}: p.slots must never change`);

      // For RECORD, a late HANDOFF_OK afterwards gets NACK HANDOFF_DISCARDED with project byte-identical
      if (st === 'RECORD') {
        const rawAfterAbort = await fsp.readFile(projFile);
        const lateOk = buildMessage({
          typ: 'HANDOFF_OK', eventId: uid(92), projectId: proj.projectId, from: succId, target: mainId,
          roleId: proj.main.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
        }).body;
        const rLate = await deliverText(ws.mainHome, ws.workDir, mainId, lateOk, { routes, clock, uuidStart: 5350 });
        assert.equal(rLate.code, EXIT.FAIL, JSON.stringify(rLate.err));
        const rep = extractReply(rLate.posts()[0].body.text);
        assert.equal(rep.hdr.typ, 'NACK');
        assert.equal(rep.body, 'reason=HANDOFF_DISCARDED');
        assert.deepEqual(await fsp.readFile(projFile), rawAfterAbort);
        assert.equal((await readJson(projFile)).main.sessionId, mainId);
      }
    });
  }
});

test('main handoff S3e: wsr project close ends open main handoff and p.mainEvents; wsr handoff lists main entry; wsr status shows open p.mainEvents; held report from p.mainEvents appears once in next command; p.slots unchanged', { timeout: CASE_MS }, async () => {
  // 1) wsr project close with open main handoff in RECORD -> DISCARDED(CLOSING) + open p.mainEvents ended
  await withTempWorkspace(async (ws) => {
    const succId = uid(93);
    const handoffId = uid(94);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 0 });
    const { routes, mainStateDir, projFile, proj, mainId } = ctx;
    const opened = await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const slotsBeforeJson = JSON.stringify((await readJson(projFile)).slots);

    const eClose = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5400 });
    assertStateInTemp(ws.mainHome, ['project', 'close'], eClose.deps);
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK, JSON.stringify(eClose.err));

    const pClosed = await readJson(projFile);
    assert.equal(pClosed.status, 'CLOSED');
    const h = pClosed.handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'CLOSING');
    const dataEv = pClosed.mainEvents.find((e) => e.eventId === opened.dataEventId);
    assert.equal(dataEv.state, 'DONE', 'open HANDOFF_DATA in p.mainEvents must be ended by discardOpenHandoffs');
    assert.equal(dataEv.endState, 'FAILED(CLOSING)');
    assert.equal(JSON.stringify(pClosed.slots), slotsBeforeJson);
  });

  // 2) wsr handoff (text + --json), wsr status (open p.mainEvents), and takeHeldSlotReports from p.mainEvents
  await withTempWorkspace(async (ws) => {
    const succId = uid(95);
    const handoffId = uid(96);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, mainStateDir, projFile, proj, mainId } = ctx;
    const slotsBeforeJson = JSON.stringify(proj.slots);

    const opened = await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const id8 = handoffId.slice(0, 8).toLowerCase();

    // wsr handoff lists the main entry marked as main
    const eList = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5420 });
    assertStateInTemp(ws.mainHome, ['handoff'], eList.deps);
    assert.equal(await runCli(['handoff'], eList.deps), EXIT.OK, JSON.stringify(eList.err));
    const mainLine = eList.out.find((l) => l.includes(id8));
    assert.ok(mainLine, `wsr handoff must list main entry ${id8}, got:\n${eList.out.join('\n')}`);
    assert.match(mainLine, /\bmain\b/i, `wsr handoff line must mark entry as main, got: ${mainLine}`);

    const eListJson = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5430 });
    assert.equal(await runCli(['handoff', '--json'], eListJson.deps), EXIT.OK);
    const parsedList = JSON.parse(eListJson.out.join('\n'));
    const hJson = parsedList.handoffs.find((h) => h.handoffId === handoffId);
    assert.ok(hJson, 'wsr handoff --json must include main entry');
    assert.equal(hJson.kind, 'main');
    assert.equal(hJson.marker, mainMarker(proj.main.roleId, 1));

    // wsr status shows the open event from p.mainEvents (0 HTTP because attempt 1 was at T0)
    const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5440 });
    assertStateInTemp(ws.mainHome, ['status'], eSt.deps);
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK, JSON.stringify(eSt.err));
    assert.equal(eSt.calls.length, 0);
    assert.equal(
      eSt.out.some((l) => l.includes(opened.offerEventId) && l.includes('HANDOFF')),
      true,
      `wsr status must show open HANDOFF from p.mainEvents:\n${eSt.out.join('\n')}`,
    );

    // Advance past until (T0 + 55 min): tick expires HANDOFF in p.mainEvents silently with reportPending: true
    clock.t = T0 + 55 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5450 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    assert.deepEqual(eTick.out, []);
    assert.deepEqual(eTick.err, []);

    const pAfterTick = await readJson(projFile);
    const evAfterTick = pAfterTick.mainEvents.find((e) => e.eventId === opened.offerEventId);
    assert.equal(evAfterTick.endState, 'FAILED(DEADLINE)', 'tick must expire open HANDOFF in p.mainEvents');
    assert.equal(evAfterTick.reportPending, true, 'tick must hold reportPending on p.mainEvents event');
    assert.equal(JSON.stringify(pAfterTick.slots), slotsBeforeJson);

    // Next wsr status surfaces the held report from p.mainEvents once and clears reportPending
    const eNext1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5460 });
    assertStateInTemp(ws.mainHome, ['status'], eNext1.deps);
    await runCli(['status'], eNext1.deps);
    assert.equal(
      eNext1.out.some((l) => l.includes(opened.offerEventId) && l.includes('FAILED(DEADLINE)')),
      true,
      `next command must report held p.mainEvents result:\n${eNext1.out.join('\n')}`,
    );
    const pAfterTake = await readJson(projFile);
    assert.equal(pAfterTake.mainEvents.find((e) => e.eventId === opened.offerEventId).reportPending, undefined);
    assert.equal(JSON.stringify(pAfterTake.slots), slotsBeforeJson);

    // Second wsr status does not repeat the held report
    const eNext2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5470 });
    await runCli(['status'], eNext2.deps);
    assert.equal(
      eNext2.out.some((l) => l.includes(opened.offerEventId)),
      false,
      `held report must print only once:\n${eNext2.out.join('\n')}`,
    );
  });
});

test('main handoff S3f: late ACK on main HANDOFF offer after abort --main or on closing/closed project -> no HANDOFF_DATA, 0 HTTP, preserves metadata', { timeout: CASE_MS }, async () => {
  // (a) Main handoff in OFFER -> wsr handoff abort --main -> late ACK on HANDOFF arrives -> no HANDOFF_DATA, 0 HTTP
  await withTempWorkspace(async (ws) => {
    const succId = uid(97);
    const handoffId = uid(98);
    const clock = { t: T0 };
    const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
    const { routes, mainStateDir, projFile, proj, mainId } = ctx;
    const slotsBeforeJson = JSON.stringify(proj.slots);

    const opened = await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });

    const eAbort = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5500 });
    assertStateInTemp(ws.mainHome, ['handoff', 'abort', '--main'], eAbort.deps);
    assert.equal(await runCli(['handoff', 'abort', '--main'], eAbort.deps), EXIT.OK, `abort --main: ${JSON.stringify(eAbort.err)}`);

    clock.t += MIN;
    const lateAck = buildReply({ typ: 'ACK', ref: opened.offerEventId, from: succId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, lateAck, { routes, clock, uuidStart: 5520 });
    assert.equal(rAck.code, EXIT.FAIL, `late ACK on aborted HANDOFF exits with exitOf(FAILED(ABORTED))=1, got ${rAck.code}`);
    assert.equal(rAck.calls.length, 0, 'late ACK after abort --main must make 0 HTTP (no HANDOFF_DATA)');

    const pAfter = await readJson(projFile);
    const hAfter = pAfter.handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(hAfter.state, 'DISCARDED');
    assert.equal(hAfter.reason, 'ABORTED');
    assert.equal(hAfter.started, true);
    assert.equal(hAfter.to, succId);
    assert.equal((pAfter.mainEvents ?? []).some((e) => e.typ === 'HANDOFF_DATA'), false, 'must not create HANDOFF_DATA in p.mainEvents');
    assert.equal(JSON.stringify(pAfter.slots), slotsBeforeJson);
  });

  // (b) Main handoff in OFFER on closing or closed project (mirroring test/handoff-cancel.test.mjs test 1a) -> DISCARDED(CLOSING), no HANDOFF_DATA, 0 HTTP, preserves metadata
  const closeCases = [
    {
      label: 'closing project',
      mutate: (p, mainId) => { p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0 + MIN).toISOString() }; },
    },
    {
      label: 'closed project',
      mutate: (p) => { p.status = 'CLOSED'; },
    },
  ];
  for (let i = 0; i < closeCases.length; i += 1) {
    const cc = closeCases[i];
    await withTempWorkspace(async (ws) => {
      const succId = uid(190 + i);
      const handoffId = uid(195 + i);
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes, mainStateDir, projFile, proj, mainId } = ctx;
      const slotsBeforeJson = JSON.stringify(proj.slots);

      const opened = await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
      });

      const pMod = await readJson(projFile);
      cc.mutate(pMod, mainId);
      await writeJson(projFile, pMod);

      clock.t = T0 + 2 * MIN;
      const lateAck = buildReply({ typ: 'ACK', ref: opened.offerEventId, from: succId, target: mainId });
      const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, lateAck, { routes, clock, uuidStart: 5600 + i * 20 });
      assert.equal(rAck.code, EXIT.OK, `${cc.label}: receive should exit OK (matching handoff-cancel.test.mjs 1a), got ${rAck.code}: ${JSON.stringify(rAck.err)}`);
      assert.equal(rAck.calls.length, 0, `${cc.label}: must make 0 HTTP (no HANDOFF_DATA)`);

      const pAfter = await readJson(projFile);
      const hAfter = pAfter.handoffs.find((x) => x.handoffId === handoffId);
      assert.equal(hAfter.state, 'DISCARDED', `${cc.label}: handoff must be DISCARDED`);
      assert.equal(hAfter.reason, 'CLOSING', `${cc.label}: handoff reason must be CLOSING`);
      assert.equal(hAfter.started, true, `${cc.label}: started metadata must be preserved`);
      assert.equal(hAfter.to, succId, `${cc.label}: to metadata must be preserved`);
      assert.equal((pAfter.mainEvents ?? []).some((e) => e.typ === 'HANDOFF_DATA'), false, `${cc.label}: must not create HANDOFF_DATA`);
      assert.equal(JSON.stringify(pAfter.slots), slotsBeforeJson);
    });
  }
});

test('main handoff S3g: HTTP 401 (AUTH) or NO_KEY on createWorkstream persists main entry DISCARDED(ABORTED) with startOpen:false, p.main unchanged except handoffSeq, exits 1, and immediate retry succeeds without --replace or SEARCH_TOO_EARLY', { timeout: CASE_MS }, async () => {
  for (const mode of ['AUTH', 'NO_KEY']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(205);
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes: baseRoutes, projFile, proj, mainId } = ctx;
      const { handoffSeq: _seqBefore, ...mainIdentityBefore } = proj.main;
      const slotsBeforeJson = JSON.stringify(proj.slots);
      const recFile = path.join(ws.workDir, `s3g-${mode}.json`);
      await writeMainRecord(recFile);

      const routesFail = mode === 'AUTH'
        ? { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 401, json: { error: 'unauthorized' } } }
        : baseRoutes;
      let cleared = false;
      let envRef = null;
      const fsOverrides = mode === 'NO_KEY'
        ? {
          rename: async (orig, src, dst) => {
            const snap = normPath(dst) === normPath(projFile) ? JSON.parse(await fsp.readFile(src, 'utf8')) : null;
            const res = await orig(src, dst);
            if (!cleared && snap?.handoffs?.some((h) => h.kind === 'main' && h.state === 'STARTING')) {
              cleared = true;
              envRef.FACTORY_API_KEY = '';
            }
            return res;
          },
        }
        : {};

      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'];
      const eFail = makeEnv(ws.mainHome, {
        routes: routesFail, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5700, fsOverrides,
      });
      envRef = eFail.deps.env;
      assertStateInTemp(ws.mainHome, argv, eFail.deps);
      const codeFail = await runCli(argv, eFail.deps);

      if (mode === 'NO_KEY') assert.equal(cleared, true, 'NO_KEY hook must fire right after STARTING write');
      assert.equal(codeFail, EXIT.FAIL, `${mode}: expected exit 1, got ${codeFail}: ${JSON.stringify(eFail.err)}`);
      assert.match(eFail.err.join('\n'), new RegExp(`^${mode}:`, 'm'), `${mode}: expected ${mode} on stderr`);
      const createCallsFail = eFail.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
      assert.equal(createCallsFail.length, mode === 'AUTH' ? 1 : 0, `${mode}: unexpected createWorkstream call count`);

      const pAfterFail = await readJson(projFile);
      const { handoffSeq: seqAfterFail, ...mainIdentityAfterFail } = pAfterFail.main;
      assert.equal(seqAfterFail, 1, `${mode}: p.main.handoffSeq must remain incremented`);
      assert.deepEqual(mainIdentityAfterFail, mainIdentityBefore, `${mode}: p.main identity must stay unchanged`);
      assert.equal(JSON.stringify(pAfterFail.slots), slotsBeforeJson, `${mode}: p.slots must never change`);
      assert.equal(pAfterFail.handoffs.length, 1, `${mode}: expected 1 handoff entry`);
      const hFail = pAfterFail.handoffs[0];
      assert.equal(hFail.kind, 'main');
      assert.equal(hFail.state, 'DISCARDED', `${mode}: state must be DISCARDED`);
      assert.equal(hFail.reason, 'ABORTED', `${mode}: reason must be ABORTED`);
      assert.equal(hFail.startOpen, false, `${mode}: startOpen must be false`);
      assert.equal(hFail.to, null, `${mode}: to must remain null`);
      assert.equal(hFail.seq, 1, `${mode}: seq must be 1`);

      // Immediate retry at T0 (no 10-min wait, no --replace) after fixing credentials succeeds with /m2
      const routesRetry = {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_MAIN } },
        [`GET ${sessPath(succId)}`]: { status: 200, json: { sessionId: succId, title: 'MainSucc', computerId: COMP_MAIN, status: 'idle' } },
        ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
      };
      const eRetry = makeEnv(ws.mainHome, {
        routes: routesRetry, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5750,
      });
      const codeRetry = await runCli(argv, eRetry.deps);
      assert.equal(codeRetry, EXIT.PENDING, `${mode} retry: expected exit 3 (OFFER), got ${codeRetry}: ${JSON.stringify(eRetry.err)}`);
      assert.equal(eRetry.calls.filter((c) => c.method === 'GET' && c.path === '/api/v0/sessions/workstreams').length, 0, `${mode} retry: must not search when startOpen is false`);
      const retryCreates = eRetry.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
      assert.equal(retryCreates.length, 1, `${mode} retry: expected 1 createWorkstream`);
      assert.equal(retryCreates[0].body.title, `${proj.name} main ${mainMarker(proj.main.roleId, 2)}`, `${mode} retry: expected marker /m2`);

      const pRetry = await readJson(projFile);
      assert.equal(pRetry.main.handoffSeq, 2, `${mode} retry: p.main.handoffSeq must increment to 2`);
      assert.equal(pRetry.handoffs.length, 2, `${mode} retry: expected 2 handoff entries`);
      assert.equal(pRetry.handoffs[1].kind, 'main');
      assert.equal(pRetry.handoffs[1].seq, 2);
      assert.equal(pRetry.handoffs[1].to, succId);
      assert.equal(pRetry.handoffs[1].state, 'OFFER');
      assert.equal(JSON.stringify(pRetry.slots), slotsBeforeJson);
    });
  }
});

test('main handoff S3h: HTTP 401 (AUTH) or NO_KEY during startOpen search in handoff new --main rethrows AUTH/NO_KEY (exit 1) instead of UNCLEAR (exit 3)', { timeout: CASE_MS }, async () => {
  for (const mode of ['AUTH', 'NO_KEY']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupProjectWithSeats(ws, { clock, seatCount: 1 });
      const { routes: baseRoutes, projFile, mainId } = ctx;
      const recFile = path.join(ws.workDir, `s3h-${mode}.json`);
      await writeMainRecord(recFile);

      // Create an UNCLEAR main entry with startOpen: true
      const e1 = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5800,
      });
      assert.equal(
        await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], e1.deps),
        EXIT.PENDING,
        `${mode} setup UNCLEAR: ${JSON.stringify(e1.err)}`,
      );
      assert.equal((await readJson(projFile)).handoffs[0].startOpen, true);
      const rawBefore = await fsp.readFile(projFile);

      let cleared = false;
      let envRef = null;
      const routesSearch = mode === 'AUTH'
        ? { ...baseRoutes, 'GET /api/v0/sessions/workstreams': { status: 401, json: { error: 'unauthorized' } } }
        : baseRoutes;
      const extraDeps = mode === 'NO_KEY'
        ? {
          processDue: async () => {
            cleared = true;
            envRef.FACTORY_API_KEY = '';
            return [];
          },
        }
        : {};
      const argv = ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'];
      const e2 = makeEnv(ws.mainHome, {
        routes: routesSearch, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 5850, extraDeps,
      });
      envRef = e2.deps.env;
      assertStateInTemp(ws.mainHome, argv, e2.deps);
      const code2 = await runCli(argv, e2.deps);

      if (mode === 'NO_KEY') assert.equal(cleared, true, 'NO_KEY hook must fire before startOpen search');
      assert.equal(code2, EXIT.FAIL, `${mode}: expected exit 1, got ${code2}: ${JSON.stringify(e2.err)}`);
      const errText = e2.err.join('\n');
      assert.match(errText, new RegExp(`^${mode}:`, 'm'), `${mode}: expected ${mode} on stderr`);
      assert.equal(/^UNCLEAR:/m.test(errText), false, `${mode}: must not report UNCLEAR`);
      assert.equal(e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0, `${mode}: expected 0 createWorkstream calls`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${mode}: project file must remain byte-identical`);
    });
  }
});
