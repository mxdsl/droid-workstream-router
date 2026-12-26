import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import {
  makeFakeFetch,
  makeSessionRoutesWithoutHomeComputer as makeSessionRoutes,
  msgsPath,
  uid,
} from '../test-helpers/session-api.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for `wsr team release` handling of FAILED(NOT_SENT) and UNVERIFIABLE handoff copies,
// including CONFIRMED copies and late ACK/NACK replies.

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 30000;
const COMP_MAIN = 'comp-main';
const COMP_SUCC = 'comp-succ';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-unsafe-copies-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const succHome = path.join(root, 'home-succ');
  const succ2Home = path.join(root, 'home-succ2');
  const workDir = path.join(root, 'work');
  await Promise.all([mainHome, childHome, succHome, succ2Home, workDir].map((d) => fsp.mkdir(d, { recursive: true })));
  try {
    return await fn({ root, mainHome, childHome, succHome, succ2Home, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, { routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100 } = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFetch = makeFakeFetch(routes);
  const out = [];
  const err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: fsp,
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
    clk,
    calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function makeValidRecord() {
  return {
    task: 'Deliver milestone cleanly',
    status: 'First part complete.\nReady for handoff.',
    work_state_ref: 'branch:feat/switch',
    evidence_ref: 'test-run:77',
    next_step: 'Finalize integration',
  };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500 } = {}) {
  const msgFile = path.join(workDir, `msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart });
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

// Drives a real seat handoff with one unconfirmed WORK (and optionally one unconfirmed ANSWER) so
// the switch creates open copies targeting the successor, and confirms PREDECESSOR_RELEASE.
async function switchWithOpenCopy(ws, { extraSessions = [], addOpenAnswer = false } = {}) {
  const mainId = uid(1);
  const childId = uid(2);
  const succId = uid(3);
  const clock = { t: T0 };
  const routes = makeSessionRoutes([
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_MAIN },
    { id: succId, title: 'Successor', computerId: COMP_SUCC },
    ...extraSessions,
  ]);

  await reuse({
    key: { mainId, childId, succId, extraSessions, addOpenAnswer },
    root: ws.root,
    routes,
    clock,
  }, async (watchedRoutes) => {
    const eStart = makeEnv(ws.mainHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
    await fsp.writeFile(taskFile, 'Primary seat task', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    assert.equal(
      await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps),
      EXIT.OK,
      JSON.stringify(eAdd.err),
    );
    const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId)).body.text;
    const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost, { routes: watchedRoutes, clock, uuidStart: 140 });
    assert.equal(rAssign.code, EXIT.OK, JSON.stringify(rAssign.err));
    await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes: watchedRoutes, clock, uuidStart: 160 });

    // Send initial WORK and leave it open so the handoff switch creates a copy.
    const eStatus = makeEnv(ws.mainHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
    await runCli(['status'], eStatus.deps);
    assert.ok(eStatus.posts().find((p) => p.path === msgsPath(childId)), 'expected WORK POST to child');

    const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
    const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
    const seat = proj.slots[0];

    if (addOpenAnswer) {
      const eQ = makeEnv(ws.childHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 200 });
      assertStateInTemp(ws.childHome, ['question', 'Need second work item'], eQ.deps);
      assertCmdAccepted(await runCli(['question', 'Need second work item'], eQ.deps), eQ.err, 'question');
      const qPost = eQ.posts().find((p) => p.path === msgsPath(mainId)).body.text;
      const rMainQ = await deliverText(ws.mainHome, ws.workDir, mainId, qPost, { routes: watchedRoutes, clock, uuidStart: 210 });
      assert.equal(rMainQ.code, EXIT.OK, JSON.stringify(rMainQ.err));
      const qId = (await readJson(projFile)).questions.at(-1).questionId;
      const eAns = makeEnv(ws.mainHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 220 });
      assertStateInTemp(ws.mainHome, ['answer', qId, '--source', 'user', 'Second open item'], eAns.deps);
      assertCmdAccepted(
        await runCli(['answer', qId, '--source', 'user', 'Second open item'], eAns.deps),
        eAns.err,
        'answer',
      );
      assert.ok(eAns.posts().find((p) => p.path === msgsPath(childId)), 'expected ANSWER POST to child');
    }

    const recFile = path.join(ws.workDir, `rec-${++msgSeq}.json`);
    await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');
    let kw;
    if (addOpenAnswer) {
      const eAsk = makeEnv(ws.mainHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 260 });
      assertStateInTemp(ws.mainHome, ['handoff', 'ask', seat.name, '--json'], eAsk.deps);
      assertCmdAccepted(await runCli(['handoff', 'ask', seat.name, '--json'], eAsk.deps), eAsk.err, 'handoff ask');
      const askOut = JSON.parse(eAsk.out[0]);
      kw = askOut.passcode;
      const rAskAck = await deliverText(
        ws.mainHome,
        ws.workDir,
        mainId,
        buildReply({ typ: 'ACK', ref: askOut.event.eventId, from: childId, target: mainId }),
        { routes: watchedRoutes, clock, uuidStart: 280 },
      );
      assert.equal(rAskAck.code, EXIT.OK, JSON.stringify(rAskAck.err));
    } else {
      kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
    }
    const eH = makeEnv(ws.mainHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps);
    assertCmdAccepted(
      await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps),
      eH.err,
      'handoff start',
    );
    const offerBody = eH.posts().find((p) => p.path === msgsPath(succId)).body.text;
    const handoffId = (await readJson(projFile)).handoffs[0].handoffId;

    const rOffer = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes: watchedRoutes, clock, uuidStart: 320 });
    assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
    const rMainOfferAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes: watchedRoutes, clock, uuidStart: 340 });
    assert.equal(rMainOfferAck.code, EXIT.OK, JSON.stringify(rMainOfferAck.err));
    const dataBody = rMainOfferAck.posts().find((p) => p.path === msgsPath(succId)).body.text;
    const rData = await deliverText(ws.succHome, ws.workDir, succId, dataBody, { routes: watchedRoutes, clock, uuidStart: 360 });
    assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes: watchedRoutes, clock, uuidStart: 380 });

    const eConf = makeEnv(ws.succHome, { routes: watchedRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
    assertStateInTemp(ws.succHome, ['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps);
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'handoff confirm');
    const okBody = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes: watchedRoutes, clock, uuidStart: 420 });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

    const predRelEv = (await readJson(projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.ok(predRelEv, 'expected PREDECESSOR_RELEASE event after switch');
    const rPredAck = await deliverText(
      ws.mainHome,
      ws.workDir,
      mainId,
      buildReply({ typ: 'ACK', ref: predRelEv.eventId, from: childId, target: mainId }),
      { routes: watchedRoutes, clock, uuidStart: 440 },
    );
    assert.equal(rPredAck.code, EXIT.OK, JSON.stringify(rPredAck.err));
  });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];
  const copies = seat.events.filter((e) => e.copyOf);
  const copyEv = copies[0];
  assert.ok(copyEv && !copyEv.endState, 'expected at least one open handoff copy after switch');
  return { routes, projFile, seat, copyEv, copies, mainId, childId, succId, clock };
}

async function expireCopyToUnverifiable(ws, ctx, uuidStart = 600, targetCopyId = ctx.copyEv.eventId) {
  ctx.clock.t += 61 * MIN;
  const eStatus = makeEnv(ws.mainHome, {
    routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart,
  });
  assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
  const code = await runCli(['status'], eStatus.deps);
  assert.equal(code, EXIT.UNPROVEN, `expected status exit 4 when copy becomes UNVERIFIABLE, got ${code}`);
  assert.equal(
    eStatus.out.some((l) => l.includes(targetCopyId) && l.includes('UNVERIFIABLE')),
    true,
    `status stdout must report UNVERIFIABLE for copy:\n${eStatus.out.join('\n')}`,
  );
  const updated = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === targetCopyId);
  assert.equal(updated.endState, 'UNVERIFIABLE');
  return updated;
}

async function assertReleaseBlockedAndDiscardable(ws, ctx, expectedEndState, uuidBase) {
  const copyId = ctx.copyEv.eventId;
  const id8 = copyId.slice(0, 8);
  const rawBefore = await fsp.readFile(ctx.projFile);

  // Without --discard-copies: OPEN_COPIES, exit 7, line with short id and end state, no request, unchanged project file.
  const eBlock = makeEnv(ws.mainHome, {
    routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: uuidBase,
  });
  assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eBlock.deps);
  const codeBlock = await runCli(['team', 'release', ctx.seat.name], eBlock.deps);
  assert.equal(codeBlock, EXIT.REJECTED, `${expectedEndState}: expected exit 7, got ${codeBlock}`);
  assert.match(eBlock.err.join('\n'), /^OPEN_COPIES:/m);
  assert.equal(
    eBlock.err.some((l) => l.includes(id8) && l.includes(expectedEndState)),
    true,
    `${expectedEndState}: stderr must include a line with ${id8} and ${expectedEndState}, got: ${JSON.stringify(eBlock.err)}`,
  );
  assert.equal(eBlock.calls.length, 0, `${expectedEndState}: blocked release must make no REST request`);
  assert.deepEqual(await fsp.readFile(ctx.projFile), rawBefore, `${expectedEndState}: project file must remain unchanged`);

  // With --discard-copies: exit 0, copy becomes FAILED(RELEASED), one RELEASE sent, output names the copy.
  const eForce = makeEnv(ws.mainHome, {
    routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: uuidBase + 20,
  });
  assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name, '--discard-copies'], eForce.deps);
  const codeForce = await runCli(['team', 'release', ctx.seat.name, '--discard-copies'], eForce.deps);
  assert.equal(codeForce, EXIT.OK, `${expectedEndState} --discard-copies: ${JSON.stringify(eForce.err)}`);
  const finalCopy = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === copyId);
  assert.equal(finalCopy.endState, 'FAILED(RELEASED)');
  assert.equal(eForce.posts().length, 1, `${expectedEndState}: expected exactly 1 POST`);
  assert.equal(eForce.posts()[0].path, msgsPath(ctx.succId));
  assert.equal(parseHeader(eForce.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');
  assert.equal(
    eForce.out.some((l) => l.includes(id8) && l.includes('FAILED(RELEASED)')),
    true,
    `${expectedEndState}: --discard-copies output must name copy ${id8}, got: ${JSON.stringify(eForce.out)}`,
  );
}

test('team release stops for UNVERIFIABLE handoff copy and discards it with --discard-copies', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    await expireCopyToUnverifiable(ws, ctx, 600);
    await assertReleaseBlockedAndDiscardable(ws, ctx, 'UNVERIFIABLE', 620);
  });
});

test('team release stops for FAILED(NOT_SENT) handoff copy and discards it with --discard-copies', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    // runAttempt only sets deadlineAt alongside the first attempt, so FAILED(NOT_SENT) cannot arise
    // purely through CLI calls on a copy; set the persisted copy state in the project file directly.
    const proj = await readJson(ctx.projFile);
    const copy = proj.slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    copy.firstAttemptAt = null;
    copy.attempts = [];
    copy.state = 'DONE';
    copy.endState = 'FAILED(NOT_SENT)';
    await writeJson(ctx.projFile, proj);

    await assertReleaseBlockedAndDiscardable(ws, ctx, 'FAILED(NOT_SENT)', 620);
  });
});

test('team release proceeds without warning when handoff copy ended CONFIRMED', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    const rAck = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'ACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 600 },
    );
    assert.equal(rAck.code, EXIT.OK, JSON.stringify(rAck.err));
    const confirmed = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    assert.equal(confirmed.endState, 'CONFIRMED');

    const eRel = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 620,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eRel.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.deepEqual(eRel.err, []);
    assert.equal(eRel.posts().length, 1);
    assert.equal(eRel.posts()[0].path, msgsPath(ctx.succId));
    assert.equal(parseHeader(eRel.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');
    assert.equal((await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId).endState, 'CONFIRMED');
  });
});

test('UNVERIFIABLE copy with late ACK keeps its endState and causes no warning; late NACK still stops release', { timeout: CASE_MS }, async () => {
  // 1) Late ACK through wsr receive keeps UNVERIFIABLE and lets team release proceed without warning.
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    await expireCopyToUnverifiable(ws, ctx, 600);

    const rLateAck = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'ACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 620 },
    );
    assert.equal(rLateAck.code, EXIT.UNPROVEN, `late ACK on UNVERIFIABLE keeps exit 4, got ${rLateAck.code}`);
    const afterAck = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    assert.equal(afterAck.endState, 'UNVERIFIABLE');
    assert.equal(afterAck.log.some((entry) => entry.typ === 'ACK'), true);

    const eRel = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 640,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eRel.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.deepEqual(eRel.err, []);
    assert.equal(eRel.posts().length, 1);
    assert.equal(eRel.posts()[0].path, msgsPath(ctx.succId));
    assert.equal(parseHeader(eRel.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');
    assert.equal(
      (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId).endState,
      'UNVERIFIABLE',
    );
  });

  // 2) Late NACK through wsr receive keeps UNVERIFIABLE and still stops team release.
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    await expireCopyToUnverifiable(ws, ctx, 600);

    const rLateNack = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'NACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId, reason: 'REJECTED' }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 620 },
    );
    assert.equal(rLateNack.code, EXIT.UNPROVEN, `late NACK on UNVERIFIABLE keeps exit 4, got ${rLateNack.code}`);
    const afterNack = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    assert.equal(afterNack.endState, 'UNVERIFIABLE');
    assert.equal(afterNack.log.some((entry) => entry.typ === 'NACK'), true);

    const rawBefore = await fsp.readFile(ctx.projFile);
    const id8 = ctx.copyEv.eventId.slice(0, 8);
    const eBlock = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 640,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eBlock.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eBlock.deps), EXIT.REJECTED);
    assert.match(eBlock.err.join('\n'), /^OPEN_COPIES:/m);
    assert.equal(
      eBlock.err.some((l) => l.includes(id8) && l.includes('UNVERIFIABLE')),
      true,
      `stderr must include a line with ${id8} and UNVERIFIABLE, got: ${JSON.stringify(eBlock.err)}`,
    );
    assert.equal(eBlock.calls.length, 0);
    assert.deepEqual(await fsp.readFile(ctx.projFile), rawBefore);
  });
});

test('team release tolerates an ended unresolved copy without a log field', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    await expireCopyToUnverifiable(ws, ctx, 600);

    const proj = await readJson(ctx.projFile);
    const copy = proj.slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    delete copy.log;
    await writeJson(ctx.projFile, proj);

    await assertReleaseBlockedAndDiscardable(ws, ctx, 'UNVERIFIABLE', 620);
  });
});

test('team release stops for copy rejected via NACK before deadline and discards it with --discard-copies', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    const rNack = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'NACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId, reason: 'UNASSIGNED' }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 600 },
    );
    assert.equal(rNack.code, EXIT.FAIL, `NACK before deadline must exit 1, got ${rNack.code}`);
    const rejected = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    assert.equal(rejected.endState, 'FAILED(REJECTED:UNASSIGNED)');

    await assertReleaseBlockedAndDiscardable(ws, ctx, 'FAILED(REJECTED:UNASSIGNED)', 620);
  });

  // A late ACK on a FAILED(REJECTED:...) copy keeps its endState and causes no warning.
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    const rNack = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'NACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId, reason: 'UNASSIGNED' }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 600 },
    );
    assert.equal(rNack.code, EXIT.FAIL);

    const rLateAck = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'ACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 620 },
    );
    assert.equal(rLateAck.code, EXIT.FAIL);
    const afterAck = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    assert.equal(afterAck.endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.equal(afterAck.log.some((entry) => entry.typ === 'ACK'), true);

    const eRel = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 640,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eRel.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.deepEqual(eRel.err, []);
    assert.equal(eRel.posts().length, 1);
    assert.equal(
      (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId).endState,
      'FAILED(REJECTED:UNASSIGNED)',
    );
  });
});

// Runs a second real seat handoff (succ -> succ2) where copy1 is in openAtStart of handoff 2,
// expires to UNVERIFIABLE before the second switch, and is copied again as copy2 (copyOf === copy1).
async function runSecondHandoffWithExpiredFirstCopy(ws) {
  const succ2Id = uid(4);
  const ctx = await switchWithOpenCopy(ws, {
    extraSessions: [{ id: succ2Id, title: 'Successor2', computerId: COMP_SUCC }],
  });
  const copy1Id = ctx.copyEv.eventId;

  // Advance to T0 + 30m: copy1 is still open (deadline T0 + 60m), while handoff 2's until becomes T0 + 80m.
  ctx.clock.t += 30 * MIN;
  const eAsk = makeEnv(ws.mainHome, {
    routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 600,
  });
  assertStateInTemp(ws.mainHome, ['handoff', 'ask', ctx.seat.name, '--json'], eAsk.deps);
  assertCmdAccepted(await runCli(['handoff', 'ask', ctx.seat.name, '--json'], eAsk.deps), eAsk.err, 'handoff ask 2');
  const askOut = JSON.parse(eAsk.out[0]);
  const kw2 = askOut.passcode;
  // Confirm the handoff ask request event so it does not cause unrelated retries during status.
  const rAskAck = await deliverText(
    ws.mainHome,
    ws.workDir,
    ctx.mainId,
    buildReply({ typ: 'ACK', ref: askOut.event.eventId, from: ctx.succId, target: ctx.mainId }),
    { routes: ctx.routes, clock: ctx.clock, uuidStart: 610 },
  );
  assert.equal(rAskAck.code, EXIT.OK, JSON.stringify(rAskAck.err));

  const recFile2 = path.join(ws.workDir, `rec2-${++msgSeq}.json`);
  await fsp.writeFile(recFile2, JSON.stringify(makeValidRecord(), null, 2), 'utf8');
  const eStart2 = makeEnv(ws.mainHome, {
    routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 620,
  });
  assertStateInTemp(ws.mainHome, ['handoff', 'start', ctx.seat.name, '--to', succ2Id, '--file', recFile2, '--passcode', kw2], eStart2.deps);
  assertCmdAccepted(
    await runCli(['handoff', 'start', ctx.seat.name, '--to', succ2Id, '--file', recFile2, '--passcode', kw2], eStart2.deps),
    eStart2.err,
    'handoff start 2',
  );
  const offer2Body = eStart2.posts().find((p) => p.path === msgsPath(succ2Id)).body.text;
  const h2 = (await readJson(ctx.projFile)).handoffs.at(-1);
  assert.equal(h2.openAtStart.includes(copy1Id), true, 'copy1 must be in openAtStart of handoff 2');

  const rOffer2 = await deliverText(ws.succ2Home, ws.workDir, succ2Id, offer2Body, { routes: ctx.routes, clock: ctx.clock, uuidStart: 640 });
  assert.equal(rOffer2.code, EXIT.OK, JSON.stringify(rOffer2.err));
  const rMainAck2 = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, rOffer2.posts()[0].body.text, { routes: ctx.routes, clock: ctx.clock, uuidStart: 660 });
  assert.equal(rMainAck2.code, EXIT.OK, JSON.stringify(rMainAck2.err));
  const data2Body = rMainAck2.posts().find((p) => p.path === msgsPath(succ2Id)).body.text;
  const rData2 = await deliverText(ws.succ2Home, ws.workDir, succ2Id, data2Body, { routes: ctx.routes, clock: ctx.clock, uuidStart: 680 });
  assert.equal(rData2.code, EXIT.OK, JSON.stringify(rData2.err));
  await deliverText(ws.mainHome, ws.workDir, ctx.mainId, rData2.posts()[0].body.text, { routes: ctx.routes, clock: ctx.clock, uuidStart: 700 });

  // Advance to T0 + 61m: past copy1's deadline (T0 + 60m) but before handoff 2's until (T0 + 80m).
  ctx.clock.t += 31 * MIN;
  const eExpire = makeEnv(ws.mainHome, {
    routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 720,
  });
  assertStateInTemp(ws.mainHome, ['status'], eExpire.deps);
  assert.equal(await runCli(['status'], eExpire.deps), EXIT.UNPROVEN, `expected copy1 to expire to UNVERIFIABLE:\n${eExpire.out.join('\n')}`);
  const pBeforeSw2 = await readJson(ctx.projFile);
  assert.equal(pBeforeSw2.slots[0].events.find((e) => e.eventId === copy1Id).endState, 'UNVERIFIABLE');
  assert.equal(pBeforeSw2.handoffs.at(-1).state, 'RECORD');

  // Complete second switch: copy1 keeps UNVERIFIABLE and copy2 is created with copyOf === copy1Id.
  const eConf2 = makeEnv(ws.succ2Home, {
    routes: ctx.routes, env: { FACTORY_SESSION_ID: succ2Id }, clock: ctx.clock, uuidStart: 740,
  });
  assertStateInTemp(ws.succ2Home, ['handoff', 'confirm', h2.handoffId.slice(0, 8)], eConf2.deps);
  assertCmdAccepted(await runCli(['handoff', 'confirm', h2.handoffId.slice(0, 8)], eConf2.deps), eConf2.err, 'handoff confirm 2');
  const ok2Body = eConf2.posts().find((p) => p.path === msgsPath(ctx.mainId)).body.text;
  const rSw2 = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, ok2Body, { routes: ctx.routes, clock: ctx.clock, uuidStart: 760 });
  assert.equal(rSw2.code, EXIT.OK, JSON.stringify(rSw2.err));

  const pAfterSw2 = await readJson(ctx.projFile);
  const copy1 = pAfterSw2.slots[0].events.find((e) => e.eventId === copy1Id);
  const copy2 = pAfterSw2.slots[0].events.find((e) => e.copyOf === copy1Id);
  assert.equal(copy1.endState, 'UNVERIFIABLE', 'already-ended copy1 must keep UNVERIFIABLE on second switch');
  assert.ok(copy2 && !copy2.endState, 'second switch must create a new open copy2 referencing copy1');

  const predRel2 = pAfterSw2.slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE' && e.target.sessionId === ctx.succId);
  assert.ok(predRel2, 'expected PREDECESSOR_RELEASE for first successor');
  const rPredAck2 = await deliverText(
    ws.mainHome,
    ws.workDir,
    ctx.mainId,
    buildReply({ typ: 'ACK', ref: predRel2.eventId, from: ctx.succId, target: ctx.mainId }),
    { routes: ctx.routes, clock: ctx.clock, uuidStart: 780 },
  );
  assert.equal(rPredAck2.code, EXIT.OK, JSON.stringify(rPredAck2.err));

  return { ...ctx, succ2Id, copy1, copy2 };
}

test('second handoff replaces an UNVERIFIABLE copy: confirmed newer copy allows release and keeps old endState', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await runSecondHandoffWithExpiredFirstCopy(ws);

    const rAck2 = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'ACK', ref: ctx.copy2.eventId, from: ctx.succ2Id, target: ctx.mainId }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 800 },
    );
    assert.equal(rAck2.code, EXIT.OK, JSON.stringify(rAck2.err));
    assert.equal(
      (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copy2.eventId).endState,
      'CONFIRMED',
    );

    const eRel = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 820,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eRel.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.deepEqual(eRel.err, []);
    assert.equal(eRel.posts().length, 1);
    assert.equal(eRel.posts()[0].path, msgsPath(ctx.succ2Id));
    assert.equal(parseHeader(eRel.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');

    const pAfter = await readJson(ctx.projFile);
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === ctx.copy1.eventId).endState, 'UNVERIFIABLE');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === ctx.copy2.eventId).endState, 'CONFIRMED');
  });
});

test('second handoff replaces an UNVERIFIABLE copy: unsafe newer copy blocks release naming only newer copy, and --discard-copies ends only newer copy', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await runSecondHandoffWithExpiredFirstCopy(ws);
    await expireCopyToUnverifiable(ws, ctx, 800, ctx.copy2.eventId);

    const id1Short = ctx.copy1.eventId.slice(0, 8);
    const id2Short = ctx.copy2.eventId.slice(0, 8);
    assert.notEqual(id1Short, id2Short, 'copy1 and copy2 must have distinct short ids');
    const rawBefore = await fsp.readFile(ctx.projFile);

    // Without --discard-copies: stops and names only copy2 (not copy1).
    const eBlock = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 820,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eBlock.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eBlock.deps), EXIT.REJECTED);
    assert.match(eBlock.err.join('\n'), /^OPEN_COPIES:/m);
    const copyLines = eBlock.err.filter((l) => l.startsWith('copy '));
    assert.equal(copyLines.length, 1, `expected exactly 1 copy line, got: ${JSON.stringify(eBlock.err)}`);
    assert.equal(copyLines[0].includes(id2Short) && copyLines[0].includes('UNVERIFIABLE'), true, copyLines[0]);
    assert.equal(eBlock.err.some((l) => l.includes(id1Short)), false, `replaced copy1 must not be listed: ${JSON.stringify(eBlock.err)}`);
    assert.equal(eBlock.calls.length, 0);
    assert.deepEqual(await fsp.readFile(ctx.projFile), rawBefore);

    // With --discard-copies --json: discards only copy2 (full event id), leaves copy1 UNVERIFIABLE, sends 1 RELEASE.
    const eForce = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 840,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name, '--discard-copies', '--json'], eForce.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name, '--discard-copies', '--json'], eForce.deps), EXIT.OK, JSON.stringify(eForce.err));
    const jsonOut = JSON.parse(eForce.out[0]);
    assert.deepEqual(jsonOut.discardedCopies, [ctx.copy2.eventId]);
    assert.equal(eForce.posts().length, 1);
    assert.equal(eForce.posts()[0].path, msgsPath(ctx.succ2Id));
    assert.equal(parseHeader(eForce.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');

    const pAfter = await readJson(ctx.projFile);
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === ctx.copy1.eventId).endState, 'UNVERIFIABLE');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === ctx.copy2.eventId).endState, 'FAILED(RELEASED)');
  });
});

test('two independent unsafe copies from one handoff both stop team release and both are discarded with --discard-copies', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws, { addOpenAnswer: true });
    assert.equal(ctx.copies.length, 2, `expected 2 independent copies, got ${ctx.copies.length}`);
    const [copyA, copyB] = ctx.copies;
    assert.equal(copyA.typ, 'WORK');
    assert.equal(copyB.typ, 'ANSWER');
    assert.notEqual(copyA.copyOf, copyB.eventId, 'copyA must not copy copyB');
    assert.notEqual(copyB.copyOf, copyA.eventId, 'copyB must not copy copyA');
    const shortA = copyA.eventId.slice(0, 8);
    const shortB = copyB.eventId.slice(0, 8);
    assert.notEqual(shortA, shortB, 'independent copies must have distinct short ids');

    // Let both copies expire to UNVERIFIABLE through the router.
    ctx.clock.t += 61 * MIN;
    const eStatus = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 600,
    });
    assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.UNPROVEN);
    assert.equal(eStatus.out.some((l) => l.includes(copyA.eventId) && l.includes('UNVERIFIABLE')), true);
    assert.equal(eStatus.out.some((l) => l.includes(copyB.eventId) && l.includes('UNVERIFIABLE')), true);

    const pExpired = await readJson(ctx.projFile);
    assert.equal(pExpired.slots[0].events.find((e) => e.eventId === copyA.eventId).endState, 'UNVERIFIABLE');
    assert.equal(pExpired.slots[0].events.find((e) => e.eventId === copyB.eventId).endState, 'UNVERIFIABLE');

    const rawBefore = await fsp.readFile(ctx.projFile);

    // Without --discard-copies: stops with OPEN_COPIES, exit 7, naming BOTH copies, no request, unchanged file.
    const eBlock = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 620,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eBlock.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eBlock.deps), EXIT.REJECTED);
    assert.match(eBlock.err.join('\n'), /^OPEN_COPIES:/m);
    const copyLines = eBlock.err.filter((l) => l.startsWith('copy '));
    assert.equal(copyLines.length, 2, `expected 2 copy lines, got: ${JSON.stringify(eBlock.err)}`);
    assert.equal(copyLines.some((l) => l.includes(shortA) && l.includes('WORK') && l.includes('UNVERIFIABLE')), true, JSON.stringify(copyLines));
    assert.equal(copyLines.some((l) => l.includes(shortB) && l.includes('ANSWER') && l.includes('UNVERIFIABLE')), true, JSON.stringify(copyLines));
    assert.equal(eBlock.calls.length, 0);
    assert.deepEqual(await fsp.readFile(ctx.projFile), rawBefore);

    // With --discard-copies --json: ends BOTH copies as FAILED(RELEASED) (full ids in JSON) and sends one RELEASE.
    const eForce = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 640,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name, '--discard-copies', '--json'], eForce.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name, '--discard-copies', '--json'], eForce.deps), EXIT.OK, JSON.stringify(eForce.err));
    const jsonOut = JSON.parse(eForce.out[0]);
    assert.deepEqual(jsonOut.discardedCopies, [copyA.eventId, copyB.eventId]);
    assert.equal(eForce.posts().length, 1);
    assert.equal(eForce.posts()[0].path, msgsPath(ctx.succId));
    assert.equal(parseHeader(eForce.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');

    const pAfter = await readJson(ctx.projFile);
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === copyA.eventId).endState, 'FAILED(RELEASED)');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === copyB.eventId).endState, 'FAILED(RELEASED)');
  });
});

async function expireCopyToProvenInHistory(ws, ctx, uuidStart = 600) {
  ctx.clock.t += 61 * MIN;
  const provenRoutes = {
    ...ctx.routes,
    [`GET ${msgsPath(ctx.succId)}`]: {
      status: 200,
      json: { messages: [{ role: 'user', text: ctx.copyEv.header }] },
    },
  };
  const eStatus = makeEnv(ws.mainHome, {
    routes: provenRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart,
  });
  assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
  const code = await runCli(['status'], eStatus.deps);
  assert.equal(code, EXIT.UNPROVEN, `expected status exit 4 when copy becomes PROVEN_IN_HISTORY, got ${code}`);
  assert.equal(
    eStatus.out.some((l) => l.includes(ctx.copyEv.eventId) && l.includes('PROVEN_IN_HISTORY')),
    true,
    `status stdout must report PROVEN_IN_HISTORY for copy:\n${eStatus.out.join('\n')}`,
  );
  const updated = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
  assert.equal(updated.endState, 'PROVEN_IN_HISTORY');
  return updated;
}

test('PROVEN_IN_HISTORY copy with late NACK (UNASSIGNED or DAMAGED) stops team release and is discarded with --discard-copies', { timeout: CASE_MS }, async (t) => {
  for (const reason of ['UNASSIGNED', 'DAMAGED']) {
    await t.test(`late NACK ${reason}`, async () => {
      await withTempWorkspace(async (ws) => {
        const ctx = await switchWithOpenCopy(ws);
        await expireCopyToProvenInHistory(ws, ctx, 600);

        const rLateNack = await deliverText(
          ws.mainHome,
          ws.workDir,
          ctx.mainId,
          buildReply({ typ: 'NACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId, reason }),
          { routes: ctx.routes, clock: ctx.clock, uuidStart: 620 },
        );
        assert.equal(rLateNack.code, EXIT.UNPROVEN, `late NACK ${reason} on PROVEN_IN_HISTORY keeps exit 4, got ${rLateNack.code}`);
        const afterNack = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
        assert.equal(afterNack.endState, 'PROVEN_IN_HISTORY');
        assert.equal(afterNack.log.some((entry) => entry.typ === 'NACK' && entry.reason === reason), true);

        await assertReleaseBlockedAndDiscardable(ws, ctx, 'PROVEN_IN_HISTORY', 640);
      });
    });
  }
});

test('PROVEN_IN_HISTORY copy without reply or with NACK followed by ACK causes no warning and keeps its endState', { timeout: CASE_MS }, async () => {
  // 1) PROVEN_IN_HISTORY without any reply: no warning, endState stays PROVEN_IN_HISTORY.
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    await expireCopyToProvenInHistory(ws, ctx, 600);

    const eRel = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 620,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eRel.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.deepEqual(eRel.err, []);
    assert.equal(eRel.posts().length, 1);
    assert.equal(eRel.posts()[0].path, msgsPath(ctx.succId));
    assert.equal(parseHeader(eRel.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');
    assert.equal(
      (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId).endState,
      'PROVEN_IN_HISTORY',
    );
  });

  // 2) PROVEN_IN_HISTORY with NACK followed by ACK: no warning, endState stays PROVEN_IN_HISTORY.
  await withTempWorkspace(async (ws) => {
    const ctx = await switchWithOpenCopy(ws);
    await expireCopyToProvenInHistory(ws, ctx, 600);

    const rLateNack = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'NACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId, reason: 'UNASSIGNED' }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 620 },
    );
    assert.equal(rLateNack.code, EXIT.UNPROVEN);

    const rLateAck = await deliverText(
      ws.mainHome,
      ws.workDir,
      ctx.mainId,
      buildReply({ typ: 'ACK', ref: ctx.copyEv.eventId, from: ctx.succId, target: ctx.mainId }),
      { routes: ctx.routes, clock: ctx.clock, uuidStart: 630 },
    );
    assert.equal(rLateAck.code, EXIT.UNPROVEN);

    const afterReplies = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId);
    assert.equal(afterReplies.endState, 'PROVEN_IN_HISTORY');
    assert.deepEqual(afterReplies.log.map((entry) => entry.typ), ['NACK', 'ACK']);

    const eRel = makeEnv(ws.mainHome, {
      routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock: ctx.clock, uuidStart: 640,
    });
    assertStateInTemp(ws.mainHome, ['team', 'release', ctx.seat.name], eRel.deps);
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    assert.deepEqual(eRel.err, []);
    assert.equal(eRel.posts().length, 1);
    assert.equal(eRel.posts()[0].path, msgsPath(ctx.succId));
    assert.equal(parseHeader(eRel.posts()[0].body.text.split('\n')[0])?.typ, 'RELEASE');
    assert.equal(
      (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === ctx.copyEv.eventId).endState,
      'PROVEN_IN_HISTORY',
    );
  });
});
