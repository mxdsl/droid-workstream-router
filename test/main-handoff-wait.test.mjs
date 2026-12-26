import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { mainSwitchText, switchByHand } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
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

// Seam tests for main handoff — S10 (waiting and confirmation: W3, W7, W2, W5; M5, M6, M7, M8, M15).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_CHILD = 'comp-child';
const ARCHIVE_ROOT_DIR = `.${'factory'}`;

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-wait-'));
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

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `w-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

// Hand-written planned WORK or ANSWER seat event (same shape as seat-events.test.mjs:2421 / makeSlotEv).
function makePlannedSeatEvent({ typ = 'WORK', eventId, projectId, from, seat, senderName, text, createdAt }) {
  const { header, body } = buildMessage({
    typ, eventId, projectId, from, target: seat.sessionId, roleId: seat.roleId, name: senderName, text,
  });
  return {
    eventId,
    typ,
    kind: 'slot',
    target: { sessionId: seat.sessionId, name: seat.name },
    header,
    body,
    createdAt,
    firstAttemptAt: null,
    deadlineAt: null,
    attempts: [],
    state: 'PLANNED',
    endState: null,
    log: [],
  };
}

// Mark switchByHand MAIN_SWITCH attempted and takeover MSG confirmed so ticks focus on W3/W7.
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

async function writeLocalArchiveEvidence(homeDir, sessionId, archivedAtIso) {
  const file = path.join(homeDir, ARCHIVE_ROOT_DIR, 'sessions', 'proj-demo', `${sessionId}.settings.json`);
  await writeJson(file, { sessionId, archivedAt: archivedAtIso });
}

async function setupProjectWithChild(ws, { projectName = 'WaitProj', clock = { t: T0 }, withOpenQuestion = false } = {}) {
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
  await fsp.writeFile(tf, 'Child role work', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', tf], eAdd.deps), EXIT.OK);
  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  assert.ok(assignPost);

  const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 140 });
  assert.equal(rAssign.code, EXIT.OK);
  const assignAck = rAssign.posts().find((p) => p.path === msgsPath(mainId));
  assert.ok(assignAck);
  assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, assignAck.body.text, { routes, clock, uuidStart: 160 })).code, EXIT.OK);

  // Send and ACK initial WORK so K is cleanly ACTIVE with no pending WORK
  const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 170 });
  await runCli(['tick'], eTick.deps);
  const workPost = eTick.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'WORK');
  assert.ok(workPost);
  const rWork = await deliverText(ws.childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: 180 });
  assert.equal(rWork.code, EXIT.OK);
  const workAck = rWork.posts().find((p) => p.path === msgsPath(mainId));
  assert.ok(workAck);
  assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, workAck.body.text, { routes, clock, uuidStart: 190 })).code, EXIT.OK);

  let question = null;
  if (withOpenQuestion) {
    const eQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 200 });
    assert.equal(await runCli(['question', 'Need build config'], eQ.deps), EXIT.PENDING);
    const qPost = eQ.posts().find((p) => headerOf(p.body.text)?.typ === 'QUESTION');
    assert.ok(qPost);
    const rQM = await deliverText(ws.mainHome, ws.workDir, mainId, qPost.body.text, { routes, clock, uuidStart: 210 });
    assert.equal(rQM.code, EXIT.OK);
    const qAck = rQM.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(qAck);
    assert.equal((await deliverText(ws.childHome, ws.workDir, childId, qAck.body.text, { routes, clock, uuidStart: 220 })).code, EXIT.OK);
  }

  const mainStateDir = eStart.stateDir;
  const childStateDir = rAssign.stateDir;
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  if (withOpenQuestion) question = proj.questions[0];
  return {
    mainId, succId, childId, projectName, routes,
    mainStateDir, childStateDir, projFile, proj, seat: proj.slots[0], question,
  };
}

function assertStage1W7Hint(lines, { id8, slot8, seatName, endState }) {
  const prefix = `handoff ${id8}: seat ${slot8} did not confirm the main change (${endState}); `;
  const hits = lines.filter((l) => l.startsWith(prefix));
  assert.equal(hits.length, 1, `expected exactly 1 W7 hint starting with "${prefix}", got: ${JSON.stringify(lines)}`);
  const relBySlot8 = `release the seat with \`wsr team release ${slot8}\``;
  const relByName = `release the seat with \`wsr team release ${seatName}\``;
  assert.equal(
    hits[0].includes(relBySlot8) || hits[0].includes(relByName),
    true,
    `W7 hint must include release command for ${slot8} or ${seatName}, got: ${hits[0]}`,
  );
  return hits[0];
}

// ===========================================================================
// S10: Waiting and confirmation (W3, W7; M5, M6, M7, M8, M15)
// ===========================================================================

test('main handoff S10a: status OPEN -> wsr answer, wsr handoff ask, and planned WORK held (PLANNED, 0 attempts/deadline, 0 POST, exit 3 + W3 line, still held after 2 h); pre-W1 M1 events not held (W3, M5)', { timeout: CASE_MS }, async () => {
  // Part 1: S's answer, handoff ask, and planned WORK held while status=OPEN, still held after 2 h of ticks
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1001);
    const ctx = await setupProjectWithChild(ws, { clock, withOpenQuestion: true });
    const { succId, childId, projectName, routes, mainStateDir, projFile, proj, seat, question } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());

    // 1) wsr answer from S -> held (PLANNED, no attempts, no deadline, 0 POST, exit 3, exact W3 line)
    clock.t += MIN;
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.mainHome, ['answer', question.questionId.slice(0, 8), '--source', 'user', 'Use release mode'], eAns.deps);
    const ansCode = await runCli(['answer', question.questionId.slice(0, 8), '--source', 'user', 'Use release mode'], eAns.deps);
    assert.equal(ansCode, EXIT.PENDING, `wsr answer must exit 3 when held: out=${JSON.stringify(eAns.out)} err=${JSON.stringify(eAns.err)}`);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0, 'wsr answer must send 0 POST to K while status=OPEN (M5)');

    const pAfterAns = await readJson(projFile);
    const ansEv = pAfterAns.slots[0].events.find((e) => e.typ === 'ANSWER');
    assert.ok(ansEv);
    assert.equal(ansEv.state, 'PLANNED');
    assert.equal(ansEv.attempts.length, 0);
    assert.equal(ansEv.firstAttemptAt, null);
    assert.equal(ansEv.deadlineAt, null);
    assert.equal(ansEv.endState, null);
    assert.equal(
      [...eAns.out, ...eAns.err].some((l) => l.includes(`event ${ansEv.eventId.slice(0, 8).toLowerCase()} waits until seat ${slot8} confirms the main change`)),
      true,
      `missing exact W3 line for answer: out=${JSON.stringify(eAns.out)} err=${JSON.stringify(eAns.err)}`,
    );

    // 2) wsr handoff ask from S -> held (PLANNED, no attempts, no deadline, 0 POST, exit 3, exact W3 line)
    const eAsk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 });
    assertStateInTemp(ws.mainHome, ['handoff', 'ask', seat.name], eAsk.deps);
    const askCode = await runCli(['handoff', 'ask', seat.name], eAsk.deps);
    assert.equal(askCode, EXIT.PENDING, `wsr handoff ask must exit 3 when held: out=${JSON.stringify(eAsk.out)} err=${JSON.stringify(eAsk.err)}`);
    assert.equal(eAsk.posts().filter((p) => p.path === msgsPath(childId)).length, 0, 'wsr handoff ask must send 0 POST to K while status=OPEN');

    const pAfterAsk = await readJson(projFile);
    const askEv = pAfterAsk.slots[0].events.find((e) => e.typ === 'WORK' && e.request === true);
    assert.ok(askEv);
    assert.equal(askEv.state, 'PLANNED');
    assert.equal(askEv.attempts.length, 0);
    assert.equal(askEv.firstAttemptAt, null);
    assert.equal(askEv.deadlineAt, null);
    assert.equal(askEv.endState, null);
    assert.equal(
      [...eAsk.out, ...eAsk.err].some((l) => l.includes(`event ${askEv.eventId.slice(0, 8).toLowerCase()} waits until seat ${slot8} confirms the main change`)),
      true,
      `missing exact W3 line for handoff ask: out=${JSON.stringify(eAsk.out)} err=${JSON.stringify(eAsk.err)}`,
    );

    // 3) Plain planned WORK event from S on K's seat (hand-written, no request)
    const workEvId = uid(1009);
    const pWithWork = await readJson(projFile);
    pWithWork.slots[0].events.push(makePlannedSeatEvent({
      typ: 'WORK', eventId: workEvId, projectId: proj.projectId, from: succId,
      seat: pWithWork.slots[0], senderName: projectName, text: 'Continue role deliverable',
      createdAt: new Date(clock.t).toISOString(),
    }));
    await writeJson(projFile, pWithWork);

    const heldIds = new Set([ansEv.eventId, askEv.eventId, workEvId]);

    // Tick at +2 min, +30 min, +65 min, +125 min (> 2 h) -> all 3 remain held with 0 POSTs
    for (const offsetMin of [2, 30, 65, 125]) {
      clock.t = T0 + offsetMin * MIN;
      const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 350 + offsetMin });
      assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
      await runCli(['tick'], eTick.deps);
      const heldPosts = eTick.posts().filter((p) => heldIds.has(headerOf(p.body.text)?.eventId));
      assert.equal(heldPosts.length, 0, `at +${offsetMin}m held events must not be posted: ${JSON.stringify(heldPosts)}`);
    }

    const pAfter2h = await readJson(projFile);
    for (const id of heldIds) {
      const ev = pAfter2h.slots[0].events.find((e) => e.eventId === id);
      assert.equal(ev.state, 'PLANNED', `event ${id} must remain PLANNED after 2 h`);
      assert.equal(ev.attempts.length, 0, `event ${id} must have 0 attempts after 2 h`);
      assert.equal(ev.firstAttemptAt, null);
      assert.equal(ev.deadlineAt, null);
      assert.equal(ev.endState, null);
    }
  });

  // Part 2: events M1 created before W1 are NOT held even while status=OPEN
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1011);
    const preW1EvId = uid(1012);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, projectName, routes, mainStateDir, projFile, proj } = ctx;

    // Add a planned WORK created by M1 before W1
    const pPre = await readJson(projFile);
    pPre.slots[0].events.push(makePlannedSeatEvent({
      typ: 'WORK', eventId: preW1EvId, projectId: proj.projectId, from: mainId,
      seat: pPre.slots[0], senderName: projectName, text: 'Pre-switch M1 work',
      createdAt: new Date(clock.t).toISOString(),
    }));
    await writeJson(projFile, pPre);

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());

    clock.t += MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    const prePosts = eTick.posts().filter(
      (p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.eventId === preW1EvId,
    );
    assert.equal(prePosts.length, 1, 'pre-W1 event created by M1 must NOT be held while status=OPEN');
    assert.equal(headerOf(prePosts[0].body.text).from, mainId);
  });
});

test('main handoff S10b: team release <K> and closing flow -> RELEASE with from=M1 sent immediately, reply processed via W2, held events end FAILED(RELEASED) / FAILED(CLOSING) in same write; later S->S2 not blocked by W5 (W3, W2, W5, M6, M15)', { timeout: CASE_MS }, async () => {
  // Part 1: wsr team release <K> + later S -> S2 main change not blocked by W5 reason (b)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId1 = uid(1021);
    const handoffId2 = uid(1022);
    const succ2Id = uid(1023);
    const heldAnsId = uid(1024);
    const heldWorkId = uid(1025);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, projectName, routes: baseRoutes, mainStateDir, projFile, proj, seat } = ctx;
    const routes = makeSessionRoutes([
      { id: mainId, title: projectName, computerId: COMP_MAIN },
      { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
      { id: succ2Id, title: `${projectName} main 2`, computerId: COMP_MAIN },
      { id: childId, title: 'ChildK', computerId: COMP_CHILD },
    ]);

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId: handoffId1, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());

    // Add held ANSWER and held WORK from S on K's seat
    const pWithHeld = await readJson(projFile);
    pWithHeld.slots[0].events.push(
      makePlannedSeatEvent({
        typ: 'ANSWER', eventId: heldAnsId, projectId: proj.projectId, from: succId,
        seat: pWithHeld.slots[0], senderName: projectName, text: 'frage=x source=user\n\nHeld answer',
        createdAt: new Date(clock.t).toISOString(),
      }),
      makePlannedSeatEvent({
        typ: 'WORK', eventId: heldWorkId, projectId: proj.projectId, from: succId,
        seat: pWithHeld.slots[0], senderName: projectName, text: 'Held work',
        createdAt: new Date(clock.t).toISOString(),
      }),
    );
    await writeJson(projFile, pWithHeld);

    // S runs team release <K> -> RELEASE with from=M1 sent immediately; held events end FAILED(RELEASED) in same write
    clock.t += MIN;
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.mainHome, ['team', 'release', seat.name], eRel.deps);
    await runCli(['team', 'release', seat.name], eRel.deps);

    const relPosts = eRel.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'RELEASE');
    assert.equal(relPosts.length, 1, 'team release must POST RELEASE immediately even while status=OPEN');
    assert.equal(headerOf(relPosts[0].body.text).from, mainId, 'RELEASE to unconfirmed seat must use from=M1 (mainSwitch.from, M6)');
    assert.equal(
      eRel.posts().some((p) => [heldAnsId, heldWorkId].includes(headerOf(p.body.text)?.eventId)),
      false,
      'held events must NOT be posted during team release',
    );

    const projRel = `projects/${proj.projectId}.json`;
    const leaveActiveWrite = eRel.orderedWrites.find(
      (w) => w.rel === projRel && w.snap?.slots?.[0]?.state !== 'ACTIVE',
    );
    assert.ok(leaveActiveWrite, 'expected project write taking seat out of ACTIVE');
    for (const id of [heldAnsId, heldWorkId]) {
      const ev = leaveActiveWrite.snap.slots[0].events.find((e) => e.eventId === id);
      assert.equal(ev?.state, 'DONE', `held event ${id} must end in the same write that leaves ACTIVE (M15)`);
      assert.equal(ev?.endState, 'FAILED(RELEASED)', `held event ${id} must have endState FAILED(RELEASED) (M15)`);
    }

    // Deliver RELEASE to K -> K (still holding M1) accepts and sends ACK to M1 -> M1 processes ACK via W2 -> RELEASED
    const rRelK = await deliverText(ws.childHome, ws.workDir, childId, relPosts[0].body.text, { routes, clock, uuidStart: 320 });
    assert.equal(rRelK.code, EXIT.OK);
    const relAck = rRelK.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(relAck && extractReply(relAck.body.text).hdr.typ === 'ACK');

    const rRelAckM1 = await deliverText(ws.mainHome, ws.workDir, mainId, relAck.body.text, { routes, clock, uuidStart: 340 });
    assert.equal(rRelAckM1.code, EXIT.OK, `M1 must process RELEASE ACK via W2: ${JSON.stringify(rRelAckM1.err)}`);
    assert.equal((await readJson(projFile)).slots[0].state, 'RELEASED');

    // Later main change S -> S2: ended FAILED(RELEASED) events from S must NOT block S under W5 reason (b)
    clock.t += MIN;
    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succ2Id,
      handoffId: handoffId2, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());

    let deletedS = false;
    const archRoutes = {
      ...routes,
      [`DELETE ${sessPath(succId)}`]: () => { deletedS = true; return { status: 200, json: { ok: true } }; },
      [`GET ${sessPath(succId)}`]: () => (deletedS
        ? { status: 404, json: { error: 'gone' } }
        : { status: 200, json: { sessionId: succId, title: `${projectName} main`, computerId: COMP_MAIN, status: 'idle' } }),
    };
    const eArch = makeEnv(ws.mainHome, { routes: archRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 360 });
    assertStateInTemp(ws.mainHome, ['archive-self'], eArch.deps);
    const archCode = await runCli(['archive-self'], eArch.deps);
    assert.equal(
      archCode,
      EXIT.OK,
      `S archive-self must not be blocked by FAILED(RELEASED) events under W5: out=${JSON.stringify(eArch.out)} err=${JSON.stringify(eArch.err)}`,
    );
    assert.equal(eArch.err.some((l) => l.startsWith('MAIN_SWITCH_OPEN:')), false);
  });

  // Part 2: closing flow (processClosingWork, project.mjs:2252) -> RELEASE with from=M1, held event ends FAILED(CLOSING) in same write
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1028);
    const heldWorkId = uid(1029);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, projectName, routes: baseRoutes, mainStateDir, projFile, proj } = ctx;

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());

    const pWithHeld = await readJson(projFile);
    pWithHeld.slots[0].events.push(makePlannedSeatEvent({
      typ: 'WORK', eventId: heldWorkId, projectId: proj.projectId, from: succId,
      seat: pWithHeld.slots[0], senderName: projectName, text: 'Held work during close',
      createdAt: new Date(clock.t).toISOString(),
    }));
    await writeJson(projFile, pWithHeld);

    // Archive S so processMainChecks triggers closing and processClosingWork releases K
    await writeLocalArchiveEvidence(ws.mainHome, succId, new Date(clock.t).toISOString());
    const closingRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: mainId, title: projectName, access: 'owner', status: 'idle', computerId: COMP_MAIN },
            { sessionId: childId, title: 'ChildK', access: 'owner', status: 'idle', computerId: COMP_CHILD },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };

    clock.t += MIN;
    const eTick = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);

    const relPosts = eTick.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'RELEASE');
    assert.equal(relPosts.length, 1, 'closing flow must send RELEASE immediately to unconfirmed seat');
    assert.equal(headerOf(relPosts[0].body.text).from, mainId, 'closing RELEASE must use from=M1 (mainSwitch.from, M6)');
    assert.equal(
      eTick.posts().some((p) => headerOf(p.body.text)?.eventId === heldWorkId),
      false,
      'held WORK must NOT be posted during closing flow',
    );

    const projRel = `projects/${proj.projectId}.json`;
    const leaveActiveWrite = eTick.orderedWrites.find(
      (w) => w.rel === projRel && w.snap?.slots?.[0]?.state !== 'ACTIVE',
    );
    assert.ok(leaveActiveWrite, 'expected closing project write taking seat out of ACTIVE');
    const heldInWrite = leaveActiveWrite.snap.slots[0].events.find((e) => e.eventId === heldWorkId);
    assert.equal(heldInWrite?.state, 'DONE', 'held WORK must end in same write during closing (M15)');
    assert.equal(heldInWrite?.endState, 'FAILED(CLOSING)');

    // Deliver closing RELEASE to K -> ACK to M1 -> W2 processes it -> RELEASED
    const rRelK = await deliverText(ws.childHome, ws.workDir, childId, relPosts[0].body.text, { routes: closingRoutes, clock, uuidStart: 420 });
    assert.equal(rRelK.code, EXIT.OK);
    const relAck = rRelK.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(relAck && extractReply(relAck.body.text).hdr.typ === 'ACK');
    const rRelAckM1 = await deliverText(ws.mainHome, ws.workDir, mainId, relAck.body.text, { routes: closingRoutes, clock, uuidStart: 440 });
    assert.equal(rRelAckM1.code, EXIT.OK);
    assert.equal((await readJson(projFile)).slots[0].state, 'RELEASED');
  });
});

test('main handoff S10c: ACK from K on MAIN_SWITCH -> status CONFIRMED in one write; next tick makes exactly one first attempt per held event (W3, W7, M7)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1031);
    const workEvId = uid(1032);
    const ctx = await setupProjectWithChild(ws, { clock, withOpenQuestion: true });
    const { succId, childId, projectName, routes, mainStateDir, projFile, proj, seat, question } = ctx;

    const { mainSwitchEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
    const mwEvId = mainSwitchEventIds[0];
    const mwEv = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === mwEvId);

    // Queue all 3 held events from S while status=OPEN: wsr answer, wsr handoff ask, and plain WORK
    clock.t += MIN;
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['answer', question.questionId.slice(0, 8), '--source', 'user', 'Answer after ACK'], eAns.deps), EXIT.PENDING);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0, 'wsr answer must be held (0 POST) before K confirms');

    const eAsk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING);
    assert.equal(eAsk.posts().filter((p) => p.path === msgsPath(childId)).length, 0);

    const pWithWork = await readJson(projFile);
    const ansEvId = pWithWork.slots[0].events.find((e) => e.typ === 'ANSWER').eventId;
    const askEvId = pWithWork.slots[0].events.find((e) => e.typ === 'WORK' && e.request === true).eventId;
    pWithWork.slots[0].events.push(makePlannedSeatEvent({
      typ: 'WORK', eventId: workEvId, projectId: proj.projectId, from: succId,
      seat: pWithWork.slots[0], senderName: projectName, text: 'Plain WORK after ACK',
      createdAt: new Date(clock.t).toISOString(),
    }));
    await writeJson(projFile, pWithWork);

    // K receives MAIN_SWITCH -> sends ACK to S (M7)
    const rMw = await deliverText(ws.childHome, ws.workDir, childId, mwEv.body, { routes, clock, uuidStart: 340 });
    assert.equal(rMw.code, EXIT.OK, `K must accept MAIN_SWITCH: ${JSON.stringify(rMw.err)}`);
    const mwAck = rMw.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'ACK');
    assert.ok(mwAck, 'K must POST MAIN_SWITCH ACK to S (M7)');

    // Deliver ACK to S -> MAIN_SWITCH endState=CONFIRMED and status=CONFIRMED in ONE write
    const rAckS = await deliverText(ws.mainHome, ws.workDir, succId, mwAck.body.text, { routes, clock, uuidStart: 360 });
    assert.equal(rAckS.code, EXIT.OK, `S must process MAIN_SWITCH ACK: ${JSON.stringify(rAckS.err)}`);

    const projRel = `projects/${proj.projectId}.json`;
    const projWrites = rAckS.orderedWrites.filter((w) => w.rel === projRel);
    assert.equal(projWrites.length, 1, `expected exactly 1 project write on MAIN_SWITCH ACK, got ${projWrites.length}`);
    assert.equal(projWrites[0].snap.slots[0].events.find((e) => e.eventId === mwEvId)?.endState, 'CONFIRMED');
    assert.equal(projWrites[0].snap.slots[0].mainSwitch.status, 'CONFIRMED');

    // Next tick makes exactly 1 first attempt per held event (3 total)
    const eTick1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 380 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick1.deps);
    await runCli(['tick'], eTick1.deps);

    for (const id of [ansEvId, askEvId, workEvId]) {
      const postsForId = eTick1.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.eventId === id);
      assert.equal(postsForId.length, 1, `expected exactly 1 first attempt for held event ${id}, got ${postsForId.length}`);
    }
    const pAfterTick = await readJson(projFile);
    for (const id of [ansEvId, askEvId, workEvId]) {
      const ev = pAfterTick.slots[0].events.find((e) => e.eventId === id);
      assert.equal(ev.attempts.length, 1);
      assert.ok(ev.deadlineAt, `released event ${id} must now have a deadlineAt`);
    }

    // Immediate second tick sends 0 more
    const eTick2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
    await runCli(['tick'], eTick2.deps);
    assert.equal(eTick2.posts().length, 0);
  });
});

test('main handoff S10d: MAIN_SWITCH ends with NACK UNKNOWN_TYPE, deadline (UNVERIFIABLE), or PROVEN_IN_HISTORY -> status=endState, W7 hint once in S and never in M1, held events stay held; late ACK after PROVEN_IN_HISTORY sets CONFIRMED and releases held events (W7, W2, W3, M8)', { timeout: CASE_MS }, async () => {
  // Helper for each non-ACK ending scenario
  async function runNonAckScenario(mode) {
    return withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(mode === 'nack' ? 1041 : mode === 'deadline' ? 1042 : 1043);
      const heldWorkId = uid(mode === 'nack' ? 1044 : mode === 'deadline' ? 1045 : 1046);
      const ctx = await setupProjectWithChild(ws, { clock });
      const { mainId, succId, childId, projectName, routes: baseRoutes, mainStateDir, projFile, proj, seat } = ctx;
      const id8 = handoffId.slice(0, 8).toLowerCase();
      const slot8 = seat.roleId.slice(0, 8).toLowerCase();

      const { mainSwitchEventIds } = await switchByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
      });
      await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
      const mwEvId = mainSwitchEventIds[0];

      const pWithHeld = await readJson(projFile);
      const mwEv = pWithHeld.slots[0].events.find((e) => e.eventId === mwEvId);
      pWithHeld.slots[0].events.push(makePlannedSeatEvent({
        typ: 'WORK', eventId: heldWorkId, projectId: proj.projectId, from: succId,
        seat: pWithHeld.slots[0], senderName: projectName, text: `Held work (${mode})`,
        createdAt: new Date(clock.t).toISOString(),
      }));
      await writeJson(projFile, pWithHeld);

      const routes = mode === 'history'
        ? { ...baseRoutes, [`GET ${msgsPath(childId)}`]: { status: 200, json: { messages: [{ role: 'user', text: mwEv.body }] } } }
        : baseRoutes;

      let expectedEnd;
      if (mode === 'nack') {
        expectedEnd = 'FAILED(REJECTED:UNKNOWN_TYPE)';
        const nackBody = buildReply({ typ: 'NACK', ref: mwEvId, from: childId, target: mainId, reason: 'UNKNOWN_TYPE' });
        const rNack = await deliverText(ws.mainHome, ws.workDir, mainId, nackBody, { routes, clock, uuidStart: 300 });
        assert.equal(rNack.code, EXIT.FAIL, `NACK UNKNOWN_TYPE via W2: ${JSON.stringify(rNack.err)}`);
      } else {
        expectedEnd = mode === 'history' ? 'PROVEN_IN_HISTORY' : 'UNVERIFIABLE';
        clock.t = T0 + 65 * MIN;
        const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
        assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
        await runCli(['tick'], eTick.deps);
        assert.equal(
          eTick.posts().filter((p) => headerOf(p.body.text)?.eventId === heldWorkId).length,
          0,
          `${mode}: held WORK must NOT be sent on deadline/history end (M8)`,
        );
      }

      const pAfterEnd = await readJson(projFile);
      assert.equal(pAfterEnd.slots[0].events.find((e) => e.eventId === mwEvId).endState, expectedEnd, mode);
      assert.equal(pAfterEnd.slots[0].mainSwitch.status, expectedEnd, `${mode}: status must equal ${expectedEnd} (M8)`);
      const heldEv = pAfterEnd.slots[0].events.find((e) => e.eventId === heldWorkId);
      assert.equal(heldEv.state, 'PLANNED', `${mode}: held WORK must remain PLANNED`);
      assert.equal(heldEv.attempts.length, 0);

      // M1 gets NO W7 hint line
      const eM1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
      assertStateInTemp(ws.mainHome, ['status'], eM1.deps);
      await runCli(['status'], eM1.deps);
      assert.equal(
        eM1.out.some((l) => l.includes('did not confirm the main change')),
        false,
        `${mode}: M1 must never receive the W7 hint line`,
      );

      // S gets the W7 hint line exactly once
      const eS1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 340 });
      assertStateInTemp(ws.mainHome, ['status'], eS1.deps);
      await runCli(['status'], eS1.deps);
      assertStage1W7Hint(eS1.out, { id8, slot8, seatName: seat.name, endState: expectedEnd });

      // Second status in S gets NO W7 hint line; held WORK still not posted
      const eS2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 360 });
      await runCli(['status'], eS2.deps);
      assert.equal(
        eS2.out.some((l) => l.includes('did not confirm the main change')),
        false,
        `${mode}: S must not receive the W7 hint line a second time`,
      );
      assert.equal(eS2.posts().filter((p) => headerOf(p.body.text)?.eventId === heldWorkId).length, 0);

      // For PROVEN_IN_HISTORY: late ACK from K to S upgrades endState and status to CONFIRMED, releasing held WORK
      if (mode === 'history') {
        clock.t += MIN;
        const lateAck = buildReply({ typ: 'ACK', ref: mwEvId, from: childId, target: succId });
        const rLateAck = await deliverText(ws.mainHome, ws.workDir, succId, lateAck, { routes, clock, uuidStart: 380 });
        assert.equal(rLateAck.code, EXIT.OK, `late ACK after PROVEN_IN_HISTORY: ${JSON.stringify(rLateAck.err)}`);

        const pAfterLate = await readJson(projFile);
        assert.equal(pAfterLate.slots[0].events.find((e) => e.eventId === mwEvId).endState, 'CONFIRMED', 'late ACK must upgrade MAIN_SWITCH endState to CONFIRMED');
        assert.equal(pAfterLate.slots[0].mainSwitch.status, 'CONFIRMED', 'late ACK must upgrade seat.mainSwitch.status to CONFIRMED');

        const eTickGo = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
        assertStateInTemp(ws.mainHome, ['tick'], eTickGo.deps);
        await runCli(['tick'], eTickGo.deps);
        const goPosts = eTickGo.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.eventId === heldWorkId);
        assert.equal(goPosts.length, 1, 'held WORK must go out on next tick after late ACK');
      }
    });
  }

  await runNonAckScenario('nack');
  await runNonAckScenario('deadline');
  await runNonAckScenario('history');
});

test('main handoff S10e: wsr handoff main-switch <seat> and exact W7 hint line [stage-2]', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1051);
    const ctx = await setupProjectWithChild(ws, { clock });
    const { mainId, succId, childId, projectName, routes, mainStateDir, projFile, proj, seat } = ctx;
    const id8 = handoffId.slice(0, 8).toLowerCase();
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    const { mainSwitchEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    await markSwitchSentAndTakeoverAcked(projFile, new Date(clock.t).toISOString());
    const oldMwEvId = mainSwitchEventIds[0];

    // End MAIN_SWITCH with NACK UNKNOWN_TYPE -> verify full exact W7 line (stage-2)
    const expectedEnd = 'FAILED(REJECTED:UNKNOWN_TYPE)';
    const nackBody = buildReply({ typ: 'NACK', ref: oldMwEvId, from: childId, target: mainId, reason: 'UNKNOWN_TYPE' });
    const rNack = await deliverText(ws.mainHome, ws.workDir, mainId, nackBody, { routes, clock, uuidStart: 300 });
    assert.equal(rNack.code, EXIT.FAIL, `NACK UNKNOWN_TYPE via W2 must fail MAIN_SWITCH: out=${JSON.stringify(rNack.out)} err=${JSON.stringify(rNack.err)}`);

    const eS = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 310 });
    assertStateInTemp(ws.mainHome, ['status'], eS.deps);
    await runCli(['status'], eS.deps);
    const exactPrefix = `handoff ${id8}: seat ${slot8} did not confirm the main change (${expectedEnd}); ask the user to restart that session, then run `;
    const w7Candidates = eS.out.filter((l) => l.startsWith(exactPrefix));
    assert.equal(w7Candidates.length, 1, `expected exact stage-2 W7 hint line, got: ${JSON.stringify(eS.out)}`);
    const seatTokens = [slot8, seat.name];
    const allowedFullLines = seatTokens.flatMap((s1) => seatTokens.map(
      (s2) => `${exactPrefix}\`wsr handoff main-switch ${s1}\`, or release the seat with \`wsr team release ${s2}\``,
    ));
    assert.equal(
      allowedFullLines.includes(w7Candidates[0]),
      true,
      `W7 hint must match exact stage-2 template (seat = ${slot8} or ${seat.name}), got:\n${w7Candidates[0]}`,
    );

    // From M1 -> NO_PROJECT (exit 7, 0 HTTP, project file byte-identical)
    const rawBeforeM1 = await fsp.readFile(projFile);
    const eM1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assertStateInTemp(ws.mainHome, ['handoff', 'main-switch', seat.name], eM1.deps);
    const m1Code = await runCli(['handoff', 'main-switch', seat.name], eM1.deps);
    assert.equal(m1Code, EXIT.REJECTED, `M1 handoff mainSwitch must exit 7: err=${JSON.stringify(eM1.err)}`);
    assert.equal(eM1.err.some((l) => l.startsWith('NO_PROJECT:')), true, `expected NO_PROJECT on stderr: ${JSON.stringify(eM1.err)}`);
    assert.equal(eM1.calls.length, 0, 'M1 handoff mainSwitch must make 0 HTTP');
    assert.deepEqual(await fsp.readFile(projFile), rawBeforeM1);

    // From S when status is failed end state -> creates new MAIN_SWITCH (from=M1, same handoffId, new eventId, status=OPEN, reported=false, 1st attempt)
    clock.t += MIN;
    const eMw = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 340 });
    assertStateInTemp(ws.mainHome, ['handoff', 'main-switch', seat.name], eMw.deps);
    const mwCode = await runCli(['handoff', 'main-switch', seat.name], eMw.deps);
    assert.equal(mwCode, EXIT.PENDING, `wsr handoff main-switch must exit 3 while open: out=${JSON.stringify(eMw.out)} err=${JSON.stringify(eMw.err)}`);

    const mwPosts = eMw.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    assert.equal(mwPosts.length, 1, 'wsr handoff main-switch must send 1st attempt immediately');
    const newHdr = headerOf(mwPosts[0].body.text);
    assert.equal(newHdr.from, mainId, 'new MAIN_SWITCH must use from=M1 (mainSwitch.from)');
    assert.notEqual(newHdr.eventId, oldMwEvId, 'new MAIN_SWITCH must have a new eventId');
    assert.equal(
      extractMessageText(mwPosts[0].body.text),
      mainSwitchText({ projectName, handoffId, successorId: succId, mainHost: COMP_MAIN }),
    );

    const pAfterRerun = await readJson(projFile);
    const updatedSeat = pAfterRerun.slots[0];
    assert.equal(updatedSeat.mainSwitch.handoffId, handoffId);
    assert.equal(updatedSeat.mainSwitch.eventId, newHdr.eventId);
    assert.equal(updatedSeat.mainSwitch.status, 'OPEN');
    assert.equal(updatedSeat.mainSwitch.reported, false);
    const newEv = updatedSeat.events.find((e) => e.eventId === newHdr.eventId);
    assert.ok(newEv);
    assert.equal(newEv.handoffId, handoffId);
    assert.equal(newEv.attempts.length, 1);

    // Refused cases -> NO_MAIN_SWITCH, exit 7, 0 HTTP, project file byte-identical:
    const assertNoMainSwitch = async (label) => {
      const rawBefore = await fsp.readFile(projFile);
      const eRef = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 380 });
      assertStateInTemp(ws.mainHome, ['handoff', 'main-switch', seat.name], eRef.deps);
      const code = await runCli(['handoff', 'main-switch', seat.name], eRef.deps);
      assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7, got ${code}, err=${JSON.stringify(eRef.err)}`);
      assert.equal(
        eRef.err.some((l) => l.startsWith('NO_MAIN_SWITCH:')),
        true,
        `${label}: expected NO_MAIN_SWITCH on stderr, got ${JSON.stringify(eRef.err)}`,
      );
      assert.equal(eRef.calls.length, 0, `${label}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must remain byte-identical`);
    };

    // (a) status === 'OPEN'
    await assertNoMainSwitch('status=OPEN');

    // (b) status === 'CONFIRMED'
    const pConf = await readJson(projFile);
    pConf.slots[0].mainSwitch.status = 'CONFIRMED';
    await writeJson(projFile, pConf);
    await assertNoMainSwitch('status=CONFIRMED');

    // (c) seat without mainSwitch
    const pNoMw = await readJson(projFile);
    delete pNoMw.slots[0].mainSwitch;
    await writeJson(projFile, pNoMw);
    await assertNoMainSwitch('without mainSwitch');

    // (d) seat not ACTIVE (RELEASED) even with failed status
    const pNotActive = await readJson(projFile);
    pNotActive.slots[0].state = 'RELEASED';
    pNotActive.slots[0].mainSwitch = {
      handoffId, eventId: oldMwEvId, von: mainId, an: childId, neu: succId,
      status: expectedEnd, reported: true,
    };
    await writeJson(projFile, pNotActive);
    await assertNoMainSwitch('seat not ACTIVE');
  });
});
