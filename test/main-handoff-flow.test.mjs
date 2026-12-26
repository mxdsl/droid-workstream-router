import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeMainRecord } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import {
  makeFakeFetch,
  msgsPath,
  sessPath,
  uid,
} from '../test-helpers/session-api.mjs';
import { makeOrderedWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';

// Seam tests for main handoff — S12 (full end-to-end flow, done_when; M2, M3).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_REMOTE = 'comp-remote';
const ARCHIVE_ROOT_DIR = `.${'factory'}`;
const HELP_MODELS = 'Available Models:\n  model-orch (Orchestrator)\n  model-alt (Alt)\n';

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-flow-'));
  const mainHome = path.join(root, 'home-main');
  const homeA = path.join(root, 'home-a');
  const homeB = path.join(root, 'home-b');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(homeA, { recursive: true }),
    fsp.mkdir(homeB, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, homeA, homeB, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100,
  fsOverrides = {}, projMainTrace = null,
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(stateDir, mergedOverrides, projMainTrace);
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
    execFile: async () => ({ stdout: HELP_MODELS, stderr: '' }),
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
    calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function makeModelCheckRoutes(targetId, answerModelId = 'model-orch') {
  let checkText = null;
  return {
    [`PATCH ${sessPath(targetId)}`]: { status: 200, json: { ok: true } },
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
        msgs.push({ role: 'assistant', seq: 2, modelId: answerModelId, text: 'ok' });
      }
      return { status: 200, json: { messages: msgs, pagination: { hasMore: false, nextCursor: null } } };
    },
  };
}

function makeFlowRoutes({ mainId, succId, k0Id, childAId, childBId, projectName, archivedM1 = () => false }) {
  const allSessions = [
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    { id: k0Id, title: 'ChildK0', computerId: COMP_MAIN },
    { id: childAId, title: 'ChildA', computerId: COMP_MAIN },
    { id: childBId, title: 'ChildB', computerId: COMP_REMOTE },
  ];
  const routes = {
    'GET /api/v0/computers': {
      status: 200,
      json: { computers: [{ computerId: COMP_MAIN }, { computerId: COMP_REMOTE }] },
    },
    'GET /api/v0/sessions/workstreams/home': () => ({
      status: 200,
      json: {
        workstreams: allSessions
          .filter((s) => !(s.id === mainId && archivedM1()))
          .map((s) => ({
            sessionId: s.id, title: s.title, access: 'owner', status: 'idle', computerId: s.computerId,
          })),
        pagination: { hasMore: false, nextCursor: null },
      },
    }),
    'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
    'POST /api/v0/sessions/workstreams': (rec) => ({
      status: 201,
      json: { sessionId: succId, computerId: rec.body?.computerId ?? COMP_MAIN, title: rec.body?.title ?? `${projectName} main` },
    }),
    ...makeModelCheckRoutes(succId, 'model-orch'),
  };
  for (const s of allSessions) {
    if (s.id === mainId) {
      routes[`GET ${sessPath(mainId)}`] = () => (archivedM1()
        ? { status: 404, json: { error: 'gone' } }
        : { status: 200, json: { sessionId: mainId, title: projectName, computerId: COMP_MAIN, status: 'idle' } });
      routes[`POST ${msgsPath(mainId)}`] = { status: 200, json: { ok: true } };
      routes[`GET ${msgsPath(mainId)}`] = { status: 200, json: { messages: [] } };
      continue;
    }
    routes[`GET ${sessPath(s.id)}`] = {
      status: 200,
      json: { sessionId: s.id, title: s.title, computerId: s.computerId, status: 'idle' },
    };
    if (s.id !== succId) {
      routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
      routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [] } };
    }
  }
  return routes;
}

function extractMessageText(rawBody) {
  const norm = String(rawBody ?? '').replace(/\r\n/g, '\n');
  const parts = norm.split('\n\n');
  assert.ok(parts.length >= 3, `expected header + sender + body, got: ${norm}`);
  return parts.slice(2).join('\n\n');
}

async function writeLocalArchiveEvidence(homeDir, sessionId, archivedAtIso) {
  const file = path.join(homeDir, ARCHIVE_ROOT_DIR, 'sessions', 'proj-demo', `${sessionId}.settings.json`);
  await writeJson(file, { sessionId, archivedAt: archivedAtIso });
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, projMainTrace = null } = {}) {
  const msgFile = path.join(workDir, `flow-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, projMainTrace });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

async function setupThreeChildProject(ws, { clock, projMainTrace, projectName = 'FlowProj' }) {
  const mainId = uid(1), succId = uid(2), k0Id = uid(3), childAId = uid(4), childBId = uid(5);
  let m1Deleted = false;
  const routes = makeFlowRoutes({
    mainId, succId, k0Id, childAId, childBId, projectName, archivedM1: () => m1Deleted,
  });
  routes[`DELETE ${sessPath(mainId)}`] = () => { m1Deleted = true; return { status: 200, json: { ok: true } }; };

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100, projMainTrace });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  const children = [
    { id: k0Id, home: ws.mainHome, label: 'K0' },
    { id: childAId, home: ws.homeA, label: 'A' },
    { id: childBId, home: ws.homeB, label: 'B' },
  ];

  for (let i = 0; i < children.length; i += 1) {
    const ch = children[i];
    const tf = path.join(ws.workDir, `flow-task-${ch.label}-${++msgSeq}.txt`);
    await fsp.writeFile(tf, `Task for ${ch.label}`, 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 + i * 40, projMainTrace });
    assert.equal(await runCli(['team', 'add', '--existing', ch.id, '--model', 'unchanged', '--text-file', tf], eAdd.deps), EXIT.OK);
    const assignPost = eAdd.posts().find((p) => p.path === msgsPath(ch.id) && headerOf(p.body.text)?.typ === 'ASSIGN');
    assert.ok(assignPost);
    const rA = await deliverText(ch.home, ws.workDir, ch.id, assignPost.body.text, { routes, clock, uuidStart: 130 + i * 40, projMainTrace });
    assert.equal(rA.code, EXIT.OK);
    const sharedHome = ch.home === ws.mainHome;
    const ackA = rA.posts().find((p) => p.path === msgsPath(mainId));
    if (sharedHome) {
      assert.deepEqual(rA.posts(), [], 'shared state folder: no receipt is posted');
    } else {
      assert.ok(ackA);
      assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, ackA.body.text, { routes, clock, uuidStart: 140 + i * 40, projMainTrace })).code, EXIT.OK);
    }

    // Deliver and ACK initial WORK immediately before adding the next child
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 145 + i * 40, projMainTrace });
    await runCli(['tick'], eTick.deps);
    const wp = eTick.posts().find((p) => p.path === msgsPath(ch.id) && headerOf(p.body.text)?.typ === 'WORK');
    if (sharedHome) {
      assert.equal(wp, undefined, 'shared state folder: WORK needs no message of its own');
      const { data } = await readSingleProject(eStart.stateDir);
      const seat = data.slots.find((s) => s.sessionId === ch.id);
      assert.equal(seat.state, 'ACTIVE');
      assert.deepEqual(seat.events.filter((e) => e.typ === 'WORK').map((e) => e.endState), ['CONFIRMED']);
    } else {
      assert.ok(wp);
      const rw = await deliverText(ch.home, ws.workDir, ch.id, wp.body.text, { routes, clock, uuidStart: 150 + i * 40, projMainTrace });
      assert.equal(rw.code, EXIT.OK);
      const aw = rw.posts().find((p) => p.path === msgsPath(mainId));
      assert.ok(aw);
      assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, aw.body.text, { routes, clock, uuidStart: 155 + i * 40, projMainTrace })).code, EXIT.OK);
    }
  }

  const mainStateDir = eStart.stateDir;
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  return {
    mainId, succId, k0Id, childAId, childBId, projectName, routes,
    mainStateDir, projFile, proj, isM1Deleted: () => m1Deleted,
  };
}

// ===========================================================================
// S12: End-to-end flow (done_when; M2, M3)
// ===========================================================================

test('main handoff S12a: end-to-end real CLI flow (M1+S+K0 shared home, A own home, B remote host): start -> handoff new --main -> confirm -> switch -> A/B/K0 questions & answers -> completion -> archive-self (M2, M3)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const projMainTrace = [];
    const ctx = await setupThreeChildProject(ws, { clock, projMainTrace });
    const { mainId, succId, k0Id, childAId, childBId, projectName, routes, projFile, isM1Deleted } = ctx;

    // Before switch: wsr questions succeeds only in M1, fails NO_PROJECT in S
    const eQPreM1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300, projMainTrace });
    assert.equal(await runCli(['questions'], eQPreM1.deps), EXIT.OK);
    const eQPreS = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 305, projMainTrace });
    assert.equal(await runCli(['questions'], eQPreS.deps), EXIT.REJECTED);
    assert.equal(eQPreS.err.some((l) => l.startsWith('NO_PROJECT:')), true);

    // M1 writes A7 record and runs wsr handoff new --main
    const recFile = path.join(ws.workDir, 's12a-record.json');
    await writeMainRecord(recFile);
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320, projMainTrace });
    assertStateInTemp(ws.mainHome, ['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps);
    const newCode = await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps);
    assert.equal(newCode, EXIT.PENDING, `handoff new --main: out=${JSON.stringify(eNew.out)} err=${JSON.stringify(eNew.err)}`);

    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    assert.ok(offerPost, 'handoff new --main must POST HANDOFF to S');

    // Deliver HANDOFF to S -> S ACKs M1 -> M1 sends HANDOFF_DATA to S
    const rOfferS = await deliverText(ws.mainHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 340, projMainTrace });
    assert.equal(rOfferS.code, EXIT.OK);
    const offerAck = rOfferS.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(offerAck);

    const rOfferAckM1 = await deliverText(ws.mainHome, ws.workDir, mainId, offerAck.body.text, { routes, clock, uuidStart: 350, projMainTrace });
    assert.equal(rOfferAckM1.code, EXIT.OK);
    const dataPost = rOfferAckM1.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.ok(dataPost, 'M1 must POST HANDOFF_DATA after offer ACK');

    // Deliver HANDOFF_DATA to S -> S ACKs M1 -> M1 MUST STILL BE MAIN before confirm (M2!)
    const rDataS = await deliverText(ws.mainHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 360, projMainTrace });
    assert.equal(rDataS.code, EXIT.OK);
    const dataAck = rDataS.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(dataAck);
    const rDataAckM1 = await deliverText(ws.mainHome, ws.workDir, mainId, dataAck.body.text, { routes, clock, uuidStart: 370, projMainTrace });
    assert.equal(rDataAckM1.code, EXIT.OK);
    assert.equal((await readJson(projFile)).main.sessionId, mainId, 'main must NOT switch on HANDOFF_DATA ACK before confirm (M2)');

    const pPreConfirm = await readJson(projFile);
    const mainH = pPreConfirm.handoffs.find((h) => h.kind === 'main');
    assert.ok(mainH);
    const handoffId = mainH.handoffId;

    // S runs wsr handoff confirm <id8> -> HANDOFF_OK to M1 -> M1 switches to S
    const eConf = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 380, projMainTrace });
    assertStateInTemp(ws.mainHome, ['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps);
    assert.equal(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), EXIT.PENDING);
    const okPost = eConf.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'HANDOFF_OK');
    assert.ok(okPost);

    const rSwitch = await deliverText(ws.mainHome, ws.workDir, mainId, okPost.body.text, { routes, clock, uuidStart: 400, projMainTrace });
    assert.equal(rSwitch.code, EXIT.OK, `switch on HANDOFF_OK: ${JSON.stringify(rSwitch.err)}`);

    // Verify MAIN_SWITCH to K0, A, B, ACK to S, and takeover MSG to S
    const mwK0 = rSwitch.posts().find((p) => p.path === msgsPath(k0Id) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    const mwA = rSwitch.posts().find((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    const mwB = rSwitch.posts().find((p) => p.path === msgsPath(childBId) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    const okAck = rSwitch.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'ACK');
    const takeoverPost = rSwitch.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG');
    assert.ok(mwK0 && mwA && mwB, 'switch must POST MAIN_SWITCH to K0, A, and B');
    assert.ok(okAck && takeoverPost, 'switch must POST ACK and takeover MSG to S');

    // Deliver ACK and takeover MSG to S (and takeover ACK back to M1 via W2)
    await deliverText(ws.mainHome, ws.workDir, succId, okAck.body.text, { routes, clock, uuidStart: 420, projMainTrace });
    const rTakeS = await deliverText(ws.mainHome, ws.workDir, succId, takeoverPost.body.text, { routes, clock, uuidStart: 425, projMainTrace });
    const takeAck = rTakeS.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(takeAck);
    await deliverText(ws.mainHome, ws.workDir, mainId, takeAck.body.text, { routes, clock, uuidStart: 430, projMainTrace });

    // After switch: wsr questions fails NO_PROJECT in M1 and succeeds in S
    const eQPostM1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440, projMainTrace });
    assert.equal(await runCli(['questions'], eQPostM1.deps), EXIT.REJECTED);
    assert.equal(eQPostM1.err.some((l) => l.startsWith('NO_PROJECT:')), true);
    const eQPostS = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 445, projMainTrace });
    assert.equal(await runCli(['questions'], eQPostS.deps), EXIT.OK);

    // 1) Child A confirms MAIN_SWITCH at once
    const rMwA = await deliverText(ws.homeA, ws.workDir, childAId, mwA.body.text, { routes, clock, uuidStart: 460 });
    assert.equal(rMwA.code, EXIT.OK);
    const ackMwA = rMwA.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ackMwA);
    await deliverText(ws.mainHome, ws.workDir, succId, ackMwA.body.text, { routes, clock, uuidStart: 465, projMainTrace });

    // 2) Child B asks BEFORE its switch -> lands at M1 (W4, M3), forwarded to S, answer held until B confirms
    const eQB = makeEnv(ws.homeB, { routes, env: { FACTORY_SESSION_ID: childBId }, clock, uuidStart: 480 });
    assert.equal(await runCli(['question', 'Remote host config?'], eQB.deps), EXIT.PENDING);
    const qBPost = eQB.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'QUESTION');
    assert.ok(qBPost, 'unswitched B must POST question to M1');

    const rQBM1 = await deliverText(ws.mainHome, ws.workDir, mainId, qBPost.body.text, { routes, clock, uuidStart: 490, projMainTrace });
    assert.equal(rQBM1.code, EXIT.OK, 'M1 must accept B question via W4 (M3)');
    const qBAck = rQBM1.posts().find((p) => p.path === msgsPath(childBId) && headerOf(p.body.text)?.typ === 'ACK');
    const qBFwd = rQBM1.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG');
    assert.ok(qBAck && qBFwd);
    await deliverText(ws.homeB, ws.workDir, childBId, qBAck.body.text, { routes, clock, uuidStart: 495 });
    const rFwdS = await deliverText(ws.mainHome, ws.workDir, succId, qBFwd.body.text, { routes, clock, uuidStart: 500, projMainTrace });
    const fwdAck = rFwdS.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(fwdAck);
    await deliverText(ws.mainHome, ws.workDir, mainId, fwdAck.body.text, { routes, clock, uuidStart: 505, projMainTrace });

    // S answers B's question -> held by W3 until B confirms
    const qBEntry = (await readJson(projFile)).questions.find((q) => q.sessionId === childBId);
    assert.ok(qBEntry);
    const eAnsB = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 510, projMainTrace });
    assert.equal(await runCli(['answer', qBEntry.questionId.slice(0, 8), '--source', 'user', 'Use remote profile'], eAnsB.deps), EXIT.PENDING);
    assert.equal(eAnsB.posts().filter((p) => p.path === msgsPath(childBId)).length, 0, 'answer to B must wait until B confirms');

    // Now B confirms MAIN_SWITCH -> tick delivers B's answer once
    const rMwB = await deliverText(ws.homeB, ws.workDir, childBId, mwB.body.text, { routes, clock, uuidStart: 520 });
    assert.equal(rMwB.code, EXIT.OK);
    const ackMwB = rMwB.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ackMwB);
    await deliverText(ws.mainHome, ws.workDir, succId, ackMwB.body.text, { routes, clock, uuidStart: 525, projMainTrace });

    const eTickB = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 530, projMainTrace });
    await runCli(['tick'], eTickB.deps);
    const ansBPosts = eTickB.posts().filter((p) => p.path === msgsPath(childBId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansBPosts.length, 1, 'B answer must go out once after B confirms');
    const rAnsB = await deliverText(ws.homeB, ws.workDir, childBId, ansBPosts[0].body.text, { routes, clock, uuidStart: 535 });
    assert.equal(rAnsB.code, EXIT.OK);
    const ansBAck = rAnsB.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ansBAck);
    await deliverText(ws.mainHome, ws.workDir, succId, ansBAck.body.text, { routes, clock, uuidStart: 540, projMainTrace });

    // 3) Child K0 (in shared mainHome) confirms MAIN_SWITCH, then asks AFTER switch -> straight to S
    const rMwK0 = await deliverText(ws.mainHome, ws.workDir, k0Id, mwK0.body.text, { routes, clock, uuidStart: 550, projMainTrace });
    assert.equal(rMwK0.code, EXIT.OK);
    const ackMwK0 = rMwK0.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ackMwK0);
    const rAckMwK0 = await deliverText(ws.mainHome, ws.workDir, succId, ackMwK0.body.text, { routes, clock, uuidStart: 555, projMainTrace });
    assert.equal(rAckMwK0.code, EXIT.OK);

    const eQK0 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: k0Id }, clock, uuidStart: 560, projMainTrace });
    assert.equal(await runCli(['question', 'Shared home status?'], eQK0.deps), EXIT.PENDING);
    const qK0Post = eQK0.posts().find((p) => headerOf(p.body.text)?.typ === 'QUESTION');
    assert.ok(qK0Post);
    assert.equal(qK0Post.path, msgsPath(succId), 'post-switch K0 question must go straight to S');
    const rQK0S = await deliverText(ws.mainHome, ws.workDir, succId, qK0Post.body.text, { routes, clock, uuidStart: 565, projMainTrace });
    assert.equal(rQK0S.posts().some((p) => p.path === msgsPath(k0Id)), false, 'shared state folder: no receipt for the question');
    const qK0Record = await readJson(pathMod(process.platform).join(ctx.mainStateDir, 'outbox', `${headerOf(qK0Post.body.text).eventId}.json`));
    assert.equal(qK0Record.endState, 'CONFIRMED');

    const qK0Entry = (await readJson(projFile)).questions.find((q) => q.sessionId === k0Id);
    assert.ok(qK0Entry);
    const eAnsK0 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 575, projMainTrace });
    await runCli(['answer', qK0Entry.questionId.slice(0, 8), '--source', 'user', 'All clear'], eAnsK0.deps);
    const ansK0Post = eAnsK0.posts().find((p) => p.path === msgsPath(k0Id) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.ok(ansK0Post, 'answer to confirmed K0 must be sent immediately');
    const rAnsK0 = await deliverText(ws.mainHome, ws.workDir, k0Id, ansK0Post.body.text, { routes, clock, uuidStart: 580, projMainTrace });
    assert.equal(rAnsK0.code, EXIT.OK);

    // 4) Completion message (A10) reached/sent to M1 -> M1 archives itself
    const eTickComp = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 590, projMainTrace });
    await runCli(['tick'], eTickComp.deps);
    const pDone = await readJson(projFile);
    const hDone = pDone.handoffs.find((h) => h.handoffId === handoffId);
    assert.ok(hDone.completedAt, 'completedAt must be set once all seats confirmed and M1 events finished');
    const compEv = pDone.mainEvents.find((e) => e.typ === 'MSG' && e.target?.sessionId === mainId);
    assert.ok(compEv, 'completion MSG to M1 must exist in p.mainEvents');
    assert.equal(
      extractMessageText(compEv.body),
      `project=${projectName}\nmain_switch=${handoffId} completed\n\nThe main change is complete. Run \`wsr archive-self\` and show its output to the user.`,
    );

    const eArch = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600, projMainTrace });
    assertStateInTemp(ws.mainHome, ['archive-self'], eArch.deps);
    assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK, JSON.stringify(eArch.err));
    assert.equal(isM1Deleted(), true);

    // 5) Project file changed main.sessionId from M1 to S EXACTLY ONCE across the whole run
    assert.ok(projMainTrace.length >= 2);
    assert.equal(projMainTrace[0], mainId);
    assert.equal(projMainTrace.at(-1), succId);
    let transitions = 0;
    for (let i = 1; i < projMainTrace.length; i += 1) {
      if (projMainTrace[i] !== projMainTrace[i - 1]) {
        assert.equal(projMainTrace[i - 1], mainId);
        assert.equal(projMainTrace[i], succId);
        transitions += 1;
      }
    }
    assert.equal(transitions, 1, `project file main.sessionId must transition M1 -> S exactly once, got ${transitions}`);
  });
});

test('main handoff S12b: end-to-end W6 tail — tick reports M1 archived to S [stage-2]', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupThreeChildProject(ws, { clock, projMainTrace: [] });
    const { mainId, succId, k0Id, childAId, childBId, routes, projFile } = ctx;

    // Run real CLI switch -> confirm -> all 3 children confirm -> completion -> archive-self
    const recFile = path.join(ws.workDir, 's12b-record.json');
    await writeMainRecord(recFile);
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps), EXIT.PENDING);
    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    assert.ok(offerPost);

    const rOfferS = await deliverText(ws.mainHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 320 });
    const rOfferAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOfferS.posts().find((p) => p.path === msgsPath(mainId)).body.text, { routes, clock, uuidStart: 330 });
    const dataPost = rOfferAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    const rDataS = await deliverText(ws.mainHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 340 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rDataS.posts().find((p) => p.path === msgsPath(mainId)).body.text, { routes, clock, uuidStart: 350 });

    const handoffId = (await readJson(projFile)).handoffs.find((h) => h.kind === 'main').handoffId;
    const eConf = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), EXIT.PENDING);
    const rSwitch = await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text, { routes, clock, uuidStart: 380 });
    assert.equal(rSwitch.code, EXIT.OK);

    // Confirm takeover and all three MAIN_SWITCH
    const rTakeS = await deliverText(ws.mainHome, ws.workDir, succId, rSwitch.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG').body.text, { routes, clock, uuidStart: 390 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rTakeS.posts().find((p) => p.path === msgsPath(mainId)).body.text, { routes, clock, uuidStart: 395 });
    for (const [cid, home] of [[k0Id, ws.mainHome], [childAId, ws.homeA], [childBId, ws.homeB]]) {
      const mw = rSwitch.posts().find((p) => p.path === msgsPath(cid) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
      const rMw = await deliverText(home, ws.workDir, cid, mw.body.text, { routes, clock, uuidStart: 410 });
      await deliverText(ws.mainHome, ws.workDir, succId, rMw.posts().find((p) => p.path === msgsPath(succId)).body.text, { routes, clock, uuidStart: 420 });
    }

    // Archive M1 and write local archive evidence
    const eArch = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK);
    await writeLocalArchiveEvidence(ws.mainHome, mainId, new Date(clock.t).toISOString());

    // Advance 10 min -> tick runs W6 -> S status reports archived once
    clock.t += 10 * MIN;
    const eTickW6 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 470 });
    await runCli(['tick'], eTickW6.deps);

    const eS = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 480 });
    await runCli(['status'], eS.deps);
    const expectedLine = `handoff ${handoffId.slice(0, 8).toLowerCase()}: predecessor ${mainId.slice(0, 8).toLowerCase()} archived`;
    assert.equal(eS.out.filter((l) => l === expectedLine).length, 1, `expected "${expectedLine}" in S, got ${JSON.stringify(eS.out)}`);
  });
});

test('main handoff S12c: counter-run without confirm -> M1 stays main, zero MAIN_SWITCH, questions go to M1, then abort --main', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupThreeChildProject(ws, { clock, projMainTrace: [] });
    const { mainId, succId, childAId, routes, projFile } = ctx;

    const recFile = path.join(ws.workDir, 's12c-record.json');
    await writeMainRecord(recFile);
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps), EXIT.PENDING);
    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    assert.ok(offerPost);

    const rOfferS = await deliverText(ws.mainHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 320 });
    const rOfferAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOfferS.posts().find((p) => p.path === msgsPath(mainId)).body.text, { routes, clock, uuidStart: 330 });
    const dataPost = rOfferAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    const rDataS = await deliverText(ws.mainHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 340 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rDataS.posts().find((p) => p.path === msgsPath(mainId)).body.text, { routes, clock, uuidStart: 350 });

    // S does NOT run confirm -> M1 stays main, zero MAIN_SWITCH, questions still go to M1
    const pMid = await readJson(projFile);
    assert.equal(pMid.main.sessionId, mainId);
    assert.equal(pMid.slots.flatMap((s) => s.events).filter((e) => e.typ === 'MAIN_SWITCH').length, 0);

    const eQA = makeEnv(ws.homeA, { routes, env: { FACTORY_SESSION_ID: childAId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['question', 'Still talking to M1?'], eQA.deps), EXIT.PENDING);
    const qAPost = eQA.posts().find((p) => headerOf(p.body.text)?.typ === 'QUESTION');
    assert.equal(qAPost.path, msgsPath(mainId));
    const rQAM1 = await deliverText(ws.mainHome, ws.workDir, mainId, qAPost.body.text, { routes, clock, uuidStart: 370 });
    assert.equal(rQAM1.code, EXIT.OK);
    assert.equal(rQAM1.posts().some((p) => p.path === msgsPath(succId)), false, 'M1 must not forward while still main');

    // M1 aborts the open main handoff -> DISCARDED(ABORTED), 0 HTTP
    const eAb = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 390 });
    assertStateInTemp(ws.mainHome, ['handoff', 'abort', '--main'], eAb.deps);
    assert.equal(await runCli(['handoff', 'abort', '--main'], eAb.deps), EXIT.OK);
    assert.equal(eAb.calls.length, 0);

    const pAb = await readJson(projFile);
    assert.equal(pAb.main.sessionId, mainId);
    const h = pAb.handoffs.find((x) => x.kind === 'main');
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'ABORTED');
  });
});
