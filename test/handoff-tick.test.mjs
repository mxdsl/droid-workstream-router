import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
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

// Seam tests for role handoff — main & successor tick and until deadline cleanup (S12: T1, T2, R3-01).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_SUCC = 'comp-succ';
const COMP_SUCC2 = 'comp-succ-2';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-htick-'));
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
    task: 'Tick handoff work',
    status: 'Ready for tick test.',
    work_state_ref: 'branch:feat/tick',
    evidence_ref: 'ci:55',
    next_step: 'Continue on successor',
    ...overrides,
  };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides });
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

async function setupActiveProject(ws, {
  mainId = uid(1), childId = uid(2), succId = uid(3), succ2Id = uid(4), clock = { t: T0 },
} = {}) {
  const routes = makeSessionRoutes([
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_MAIN },
    { id: succId, title: 'Successor', computerId: COMP_SUCC },
    { id: succ2Id, title: 'Successor2', computerId: COMP_SUCC2 },
  ]);
  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);
  const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
  await fsp.writeFile(taskFile, 'Seat task', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps), EXIT.OK);
  const rAssign = await deliverText(ws.childHome, ws.workDir, childId, eAdd.posts()[0].body.text, { routes, clock, uuidStart: 140 });
  await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: 160 });
  const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
  await runCli(['status'], eStatus.deps);
  const rWork = await deliverText(ws.childHome, ws.workDir, childId, eStatus.posts()[0].body.text, { routes, clock, uuidStart: 200 });
  await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: 220 });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  return { routes, mainStateDir, projFile, proj, seat: proj.slots[0], mainId, childId, succId, succ2Id, clock };
}

// ===========================================================================
// S12a: Main tick first attempts (ANSWER, HANDOFF, HANDOFF_DATA), not after until, never REDIRECTED
// ===========================================================================

test('handoff S12a: main tick sends first attempt for PLANNED ANSWER, HANDOFF, and HANDOFF_DATA before until, never after until, and never retries REDIRECTED (T1, M-answer-first-missing, M-redirect-retry)', { timeout: CASE_MS }, async () => {
  // 1) ANSWER in PLANNED with 0 attempts at ACTIVE seat -> tick makes 1 first attempt (M-answer-first-missing)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, proj, seat, mainId, childId } = await setupActiveProject(ws, { clock });
    const ansId = uid(401);
    const ansMsg = buildMessage({
      typ: 'ANSWER', eventId: ansId, projectId: proj.projectId, from: mainId,
      target: childId, roleId: seat.roleId, name: proj.name, text: `question=${uid(400)} source=user\n\nPlanned answer`,
    });
    const p = await readJson(projFile);
    p.slots[0].events.push({
      eventId: ansId, typ: 'ANSWER', kind: 'slot',
      target: { sessionId: childId, name: seat.name }, header: ansMsg.header, body: ansMsg.body,
      createdAt: new Date(clock.t).toISOString(), firstAttemptAt: null, deadlineAt: null,
      attempts: [], state: 'PLANNED', endState: null, log: [],
    });
    // Also add an REDIRECTED event with due retry timestamp -> must never be sent (M-redirect-retry)
    const redirId = uid(402);
    const redirMsg = buildMessage({
      typ: 'WORK', eventId: redirId, projectId: proj.projectId, from: mainId,
      target: childId, roleId: seat.roleId, name: proj.name, text: 'Redirected work',
    });
    p.slots[0].events.push({
      eventId: redirId, typ: 'WORK', kind: 'slot',
      target: { sessionId: childId, name: seat.name }, header: redirMsg.header, body: redirMsg.body,
      createdAt: new Date(clock.t - 20 * MIN).toISOString(),
      firstAttemptAt: new Date(clock.t - 20 * MIN).toISOString(),
      deadlineAt: new Date(clock.t + 40 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t - 20 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'DONE', endState: 'REDIRECTED', log: [],
    });
    await writeJson(projFile, p);

    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    assert.equal(eTick.posts().length, 1, 'tick must send first attempt for PLANNED ANSWER and never REDIRECTED (M-answer-first-missing)');
    assert.equal(extractBodyText(eTick.posts()[0].body.text).hdr.eventId, ansId);
    const afterEv = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === ansId);
    assert.equal(afterEv.attempts.length, 1);
    assert.ok(afterEv.deadlineAt, 'first attempt must start deadline');
  });

  // 2) HANDOFF (OFFER) and HANDOFF_DATA (RECORD) in PLANNED with 0 attempts -> tick sends 1 first attempt before until
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, succId } = await setupActiveProject(ws, { clock });
    const recFile = path.join(ws.workDir, 'rec.json');
    await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');

    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err, 'handoff start');
    const offerEvId = extractBodyText(eStart.posts()[0].body.text).hdr.eventId;

    // Reset HANDOFF to PLANNED (0 attempts) before until -> tick sends 1 first attempt
    const p1 = await readJson(projFile);
    const hEv = p1.slots[0].events.find((e) => e.eventId === offerEvId);
    hEv.state = 'PLANNED';
    hEv.attempts = [];
    hEv.firstAttemptAt = null;
    hEv.deadlineAt = null;
    await writeJson(projFile, p1);

    const eTickH = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    await runCli(['tick'], eTickH.deps);
    assert.equal(eTickH.posts().length, 1, 'tick must send first attempt for PLANNED HANDOFF before until');
    assert.equal(extractBodyText(eTickH.posts()[0].body.text).hdr.eventId, offerEvId);

    // Move to RECORD via ACK -> reset HANDOFF_DATA to PLANNED (0 attempts) -> tick sends 1 first attempt
    const rAck = await deliverText(
      ws.mainHome, ws.workDir, mainId,
      buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId }),
      { routes, clock, uuidStart: 530 },
    );
    const dataEvId = extractBodyText(rAck.posts().find((p) => p.path === msgsPath(succId)).body.text).hdr.eventId;
    const p2 = await readJson(projFile);
    const dEv = p2.slots[0].events.find((e) => e.eventId === dataEvId);
    dEv.state = 'PLANNED';
    dEv.attempts = [];
    dEv.firstAttemptAt = null;
    dEv.deadlineAt = null;
    await writeJson(projFile, p2);

    const eTickD = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540 });
    await runCli(['tick'], eTickD.deps);
    assert.equal(eTickD.posts().length, 1, 'tick must send first attempt for PLANNED HANDOFF_DATA before until');
    assert.equal(extractBodyText(eTickD.posts()[0].body.text).hdr.eventId, dataEvId);
  });
});

// ===========================================================================
// S12b: Successor tick (T2: empty projects dir, missing OK outbox, not blocked by closing/missing project, retry at +10 min, hint once on undecided end)
// ===========================================================================

test('handoff S12b: successor tick with empty projects dir recreates missing OK outbox, retries HANDOFF_OK at +10 min without/with closing local project, reports once after undecided end without creating new event (T2, M-ok-blocked, M-tick-new-ok)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, proj, seat, mainId, succId } = await setupActiveProject(ws, { clock });
    const recFile = path.join(ws.workDir, 'rec.json');
    await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');

    // Drive handoff to CONFIRMED on succHome (which has NO projects/ directory)
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err, 'handoff start');
    const rOffer = await deliverText(ws.succHome, ws.workDir, succId, eStart.posts()[0].body.text, { routes, clock, uuidStart: 510 });
    const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: 520 });
    const rData = await deliverText(ws.succHome, ws.workDir, succId, rMainAck.posts().find((p) => p.path === msgsPath(succId)).body.text, { routes, clock, uuidStart: 530 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 540 });
    const handoffId = (await readJson(projFile)).handoffs[0].handoffId;

    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 550 });
    assertCmdAccepted(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), eConf.err, 'confirm');
    const okEvId = extractBodyText(eConf.posts()[0].body.text).hdr.eventId;

    const succStateDir = pathMod(process.platform).join(ws.succHome, STATE_DIR_NAME);
    assert.equal(fs.existsSync(path.join(succStateDir, 'projects')), false, 'successor must start with empty project list');

    // 1) Delete outbox file -> tick recreates it with SAME eventId and sends 1 POST
    const okOutboxFile = path.join(succStateDir, 'outbox', `${okEvId}.json`);
    await fsp.rm(okOutboxFile);
    const eTick1 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 560 });
    assertStateInTemp(ws.succHome, ['tick'], eTick1.deps);
    await runCli(['tick'], eTick1.deps);
    assert.equal(eTick1.posts().length, 1, 'tick must recreate missing OK outbox file and send 1 POST');
    assert.equal(extractBodyText(eTick1.posts()[0].body.text).hdr.eventId, okEvId);
    assert.equal(fs.existsSync(okOutboxFile), true);

    // 2) Retry after 10 min without local project file (M-ok-blocked)
    clock.t = T0 + 11 * MIN;
    const eTick2 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 570 });
    await runCli(['tick'], eTick2.deps);
    assert.equal(eTick2.posts().length, 1, 'HANDOFF_OK must retry at +10 min without local project file (M-ok-blocked)');
    assert.equal(extractBodyText(eTick2.posts()[0].body.text).hdr.eventId, okEvId);

    // 3) Retry after another 10 min WITH a local closing project file for projId (M-ok-blocked)
    const fmtSucc = await readJson(path.join(succStateDir, 'format.json'));
    await writeJson(path.join(succStateDir, 'projects', `${proj.projectId}.json`), {
      formatVersion: FORMAT_VERSION, projectId: proj.projectId, name: proj.name, status: 'ACTIVE',
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() },
      stateHost: COMP_SUCC, stateDirId: fmtSucc.stateDirId,
      main: { roleId: uid(900), sessionId: mainId }, slots: [], questions: [], ledger: {},
    });
    clock.t = T0 + 22 * MIN;
    const eTick3 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 580 });
    await runCli(['tick'], eTick3.deps);
    assert.equal(eTick3.posts().length, 1, 'HANDOFF_OK must NOT be blocked by local closing project (M-ok-blocked)');
    assert.equal((await readJson(okOutboxFile)).endState, null);

    // 4) Deadline end without decisive reply -> tick creates NO new event (M-tick-new-ok), next interactive run prints exact hint ONCE
    clock.t = T0 + 65 * MIN;
    const eTickDead = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 590 });
    await runCli(['tick'], eTickDead.deps);
    assert.equal(eTickDead.posts().length, 0, 'tick must NOT create/send a new HANDOFF_OK after undecided end (M-tick-new-ok)');
    assert.equal((await readJson(okOutboxFile)).endState, 'UNVERIFIABLE');
    const sessAfter = await readJson(path.join(succStateDir, 'sessions', `${succId}.json`));
    assert.deepEqual(sessAfter.handoff.ok, [okEvId], 'tick must not append a new event to handoff.ok (M-tick-new-ok)');

    const expectedHint = `handoff ${handoffId.slice(0, 8)}: no answer from the main; run \`wsr handoff confirm ${handoffId.slice(0, 8)}\``;
    const eStatus1 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 600 });
    assertStateInTemp(ws.succHome, ['status'], eStatus1.deps);
    await runCli(['status'], eStatus1.deps);
    assert.equal(
      eStatus1.out.join('\n').includes(expectedHint),
      true,
      `next interactive run must print undecided-end hint once:\n${eStatus1.out.join('\n')}`,
    );

    const eStatus2 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 610 });
    await runCli(['status'], eStatus2.deps);
    assert.equal(eStatus2.out.join('\n').includes(expectedHint), false, 'undecided-end hint must only print once');
  });
});

// ===========================================================================
// S12c: Deadline at until in tick (R3-01: unattempted & attempted HANDOFF / HANDOFF_DATA, single write, 0 POST, restart without --replace, late ACK log only)
// ===========================================================================

test('handoff S12c: tick at until ends unattempted and attempted HANDOFF and HANDOFF_DATA with FAILED(DEADLINE) and DISCARDED(DEADLINE) in 1 project write with 0 POST; handoff start works without --replace; late ACK is log only (R3-01, M-no-deadline, M-deadline-post, M-deadline-split)', { timeout: CASE_MS }, async () => {
  const cases = [
    { kind: 'HANDOFF', attempted: false, seatLoosen: false },
    { kind: 'HANDOFF', attempted: true, seatLoosen: true },
    { kind: 'HANDOFF_DATA', attempted: false, seatLoosen: false },
    { kind: 'HANDOFF_DATA', attempted: true, seatLoosen: false },
  ];

  for (const sc of cases) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const { routes, projFile, seat, mainId, succId, succ2Id } = await setupActiveProject(ws, { clock });
      const recFile = path.join(ws.workDir, 'rec.json');
      await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');

      const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
      const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
      assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err, 'handoff start');
      const offerEvId = extractBodyText(eStart.posts()[0].body.text).hdr.eventId;
      let targetEvId = offerEvId;

      if (sc.kind === 'HANDOFF_DATA') {
        const rAck = await deliverText(
          ws.mainHome, ws.workDir, mainId,
          buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId }),
          { routes, clock, uuidStart: 510 },
        );
        targetEvId = extractBodyText(rAck.posts().find((p) => p.path === msgsPath(succId)).body.text).hdr.eventId;
      }

      if (!sc.attempted || sc.seatLoosen) {
        const p = await readJson(projFile);
        if (!sc.attempted) {
          const ev = p.slots[0].events.find((e) => e.eventId === targetEvId);
          ev.state = 'PLANNED';
          ev.attempts = [];
          ev.firstAttemptAt = null;
          ev.deadlineAt = null;
        }
        if (sc.seatLoosen) p.slots[0].state = 'RELEASING';
        await writeJson(projFile, p);
      }

      // Advance to until (T0 + 50 min) and run tick recording every atomic write to projFile
      clock.t = T0 + 50 * MIN;
      const projWriteSnaps = [];
      const eTick = makeEnv(ws.mainHome, {
        routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 530,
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

      const tag = `${sc.kind}/attempted=${sc.attempted}/loosen=${sc.seatLoosen}`;
      assert.equal(eTick.posts().length, 0, `${tag}: deadline end at until must send 0 POST (M-deadline-post)`);
      assert.equal(projWriteSnaps.length, 1, `${tag}: event end and DISCARDED(DEADLINE) must happen in 1 project write (M-deadline-split), saw ${projWriteSnaps.length}`);
      const snap = projWriteSnaps[0];
      assert.equal(snap.slots[0].events.find((e) => e.eventId === targetEvId)?.endState, 'FAILED(DEADLINE)', `${tag}: event must end FAILED(DEADLINE) (M-no-deadline)`);
      assert.equal(snap.handoffs[0].state, 'DISCARDED', `${tag}: handoff must become DISCARDED in same write (M-deadline-split)`);
      assert.equal(snap.handoffs[0].reason, 'DEADLINE', `${tag}: handoff reason must be DEADLINE`);

      // Late ACK afterwards -> 0 POST, only log entry
      const rLate = await deliverText(
        ws.mainHome, ws.workDir, mainId,
        buildReply({ typ: 'ACK', ref: targetEvId, from: succId, target: mainId }),
        { routes, clock, uuidStart: 540 },
      );
      assert.equal(rLate.posts().length, 0, `${tag}: late ACK after DEADLINE must send 0 POST`);
      const pAfterLate = await readJson(projFile);
      assert.equal(pAfterLate.handoffs[0].state, 'DISCARDED');
      assert.equal(pAfterLate.slots[0].events.find((e) => e.eventId === targetEvId).log.length, 1);

      // When seat is ACTIVE, a fresh handoff start WITHOUT --replace now succeeds with seq=2
      if (!sc.seatLoosen) {
        const kw2 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
        const eStart2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 550 });
        assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', succ2Id, '--file', recFile, '--passcode', kw2], eStart2.deps);
        assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succ2Id, '--file', recFile, '--passcode', kw2], eStart2.deps), eStart2.err, `${tag} restart without --replace`);
        const p2 = await readJson(projFile);
        assert.equal(p2.slots[0].handoffSeq, 2);
        assert.equal(p2.handoffs[1].seq, 2);
        assert.equal(p2.handoffs[1].state, 'OFFER');
      }
    });
  }
});

test('recheck under lock: tick moving to handoff until on lock acquire ends unattempted and due-retry HANDOFF with FAILED(DEADLINE) and DISCARDED(DEADLINE)', { timeout: CASE_MS }, async () => {
  const cases = [
    { label: 'unattempted', attempted: false },
    { label: 'due-retry', attempted: true },
  ];

  for (const sc of cases) {
    for (const moveClock of [true, false]) {
      await withTempWorkspace(async (ws) => {
        const clock = { t: T0 };
        const { routes, mainStateDir, projFile, seat, mainId, succId } = await setupActiveProject(ws, { clock });
        const recFile = path.join(ws.workDir, 'rec.json');
        await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');

        const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
        const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
        assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err, 'handoff start');
        const offerEvId = extractBodyText(eStart.posts()[0].body.text).hdr.eventId;

        const p = await readJson(projFile);
        const ev = p.slots[0].events.find((e) => e.eventId === offerEvId);
        const untilMs = Date.parse(p.handoffs[0].until);
        if (!sc.attempted) {
          ev.state = 'PLANNED';
          ev.attempts = [];
          ev.firstAttemptAt = null;
          ev.deadlineAt = null;
        } else {
          const at = new Date(T0).toISOString();
          ev.state = 'OPEN';
          ev.firstAttemptAt = at;
          ev.deadlineAt = new Date(T0 + 60 * MIN).toISOString();
          ev.attempts = [{ k: 1, at, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }];
        }
        await writeJson(projFile, p);

        // Start one second before until so pre-lock selection still considers HANDOFF sendable.
        clock.t = untilMs - 1000;
        const locksDir = pathMod(process.platform).join(mainStateDir, 'locks');
        let lockCalls = 0;
        let moved = false;
        const eTick = makeEnv(ws.mainHome, {
          routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 530,
          fsOverrides: {
            lstat: async (orig, target, ...rest) => {
              if (normPath(target) === normPath(locksDir)) {
                lockCalls += 1;
                if (moveClock && !moved) {
                  moved = true;
                  clock.t = untilMs;
                }
              }
              return orig(target, ...rest);
            },
          },
        });
        assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
        await runCli(['tick'], eTick.deps);

        const tag = `${sc.label}/moveClock=${moveClock}`;
        assert.equal(lockCalls, 1, `${tag}: tick must acquire only the seat-phase lock`);
        const after = await readJson(projFile);
        const afterEv = after.slots[0].events.find((e) => e.eventId === offerEvId);
        if (moveClock) {
          assert.equal(moved, true, `${tag}: clock move must trigger on lock acquire`);
          assert.equal(eTick.posts().length, 0, `${tag}: moving to until on lock acquire must send 0 POST`);
          assert.equal(afterEv.endState, 'FAILED(DEADLINE)', `${tag}: event must end FAILED(DEADLINE)`);
          assert.equal(after.handoffs[0].state, 'DISCARDED', `${tag}: handoff must become DISCARDED`);
          assert.equal(after.handoffs[0].reason, 'DEADLINE', `${tag}: handoff reason must be DEADLINE`);
        } else {
          assert.equal(moved, false, `${tag}: control must not move clock`);
          assert.equal(eTick.posts().length, 1, `${tag}: control must send HANDOFF once`);
          assert.equal(eTick.posts()[0].path, msgsPath(succId), tag);
          assert.equal(afterEv.attempts.length, sc.attempted ? 2 : 1, tag);
          assert.equal(afterEv.endState, null, tag);
          assert.equal(after.handoffs[0].state, 'OFFER', tag);
        }
      });
    }
  }
});

// ===========================================================================
// S12d: Start-side deadline cleanup (R3-01)
// ===========================================================================

test('handoff S12d: valid handoff start with a due handoff ends old one DISCARDED(DEADLINE) and starts seq 2 in OFFER with 1 POST to the new target only (R3-01)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, succId, succ2Id } = await setupActiveProject(ws, { clock });
    const recFile = path.join(ws.workDir, 'rec.json');
    await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');

    // Start handoff #1 to succId at T0
    const kw1 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw1], e1.deps), e1.err, 'handoff start 1');
    const offer1EvId = extractBodyText(e1.posts()[0].body.text).hdr.eventId;

    // Advance past until (T0 + 55 min) without running tick, then run valid handoff start to succ2Id WITHOUT --replace
    clock.t = T0 + 55 * MIN;
    const kw2 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', succ2Id, '--file', recFile, '--passcode', kw2], e2.deps);
    assertCmdAccepted(await runCli(['handoff', 'start', seat.name, '--to', succ2Id, '--file', recFile, '--passcode', kw2], e2.deps), e2.err, 'handoff start 2 after until');

    // Exactly 1 POST — to succ2Id only (never to succId)
    assert.equal(e2.posts().length, 1, `expected 1 POST to new target only, got ${JSON.stringify(e2.posts())}`);
    assert.equal(e2.posts()[0].path, msgsPath(succ2Id));

    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].handoffSeq, 2);
    assert.equal(pAfter.handoffs.length, 2);
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'DEADLINE');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === offer1EvId).endState, 'FAILED(DEADLINE)');
    assert.equal(pAfter.handoffs[1].seq, 2);
    assert.equal(pAfter.handoffs[1].state, 'OFFER');
    assert.equal(pAfter.handoffs[1].to, succ2Id);
  });
});
