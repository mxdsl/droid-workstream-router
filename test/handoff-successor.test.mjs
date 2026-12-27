import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { RestError, createRest } from '../workstream-router/bin/rest.mjs';
import { handoffConfirmCommand } from '../workstream-router/bin/handoff.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { openMainByHand, switchByHand } from './helpers/main-handoff.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { assertStateInTemp, normPath } from '../test-helpers/state-paths.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import {
  fixedPrefixUid as uid,
  makeFakeFetch,
  makeSessionRoutesWithoutHomeComputer as makeSessionRoutes,
  msgsPath,
  sessPath,
} from '../test-helpers/session-api.mjs';
import { extractBodyText } from '../test-helpers/message-text.mjs';
import { makeRenameRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { hashStateDir, readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for role handoff — successor offer, record, confirm & result, old receiver, reservation (S4, S5, S6, S13, S14).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_SUCC = 'comp-succ';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hsucc-'));
  const mainHome = path.join(root, 'home-main');
  const succHome = path.join(root, 'home-succ');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(succHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, succHome, workDir });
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
    updateCheck: installedRouter(homeDir),
    ...extraDeps,
  };
  return {
    deps, out, err, stateDir, clk,
    fsAll: recFs.all, renames: recFs.renames,
    calls: recFetch.calls,
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function makeValidRecord(overrides = {}) {
  return {
    task: 'Complete handoff integration',
    status: 'Core checks ready.\nNext phase pending.',
    work_state_ref: 'branch:feat/role-handoff',
    evidence_ref: 'build:green-101',
    next_step: 'Verify and continue',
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
  return { code, ...e };
}

function assertCmdAccepted(code, err, label = 'command') {
  assert.equal(
    code === EXIT.OK || code === EXIT.PENDING,
    true,
    `${label}: expected exit 0 or 3, got ${code}: ${JSON.stringify(err)}`,
  );
}

function sessFilePath(homeDir, sid) {
  return path.join(homeDir, STATE_DIR_NAME, 'sessions', `${sid}.json`);
}

function outboxFilePath(homeDir, evId) {
  return path.join(homeDir, STATE_DIR_NAME, 'outbox', `${evId}.json`);
}

const reuse = reuseSetup();
// Drives real setup on mainHome + childHome to an ACTIVE seat, then starts a handoff to succId.
// Optionally advances to 'OFFER' (at successor), 'RECORD' (at both), or 'CONFIRMED' (at successor).
async function driveHandoff(ws, {
  phase = 'START', mainId = uid(1), childId = uid(2), succId = uid(3),
  clock = { t: T0 }, rec = makeValidRecord(), extraSessions = [],
} = {}) {
  const sessions = [
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_MAIN },
    { id: succId, title: 'Successor', computerId: COMP_SUCC },
    ...extraSessions,
  ];
  const routes = makeSessionRoutes(sessions);
  const childHome = path.join(ws.root, 'home-child');
  await fsp.mkdir(childHome, { recursive: true });

  await reuse({
    key: { mainId, childId, succId, extraSessions },
    root: ws.root,
    routes,
    clock,
  }, async (routes) => {
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
    await fsp.writeFile(taskFile, 'Seat task text', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    assert.equal(
      await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps),
      EXIT.OK,
      JSON.stringify(eAdd.err),
    );
    const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId)).body.text;
    const rChildAssign = await deliverText(childHome, ws.workDir, childId, assignPost, { routes, clock, uuidStart: 140 });
    assert.equal(rChildAssign.code, EXIT.OK);
    await deliverText(ws.mainHome, ws.workDir, mainId, rChildAssign.posts()[0].body.text, { routes, clock, uuidStart: 160 });

    // Send and confirm initial WORK so seat has no open work interference
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
    await runCli(['status'], eStatus.deps);
    const workPost = eStatus.posts().find((p) => p.path === msgsPath(childId)).body.text;
    const rWork = await deliverText(childHome, ws.workDir, childId, workPost, { routes, clock, uuidStart: 200 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: 220 });
  });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];

  const recFile = path.join(ws.workDir, `rec-${++msgSeq}.json`);
  await fsp.writeFile(recFile, JSON.stringify(rec, null, 2), 'utf8');
  const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
  const eH = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
  assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps);
  assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps), eH.err, 'handoff start');

  const offerBody = eH.posts().find((p) => p.path === msgsPath(succId)).body.text;
  const offerParsed = extractBodyText(offerBody);
  const hEntry = (await readJson(projFile)).handoffs[0];
  const res = {
    routes, mainStateDir, projFile, proj: await readJson(projFile), seat,
    mainId, childId, succId, clock, recFile,
    handoffId: hEntry.handoffId, until: hEntry.until, seq: hEntry.seq,
    offerBody, offerEventId: offerParsed.hdr.eventId,
    offerAckBody: null, dataBody: null, dataEventId: null, dataAckBody: null,
    okBody: null, okEventId: null,
  };
  if (phase === 'START') return res;

  // Deliver HANDOFF to successor -> OFFER
  const rOffer = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 320 });
  assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
  res.offerAckBody = rOffer.posts().find((p) => p.path === msgsPath(mainId)).body.text;
  res.rOffer = rOffer;
  if (phase === 'OFFER') return res;

  // Deliver ACK to main -> main sends HANDOFF_DATA -> deliver to successor -> RECORD
  const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, res.offerAckBody, { routes, clock, uuidStart: 340 });
  assert.equal(rMainAck.code, EXIT.OK, JSON.stringify(rMainAck.err));
  res.dataBody = rMainAck.posts().find((p) => p.path === msgsPath(succId)).body.text;
  res.dataEventId = extractBodyText(res.dataBody).hdr.eventId;
  const rData = await deliverText(ws.succHome, ws.workDir, succId, res.dataBody, { routes, clock, uuidStart: 360 });
  assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
  res.dataAckBody = rData.posts().find((p) => p.path === msgsPath(mainId)).body.text;
  res.rData = rData;
  await deliverText(ws.mainHome, ws.workDir, mainId, res.dataAckBody, { routes, clock, uuidStart: 380 });
  if (phase === 'RECORD') return res;

  // Confirm on successor -> CONFIRMED
  const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
  assertStateInTemp(ws.succHome, ['handoff', 'confirm', res.handoffId.slice(0, 8)], eConf.deps);
  assertCmdAccepted(await runCli(['handoff', 'confirm', res.handoffId.slice(0, 8)], eConf.deps), eConf.err, 'handoff confirm');
  res.okBody = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;
  res.okEventId = extractBodyText(res.okBody).hdr.eventId;
  res.eConf = eConf;
  return res;
}

// ===========================================================================
// S4: Offer at successor (N1)
// ===========================================================================

test('handoff S4a: free successor stores handoff OFFER and handoffSeq, sends 1 ACK, prints project/role/waiting without record content, replays exact ACK bytes on duplicate eventId', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const rec = makeValidRecord({ task: 'SECRET_TASK_S4', work_state_ref: 'SECRET_REF_S4' });
    const ctx = await driveHandoff(ws, { phase: 'OFFER', rec });
    const { routes, proj, seat, mainId, succId, handoffId, until, offerBody, offerEventId, offerAckBody, rOffer, clock } = ctx;

    // 1 ACK posted
    assert.equal(rOffer.posts().length, 1);
    const ackParsed = extractBodyText(offerAckBody);
    assert.equal(ackParsed.hdr.typ, 'ACK');
    assert.equal(ackParsed.hdr.ref, offerEventId);
    assert.equal(ackParsed.hdr.from, succId);
    assert.equal(ackParsed.hdr.target, mainId);

    // Output has project, role, and exact waiting text, without record content
    const outAll = rOffer.out.join('\n');
    assert.equal(outAll.includes('waiting for the handoff record'), true, `expected waiting line in stdout: ${outAll}`);
    assert.equal(outAll.includes(proj.name) || outAll.includes(proj.projectId), true, `expected project in stdout: ${outAll}`);
    assert.equal(outAll.includes(seat.roleId) || outAll.includes(seat.roleId.slice(0, 8)), true, `expected role in stdout: ${outAll}`);
    assert.equal(outAll.includes('SECRET_TASK_S4'), false);
    assert.equal(outAll.includes('SECRET_REF_S4'), false);

    // Session state
    const sf = sessFilePath(ws.succHome, succId);
    const sess = await readJson(sf);
    assert.equal(sess.membership ?? null, null, 'offer must not set membership');
    assert.equal(sess.handoff.handoffId, handoffId);
    assert.equal(sess.handoff.seq, 1);
    assert.equal(sess.handoff.projectId, proj.projectId);
    assert.equal(sess.handoff.roleId, seat.roleId);
    assert.equal(sess.handoff.mainSessionId, mainId);
    assert.equal(sess.handoff.mainHost, COMP_MAIN);
    assert.equal(sess.handoff.projectName, proj.name);
    assert.equal(sess.handoff.until, until);
    assert.equal(sess.handoff.phase, 'OFFER');
    assert.equal(sess.handoffSeq?.[`${proj.projectId}/${seat.roleId}`], 1);

    // Duplicate same eventId -> exact stored ACK bytes, session unchanged
    const rawBefore = await fsp.readFile(sf);
    const rDup = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 600 });
    assert.equal(rDup.code, EXIT.OK, JSON.stringify(rDup.err));
    assert.equal(rDup.posts().length, 1);
    assert.equal(rDup.posts()[0].body.text, offerAckBody, 'duplicate HANDOFF must replay exact stored ACK bytes');
    assert.deepEqual(await fsp.readFile(sf), rawBefore);
  });
});

test('handoff S4b: busy successor rejects HANDOFF with NACK OCCUPIED (membership, active main, live handoff of another role)', { timeout: CASE_MS }, async () => {
  const mainId = uid(1), succId = uid(3), otherMainId = uid(8), projA = uid(20), roleA = uid(21), projB = uid(30), roleB = uid(31);
  const routes = makeSessionRoutes([
    { id: mainId, title: 'ProjA', computerId: COMP_MAIN },
    { id: succId, title: 'Succ', computerId: COMP_SUCC },
    { id: otherMainId, title: 'ProjB', computerId: COMP_MAIN },
  ]);
  const until = new Date(T0 + 50 * MIN).toISOString();
  const makeOffer = (evId, p, r, f, hId, seq = 1) => buildMessage({
    typ: 'HANDOFF', eventId: evId, projectId: p, from: f, target: succId, roleId: r, name: 'Proj',
    text: `project=Proj mainHost=${COMP_MAIN} until=${until} handoff=${hId} seq=${seq}`,
  }).body;

  // 1) Active membership -> NACK OCCUPIED
  await withTempWorkspace(async (ws) => {
    const assign = buildMessage({
      typ: 'ASSIGN', eventId: uid(401), projectId: projA, from: mainId, target: succId, roleId: roleA, name: 'ProjA',
      text: `project=ProjA mainHost=${COMP_MAIN} until=${until}`,
    }).body;
    const rA = await deliverText(ws.succHome, ws.workDir, succId, assign, { routes });
    assert.equal(rA.code, EXIT.OK);
    const sf = sessFilePath(ws.succHome, succId);
    const rawBefore = await fsp.readFile(sf);

    const rH = await deliverText(ws.succHome, ws.workDir, succId, makeOffer(uid(402), projB, roleB, otherMainId, uid(403)), { routes });
    assert.equal(rH.code, EXIT.FAIL);
    const nack = extractBodyText(rH.posts().find((p) => p.path === msgsPath(otherMainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.match(nack.text.trim(), /^reason=OCCUPIED(?:\s+project=.+)?$/);
    assert.deepEqual(await fsp.readFile(sf), rawBefore);
  });

  // 2) Active main of a project -> NACK OCCUPIED
  await withTempWorkspace(async (ws) => {
    const eStart = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, uuidStart: 100 });
    assertStateInTemp(ws.succHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));
    const stateBefore = await hashStateDir(path.join(ws.succHome, STATE_DIR_NAME));

    const rH = await deliverText(ws.succHome, ws.workDir, succId, makeOffer(uid(412), projB, roleB, otherMainId, uid(413)), { routes });
    assert.equal(rH.code, EXIT.FAIL);
    const nack = extractBodyText(rH.posts().find((p) => p.path === msgsPath(otherMainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.match(nack.text.trim(), /^reason=OCCUPIED(?:\s+project=.+)?$/);
    assert.deepEqual(await hashStateDir(path.join(ws.succHome, STATE_DIR_NAME)), stateBefore);
  });

  // 3) Live handoff of another role -> NACK OCCUPIED
  await withTempWorkspace(async (ws) => {
    const rFirst = await deliverText(ws.succHome, ws.workDir, succId, makeOffer(uid(421), projA, roleA, mainId, uid(422)), { routes });
    assert.equal(rFirst.code, EXIT.OK, JSON.stringify(rFirst.err));
    const sf = sessFilePath(ws.succHome, succId);
    const rawBefore = await fsp.readFile(sf);

    const rOther = await deliverText(ws.succHome, ws.workDir, succId, makeOffer(uid(423), projA, roleB, mainId, uid(424)), { routes });
    assert.equal(rOther.code, EXIT.FAIL);
    const nack = extractBodyText(rOther.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.match(nack.text.trim(), /^reason=OCCUPIED(?:\s+project=.+)?$/);
    assert.deepEqual(await fsp.readFile(sf), rawBefore);
  });
});

test('handoff S4c: expired until or malformed HANDOFF first line gets NACK UNASSIGNED without state change', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3), projId = uid(20), roleId = uid(21), hId = uid(22);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);
    const pastUntil = new Date(T0 - 1000).toISOString();
    const equalUntil = new Date(T0).toISOString();
    const futureUntil = new Date(T0 + 50 * MIN).toISOString();

    const badTexts = [
      ['until in past', `project=Main mainHost=${COMP_MAIN} until=${pastUntil} handoff=${hId} seq=1`],
      ['until equal to now', `project=Main mainHost=${COMP_MAIN} until=${equalUntil} handoff=${hId} seq=1`],
      ['seq is 0', `project=Main mainHost=${COMP_MAIN} until=${futureUntil} handoff=${hId} seq=0`],
      ['seq is negative', `project=Main mainHost=${COMP_MAIN} until=${futureUntil} handoff=${hId} seq=-2`],
      ['seq non-integer', `project=Main mainHost=${COMP_MAIN} until=${futureUntil} handoff=${hId} seq=1.5`],
      ['missing handoff', `project=Main mainHost=${COMP_MAIN} until=${futureUntil} seq=1`],
      ['missing mainHost', `project=Main until=${futureUntil} handoff=${hId} seq=1`],
    ];

    for (let i = 0; i < badTexts.length; i += 1) {
      const [label, text] = badTexts[i];
      const msg = buildMessage({
        typ: 'HANDOFF', eventId: uid(500 + i), projectId: projId, from: mainId, target: succId, roleId, name: 'Main', text,
      }).body;
      const r = await deliverText(ws.succHome, ws.workDir, succId, msg, { routes });
      assert.equal(r.code, EXIT.FAIL, `${label}: expected exit 1`);
      const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(nack.hdr.typ, 'NACK', `${label}: expected NACK`);
      assert.equal(nack.text.trim(), 'reason=UNASSIGNED', `${label}: expected UNASSIGNED, got ${nack.text}`);
      assert.equal(fs.existsSync(sessFilePath(ws.succHome, succId)), false, `${label}: must not create session file`);
    }
  });
});

test('handoff S4d: seq <= handoffSeq gives NACK STALE unchanged while live, after expiry removal, and after NACK HANDOFF_DISCARDED removal (R2 K7, M-seq-reset, M-stale-accept)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3), projId = uid(20), roleId = uid(21);
    const clock = { t: T0 };
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);
    const mkOffer = (evId, hId, seq, untilMs) => buildMessage({
      typ: 'HANDOFF', eventId: evId, projectId: projId, from: mainId, target: succId, roleId, name: 'Main',
      text: `project=Main mainHost=${COMP_MAIN} until=${new Date(untilMs).toISOString()} handoff=${hId} seq=${seq}`,
    }).body;

    // Accept seq=2
    const rAccept = await deliverText(ws.succHome, ws.workDir, succId, mkOffer(uid(601), uid(701), 2, T0 + 50 * MIN), { routes, clock });
    assert.equal(rAccept.code, EXIT.OK, JSON.stringify(rAccept.err));
    const sf = sessFilePath(ws.succHome, succId);
    const rawLive = await fsp.readFile(sf);

    // While live: seq=2 and seq=1 (unseen eventIds) -> NACK STALE, session byte-identical
    for (const [evId, hId, seq] of [[uid(602), uid(702), 2], [uid(603), uid(703), 1]]) {
      const r = await deliverText(ws.succHome, ws.workDir, succId, mkOffer(evId, hId, seq, T0 + 50 * MIN), { routes, clock });
      assert.equal(r.code, EXIT.FAIL);
      const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(nack.hdr.typ, 'NACK');
      assert.equal(nack.text.trim(), 'reason=STALE');
      assert.deepEqual(await fsp.readFile(sf), rawLive);
    }

    // Expire handoff (past until + 10 min = T0 + 61 min) and trigger a session write via a free MSG so expired handoff is removed
    clock.t = T0 + 61 * MIN;
    const freeMsg = buildMessage({ typ: 'MSG', eventId: uid(604), from: mainId, target: succId, name: 'Main', text: 'ping' }).body;
    const rPing = await deliverText(ws.succHome, ws.workDir, succId, freeMsg, { routes, clock });
    assert.equal(rPing.code, EXIT.OK);
    const sessAfterExp = await readJson(sf);
    assert.equal(sessAfterExp.handoff ?? null, null, 'expired handoff must be removed on next write');
    assert.equal(sessAfterExp.handoffSeq?.[`${projId}/${roleId}`], 2, 'handoffSeq must persist after expiry removal (M-seq-reset)');

    // Still rejects seq=2 and seq=1 with NACK STALE (M-stale-accept)
    const rawAfterExp = await fsp.readFile(sf);
    for (const [evId, hId, seq] of [[uid(605), uid(705), 2], [uid(606), uid(706), 1]]) {
      const r = await deliverText(ws.succHome, ws.workDir, succId, mkOffer(evId, hId, seq, clock.t + 50 * MIN), { routes, clock });
      assert.equal(r.code, EXIT.FAIL);
      const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(nack.hdr.typ, 'NACK');
      assert.equal(nack.text.trim(), 'reason=STALE');
      assert.deepEqual(await fsp.readFile(sf), rawAfterExp);
    }
  });

  // Also after handoff removed via NACK HANDOFF_DISCARDED in CONFIRMED
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
    const { routes, proj, seat, mainId, succId, okEventId, clock } = ctx;
    const nackV = buildReply({ typ: 'NACK', ref: okEventId, from: mainId, target: succId, reason: 'HANDOFF_DISCARDED' });
    await deliverText(ws.succHome, ws.workDir, succId, nackV, { routes, clock, uuidStart: 620 });
    const sf = sessFilePath(ws.succHome, succId);
    const sess = await readJson(sf);
    assert.equal(sess.handoff ?? null, null);
    assert.equal(sess.handoffSeq?.[`${proj.projectId}/${seat.roleId}`], 1, 'handoffSeq must stay after DISCARDED removal');

    const staleOffer = buildMessage({
      typ: 'HANDOFF', eventId: uid(630), projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
      text: `project=${proj.name} mainHost=${COMP_MAIN} until=${new Date(clock.t + 50 * MIN).toISOString()} handoff=${uid(631)} seq=1`,
    }).body;
    const rStale = await deliverText(ws.succHome, ws.workDir, succId, staleOffer, { routes, clock, uuidStart: 640 });
    assert.equal(rStale.code, EXIT.FAIL);
    const nack = extractBodyText(rStale.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.text.trim(), 'reason=STALE');
  });
});

test('handoff S4e: higher seq of the same role replaces handoff in OFFER, RECORD, and CONFIRMED', { timeout: CASE_MS }, async () => {
  for (const startPhase of ['OFFER', 'RECORD', 'CONFIRMED']) {
    await withTempWorkspace(async (ws) => {
      const ctx = await driveHandoff(ws, { phase: startPhase });
      const { routes, proj, seat, mainId, succId, clock } = ctx;
      const newHId = uid(750);
      const newUntil = new Date(clock.t + 50 * MIN).toISOString();
      const offerSeq2 = buildMessage({
        typ: 'HANDOFF', eventId: uid(751), projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
        text: `project=${proj.name} mainHost=${COMP_MAIN} until=${newUntil} handoff=${newHId} seq=2`,
      }).body;

      const r = await deliverText(ws.succHome, ws.workDir, succId, offerSeq2, { routes, clock, uuidStart: 760 });
      assert.equal(r.code, EXIT.OK, `${startPhase}: higher seq must be accepted: ${JSON.stringify(r.err)}`);
      const ack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(ack.hdr.typ, 'ACK');

      const sess = await readJson(sessFilePath(ws.succHome, succId));
      assert.equal(sess.handoff.handoffId, newHId, `${startPhase}: handoffId must be replaced`);
      assert.equal(sess.handoff.seq, 2, `${startPhase}: seq must be updated to 2`);
      assert.equal(sess.handoff.phase, 'OFFER', `${startPhase}: phase must reset to OFFER`);
      assert.equal(sess.handoff.record ?? null, null, `${startPhase}: old record must not carry over`);
      assert.equal(sess.handoffSeq?.[`${proj.projectId}/${seat.roleId}`], 2);
    });
  }
});

function makeHandoffOffer({ eventId, projectId, from, target, roleId, handoffId, seq, untilMs, projectName = 'Main' }) {
  return buildMessage({
    typ: 'HANDOFF', eventId, projectId, from, target, roleId, name: projectName,
    text: `project=${projectName} mainHost=${COMP_MAIN} until=${new Date(untilMs).toISOString()} handoff=${handoffId} seq=${seq}`,
  }).body;
}

async function seedSuccessorSession(homeDir, succId, sessionObj) {
  const stateDir = path.join(homeDir, STATE_DIR_NAME);
  await fsp.mkdir(path.join(stateDir, 'sessions'), { recursive: true });
  await fsp.writeFile(
    path.join(stateDir, 'format.json'),
    `${JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId: uid('f001') }, null, 2)}\n`,
    'utf8',
  );
  const sf = sessFilePath(homeDir, succId);
  await fsp.writeFile(
    sf,
    `${JSON.stringify({ formatVersion: FORMAT_VERSION, membership: null, ledger: {}, ...sessionObj }, null, 2)}\n`,
    'utf8',
  );
  return sf;
}

test('handoff S4f: upper-case seq=1, lower-case seq=5, then upper-case seq=2 is refused with NACK STALE and offer 5 stays active', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3);
    const projLower = uid('abc1'), projUpper = projLower.toUpperCase();
    const roleLower = uid('def1'), roleUpper = roleLower.toUpperCase();
    assert.notEqual(projUpper, projLower);
    assert.notEqual(roleUpper, roleLower);

    const clock = { t: T0 };
    const untilMs = T0 + 50 * MIN;
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);

    const r1 = await deliverText(ws.succHome, ws.workDir, succId, makeHandoffOffer({
      eventId: uid('fa01'), projectId: projUpper, from: mainId, target: succId, roleId: roleUpper,
      handoffId: uid('fb01'), seq: 1, untilMs,
    }), { routes, clock });
    assert.equal(r1.code, EXIT.OK, JSON.stringify(r1.err));
    assert.equal(extractBodyText(r1.posts().find((p) => p.path === msgsPath(mainId)).body.text).hdr.typ, 'ACK');

    const h5 = uid('fb05');
    const r5 = await deliverText(ws.succHome, ws.workDir, succId, makeHandoffOffer({
      eventId: uid('fa02'), projectId: projLower, from: mainId, target: succId, roleId: roleLower,
      handoffId: h5, seq: 5, untilMs,
    }), { routes, clock });
    assert.equal(r5.code, EXIT.OK, JSON.stringify(r5.err));
    assert.equal(extractBodyText(r5.posts().find((p) => p.path === msgsPath(mainId)).body.text).hdr.typ, 'ACK');

    const sf = sessFilePath(ws.succHome, succId);
    const rawAfter5 = await fsp.readFile(sf);
    const sessAfter5 = await readJson(sf);
    assert.equal(sessAfter5.handoff.handoffId, h5);
    assert.equal(sessAfter5.handoff.seq, 5);

    const r2 = await deliverText(ws.succHome, ws.workDir, succId, makeHandoffOffer({
      eventId: uid('fa03'), projectId: projUpper, from: mainId, target: succId, roleId: roleUpper,
      handoffId: uid('fb02'), seq: 2, untilMs,
    }), { routes, clock });
    assert.equal(r2.code, EXIT.FAIL, 'older upper-case offer seq=2 must be refused as STALE');
    const nack = extractBodyText(r2.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.text.trim(), 'reason=STALE');
    assert.deepEqual(await fsp.readFile(sf), rawAfter5, 'refused offer must leave session file byte-identical');
    const sessAfter2 = await readJson(sf);
    assert.equal(sessAfter2.handoff.handoffId, h5, 'offer 5 must stay active');
    assert.equal(sessAfter2.handoff.seq, 5, 'offer 5 seq must stay active');
  });
});

test('handoff S4g: seeded multi-case handoffSeq refuses offers between stored numbers and equal to highest with NACK STALE, leaving session byte-identical', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3);
    const projLower = uid('abc1'), projUpper = projLower.toUpperCase();
    const roleLower = uid('def1'), roleUpper = roleLower.toUpperCase();
    const clock = { t: T0 };
    const untilMs = T0 + 50 * MIN;
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);

    const sf = await seedSuccessorSession(ws.succHome, succId, {
      handoffSeq: {
        [`${projLower}/${roleLower}`]: 2,
        [`${projUpper}/${roleUpper}`]: 5,
      },
    });
    const rawBefore = await fsp.readFile(sf);

    const staleCases = [
      ['between stored 2 and 5 (lower case)', uid('ea01'), uid('eb01'), projLower, roleLower, 3],
      ['between stored 2 and 5 (mixed case)', uid('ea02'), uid('eb02'), projUpper, roleLower, 4],
      ['equal to highest stored 5 (lower case)', uid('ea03'), uid('eb03'), projLower, roleLower, 5],
      ['equal to highest stored 5 (upper case)', uid('ea04'), uid('eb04'), projUpper, roleUpper, 5],
    ];

    for (const [label, eventId, handoffId, projectId, roleId, seq] of staleCases) {
      const r = await deliverText(ws.succHome, ws.workDir, succId, makeHandoffOffer({
        eventId, projectId, from: mainId, target: succId, roleId, handoffId, seq, untilMs,
      }), { routes, clock });
      assert.equal(r.code, EXIT.FAIL, `${label}: expected NACK STALE`);
      const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(nack.hdr.typ, 'NACK', `${label}: expected NACK`);
      assert.equal(nack.text.trim(), 'reason=STALE', `${label}: expected reason=STALE`);
      assert.deepEqual(await fsp.readFile(sf), rawBefore, `${label}: session file must remain byte-identical`);
    }
  });
});

test('handoff S4h: accepted newer offer merges all spellings into one lower-case key and keeps similar other project/role entries unchanged and uninfluential', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3);
    const projLower = uid('abc1'), projUpper = projLower.toUpperCase();
    const otherProjLower = uid('abc2'), otherProjUpper = otherProjLower.toUpperCase();
    const roleLower = uid('def1'), roleUpper = roleLower.toUpperCase();
    const otherRoleLower = uid('def2');
    const clock = { t: T0 };
    const untilMs = T0 + 50 * MIN;
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);

    const sf = await seedSuccessorSession(ws.succHome, succId, {
      handoffSeq: {
        [`${projLower}/${roleLower}`]: 2,
        [`${projUpper}/${roleUpper}`]: 5,
        [`${projUpper}/${roleLower}`]: 3,
        [`${otherProjUpper}/${roleUpper}`]: 88,
        [`${projLower}/${otherRoleLower}`]: 77,
      },
    });

    const h6 = uid('db06');
    const r = await deliverText(ws.succHome, ws.workDir, succId, makeHandoffOffer({
      eventId: uid('da01'), projectId: projUpper, from: mainId, target: succId, roleId: roleUpper,
      handoffId: h6, seq: 6, untilMs,
    }), { routes, clock });
    assert.equal(r.code, EXIT.OK, `newer offer seq=6 must be accepted regardless of higher seq on other project/role: ${JSON.stringify(r.err)}`);
    assert.equal(extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text).hdr.typ, 'ACK');

    const sess = await readJson(sf);
    assert.equal(sess.handoff.handoffId, h6);
    assert.equal(sess.handoff.seq, 6);
    assert.deepEqual(sess.handoffSeq, {
      [`${projLower}/${roleLower}`]: 6,
      [`${otherProjUpper}/${roleUpper}`]: 88,
      [`${projLower}/${otherRoleLower}`]: 77,
    });
  });
});

// ===========================================================================
// S5: Record at successor and main H3 replies (N2, H3)
// ===========================================================================

test('handoff S5a: matching HANDOFF_DATA enters RECORD with ACK and exact hint line, no membership; second HANDOFF_DATA with other eventId gets UNASSIGNED; same eventId after CONFIRMED replays stored ACK (M-member-on-data)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, proj, seat, mainId, succId, handoffId, dataBody, dataEventId, dataAckBody, rData, clock } = ctx;

    // Exact hint line and record content in stdout
    const outAll = rData.out.join('\n');
    const expectedHint = `Check that you can reach work_state_ref, then run \`wsr handoff confirm ${handoffId.slice(0, 8)}\`. The predecessor stays responsible until the main switches.`;
    assert.equal(outAll.includes(expectedHint), true, `missing exact hint line in stdout:\n${outAll}`);
    assert.equal(outAll.includes('branch:feat/role-handoff'), true, 'stdout must display the record');

    // Session state: RECORD, record stored, NO membership (M-member-on-data)
    const sf = sessFilePath(ws.succHome, succId);
    const sess = await readJson(sf);
    assert.equal(sess.membership ?? null, null, 'HANDOFF_DATA must not grant membership');
    assert.equal(sess.handoff.phase, 'RECORD');
    assert.equal(sess.handoff.record.work_state_ref, 'branch:feat/role-handoff');
    const rawRecord = await fsp.readFile(sf);

    // Second HANDOFF_DATA with a different eventId -> NACK UNASSIGNED, stored record unchanged
    const rec2 = {
      ...sess.handoff.record,
      task: 'MODIFIED_TASK',
    };
    const data2 = buildMessage({
      typ: 'HANDOFF_DATA', eventId: uid(801), projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
      text: `handoff=${handoffId} seq=1\n\n${JSON.stringify(rec2)}`,
    }).body;
    const rSecond = await deliverText(ws.succHome, ws.workDir, succId, data2, { routes, clock, uuidStart: 810 });
    assert.equal(rSecond.code, EXIT.FAIL);
    const nack = extractBodyText(rSecond.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.text.trim(), 'reason=UNASSIGNED');
    assert.deepEqual(await fsp.readFile(sf), rawRecord);

    // Move to CONFIRMED, then replay original HANDOFF_DATA (same eventId) -> stored ACK bytes
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 820 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'confirm');
    const rReplay = await deliverText(ws.succHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 830 });
    assert.equal(rReplay.code, EXIT.OK, JSON.stringify(rReplay.err));
    assert.equal(rReplay.posts().length, 1);
    assert.equal(rReplay.posts()[0].body.text, dataAckBody, 'replayed HANDOFF_DATA after CONFIRMED must return stored ACK bytes');
    assert.equal((await readJson(sf)).handoff.phase, 'CONFIRMED');
  });
});

test('handoff S5b: mismatched, invalid, or oversized HANDOFF_DATA gets NACK UNASSIGNED with session unchanged', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'OFFER' });
    const { routes, proj, seat, mainId, childId, succId, handoffId, clock } = ctx;
    const sf = sessFilePath(ws.succHome, succId);
    const rawBefore = await fsp.readFile(sf);

    const goodRec = {
      ...makeValidRecord(),
      handoff_id: handoffId, seq: 1, project: proj.projectId,
      role: seat.roleId, predecessor: childId, successor: succId, open_questions: [],
    };
    const mkData = (evId, { p = proj.projectId, f = mainId, r = seat.roleId, firstLine = `handoff=${handoffId} seq=1`, recObj = goodRec, rawJson = null } = {}) => buildMessage({
      typ: 'HANDOFF_DATA', eventId: evId, projectId: p, from: f, target: succId, roleId: r, name: proj.name,
      text: `${firstLine}\n\n${rawJson ?? JSON.stringify(recObj)}`,
    }).body;

    // Construct oversized HANDOFF_DATA (> 48000 bytes) using valid-sized questions
    const manyQs = Array.from({ length: 170 }, (_, i) => ({ question: uid(900 + i), excerpt: 'q'.repeat(290) }));
    const bigRec = { ...goodRec, open_questions: manyQs };
    assert.equal(Buffer.byteLength(`handoff=${handoffId} seq=1\n\n${JSON.stringify(bigRec)}`, 'utf8') > 48000, true);

    const foreignId = uid(99);
    routes[`POST ${msgsPath(foreignId)}`] = { status: 200, json: { ok: true } };

    const cases = [
      ['wrong handoffId in first line', mkData(uid(850), { firstLine: `handoff=${uid(899)} seq=1` }), mainId],
      ['wrong handoff_id in record', mkData(uid(851), { recObj: { ...goodRec, handoff_id: uid(899) } }), mainId],
      ['wrong sender f', mkData(uid(852), { f: foreignId }), foreignId],
      ['wrong projectId p', mkData(uid(853), { p: uid(898) }), mainId],
      ['wrong project in record', mkData(uid(854), { recObj: { ...goodRec, project: uid(898) } }), mainId],
      ['wrong seq in first line', mkData(uid(855), { firstLine: `handoff=${handoffId} seq=2` }), mainId],
      ['wrong seq in record', mkData(uid(856), { recObj: { ...goodRec, seq: 2 } }), mainId],
      ['wrong successor in record', mkData(uid(857), { recObj: { ...goodRec, successor: uid(897) } }), mainId],
      ['wrong role in record', mkData(uid(858), { recObj: { ...goodRec, role: uid(896) } }), mainId],
      ['invalid D1 empty task', mkData(uid(859), { recObj: { ...goodRec, task: '   ' } }), mainId],
      ['invalid D1 task > 1000 bytes', mkData(uid(860), { recObj: { ...goodRec, task: 'x'.repeat(1001) } }), mainId],
      ['oversized > 48000 bytes', mkData(uid(861), { recObj: bigRec }), mainId],
    ];

    for (const [label, body, replyTarget] of cases) {
      const r = await deliverText(ws.succHome, ws.workDir, succId, body, { routes, clock, uuidStart: 870 });
      assert.equal(r.code, EXIT.FAIL, `${label}: expected exit 1`);
      const nackPost = r.posts().find((p) => p.path === msgsPath(replyTarget));
      assert.ok(nackPost, `${label}: expected NACK POST to ${replyTarget}`);
      const nack = extractBodyText(nackPost.body.text);
      assert.equal(nack.hdr.typ, 'NACK', `${label}: expected NACK`);
      assert.equal(nack.text.trim(), 'reason=UNASSIGNED', `${label}: expected UNASSIGNED, got ${nack.text}`);
      assert.deepEqual(await fsp.readFile(sf), rawBefore, `${label}: session file must remain byte-identical`);
    }
  });
});

test('handoff S5c: WORK to successor in OFFER or RECORD gets NACK UNASSIGNED without membership', { timeout: CASE_MS }, async () => {
  for (const phase of ['OFFER', 'RECORD']) {
    await withTempWorkspace(async (ws) => {
      const ctx = await driveHandoff(ws, { phase });
      const { routes, proj, seat, mainId, succId, clock } = ctx;
      const sf = sessFilePath(ws.succHome, succId);
      const rawBefore = await fsp.readFile(sf);

      const workMsg = buildMessage({
        typ: 'WORK', eventId: uid(880), projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
        text: 'Premature work',
      }).body;
      const r = await deliverText(ws.succHome, ws.workDir, succId, workMsg, { routes, clock, uuidStart: 885 });
      assert.equal(r.code, EXIT.FAIL, `${phase}: WORK must be rejected`);
      const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(nack.hdr.typ, 'NACK');
      assert.equal(nack.text.trim(), 'reason=UNASSIGNED');
      assert.deepEqual(await fsp.readFile(sf), rawBefore);
      assert.equal((await readJson(sf)).membership ?? null, null);
    });
  }
});

test('handoff S5d: main H3 — second ACK on HANDOFF sends no second HANDOFF_DATA; ACK at/after until sets DISCARDED(DEADLINE) with 0 POST; late NACK on confirmed HANDOFF_DATA is log only; foreign f leaves project byte-identical', { timeout: CASE_MS }, async () => {
  // 1) Second ACK on HANDOFF -> no second HANDOFF_DATA (M-data-twice), late NACK on confirmed HANDOFF_DATA -> log only, foreign f -> byte-identical (M-foreign-reply)
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'START' });
    const { routes, projFile, mainId, succId, offerEventId, clock } = ctx;
    const foreignId = uid(77);

    // Foreign f reply on HANDOFF -> project file byte-identical (not even log) (M-foreign-reply)
    const rawBeforeForeign = await fsp.readFile(projFile);
    const foreignAck = buildReply({ typ: 'ACK', ref: offerEventId, from: foreignId, target: mainId });
    const rForeign = await deliverText(ws.mainHome, ws.workDir, mainId, foreignAck, { routes, clock, uuidStart: 600 });
    assert.equal(rForeign.posts().length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBeforeForeign, 'foreign f reply on HANDOFF must leave project byte-identical');

    // First real ACK on HANDOFF -> RECORD + 1 HANDOFF_DATA
    const realAck = buildReply({ typ: 'ACK', ref: offerEventId, from: succId, target: mainId });
    const r1 = await deliverText(ws.mainHome, ws.workDir, mainId, realAck, { routes, clock, uuidStart: 610 });
    assert.equal(r1.code, EXIT.OK);
    assert.equal(r1.posts().length, 1);
    const dataEvId = extractBodyText(r1.posts()[0].body.text).hdr.eventId;

    // Second ACK on HANDOFF -> 0 POST, no second HANDOFF_DATA (M-data-twice)
    const r2 = await deliverText(ws.mainHome, ws.workDir, mainId, realAck, { routes, clock, uuidStart: 620 });
    assert.equal(r2.posts().length, 0, 'second ACK on HANDOFF must not send a second HANDOFF_DATA');
    const pAfter2 = await readJson(projFile);
    const dataEvs = pAfter2.slots[0].events.filter((ev) => ev.typ === 'HANDOFF_DATA');
    assert.equal(dataEvs.length, 1, 'must have exactly 1 HANDOFF_DATA event');

    // Foreign f reply on HANDOFF_DATA -> project file byte-identical (M-foreign-reply)
    const rawBeforeForeignD = await fsp.readFile(projFile);
    const foreignNackD = buildReply({ typ: 'NACK', ref: dataEvId, from: foreignId, target: mainId, reason: 'OCCUPIED' });
    const rForeignD = await deliverText(ws.mainHome, ws.workDir, mainId, foreignNackD, { routes, clock, uuidStart: 630 });
    assert.equal(rForeignD.posts().length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBeforeForeignD, 'foreign f reply on HANDOFF_DATA must leave project byte-identical');

    // Confirm HANDOFF_DATA with ACK, then send late NACK -> only log, handoff stays RECORD
    const ackD = buildReply({ typ: 'ACK', ref: dataEvId, from: succId, target: mainId });
    const rAckD = await deliverText(ws.mainHome, ws.workDir, mainId, ackD, { routes, clock, uuidStart: 640 });
    assert.equal(rAckD.code, EXIT.OK);
    const lateNackD = buildReply({ typ: 'NACK', ref: dataEvId, from: succId, target: mainId, reason: 'UNASSIGNED' });
    const rLateNackD = await deliverText(ws.mainHome, ws.workDir, mainId, lateNackD, { routes, clock, uuidStart: 650 });
    assert.equal(rLateNackD.posts().length, 0);
    const pAfterLate = await readJson(projFile);
    assert.equal(pAfterLate.handoffs[0].state, 'RECORD', 'late NACK on already acknowledged HANDOFF_DATA must not discard handoff');
    const dEv = pAfterLate.slots[0].events.find((ev) => ev.eventId === dataEvId);
    assert.equal(dEv.endState, 'CONFIRMED');
    assert.equal(dEv.log.length, 2, 'late NACK must still be logged');
  });

  // 2) ACK at/after until -> DISCARDED(DEADLINE) with 0 POST (test directly against H3 without T1 masking M-ack-after-until, and also with normal due pass)
  for (const stubDue of [true, false]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await driveHandoff(ws, { phase: 'START', clock });
      const { routes, projFile, mainId, succId, offerEventId } = ctx;
      clock.t = T0 + 50 * MIN; // exactly at until
      const ackOffer = buildReply({ typ: 'ACK', ref: offerEventId, from: succId, target: mainId });
      const r = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, {
        routes, clock, uuidStart: 660,
        extraDeps: stubDue ? { processDueSlots: async () => [] } : {},
      });
      assert.equal(r.posts().length, 0, `stubDue=${stubDue}: ACK at until must send 0 POST (M-ack-after-until)`);
      const pAfter = await readJson(projFile);
      assert.equal(pAfter.handoffs[0].state, 'DISCARDED', `stubDue=${stubDue}: handoff must become DISCARDED`);
      assert.equal(pAfter.handoffs[0].reason, 'DEADLINE', `stubDue=${stubDue}: reason must be DEADLINE`);
      assert.equal(pAfter.slots[0].events.some((ev) => ev.typ === 'HANDOFF_DATA'), false);
    });
  }
});

// ===========================================================================
// S6: Confirm and result at successor (N3, N4)
// ===========================================================================

test('handoff S6a: confirm without handoff or in OFFER gives NO_HANDOFF (7); in RECORD writes phase+ok in 1 write before outbox, sends 1 HANDOFF_OK, no membership; repeat confirm while accepted open sends 0 POST', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const routes = makeSessionRoutes([{ id: uid(3), title: 'Succ', computerId: COMP_SUCC }]);
    // Without any handoff -> NO_HANDOFF, 7
    const eNone = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: uid(3) } });
    assertStateInTemp(ws.succHome, ['handoff', 'confirm', uid(99).slice(0, 8)], eNone.deps);
    const codeNone = await runCli(['handoff', 'confirm', uid(99).slice(0, 8)], eNone.deps);
    assert.equal(codeNone, EXIT.REJECTED);
    assert.match(eNone.err.join('\n'), /^NO_HANDOFF:/m);
    assert.equal(eNone.posts().length, 0);
  });

  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'OFFER' });
    const { routes, succId, handoffId, clock } = ctx;
    // In OFFER (before record) -> NO_HANDOFF, 7
    const eAng = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assert.equal(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eAng.deps), EXIT.REJECTED);
    assert.match(eAng.err.join('\n'), /^NO_HANDOFF:/m);
    assert.equal(eAng.posts().length, 0);
  });

  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, proj, seat, mainId, succId, handoffId, clock } = ctx;

    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 700 });
    assertStateInTemp(ws.succHome, ['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps);
    const code = await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps);
    assertCmdAccepted(code, eConf.err, 'handoff confirm');

    assert.equal(eConf.posts().length, 1);
    const okPost = eConf.posts()[0];
    assert.equal(okPost.path, msgsPath(mainId));
    const { hdr, text } = extractBodyText(okPost.body.text);
    assert.equal(hdr.typ, 'HANDOFF_OK');
    assert.equal(hdr.projectId, proj.projectId);
    assert.equal(hdr.from, succId);
    assert.equal(hdr.target, mainId);
    assert.equal(hdr.roleId, seat.roleId);
    assert.equal(text.split('\n')[0], `handoff=${handoffId} seq=1`);

    // Session written ONCE (phase + ok in one write), BEFORE outbox
    const sessRel = `sessions/${succId}.json`;
    const outRel = `outbox/${hdr.eventId}.json`;
    const sessRenames = eConf.renames.filter((r) => r === sessRel);
    assert.equal(sessRenames.length, 1, `expected 1 atomic session write for phase+ok, got ${JSON.stringify(eConf.renames)}`);
    assert.equal(
      eConf.renames.indexOf(sessRel) < eConf.renames.indexOf(outRel),
      true,
      `session must be written before outbox: ${JSON.stringify(eConf.renames)}`,
    );

    const sess = await readJson(sessFilePath(ws.succHome, succId));
    assert.equal(sess.membership ?? null, null, 'confirm must not grant membership');
    assert.equal(sess.handoff.phase, 'CONFIRMED');
    assert.deepEqual(sess.handoff.ok, [hdr.eventId]);

    const outAll = eConf.out.join('\n');
    assert.equal(outAll.includes(hdr.eventId), true, `stdout must include event line: ${outAll}`);
    assert.equal(
      outAll.includes('handoff: confirmed; the predecessor stays responsible until the main switches'),
      true,
      `stdout must include confirm hint: ${outAll}`,
    );

    // Repeat confirm while E is open with an accepted attempt -> 0 POST, same eventId
    const eRep = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 720 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId], eRep.deps), eRep.err, 'repeat confirm');
    assert.equal(eRep.posts().length, 0, 'repeat confirm with open accepted event must send 0 POST');
    assert.equal(eRep.out.join('\n').includes(hdr.eventId), true);
    assert.deepEqual((await readJson(sessFilePath(ws.succHome, succId))).handoff.ok, [hdr.eventId]);
  });
});

test('handoff S6a-preflight: confirm without FACTORY_API_KEY or with invalid FACTORY_API_BASE_URL fails fast before mutating session state', { timeout: CASE_MS }, async () => {
  const countOutboxFiles = (stateDir) => {
    const dir = path.join(stateDir, 'outbox');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length : 0;
  };

  // 1) CLI path: wsr handoff confirm without FACTORY_API_KEY -> EXIT.FAIL, 0 POST, 0 outbox files, byte-identical session at RECORD
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, succId, handoffId, clock } = ctx;
    const sessPath = sessFilePath(ws.succHome, succId);
    const beforeRaw = await fsp.readFile(sessPath);

    // Domain validation order (NO_HANDOFF) still runs before REST preflight
    const eBadId = makeEnv(ws.succHome, { routes, env: { FACTORY_API_KEY: '', FACTORY_SESSION_ID: succId }, clock });
    const codeBadId = await runCli(['handoff', 'confirm', 'deadbeef'], eBadId.deps);
    assert.equal(codeBadId, EXIT.REJECTED, JSON.stringify(eBadId.err));
    assert.match(eBadId.err.join('\n'), /^NO_HANDOFF:/m);
    assert.equal(eBadId.posts().length, 0);

    const eNoKey = makeEnv(ws.succHome, { routes, env: { FACTORY_API_KEY: '', FACTORY_SESSION_ID: succId }, clock, uuidStart: 700 });
    assertStateInTemp(ws.succHome, ['handoff', 'confirm', handoffId.slice(0, 8)], eNoKey.deps);
    const code = await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eNoKey.deps);
    assert.equal(code, EXIT.FAIL);
    assert.match(eNoKey.err.join('\n'), /^NO_KEY:/m);
    assert.equal(eNoKey.posts().length, 0);
    assert.equal(countOutboxFiles(eNoKey.stateDir), 0);
    assert.equal(eNoKey.renames.length, 0, `must not write state files on preflight failure: ${JSON.stringify(eNoKey.renames)}`);

    const afterRaw = await fsp.readFile(sessPath);
    assert.deepEqual(afterRaw, beforeRaw, 'sessions/<ownId>.json must remain byte-identical');
    assert.equal(JSON.parse(afterRaw.toString('utf8')).handoff.phase, 'RECORD');
  });

  // 2) Direct caller path: runHandoffConfirm without FACTORY_API_KEY throws RestError('NO_KEY') without mutating session
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, succId, handoffId, clock } = ctx;
    const sessPath = sessFilePath(ws.succHome, succId);
    const beforeRaw = await fsp.readFile(sessPath);

    const eDirect = makeEnv(ws.succHome, { routes, env: { FACTORY_API_KEY: '', FACTORY_SESSION_ID: succId }, clock, uuidStart: 710 });
    const rest = createRest({ fetch: eDirect.deps.fetch, env: eDirect.deps.env });
    const directCtx = {
      argv: [],
      dir: eDirect.stateDir,
      opts: { handoffId: handoffId.slice(0, 8) },
      rest,
      deps: eDirect.deps,
      handoffConfirm: { ownId: succId, handoffId },
    };

    await assert.rejects(
      () => handoffConfirmCommand(directCtx, { ownId: succId, key: '', dry: true }),
      (err) => err instanceof RestError && err.code === 'NO_KEY',
    );
    await assert.rejects(
      async () => (await handoffConfirmCommand(directCtx, { ownId: succId, key: '', dry: false })).commit(),
      (err) => err instanceof RestError && err.code === 'NO_KEY',
    );

    assert.equal(eDirect.posts().length, 0);
    assert.equal(countOutboxFiles(eDirect.stateDir), 0);
    const afterRaw = await fsp.readFile(sessPath);
    assert.deepEqual(afterRaw, beforeRaw, 'sessions/<ownId>.json must remain byte-identical after direct NO_KEY failure');
    assert.equal(JSON.parse(afterRaw.toString('utf8')).handoff.phase, 'RECORD');
  });

  // 3) Direct caller path: runHandoffConfirm with invalid FACTORY_API_BASE_URL throws RestError('BAD_BASE') without mutating session
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, succId, handoffId, clock } = ctx;
    const sessPath = sessFilePath(ws.succHome, succId);
    const beforeRaw = await fsp.readFile(sessPath);

    const eBadBase = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 720 });
    const rest = createRest({ fetch: eBadBase.deps.fetch, env: eBadBase.deps.env });
    // Mutate env after createRest so rest.preflight() exercises resolveBase()
    eBadBase.deps.env.FACTORY_API_BASE_URL = 'http://insecure.example.invalid';
    const directCtx = {
      argv: [],
      dir: eBadBase.stateDir,
      opts: { handoffId: handoffId.slice(0, 8) },
      rest,
      deps: eBadBase.deps,
      handoffConfirm: { ownId: succId, handoffId },
    };

    await assert.rejects(
      () => handoffConfirmCommand(directCtx, { ownId: succId, key: FAKE_KEY, dry: true }),
      (err) => err instanceof RestError && err.code === 'BAD_BASE',
    );
    await assert.rejects(
      async () => (await handoffConfirmCommand(directCtx, { ownId: succId, key: FAKE_KEY, dry: false })).commit(),
      (err) => err instanceof RestError && err.code === 'BAD_BASE',
    );

    assert.equal(eBadBase.posts().length, 0);
    assert.equal(countOutboxFiles(eBadBase.stateDir), 0);
    const afterRaw = await fsp.readFile(sessPath);
    assert.deepEqual(afterRaw, beforeRaw, 'sessions/<ownId>.json must remain byte-identical after direct BAD_BASE failure');
    assert.equal(JSON.parse(afterRaw.toString('utf8')).handoff.phase, 'RECORD');
  });
});

test('handoff S6b: crash recovery on confirm — after session write before outbox, after pre-POST save, and after POST', { timeout: CASE_MS }, async () => {
  // 1a) Crash after session write before outbox -> repeat confirm creates outbox with same eventId and sends 1 POST
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, mainId, succId, handoffId, clock } = ctx;
    const eCrash = makeEnv(ws.succHome, {
      routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 700,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) throw Object.assign(new Error('CRASH_BEFORE_OUTBOX'), { code: 'EIO' });
          return orig(src, dst);
        },
      },
    });
    const codeCrash = await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eCrash.deps);
    assert.notEqual(codeCrash, EXIT.OK);
    assert.equal(eCrash.posts().length, 0);
    const sess = await readJson(sessFilePath(ws.succHome, succId));
    assert.equal(sess.handoff.phase, 'CONFIRMED');
    assert.equal(sess.handoff.ok.length, 1);
    const evId = sess.handoff.ok[0];
    assert.equal(fs.existsSync(outboxFilePath(ws.succHome, evId)), false);

    // Recovery via confirm
    const eRec = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 750 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eRec.deps), eRec.err, 'confirm recovery');
    assert.equal(eRec.posts().length, 1);
    assert.equal(extractBodyText(eRec.posts()[0].body.text).hdr.eventId, evId, 'recovery must use the same eventId');
    assert.equal(fs.existsSync(outboxFilePath(ws.succHome, evId)), true);
  });

  // 1b) Crash after session write before outbox -> tick recovers with same eventId and sends 1 POST
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, succId, handoffId, clock } = ctx;
    const eCrash = makeEnv(ws.succHome, {
      routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 700,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) throw Object.assign(new Error('CRASH_BEFORE_OUTBOX'), { code: 'EIO' });
          return orig(src, dst);
        },
      },
    });
    await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eCrash.deps);
    const evId = (await readJson(sessFilePath(ws.succHome, succId))).handoff.ok[0];

    const eTick = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 760 });
    assertStateInTemp(ws.succHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    assert.equal(eTick.posts().length, 1, 'tick must create missing outbox file and send 1 POST');
    assert.equal(extractBodyText(eTick.posts()[0].body.text).hdr.eventId, evId);
  });

  // 2) Crash after saving outbox pre-attempt before POST -> confirm sends 1 POST with same eventId
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'RECORD' });
    const { routes, succId, handoffId, clock } = ctx;
    let outRenames = 0;
    const eCrash = makeEnv(ws.succHome, {
      routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 700,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) {
            outRenames += 1;
            await orig(src, dst); // pre-save succeeds on disk
            if (outRenames === 1) throw Object.assign(new Error('CRASH_AFTER_PRESAVE'), { code: 'EIO' });
            return;
          }
          return orig(src, dst);
        },
      },
    });
    await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eCrash.deps);
    assert.equal(eCrash.posts().length, 0, 'crash happened before POST');
    const evId = (await readJson(sessFilePath(ws.succHome, succId))).handoff.ok[0];
    assert.equal(fs.existsSync(outboxFilePath(ws.succHome, evId)), true);

    const eRec = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 760 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eRec.deps), eRec.err, 'pre-POST recovery');
    assert.equal(eRec.posts().length, 1);
    assert.equal(extractBodyText(eRec.posts()[0].body.text).hdr.eventId, evId);
  });

  // 3) Crash after POST before saving post-attempt -> confirm sends 1 more POST with same eventId (and tick after 10 min does too)
  for (const recoverBy of ['confirm', 'tick']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await driveHandoff(ws, { phase: 'RECORD', clock });
      const { routes, succId, handoffId } = ctx;
      let outRenames = 0;
      const eCrash = makeEnv(ws.succHome, {
        routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 700,
        fsOverrides: {
          rename: async (orig, src, dst) => {
            if (String(dst).includes('outbox')) {
              outRenames += 1;
              if (outRenames === 2) throw Object.assign(new Error('CRASH_AFTER_POST'), { code: 'EIO' });
            }
            return orig(src, dst);
          },
        },
      });
      await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eCrash.deps);
      assert.equal(eCrash.posts().length, 1, `${recoverBy}: initial POST must have fired before crash`);
      const evId = (await readJson(sessFilePath(ws.succHome, succId))).handoff.ok[0];

      if (recoverBy === 'tick') clock.t += 11 * MIN;
      const eRec = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 760 });
      const argv = recoverBy === 'tick' ? ['tick'] : ['handoff', 'confirm', handoffId.slice(0, 8)];
      assertStateInTemp(ws.succHome, argv, eRec.deps);
      await runCli(argv, eRec.deps);
      assert.equal(eRec.posts().length, 1, `${recoverBy}: recovery must send exactly 1 more POST`);
      assert.equal(extractBodyText(eRec.posts()[0].body.text).hdr.eventId, evId, `${recoverBy}: must keep same eventId`);
    });
  }
});

test('handoff S6c: N4 replies to HANDOFF_OK — ACK writes session before outbox (crash leaves member, later ACK log only); NACK HANDOFF_DISCARDED removes handoff; NACK UNKNOWN_TYPE keeps handoff with exact message (M-outbox-first)', { timeout: CASE_MS }, async () => {
  // 1) ACK writes session before outbox, grants membership with handoffId, prints exact line
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
    const { routes, proj, seat, mainId, succId, handoffId, okEventId, clock } = ctx;
    const ackOk = buildReply({ typ: 'ACK', ref: okEventId, from: mainId, target: succId });
    const r = await deliverText(ws.succHome, ws.workDir, succId, ackOk, { routes, clock, uuidStart: 800 });
    assert.equal(r.code, EXIT.OK, JSON.stringify(r.err));

    const sessRel = `sessions/${succId}.json`;
    const outRel = `outbox/${okEventId}.json`;
    assert.equal(
      r.renames.indexOf(sessRel) !== -1 && r.renames.indexOf(outRel) !== -1 && r.renames.indexOf(sessRel) < r.renames.indexOf(outRel),
      true,
      `session must be written BEFORE outbox on ACK (M-outbox-first): ${JSON.stringify(r.renames)}`,
    );
    const sess = await readJson(sessFilePath(ws.succHome, succId));
    assert.equal(sess.handoff ?? null, null);
    assert.deepEqual(sess.membership, {
      projectId: proj.projectId, roleId: seat.roleId, mainSessionId: mainId,
      mainHost: COMP_MAIN, projectName: proj.name, handoffId,
    });
    assert.equal(r.out.join('\n').includes(`handoff: this session now holds role ${seat.roleId}`), true, `unexpected stdout: ${r.out.join('\n')}`);
  });

  // 2) Crash between session write and outbox write -> already member; later ACK only updates outbox/log
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
    const { routes, proj, seat, mainId, succId, handoffId, okEventId, clock } = ctx;
    const ackOk = buildReply({ typ: 'ACK', ref: okEventId, from: mainId, target: succId });
    const rCrash = await deliverText(ws.succHome, ws.workDir, succId, ackOk, {
      routes, clock, uuidStart: 810,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) throw Object.assign(new Error('CRASH_OUTBOX'), { code: 'EIO' });
          return orig(src, dst);
        },
      },
    });
    assert.notEqual(rCrash.code, EXIT.OK);
    const sf = sessFilePath(ws.succHome, succId);
    const sessAfterCrash = await readJson(sf);
    assert.equal(sessAfterCrash.membership?.handoffId, handoffId, 'session must already hold membership after crash before outbox');
    assert.equal(sessAfterCrash.handoff ?? null, null);
    const rawSess = await fsp.readFile(sf);

    // Later ACK updates outbox only; session stays byte-identical
    const rLater = await deliverText(ws.succHome, ws.workDir, succId, ackOk, { routes, clock, uuidStart: 820 });
    assert.equal(rLater.code, EXIT.OK);
    assert.deepEqual(await fsp.readFile(sf), rawSess);
    assert.equal((await readJson(outboxFilePath(ws.succHome, okEventId))).endState, 'CONFIRMED');
  });

  // 3) NACK HANDOFF_DISCARDED and UNASSIGNED -> remove handoff
  for (const reason of ['HANDOFF_DISCARDED', 'UNASSIGNED']) {
    await withTempWorkspace(async (ws) => {
      const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
      const { routes, mainId, succId, okEventId, clock } = ctx;
      const nack = buildReply({ typ: 'NACK', ref: okEventId, from: mainId, target: succId, reason });
      const r = await deliverText(ws.succHome, ws.workDir, succId, nack, { routes, clock, uuidStart: 830 });
      const sess = await readJson(sessFilePath(ws.succHome, succId));
      assert.equal(sess.handoff ?? null, null, `${reason}: handoff must be removed`);
      assert.equal(sess.membership ?? null, null, `${reason}: must not grant membership`);
      assert.equal(r.out.join('\n').includes(reason), true, `${reason}: stdout must include reason`);
    });
  }

  // 4) NACK UNKNOWN_TYPE -> handoff stays, prints exact rollback hint line
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
    const { routes, mainId, succId, okEventId, clock } = ctx;
    const nack = buildReply({ typ: 'NACK', ref: okEventId, from: mainId, target: succId, reason: 'UNKNOWN_TYPE' });
    const r = await deliverText(ws.succHome, ws.workDir, succId, nack, { routes, clock, uuidStart: 840 });
    const sess = await readJson(sessFilePath(ws.succHome, succId));
    assert.equal(sess.handoff?.phase, 'CONFIRMED', 'UNKNOWN_TYPE must keep handoff');
    assert.equal(sess.membership ?? null, null);
    assert.equal(
      r.out.join('\n').includes("handoff: the main's router no longer knows handoffs; wait for a message from the main"),
      true,
      `missing exact UNKNOWN_TYPE line in stdout: ${r.out.join('\n')}`,
    );
  });
});

test('handoff S6d: ACK or NACK for a replaced or removed handoff updates only outbox, never grants membership or clears other reservation/membership (M-member-foreign)', { timeout: CASE_MS }, async () => {
  // 1) Replaced handoff: h1 in CONFIRMED (ok=[E1]), then h2 (seq=2) replaces handoff -> ACK/NACK for E1 leaves h2 intact and no membership
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
    const { routes, proj, seat, mainId, succId, okEventId, clock } = ctx;
    const h2Id = uid(850);
    const offer2 = buildMessage({
      typ: 'HANDOFF', eventId: uid(851), projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
      text: `project=${proj.name} mainHost=${COMP_MAIN} until=${new Date(clock.t + 50 * MIN).toISOString()} handoff=${h2Id} seq=2`,
    }).body;
    assert.equal((await deliverText(ws.succHome, ws.workDir, succId, offer2, { routes, clock, uuidStart: 855 })).code, EXIT.OK);
    const sf = sessFilePath(ws.succHome, succId);
    const rawBefore = await fsp.readFile(sf);

    const lateAck = buildReply({ typ: 'ACK', ref: okEventId, from: mainId, target: succId });
    await deliverText(ws.succHome, ws.workDir, succId, lateAck, { routes, clock, uuidStart: 860 });
    assert.deepEqual(await fsp.readFile(sf), rawBefore, 'ACK for replaced handoff must not touch session file (M-member-foreign)');
    assert.equal((await readJson(outboxFilePath(ws.succHome, okEventId))).endState, 'CONFIRMED');

    const lateNack = buildReply({ typ: 'NACK', ref: okEventId, from: mainId, target: succId, reason: 'HANDOFF_DISCARDED' });
    await deliverText(ws.succHome, ws.workDir, succId, lateNack, { routes, clock, uuidStart: 865 });
    assert.deepEqual(await fsp.readFile(sf), rawBefore, 'NACK for replaced handoff must not clear newer reservation');
  });

  // 2) Removed handoff + new membership in another project -> late ACK/NACK for old E1 never overwrites or removes new membership
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
    const { routes, mainId, succId, okEventId, clock } = ctx;
    await deliverText(
      ws.succHome, ws.workDir, succId,
      buildReply({ typ: 'NACK', ref: okEventId, from: mainId, target: succId, reason: 'HANDOFF_DISCARDED' }),
      { routes, clock, uuidStart: 870 },
    );
    const projB = uid(875), roleB = uid(876), mainB = uid(877);
    routes[`POST ${msgsPath(mainB)}`] = { status: 200, json: { ok: true } };
    const assignB = buildMessage({
      typ: 'ASSIGN', eventId: uid(878), projectId: projB, from: mainB, target: succId, roleId: roleB, name: 'ProjB',
      text: `project=ProjB mainHost=${COMP_MAIN} until=${new Date(clock.t + 50 * MIN).toISOString()}`,
    }).body;
    assert.equal((await deliverText(ws.succHome, ws.workDir, succId, assignB, { routes, clock, uuidStart: 879 })).code, EXIT.OK);
    const sf = sessFilePath(ws.succHome, succId);
    const rawBefore = await fsp.readFile(sf);

    for (const reply of [
      buildReply({ typ: 'ACK', ref: okEventId, from: mainId, target: succId }),
      buildReply({ typ: 'NACK', ref: okEventId, from: mainId, target: succId, reason: 'UNASSIGNED' }),
    ]) {
      await deliverText(ws.succHome, ws.workDir, succId, reply, { routes, clock, uuidStart: 885 });
      assert.deepEqual(await fsp.readFile(sf), rawBefore, 'late reply for removed handoff must not alter unrelated membership');
    }
  });
});

test('handoff S6e: WORK or ANSWER from main in CONFIRMED sets membership and accepts; RELEASE first removes handoff with NO membership (M-release-member)', { timeout: CASE_MS }, async () => {
  for (const typ of ['WORK', 'ANSWER']) {
    await withTempWorkspace(async (ws) => {
      const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
      const { routes, proj, seat, mainId, succId, handoffId, clock } = ctx;
      const evId = uid(900);
      const msg = buildMessage({
        typ, eventId: evId, projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
        text: `first ${typ} after switch`,
      }).body;
      const r = await deliverText(ws.succHome, ws.workDir, succId, msg, { routes, clock, uuidStart: 905 });
      assert.equal(r.code, EXIT.OK, `${typ} in CONFIRMED must succeed: ${JSON.stringify(r.err)}`);
      const ack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(ack.hdr.typ, 'ACK');
      assert.equal(ack.hdr.ref, evId);

      // Single atomic write for membership + ledger + handoff removal
      const sessRel = `sessions/${succId}.json`;
      assert.equal(r.renames.filter((x) => x === sessRel).length, 1, `${typ}: membership + ledger must be one write`);
      const sess = await readJson(sessFilePath(ws.succHome, succId));
      assert.equal(sess.handoff ?? null, null);
      assert.deepEqual(sess.membership, {
        projectId: proj.projectId, roleId: seat.roleId, mainSessionId: mainId,
        mainHost: COMP_MAIN, projectName: proj.name, handoffId,
      });
      assert.ok(sess.ledger[evId]);
    });
  }

  // RELEASE first in CONFIRMED -> accepted with ACK, handoff removed, NO membership (M-release-member)
  await withTempWorkspace(async (ws) => {
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
    const { routes, proj, seat, mainId, succId, clock } = ctx;
    const evId = uid(910);
    const relMsg = buildMessage({
      typ: 'RELEASE', eventId: evId, projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
      text: `project=${proj.name}`,
    }).body;
    const r = await deliverText(ws.succHome, ws.workDir, succId, relMsg, { routes, clock, uuidStart: 915 });
    assert.equal(r.code, EXIT.OK, `RELEASE in CONFIRMED must succeed: ${JSON.stringify(r.err)}`);
    const ack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(ack.hdr.typ, 'ACK');
    const sess = await readJson(sessFilePath(ws.succHome, succId));
    assert.equal(sess.handoff ?? null, null, 'RELEASE must clear handoff');
    assert.equal(sess.membership ?? null, null, 'RELEASE first must NOT set membership (M-release-member)');
    assert.ok(sess.ledger[evId]);
  });
});

test('handoff S6e2: WORK, ANSWER or RELEASE before the ACK also settles HANDOFF_OK: nothing is resent, no later failure, a late ACK changes nothing', { timeout: CASE_MS }, async () => {
  for (const typ of ['WORK', 'ANSWER', 'RELEASE']) {
    await withTempWorkspace(async (ws) => {
      const ctx = await driveHandoff(ws, { phase: 'CONFIRMED' });
      const { routes, proj, seat, mainId, succId, okEventId, clock } = ctx;
      const okFile = outboxFilePath(ws.succHome, okEventId);
      assert.equal((await readJson(okFile)).endState, null, `${typ}: HANDOFF_OK must be open first`);

      const msg = buildMessage({
        typ, eventId: uid(920), projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
        text: typ === 'RELEASE' ? `project=${proj.name}` : `first ${typ} after switch`,
      }).body;
      const r = await deliverText(ws.succHome, ws.workDir, succId, msg, { routes, clock, uuidStart: 925 });
      assert.equal(r.code, EXIT.OK, `${typ}: ${JSON.stringify(r.err)}`);
      const settled = await readJson(okFile);
      assert.equal(settled.state, 'DONE', typ);
      assert.equal(settled.endState, 'CONFIRMED', typ);

      clock.t += 61 * MIN;
      const eStatus = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 930 });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK, `${typ}: ${eStatus.out.join('\n')}`);
      assert.equal(eStatus.posts().length, 0, typ);

      const sessBefore = await readJson(sessFilePath(ws.succHome, succId));
      const lateAck = buildReply({ typ: 'ACK', ref: okEventId, from: mainId, target: succId });
      const rLate = await deliverText(ws.succHome, ws.workDir, succId, lateAck, { routes, clock, uuidStart: 935 });
      assert.equal(rLate.code, EXIT.OK, `${typ}: ${JSON.stringify(rLate.err)}`);
      assert.equal((await readJson(okFile)).endState, 'CONFIRMED', typ);
      const sessAfter = await readJson(sessFilePath(ws.succHome, succId));
      assert.deepEqual(sessAfter.membership ?? null, sessBefore.membership ?? null, typ);
    });
  }
});

test('handoff ask ends an expired offer first, like start and new; --dry writes nothing; an offer before its deadline still refuses', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveHandoff(ws, { phase: 'START', clock });
    const { routes, mainId, seat, projFile, mainStateDir, handoffId, until } = ctx;
    const ask = async (extra = []) => {
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 940 });
      const argv = ['handoff', 'ask', seat.name, ...extra];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      return { code: await runCli(argv, e.deps), e };
    };

    clock.t = Date.parse(until) - 1;
    const early = await ask(['--dry']);
    assert.equal(early.code, EXIT.REJECTED);
    assert.match(early.e.err.join('\n'), /^HANDOFF_OPEN:/m);

    clock.t = Date.parse(until) + 1000;
    const before = await hashStateDir(mainStateDir);
    const dry = await ask(['--dry']);
    assert.equal(dry.code, EXIT.OK, JSON.stringify(dry.e.err));
    assert.deepEqual(await hashStateDir(mainStateDir), before, '--dry must write nothing');
    assert.equal(dry.e.posts().length, 0);

    const real = await ask();
    assert.equal(real.code, EXIT.PENDING, JSON.stringify(real.e.err));
    assert.match(real.e.out.join('\n'), /passcode=handoff-/);
    const p = await readJson(projFile);
    const h = p.handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'DEADLINE');
    assert.equal(p.slots[0].events.find((ev) => ev.typ === 'HANDOFF').endState, 'FAILED(DEADLINE)');
    assert.equal(typeof p.slots[0].request?.passcode, 'string');
  });
});

test('handoff S6f: confirm after HANDOFF_OK ends without decisive reply creates E2; NACK DAMAGED on E1 then deadline end -> confirm creates E2, ACK on E2 grants membership (R3, M-confirm-damaged)', { timeout: CASE_MS }, async () => {
  // 1) Plain deadline end without any reply -> confirm creates E2
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED', clock });
    const { routes, mainId, succId, handoffId, okEventId } = ctx;
    clock.t = T0 + 65 * MIN;
    const eTick = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 920 });
    await runCli(['tick'], eTick.deps);
    assert.ok((await readJson(outboxFilePath(ws.succHome, okEventId))).endState, 'E1 must reach endState after deadline');

    const eDrain = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 925 });
    assertStateInTemp(ws.succHome, ['status'], eDrain.deps);
    assert.equal(await runCli(['status'], eDrain.deps), EXIT.UNPROVEN, `drain held report: ${JSON.stringify(eDrain.err)}`);
    assert.equal(
      eDrain.out.some((l) => l.includes(okEventId) && l.includes('UNVERIFIABLE')),
      true,
      `status must report held UNVERIFIABLE for E1: ${eDrain.out.join('\n')}`,
    );
    assert.equal(eDrain.calls.length, 0, 'status drain after tick must make 0 REST calls');

    const eConf2 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 930 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf2.deps), eConf2.err, 'confirm E2');
    assert.equal(eConf2.posts().length, 1);
    const e2Id = extractBodyText(eConf2.posts()[0].body.text).hdr.eventId;
    assert.notEqual(e2Id, okEventId, 'must create a new eventId E2');
    const sess = await readJson(sessFilePath(ws.succHome, succId));
    assert.deepEqual(sess.handoff.ok, [okEventId, e2Id]);
  });

  // 2) NACK DAMAGED on E1, then deadline end -> confirm creates E2, ACK on E2 grants membership (R3, M-confirm-damaged)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED', clock });
    const { routes, mainId, succId, handoffId, okEventId } = ctx;

    const nackDamaged = buildReply({ typ: 'NACK', ref: okEventId, from: mainId, target: succId, reason: 'DAMAGED' });
    const rDamaged = await deliverText(ws.succHome, ws.workDir, succId, nackDamaged, { routes, clock, uuidStart: 940 });
    assert.equal(rDamaged.code, EXIT.PENDING, 'NACK DAMAGED keeps E1 open');
    const e1AfterDamaged = await readJson(outboxFilePath(ws.succHome, okEventId));
    assert.equal(e1AfterDamaged.endState, null);
    assert.equal(e1AfterDamaged.log.some((x) => x.typ === 'NACK' && x.reason === 'DAMAGED'), true);

    clock.t = T0 + 65 * MIN;
    const eTick = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 950 });
    await runCli(['tick'], eTick.deps);
    assert.equal((await readJson(outboxFilePath(ws.succHome, okEventId))).endState, 'UNVERIFIABLE');

    const eDrain = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 955 });
    assertStateInTemp(ws.succHome, ['status'], eDrain.deps);
    assert.equal(await runCli(['status'], eDrain.deps), EXIT.UNPROVEN, `drain held report: ${JSON.stringify(eDrain.err)}`);
    assert.equal(
      eDrain.out.some((l) => l.includes(okEventId) && l.includes('UNVERIFIABLE')),
      true,
      `status must report held UNVERIFIABLE for E1: ${eDrain.out.join('\n')}`,
    );
    assert.equal(eDrain.calls.length, 0, 'status drain after tick must make 0 REST calls');

    const eConf2 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 960 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf2.deps), eConf2.err, 'confirm E2 after DAMAGED');
    assert.equal(eConf2.posts().length, 1, 'NACK DAMAGED must not block creating E2 (M-confirm-damaged)');
    const e2Id = extractBodyText(eConf2.posts()[0].body.text).hdr.eventId;
    assert.notEqual(e2Id, okEventId);
    assert.deepEqual((await readJson(sessFilePath(ws.succHome, succId))).handoff.ok, [okEventId, e2Id]);

    // ACK on E2 -> member
    const ack2 = buildReply({ typ: 'ACK', ref: e2Id, from: mainId, target: succId });
    const rAck2 = await deliverText(ws.succHome, ws.workDir, succId, ack2, { routes, clock, uuidStart: 970 });
    assert.equal(rAck2.code, EXIT.OK);
    const sessFinal = await readJson(sessFilePath(ws.succHome, succId));
    assert.equal(sessFinal.membership?.handoffId, handoffId);
    assert.equal(sessFinal.handoff ?? null, null);
  });
});

// ===========================================================================
// S14: Reservation on successor (N5)
// ===========================================================================

function withFakeDroid(platform = process.platform, fsOverrides = {}) {
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  return {
    envPath: defaultBin,
    fsOverrides: {
      stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
      access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
      ...fsOverrides,
    },
  };
}

test('handoff S14a: live handoff in OFFER, RECORD, and CONFIRMED blocks start, question, detach, archive-self with HANDOFF_IN_PROGRESS (7, 0 HTTP), ASSIGN with NACK OCCUPIED, and uninstall with ACTIVE (7) (M-reserve-late, M-uninstall-free)', { timeout: CASE_MS }, async () => {
  for (const phase of ['OFFER', 'RECORD', 'CONFIRMED']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await driveHandoff(ws, { phase, clock });
      const { routes, mainId, succId } = ctx;
      const routesWithDel = { ...routes, [`DELETE ${sessPath(succId)}`]: { status: 200, json: { ok: true } } };

      // start, question, detach, archive-self -> HANDOFF_IN_PROGRESS, 7, 0 HTTP (including 0 GETs for start -> M-reserve-late)
      for (const argv of [['start'], ['question', 'Can I ask?'], ['detach'], ['archive-self']]) {
        const e = makeEnv(ws.succHome, { routes: routesWithDel, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 700 });
        assertStateInTemp(ws.succHome, argv, e.deps);
        const code = await runCli(argv, e.deps);
        assert.equal(code, EXIT.REJECTED, `${phase} ${argv[0]}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
        assert.match(e.err.join('\n'), /^HANDOFF_IN_PROGRESS:/m, `${phase} ${argv[0]}: expected HANDOFF_IN_PROGRESS`);
        assert.equal(e.calls.length, 0, `${phase} ${argv[0]}: expected 0 HTTP calls (M-reserve-late), got ${JSON.stringify(e.calls)}`);
      }

      // ASSIGN -> NACK OCCUPIED
      const assignMsg = buildMessage({
        typ: 'ASSIGN', eventId: uid(750), projectId: uid(751), from: mainId, target: succId, roleId: uid(752), name: 'OtherProj',
        text: `project=OtherProj mainHost=${COMP_MAIN} until=${new Date(clock.t + 50 * MIN).toISOString()}`,
      }).body;
      const rAssign = await deliverText(ws.succHome, ws.workDir, succId, assignMsg, { routes, clock, uuidStart: 760 });
      assert.equal(rAssign.code, EXIT.FAIL, `${phase}: ASSIGN must be rejected`);
      const nack = extractBodyText(rAssign.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(nack.hdr.typ, 'NACK');
      assert.match(nack.text.trim(), /^reason=OCCUPIED(?:\s+project=.+)?$/);

      // uninstall -> refused with ACTIVE (7), execFile never called (M-uninstall-free)
      let execCalled = false;
      const fd = withFakeDroid();
      const eUn = makeEnv(ws.succHome, {
        routes, env: { FACTORY_SESSION_ID: succId, PATH: fd.envPath }, clock, uuidStart: 770,
        fsOverrides: fd.fsOverrides,
        extraDeps: { execFile: async () => { execCalled = true; return { stdout: '', stderr: '' }; } },
      });
      assertStateInTemp(ws.succHome, ['uninstall'], eUn.deps);
      const codeUn = await runCli(['uninstall'], eUn.deps);
      assert.equal(codeUn, EXIT.REJECTED, `${phase} uninstall: expected exit 7 (M-uninstall-free), got ${codeUn}`);
      assert.match(eUn.err.join('\n'), /^ACTIVE:/m, `${phase} uninstall: expected ACTIVE`);
      assert.equal(execCalled, false, `${phase} uninstall: droid plugin uninstall must not run`);
    });
  }
});

test('handoff S14b: lock breakpoint race — handoff appearing between pre-check and lock still blocks start, question, detach, and archive-self with HANDOFF_IN_PROGRESS (7) and 0 mutating HTTP (M-reserve-prelock-only)', { skip: !OS_LOCK && 'needs an OS lock', timeout: CASE_MS }, async () => {
  const succId = uid(3), mainId = uid(1), projId = uid(20), roleId = uid(21);
  const routes = {
    ...makeSessionRoutes([
      { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]),
    [`DELETE ${sessPath(succId)}`]: { status: 200, json: { ok: true } },
  };
  const liveHandoff = {
    handoffId: uid(810), seq: 1, projectId: projId, roleId,
    mainSessionId: mainId, mainHost: COMP_MAIN, projectName: 'MainProj',
    until: new Date(T0 + 50 * MIN).toISOString(), phase: 'OFFER', record: null, ok: [],
  };

  const cmds = [
    { argv: ['start'], needMembership: false },
    { argv: ['question', 'Race question'], needMembership: true },
    { argv: ['detach'], needMembership: true },
    { argv: ['archive-self'], needMembership: false },
  ];

  for (const { argv, needMembership } of cmds) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const stateDir = path.join(ws.succHome, STATE_DIR_NAME);
      // Initialize state dir at current format so upgradeState does not take a lock before the command
      const eInit = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 100 });
      assert.equal(await runCli(['status'], eInit.deps), EXIT.OK);
      if (needMembership) {
        const assign = buildMessage({
          typ: 'ASSIGN', eventId: uid(801), projectId: projId, from: mainId, target: succId, roleId, name: 'MainProj',
          text: `project=MainProj mainHost=${COMP_MAIN} until=${new Date(T0 + 50 * MIN).toISOString()}`,
        }).body;
        assert.equal((await deliverText(ws.succHome, ws.workDir, succId, assign, { routes, clock })).code, EXIT.OK);
      }

      const sf = sessFilePath(ws.succHome, succId);
      const locksPath = path.join(stateDir, 'locks');
      let fired = false;
      const e = makeEnv(ws.succHome, {
        routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 820,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              fired = true;
              const cur = fs.existsSync(sf) ? await readJson(sf) : { formatVersion: FORMAT_VERSION, membership: null, ledger: {} };
              cur.handoff = liveHandoff;
              await fsp.mkdir(path.dirname(sf), { recursive: true });
              await fsp.writeFile(sf, `${JSON.stringify(cur, null, 2)}\n`, 'utf8');
            }
            return orig(p, ...rest);
          },
        },
      });
      assertStateInTemp(ws.succHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(fired, true, `${argv[0]}: lock breakpoint must fire`);
      assert.equal(code, EXIT.REJECTED, `${argv[0]}: expected exit 7 under lock (M-reserve-prelock-only), got ${code}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^HANDOFF_IN_PROGRESS:/m, `${argv[0]}: expected HANDOFF_IN_PROGRESS`);
      assert.equal(e.calls.filter((c) => c.method === 'POST' || c.method === 'DELETE').length, 0, `${argv[0]}: must send 0 mutating HTTP`);
    });
  }
});

test('a main reservation whose handoff has switched no longer blocks uninstall or detach; one that has not switched still does', { timeout: CASE_MS }, async () => {
  for (const switched of [true, false]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const { routes, mainStateDir, projFile, mainId } = await driveHandoff(ws, { phase: 'START', clock });
      const newMain = uid(4), at = new Date(clock.t).toISOString();
      const proj = await readJson(projFile);
      await writeJson(projFile, { ...proj, slots: [], handoffs: [] });
      const { handoffId, seq } = await openMainByHand({ stateDir: mainStateDir, successorId: newMain, at });
      if (switched) await switchByHand({ stateDir: mainStateDir, successorId: newMain, handoffId, at });
      await writeJson(projFile, { ...(await readJson(projFile)), status: 'CLOSED', closedAt: at });
      const sessFile = sessFilePath(ws.mainHome, newMain);
      await writeJson(sessFile, {
        formatVersion: FORMAT_VERSION,
        handoff: {
          kind: 'main', handoffId, seq, projectId: proj.projectId, roleId: proj.main.roleId, mainSessionId: mainId,
          mainHost: COMP_MAIN, projectName: proj.name, until: at, phase: 'CONFIRMED', record: null, ok: [],
        },
      });
      // The former seat is still a member; only the reservation is under test.
      for (const name of await fsp.readdir(path.dirname(sessFile))) {
        if (name !== path.basename(sessFile)) await fsp.rm(path.join(path.dirname(sessFile), name));
      }

      const label = switched ? 'switched' : 'not switched';
      const eDet = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: newMain }, clock });
      assertStateInTemp(ws.mainHome, ['detach'], eDet.deps);
      assert.equal(await runCli(['detach'], eDet.deps), switched ? EXIT.OK : EXIT.REJECTED, `${label} detach: ${JSON.stringify(eDet.err)}`);
      if (!switched) assert.match(eDet.err.join('\n'), /^HANDOFF_IN_PROGRESS:/m);

      let execCalls = 0;
      const fd = withFakeDroid();
      const eUn = makeEnv(ws.mainHome, {
        routes, env: { FACTORY_SESSION_ID: uid(5), PATH: fd.envPath }, clock, fsOverrides: fd.fsOverrides,
        extraDeps: { execFile: async () => { execCalls += 1; return { stdout: 'ok', stderr: '' }; } },
      });
      assertStateInTemp(ws.mainHome, ['uninstall'], eUn.deps);
      assert.equal(await runCli(['uninstall'], eUn.deps), switched ? EXIT.OK : EXIT.REJECTED, `${label} uninstall: ${JSON.stringify(eUn.err)}`);
      assert.equal(execCalls, switched ? 1 : 0, label);
    });
  }
});

test('handoff S14c: after until + 10 min in OFFER and RECORD reservation expires (commands, ASSIGN, uninstall work; late HANDOFF_DATA -> UNASSIGNED; handoffSeq stays); CONFIRMED never expires (M-reserve-expire-confirmed)', { timeout: CASE_MS }, async () => {
  // 1) OFFER and RECORD expire after until + 10 min
  for (const phase of ['OFFER', 'RECORD']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await driveHandoff(ws, { phase, clock });
      const { routes, proj, seat, mainId, childId, succId, handoffId } = ctx;
      clock.t = T0 + 60 * MIN + 1000; // past until (50 min) + 10 min

      // Late HANDOFF_DATA -> UNASSIGNED
      const lateData = buildMessage({
        typ: 'HANDOFF_DATA', eventId: uid(850), projectId: proj.projectId, from: mainId, target: succId, roleId: seat.roleId, name: proj.name,
        text: `handoff=${handoffId} seq=1\n\n${JSON.stringify({
          ...makeValidRecord(), handoff_id: handoffId, seq: 1, project: proj.projectId,
          role: seat.roleId, predecessor: childId, successor: succId, open_questions: [],
        })}`,
      }).body;
      const rLate = await deliverText(ws.succHome, ws.workDir, succId, lateData, { routes, clock, uuidStart: 855 });
      assert.equal(rLate.code, EXIT.FAIL);
      const nackLate = extractBodyText(rLate.posts().find((p) => p.path === msgsPath(mainId)).body.text);
      assert.equal(nackLate.text.trim(), 'reason=UNASSIGNED');

      // detach and question are no longer blocked by HANDOFF_IN_PROGRESS
      const eDet = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
      assert.equal(await runCli(['detach'], eDet.deps), EXIT.OK, `${phase}: detach after expiry must succeed`);
      const eQ = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
      assert.equal(await runCli(['question', 'hi'], eQ.deps), EXIT.REJECTED);
      assert.match(eQ.err.join('\n'), /^NO_MAIN:/m, `${phase}: question after expiry must give NO_MAIN, not HANDOFF_IN_PROGRESS`);

      // uninstall succeeds (not blocked by expired handoff)
      let execCalled = false;
      const fd = withFakeDroid();
      const eUn = makeEnv(ws.succHome, {
        routes, env: { FACTORY_SESSION_ID: succId, PATH: fd.envPath }, clock,
        fsOverrides: fd.fsOverrides,
        extraDeps: { execFile: async () => { execCalled = true; return { stdout: 'ok', stderr: '' }; } },
      });
      assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.OK, `${phase}: uninstall after expiry must succeed: ${JSON.stringify(eUn.err)}`);
      assert.equal(execCalled, true);

      // ASSIGN succeeds and handoffSeq stays
      const assign = buildMessage({
        typ: 'ASSIGN', eventId: uid(860), projectId: uid(861), from: mainId, target: succId, roleId: uid(862), name: 'FreshProj',
        text: `project=FreshProj mainHost=${COMP_MAIN} until=${new Date(clock.t + 50 * MIN).toISOString()}`,
      }).body;
      const rAssign = await deliverText(ws.succHome, ws.workDir, succId, assign, { routes, clock, uuidStart: 865 });
      assert.equal(rAssign.code, EXIT.OK, `${phase}: ASSIGN after expiry must succeed`);
      const sess = await readJson(sessFilePath(ws.succHome, succId));
      assert.equal(sess.handoff ?? null, null);
      assert.equal(sess.membership?.projectId, uid(861));
      assert.equal(sess.handoffSeq?.[`${proj.projectId}/${seat.roleId}`], 1, `${phase}: handoffSeq must remain after expiry`);
    });
  }

  // 2) CONFIRMED never expires even hours past until + 10 min (M-reserve-expire-confirmed)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveHandoff(ws, { phase: 'CONFIRMED', clock });
    const { routes, mainId, succId } = ctx;
    clock.t = T0 + 240 * MIN; // 4 hours later, far past until + 10 min

    for (const argv of [['start'], ['question', 'Still blocked'], ['detach'], ['archive-self']]) {
      const e = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
      assertStateInTemp(ws.succHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.REJECTED, `CONFIRMED +4h ${argv[0]}: must stay blocked (M-reserve-expire-confirmed)`);
      assert.match(e.err.join('\n'), /^HANDOFF_IN_PROGRESS:/m);
      assert.equal(e.calls.length, 0);
    }

    const eDrain = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock });
    assertStateInTemp(ws.succHome, ['status'], eDrain.deps);
    assert.equal(await runCli(['status'], eDrain.deps), EXIT.UNPROVEN, `drain overdue HANDOFF_OK: ${JSON.stringify(eDrain.err)}`);
    assert.equal(
      eDrain.out.some((l) => l.includes(ctx.okEventId) && l.includes('UNVERIFIABLE')),
      true,
      `status must report UNVERIFIABLE for overdue HANDOFF_OK: ${eDrain.out.join('\n')}`,
    );

    const assign = buildMessage({
      typ: 'ASSIGN', eventId: uid(880), projectId: uid(881), from: mainId, target: succId, roleId: uid(882), name: 'BlockedProj',
      text: `project=BlockedProj mainHost=${COMP_MAIN} until=${new Date(clock.t + 50 * MIN).toISOString()}`,
    }).body;
    const rAssign = await deliverText(ws.succHome, ws.workDir, succId, assign, { routes, clock });
    assert.equal(rAssign.code, EXIT.FAIL);
    const nack = extractBodyText(rAssign.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.match(nack.text.trim(), /^reason=OCCUPIED(?:\s+project=.+)?$/);

    const fd = withFakeDroid();
    const eUn = makeEnv(ws.succHome, {
      routes, env: { FACTORY_SESSION_ID: succId, PATH: fd.envPath }, clock,
      fsOverrides: fd.fsOverrides,
      extraDeps: { execFile: async () => ({ stdout: '', stderr: '' }) },
    });
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.REJECTED);
    assert.match(eUn.err.join('\n'), /^ACTIVE:/m);
  });
});

test('handoff offer limit: HANDOFF until at exactly 2h is accepted, 2h+1ms is refused like expired with no reservation, ASSIGN with far until still accepted', { timeout: CASE_MS }, async () => {
  const MAX_HANDOFF_UNTIL_MS = 2 * 60 * MIN;

  // 1) HANDOFF at exactly now + 2h -> accepted and reserved
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3), projId = uid(20), roleId = uid(21), hId = uid(22);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);
    const exactUntil = new Date(T0 + MAX_HANDOFF_UNTIL_MS).toISOString();
    const msg = buildMessage({
      typ: 'HANDOFF', eventId: uid(901), projectId: projId, from: mainId, target: succId, roleId, name: 'Main',
      text: `project=Main mainHost=${COMP_MAIN} until=${exactUntil} handoff=${hId} seq=1`,
    }).body;
    const r = await deliverText(ws.succHome, ws.workDir, succId, msg, { routes });
    assert.equal(r.code, EXIT.OK, `exact 2h HANDOFF must be accepted: ${JSON.stringify(r.err)}`);
    const ack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(ack.hdr.typ, 'ACK');
    const sess = await readJson(sessFilePath(ws.succHome, succId));
    assert.equal(sess.handoff?.phase, 'OFFER');
    assert.equal(sess.handoff?.until, exactUntil);
  });

  // 2) HANDOFF at now + 2h + 1ms -> NACK UNASSIGNED like expired, no session file / reservation
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3), projId = uid(20), roleId = uid(21), hId = uid(22);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);
    const tooFarUntil = new Date(T0 + MAX_HANDOFF_UNTIL_MS + 1).toISOString();
    const msg = buildMessage({
      typ: 'HANDOFF', eventId: uid(902), projectId: projId, from: mainId, target: succId, roleId, name: 'Main',
      text: `project=Main mainHost=${COMP_MAIN} until=${tooFarUntil} handoff=${hId} seq=1`,
    }).body;
    const r = await deliverText(ws.succHome, ws.workDir, succId, msg, { routes });
    assert.equal(r.code, EXIT.FAIL, '2h+1ms HANDOFF must exit 1');
    const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.text.trim(), 'reason=UNASSIGNED');
    assert.equal(fs.existsSync(sessFilePath(ws.succHome, succId)), false, '2h+1ms HANDOFF must leave no reservation');
  });

  // 3) ASSIGN with a far until (1 year ahead) stays accepted as before
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), childId = uid(3), projId = uid(20), roleId = uid(21);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: childId, title: 'Child', computerId: COMP_SUCC },
    ]);
    const farUntil = new Date(T0 + 365 * 24 * 60 * MIN).toISOString();
    const msg = buildMessage({
      typ: 'ASSIGN', eventId: uid(903), projectId: projId, from: mainId, target: childId, roleId, name: 'Main',
      text: `project=Main mainHost=${COMP_MAIN} until=${farUntil}`,
    }).body;
    const r = await deliverText(ws.succHome, ws.workDir, childId, msg, { routes });
    assert.equal(r.code, EXIT.OK, `far-future ASSIGN must remain accepted: ${JSON.stringify(r.err)}`);
    const sess = await readJson(sessFilePath(ws.succHome, childId));
    assert.equal(sess.membership?.projectId, projId);
  });

  // 4) Already stored HANDOFF offer with until > now + 2h stays live
  await withTempWorkspace(async (ws) => {
    const mainId = uid(1), succId = uid(3), projId = uid(20), roleId = uid(21), hId = uid(22);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: succId, title: 'Succ', computerId: COMP_SUCC },
    ]);
    const stateDir = path.join(ws.succHome, STATE_DIR_NAME);
    const sf = sessFilePath(ws.succHome, succId);
    await fsp.mkdir(path.dirname(sf), { recursive: true });
    await fsp.writeFile(path.join(stateDir, 'format.json'), JSON.stringify({
      formatVersion: FORMAT_VERSION, stateDirId: uid(999),
    }), 'utf8');
    await fsp.writeFile(sf, JSON.stringify({
      formatVersion: FORMAT_VERSION,
      membership: null,
      handoff: {
        handoffId: hId, seq: 1, projectId: projId, roleId,
        mainSessionId: mainId, mainHost: COMP_MAIN, projectName: 'StoredProj',
        until: new Date(T0 + 10 * 60 * MIN).toISOString(),
        phase: 'OFFER', record: null, ok: [],
      },
      ledger: {},
    }), 'utf8');

    const otherAssign = buildMessage({
      typ: 'ASSIGN', eventId: uid(904), projectId: uid(30), from: mainId, target: succId, roleId: uid(31), name: 'Other',
      text: `project=Other mainHost=${COMP_MAIN} until=${new Date(T0 + 50 * MIN).toISOString()}`,
    }).body;
    const r = await deliverText(ws.succHome, ws.workDir, succId, otherAssign, { routes });
    assert.equal(r.code, EXIT.FAIL);
    const nack = extractBodyText(r.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.match(nack.text.trim(), /^reason=OCCUPIED(?:\s+project=StoredProj)?$/);
  });
});
