import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { switchByHand } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { isInsideDir } from '../test-helpers/state-paths.mjs';
import {
  makeFakeFetch,
  makeSessionRoutes,
  msgsPath,
  sessPath,
  uid,
} from '../test-helpers/session-api.mjs';
import { extractReply } from '../test-helpers/message-text.mjs';
import { makeOrderedWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';

// Seam tests for main handoff — S7 (questions during the switch: W3, W4, Z2, W9; M3, M4, M14).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_CHILD = 'comp-child';

const CLI_URL = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
const STATE_URL = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

function assertStateInTemp(tmp, argv, deps) {
  const resolved = resolveStateDir(argv, deps);
  assert.equal(
    isInsideDir(resolved, tmp),
    true,
    `resolved state dir ${resolved} must lie inside temp dir ${tmp}`,
  );
  return resolved;
}

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-q-'));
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

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100, fsOverrides = {},
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFs = makeRecordingFs(stateDir, fsOverrides);
  const recFetch = makeFakeFetch(routes);
  const out = [];
  const err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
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
    orderedWrites: recFs.orderedWrites,
    calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function extractMessageText(rawBody) {
  const norm = String(rawBody ?? '').replace(/\r\n/g, '\n');
  const parts = norm.split('\n\n');
  assert.ok(parts.length >= 3, `expected header + sender + body, got: ${norm}`);
  return parts.slice(2).join('\n\n');
}

function expectedA11Text({ projectName, eventId, questionId8, slot8, childName, text }) {
  return [
    `project=${projectName}`,
    `question_event=${eventId} question=${questionId8} seat=${slot8}`,
    '',
    `A question from "${childName}" reached the previous main after the switch. It is stored in this project. Answer it with \`wsr questions\` and \`wsr answer\`:`,
    '',
    text,
  ].join('\n');
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `q-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

// Mark the switchByHand MAIN_SWITCH attempted and takeover MSG confirmed so unrelated ticks
// do not emit extra POSTs while testing question/answer delivery.
async function markSwitchSentAndTakeoverAcked(projFile, atIso) {
  const p = await readJson(projFile);
  const atMs = Date.parse(atIso);
  for (const s of p.slots ?? []) {
    for (const ev of s.events ?? []) {
      if (ev.typ === 'MAIN_SWITCH' && !ev.endState) {
        ev.state = 'OPEN';
        ev.firstAttemptAt = atIso;
        ev.deadlineAt = new Date(atMs + 60 * MIN).toISOString();
        ev.attempts = [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
      }
    }
  }
  for (const ev of p.mainEvents ?? []) {
    if (ev.typ === 'MSG' && !ev.endState) {
      ev.state = 'DONE';
      ev.endState = 'CONFIRMED';
      ev.firstAttemptAt = atIso;
      ev.deadlineAt = new Date(atMs + 60 * MIN).toISOString();
      ev.attempts = [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
      ev.log = [{ at: atIso, typ: 'ACK', reason: null }];
    }
  }
  await writeJson(projFile, p);
}

async function setupProjectWithChild(ws, { projectName = 'QProj', clock = { t: T0 } } = {}) {
  const mainId = uid(1), succId = uid(2), childId = uid(3);
  const routes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    { id: childId, title: 'ChildK', computerId: COMP_CHILD },
  ]);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  const tf = path.join(ws.workDir, `task-${++msgSeq}.txt`);
  await fsp.writeFile(tf, 'Child work', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', tf], eAdd.deps), EXIT.OK);
  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  assert.ok(assignPost);

  const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 140 });
  assert.equal(rAssign.code, EXIT.OK);
  const assignAck = rAssign.posts().find((p) => p.path === msgsPath(mainId));
  assert.ok(assignAck);

  const rAckMain = await deliverText(ws.mainHome, ws.workDir, mainId, assignAck.body.text, { routes, clock, uuidStart: 160 });
  assert.equal(rAckMain.code, EXIT.OK);

  // Send and ACK initial WORK so K is cleanly ACTIVE with no pending WORK event
  const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 170 });
  await runCli(['tick'], eTick.deps);
  const workPost = eTick.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'WORK');
  assert.ok(workPost);
  const rWork = await deliverText(ws.childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: 180 });
  assert.equal(rWork.code, EXIT.OK);
  const workAck = rWork.posts().find((p) => p.path === msgsPath(mainId));
  assert.ok(workAck);
  const rWorkAckMain = await deliverText(ws.mainHome, ws.workDir, mainId, workAck.body.text, { routes, clock, uuidStart: 190 });
  assert.equal(rWorkAckMain.code, EXIT.OK);

  const mainStateDir = eStart.stateDir;
  const childStateDir = rAssign.stateDir;
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  return {
    mainId, succId, childId, projectName, routes,
    mainStateDir, childStateDir, projFile, proj, seat: proj.slots[0],
  };
}

async function childAskQuestion(ws, { childId, routes, clock, text, uuidStart = 220 }) {
  const eQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart });
  assertStateInTemp(ws.childHome, ['question', text], eQ.deps);
  const code = await runCli(['question', text], eQ.deps);
  assert.equal(code, EXIT.PENDING, `wsr question: ${JSON.stringify(eQ.err)}`);
  const qPost = eQ.posts().find((p) => headerOf(p.body.text)?.typ === 'QUESTION');
  assert.ok(qPost, 'wsr question must POST QUESTION');
  return { qEvId: headerOf(qPost.body.text).eventId, qBody: qPost.body.text, targetPath: qPost.path, env: eQ };
}

async function spawnChildScript(script, envVars) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...envVars },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// Child process crashes right after the project rename that stores the question and planned forwarding MSG.
const CRASH_AFTER_W4_WRITE_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCli } from ${JSON.stringify(CLI_URL)};
import { STATE_DIR_NAME, resolveStateDir } from ${JSON.stringify(STATE_URL)};

const homeDir = process.env.WSR_HOME;
const rootDir = process.env.WSR_ROOT;
const mainId = process.env.WSR_MAIN_ID;
const succId = process.env.WSR_SUCC_ID;
const qEvId = process.env.WSR_Q_EV_ID;
const nowMs = Number(process.env.WSR_NOW);
const argv = JSON.parse(process.env.WSR_ARGV);
const stateDir = path.join(homeDir, STATE_DIR_NAME);
const isWin = process.platform === 'win32';
const norm = (p) => (isWin ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));

let seq = 900;
const uid = (n) => [String(n).padStart(8, '0'), '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const wrapped = {};
for (const name of Object.keys(fsp)) {
  if (typeof fsp[name] !== 'function') continue;
  wrapped[name] = async (...args) => {
    if (name === 'rename' && args.length >= 2) {
      const dst = norm(args[1]);
      const projDir = norm(path.join(stateDir, 'projects'));
      if (dst.startsWith(projDir + path.sep) && dst.endsWith('.json')) {
        const snap = JSON.parse(await fsp.readFile(String(args[0]), 'utf8'));
        const res = await fsp.rename(...args);
        const hasQ = (snap.questions ?? []).some((q) => q.eventId === qEvId);
        const hasFwd = (snap.mainEvents ?? []).some(
          (e) => e.typ === 'MSG' && e.target?.sessionId === succId && !e.endState && e.state === 'PLANNED' && (e.attempts?.length ?? 0) === 0,
        );
        if (hasQ && hasFwd) process.exit(9);
        return res;
      }
    }
    return fsp[name](...args);
  };
}

const deps = {
  os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
  fs: wrapped,
  platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId },
  fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true}', json: async () => ({ ok: true }) }),
  sleep: async () => {},
  now: () => new Date(nowMs),
  randomUUID: () => uid(++seq),
  out: (l) => process.stdout.write(l + '\\n'),
  err: (l) => process.stderr.write(l + '\\n'),
};
const resolved = resolveStateDir(argv, deps);
if (!norm(resolved).startsWith(norm(rootDir) + path.sep)) process.exit(21);
const code = await runCli(argv, deps);
process.exit(code);
`;

// ===========================================================================
// S7: Questions during the switch (W3, W4, Z2, W9; M3, M4, M14)
// ===========================================================================

test('main handoff S7a: row (1) question before W1 -> stored once at M1, S answers after W1, answer held until K confirms then delivered once', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(701);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, routes, mainStateDir, childStateDir, projFile, proj, seat } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    // K asks question before W1 -> M1 stores & ACKs -> K receives ACK
    const { qEvId, qBody, targetPath } = await childAskQuestion(ws, {
      childId, routes, clock, text: 'Which port should the worker bind?', uuidStart: 220,
    });
    assert.equal(targetPath, msgsPath(mainId));

    const rQMain = await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes, clock, uuidStart: 230 });
    assert.equal(rQMain.code, EXIT.OK);
    const qAckPost = rQMain.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(qAckPost);
    assert.equal(extractReply(qAckPost.body.text).hdr.typ, 'ACK');

    const rQAckChild = await deliverText(ws.childHome, ws.workDir, childId, qAckPost.body.text, { routes, clock, uuidStart: 240 });
    assert.equal(rQAckChild.code, EXIT.OK);

    // W1 switches main M1 -> S (stand OPEN)
    clock.t += MIN;
    const { mainwechselEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
    const pSwitched = await readJson(projFile);
    const mwEv = pSwitched.slots[0].events.find((e) => e.eventId === mainwechselEventIds[0]);
    const qEntry = pSwitched.questions.find((q) => q.eventId === qEvId);
    assert.ok(qEntry, 'question must be stored in p.questions');
    assert.equal(pSwitched.questions.filter((q) => q.eventId === qEvId).length, 1);

    // S answers while K has not confirmed -> held by W3 (0 POST to K, exit 3, W3 line)
    clock.t += MIN;
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 260 });
    assertStateInTemp(ws.mainHome, ['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'Bind port 8080'], eAns.deps);
    const ansCode = await runCli(['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'Bind port 8080'], eAns.deps);
    assert.equal(ansCode, EXIT.PENDING, `wsr answer while stand=OPEN must exit 3: out=${JSON.stringify(eAns.out)} err=${JSON.stringify(eAns.err)}`);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0, 'answer must NOT be posted before K confirms');

    const pHeld = await readJson(projFile);
    const ansEv = pHeld.slots[0].events.find((e) => e.typ === 'ANSWER');
    assert.ok(ansEv, 'ANSWER event must be recorded on seat');
    assert.equal(ansEv.state, 'PLANNED');
    assert.equal(ansEv.attempts.length, 0);
    assert.equal(ansEv.deadlineAt, null);
    const ansEv8 = ansEv.eventId.slice(0, 8).toLowerCase();
    assert.equal(
      [...eAns.out, ...eAns.err].some((l) => l.includes(`event ${ansEv8} waits until seat ${slot8} confirms the main change`)),
      true,
      `expected W3 waiting line, got out=${JSON.stringify(eAns.out)} err=${JSON.stringify(eAns.err)}`,
    );

    // K receives MAIN_SWITCH -> ACKs S -> S processes ACK -> next tick delivers ANSWER once
    const rMw = await deliverText(ws.childHome, ws.workDir, childId, mwEv.body, { routes, clock, uuidStart: 270 });
    assert.equal(rMw.code, EXIT.OK, `K must accept MAIN_SWITCH: ${JSON.stringify(rMw.err)}`);
    const mwAck = rMw.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(mwAck, 'K must POST MAIN_SWITCH ACK to S');
    assert.equal(extractReply(mwAck.body.text).hdr.typ, 'ACK');

    const rMwAckS = await deliverText(ws.mainHome, ws.workDir, succId, mwAck.body.text, { routes, clock, uuidStart: 280 });
    assert.equal(rMwAckS.code, EXIT.OK);

    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 290 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    const ansPosts = eTick.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansPosts.length, 1, `expected ANSWER posted once after confirmation, got ${ansPosts.length}`);

    const rAnsChild = await deliverText(ws.childHome, ws.workDir, childId, ansPosts[0].body.text, { routes, clock, uuidStart: 300 });
    assert.equal(rAnsChild.code, EXIT.OK);
    const ansAck = rAnsChild.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ansAck && extractReply(ansAck.body.text).hdr.typ === 'ACK');
    await deliverText(ws.mainHome, ws.workDir, succId, ansAck.body.text, { routes, clock, uuidStart: 310 });

    // Second tick sends 0 more answers; question stored once; K kept membership
    const eTick2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 });
    await runCli(['tick'], eTick2.deps);
    assert.equal(eTick2.posts().filter((p) => headerOf(p.body.text)?.typ === 'ANSWER').length, 0);
    assert.equal((await readJson(projFile)).questions.filter((q) => q.eventId === qEvId).length, 1);
    const childSess = await readJson(path.join(childStateDir, 'sessions', `${childId}.json`));
    assert.equal(childSess.membership?.mainSessionId, succId, 'K must retain membership pointing to S');
  });
});

test('main handoff S7b: row (2) question after W1 before Z1 -> M1 accepts via projectId, ACK to K, forwarding MSG (A11) in same write, crash before attempt recovered by tick (W4, W9, M3)', { timeout: CASE_MS }, async () => {
  // Part 1: full W4 flow, atomic write with A11 forwarding MSG, ACK before forwarding POST, then S answers after confirmation
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(711);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, projectName, routes, mainStateDir, childStateDir, projFile, proj, seat } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    const { mainwechselEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
    const mwEv = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === mainwechselEventIds[0]);

    // K (still pointing at M1) asks a question after W1, before Z1
    const qText = 'Which branch should the build target?';
    const { qEvId, qBody, targetPath } = await childAskQuestion(ws, {
      childId, routes, clock, text: qText, uuidStart: 220,
    });
    assert.equal(targetPath, msgsPath(mainId));

    // Deliver QUESTION to M1 -> W4 accepts, ACKs K, and in the same write adds forwarding MSG (A11) to p.mainEvents
    clock.t += MIN;
    const rQMain = await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes, clock, uuidStart: 240 });
    assert.equal(rQMain.code, EXIT.OK, `M1 must accept question via vorgaenger (W4): out=${JSON.stringify(rQMain.out)} err=${JSON.stringify(rQMain.err)}`);

    const posts = rQMain.posts();
    const ackIdx = posts.findIndex((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ACK');
    const fwdIdx = posts.findIndex((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG');
    assert.ok(ackIdx >= 0, `M1 must POST ACK to K (never NACK UNASSIGNED), posts=${JSON.stringify(posts.map((p) => p.body.text))}`);
    assert.equal(
      posts.some((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'NACK'),
      false,
      'K must never receive NACK UNASSIGNED',
    );
    assert.ok(fwdIdx >= 0, 'M1 must POST forwarding MSG to S');
    assert.ok(ackIdx < fwdIdx, `ACK to K (index ${ackIdx}) must precede forwarding MSG attempt to S (index ${fwdIdx})`);

    const pAfterQ = await readJson(projFile);
    const qEntries = pAfterQ.questions.filter((q) => q.eventId === qEvId);
    assert.equal(qEntries.length, 1, 'question must be stored exactly once in p.questions');
    const qEntry = qEntries[0];
    const expectedFwdText = expectedA11Text({
      projectName,
      eventId: qEvId,
      questionId8: qEntry.questionId.slice(0, 8).toLowerCase(),
      slot8,
      childName: seat.name,
      text: qText,
    });
    assert.equal(extractMessageText(posts[fwdIdx].body.text), expectedFwdText, 'forwarding MSG must match A11 exactly');

    // FS recorder: the very first project write containing the question must also contain the planned forwarding MSG
    const projRel = `projects/${proj.projectId}.json`;
    const firstQWrite = rQMain.orderedWrites.find(
      (w) => w.rel === projRel && (w.snap?.questions ?? []).some((q) => q.eventId === qEvId),
    );
    assert.ok(firstQWrite, 'expected recorded project write with stored question');
    const fwdInSameWrite = (firstQWrite.snap.mainEvents ?? []).find(
      (e) => e.typ === 'MSG' && e.target?.sessionId === succId && !e.endState && e.body?.includes(qEvId),
    );
    assert.ok(fwdInSameWrite, 'forwarding MSG to S must be created in the exact same write as p.questions');
    assert.equal(fwdInSameWrite.state, 'PLANNED');
    assert.equal(fwdInSameWrite.attempts.length, 0);
    assert.equal(extractMessageText(fwdInSameWrite.body), expectedFwdText);

    // Deliver ACK to K -> K ends QUESTION CONFIRMED and keeps membership
    const rAckChild = await deliverText(ws.childHome, ws.workDir, childId, posts[ackIdx].body.text, { routes, clock, uuidStart: 250 });
    assert.equal(rAckChild.code, EXIT.OK);
    const qOutbox = await readJson(path.join(childStateDir, 'outbox', `${qEvId}.json`));
    assert.equal(qOutbox.endState, 'CONFIRMED');

    // Deliver forwarding MSG to S -> S ACKs M1 -> M1 finishes forwarding MSG via W2
    const rFwdS = await deliverText(ws.mainHome, ws.workDir, succId, posts[fwdIdx].body.text, { routes, clock, uuidStart: 260 });
    assert.equal(rFwdS.code, EXIT.OK);
    const fwdAck = rFwdS.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(fwdAck);
    await deliverText(ws.mainHome, ws.workDir, mainId, fwdAck.body.text, { routes, clock, uuidStart: 265 });

    // S answers -> held by W3 until K confirms MAIN_SWITCH -> then delivered once to K
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 270 });
    assert.equal(await runCli(['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'Target the next release'], eAns.deps), EXIT.PENDING);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0);

    const rMw = await deliverText(ws.childHome, ws.workDir, childId, mwEv.body, { routes, clock, uuidStart: 280 });
    assert.equal(rMw.code, EXIT.OK);
    const mwAck = rMw.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(mwAck);
    await deliverText(ws.mainHome, ws.workDir, succId, mwAck.body.text, { routes, clock, uuidStart: 290 });

    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    await runCli(['tick'], eTick.deps);
    const ansPosts = eTick.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansPosts.length, 1);
    const rAnsK = await deliverText(ws.childHome, ws.workDir, childId, ansPosts[0].body.text, { routes, clock, uuidStart: 310 });
    assert.equal(rAnsK.code, EXIT.OK);
    const childSess = await readJson(path.join(childStateDir, 'sessions', `${childId}.json`));
    assert.equal(childSess.membership?.mainSessionId, succId);
  });

  // Part 2: process end right after W4 write before the forwarding attempt -> next tick sends forwarding MSG once
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(715);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, projectName, routes, mainStateDir, projFile, proj, seat } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());

    const qText = 'Crash recovery question';
    const { qEvId, qBody } = await childAskQuestion(ws, { childId, routes, clock, text: qText, uuidStart: 220 });
    const qFile = path.join(ws.workDir, 's7b-crash-q.txt');
    await fsp.writeFile(qFile, qBody, 'utf8');

    const crashRes = await spawnChildScript(CRASH_AFTER_W4_WRITE_SCRIPT, {
      WSR_CLI_URL: CLI_URL,
      WSR_STATE_URL: STATE_URL,
      WSR_HOME: ws.mainHome,
      WSR_ROOT: ws.root,
      WSR_MAIN_ID: mainId,
      WSR_SUCC_ID: succId,
      WSR_Q_EV_ID: qEvId,
      WSR_NOW: String(clock.t + MIN),
      WSR_ARGV: JSON.stringify(['receive', '--file', qFile]),
    });
    assert.equal(crashRes.code, 9, `expected crash exit 9 after W4 write, got ${crashRes.code}; stdout=${crashRes.stdout} stderr=${crashRes.stderr}`);

    const pCrashed = await readJson(projFile);
    const qEntry = pCrashed.questions.find((q) => q.eventId === qEvId);
    assert.ok(qEntry, 'question must be saved before crash');
    const plannedFwd = pCrashed.mainEvents.find(
      (e) => e.typ === 'MSG' && e.target?.sessionId === succId && !e.endState && e.body?.includes(qEvId),
    );
    assert.ok(plannedFwd, 'planned forwarding MSG must exist on disk after crash');
    assert.equal(plannedFwd.state, 'PLANNED');
    assert.equal(plannedFwd.attempts.length, 0);

    // Next tick sends the forwarding MSG to S exactly once (W9)
    clock.t += 2 * MIN;
    const eTick1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick1.deps);
    await runCli(['tick'], eTick1.deps);
    const fwdPosts = eTick1.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG');
    assert.equal(fwdPosts.length, 1, `next tick must send planned forwarding MSG once, got ${fwdPosts.length}`);
    assert.equal(
      extractMessageText(fwdPosts[0].body.text),
      expectedA11Text({
        projectName, eventId: qEvId, questionId8: qEntry.questionId.slice(0, 8).toLowerCase(),
        slot8, childName: seat.name, text: qText,
      }),
    );

    // Second tick sends 0 more forwarding POSTs
    const eTick2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 420 });
    await runCli(['tick'], eTick2.deps);
    assert.equal(eTick2.posts().filter((p) => p.path === msgsPath(succId)).length, 0);
  });
});

test('main handoff S7c: row (3a) question stored at M1, ACK not yet at K, Z1 redirects same eventId -> S sends own ACK, K ends once CONFIRMED, M1 late ACK is no-op (Z2, W4, M4)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(721);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, routes, mainStateDir, childStateDir, projFile, proj } = ctx;

    // K asks question -> M1 stores it and emits M1's ACK, but M1's ACK has NOT arrived at K yet
    const { qEvId, qBody } = await childAskQuestion(ws, {
      childId, routes, clock, text: 'Which API version?', uuidStart: 220,
    });
    const rQMain = await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes, clock, uuidStart: 230 });
    assert.equal(rQMain.code, EXIT.OK);
    const m1AckPost = rQMain.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(m1AckPost && extractReply(m1AckPost.body.text).hdr.typ === 'ACK');

    // W1 switches main M1 -> S (stand OPEN)
    clock.t += MIN;
    const { mainwechselEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
    const mwEv = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === mainwechselEventIds[0]);

    // K receives MAIN_SWITCH -> Z1/Z2 redirects open QUESTION to S with the EXACT SAME eventId (M4)
    const rMw = await deliverText(ws.childHome, ws.workDir, childId, mwEv.body, { routes, clock, uuidStart: 250 });
    assert.equal(rMw.code, EXIT.OK, `K must accept MAIN_SWITCH: ${JSON.stringify(rMw.err)}`);
    const mwAck = rMw.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'ACK');
    const redirQPost = rMw.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'QUESTION');
    assert.ok(mwAck, 'K must POST MAIN_SWITCH ACK to S');
    assert.ok(redirQPost, 'K must POST redirected QUESTION to S');
    assert.equal(headerOf(redirQPost.body.text).eventId, qEvId, 'redirected QUESTION must keep the same eventId (M4)');

    // Deliver redirected QUESTION to S (before delivering MAIN_SWITCH ACK so we also verify W3)
    const rQS = await deliverText(ws.mainHome, ws.workDir, succId, redirQPost.body.text, { routes, clock, uuidStart: 260 });
    assert.equal(rQS.code, EXIT.OK, `S must accept duplicate QUESTION: ${JSON.stringify(rQS.err)}`);
    const sAckPost = rQS.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(sAckPost, 'S must send its own ACK to K');
    const sAckReply = extractReply(sAckPost.body.text);
    assert.equal(sAckReply.hdr.typ, 'ACK');
    assert.equal(sAckReply.hdr.from, succId, 'S duplicate ACK must have from=S, not M1');
    assert.equal(sAckReply.hdr.ref, qEvId);

    // Exactly 1 entry in p.questions
    const pAfterDup = await readJson(projFile);
    assert.equal(pAfterDup.questions.filter((q) => q.eventId === qEvId).length, 1, 'must not duplicate p.questions entry');
    const qEntry = pAfterDup.questions.find((q) => q.eventId === qEvId);

    // Deliver S's ACK to K -> K's outbox event ends once CONFIRMED
    const rSAckChild = await deliverText(ws.childHome, ws.workDir, childId, sAckPost.body.text, { routes, clock, uuidStart: 270 });
    assert.equal(rSAckChild.code, EXIT.OK);
    const outboxFile = path.join(childStateDir, 'outbox', `${qEvId}.json`);
    const outboxAfterS = await readJson(outboxFile);
    assert.equal(outboxAfterS.endState, 'CONFIRMED');
    assert.equal(outboxAfterS.log.length, 1);

    // M1's late ACK arrives at K -> changes nothing
    const rawOutboxBeforeM1Ack = await fsp.readFile(outboxFile, 'utf8');
    const rM1AckLate = await deliverText(ws.childHome, ws.workDir, childId, m1AckPost.body.text, { routes, clock, uuidStart: 280 });
    assert.equal(rM1AckLate.code, EXIT.OK);
    assert.equal(await fsp.readFile(outboxFile, 'utf8'), rawOutboxBeforeM1Ack, 'M1 late ACK must change nothing in K outbox');

    // S answers (held while stand=OPEN) -> deliver MAIN_SWITCH ACK -> tick sends ANSWER once -> K accepts once
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 290 });
    assert.equal(await runCli(['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'Use v2'], eAns.deps), EXIT.PENDING);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0);

    await deliverText(ws.mainHome, ws.workDir, succId, mwAck.body.text, { routes, clock, uuidStart: 300 });
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 310 });
    await runCli(['tick'], eTick.deps);
    const ansPosts = eTick.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansPosts.length, 1);

    const rAnsK = await deliverText(ws.childHome, ws.workDir, childId, ansPosts[0].body.text, { routes, clock, uuidStart: 320 });
    assert.equal(rAnsK.code, EXIT.OK);
    const childSess = await readJson(path.join(childStateDir, 'sessions', `${childId}.json`));
    assert.equal(childSess.membership?.mainSessionId, succId);
  });
});

test('main handoff S7d: row (3b) S stores redirected question first, delayed copy arrives at M1 -> ACK from M1, no forwarding, no second entry (W4, Z2)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(731);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, routes, mainStateDir, childStateDir, projFile, proj } = ctx;

    // K asks question before Z1, but the POST to M1 is delayed (not yet delivered to M1)
    const { qEvId, qBody: delayedQToM1 } = await childAskQuestion(ws, {
      childId, routes, clock, text: 'Deploy window?', uuidStart: 220,
    });

    // W1 switches main M1 -> S (stand OPEN)
    clock.t += MIN;
    const { mainwechselEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
    const mwEv = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === mainwechselEventIds[0]);

    // K receives MAIN_SWITCH -> Z1/Z2 redirects question to S and sends it to S FIRST
    const rMw = await deliverText(ws.childHome, ws.workDir, childId, mwEv.body, { routes, clock, uuidStart: 240 });
    assert.equal(rMw.code, EXIT.OK, `K must accept MAIN_SWITCH: ${JSON.stringify(rMw.err)}`);
    const mwAck = rMw.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'ACK');
    const redirQPost = rMw.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'QUESTION');
    assert.ok(mwAck);
    assert.ok(redirQPost);
    assert.equal(headerOf(redirQPost.body.text).eventId, qEvId);

    // S stores it first and ACKs K
    const rQS = await deliverText(ws.mainHome, ws.workDir, succId, redirQPost.body.text, { routes, clock, uuidStart: 250 });
    assert.equal(rQS.code, EXIT.OK);
    const sAckPost = rQS.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(sAckPost && extractReply(sAckPost.body.text).hdr.typ === 'ACK');
    await deliverText(ws.childHome, ws.workDir, childId, sAckPost.body.text, { routes, clock, uuidStart: 260 });

    const mainEventsBeforeM1 = (await readJson(projFile)).mainEvents.length;

    // Now the delayed original copy arrives at M1 -> ACK from M1, NO forwarding, NO second p.questions entry
    const rQM1Late = await deliverText(ws.mainHome, ws.workDir, mainId, delayedQToM1, { routes, clock, uuidStart: 270 });
    assert.equal(rQM1Late.code, EXIT.OK, `M1 must ACK duplicate without NACK: ${JSON.stringify(rQM1Late.err)}`);
    const m1Ack = rQM1Late.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(m1Ack, 'M1 must send ACK for duplicate question');
    const m1Reply = extractReply(m1Ack.body.text);
    assert.equal(m1Reply.hdr.typ, 'ACK');
    assert.equal(m1Reply.hdr.from, mainId, 'M1 duplicate ACK must have from=M1');
    assert.equal(m1Reply.hdr.ref, qEvId);
    assert.equal(rQM1Late.posts().filter((p) => p.path === msgsPath(succId)).length, 0, 'M1 must NOT forward a duplicate question to S');

    const pAfterM1 = await readJson(projFile);
    assert.equal(pAfterM1.questions.filter((q) => q.eventId === qEvId).length, 1, 'still exactly 1 question entry');
    assert.equal(pAfterM1.mainEvents.length, mainEventsBeforeM1, 'must NOT add forwarding MSG to p.mainEvents');
    const qEntry = pAfterM1.questions.find((q) => q.eventId === qEvId);

    // Deliver M1's late ACK to K -> harmless; S answers (held until mwAck), then delivered once to K
    await deliverText(ws.childHome, ws.workDir, childId, m1Ack.body.text, { routes, clock, uuidStart: 280 });
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 290 });
    assert.equal(await runCli(['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'Friday 14:00'], eAns.deps), EXIT.PENDING);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0);

    await deliverText(ws.mainHome, ws.workDir, succId, mwAck.body.text, { routes, clock, uuidStart: 300 });
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 310 });
    await runCli(['tick'], eTick.deps);
    const ansPosts = eTick.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansPosts.length, 1);

    const rAnsK = await deliverText(ws.childHome, ws.workDir, childId, ansPosts[0].body.text, { routes, clock, uuidStart: 320 });
    assert.equal(rAnsK.code, EXIT.OK);
    const childSess = await readJson(path.join(childStateDir, 'sessions', `${childId}.json`));
    assert.equal(childSess.membership?.mainSessionId, succId);
  });
});

test('main handoff S7e: row (4) question after Z1 -> goes straight to S, answered immediately after confirmation and delivered once', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(741);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, routes, mainStateDir, childStateDir, projFile, proj } = ctx;

    const { mainwechselEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
    const mwEv = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === mainwechselEventIds[0]);

    // K runs Z1 and S receives K's confirmation ACK
    const rMw = await deliverText(ws.childHome, ws.workDir, childId, mwEv.body, { routes, clock, uuidStart: 230 });
    assert.equal(rMw.code, EXIT.OK, `K must accept MAIN_SWITCH: ${JSON.stringify(rMw.err)}`);
    const mwAck = rMw.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(mwAck);
    await deliverText(ws.mainHome, ws.workDir, succId, mwAck.body.text, { routes, clock, uuidStart: 240 });

    // K asks a question after Z1 -> goes straight to S, never to M1
    const { qEvId, qBody, targetPath, env: eQ } = await childAskQuestion(ws, {
      childId, routes, clock, text: 'Can we merge now?', uuidStart: 250,
    });
    assert.equal(targetPath, msgsPath(succId), 'post-Z1 question must go directly to S');
    assert.equal(eQ.posts().filter((p) => p.path === msgsPath(mainId)).length, 0);

    const rQS = await deliverText(ws.mainHome, ws.workDir, succId, qBody, { routes, clock, uuidStart: 260 });
    assert.equal(rQS.code, EXIT.OK);
    const qAck = rQS.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(qAck && extractReply(qAck.body.text).hdr.typ === 'ACK');
    await deliverText(ws.childHome, ws.workDir, childId, qAck.body.text, { routes, clock, uuidStart: 270 });

    const pAfterQ = await readJson(projFile);
    assert.equal(pAfterQ.questions.filter((q) => q.eventId === qEvId).length, 1);
    const qEntry = pAfterQ.questions.find((q) => q.eventId === qEvId);

    // Since K already confirmed, S's answer is sent immediately (not held) and delivered once
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 280 });
    await runCli(['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'Yes, merge now'], eAns.deps);
    const ansPosts = eAns.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansPosts.length, 1, 'answer after confirmed switch must be sent immediately once');

    const rAnsK = await deliverText(ws.childHome, ws.workDir, childId, ansPosts[0].body.text, { routes, clock, uuidStart: 290 });
    assert.equal(rAnsK.code, EXIT.OK);
    const ansAck = rAnsK.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ansAck && extractReply(ansAck.body.text).hdr.typ === 'ACK');
    await deliverText(ws.mainHome, ws.workDir, succId, ansAck.body.text, { routes, clock, uuidStart: 300 });

    const childSess = await readJson(path.join(childStateDir, 'sessions', `${childId}.json`));
    assert.equal(childSess.membership?.mainSessionId, succId);
  });
});

test('main handoff S7f: row (5) M1 became main of another active project P2; question for P1 arrives at M1 -> accepted via msg.projectId, forwarded to S, K not detached (W4, M14)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(751);
    const ctx = await setupProjectWithChild(ws, { projectName: 'ProjOne', clock });
    const { mainId, succId, childId, projectName, routes: baseRoutes, mainStateDir, childStateDir, projFile: p1File, proj: p1, seat } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    // Switch P1 from M1 -> S (stand OPEN)
    const { mainwechselEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: p1.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(p1File, new Date(clock.t).toISOString());
    const mwEv = (await readJson(p1File)).slots[0].events.find((e) => e.eventId === mainwechselEventIds[0]);

    // M1 now starts a SECOND active project P2 in the same home
    const routes = {
      ...baseRoutes,
      [`GET ${sessPath(mainId)}`]: {
        status: 200,
        json: { sessionId: mainId, title: 'ProjTwo', computerId: COMP_MAIN, status: 'idle' },
      },
    };
    const eStartP2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 210 });
    assertStateInTemp(ws.mainHome, ['start'], eStartP2.deps);
    assert.equal(await runCli(['start'], eStartP2.deps), EXIT.OK, `M1 starting P2: ${JSON.stringify(eStartP2.err)}`);

    const projFiles = (await fsp.readdir(path.join(mainStateDir, 'projects'))).filter((f) => f.endsWith('.json')).sort();
    assert.equal(projFiles.length, 2, 'must have both P1 and P2 in projects/');
    const p2Name = projFiles.find((f) => f !== `${p1.projectId}.json`);
    const p2File = path.join(mainStateDir, 'projects', p2Name);
    assert.equal((await readJson(p2File)).main.sessionId, mainId, 'M1 must be main of P2');

    // Child K (member of P1, still holding M1) sends a question for P1 to M1
    const qText = 'Question belonging to P1';
    const { qEvId, qBody, targetPath } = await childAskQuestion(ws, {
      childId, routes, clock, text: qText, uuidStart: 230,
    });
    assert.equal(targetPath, msgsPath(mainId));

    // Deliver P1 question to M1 -> must select P1 via msg.projectId (NOT P2 via findActiveMainProject, M14)
    const rQM1 = await deliverText(ws.mainHome, ws.workDir, mainId, qBody, { routes, clock, uuidStart: 250 });
    assert.equal(rQM1.code, EXIT.OK, `M1 must accept P1 question via msg.projectId: out=${JSON.stringify(rQM1.out)} err=${JSON.stringify(rQM1.err)}`);
    const ackPost = rQM1.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ACK');
    const fwdPost = rQM1.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG');
    assert.ok(ackPost, 'M1 must ACK K for P1 question (never NACK UNASSIGNED)');
    assert.equal(
      rQM1.posts().some((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'NACK'),
      false,
      'K must not receive NACK',
    );
    assert.ok(fwdPost, 'M1 must forward P1 question to S');

    // Question is stored once in P1 and NOT in P2
    const p1After = await readJson(p1File);
    const p2After = await readJson(p2File);
    assert.equal(p1After.questions.filter((q) => q.eventId === qEvId).length, 1);
    assert.equal((p2After.questions ?? []).length, 0, 'P2 must not receive P1 question');
    const qEntry = p1After.questions.find((q) => q.eventId === qEvId);
    assert.equal(
      extractMessageText(fwdPost.body.text),
      expectedA11Text({
        projectName, eventId: qEvId, questionId8: qEntry.questionId.slice(0, 8).toLowerCase(),
        slot8, childName: seat.name, text: qText,
      }),
    );

    // Deliver ACK to K -> K keeps its P1 membership
    const rAckK = await deliverText(ws.childHome, ws.workDir, childId, ackPost.body.text, { routes, clock, uuidStart: 260 });
    assert.equal(rAckK.code, EXIT.OK);
    assert.equal((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership?.projectId, p1.projectId);

    // S answers on P1 (held until K confirms MAIN_SWITCH), then delivered once to K
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 270 });
    assert.equal(await runCli(['answer', qEntry.questionId.slice(0, 8), '--source', 'user', 'P1 answer'], eAns.deps), EXIT.PENDING);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0);

    const rMw = await deliverText(ws.childHome, ws.workDir, childId, mwEv.body, { routes, clock, uuidStart: 280 });
    assert.equal(rMw.code, EXIT.OK);
    const mwAck = rMw.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(mwAck);
    await deliverText(ws.mainHome, ws.workDir, succId, mwAck.body.text, { routes, clock, uuidStart: 290 });

    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    await runCli(['tick'], eTick.deps);
    const ansPosts = eTick.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansPosts.length, 1);

    const rAnsK = await deliverText(ws.childHome, ws.workDir, childId, ansPosts[0].body.text, { routes, clock, uuidStart: 310 });
    assert.equal(rAnsK.code, EXIT.OK);
    assert.equal((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership?.mainSessionId, succId);
  });
});
