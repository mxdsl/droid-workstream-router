import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  FORMAT_VERSION, STATE_DIR_NAME,
} from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { openMainByHand, switchByHand } from './helpers/main-handoff.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import { readJson } from '../test-helpers/json-files.mjs';
import { makeFakeFetch, makeSessionRoutes, msgsPath, uid } from '../test-helpers/session-api.mjs';
import { extractReply } from '../test-helpers/message-text.mjs';
import { makeProjectWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';

// Seam tests for the main handoff switch and unknown wire types (S13; K2).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_OTHER = 'comp-other';

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-v7-'));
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
    renames: recFs.renames,
    projWrites: recFs.projWrites,
    calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
  };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, rawText, { routes, clock, uuidStart = 500 } = {}) {
  const msgFile = path.join(workDir, `v7-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, rawText, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

async function addActiveSeat(ws, {
  mainId, childId, childHome, routes, clock, taskText, uuidBase = 120,
}) {
  const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
  await fsp.writeFile(taskFile, taskText, 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase });
  assertStateInTemp(ws.mainHome, ['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps);
  assert.equal(
    await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps),
    EXIT.OK,
    JSON.stringify(eAdd.err),
  );
  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  assert.ok(assignPost, 'expected ASSIGN POST');
  const rAssign = await deliverText(childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: uuidBase + 10 });
  assert.equal(rAssign.code, EXIT.OK, JSON.stringify(rAssign.err));
  // In a shared state folder that receive confirms ASSIGN and WORK at once and posts nothing.
  if (childHome === ws.mainHome) {
    const { data: proj } = await readSingleProject(pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME));
    const seat = proj.slots.find((s) => s.sessionId === childId);
    assert.equal(seat.state, 'ACTIVE');
    assert.deepEqual(seat.events.map((ev) => [ev.typ, ev.endState]), [['ASSIGN', 'CONFIRMED'], ['WORK', 'CONFIRMED']]);
    return;
  }
  const rAckAssign = await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 20 });
  assert.equal(rAckAssign.code, EXIT.OK, JSON.stringify(rAckAssign.err));

  // Send queued initial WORK and ACK it so no open WORK remains
  const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase + 30 });
  assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
  await runCli(['status'], eStatus.deps);
  const workPost = eStatus.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'WORK');
  assert.ok(workPost, 'expected initial WORK POST');
  const rWork = await deliverText(childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: uuidBase + 40 });
  assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
  const rAckWork = await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 50 });
  assert.equal(rAckWork.code, EXIT.OK, JSON.stringify(rAckWork.err));
}

// ===========================================================================
// S13: Main handoff switch and unknown wire types (K2)
// ===========================================================================

test('main handoff S13d: current router switches a HANDOFF_OK on a main handoff in RECORD in one write with one MAIN_SWITCH per ACTIVE seat', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(1), succId = uid(2), k0Id = uid(3), k1Id = uid(4), k2Id = uid(5);
    const handoffId = uid(60);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
      { id: succId, title: 'MainProj main', computerId: COMP_MAIN },
      { id: k0Id, title: 'LocalChild', computerId: COMP_MAIN },
      { id: k1Id, title: 'RemoteChild', computerId: COMP_OTHER },
      { id: k2Id, title: 'ReleasedChild', computerId: COMP_OTHER },
    ]);

    // M1, S, K0 share mainHome; K1 has childHome (other computer); K2 released (RELEASED)
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    await addActiveSeat(ws, { mainId, childId: k0Id, childHome: ws.mainHome, routes, clock, taskText: 'Local K0 task', uuidBase: 120 });
    await addActiveSeat(ws, { mainId, childId: k1Id, childHome: ws.childHome, routes, clock, taskText: 'Remote K1 task', uuidBase: 200 });
    await addActiveSeat(ws, { mainId, childId: k2Id, childHome: ws.childHome, routes, clock, taskText: 'Released K2 task', uuidBase: 280 });

    // Release K2 so we have 2 ACTIVE seats (K0, K1) and 1 RELEASED seat (K2)
    const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
    const { file: projFile, data: projBeforeHandoff } = await readSingleProject(mainStateDir);
    const seatK2 = projBeforeHandoff.slots.find((s) => s.sessionId === k2Id);
    const eRelK2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['team', 'release', seatK2.name], eRelK2.deps), EXIT.OK, JSON.stringify(eRelK2.err));
    const relPost = eRelK2.posts().find((p) => p.path === msgsPath(k2Id) && headerOf(p.body.text)?.typ === 'RELEASE');
    assert.ok(relPost);
    const rRelChild = await deliverText(ws.childHome, ws.workDir, k2Id, relPost.body.text, { routes, clock, uuidStart: 370 });
    assert.equal(rRelChild.code, EXIT.OK);
    await deliverText(ws.mainHome, ws.workDir, mainId, rRelChild.posts()[0].body.text, { routes, clock, uuidStart: 380 });

    const projReady = await readJson(projFile);
    const seatK0 = projReady.slots.find((s) => s.sessionId === k0Id);
    const seatK1 = projReady.slots.find((s) => s.sessionId === k1Id);
    assert.equal(projReady.slots.find((s) => s.sessionId === k2Id).state, 'RELEASED');

    // Hand-write an open main handoff in RECORD
    const atIso = new Date(T0).toISOString();
    await openMainByHand({
      stateDir: mainStateDir,
      projectId: projReady.projectId,
      successorId: succId,
      handoffId,
      state: 'RECORD',
      at: atIso,
      model: 'model-main-v7',
      dataEndState: 'CONFIRMED',
    });
    const okBody = buildMessage({
      typ: 'HANDOFF_OK',
      eventId: uid(701),
      projectId: projReady.projectId,
      from: succId,
      target: mainId,
      roleId: projReady.main.roleId,
      name: projReady.name,
      text: `handoff=${handoffId} seq=1`,
    }).body;
    const okMsgFile = path.join(ws.workDir, 's13d-ok.txt');
    await fsp.writeFile(okMsgFile, okBody, 'utf8');

    const eNewOk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 700 });
    assertStateInTemp(ws.mainHome, ['receive', '--file', okMsgFile], eNewOk.deps);
    const newCode = await runCli(['receive', '--file', okMsgFile], eNewOk.deps);
    assert.equal(newCode, EXIT.OK, `current router must switch format-${FORMAT_VERSION} HANDOFF_OK: ${JSON.stringify(eNewOk.err)}`);

    const relProj = `projects/${projReady.projectId}.json`;
    const writes = eNewOk.projWrites.filter((w) => w.rel === relProj).map((w) => w.snap);
    assert.ok(writes.length >= 1, 'expected at least 1 recorded project write');
    const switchIdx = writes.findIndex((p) => p.main?.sessionId === succId);
    assert.ok(switchIdx >= 0, 'expected a recorded project write switching p.main.sessionId to successor');
    for (let i = 0; i < switchIdx; i += 1) {
      assert.equal(writes[i].main?.sessionId, mainId, `write ${i} before switch must still name M1`);
    }
    for (let i = switchIdx; i < writes.length; i += 1) {
      assert.equal(writes[i].main?.sessionId, succId, `write ${i} at/after switch must name S`);
    }

    // The single switch write must already carry the complete W1 transition
    const sw = writes[switchIdx];
    assert.equal(sw.main.sessionId, succId);
    assert.equal(Array.isArray(sw.main.predecessors) && sw.main.predecessors.includes(mainId), true, 'switch write must append M1 to p.main.predecessors');
    const hSw = sw.handoffs.find((h) => h.handoffId === handoffId);
    assert.equal(hSw?.state, 'SWITCHED');
    assert.equal(typeof hSw?.switchedAt === 'string' && hSw.switchedAt.length > 0, true);
    for (const activeSeat of [seatK0, seatK1]) {
      const s = sw.slots.find((x) => x.roleId === activeSeat.roleId);
      const mwEvs = (s?.events ?? []).filter((e) => e.typ === 'MAIN_SWITCH');
      assert.equal(mwEvs.length, 1, `switch write must create 1 MAIN_SWITCH for ACTIVE seat ${activeSeat.name}`);
      assert.equal(s.mainSwitch?.handoffId, handoffId);
      assert.equal(s.mainSwitch?.eventId, mwEvs[0].eventId);
      assert.equal(s.mainSwitch?.from, mainId);
      assert.equal(s.mainSwitch?.to, activeSeat.sessionId);
      assert.equal(s.mainSwitch?.newMain, succId);
      assert.equal(s.mainSwitch?.status, 'OPEN');
    }
    const releasedSlotSw = sw.slots.find((x) => x.roleId === seatK2.roleId);
    assert.equal((releasedSlotSw?.events ?? []).filter((e) => e.typ === 'MAIN_SWITCH').length, 0, 'RELEASED seat must get 0 MAIN_SWITCH');
    assert.equal(releasedSlotSw?.mainSwitch ?? null, null);
    assert.equal(
      (sw.mainEvents ?? []).some((e) => e.typ === 'MSG' && e.target?.sessionId === succId),
      true,
      'switch write must queue takeover MSG in p.mainEvents',
    );
  });
});

test('main handoff S13e: unknown wire type answers with NACK UNKNOWN_TYPE, and MAIN_SWITCH NACK UNKNOWN_TYPE yields FAILED(REJECTED:UNKNOWN_TYPE) and shows the W7 line on S once', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(11), succId = uid(12), childId = uid(13), handoffId = uid(70);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'CompatProj', computerId: COMP_MAIN },
      { id: succId, title: 'CompatProj main', computerId: COMP_MAIN },
      { id: childId, title: 'ChildSeat', computerId: COMP_OTHER },
    ]);

    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    await addActiveSeat(ws, {
      mainId, childId, childHome: ws.childHome, routes, clock,
      taskText: 'Child running current protocol', uuidBase: 140,
    });

    const childStateDir = pathMod(process.platform).join(ws.childHome, STATE_DIR_NAME);
    const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
    const { file: projFile, data: projBefore } = await readSingleProject(mainStateDir);
    const seat = projBefore.slots[0];
    const { mainwechselEventIds } = await switchByHand({
      stateDir: mainStateDir,
      projectId: projBefore.projectId,
      successorId: succId,
      handoffId,
      at: new Date(T0).toISOString(),
      status: 'OPEN',
    });
    const mwEvId = mainwechselEventIds[0];

    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    const mwPost = eTick.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    assert.ok(mwPost, 'tick must send MAIN_SWITCH');

    // Child rejects an unknown wire type with NACK UNKNOWN_TYPE and leaves membership unchanged
    const unknownEvId = uid(401);
    const unknownWireBody = buildMessage({
      typ: 'FUTURE_TYPE',
      eventId: unknownEvId,
      projectId: projBefore.projectId,
      from: mainId,
      target: childId,
      roleId: seat.roleId,
      name: projBefore.name,
      text: 'future payload',
    }).body;
    const rUnknown = await deliverText(ws.childHome, ws.workDir, childId, unknownWireBody, {
      routes, clock, uuidStart: 400, cli: runCli,
    });
    assert.equal(rUnknown.code, EXIT.FAIL, `child must reject unknown wire type: ${JSON.stringify(rUnknown.err)}`);
    const unknownNack = rUnknown.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(unknownNack, 'child must POST NACK back to M1');
    const unknownReply = extractReply(unknownNack.body.text);
    assert.equal(unknownReply.hdr.typ, 'NACK');
    assert.equal(unknownReply.hdr.ref, unknownEvId);
    assert.equal(unknownReply.body, 'reason=UNKNOWN_TYPE');
    const childSess = await readJson(path.join(childStateDir, 'sessions', `${childId}.json`));
    assert.equal(childSess.membership.mainSessionId, mainId, 'child keeps M1 as main');

    // Deliver NACK UNKNOWN_TYPE for mwEvId to M1 (W2 -> W7)
    const nackBody = buildReply({
      typ: 'NACK',
      ref: mwEvId,
      from: childId,
      target: mainId,
      reason: 'UNKNOWN_TYPE',
    });
    const rNackMain = await deliverText(ws.mainHome, ws.workDir, mainId, nackBody, {
      routes, clock, uuidStart: 500, cli: runCli,
    });
    assert.equal(rNackMain.code, EXIT.FAIL, `W2/W7 must process NACK UNKNOWN_TYPE on MAIN_SWITCH: out=${JSON.stringify(rNackMain.out)} err=${JSON.stringify(rNackMain.err)}`);
    const projAfterNack = await readJson(projFile);
    const expectedEnd = 'FAILED(REJECTED:UNKNOWN_TYPE)';
    assert.equal(projAfterNack.slots[0].events.find((e) => e.eventId === mwEvId).endState, expectedEnd);
    assert.equal(projAfterNack.slots[0].mainSwitch.status, expectedEnd);

    // M1 must NOT get the W7 hint line; S gets it exactly once
    const id8 = handoffId.slice(0, 8).toLowerCase();
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();
    const w7Prefix = `handoff ${id8}: seat ${slot8} did not confirm the main change (${expectedEnd}); `;

    const eM1Status = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['status'], eM1Status.deps);
    await runCli(['status'], eM1Status.deps);
    assert.equal(eM1Status.out.some((l) => l.includes(w7Prefix)), false, 'M1 must not receive the W7 hint line');

    const eSStatus1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 530 });
    assertStateInTemp(ws.mainHome, ['status'], eSStatus1.deps);
    await runCli(['status'], eSStatus1.deps);
    const w7Lines = eSStatus1.out.filter((l) => l.includes(w7Prefix));
    assert.equal(w7Lines.length, 1, `S must receive the W7 line once, got:\n${eSStatus1.out.join('\n')}`);
    assert.equal(
      w7Lines[0].includes('release the seat with `wsr team release '),
      true,
      `W7 line must include release hint, got: ${w7Lines[0]}`,
    );

    const eSStatus2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 540 });
    assertStateInTemp(ws.mainHome, ['status'], eSStatus2.deps);
    await runCli(['status'], eSStatus2.deps);
    assert.equal(eSStatus2.out.some((l) => l.includes(w7Prefix)), false, 'S must not receive the W7 line a second time');
  });
});
