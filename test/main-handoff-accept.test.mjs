import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import {
  DEFAULT_MAIN_RECORD, mainTakeoverText, openMainByHand, switchByHand,
} from './helpers/main-handoff.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp, normPath } from '../test-helpers/state-paths.mjs';
import {
  makeFakeFetch,
  msgsPath,
  sessPath,
  uid,
} from '../test-helpers/session-api.mjs';
import { extractReply } from '../test-helpers/message-text.mjs';
import { makeProjectWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for main handoff — S4 (team lock: E4), S5 (successor acceptance: Z0),
// and S15 (main under lock: W0).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT = 'comp-seat';

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-alt    Alternate model',
  '',
].join('\n');

const REQUIRE_MAIN_MSG = 'Current session is not the main of an active project';

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-acc-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function hashStateDirNoLocks(stateDir) {
  if (!fs.existsSync(stateDir)) return { exists: false, files: [], hash: 'MISSING' };
  const entries = [];
  const walk = async (cur, relBase) => {
    const items = await fsp.readdir(cur, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of items) {
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (rel === 'locks') continue;
        await walk(full, rel);
      } else {
        entries.push({ rel, buf: await fsp.readFile(full) });
      }
    }
  };
  await walk(stateDir, '');
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = createHash('sha256');
  for (const { rel, buf } of entries) {
    h.update(rel, 'utf8');
    h.update('\0');
    h.update(String(buf.length), 'utf8');
    h.update('\0');
    h.update(buf);
  }
  return { exists: true, files: entries.map((e) => e.rel), hash: h.digest('hex') };
}

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100,
  fsOverrides = {}, helpText = HELP_MODELS,
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(stateDir, mergedOverrides);
  const recFetch = makeFakeFetch(routes);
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
  };
  return {
    deps,
    out,
    err,
    stateDir,
    renames: recFs.renames,
    calls: recFetch.calls,
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
  };
}

function makeModelCheckRoutes(targetId, { answerModelId = 'model-orch', onCheckReply } = {}) {
  let checkText = null;
  let patchedModel = answerModelId;
  return {
    [`PATCH ${sessPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.modelId === 'string') patchedModel = rec.body.modelId;
      else if (typeof rec.body?.model === 'string') patchedModel = rec.body.model;
      return { status: 200, json: { ok: true } };
    },
    [`POST ${msgsPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) {
        checkText = rec.body.text;
      }
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(targetId)}`]: () => {
      const msgs = [];
      if (checkText) {
        msgs.push({ role: 'user', seq: 1, text: checkText });
        msgs.push({ role: 'assistant', seq: 2, modelId: patchedModel, text: 'ok' });
        if (onCheckReply) onCheckReply();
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

function extractBodyText(postBodyText) {
  const lines = String(postBodyText ?? '').replace(/\r\n/g, '\n').split('\n');
  const hdr = parseHeader(lines[0]);
  assert.ok(hdr, `expected valid [wsr/1 ...] header, got: ${lines[0]}`);
  if (hdr.kind === 'reply') return { hdr, text: lines.slice(2).join('\n').trim() };
  assert.equal(lines[1], '');
  assert.match(lines[2], /^From ".+" \(Workstream-Router\)$/);
  assert.equal(lines[3], '');
  return { hdr, text: lines.slice(4).join('\n') };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `acc-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides });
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
  const sharedHome = childHome === ws.mainHome;
  if (sharedHome) {
    assert.deepEqual(rAssign.posts(), [], 'shared state folder: no receipt is posted');
  } else {
    const rAckAssign = await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 20 });
    assert.equal(rAckAssign.code, EXIT.OK, JSON.stringify(rAckAssign.err));
  }

  const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase + 30 });
  assertStateInTemp(ws.mainHome, ['status'], eSt.deps);
  await runCli(['status'], eSt.deps);
  const workPost = eSt.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'WORK');
  if (sharedHome) {
    assert.equal(workPost, undefined, 'shared state folder: WORK needs no message of its own');
    const { data } = await readSingleProject(pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME));
    const seat = data.slots.find((s) => s.sessionId === childId);
    assert.equal(seat.state, 'ACTIVE');
    assert.deepEqual(seat.events.filter((e) => e.typ === 'WORK').map((e) => e.endState), ['CONFIRMED']);
  } else {
    assert.ok(workPost, 'expected initial WORK POST');
    const rWork = await deliverText(childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: uuidBase + 40 });
    assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
    const rAckWork = await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 50 });
    assert.equal(rAckWork.code, EXIT.OK, JSON.stringify(rAckWork.err));
  }
}

async function setupProject(ws, {
  projectName = 'AcceptProj', clock = { t: T0 }, seatCount = 1,
  includeLocalChildK0 = false, extraSessions = [], extraRoutes = {},
} = {}) {
  const mainId = uid(1);
  const succId = uid(2);
  const childAId = uid(3);
  const childBId = uid(4);
  const k0Id = uid(5);
  const sessions = [
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    ...(seatCount >= 1 ? [{ id: childAId, title: 'SeatA', computerId: COMP_SEAT, modelAnswer: 'model-orch' }] : []),
    ...(seatCount >= 2 ? [{ id: childBId, title: 'SeatB', computerId: COMP_SEAT, modelAnswer: 'model-orch' }] : []),
    ...(includeLocalChildK0 ? [{ id: k0Id, title: 'LocalK0', computerId: COMP_MAIN }] : []),
    ...extraSessions,
  ];
  const routes = makeSessionRoutes(sessions, extraRoutes);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  if (seatCount >= 1) {
    await addActiveSeat(ws, { mainId, childId: childAId, childHome: ws.childHome, routes, clock, taskText: 'Task A', model: 'model-orch', uuidBase: 120 });
  }
  if (seatCount >= 2) {
    await addActiveSeat(ws, { mainId, childId: childBId, childHome: ws.childHome, routes, clock, taskText: 'Task B', model: 'model-orch', uuidBase: 200 });
  }
  if (includeLocalChildK0) {
    await addActiveSeat(ws, { mainId, childId: k0Id, childHome: ws.mainHome, routes, clock, taskText: 'Local K0 task', uuidBase: 280 });
  }

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  return { routes, mainStateDir, projFile, proj, mainId, succId, childAId, childBId, k0Id, clock };
}

function makeD1FileData() {
  return {
    task: DEFAULT_MAIN_RECORD.task,
    status: DEFAULT_MAIN_RECORD.status,
    work_state_ref: DEFAULT_MAIN_RECORD.work_state_ref,
    evidence_ref: DEFAULT_MAIN_RECORD.evidence_ref,
    next_step: DEFAULT_MAIN_RECORD.next_step,
  };
}

// ===========================================================================
// S4: Team lock (E4)
// ===========================================================================

test('main handoff S4a: open main handoff (STARTING and OFFER) blocks team add/continue/release/cancel/drop/resolve and handoff ask/new/start with MAIN_HANDOFF_OPEN, exact E4 line, 0 HTTP, byte-identical', { timeout: CASE_MS }, async () => {
  for (const openState of ['STARTING', 'OFFER']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const freeExistingId = uid(40);
      const freeResolveId = uid(41);
      const freeHandoffTarget = uid(42);
      const handoffId = uid(45);
      const ctx = await setupProject(ws, {
        clock,
        seatCount: 1,
        extraSessions: [
          { id: freeExistingId, title: 'FreeExisting', computerId: COMP_SEAT },
          { id: freeResolveId, title: 'FreeResolve', computerId: COMP_SEAT, modelAnswer: 'model-orch' },
          { id: freeHandoffTarget, title: 'FreeTarget', computerId: COMP_SEAT },
          { id: uid(43), title: 'SeatModFail', computerId: COMP_SEAT, modelAnswer: 'model-orch' },
        ],
        extraRoutes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: uid(44), computerId: COMP_MAIN } },
          ...makeModelCheckRoutes(uid(44), { answerModelId: 'model-orch' }),
        },
      });
      const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
      const seatA = proj.slots[0];

      // Add hand-written seats in matching states so an earlier version would pass its own state checks
      const pPrep = await readJson(projFile);
      pPrep.slots.push(
        {
          roleId: uid(51), name: 'SeatModFail', source: { kind: 'existing', id: uid(43) },
          sessionId: uid(43), hostComputerId: COMP_SEAT,
          models: { orchestrator: 'model-orch', agent: null },
          state: 'MODEL_FAILED', reason: 'MISMATCH', workText: 'Task mod', events: [],
        },
        {
          roleId: uid(52), name: 'SeatDraft', source: { kind: 'template', id: 'custom' },
          sessionId: null, hostComputerId: null,
          models: { orchestrator: 'model-orch', agent: 'model-agent' },
          state: 'DRAFT', workText: 'Task draft', events: [],
        },
        {
          roleId: uid(53), name: 'SeatUnclear', source: { kind: 'template', id: 'custom' },
          sessionId: null, hostComputerId: null,
          models: { orchestrator: 'model-orch', agent: 'model-agent' },
          state: 'UNCLEAR', workText: 'Task unclear', events: [],
        },
      );
      await writeJson(projFile, pPrep);

      // Passcode request + valid D1 file for SeatA so handoff new/start would pass base checks
      const kw = await writeHandoffRequest({ stateDir: mainStateDir, projectId: proj.projectId, seat: seatA.roleId });
      const d1File = path.join(ws.workDir, `s4a-d1-${openState}.json`);
      await writeJson(d1File, makeD1FileData());
      const taskFile = path.join(ws.workDir, `s4a-task-${openState}.txt`);
      await fsp.writeFile(taskFile, 'New seat work', 'utf8');

      await openMainByHand({
        stateDir: mainStateDir,
        projectId: proj.projectId,
        successorId: openState === 'STARTING' ? null : succId,
        handoffId,
        state: openState,
        at: new Date(clock.t).toISOString(),
        model: 'model-orch',
      });
      const id8 = handoffId.slice(0, 8).toLowerCase();
      const expectedLine = `the main handoff ${id8} is open; wait for its result or run \`wsr handoff abort --main\` first`;
      const rawBefore = await fsp.readFile(projFile);

      const blockedCmds = [
        ['team add --existing', ['team', 'add', '--existing', freeExistingId, '--model', 'unchanged', '--text-file', taskFile]],
        ['team add --template', ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', taskFile]],
        ['team continue', ['team', 'continue', 'SeatModFail', '--force']],
        ['team release', ['team', 'release', 'SeatA']],
        ['team cancel', ['team', 'cancel', 'SeatDraft']],
        ['team drop', ['team', 'drop', 'SeatModFail']],
        ['team resolve', ['team', 'resolve', 'SeatUnclear', '--session', freeResolveId]],
        ['handoff ask', ['handoff', 'ask', 'SeatA']],
        ['handoff new <seat>', ['handoff', 'new', 'SeatA', '--file', d1File, '--passcode', kw]],
        ['handoff start', ['handoff', 'start', 'SeatA', '--to', freeHandoffTarget, '--file', d1File, '--passcode', kw]],
      ];

      for (const [label, argv] of blockedCmds) {
        const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600 });
        assertStateInTemp(ws.mainHome, argv, e.deps);
        const code = await runCli(argv, e.deps);
        assert.equal(code, EXIT.REJECTED, `${openState} / ${label}: expected exit 7, got ${code}: err=${JSON.stringify(e.err)} out=${JSON.stringify(e.out)}`);
        assert.match(e.err.join('\n'), /^MAIN_HANDOFF_OPEN:/m, `${openState} / ${label}: expected MAIN_HANDOFF_OPEN`);
        const combined = [...e.out, ...e.err].join('\n');
        assert.equal(combined.includes(expectedLine), true, `${openState} / ${label}: missing exact E4 line:\n${combined}`);
        assert.equal(e.calls.length, 0, `${openState} / ${label}: expected 0 HTTP, got ${e.calls.length}`);
        assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${openState} / ${label}: project file must stay byte-identical`);
      }
    });
  }
});

test('main handoff S4b: team add whose first phase ran before main handoff opened stops with MAIN_HANDOFF_OPEN in start phase and model phase (breakpoints, M10)', { timeout: CASE_MS }, async (t) => {
  if (!OS_LOCK) {
    t.skip('breakpoint overlap requires an OS lock');
    return;
  }

  // 1) Start phase: Lock #1 writes DRAFT; before Lock #2 (STARTING/createWorkstream), openMainByHand runs
  await withTempWorkspace(async (ws) => {
    const newSeatId = uid(60);
    const handoffId = uid(61);
    const clock = { t: T0 };
    const ctx = await setupProject(ws, {
      clock,
      seatCount: 1,
      extraRoutes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSeatId, computerId: COMP_MAIN } },
        ...makeModelCheckRoutes(newSeatId, { answerModelId: 'model-orch' }),
      },
    });
    const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
    const taskFile = path.join(ws.workDir, 's4b-start.txt');
    await fsp.writeFile(taskFile, 'Template work', 'utf8');

    const locksPath = path.join(mainStateDir, 'locks');
    let lockHits = 0;
    let rawAfterOpen = null;
    let callsAtOpen = 0;
    const e = makeEnv(ws.mainHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 620,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (normPath(p) === normPath(locksPath)) {
            lockHits += 1;
            if (lockHits === 2) {
              await openMainByHand({
                stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
                handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
              });
              rawAfterOpen = await fsp.readFile(projFile);
              callsAtOpen = e.calls.length;
            }
          }
          return orig(p, ...rest);
        },
      },
    });
    const argv = ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', taskFile];
    assertStateInTemp(ws.mainHome, argv, e.deps);
    const code = await runCli(argv, e.deps);

    assert.equal(lockHits >= 2, true, 'start-phase breakpoint must fire on lock #2');
    assert.equal(code, EXIT.REJECTED, `start phase must exit 7 MAIN_HANDOFF_OPEN, got ${code}: ${JSON.stringify(e.err)}`);
    assert.match(e.err.join('\n'), /^MAIN_HANDOFF_OPEN:/m);
    assert.equal(e.calls.length, callsAtOpen, '0 HTTP calls allowed after main handoff opened');
    assert.equal(e.posts().length, 0, 'createWorkstream must not be called');
    assert.deepEqual(await fsp.readFile(projFile), rawAfterOpen);
  });

  // 2) Model phase: Lock #1 (DRAFT) and Lock #2 (createWorkstream -> MODEL) finish; before Lock #3 (runPatch), openMainByHand runs
  await withTempWorkspace(async (ws) => {
    const newSeatId = uid(62);
    const handoffId = uid(63);
    const clock = { t: T0 };
    const ctx = await setupProject(ws, {
      clock,
      seatCount: 1,
      extraRoutes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSeatId, computerId: COMP_MAIN } },
        ...makeModelCheckRoutes(newSeatId, { answerModelId: 'model-orch' }),
      },
    });
    const { routes, mainStateDir, projFile, proj, mainId } = ctx;
    const taskFile = path.join(ws.workDir, 's4b-model.txt');
    await fsp.writeFile(taskFile, 'Template work model phase', 'utf8');

    const locksPath = path.join(mainStateDir, 'locks');
    let lockHits = 0;
    let rawAfterOpen = null;
    let callsAtOpen = 0;
    const e = makeEnv(ws.mainHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 640,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (normPath(p) === normPath(locksPath)) {
            lockHits += 1;
            if (lockHits === 3) {
              await openMainByHand({
                stateDir: mainStateDir, projectId: proj.projectId, successorId: null,
                handoffId, state: 'STARTING', at: new Date(clock.t).toISOString(), model: 'model-orch',
              });
              rawAfterOpen = await fsp.readFile(projFile);
              callsAtOpen = e.calls.length;
            }
          }
          return orig(p, ...rest);
        },
      },
    });
    const argv = ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', taskFile];
    assertStateInTemp(ws.mainHome, argv, e.deps);
    const code = await runCli(argv, e.deps);

    assert.equal(lockHits >= 3, true, 'model-phase breakpoint must fire on lock #3');
    assert.equal(code, EXIT.REJECTED, `model phase must exit 7 MAIN_HANDOFF_OPEN, got ${code}: ${JSON.stringify(e.err)}`);
    assert.match(e.err.join('\n'), /^MAIN_HANDOFF_OPEN:/m);
    assert.equal(e.calls.length, callsAtOpen, '0 PATCH/CHECK/ASSIGN calls allowed after main handoff opened');
    assert.deepEqual(await fsp.readFile(projFile), rawAfterOpen);
  });
});

test('main handoff S4c: team show, send, answer, child question and project close still run during open main handoff; after DISCARDED (abort --main) and after SWITCHED (switchByHand) team commands work again', { timeout: CASE_MS }, async () => {
  // 1) Allowed commands during open main handoff + recovery after abort --main
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(65);
    const ctx = await setupProject(ws, { clock, seatCount: 1 });
    const { routes, mainStateDir, projFile, proj, mainId, succId, childAId } = ctx;
    const seatA = proj.slots[0];

    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });

    // team show still works
    const eShow = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 700 });
    assert.equal(await runCli(['team', 'show', 'SeatA'], eShow.deps), EXIT.OK, JSON.stringify(eShow.err));

    // wsr send still works
    const sendFile = path.join(ws.workDir, 'free-note.txt');
    await fsp.writeFile(sendFile, 'Free note during main handoff\n', 'utf8');
    const eSend = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 710 });
    assert.equal(await runCli(['send', childAId, '--file', sendFile], eSend.deps), EXIT.PENDING, JSON.stringify(eSend.err));
    assert.equal(eSend.posts().filter((p) => p.path === msgsPath(childAId)).length, 1);

    // Child question arrives at M1 -> accepted
    const qEvId = uid(720);
    const qBody = buildMessage({
      typ: 'QUESTION', eventId: qEvId, projectId: proj.projectId, from: childAId, target: mainId,
      roleId: seatA.roleId, name: seatA.name, text: 'Question during main handoff',
    }).body;
    const rQ = await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes, clock, uuidStart: 725 });
    assert.equal(rQ.code, EXIT.OK, JSON.stringify(rQ.err));

    // wsr answer still works
    const qEntry = (await readJson(projFile)).questions.find((q) => q.eventId === qEvId);
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 730 });
    assert.equal(await runCli(['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'Go ahead'], eAns.deps), EXIT.PENDING, JSON.stringify(eAns.err));
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'ANSWER').length, 1);

    // Abort open main handoff (DISCARDED) -> team release works again from M1
    const eAb = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 740 });
    assert.equal(await runCli(['handoff', 'abort', '--main'], eAb.deps), EXIT.OK, `abort --main failed: ${JSON.stringify(eAb.err)}`);

    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 750 });
    assert.equal(await runCli(['team', 'release', 'SeatA'], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.equal(eRel.posts().some((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'RELEASE'), true);
  });

  // 2) wsr project close still runs during open main handoff (0 seats)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProject(ws, { clock, seatCount: 0 });
    const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId: uid(66), state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const eClose = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 760 });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK, JSON.stringify(eClose.err));
    assert.equal((await readJson(projFile)).status, 'CLOSED');
  });

  // 3) After SWITCHED (switchByHand), team commands work again from S
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProject(ws, { clock, seatCount: 1 });
    const { routes, mainStateDir, proj, succId, childAId } = ctx;
    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId: uid(67), at: new Date(clock.t).toISOString(), status: 'CONFIRMED',
    });
    const eRelS = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 770 });
    assert.equal(await runCli(['team', 'release', 'SeatA'], eRelS.deps), EXIT.OK, JSON.stringify(eRelS.err));
    assert.equal(eRelS.posts().some((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'RELEASE'), true);
  });
});

// ===========================================================================
// S5: Acceptance by the successor (Z0)
// ===========================================================================

test('main handoff S5a: valid main HANDOFF to S creates reservation with kind=main and ACKs M1; invalid offers and abort --main under receive lock -> NACK UNASSIGNED and no reservation', { timeout: CASE_MS }, async () => {
  // 1) Valid HANDOFF -> reservation with kind: 'main' and ACK to M1
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(101);
    const ctx = await setupProject(ws, { clock, seatCount: 1 });
    const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
    const opened = await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const offerBody = (await readJson(projFile)).mainEvents.find((e) => e.eventId === opened.offerEventId).body;

    const rOffer = await deliverText(ws.mainHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 800 });
    assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
    const ackPost = rOffer.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(ackPost);
    assert.equal(extractReply(ackPost.body.text).hdr.typ, 'ACK');

    const succSess = await readJson(path.join(mainStateDir, 'sessions', `${succId}.json`));
    assert.equal(succSess.membership, null);
    assert.ok(succSess.handoff, 'S must store reservation');
    assert.equal(succSess.handoff.kind, 'main', 'main handoff reservation must store art: "main"');
    assert.equal(succSess.handoff.handoffId, handoffId);
    assert.equal(succSess.handoff.phase, 'OFFER');
    assert.equal(succSess.handoff.roleId, proj.main.roleId);
  });

  // 2) Negative cases -> NACK UNASSIGNED, no reservation
  const negCases = [
    { label: 'sender is not main', senderId: uid(999), setup: async () => {} },
    { label: 'entry missing', customHandoffId: uid(998), setup: async () => {} },
    {
      label: 'entry has different to',
      setup: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.handoffs[0].to = uid(997);
        await writeJson(projFile, p);
      },
    },
    {
      label: 'entry not in OFFER (RECORD)',
      setup: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.handoffs[0].state = 'RECORD';
        await writeJson(projFile, p);
      },
    },
    {
      label: 'project is closed',
      setup: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.status = 'CLOSED';
        await writeJson(projFile, p);
      },
    },
  ];

  for (let i = 0; i < negCases.length; i += 1) {
    const nc = negCases[i];
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(110 + i);
      const ctx = await setupProject(ws, { clock, seatCount: 1 });
      const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
      await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
      });
      await nc.setup(ctx);

      const fromId = nc.senderId ?? mainId;
      const msgHandoffId = nc.customHandoffId ?? handoffId;
      const until = new Date(clock.t + 50 * MIN).toISOString();
      const offerBody = buildMessage({
        typ: 'HANDOFF', eventId: uid(820 + i), projectId: proj.projectId,
        from: fromId, target: succId, roleId: proj.main.roleId, name: proj.name,
        text: `project=${proj.name} mainHost=${COMP_MAIN} until=${until} handoff=${msgHandoffId} seq=1`,
      }).body;

      const r = await deliverText(ws.mainHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 850 + i });
      assert.equal(r.code, EXIT.FAIL, `${nc.label}: expected exit 1, got ${r.code}`);
      const nackPost = r.posts().find((p) => p.path === msgsPath(fromId));
      assert.ok(nackPost, `${nc.label}: expected NACK POST`);
      const rep = extractReply(nackPost.body.text);
      assert.equal(rep.hdr.typ, 'NACK', `${nc.label}: expected NACK`);
      assert.equal(rep.body, 'reason=UNASSIGNED', `${nc.label}: expected UNASSIGNED`);

      const sessFile = path.join(mainStateDir, 'sessions', `${succId}.json`);
      const sess = fs.existsSync(sessFile) ? await readJson(sessFile) : null;
      assert.equal(sess?.handoff ?? null, null, `${nc.label}: must not create reservation`);
    });
  }

  // 3) abort --main lands between pre-check and save under receive lock -> NACK UNASSIGNED, no reservation
  if (OS_LOCK) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(125);
      const ctx = await setupProject(ws, { clock, seatCount: 1 });
      const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
      const opened = await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
      });
      const offerBody = (await readJson(projFile)).mainEvents.find((e) => e.eventId === opened.offerEventId).body;

      const locksPath = path.join(mainStateDir, 'locks');
      let fired = false;
      const r = await deliverText(ws.mainHome, ws.workDir, succId, offerBody, {
        routes, clock, uuidStart: 880,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              fired = true;
              const curP = await readJson(projFile);
              curP.handoffs[0].state = 'DISCARDED';
              curP.handoffs[0].reason = 'ABORTED';
              await writeJson(projFile, curP);
            }
            return orig(p, ...rest);
          },
        },
      });
      assert.equal(fired, true, 'abort-race breakpoint under receive lock did not fire');
      assert.equal(r.code, EXIT.FAIL, `abort race must reject with exit 1, got ${r.code}: ${JSON.stringify(r.err)}`);
      const rep = extractReply(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(rep.hdr.typ, 'NACK');
      assert.equal(rep.body, 'reason=UNASSIGNED');
      const sessFile = path.join(mainStateDir, 'sessions', `${succId}.json`);
      const sess = fs.existsSync(sessFile) ? await readJson(sessFile) : null;
      assert.equal(sess?.handoff ?? null, null, 'abort race must store no reservation');
    });
  }
});

test('main handoff S5b: HANDOFF_DATA per E5 displays 5 D1 fields, project_rules/user_questions/approvals, seat lines and A8 confirm line; malformed E5 data -> NACK; project_rules on seat reservation -> NACK UNASSIGNED', { timeout: CASE_MS }, async () => {
  // 1) Valid E5 HANDOFF_DATA display + ACK
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(130);
    const ctx = await setupProject(ws, { clock, seatCount: 2 });
    const { routes, mainStateDir, projFile, proj, mainId, succId, childAId, childBId } = ctx;
    const seatA = proj.slots.find((s) => s.sessionId === childAId);
    const seatB = proj.slots.find((s) => s.sessionId === childBId);
    const opened = await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const offerBody = (await readJson(projFile)).mainEvents.find((e) => e.eventId === opened.offerEventId).body;
    assert.equal((await deliverText(ws.mainHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 900 })).code, EXIT.OK);

    const longMultibyteName = '開'.repeat(80);
    assert.equal(Buffer.byteLength(longMultibyteName, 'utf8'), 240);
    const longRoleId = uid(3400);
    const longSessId = uid(3401);
    const e5Payload = {
      ...DEFAULT_MAIN_RECORD,
      project_rules: 'Always run node --test before merging.',
      user_questions: 'Confirm release schedule with user.',
      approvals: 'Approved for stage A rollout.',
      handoff_id: handoffId,
      seq: 1,
      project: proj.projectId,
      role: proj.main.roleId,
      predecessor: mainId,
      successor: succId,
      open_questions: [{ question: uid(901), excerpt: 'Should we keep legacy flag?' }],
      seats: [
        { role: seatA.roleId, name: seatA.name, session: seatA.sessionId },
        { role: seatB.roleId, name: seatB.name, session: seatB.sessionId },
        { role: longRoleId, name: longMultibyteName, session: longSessId },
      ],
    };
    const dataBody = buildMessage({
      typ: 'HANDOFF_DATA', eventId: uid(902), projectId: proj.projectId,
      from: mainId, target: succId, roleId: proj.main.roleId, name: proj.name,
      text: `handoff=${handoffId} seq=1\n\n${JSON.stringify(e5Payload)}`,
    }).body;

    const rData = await deliverText(ws.mainHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 910 });
    assert.equal(rData.code, EXIT.OK, `valid E5 HANDOFF_DATA must succeed: ${JSON.stringify(rData.err)} out=${JSON.stringify(rData.out)}`);
    assert.equal(extractReply(rData.posts().find((p) => p.path === msgsPath(mainId)).body.text).hdr.typ, 'ACK');

    const outText = rData.out.join('\n');
    for (const key of ['task', 'status', 'work_state_ref', 'evidence_ref', 'next_step', 'project_rules', 'user_questions', 'approvals']) {
      assert.equal(outText.includes(`${key}:`), true, `display missing ${key}: in:\n${outText}`);
    }
    assert.equal(outText.includes('Always run node --test before merging.'), true);
    assert.equal(outText.includes('Confirm release schedule with user.'), true);
    assert.equal(outText.includes('Approved for stage A rollout.'), true);
    assert.equal(
      outText.includes(`seat ${seatA.roleId.slice(0, 8).toLowerCase()} "${seatA.name}" session=${seatA.sessionId}`),
      true,
      `display missing SeatA seat line:\n${outText}`,
    );
    assert.equal(
      outText.includes(`seat ${seatB.roleId.slice(0, 8).toLowerCase()} "${seatB.name}" session=${seatB.sessionId}`),
      true,
      `display missing SeatB seat line:\n${outText}`,
    );
    assert.equal(
      outText.includes(`seat ${longRoleId.slice(0, 8).toLowerCase()} "${longMultibyteName}" session=${longSessId}`),
      true,
      `display missing 80-codepoint (240-byte) multibyte seat line:\n${outText}`,
    );
    const id8 = handoffId.slice(0, 8).toLowerCase();
    const expectedA8Line = `Check that you can reach work_state_ref, tell the user which user questions and approvals you take over, then run \`wsr handoff confirm ${id8}\`. The previous main stays responsible until the main switches.`;
    assert.equal(rData.out.some((l) => l.includes(expectedA8Line)), true, `missing exact A8 confirm line:\n${outText}`);
    assert.equal(outText.includes(`Check that you can reach work_state_ref, then run \`wsr handoff confirm ${id8}\``), false, 'must replace seat confirm line with A8 line');
  });

  // 2) Malformed E5 HANDOFF_DATA -> NACK UNASSIGNED (missing key, extra key, 201 seats, non-UUID session, invalid seats[].name)
  const badDataCases = [
    ['missing project_rules', (p) => { const c = { ...p }; delete c.project_rules; return c; }],
    ['extra key', (p) => ({ ...p, extra_key: 'bad' })],
    [
      '201 seats in seats',
      (p) => ({
        ...p,
        seats: Array.from({ length: 201 }, (_, i) => ({
          role: uid(3000 + i), name: `S${i}`, session: uid(4000 + i),
        })),
      }),
    ],
    [
      'non-UUID session in seats',
      (p) => ({ ...p, seats: [{ role: uid(3500), name: 'BadSeat', session: 'not-a-uuid' }] }),
    ],
    [
      '81 code points in seats[].name',
      (p) => ({ ...p, seats: [{ role: uid(3501), name: '開'.repeat(81), session: uid(3502) }] }),
    ],
    [
      'empty string in seats[].name',
      (p) => ({ ...p, seats: [{ role: uid(3503), name: '', session: uid(3504) }] }),
    ],
    [
      'control character in seats[].name',
      (p) => ({ ...p, seats: [{ role: uid(3505), name: 'Bad\u0007Seat', session: uid(3506) }] }),
    ],
    ['control character in project_rules', (p) => ({ ...p, project_rules: 'Rule\u0007bell' })],
  ];

  for (let i = 0; i < badDataCases.length; i += 1) {
    const [label, mutate] = badDataCases[i];
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(140 + i);
      const ctx = await setupProject(ws, { clock, seatCount: 1 });
      const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
      const opened = await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
      });
      const offerBody = (await readJson(projFile)).mainEvents.find((e) => e.eventId === opened.offerEventId).body;
      assert.equal((await deliverText(ws.mainHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 920 })).code, EXIT.OK);

      const basePayload = {
        ...DEFAULT_MAIN_RECORD,
        handoff_id: handoffId, seq: 1, project: proj.projectId, role: proj.main.roleId,
        predecessor: mainId, successor: succId, open_questions: [], seats: [],
      };
      const dataBody = buildMessage({
        typ: 'HANDOFF_DATA', eventId: uid(930 + i), projectId: proj.projectId,
        from: mainId, target: succId, roleId: proj.main.roleId, name: proj.name,
        text: `handoff=${handoffId} seq=1\n\n${JSON.stringify(mutate(basePayload))}`,
      }).body;

      const rBad = await deliverText(ws.mainHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 940 + i });
      assert.equal(rBad.code, EXIT.FAIL, `${label}: expected NACK exit 1`);
      const badRep = extractReply(rBad.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(badRep.hdr.typ, 'NACK', `${label}: expected NACK`);
      assert.equal(badRep.body, 'reason=UNASSIGNED', `${label}: expected UNASSIGNED, got ${badRep.body}`);
      assert.equal((await readJson(path.join(mainStateDir, 'sessions', `${succId}.json`))).handoff.phase, 'OFFER');
    });
  }

  // 3) project_rules to a seat reservation without art -> NACK UNASSIGNED (D2_KEYS stay strict)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const seatSuccId = uid(149);
    const seatHandoffId = uid(150);
    const ctx = await setupProject(ws, { clock, seatCount: 1, extraSessions: [{ id: seatSuccId, title: 'SeatSucc', computerId: COMP_SEAT }] });
    const { routes, proj, mainId, childAId } = ctx;
    const seatA = proj.slots[0];
    const until = new Date(clock.t + 50 * MIN).toISOString();

    const seatOffer = buildMessage({
      typ: 'HANDOFF', eventId: uid(960), projectId: proj.projectId, from: mainId,
      target: seatSuccId, roleId: seatA.roleId, name: proj.name,
      text: `project=${proj.name} mainHost=${COMP_MAIN} until=${until} handoff=${seatHandoffId} seq=1`,
    }).body;
    const rSeatOff = await deliverText(ws.childHome, ws.workDir, seatSuccId, seatOffer, { routes, clock, uuidStart: 965 });
    assert.equal(rSeatOff.code, EXIT.OK);
    const seatSessFile = path.join(ws.childHome, STATE_DIR_NAME, 'sessions', `${seatSuccId}.json`);
    assert.equal((await readJson(seatSessFile)).handoff.kind, undefined, 'seat reservation must have no art');

    const badSeatData = buildMessage({
      typ: 'HANDOFF_DATA', eventId: uid(961), projectId: proj.projectId, from: mainId,
      target: seatSuccId, roleId: seatA.roleId, name: proj.name,
      text: `handoff=${seatHandoffId} seq=1\n\n${JSON.stringify({
        ...makeD1FileData(),
        project_rules: 'Not allowed on seat reservation',
        handoff_id: seatHandoffId, seq: 1, project: proj.projectId, role: seatA.roleId,
        predecessor: childAId, successor: seatSuccId, open_questions: [],
      })}`,
    }).body;
    const rSeatData = await deliverText(ws.childHome, ws.workDir, seatSuccId, badSeatData, { routes, clock, uuidStart: 970 });
    assert.equal(rSeatData.code, EXIT.FAIL);
    const rep = extractReply(rSeatData.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(rep.hdr.typ, 'NACK');
    assert.equal(rep.body, 'reason=UNASSIGNED');
    assert.equal((await readJson(seatSessFile)).handoff.phase, 'OFFER');
  });
});

test('main handoff S5c: ACK on S main HANDOFF_OK deletes reservation without membership with exact Z0 line; lost ACK -> tick as M1 or K0 sends exact A8 takeover once, S ACK ends it (W2), S clears reservation silently and never prints no answer from the main', { timeout: CASE_MS }, async () => {
  // 1) ACK on S's main HANDOFF_OK -> reservation deleted, membership stays null, exact Z0 line
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(155);
    const okEvId = uid(156);
    const ctx = await setupProject(ws, { projectName: 'AlphaProj', clock, seatCount: 1 });
    const { routes, mainStateDir, proj, mainId, succId } = ctx;
    const atIso = new Date(clock.t).toISOString();
    const untilLive = new Date(clock.t + 50 * MIN).toISOString();

    const succSessFile = path.join(mainStateDir, 'sessions', `${succId}.json`);
    await writeJson(succSessFile, {
      formatVersion: FORMAT_VERSION,
      membership: null,
      ledger: {},
      handoff: {
        kind: 'main', handoffId, seq: 1, projectId: proj.projectId, roleId: proj.main.roleId,
        mainSessionId: mainId, mainHost: COMP_MAIN, projectName: proj.name,
        until: untilLive, phase: 'CONFIRMED', record: null, ok: [okEvId],
      },
    });
    const okMsg = buildMessage({
      typ: 'HANDOFF_OK', eventId: okEvId, projectId: proj.projectId, from: succId,
      target: mainId, roleId: proj.main.roleId, name: proj.name,
      text: `handoff=${handoffId} seq=1`,
    });
    await writeJson(path.join(mainStateDir, 'outbox', `${okEvId}.json`), {
      formatVersion: FORMAT_VERSION, eventId: okEvId, typ: 'HANDOFF_OK', kind: 'slot',
      projectId: proj.projectId, target: { sessionId: mainId, name: proj.name },
      header: okMsg.header, body: okMsg.body,
      createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });

    const ackFromM1 = buildReply({ typ: 'ACK', ref: okEvId, from: mainId, target: succId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, succId, ackFromM1, { routes, clock, uuidStart: 980 });
    assert.equal(rAck.code, EXIT.OK, JSON.stringify(rAck.err));
    const sessAfter = await readJson(succSessFile);
    assert.equal('handoff' in sessAfter, false, 'reservation must be deleted on ACK');
    assert.equal(sessAfter.membership, null, 'main successor must NOT get a child membership');
    assert.equal(
      rAck.out.some((l) => l.includes(`handoff: this session is now the main of project "${proj.name}"`)),
      true,
      `missing exact Z0 ACK line:\n${rAck.out.join('\n')}`,
    );
  });

  // 2) ACK lost — tested with tick as M1 AND with tick as K0 (child in the same home) (M16)
  for (const tickActor of ['M1', 'K0']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(160);
      const okEvId = uid(161);
      const ctx = await setupProject(ws, { projectName: 'LostAckProj', clock, seatCount: 0, includeLocalChildK0: true });
      const { routes, mainStateDir, projFile, proj, mainId, succId, k0Id } = ctx;
      const atIso = new Date(clock.t).toISOString();
      const untilLive = new Date(clock.t + 50 * MIN).toISOString();

      const { takeoverEventId } = await switchByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, at: atIso, status: 'CONFIRMED',
      });

      const succSessFile = path.join(mainStateDir, 'sessions', `${succId}.json`);
      await writeJson(succSessFile, {
        formatVersion: FORMAT_VERSION,
        membership: null,
        ledger: {},
        handoff: {
          kind: 'main', handoffId, seq: 1, projectId: proj.projectId, roleId: proj.main.roleId,
          mainSessionId: mainId, mainHost: COMP_MAIN, projectName: proj.name,
          until: untilLive, phase: 'CONFIRMED', record: null, ok: [okEvId],
        },
      });
      const okMsg = buildMessage({
        typ: 'HANDOFF_OK', eventId: okEvId, projectId: proj.projectId, from: succId,
        target: mainId, roleId: proj.main.roleId, name: proj.name,
        text: `handoff=${handoffId} seq=1`,
      });
      await writeJson(path.join(mainStateDir, 'outbox', `${okEvId}.json`), {
        formatVersion: FORMAT_VERSION, eventId: okEvId, typ: 'HANDOFF_OK', kind: 'slot',
        projectId: proj.projectId, target: { sessionId: mainId, name: proj.name },
        header: okMsg.header, body: okMsg.body,
        createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
        attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
        state: 'OPEN', endState: null, log: [],
      });

      // Tick runs as M1 or K0 -> sends exact A8 takeover MSG to S once (W9, M16)
      const actorId = tickActor === 'M1' ? mainId : k0Id;
      const eTick1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: actorId }, clock, uuidStart: 1000 });
      assertStateInTemp(ws.mainHome, ['tick'], eTick1.deps);
      await runCli(['tick'], eTick1.deps);
      const takePosts = eTick1.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG');
      assert.equal(takePosts.length, 1, `${tickActor}: tick must send takeover MSG to S exactly once (M16), got ${takePosts.length}`);
      const parsedTake = extractBodyText(takePosts[0].body.text);
      assert.equal(parsedTake.hdr.eventId, takeoverEventId);
      assert.equal(parsedTake.text, mainTakeoverText({ projectName: proj.name, handoffId }), `${tickActor}: takeover text must match A8 exactly`);

      // S receives takeover MSG -> ACKs M1; M1 receives ACK -> W2 ends takeover event
      const rSuccTake = await deliverText(ws.mainHome, ws.workDir, succId, takePosts[0].body.text, { routes, clock, uuidStart: 1010 });
      assert.equal(rSuccTake.code, EXIT.OK, JSON.stringify(rSuccTake.err));
      const takeAckPost = rSuccTake.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK');
      assert.ok(takeAckPost, `${tickActor}: S must ACK takeover MSG to M1`);
      const rM1TakeAck = await deliverText(ws.mainHome, ws.workDir, mainId, takeAckPost.body.text, { routes, clock, uuidStart: 1020 });
      assert.equal(rM1TakeAck.code, EXIT.OK, JSON.stringify(rM1TakeAck.err));
      assert.equal((await readJson(projFile)).mainEvents.find((e) => e.eventId === takeoverEventId).endState, 'CONFIRMED');

      // Second tick sends 0 more takeover messages
      const eTick2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: actorId }, clock, uuidStart: 1030 });
      await runCli(['tick'], eTick2.deps);
      assert.equal(eTick2.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG').length, 0);

      // Next command of S clears the completed reservation silently (no hint output)
      const eS1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 1040 });
      assert.equal(await runCli(['status'], eS1.deps), EXIT.OK, JSON.stringify(eS1.err));
      assert.equal('handoff' in (await readJson(succSessFile)), false, `${tickActor}: S command must delete completed reservation`);
      assert.equal(eS1.out.join('\n').includes('no answer from the main'), false);

      // Advance past HANDOFF_OK deadline -> S never prints "no answer from the main"
      clock.t = T0 + 70 * MIN;
      const eTickLate = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 1050 });
      await runCli(['tick'], eTickLate.deps);
      const eS2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 1060 });
      await runCli(['status'], eS2.deps);
      assert.equal([...eS2.out, ...eS2.err].join('\n').includes('no answer from the main'), false, `${tickActor}: S must never print no answer from the main after deadline`);
      assert.equal((await readJson(succSessFile)).membership, null);
    });
  }
});

// ===========================================================================
// S15: Main under the lock (W0)
// ===========================================================================

test('main handoff S15a: W0 lockMain refuses answer, project close, team release, team add (phase 1 & phase 2), handoff new <seat>, handoff abort --main, and model set after W1 between pre-check and lock -> NO_PROJECT (requireMain line), 0 writes and 0 POSTs after breakpoint (M11)', { timeout: CASE_MS }, async (t) => {
  if (!OS_LOCK) {
    t.skip('W0 lock breakpoint requires an OS lock');
    return;
  }

  const runW0Case = async ({
    label, seatCount = 1, setup, makeArgv, triggerOnLockNum = 1, waitForCheckReply = false,
  }) => {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const newTplSessId = uid(180);
      const newHandoffSuccId = uid(181);
      let checkReplySeen = false;
      const extraRoutes = {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newTplSessId, computerId: COMP_MAIN } },
        ...makeModelCheckRoutes(newTplSessId, { answerModelId: 'model-orch' }),
        ...makeModelCheckRoutes(newHandoffSuccId, { answerModelId: 'model-orch' }),
      };
      const ctx = await setupProject(ws, { clock, seatCount, extraRoutes });
      const { routes: baseRoutes, mainStateDir, proj, mainId, succId, childAId } = ctx;
      const routes = waitForCheckReply
        ? { ...baseRoutes, ...makeModelCheckRoutes(childAId, { answerModelId: 'model-alt', onCheckReply: () => { checkReplySeen = true; } }) }
        : baseRoutes;

      const extra = (await setup?.({ ...ctx, ws, routes, newHandoffSuccId })) ?? {};
      const argv = makeArgv({ ...ctx, ws, ...extra });

      const locksPath = path.join(mainStateDir, 'locks');
      let lockHits = 0;
      let fired = false;
      let hashAfterSwitch = null;
      let postsAtSwitch = 0;
      let renamesAtSwitch = 0;

      const e = makeEnv(ws.mainHome, {
        routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1200,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              lockHits += 1;
              const shouldFire = waitForCheckReply ? checkReplySeen : (lockHits === triggerOnLockNum);
              if (shouldFire) {
                fired = true;
                await switchByHand({
                  stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
                  handoffId: uid(190), at: new Date(clock.t).toISOString(), status: 'CONFIRMED',
                });
                hashAfterSwitch = await hashStateDirNoLocks(mainStateDir);
                postsAtSwitch = e.posts().length;
                renamesAtSwitch = e.renames.length;
              }
            }
            return orig(p, ...rest);
          },
        },
      });

      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(fired, true, `${label}: W0 breakpoint did not fire (code=${code}, err=${JSON.stringify(e.err)})`);
      assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7 NO_PROJECT (M11), got ${code}: err=${JSON.stringify(e.err)} out=${JSON.stringify(e.out)}`);
      assert.match(e.err.join('\n'), /^NO_PROJECT:/m, `${label}: stderr must start with NO_PROJECT:`);
      assert.equal(e.err.some((l) => l.includes(REQUIRE_MAIN_MSG)), true, `${label}: stderr must include requireMain line:\n${e.err.join('\n')}`);
      assert.equal(e.renames.length, renamesAtSwitch, `${label}: must write 0 files after breakpoint`);
      assert.deepEqual(await hashStateDirNoLocks(mainStateDir), hashAfterSwitch, `${label}: state dir must stay byte-identical after breakpoint`);
      assert.equal(e.posts().length, postsAtSwitch, `${label}: must send 0 POSTs after breakpoint`);
    });
  };

  // 1) wsr answer
  await runW0Case({
    label: 'wsr answer',
    setup: async ({ ws, routes, proj, mainId, childAId, clock, projFile }) => {
      const qEvId = uid(1210);
      const qBody = buildMessage({
        typ: 'QUESTION', eventId: qEvId, projectId: proj.projectId, from: childAId, target: mainId,
        roleId: proj.slots[0].roleId, name: proj.slots[0].name, text: 'W0 answer question',
      }).body;
      assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes, clock, uuidStart: 1215 })).code, EXIT.OK);
      const q = (await readJson(projFile)).questions.find((x) => x.eventId === qEvId);
      return { q8: q.questionId.slice(0, 8) };
    },
    makeArgv: ({ q8 }) => ['answer', q8, '--source', 'user', 'Answer after switch'],
  });

  // 2) wsr project close
  await runW0Case({
    label: 'wsr project close',
    seatCount: 0,
    makeArgv: () => ['project', 'close'],
  });

  // 3) wsr team release
  await runW0Case({
    label: 'wsr team release',
    makeArgv: () => ['team', 'release', 'SeatA'],
  });

  // 4) wsr team add (phase 1: before DRAFT lock)
  await runW0Case({
    label: 'wsr team add phase 1',
    triggerOnLockNum: 1,
    setup: async ({ ws }) => {
      const tf = path.join(ws.workDir, 'w0-add1.txt');
      await fsp.writeFile(tf, 'W0 add phase 1', 'utf8');
      return { tf };
    },
    makeArgv: ({ tf }) => ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', tf],
  });

  // 5) wsr team add (phase 2: after DRAFT lock, before STARTING/createWorkstream lock)
  await runW0Case({
    label: 'wsr team add phase 2',
    triggerOnLockNum: 2,
    setup: async ({ ws }) => {
      const tf = path.join(ws.workDir, 'w0-add2.txt');
      await fsp.writeFile(tf, 'W0 add phase 2', 'utf8');
      return { tf };
    },
    makeArgv: ({ tf }) => ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', tf],
  });

  // 6) wsr handoff new <seat> (with valid passcode request)
  await runW0Case({
    label: 'wsr handoff new <seat>',
    setup: async ({ ws, mainStateDir, proj }) => {
      const kw = await writeHandoffRequest({ stateDir: mainStateDir, projectId: proj.projectId, seat: proj.slots[0].roleId });
      const d1File = path.join(ws.workDir, 'w0-d1.json');
      await writeJson(d1File, makeD1FileData());
      return { kw, d1File };
    },
    makeArgv: ({ d1File, kw }) => ['handoff', 'new', 'SeatA', '--file', d1File, '--passcode', kw],
  });

  // 7) wsr handoff abort --main
  await runW0Case({
    label: 'wsr handoff abort --main',
    setup: async ({ mainStateDir, proj, succId, clock }) => {
      await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId: uid(1220), state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
      });
    },
    makeArgv: () => ['handoff', 'abort', '--main'],
  });

  // 8) wsr model set <seatSession> <model> --force (breakpoint before noteModelChange lock :1771)
  await runW0Case({
    label: 'wsr model set (noteModelChange)',
    waitForCheckReply: true,
    makeArgv: ({ childAId }) => ['model', 'set', childAId, 'model-alt', '--force'],
  });
});

test('main handoff S15b: W0 controls without W1 — answer, project close, team release, team add, handoff new <seat>, handoff abort --main, and model set all succeed normally when M1 stays main', { timeout: CASE_MS }, async () => {
  // 1) wsr answer + wsr model set + wsr handoff new <seat> + wsr handoff abort --main + wsr team release
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const newSeatId = uid(1300);
    const newSuccId = uid(1301);
    let createCount = 0;
    const ctx = await setupProject(ws, {
      clock,
      seatCount: 1,
      extraRoutes: {
        'POST /api/v0/sessions/workstreams': () => {
          createCount += 1;
          const sid = createCount === 1 ? newSeatId : newSuccId;
          return { status: 201, json: { sessionId: sid, computerId: COMP_MAIN } };
        },
        ...makeModelCheckRoutes(newSeatId, { answerModelId: 'model-orch' }),
        ...makeModelCheckRoutes(newSuccId, { answerModelId: 'model-orch' }),
      },
    });
    const { routes: baseRoutes, mainStateDir, projFile, proj, mainId, succId, childAId } = ctx;
    const routes = { ...baseRoutes, ...makeModelCheckRoutes(childAId, { answerModelId: 'model-alt' }) };

    // wsr answer control
    const qEvId = uid(1310);
    const qBody = buildMessage({
      typ: 'QUESTION', eventId: qEvId, projectId: proj.projectId, from: childAId, target: mainId,
      roleId: proj.slots[0].roleId, name: proj.slots[0].name, text: 'Control question',
    }).body;
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes, clock, uuidStart: 1315 })).code, EXIT.OK);
    const q = (await readJson(projFile)).questions.find((x) => x.eventId === qEvId);
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1320 });
    assert.equal(await runCli(['answer', q.questionId.slice(0, 8), '--source', 'user', 'Control answer'], eAns.deps), EXIT.PENDING);

    // wsr model set control (stores model-alt on SeatA)
    const eMod = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1330 });
    assert.equal(await runCli(['model', 'set', childAId, 'model-alt', '--force'], eMod.deps), EXIT.OK, JSON.stringify(eMod.err));
    assert.equal((await readJson(projFile)).slots[0].models.orchestrator, 'model-alt');

    // wsr team add control
    const tf = path.join(ws.workDir, 'ctrl-add.txt');
    await fsp.writeFile(tf, 'Control template work', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1340 });
    assert.equal(await runCli(['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', tf], eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));

    // wsr handoff new <seat> control
    const kw = await writeHandoffRequest({ stateDir: mainStateDir, projectId: proj.projectId, seat: proj.slots[0].roleId });
    const d1File = path.join(ws.workDir, 'ctrl-d1.json');
    await writeJson(d1File, makeD1FileData());
    const eHNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1350 });
    assert.equal(await runCli(['handoff', 'new', 'SeatA', '--file', d1File, '--passcode', kw, '--model', 'model-orch'], eHNew.deps), EXIT.PENDING, JSON.stringify(eHNew.err));
    // Abort seat handoff so team release can proceed
    const eAbSeat = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1355 });
    assert.equal(await runCli(['handoff', 'abort', 'SeatA'], eAbSeat.deps), EXIT.OK);

    // wsr handoff abort --main control
    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId: uid(1360), state: 'OFFER', at: new Date(clock.t).toISOString(), model: 'model-orch',
    });
    const eAbMain = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1365 });
    assert.equal(await runCli(['handoff', 'abort', '--main'], eAbMain.deps), EXIT.OK, JSON.stringify(eAbMain.err));

    // wsr team release control
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1370 });
    assert.equal(await runCli(['team', 'release', 'SeatA'], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
  });

  // 2) wsr project close control (0 seats)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProject(ws, { clock, seatCount: 0 });
    const { routes, projFile, mainId } = ctx;
    const eClose = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 1380 });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK, JSON.stringify(eClose.err));
    assert.equal((await readJson(projFile)).status, 'CLOSED');
  });
});
