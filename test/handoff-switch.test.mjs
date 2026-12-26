import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp, normPath } from '../test-helpers/state-paths.mjs';
import {
  fixedPrefixUid as uid,
  makeFakeFetch,
  makeSessionRoutesWithoutHomeComputer as makeSessionRoutes,
  msgsPath,
} from '../test-helpers/session-api.mjs';
import { extractBodyText } from '../test-helpers/message-text.mjs';
import { makeRenameRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for role handoff — main switch, copies, questions over role, copies before release (S7, S9, S10, S15).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_SUCC = 'comp-succ';

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hswitch-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const succHome = path.join(root, 'home-succ');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childHome, { recursive: true }),
    fsp.mkdir(succHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childHome, succHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100, fsOverrides = {}, extraDeps = {},
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFs = makeRecordingFs(stateDir, fsOverrides);
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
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
    ...extraDeps,
  };
  return {
    deps, out, err, stateDir, clk,
    calls: recFetch.calls,
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function makeValidRecord(overrides = {}) {
  return {
    task: 'Deliver milestone cleanly',
    status: 'First part complete.\nReady for handoff.',
    work_state_ref: 'branch:feat/switch',
    evidence_ref: 'test-run:77',
    next_step: 'Finalize integration',
    ...overrides,
  };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides, extraDeps } = {}) {
  const msgFile = path.join(workDir, `msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, {
    routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides, extraDeps,
  });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, msgFile, ...e };
}

function assertCmdAccepted(code, err, label = 'command') {
  assert.equal(
    code === EXIT.OK || code === EXIT.PENDING,
    true,
    `${label}: expected exit 0 or 3, got ${code}: ${JSON.stringify(err)}`,
  );
}

const reuse = reuseSetup();
// Drives mainHome + childHome + succHome through real CLI calls to OFFER, RECORD, or CONFIRMED.
async function driveToPhase(ws, {
  phase = 'CONFIRMED', confirmWork = true, mainId = uid(1), childId = uid(2), succId = uid(3),
  clock = { t: T0 }, extraSessions = [],
} = {}) {
  const sessions = [
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_MAIN },
    { id: succId, title: 'Successor', computerId: COMP_SUCC },
    ...extraSessions,
  ];
  const routes = makeSessionRoutes(sessions);

  await reuse({
    key: { mainId, childId, succId, confirmWork, extraSessions },
    root: ws.root,
    routes,
    clock,
  }, async (routes) => {
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
    await fsp.writeFile(taskFile, 'Primary seat task', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    assert.equal(
      await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps),
      EXIT.OK,
      JSON.stringify(eAdd.err),
    );
    const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId)).body.text;
    const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost, { routes, clock, uuidStart: 140 });
    assert.equal(rAssign.code, EXIT.OK);
    await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: 160 });

    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
    await runCli(['status'], eStatus.deps);
    const workPost = eStatus.posts().find((p) => p.path === msgsPath(childId)).body.text;
    if (confirmWork) {
      const rWork = await deliverText(ws.childHome, ws.workDir, childId, workPost, { routes, clock, uuidStart: 200 });
      await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: 220 });
    }
  });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];

  const recFile = path.join(ws.workDir, `rec-${++msgSeq}.json`);
  await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');
  const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
  const eH = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
  assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps);
  assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps), eH.err, 'handoff start');
  const offerBody = eH.posts().find((p) => p.path === msgsPath(succId)).body.text;
  const handoffId = (await readJson(projFile)).handoffs[0].handoffId;

  const res = {
    routes, mainStateDir, projFile, proj: await readJson(projFile), seat,
    mainId, childId, succId, clock, handoffId, offerBody, okBody: null, okEventId: null,
  };
  if (phase === 'OFFER') return res;

  const rOffer = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 320 });
  assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
  const rMainOfferAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: 340 });
  assert.equal(rMainOfferAck.code, EXIT.OK, JSON.stringify(rMainOfferAck.err));
  const dataBody = rMainOfferAck.posts().find((p) => p.path === msgsPath(succId)).body.text;
  const rData = await deliverText(ws.succHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 360 });
  assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
  await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 380 });
  if (phase === 'RECORD') return res;

  const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
  assertStateInTemp(ws.succHome, ['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps);
  assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'handoff confirm');
  res.okBody = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;
  res.okEventId = extractBodyText(res.okBody).hdr.eventId;
  return res;
}

// ===========================================================================
// S7: Main switches exactly once (U1)
// ===========================================================================

test('handoff S7a: HANDOFF_OK switches slot once (sessionId, hostComputerId, predecessors, SWITCHED, ACK ref); duplicate eventId replays same bytes and new eventId gets ACK with new ref, both byte-identical with no extra copy (R2 K1, M-switch-twice)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    // confirmWork: false so 1 open WORK exists -> U2 creates 1 copy during the switch
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, projFile, proj, seat, mainId, childId, succId, handoffId, okBody, okEventId, clock } = ctx;

    // 1) First HANDOFF_OK switches the role
    const rSwitch = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    assert.equal(rSwitch.code, EXIT.OK, JSON.stringify(rSwitch.err));
    const postsToSucc = rSwitch.posts().filter((p) => p.path === msgsPath(succId));
    const ackPosts = postsToSucc.filter((p) => parseHeader(p.body.text.split('\n')[0])?.typ === 'ACK');
    const copyPosts = postsToSucc.filter((p) => parseHeader(p.body.text.split('\n')[0])?.typ === 'WORK');
    assert.equal(ackPosts.length, 1, `expected 1 ACK to successor, got ${ackPosts.length}`);
    assert.equal(copyPosts.length, 1, `expected 1 WORK copy on switch, got ${copyPosts.length}`);

    const firstAckBytes = ackPosts[0].body.text;
    const firstAck = extractBodyText(firstAckBytes);
    assert.equal(firstAck.hdr.typ, 'ACK');
    assert.equal(firstAck.hdr.ref, okEventId);
    assert.equal(firstAck.hdr.from, mainId);
    assert.equal(firstAck.hdr.target, succId);

    const pAfter = await readJson(projFile);
    const sAfter = pAfter.slots[0];
    assert.equal(sAfter.sessionId, succId);
    assert.equal(sAfter.hostComputerId, COMP_SUCC);
    assert.deepEqual(sAfter.predecessors, [childId]);
    assert.equal(pAfter.handoffs[0].state, 'SWITCHED');
    assert.equal(typeof pAfter.handoffs[0].switchedAt, 'string');
    const copiesAfter1 = sAfter.events.filter((ev) => ev.copyOf);
    assert.equal(copiesAfter1.length, 1);

    const rawAfterSwitch = await fsp.readFile(projFile);

    // 2) Duplicate HANDOFF_OK with the SAME eventId -> exact same ACK bytes, project byte-identical, no extra copy
    const rDup = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 520 });
    assert.equal(rDup.code, EXIT.OK, JSON.stringify(rDup.err));
    assert.equal(rDup.posts().length, 1, 'duplicate HANDOFF_OK must send only the ACK, no extra copy');
    assert.equal(rDup.posts()[0].body.text, firstAckBytes, 'same eventId must produce identical ACK bytes');
    assert.deepEqual(await fsp.readFile(projFile), rawAfterSwitch, 'duplicate HANDOFF_OK must leave project byte-identical');

    // 3) Second HANDOFF_OK with a NEW eventId -> ACK with new ref (R2 K1), project byte-identical, no extra copy (M-switch-twice)
    const ok2Id = uid(599);
    const ok2Body = buildMessage({
      typ: 'HANDOFF_OK', eventId: ok2Id, projectId: proj.projectId, from: succId,
      target: mainId, roleId: seat.roleId, name: proj.name,
      text: `handoff=${handoffId} seq=1`,
    }).body;
    const rNew = await deliverText(ws.mainHome, ws.workDir, mainId, ok2Body, { routes, clock, uuidStart: 540 });
    assert.equal(rNew.code, EXIT.OK, JSON.stringify(rNew.err));
    assert.equal(rNew.posts().length, 1, 'new-eventId HANDOFF_OK after switch must send only 1 ACK, no extra copy');
    const secondAck = extractBodyText(rNew.posts()[0].body.text);
    assert.equal(secondAck.hdr.typ, 'ACK');
    assert.equal(secondAck.hdr.ref, ok2Id, 'new eventId must get ACK referencing the new eventId (R2 K1)');
    assert.deepEqual(await fsp.readFile(projFile), rawAfterSwitch, 'second HANDOFF_OK with new eventId must leave project byte-identical (M-switch-twice)');
  });
});

test('handoff S7b: HANDOFF_OK with foreign f, wrong seq, or unknown handoffId gets NACK UNASSIGNED byte-identical; in OFFER gets NACK HANDOFF_DISCARDED without switch', { timeout: CASE_MS }, async () => {
  // 1) Wrong f, wrong seq, unknown handoffId while in RECORD -> NACK UNASSIGNED, project byte-identical
  await withTempWorkspace(async (ws) => {
    const strangerId = uid(77);
    const ctx = await driveToPhase(ws, {
      phase: 'RECORD',
      extraSessions: [{ id: strangerId, title: 'Stranger', computerId: COMP_SUCC }],
    });
    const { routes, projFile, proj, seat, mainId, succId, handoffId, clock } = ctx;
    const rawBefore = await fsp.readFile(projFile);

    const badOks = [
      ['f != to', buildMessage({
        typ: 'HANDOFF_OK', eventId: uid(601), projectId: proj.projectId, from: strangerId,
        target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
      }).body, strangerId],
      ['wrong seq', buildMessage({
        typ: 'HANDOFF_OK', eventId: uid(602), projectId: proj.projectId, from: succId,
        target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=2`,
      }).body, succId],
      ['unknown handoffId', buildMessage({
        typ: 'HANDOFF_OK', eventId: uid(603), projectId: proj.projectId, from: succId,
        target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${uid(699)} seq=1`,
      }).body, succId],
    ];

    for (const [label, body, replyTarget] of badOks) {
      const r = await deliverText(ws.mainHome, ws.workDir, mainId, body, { routes, clock, uuidStart: 610 });
      assert.equal(r.code, EXIT.FAIL, `${label}: expected exit 1`);
      const nackPost = r.posts().find((p) => p.path === msgsPath(replyTarget));
      assert.ok(nackPost, `${label}: expected NACK POST to ${replyTarget}`);
      const nack = extractBodyText(nackPost.body.text);
      assert.equal(nack.hdr.typ, 'NACK');
      assert.equal(nack.text.trim(), 'reason=UNASSIGNED', `${label}: expected UNASSIGNED, got ${nack.text}`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must remain byte-identical`);
    }
  });

  // 2) HANDOFF_OK while handoff is still in OFFER -> NACK HANDOFF_DISCARDED, no switch
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'OFFER' });
    const { routes, projFile, proj, seat, mainId, childId, succId, handoffId, clock } = ctx;
    const earlyOk = buildMessage({
      typ: 'HANDOFF_OK', eventId: uid(620), projectId: proj.projectId, from: succId,
      target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
    }).body;
    const r = await deliverText(ws.mainHome, ws.workDir, mainId, earlyOk, { routes, clock, uuidStart: 625 });
    const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(succId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.text.trim(), 'reason=HANDOFF_DISCARDED');
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].sessionId, childId, 'must not switch while in OFFER');
  });
});

test('handoff S7c-1: HANDOFF_OK when seat is RELEASING -> DISCARDED(SEAT_CHANGED) + NACK HANDOFF_DISCARDED', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED' });
    const { routes, projFile, seat, mainId, childId, succId, okBody, okEventId, clock } = ctx;
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assert.equal(await runCli(['team', 'release', seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));

    const r = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 520 });
    const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(succId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.hdr.ref, okEventId);
    assert.equal(nack.text.trim(), 'reason=HANDOFF_DISCARDED');
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].sessionId, childId);
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'SEAT_CHANGED');
  });
});

test('handoff S7c-2: HANDOFF_OK when project is closing (CLOSING) -> DISCARDED(CLOSING) + NACK HANDOFF_DISCARDED', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED' });
    const { routes, projFile, mainId, childId, succId, okBody, okEventId, clock } = ctx;
    const p = await readJson(projFile);
    p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
    await writeJson(projFile, p);

    const r = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 520 });
    const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(succId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.hdr.ref, okEventId);
    assert.equal(nack.text.trim(), 'reason=HANDOFF_DISCARDED');
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].sessionId, childId);
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'CLOSING');
  });
});

test('handoff S7c-3: HANDOFF_OK when project is CLOSED with handoff in RECORD -> NACK HANDOFF_DISCARDED, no switch (M-switch-closed)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED' });
    const { routes, projFile, mainId, childId, succId, okBody, okEventId, clock } = ctx;
    const p = await readJson(projFile);
    p.status = 'CLOSED';
    p.closedAt = new Date(clock.t).toISOString();
    await writeJson(projFile, p);
    assert.equal((await readJson(projFile)).status, 'CLOSED');
    assert.equal((await readJson(projFile)).handoffs[0].state, 'RECORD');

    const r = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 540 });
    const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(succId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.hdr.ref, okEventId);
    assert.equal(nack.text.trim(), 'reason=HANDOFF_DISCARDED');
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].sessionId, childId, 'must never switch in a CLOSED project (M-switch-closed)');
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'CLOSING');
  });
});

test('handoff S7c-4: HANDOFF_OK when project is CLOSED with handoff in SWITCHED -> ACK with new ref, project byte-identical', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED' });
    const { routes, projFile, proj, seat, mainId, succId, handoffId, okBody, clock } = ctx;
    // Complete switch and successor membership
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    await deliverText(ws.succHome, ws.workDir, succId, rSw.posts().find((p) => p.path === msgsPath(succId)).body.text, { routes, clock, uuidStart: 510 });
    const predRelEvId = parseHeader(
      rSw.posts().find((p) => p.path === msgsPath(ctx.childId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'RELEASE').body.text.split('\n')[0],
    ).eventId;
    await deliverText(ws.mainHome, ws.workDir, mainId, buildReply({ typ: 'ACK', ref: predRelEvId, from: ctx.childId, target: mainId }), { routes, clock, uuidStart: 575 });
    // Release new holder and close project
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['team', 'release', seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    const relPost = eRel.posts().find((p) => p.path === msgsPath(succId)).body.text;
    const rSuccRel = await deliverText(ws.succHome, ws.workDir, succId, relPost, { routes, clock, uuidStart: 530 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rSuccRel.posts()[0].body.text, { routes, clock, uuidStart: 540 });
    const eClose = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 550 });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK, JSON.stringify(eClose.err));
    assert.equal((await readJson(projFile)).status, 'CLOSED');
    // The next main-session command reports the final archive state once (V5); take it before the snapshot
    await runCli(['status'], makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 555 }).deps);
    const rawClosed = await fsp.readFile(projFile);

    // Late HANDOFF_OK (new eventId) after close -> ACK with new ref, project byte-identical
    const lateOkId = uid(590);
    const lateOk = buildMessage({
      typ: 'HANDOFF_OK', eventId: lateOkId, projectId: proj.projectId, from: succId,
      target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
    }).body;
    const rLate = await deliverText(ws.mainHome, ws.workDir, mainId, lateOk, { routes, clock, uuidStart: 560 });
    assert.equal(rLate.code, EXIT.OK, JSON.stringify(rLate.err));
    const ack = extractBodyText(rLate.posts().find((p) => p.path === msgsPath(succId)).body.text);
    assert.equal(ack.hdr.typ, 'ACK');
    assert.equal(ack.hdr.ref, lateOkId);
    assert.deepEqual(await fsp.readFile(projFile), rawClosed);
  });
});

test('handoff S7d: concurrent overlap under OS lock — two HANDOFF_OK and team release in both orders (M-switch-nolock)', { skip: !OS_LOCK && 'needs an OS lock', timeout: CASE_MS }, async () => {
  // Helper: pauses a call inside withState AFTER it holds the real OS lock (first readFile(format.json) after lstat(locks))
  const makeLockHolderHook = (stateDir) => {
    const locksPath = path.join(stateDir, 'locks');
    const fmtPath = path.join(stateDir, 'format.json');
    const entered = makeDeferred();
    const release = makeDeferred();
    let sawLock = false;
    let paused = false;
    return {
      entered: entered.promise,
      release: () => release.resolve(),
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (normPath(p) === normPath(locksPath)) sawLock = true;
          return orig(p, ...rest);
        },
        readFile: async (orig, p, ...rest) => {
          if (sawLock && !paused && normPath(p) === normPath(fmtPath)) {
            paused = true;
            entered.resolve();
            await release.promise;
          }
          return orig(p, ...rest);
        },
      },
    };
  };

  // Helper: signals when a waiter has finished pre-checks and reached acquireLock (lstat(locks))
  const makeLockWaiterHook = (stateDir) => {
    const locksPath = path.join(stateDir, 'locks');
    const atLock = makeDeferred();
    let fired = false;
    return {
      atLock: atLock.promise,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!fired && normPath(p) === normPath(locksPath)) {
            fired = true;
            atLock.resolve();
          }
          return orig(p, ...rest);
        },
      },
    };
  };

  // Order 1: HANDOFF_OK #1 holds OS lock while HANDOFF_OK #2 and team release pass pre-checks and wait on OS lock
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'RECORD', confirmWork: true });
    const { routes, mainStateDir, projFile, proj, seat, mainId, childId, succId, handoffId, clock } = ctx;
    const ok1Id = uid(701), ok2Id = uid(702);
    const ok1File = path.join(ws.workDir, 'ok1.txt');
    const ok2File = path.join(ws.workDir, 'ok2.txt');
    await fsp.writeFile(ok1File, buildMessage({
      typ: 'HANDOFF_OK', eventId: ok1Id, projectId: proj.projectId, from: succId,
      target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
    }).body, 'utf8');
    await fsp.writeFile(ok2File, buildMessage({
      typ: 'HANDOFF_OK', eventId: ok2Id, projectId: proj.projectId, from: succId,
      target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
    }).body, 'utf8');

    const holder = makeLockHolderHook(mainStateDir);
    const waitOk2 = makeLockWaiterHook(mainStateDir);
    const waitRel = makeLockWaiterHook(mainStateDir);
    const fastLock = { lockPollMs: 15, lockWaitMs: 10000 };

    const eOk1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 710, fsOverrides: holder.fsOverrides, extraDeps: fastLock });
    const eOk2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 720, fsOverrides: waitOk2.fsOverrides, extraDeps: fastLock });
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 730, fsOverrides: waitRel.fsOverrides, extraDeps: fastLock });

    const pOk1 = runCli(['receive', '--file', ok1File], eOk1.deps);
    try {
      await Promise.race([
        holder.entered,
        pOk1.then((c) => { throw new Error(`Order 1: HANDOFF_OK #1 exited (${c}) before acquiring OS lock`); }),
      ]);
      const pOk2 = runCli(['receive', '--file', ok2File], eOk2.deps);
      const pRel = runCli(['team', 'release', seat.name], eRel.deps);
      await Promise.race([
        Promise.all([waitOk2.atLock, waitRel.atLock]),
        pOk2.then((c) => { throw new Error(`Order 1: HANDOFF_OK #2 exited (${c}) without waiting on OS lock`); }),
        pRel.then((c) => { throw new Error(`Order 1: team release exited (${c}) without waiting on OS lock`); }),
      ]);
      holder.release();
      const [c1, c2, cRel] = await Promise.all([pOk1, pOk2, pRel]);

      assert.equal(c1, EXIT.OK, `Order 1 ok1: ${JSON.stringify(eOk1.err)}`);
      assert.equal(c2, EXIT.OK, `Order 1 ok2: ${JSON.stringify(eOk2.err)}`);
      assert.equal(cRel, EXIT.OK, `Order 1 release: ${JSON.stringify(eRel.err)}`);

      const ack1 = extractBodyText(eOk1.posts().find((p) => p.path === msgsPath(succId)).body.text);
      const ack2 = extractBodyText(eOk2.posts().find((p) => p.path === msgsPath(succId)).body.text);
      assert.equal(ack1.hdr.typ, 'ACK');
      assert.equal(ack1.hdr.ref, ok1Id);
      assert.equal(ack2.hdr.typ, 'ACK');
      assert.equal(ack2.hdr.ref, ok2Id);

      // team release must have targeted the NEW holder succId (never childId)
      const relPosts = eRel.posts();
      assert.equal(relPosts.length, 1);
      assert.equal(relPosts[0].path, msgsPath(succId), 'Order 1: RELEASE must target new holder succId');

      const pFinal = await readJson(projFile);
      assert.equal(pFinal.slots[0].sessionId, succId);
      assert.deepEqual(pFinal.slots[0].predecessors, [childId]);
      assert.equal(pFinal.slots[0].state, 'RELEASING');
      assert.equal(pFinal.handoffs[0].state, 'SWITCHED');
    } finally {
      holder.release();
    }
  });

  // Order 2: team release holds OS lock while both HANDOFF_OKs pass pre-checks and wait on OS lock -> neither switches
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'RECORD', confirmWork: true });
    const { routes, mainStateDir, projFile, proj, seat, mainId, childId, succId, handoffId, clock } = ctx;
    const ok1Id = uid(801), ok2Id = uid(802);
    const ok1File = path.join(ws.workDir, 'ok1b.txt');
    const ok2File = path.join(ws.workDir, 'ok2b.txt');
    await fsp.writeFile(ok1File, buildMessage({
      typ: 'HANDOFF_OK', eventId: ok1Id, projectId: proj.projectId, from: succId,
      target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
    }).body, 'utf8');
    await fsp.writeFile(ok2File, buildMessage({
      typ: 'HANDOFF_OK', eventId: ok2Id, projectId: proj.projectId, from: succId,
      target: mainId, roleId: seat.roleId, name: proj.name, text: `handoff=${handoffId} seq=1`,
    }).body, 'utf8');

    const holder = makeLockHolderHook(mainStateDir);
    const waitOk1 = makeLockWaiterHook(mainStateDir);
    const waitOk2 = makeLockWaiterHook(mainStateDir);
    const fastLock = { lockPollMs: 15, lockWaitMs: 10000 };

    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 810, fsOverrides: holder.fsOverrides, extraDeps: fastLock });
    const eOk1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 820, fsOverrides: waitOk1.fsOverrides, extraDeps: fastLock });
    const eOk2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 830, fsOverrides: waitOk2.fsOverrides, extraDeps: fastLock });

    const pRel = runCli(['team', 'release', seat.name], eRel.deps);
    try {
      await Promise.race([
        holder.entered,
        pRel.then((c) => { throw new Error(`Order 2: team release exited (${c}) before acquiring OS lock`); }),
      ]);
      const pOk1 = runCli(['receive', '--file', ok1File], eOk1.deps);
      const pOk2 = runCli(['receive', '--file', ok2File], eOk2.deps);
      await Promise.race([
        Promise.all([waitOk1.atLock, waitOk2.atLock]),
        pOk1.then((c) => { throw new Error(`Order 2: HANDOFF_OK #1 exited (${c}) without waiting on OS lock`); }),
        pOk2.then((c) => { throw new Error(`Order 2: HANDOFF_OK #2 exited (${c}) without waiting on OS lock`); }),
      ]);
      holder.release();
      const [cRel, c1, c2] = await Promise.all([pRel, pOk1, pOk2]);

      assert.equal(cRel, EXIT.OK, `Order 2 release: ${JSON.stringify(eRel.err)}`);
      assert.equal(c1, EXIT.FAIL, 'Order 2 ok1 must be rejected');
      assert.equal(c2, EXIT.FAIL, 'Order 2 ok2 must be rejected');

      // team release sent RELEASE to childId
      assert.equal(eRel.posts().length, 1);
      assert.equal(eRel.posts()[0].path, msgsPath(childId));

      // Both HANDOFF_OKs received NACK HANDOFF_DISCARDED with their respective refs
      const nack1 = extractBodyText(eOk1.posts().find((p) => p.path === msgsPath(succId)).body.text);
      const nack2 = extractBodyText(eOk2.posts().find((p) => p.path === msgsPath(succId)).body.text);
      assert.equal(nack1.hdr.typ, 'NACK');
      assert.equal(nack1.hdr.ref, ok1Id);
      assert.equal(nack1.text.trim(), 'reason=HANDOFF_DISCARDED');
      assert.equal(nack2.hdr.typ, 'NACK');
      assert.equal(nack2.hdr.ref, ok2Id);
      assert.equal(nack2.text.trim(), 'reason=HANDOFF_DISCARDED');

      // Never switched after release took effect
      const pFinal = await readJson(projFile);
      assert.equal(pFinal.slots[0].sessionId, childId, 'Order 2: slot.sessionId must stay childId');
      assert.equal((pFinal.slots[0].predecessors ?? []).length, 0, 'Order 2: predecessors must remain empty');
      assert.equal(pFinal.slots[0].state, 'RELEASING');
      assert.equal(pFinal.handoffs[0].state, 'DISCARDED');
      assert.equal(pFinal.handoffs[0].reason, 'SEAT_CHANGED');
    } finally {
      holder.release();
    }
  });
});

// ===========================================================================
// Helper for driving a second handoff (succId -> succ2Id) on an already-switched project
// ===========================================================================

async function runFullHandoff(ws, {
  routes, projFile, seatName, mainId, fromHome, toHome, toId, clock, uuidBase = 900,
}) {
  const recFile = path.join(ws.workDir, `rec-${++msgSeq}.json`);
  await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');
  const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: (await readJson(projFile)).slots[0].roleId });
  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase });
  assertCmdAccepted(await runCli(['handoff', 'start', seatName, '--to', toId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err, 'handoff start 2');
  const offerBody = eStart.posts().find((p) => p.path === msgsPath(toId)).body.text;
  const rOffer = await deliverText(toHome, ws.workDir, toId, offerBody, { routes, clock, uuidStart: uuidBase + 10 });
  assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
  const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 20 });
  assert.equal(rMainAck.code, EXIT.OK, JSON.stringify(rMainAck.err));
  const dataBody = rMainAck.posts().find((p) => p.path === msgsPath(toId)).body.text;
  const rData = await deliverText(toHome, ws.workDir, toId, dataBody, { routes, clock, uuidStart: uuidBase + 30 });
  assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
  await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 40 });
  const hEntry = (await readJson(projFile)).handoffs.at(-1);
  const eConf = makeEnv(toHome, { routes, env: { FACTORY_SESSION_ID: toId }, clock, uuidStart: uuidBase + 50 });
  assertCmdAccepted(await runCli(['handoff', 'confirm', hEntry.handoffId.slice(0, 8)], eConf.deps), eConf.err, 'handoff confirm 2');
  const okBody = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;
  const rSwitch = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: uuidBase + 60 });
  assert.equal(rSwitch.code, EXIT.OK, JSON.stringify(rSwitch.err));
  return { handoffId: hEntry.handoffId, rSwitch, fromHome };
}

async function askAndAnswer(ws, { routes, projFile, mainId, askerHome, askerId, qText, ansText, clock, uuidBase, confirmAnswer = false }) {
  const eQ = makeEnv(askerHome, { routes, env: { FACTORY_SESSION_ID: askerId }, clock, uuidStart: uuidBase });
  assertStateInTemp(askerHome, ['question', qText], eQ.deps);
  await runCli(['question', qText], eQ.deps);
  const qPost = eQ.posts().find((p) => p.path === msgsPath(mainId)).body.text;
  const rMainQ = await deliverText(ws.mainHome, ws.workDir, mainId, qPost, { routes, clock, uuidStart: uuidBase + 5 });
  assert.equal(rMainQ.code, EXIT.OK, JSON.stringify(rMainQ.err));
  const qEntry = (await readJson(projFile)).questions.at(-1);
  const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase + 10 });
  await runCli(['answer', qEntry.questionId, '--source', 'user', ansText], eAns.deps);
  const ansPost = eAns.posts().find((p) => p.path === msgsPath(askerId))?.body?.text ?? null;
  const ansEvId = (await readJson(projFile)).questions.find((x) => x.questionId === qEntry.questionId).answer.eventId;
  if (confirmAnswer && ansPost) {
    const rA = await deliverText(askerHome, ws.workDir, askerId, ansPost, { routes, clock, uuidStart: uuidBase + 15 });
    assert.equal(rA.code, EXIT.OK, JSON.stringify(rA.err));
    await deliverText(ws.mainHome, ws.workDir, mainId, rA.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 20 });
  }
  return { questionId: qEntry.questionId, qEventId: qEntry.eventId, ansEvId, ansPost };
}

// ===========================================================================
// S9: Nothing lost (U2, T1)
// ===========================================================================

test('handoff S9a: switch copies open WORK/ANSWER at start (incl. ANSWER turned UNVERIFIABLE) and post-start events even if confirmed with standing or set-back clock, skips pre-start confirmed/ASSIGN/CHECK/RELEASE, ends open originals REDIRECTED, 0 POST to predecessor afterwards (R2 K5, M-copy-late-missing, M-copy-by-time, M-copy-confirmed, M-redirect-retry)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(1), childId = uid(2), succId = uid(3);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
      { id: childId, title: 'Worker', computerId: COMP_MAIN },
      { id: succId, title: 'Successor', computerId: COMP_SUCC },
    ]);

    // Real start + team add + ASSIGN ACK + confirmed initial WORK
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);
    const taskFile = path.join(ws.workDir, 'task-s9a.txt');
    await fsp.writeFile(taskFile, 'Confirmed before start', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 110 });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps), EXIT.OK);
    const rAssign = await deliverText(ws.childHome, ws.workDir, childId, eAdd.posts()[0].body.text, { routes, clock, uuidStart: 120 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: 130 });
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 140 });
    await runCli(['status'], eStatus.deps);
    const work1Body = eStatus.posts().find((p) => p.path === msgsPath(childId)).body.text;
    const work1Id = extractBodyText(work1Body).hdr.eventId;
    const rW1 = await deliverText(ws.childHome, ws.workDir, childId, work1Body, { routes, clock, uuidStart: 150 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rW1.posts()[0].body.text, { routes, clock, uuidStart: 160 });

    const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
    const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
    const seat = proj.slots[0];
    const assignId = seat.events.find((e) => e.typ === 'ASSIGN').eventId;

    // Two open ANSWERs before start: ansOpen stays open, ansUnproven becomes UNVERIFIABLE before switch
    const { ansEvId: evAnsOpen } = await askAndAnswer(ws, {
      routes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Open Q1', ansText: 'Open Answer 1', clock, uuidBase: 200, confirmAnswer: false,
    });
    const { ansEvId: evAnsUnproven } = await askAndAnswer(ws, {
      routes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Unproven Q2', ansText: 'Answer that turns unproven', clock, uuidBase: 230, confirmAnswer: false,
    });

    // Add 1 open WORK and 1 CHECK event on seat before start, plus a free MSG in outbox
    const pSeed = await readJson(projFile);
    const evWorkOpen = uid(260);
    const work2Msg = buildMessage({
      typ: 'WORK', eventId: evWorkOpen, projectId: proj.projectId, from: mainId,
      target: childId, roleId: seat.roleId, name: proj.name, text: 'Open work at start',
    });
    pSeed.slots[0].events.push({
      eventId: evWorkOpen, typ: 'WORK', kind: 'slot',
      target: { sessionId: childId, name: seat.name }, header: work2Msg.header, body: work2Msg.body,
      createdAt: new Date(clock.t).toISOString(), firstAttemptAt: new Date(clock.t).toISOString(),
      deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });
    const evCheck = uid(261);
    const chkMsg = buildMessage({
      typ: 'CHECK', eventId: evCheck, projectId: proj.projectId, from: mainId,
      target: childId, roleId: seat.roleId, name: proj.name, text: 'model check',
    });
    pSeed.slots[0].events.push({
      eventId: evCheck, typ: 'CHECK', kind: 'slot',
      target: { sessionId: childId, name: seat.name }, header: chkMsg.header, body: chkMsg.body,
      createdAt: new Date(clock.t).toISOString(), firstAttemptAt: new Date(clock.t).toISOString(),
      deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });
    await writeJson(projFile, pSeed);

    // Free MSG in outbox (must never be copied)
    const freeFile = path.join(ws.workDir, 'free-s9a.txt');
    await fsp.writeFile(freeFile, 'Free message not slot\n', 'utf8');
    const eFree = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 270 });
    await runCli(['send', childId, '--file', freeFile], eFree.deps);
    const freeMsgId = extractBodyText(eFree.posts()[0].body.text).hdr.eventId;

    // Start handoff at T0 and drive to RECORD
    const recFile = path.join(ws.workDir, 'rec-s9a.json');
    await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eH = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps), eH.err, 'handoff start');
    const rOffer = await deliverText(ws.succHome, ws.workDir, succId, eH.posts()[0].body.text, { routes, clock, uuidStart: 310 });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: 320 });
    const rData = await deliverText(ws.succHome, ws.workDir, succId, rAck.posts().find((p) => p.path === msgsPath(succId)).body.text, { routes, clock, uuidStart: 330 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 340 });
    const handoffId = (await readJson(projFile)).handoffs[0].handoffId;

    // Turn evAnsUnproven into UNVERIFIABLE before switch (shorten its deadlineAt, tick at T0 + 2 min)
    const pMod = await readJson(projFile);
    pMod.slots[0].events.find((e) => e.eventId === evAnsUnproven).deadlineAt = new Date(T0 + 1 * MIN).toISOString();
    await writeJson(projFile, pMod);
    clock.t = T0 + 2 * MIN;
    await runCli(['tick'], makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 }).deps);
    assert.equal(
      (await readJson(projFile)).slots[0].events.find((e) => e.eventId === evAnsUnproven).endState,
      'UNVERIFIABLE',
    );
    const eDrain = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 355 });
    assertStateInTemp(ws.mainHome, ['status'], eDrain.deps);
    assert.equal(await runCli(['status'], eDrain.deps), EXIT.UNPROVEN, `drain held report: ${JSON.stringify(eDrain.err)}`);
    assert.equal(
      eDrain.out.some((l) => l.includes(evAnsUnproven) && l.includes('UNVERIFIABLE')),
      true,
      `status must report held UNVERIFIABLE for evAnsUnproven: ${eDrain.out.join('\n')}`,
    );
    assert.equal(eDrain.calls.length, 0, 'status drain after tick must make 0 REST calls');

    // Post-start event #1 with STANDING clock (T0) -> confirmed by predecessor (M-copy-late-missing)
    clock.t = T0;
    const { ansEvId: evAnsPostStanding } = await askAndAnswer(ws, {
      routes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Post-start standing Q', ansText: 'Post-start standing Answer', clock, uuidBase: 360, confirmAnswer: true,
    });

    // Post-start event #2 with SET-BACK clock (T0 - 10 min < handoff.createdAt) -> confirmed by predecessor (R2 K5, M-copy-by-time)
    clock.t = T0 - 10 * MIN;
    const { ansEvId: evAnsPostBack } = await askAndAnswer(ws, {
      routes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Post-start back-clock Q', ansText: 'Post-start back-clock Answer', clock, uuidBase: 400, confirmAnswer: true,
    });

    // Confirm and switch at T0 + 5 min
    clock.t = T0 + 5 * MIN;
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 450 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'confirm');
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts()[0].body.text, { routes, clock, uuidStart: 470 });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

    // Exactly one RELEASE POST to predecessor after copies, with handoff=<id> successor=<succ>
    const allSwPosts = rSw.posts();
    const predPosts = allSwPosts.filter((p) => p.path === msgsPath(childId));
    assert.equal(predPosts.length, 1, 'must send exactly 1 release POST to predecessor');
    const predIdx = allSwPosts.indexOf(predPosts[0]);
    const lastCopyIdx = allSwPosts.reduce((acc, p, idx) => {
      const typ = parseHeader(p.body.text.split('\n')[0])?.typ;
      return p.path === msgsPath(succId) && (typ === 'WORK' || typ === 'ANSWER') ? idx : acc;
    }, -1);
    assert.equal(lastCopyIdx >= 0 && predIdx > lastCopyIdx, true, 'predecessor release POST must come after copies');
    const predParsed = extractBodyText(predPosts[0].body.text);
    assert.equal(predParsed.hdr.typ, 'RELEASE');
    assert.equal(predParsed.text.includes(`handoff=${handoffId} successor=${succId}`), true, `release text must include handoff and successor: ${predParsed.text}`);

    const pFinal = await readJson(projFile);
    const finalEvs = pFinal.slots[0].events;
    const copies = finalEvs.filter((e) => e.copyOf);
    const copiedIds = copies.map((e) => e.copyOf).sort();
    const expectedCopied = [evWorkOpen, evAnsOpen, evAnsUnproven, evAnsPostStanding, evAnsPostBack].sort();
    assert.deepEqual(copiedIds, expectedCopied, `copied originals mismatch: got ${JSON.stringify(copiedIds)}`);

    // Excluded types never copied
    for (const excluded of [assignId, work1Id, evCheck, freeMsgId]) {
      assert.equal(copiedIds.includes(excluded), false, `must not copy ${excluded}`);
    }
    assert.equal(copies.every((c) => c.target.sessionId === succId && c.eventId !== c.copyOf), true);
    for (const c of copies) {
      const { text } = extractBodyText(c.body);
      assert.equal(text.split('\n')[0], `copy_of=${c.copyOf}`);
      assert.equal(text.split('\n')[1], '');
    }

    // Open originals ended REDIRECTED; already-ended originals keep their endState
    assert.equal(finalEvs.find((e) => e.eventId === evWorkOpen).endState, 'REDIRECTED');
    assert.equal(finalEvs.find((e) => e.eventId === evAnsOpen).endState, 'REDIRECTED');
    assert.equal(finalEvs.find((e) => e.eventId === evAnsUnproven).endState, 'UNVERIFIABLE');
    assert.equal(finalEvs.find((e) => e.eventId === evAnsPostStanding).endState, 'CONFIRMED');
    assert.equal(finalEvs.find((e) => e.eventId === evAnsPostBack).endState, 'CONFIRMED');

    // Advance 15 min and tick -> 0 WORK/ANSWER POST to predecessor (REDIRECTED never retried, M-redirect-retry)
    clock.t = T0 + 20 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    await runCli(['tick'], eTick.deps);
    assert.equal(
      eTick.posts().filter((p) => {
        const typ = parseHeader(p.body.text.split('\n')[0])?.typ;
        return p.path === msgsPath(childId) && (typ === 'WORK' || typ === 'ANSWER');
      }).length,
      0,
      'must never retry REDIRECTED slot events to predecessor (M-redirect-retry)',
    );
  });
});

test('handoff S9b: copy of a copy carries copyOf once; crash after switch write before first copy POST sends every copy once on next tick (M-copy-nested, M-copy-nolock)', { timeout: CASE_MS }, async () => {
  // 1) Copy of a copy on second handoff carries copyOf once (M-copy-nested)
  await withTempWorkspace(async (ws) => {
    const succ2Id = uid(4);
    const succ2Home = path.join(ws.root, 'home-succ2');
    await fsp.mkdir(succ2Home, { recursive: true });
    const ctx = await driveToPhase(ws, {
      phase: 'CONFIRMED', confirmWork: false,
      extraSessions: [{ id: succ2Id, title: 'Successor2', computerId: COMP_SUCC }],
    });
    const { routes, projFile, seat, mainId, succId, okBody, clock } = ctx;
    const origWorkId = (await readJson(projFile)).slots[0].events.find((e) => e.typ === 'WORK').eventId;

    // Switch #1: child -> succ
    const rSw1 = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    assert.equal(rSw1.code, EXIT.OK);
    const ack1 = rSw1.posts().find((p) => p.path === msgsPath(succId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'ACK');
    await deliverText(ws.succHome, ws.workDir, succId, ack1.body.text, { routes, clock, uuidStart: 510 });
    const copy1 = (await readJson(projFile)).slots[0].events.find((e) => e.copyOf === origWorkId);
    assert.ok(copy1, 'expected copy1 after first switch');

    // Switch #2: succ -> succ2 while copy1 is still open
    const { rSwitch: rSw2 } = await runFullHandoff(ws, {
      routes, projFile, seatName: seat.name, mainId, fromHome: ws.succHome, toHome: succ2Home, toId: succ2Id, clock, uuidBase: 600,
    });
    const copy2Post = rSw2.posts().find((p) => p.path === msgsPath(succ2Id) && parseHeader(p.body.text.split('\n')[0])?.typ === 'WORK');
    assert.ok(copy2Post, 'expected copy2 WORK POST to succ2');
    const { text: copy2Text } = extractBodyText(copy2Post.body.text);
    const copyLines = copy2Text.match(/^copy_of=/gm) ?? [];
    assert.equal(copyLines.length, 1, `copy of a copy must have exactly 1 copyOf line (M-copy-nested), got:\n${copy2Text}`);
    const pFinal = await readJson(projFile);
    const copy2 = pFinal.slots[0].events.find((e) => e.target.sessionId === succ2Id && e.typ === 'WORK');
    assert.equal(copy2.copyOf === copy1.eventId || copy2.copyOf === origWorkId, true);
    assert.equal(copy2Text.split('\n')[0], `copy_of=${copy2.copyOf}`);
    assert.equal(copy2Text.includes('Primary seat task'), true);
    assert.equal(pFinal.slots[0].events.find((e) => e.eventId === copy1.eventId).endState, 'REDIRECTED');
  });

  // 2) Crash after switch write before first copy POST -> next tick sends each copy exactly once (M-copy-nolock)
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, projFile, mainId, succId, okBody, clock } = ctx;
    let projRenames = 0;
    const rCrash = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, {
      routes, clock, uuidStart: 500,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (normPath(dst) === normPath(projFile)) {
            projRenames += 1;
            if (projRenames === 2) throw Object.assign(new Error('CRASH_BEFORE_COPY_POST'), { code: 'EIO' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(rCrash.posts().length, 0, 'crash happened before first copy POST');
    const pCrashed = await readJson(projFile);
    assert.equal(pCrashed.handoffs[0].state, 'SWITCHED');
    const plannedCopy = pCrashed.slots[0].events.find((e) => e.copyOf);
    assert.ok(plannedCopy, 'copy must be saved in the switch write');
    assert.equal(plannedCopy.attempts.length, 0);

    // Next tick sends every planned copy exactly once
    const eTick1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 550 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick1.deps);
    await runCli(['tick'], eTick1.deps);
    const workPosts = eTick1.posts().filter((p) => p.path === msgsPath(succId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'WORK');
    assert.equal(workPosts.length, 1, 'tick must send the unsent copy exactly once (M-copy-nolock)');
    assert.equal(extractBodyText(workPosts[0].body.text).hdr.eventId, plannedCopy.eventId);

    // Immediate second tick sends 0 POSTs
    const eTick2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 560 });
    await runCli(['tick'], eTick2.deps);
    assert.equal(eTick2.posts().length, 0);
  });
});

test('handoff S9c: late ACK on REDIRECTED logs REDIRECTED copy=<id8> with event exit 0 (alone process exit 0); failing pre-run event raises process exit to 1 (R3 on R2-09, M-redirect-exit, M-exit-swallow)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, mainStateDir, projFile, mainId, childId, okBody, clock } = ctx;
    const origWorkId = (await readJson(projFile)).slots[0].events.find((e) => e.typ === 'WORK').eventId;

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const copyEv = (await readJson(projFile)).slots[0].events.find((e) => e.copyOf === origWorkId);
    assert.ok(copyEv);

    // 1) Alone: late ACK from predecessor on REDIRECTED -> process exit 0 and exact log line (M-redirect-exit)
    const lateAck = buildReply({ typ: 'ACK', ref: origWorkId, from: childId, target: mainId });
    const rAlone = await deliverText(ws.mainHome, ws.workDir, mainId, lateAck, { routes, clock, uuidStart: 520 });
    assert.equal(rAlone.code, EXIT.OK, `late ACK on REDIRECTED alone must exit 0 (M-redirect-exit), got ${rAlone.code}`);
    assert.equal(
      rAlone.out.join('\n').includes(`receive: e=${origWorkId} REDIRECTED copy=${copyEv.eventId.slice(0, 8)}`),
      true,
      `missing REDIRECTED copy line:\n${rAlone.out.join('\n')}`,
    );
    const evAfter = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === origWorkId);
    assert.equal(evAfter.endState, 'REDIRECTED');
    assert.equal(evAfter.log.length, 1);

    // 2) With a failing due outbox event in pre-run -> process exit 1 (R3 on R2-09, M-exit-swallow)
    const expiredEvId = uid(590);
    const { header, body } = buildMessage({ typ: 'MSG', eventId: expiredEvId, target: childId, text: 'expired free' });
    await writeJson(path.join(mainStateDir, 'outbox', `${expiredEvId}.json`), {
      formatVersion: FORMAT_VERSION, eventId: expiredEvId, typ: 'MSG', kind: 'free',
      target: { sessionId: childId, name: 'Worker' }, header, body,
      createdAt: new Date(clock.t - 120 * MIN).toISOString(),
      firstAttemptAt: null,
      deadlineAt: new Date(clock.t - 10 * MIN).toISOString(),
      attempts: [], state: 'PLANNED', endState: null, log: [],
    });

    const rWithPreFail = await deliverText(ws.mainHome, ws.workDir, mainId, lateAck, { routes, clock, uuidStart: 530 });
    assert.equal(rWithPreFail.code, EXIT.FAIL, `pre-run failure must raise process exit to 1 (M-exit-swallow), got ${rWithPreFail.code}`);
    assert.equal(
      rWithPreFail.out.join('\n').includes(`receive: e=${origWorkId} REDIRECTED copy=${copyEv.eventId.slice(0, 8)}`),
      true,
    );
  });
});

// ===========================================================================
// S10: Questions over the role (U3, U4)
// ===========================================================================

test('handoff S10a: U3/U4 — predecessor question after switch (1019 chars) and open question at switch get ACK to asker and full U4 block in ANSWER to successor; successor own question answered without block; foreign session gets NACK without entry (M-question-pred, M-question-any, M-block-missing, M-block-self)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const strangerId = uid(77);
    const ctx = await driveToPhase(ws, {
      phase: 'CONFIRMED', confirmWork: true,
      extraSessions: [{ id: strangerId, title: 'Stranger', computerId: COMP_SUCC }],
    });
    const { routes, projFile, proj, seat, mainId, childId, succId, okBody, clock } = ctx;

    // Open question asked by predecessor before switch
    const eQOpen = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 450 });
    await runCli(['question', 'Pre-switch open question text'], eQOpen.deps);
    const rQOpen = await deliverText(ws.mainHome, ws.workDir, mainId, eQOpen.posts()[0].body.text, { routes, clock, uuidStart: 455 });
    assert.equal(rQOpen.code, EXIT.OK);
    const qOpenId = (await readJson(projFile)).questions[0].questionId;

    // Complete switch and successor membership
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 460 });
    assert.equal(rSw.code, EXIT.OK);
    await deliverText(ws.succHome, ws.workDir, succId, rSw.posts().find((p) => p.path === msgsPath(succId)).body.text, { routes, clock, uuidStart: 465 });

    // 1) Predecessor asks a 1019-char question AFTER the switch (not in record) -> ACK to predecessor, stored (M-question-pred)
    const longQText = 'L'.repeat(1010) + '-END-1019';
    assert.equal(longQText.length, 1019);
    const eQPost = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 470 });
    await runCli(['question', longQText], eQPost.deps);
    const qPostBody = eQPost.posts()[0].body.text;
    const qPostEvId = extractBodyText(qPostBody).hdr.eventId;
    const rQPost = await deliverText(ws.mainHome, ws.workDir, mainId, qPostBody, { routes, clock, uuidStart: 475 });
    assert.equal(rQPost.code, EXIT.OK, `predecessor question after switch must be accepted (M-question-pred): ${JSON.stringify(rQPost.err)}`);
    const ackPred = extractBodyText(rQPost.posts().find((p) => p.path === msgsPath(childId)).body.text);
    assert.equal(ackPred.hdr.typ, 'ACK');
    assert.equal(ackPred.hdr.ref, qPostEvId);
    const qPostEntry = (await readJson(projFile)).questions.find((q) => q.eventId === qPostEvId);
    assert.ok(qPostEntry, 'predecessor question must be stored');
    assert.equal(qPostEntry.text, longQText);

    // 2) Foreign session question -> NACK UNASSIGNED, no question entry (M-question-any)
    const qCountBefore = (await readJson(projFile)).questions.length;
    const foreignQ = buildMessage({
      typ: 'QUESTION', eventId: uid(480), projectId: proj.projectId, from: strangerId,
      target: mainId, roleId: seat.roleId, name: 'Stranger', text: 'Intruder question',
    }).body;
    const rForeign = await deliverText(ws.mainHome, ws.workDir, mainId, foreignQ, { routes, clock, uuidStart: 485 });
    assert.equal(rForeign.code, EXIT.FAIL, 'foreign session question must be rejected (M-question-any)');
    const nackF = extractBodyText(rForeign.posts().find((p) => p.path === msgsPath(strangerId)).body.text);
    assert.equal(nackF.hdr.typ, 'NACK');
    assert.equal(nackF.text.trim(), 'reason=UNASSIGNED');
    assert.equal((await readJson(projFile)).questions.length, qCountBefore);

    // 3) Answer predecessor's post-switch 1019-char question -> POST to successor with exact U4 block (M-block-missing)
    const eAnsPost = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 490 });
    await runCli(['answer', qPostEntry.questionId, '--source', 'user', 'Decision for 1019q'], eAnsPost.deps);
    const ansPost1 = eAnsPost.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ansPost1, 'answer must go to current holder succId');
    const { text: ansText1 } = extractBodyText(ansPost1.body.text);
    const expectedBlock1 = `\n\n--- question from ${childId.slice(0, 8)} ---\n${longQText}`;
    assert.equal(ansText1.endsWith(expectedBlock1), true, `missing exact U4 block (M-block-missing):\n${ansText1.slice(0, 200)}`);

    // 4) Answer pre-switch open question -> POST to successor with exact U4 block
    const eAnsOpen = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    await runCli(['answer', qOpenId, '--source', 'user', 'Decision for open q'], eAnsOpen.deps);
    const ansPost2 = eAnsOpen.posts().find((p) => p.path === msgsPath(succId));
    assert.ok(ansPost2);
    const { text: ansText2 } = extractBodyText(ansPost2.body.text);
    assert.equal(ansText2.endsWith(`\n\n--- question from ${childId.slice(0, 8)} ---\nPre-switch open question text`), true);

    // 5) Successor asks its own question -> answered WITHOUT U4 block (M-block-self)
    const eQSelf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 510 });
    await runCli(['question', 'Successor own question'], eQSelf.deps);
    const rQSelf = await deliverText(ws.mainHome, ws.workDir, mainId, eQSelf.posts()[0].body.text, { routes, clock, uuidStart: 515 });
    assert.equal(rQSelf.code, EXIT.OK);
    const qSelfId = (await readJson(projFile)).questions.at(-1).questionId;
    const eAnsSelf = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    await runCli(['answer', qSelfId, '--source', 'user', 'Self answer body'], eAnsSelf.deps);
    const { text: ansTextSelf } = extractBodyText(eAnsSelf.posts().find((p) => p.path === msgsPath(succId)).body.text);
    assert.equal(ansTextSelf.includes('--- question from '), false, `answer to asking session must not include U4 block (M-block-self):\n${ansTextSelf}`);
  });
});

test('handoff S10b: U4 — copy of an ANSWER gets the question block on first handoff and does not duplicate it on a second handoff (M-block-twice)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const succ2Id = uid(4);
    const succ2Home = path.join(ws.root, 'home-succ2');
    await fsp.mkdir(succ2Home, { recursive: true });
    const ctx = await driveToPhase(ws, {
      phase: 'RECORD', confirmWork: true,
      extraSessions: [{ id: succ2Id, title: 'Successor2', computerId: COMP_SUCC }],
    });
    const { routes, projFile, seat, mainId, childId, succId, handoffId, clock } = ctx;

    // Predecessor asks question and main answers predecessor (NO U4 block yet, leave ANSWER open)
    await askAndAnswer(ws, {
      routes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Question copied twice', ansText: 'Answer to copy twice', clock, uuidBase: 450, confirmAnswer: false,
    });

    // Switch #1: child -> succ
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 480 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'confirm');
    const rSw1 = await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts()[0].body.text, { routes, clock, uuidStart: 490 });
    assert.equal(rSw1.code, EXIT.OK);
    const copy1Post = rSw1.posts().find((p) => p.path === msgsPath(succId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'ANSWER');
    assert.ok(copy1Post, 'expected ANSWER copy on first switch');
    const { text: copy1Text } = extractBodyText(copy1Post.body.text);
    const marker = `--- question from ${childId.slice(0, 8)} ---`;
    assert.equal(copy1Text.split(marker).length - 1, 1, `copy1 must carry U4 block once:\n${copy1Text}`);
    assert.equal(copy1Text.includes('Question copied twice'), true);

    // Deliver switch ACK so succ is member, leave copy1 open, then run handoff #2: succ -> succ2
    const ack1 = rSw1.posts().find((p) => p.path === msgsPath(succId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'ACK');
    await deliverText(ws.succHome, ws.workDir, succId, ack1.body.text, { routes, clock, uuidStart: 500 });

    const { rSwitch: rSw2 } = await runFullHandoff(ws, {
      routes, projFile, seatName: seat.name, mainId, fromHome: ws.succHome, toHome: succ2Home, toId: succ2Id, clock, uuidBase: 600,
    });
    const copy2Post = rSw2.posts().find((p) => p.path === msgsPath(succ2Id) && parseHeader(p.body.text.split('\n')[0])?.typ === 'ANSWER');
    assert.ok(copy2Post, 'expected ANSWER copy on second switch');
    const { text: copy2Text } = extractBodyText(copy2Post.body.text);
    assert.equal(copy2Text.split(marker).length - 1, 1, `second handoff must NOT duplicate U4 block (M-block-twice):\n${copy2Text}`);
    assert.equal(copy2Text.endsWith(`\n\n${marker}\nQuestion copied twice`), true);
  });
});

// ===========================================================================
// S15: Copies before release and on closing (U5)
// ===========================================================================

test('handoff S15a: open copy blocks team release with OPEN_COPIES (7) and no RELEASE; --discard-copies ends copy FAILED(RELEASED) and adds RELEASE in 1 write; ACKed copy does not block (M-release-copies, M-release-split)', { timeout: CASE_MS }, async () => {
  // 1) Open copy blocks team release; --discard-copies ends copy and queues RELEASE in ONE atomic project write
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, projFile, seat, mainId, succId, okBody, clock } = ctx;
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const copyEv = (await readJson(projFile)).slots[0].events.find((e) => e.copyOf);
    assert.ok(copyEv && !copyEv.endState, 'copy must be open (POST accepted, no ACK)');
    const rawBeforeRel = await fsp.readFile(projFile);

    // team release without --discard-copies -> OPEN_COPIES, 7, 0 POST, copy id8 on its own line (M-release-copies)
    const eBlock = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['team', 'release', seat.name], eBlock.deps);
    const codeBlock = await runCli(['team', 'release', seat.name], eBlock.deps);
    assert.equal(codeBlock, EXIT.REJECTED, `open copy must block team release (M-release-copies), got ${codeBlock}`);
    assert.match(eBlock.err.join('\n'), /^OPEN_COPIES:/m);
    assert.equal(eBlock.posts().length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBeforeRel);
    const blockLines = [...eBlock.out, ...eBlock.err];
    assert.equal(
      blockLines.some((l) => l.includes(copyEv.eventId.slice(0, 8))),
      true,
      `OPEN_COPIES must list copy id8 ${copyEv.eventId.slice(0, 8)}, got: ${JSON.stringify(blockLines)}`,
    );

    // team release --discard-copies -> copy FAILED(RELEASED) and RELEASE in SAME write (M-release-split)
    const projWriteSnaps = [];
    const eForce = makeEnv(ws.mainHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (normPath(dst) === normPath(projFile)) {
            projWriteSnaps.push(JSON.parse(await fsp.readFile(src, 'utf8')));
          }
          return orig(src, dst);
        },
      },
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', seat.name, '--discard-copies'], eForce.deps);
    const codeForce = await runCli(['team', 'release', seat.name, '--discard-copies'], eForce.deps);
    assert.equal(codeForce, EXIT.OK, `team release --discard-copies failed: ${JSON.stringify(eForce.err)}`);
    assert.equal(eForce.posts().length, 1);
    assert.equal(eForce.posts()[0].path, msgsPath(succId));
    assert.equal(parseHeader(eForce.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');

    assert.ok(projWriteSnaps.length >= 1, 'expected at least 1 project write');
    const firstWriteSlot = projWriteSnaps[0].slots[0];
    const firstWriteCopy = firstWriteSlot.events.find((e) => e.eventId === copyEv.eventId);
    const firstWriteRel = firstWriteSlot.events.find((e) => e.typ === 'RELEASE');
    assert.equal(
      firstWriteCopy?.endState,
      'FAILED(RELEASED)',
      'first write must already mark copy FAILED(RELEASED) (M-release-split)',
    );
    assert.ok(firstWriteRel, 'first write must ALSO contain the new RELEASE event in the same write (M-release-split)');
    assert.equal(firstWriteSlot.state, 'RELEASING');

    const forceLines = [...eForce.out, ...eForce.err];
    assert.equal(
      forceLines.some((l) => l.includes(copyEv.eventId.slice(0, 8))),
      true,
      `--discard-copies output must include copy id8 ${copyEv.eventId.slice(0, 8)}, got: ${JSON.stringify(forceLines)}`,
    );
  });

  // 2) Copy with ACK does NOT block team release
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, projFile, seat, mainId, succId, okBody, clock } = ctx;
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    const copyEv = (await readJson(projFile)).slots[0].events.find((e) => e.copyOf);
    await deliverText(
      ws.mainHome, ws.workDir, mainId,
      buildReply({ typ: 'ACK', ref: copyEv.eventId, from: succId, target: mainId }),
      { routes, clock, uuidStart: 510 },
    );
    assert.equal((await readJson(projFile)).slots[0].events.find((e) => e.eventId === copyEv.eventId).endState, 'CONFIRMED');

    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['team', 'release', seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.equal(eRel.posts().length, 1);
  });
});

test('handoff S15b: project closing ends open copies FAILED(CLOSING) in same write as RELEASE, reported in silent tick -> next interactive run; ordinary open WORK unchanged (M-close-copies)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const child2Id = uid(6);
    const child2Home = path.join(ws.root, 'home-child2');
    await fsp.mkdir(child2Home, { recursive: true });
    const ctx = await driveToPhase(ws, {
      phase: 'CONFIRMED', confirmWork: false,
      extraSessions: [{ id: child2Id, title: 'Worker2', computerId: COMP_MAIN }],
    });
    const { routes, projFile, mainId, succId, okBody, clock } = ctx;

    // Complete switch on seat 1 -> seat 1 has an open copy evCopy
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const copyEv = (await readJson(projFile)).slots[0].events.find((e) => e.copyOf);
    assert.ok(copyEv && !copyEv.endState);

    // Add seat 2 with an ordinary non-copy open WORK event
    const task2 = path.join(ws.workDir, 'task2.txt');
    await fsp.writeFile(task2, 'Ordinary work on seat 2', 'utf8');
    const eAdd2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['team', 'add', '--existing', child2Id, '--model', 'unchanged', '--text-file', task2], eAdd2.deps), EXIT.OK);
    const rAssign2 = await deliverText(child2Home, ws.workDir, child2Id, eAdd2.posts()[0].body.text, { routes, clock, uuidStart: 530 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAssign2.posts()[0].body.text, { routes, clock, uuidStart: 540 });
    const eSendW2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 550 });
    await runCli(['status'], eSendW2.deps);
    const ordWorkEv = (await readJson(projFile)).slots[1].events.find((e) => e.typ === 'WORK');
    assert.ok(ordWorkEv && !ordWorkEv.endState && !ordWorkEv.copyOf);

    // Trigger real closing (MAIN_ARCHIVED): local archive evidence + home omitting mainId
    const archFile = path.join(ws.mainHome, '.' + 'factory', 'sessions', 'sub', `${mainId}.settings.json`);
    await writeJson(archFile, { archivedAt: new Date(clock.t).toISOString() });
    const closingRoutes = {
      ...routes,
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [], pagination: { hasMore: false, nextCursor: null } },
      },
    };

    const projWriteSnaps = [];
    const eTick = makeEnv(ws.mainHome, {
      routes: closingRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 570,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (normPath(dst) === normPath(projFile)) {
            projWriteSnaps.push(JSON.parse(await fsp.readFile(src, 'utf8')));
          }
          return orig(src, dst);
        },
      },
    });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    assert.deepEqual(eTick.out, [], 'tick must stay silent');
    assert.deepEqual(eTick.err, [], 'tick must stay silent');

    // Verify 5a write ended copy FAILED(CLOSING) in same write as RELEASE (M-close-copies)
    const prepSnap = projWriteSnaps.find((snap) => snap.slots[0].events.some((e) => e.typ === 'RELEASE'));
    assert.ok(prepSnap, 'expected 5a closing write queuing RELEASE for seat 1');
    assert.equal(
      prepSnap.slots[0].events.find((e) => e.eventId === copyEv.eventId)?.endState,
      'FAILED(CLOSING)',
      'open copy must end FAILED(CLOSING) in same write as RELEASE (M-close-copies)',
    );
    // Ordinary open WORK on seat 2 is NOT ended FAILED(CLOSING)
    const pAfterTick = await readJson(projFile);
    assert.equal(
      pAfterTick.slots[1].events.find((e) => e.eventId === ordWorkEv.eventId)?.endState,
      null,
      'ordinary open WORK must stay open on close as today',
    );
    assert.equal(pAfterTick.slots[0].events.find((e) => e.eventId === copyEv.eventId)?.endState, 'FAILED(CLOSING)');

    // Next interactive run reports the held FAILED(CLOSING) end state once
    const eStatus1 = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600 });
    assertStateInTemp(ws.mainHome, ['status'], eStatus1.deps);
    await runCli(['status'], eStatus1.deps);
    const out1 = eStatus1.out.join('\n');
    assert.equal(
      out1.includes(copyEv.eventId) && out1.includes('FAILED(CLOSING)'),
      true,
      `next interactive run must report copy FAILED(CLOSING), got:\n${out1}`,
    );

    const eStatus2 = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 610 });
    await runCli(['status'], eStatus2.deps);
    assert.equal(eStatus2.out.join('\n').includes(copyEv.eventId), false, 'held report must print only once');
  });
});

test('handoff S7e: HANDOFF_OK closes open HANDOFF_DATA as CONFIRMED, leaves already-closed and other-handoffId HANDOFF_DATA untouched, and keeps late ACK/NACK log-only', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    // Drive to OFFER, then deliver HANDOFF_DATA to successor without delivering its ACK back to main
    const ctx = await driveToPhase(ws, { phase: 'OFFER', confirmWork: true });
    const { routes, projFile, mainId, succId, handoffId, offerBody, clock } = ctx;

    const rOffer = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 320 });
    assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
    const rMainOfferAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: 340 });
    assert.equal(rMainOfferAck.code, EXIT.OK, JSON.stringify(rMainOfferAck.err));
    const dataBody = rMainOfferAck.posts().find((p) => p.path === msgsPath(succId)).body.text;
    const rData = await deliverText(ws.succHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 360 });
    assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
    const lateDataAckBody = rData.posts()[0].body.text;

    // Inject an already-closed HANDOFF_DATA (same handoffId) and an open HANDOFF_DATA (other handoffId)
    const pBefore = await readJson(projFile);
    const openDataEv = pBefore.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA' && e.handoffId === handoffId);
    assert.ok(openDataEv, 'expected open HANDOFF_DATA event before switch');
    assert.equal(openDataEv.state, 'OPEN');
    assert.equal(openDataEv.endState, null);

    const alreadyClosedId = uid(881);
    const otherOpenId = uid(882);
    const otherHandoffId = uid(883);
    pBefore.slots[0].events.push(
      { ...openDataEv, eventId: alreadyClosedId, state: 'DONE', endState: 'FAILED(DEADLINE)' },
      { ...openDataEv, eventId: otherOpenId, handoffId: otherHandoffId, state: 'OPEN', endState: null },
    );
    await writeJson(projFile, pBefore);

    // Successor confirms and sends HANDOFF_OK while main's HANDOFF_DATA is still OPEN
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'handoff confirm');
    const okBody = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

    const pAfter = await readJson(projFile);
    assert.equal(pAfter.handoffs[0].state, 'SWITCHED');
    const switchedDataEv = pAfter.slots[0].events.find((e) => e.eventId === openDataEv.eventId);
    assert.equal(switchedDataEv.state, 'DONE');
    assert.equal(switchedDataEv.endState, 'CONFIRMED');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === alreadyClosedId).endState, 'FAILED(DEADLINE)');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === otherOpenId).state, 'OPEN');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === otherOpenId).endState, null);

    // Late ACK and late NACK to the closed HANDOFF_DATA stay log-only and keep CONFIRMED / SWITCHED
    const rLateAck = await deliverText(ws.mainHome, ws.workDir, mainId, lateDataAckBody, { routes, clock, uuidStart: 520 });
    assert.equal(rLateAck.code, EXIT.OK, JSON.stringify(rLateAck.err));
    const lateNackBody = buildReply({ typ: 'NACK', ref: openDataEv.eventId, from: succId, target: mainId, reason: 'UNKNOWN_TYPE' });
    const rLateNack = await deliverText(ws.mainHome, ws.workDir, mainId, lateNackBody, { routes, clock, uuidStart: 530 });
    assert.equal(rLateNack.code, EXIT.OK, JSON.stringify(rLateNack.err));

    const pLate = await readJson(projFile);
    const evLate = pLate.slots[0].events.find((e) => e.eventId === openDataEv.eventId);
    assert.equal(evLate.state, 'DONE');
    assert.equal(evLate.endState, 'CONFIRMED');
    assert.deepEqual(evLate.log.map((l) => l.typ), ['ACK', 'NACK']);
    assert.equal(pLate.handoffs[0].state, 'SWITCHED');
  });
});

test('handoff S7f: immediate copy and PREDECESSOR_RELEASE failures (HTTP 403) during HANDOFF_OK print once, omit reportPending, and do not duplicate on next wsr status', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, projFile, mainId, childId, succId, okBody, clock } = ctx;

    const fail403Routes = {
      ...routes,
      [`POST ${msgsPath(succId)}`]: (rec) => {
        const hdr = parseHeader(String(rec.body?.text ?? '').split('\n')[0]);
        if (hdr?.typ === 'WORK') return { status: 403, json: { error: 'forbidden' } };
        return { status: 200, json: { ok: true } };
      },
      [`POST ${msgsPath(childId)}`]: (rec) => {
        const hdr = parseHeader(String(rec.body?.text ?? '').split('\n')[0]);
        if (hdr?.typ === 'RELEASE') return { status: 403, json: { error: 'forbidden' } };
        return { status: 200, json: { ok: true } };
      },
      'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
    };

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes: fail403Routes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.FAIL, `wsr receive must exit 1 on failed copy POST, got ${rSw.code}`);

    const pAfter = await readJson(projFile);
    const copyEv = pAfter.slots[0].events.find((e) => e.copyOf);
    const entEv = pAfter.slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.ok(copyEv && entEv, 'both copy and PREDECESSOR_RELEASE events must be persisted');
    assert.equal(copyEv.endState, 'FAILED(NO_ACCESS)');
    assert.equal(entEv.endState, 'FAILED(NO_ACCESS)');
    assert.equal(Object.hasOwn(copyEv, 'reportPending'), false, 'failed copy must not persist reportPending');
    assert.equal(Object.hasOwn(entEv, 'reportPending'), false, 'failed PREDECESSOR_RELEASE must not persist reportPending');

    const swOut = rSw.out.join('\n');
    assert.equal(swOut.includes(copyEv.eventId) && swOut.includes('FAILED(NO_ACCESS)'), true, `receive stdout must print failed copy:\n${swOut}`);
    assert.equal(swOut.includes(entEv.eventId), true, `receive stdout must print failed PREDECESSOR_RELEASE:\n${swOut}`);

    // Next wsr status must not re-emit either failure
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK, `status must exit 0:\n${eStatus.out.join('\n')}`);
    const statusOut = eStatus.out.join('\n');
    assert.equal(statusOut.includes(copyEv.eventId), false, `status must not duplicate failed copy:\n${statusOut}`);
    assert.equal(statusOut.includes(entEv.eventId), false, `status must not duplicate failed PREDECESSOR_RELEASE:\n${statusOut}`);
    assert.equal(statusOut.includes('FAILED(NO_ACCESS)'), false, `status must not re-emit NO_ACCESS:\n${statusOut}`);
  });
});

test('handoff S7g: immediate PREDECESSOR_RELEASE-only failure (HTTP 403) during HANDOFF_OK exits 1, prints once without reportPending, and does not duplicate on next wsr status', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, projFile, mainId, childId, okBody, clock } = ctx;

    const entOnly403Routes = {
      ...routes,
      [`POST ${msgsPath(childId)}`]: (rec) => {
        const hdr = parseHeader(String(rec.body?.text ?? '').split('\n')[0]);
        if (hdr?.typ === 'RELEASE') return { status: 403, json: { error: 'forbidden' } };
        return { status: 200, json: { ok: true } };
      },
      'POST /api/v0/droid/execute': (rec) => {
        if (rec.body?.target?.sessionId === childId) return { status: 403, json: { error: 'forbidden' } };
        return { status: 200, json: { ok: true } };
      },
    };

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes: entOnly403Routes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.FAIL, `wsr receive must exit 1 when only PREDECESSOR_RELEASE POST fails, got ${rSw.code}`);

    const pAfter = await readJson(projFile);
    const copyEv = pAfter.slots[0].events.find((e) => e.copyOf);
    const entEv = pAfter.slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.ok(copyEv && entEv, 'both copy and PREDECESSOR_RELEASE events must be persisted');
    assert.equal(copyEv.endState, null, 'copy POST succeeded so copy must remain open awaiting ACK');
    assert.equal(entEv.endState, 'FAILED(NO_ACCESS)');
    assert.equal(Object.hasOwn(entEv, 'reportPending'), false, 'failed PREDECESSOR_RELEASE must not persist reportPending');

    const swOut = rSw.out.join('\n');
    assert.equal(swOut.includes(entEv.eventId) && swOut.includes('FAILED(NO_ACCESS)'), true, `receive stdout must print failed PREDECESSOR_RELEASE:\n${swOut}`);

    // Next wsr status must not re-emit the PREDECESSOR_RELEASE failure
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK, `status must exit 0:\n${eStatus.out.join('\n')}`);
    const statusOut = eStatus.out.join('\n');
    assert.equal(statusOut.includes(entEv.eventId), false, `status must not duplicate failed PREDECESSOR_RELEASE:\n${statusOut}`);
    assert.equal(statusOut.includes('FAILED(NO_ACCESS)'), false, `status must not re-emit NO_ACCESS:\n${statusOut}`);
  });
});

test('handoff S7h: rejected HANDOFF_OK (CLOSING, SEAT_CHANGED incl. other session and missing seat) ends matching open HANDOFF_DATA in the discard write, preserves other events, and ignores late receipts and repeats', { timeout: CASE_MS }, async (t) => {
  const cases = [
    {
      label: 'CLOSING (project closing)',
      reason: 'CLOSING',
      expectedEndState: 'FAILED(CLOSING)',
      mutate: (p, { mainId, clock }) => {
        p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
      },
    },
    {
      label: 'CLOSING (project CLOSED)',
      reason: 'CLOSING',
      expectedEndState: 'FAILED(CLOSING)',
      mutate: (p, { clock }) => {
        p.status = 'CLOSED';
        p.closedAt = new Date(clock.t).toISOString();
      },
    },
    {
      label: 'SEAT_CHANGED (seat in RELEASING)',
      reason: 'SEAT_CHANGED',
      expectedEndState: 'FAILED(RELEASED)',
      mutate: (p) => {
        p.slots[0].state = 'RELEASING';
      },
    },
    {
      label: 'SEAT_CHANGED (seat belongs to another session)',
      reason: 'SEAT_CHANGED',
      expectedEndState: 'FAILED(RELEASED)',
      mutate: (p) => {
        p.slots[0].sessionId = uid(991);
        p.slots[0].state = 'ACTIVE';
      },
    },
    {
      label: 'SEAT_CHANGED (seat missing)',
      reason: 'SEAT_CHANGED',
      expectedEndState: null,
      seatMissing: true,
      mutate: (p, { roleId }) => {
        p.slots = p.slots.filter((s) => s.roleId !== roleId);
      },
    },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    await t.test(c.label, async () => {
      await withTempWorkspace(async (ws) => {
        // Drive to OFFER, then deliver HANDOFF_DATA to successor without delivering its ACK back to main
        const ctx = await driveToPhase(ws, { phase: 'OFFER', confirmWork: true });
        const { routes, projFile, seat, mainId, succId, handoffId, offerBody, clock } = ctx;

        const rOffer = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 320 });
        assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
        const rMainOfferAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: 340 });
        assert.equal(rMainOfferAck.code, EXIT.OK, JSON.stringify(rMainOfferAck.err));
        const dataBody = rMainOfferAck.posts().find((p) => p.path === msgsPath(succId)).body.text;
        const rData = await deliverText(ws.succHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 360 });
        assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
        const lateDataAckBody = rData.posts()[0].body.text;

        const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
        assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'handoff confirm');
        const okBody = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;
        const okEventId = extractBodyText(okBody).hdr.eventId;

        const pSeed = await readJson(projFile);
        const openDataEv = pSeed.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA' && e.handoffId === handoffId);
        assert.ok(openDataEv && openDataEv.state === 'OPEN' && openDataEv.endState === null);

        const alreadyEndedId = uid(910 + i * 10);
        const otherHandoffId = uid(911 + i * 10);
        const otherHandoffEvId = uid(912 + i * 10);
        const otherRoleId = uid(913 + i * 10);
        const otherRoleSessId = uid(914 + i * 10);
        const otherRoleEvId = uid(915 + i * 10);
        const mainRoleEvId = uid(916 + i * 10);

        const alreadyEndedEv = { ...openDataEv, eventId: alreadyEndedId, state: 'DONE', endState: 'FAILED(DEADLINE)' };
        const otherHandoffEv = { ...openDataEv, eventId: otherHandoffEvId, handoffId: otherHandoffId, state: 'OPEN', endState: null };
        const otherRoleEv = {
          ...openDataEv,
          eventId: otherRoleEvId,
          target: { sessionId: succId, name: 'OtherSeat' },
          state: 'OPEN',
          endState: null,
        };
        const mainRoleEv = {
          ...openDataEv,
          eventId: mainRoleEvId,
          target: { sessionId: succId, name: 'main' },
          state: 'OPEN',
          endState: null,
        };

        pSeed.slots[0].events.push(alreadyEndedEv, otherHandoffEv);
        pSeed.slots.push({
          roleId: otherRoleId,
          name: 'OtherSeat',
          sessionId: otherRoleSessId,
          hostComputerId: COMP_MAIN,
          state: 'ACTIVE',
          events: [otherRoleEv],
        });
        pSeed.mainEvents = [...(pSeed.mainEvents ?? []), mainRoleEv];

        c.mutate(pSeed, { mainId, clock, roleId: seat.roleId });
        await writeJson(projFile, pSeed);

        const snapAlreadyEnded = JSON.stringify(alreadyEndedEv);
        const snapOtherHandoff = JSON.stringify(otherHandoffEv);
        const snapOtherRole = JSON.stringify(otherRoleEv);
        const snapMainRole = JSON.stringify(mainRoleEv);

        const projWriteSnaps = [];
        const r = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, {
          routes, clock, uuidStart: 500 + i,
          fsOverrides: {
            rename: async (orig, src, dst) => {
              if (normPath(dst) === normPath(projFile)) {
                projWriteSnaps.push(JSON.parse(await fsp.readFile(src, 'utf8')));
              }
              return orig(src, dst);
            },
          },
        });
        assert.equal(r.code, EXIT.FAIL, `${c.label}: expected exit 1, got ${r.code}`);
        const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(succId)).body.text);
        assert.equal(nack.hdr.typ, 'NACK');
        assert.equal(nack.hdr.ref, okEventId);
        assert.equal(nack.text.trim(), 'reason=HANDOFF_DISCARDED');

        // Verify in the SAME project write that discards the handoff
        const discardSnap = projWriteSnaps.find((p) => p.handoffs?.find((h) => h.handoffId === handoffId)?.state === 'DISCARDED');
        assert.ok(discardSnap, `${c.label}: expected a project write discarding the handoff`);
        assert.equal(discardSnap.handoffs.find((h) => h.handoffId === handoffId).reason, c.reason);

        if (!c.seatMissing) {
          const discSeat = discardSnap.slots.find((s) => s.roleId === seat.roleId);
          const discDataEv = discSeat.events.find((e) => e.eventId === openDataEv.eventId);
          assert.equal(discDataEv?.state, 'DONE', `${c.label}: discard write must set HANDOFF_DATA state=DONE`);
          assert.equal(discDataEv?.endState, c.expectedEndState, `${c.label}: discard write must set HANDOFF_DATA endState=${c.expectedEndState}`);
          assert.equal(
            JSON.stringify(discSeat.events.find((e) => e.eventId === alreadyEndedId)),
            snapAlreadyEnded,
            `${c.label}: already-ended HANDOFF_DATA must stay byte-identical`,
          );
          assert.equal(
            JSON.stringify(discSeat.events.find((e) => e.eventId === otherHandoffEvId)),
            snapOtherHandoff,
            `${c.label}: other-handoff HANDOFF_DATA must stay byte-identical`,
          );
        }
        assert.equal(
          JSON.stringify(discardSnap.slots.find((s) => s.roleId === otherRoleId).events.find((e) => e.eventId === otherRoleEvId)),
          snapOtherRole,
          `${c.label}: other-seat HANDOFF_DATA with same handoffId must stay byte-identical`,
        );
        assert.equal(
          JSON.stringify(discardSnap.mainEvents.find((e) => e.eventId === mainRoleEvId)),
          snapMainRole,
          `${c.label}: main-role HANDOFF_DATA with same handoffId must stay byte-identical`,
        );

        // Late ACK and late NACK for HANDOFF_DATA change no endState or handoff
        const lateNackBody = buildReply({ typ: 'NACK', ref: openDataEv.eventId, from: succId, target: mainId, reason: 'UNKNOWN_TYPE' });
        const rLateAck = await deliverText(ws.mainHome, ws.workDir, mainId, lateDataAckBody, { routes, clock, uuidStart: 520 + i });
        const rLateNack = await deliverText(ws.mainHome, ws.workDir, mainId, lateNackBody, { routes, clock, uuidStart: 530 + i });
        const pLate = await readJson(projFile);
        const hLate = pLate.handoffs.find((h) => h.handoffId === handoffId);
        assert.equal(hLate.state, 'DISCARDED');
        assert.equal(hLate.reason, c.reason);
        if (!c.seatMissing) {
          assert.equal(rLateAck.code, EXIT.FAIL);
          assert.equal(rLateNack.code, EXIT.FAIL);
          const evLate = pLate.slots.find((s) => s.roleId === seat.roleId).events.find((e) => e.eventId === openDataEv.eventId);
          assert.equal(evLate.state, 'DONE');
          assert.equal(evLate.endState, c.expectedEndState);
          assert.deepEqual(evLate.log.map((l) => l.typ), ['ACK', 'NACK']);
        } else {
          assert.equal(rLateAck.code, EXIT.OK);
          assert.equal(rLateNack.code, EXIT.OK);
        }
        assert.equal(
          JSON.stringify(pLate.slots.find((s) => s.roleId === otherRoleId).events.find((e) => e.eventId === otherRoleEvId)),
          snapOtherRole,
        );
        assert.equal(
          JSON.stringify(pLate.mainEvents.find((e) => e.eventId === mainRoleEvId)),
          snapMainRole,
        );

        // Repeated HANDOFF_OK changes nothing (project file byte-identical)
        const rawBeforeRep = await fsp.readFile(projFile);
        const rRep = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 540 + i });
        assert.equal(rRep.code, EXIT.FAIL);
        assert.equal(extractBodyText(rRep.posts().find((p) => p.path === msgsPath(succId)).body.text).text.trim(), 'reason=HANDOFF_DISCARDED');
        assert.deepEqual(await fsp.readFile(projFile), rawBeforeRep, `${c.label}: repeated HANDOFF_OK must leave project byte-identical`);
      });
    });
  }
});
