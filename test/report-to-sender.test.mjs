import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEADLINE_MS, buildMessage, buildReply, processDue } from '../workstream-router/bin/delivery.mjs';
import { FORMAT_VERSION, acquireLock } from '../workstream-router/bin/state.mjs';
import { processDueSlots } from '../workstream-router/bin/team.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  CASE_MS, COMP_MAIN, DAY, HOUR, MIN, T0,
  assertStateInTemp, createActiveProjectWithSeat, exists, makeEnv, msgsPath, normPath,
  readJson, sameCanonicalPath, uid, withTempHome, writeFormat, writeJson, writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';
import { mainSwitchText, switchByHand } from './helpers/main-handoff.mjs';

const SENDER = uid(10);
const FOREIGN = uid(20);
const TARGET = uid(30);
const OLD_MAIN = uid(40);
const NEW_MAIN = uid(41);
const MEMBER = uid(42);
const OTHER = uid(43);

async function seedBaseState(stateDir) {
  await writeFormat(stateDir, FORMAT_VERSION);
  await writeJson(path.join(stateDir, 'config.json'), {
    formatVersion: FORMAT_VERSION,
    hostComputerId: COMP_MAIN,
  });
}

function makeSlotEvent(proj, {
  eventId,
  typ = 'WORK',
  roleId,
  targetId,
  targetName = 'Worker',
  from = proj.main.sessionId,
  text = 'Proceed with assigned work.',
  createdAt,
  deadlineAt,
  attempts,
  state = 'OPEN',
  endState = null,
  reportPending,
}) {
  const { header, body } = buildMessage({
    typ,
    eventId,
    projectId: proj.projectId,
    from,
    target: targetId,
    roleId,
    name: proj.name,
    text,
  });
  return {
    eventId,
    typ,
    kind: 'slot',
    target: { sessionId: targetId, name: targetName },
    header,
    body,
    createdAt,
    firstAttemptAt: createdAt,
    deadlineAt,
    attempts: attempts ?? [{ k: 1, at: createdAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state,
    endState,
    ...(reportPending !== undefined ? { reportPending } : {}),
    log: [],
  };
}

async function runCmd(ws, argv, {
  session = FOREIGN,
  clock,
  routes = {},
  extraDeps = {},
  env = {},
  fsOverrides = {},
  withFakeDroid = false,
  updateCheck = null,
} = {}) {
  const e = makeEnv(ws.home, {
    routes,
    clock,
    env: { FACTORY_SESSION_ID: session, ...env },
    fsOverrides,
    withFakeDroid,
    updateCheck,
  });
  const deps = { ...e.deps, ...extraDeps };
  assertStateInTemp(ws.root, argv, deps);
  const code = await runCli(argv, deps);
  return { code, ...e };
}

test('foreign session first, then sender: foreign prints nothing and exits 0; sender gets report once', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-foreign-first-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(101);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'Peer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });

    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    const rForeign = await runCmd(ws, ['status'], { session: FOREIGN, clock, routes });
    assert.equal(rForeign.code, EXIT.OK);
    assert.deepEqual(rForeign.out, ['no open events']);
    assert.deepEqual(rForeign.err, []);
    const afterForeign = await readJson(filePath);
    assert.equal(afterForeign.state, 'DONE');
    assert.equal(afterForeign.endState, 'UNVERIFIABLE');
    assert.equal(afterForeign.reportPending, true);

    // Another foreign check skips taking the state lock while nothing belongs to it.
    const lock = await acquireLock(ws.stateDir, rForeign.deps);
    try {
      const rForeign2 = await runCmd(ws, ['status'], {
        session: FOREIGN,
        clock,
        extraDeps: { lockWaitMs: 0 },
      });
      assert.equal(rForeign2.code, EXIT.OK);
      assert.deepEqual(rForeign2.out, ['no open events']);
    } finally {
      await lock.release();
    }

    const rSender = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rSender.code, EXIT.UNPROVEN);
    assert.deepEqual(rSender.out, [
      `${evId} MSG to "Peer": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.deepEqual(rSender.err, []);
    const afterSender = await readJson(filePath);
    assert.equal(Object.hasOwn(afterSender, 'reportPending'), false);

    const rThird = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rThird.code, EXIT.OK);
    assert.deepEqual(rThird.out, ['no open events']);
    assert.deepEqual(rThird.err, []);
  });
});

test('sender never returns: foreign gets nothing before 24 h, gets report once with suffix at 24 h', { timeout: CASE_MS }, async () => {
  // Held report with deadlineAt, plus fallback when deadlineAt is absent or both dates are unreadable,
  // plus foreign finding an unended due event at 24 h, plus owner returning after 24 h without suffix.
  await withTempHome('wsr-sender-24h-held-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(102);
    const createdAt = new Date(T0).toISOString();
    const deadlineAt = new Date(T0 + HOUR).toISOString();
    const deadlineMs = T0 + HOUR;
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'Peer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });

    const justBefore = { t: deadlineMs + DAY - 1 };
    const rEarly = await runCmd(ws, ['status'], { session: FOREIGN, clock: justBefore });
    assert.equal(rEarly.code, EXIT.OK);
    assert.deepEqual(rEarly.out, ['no open events']);
    assert.equal((await readJson(filePath)).reportPending, true);

    const exact24h = { t: deadlineMs + DAY };
    const rAt24h = await runCmd(ws, ['status'], { session: FOREIGN, clock: exact24h });
    assert.equal(rAt24h.code, EXIT.FAIL);
    assert.deepEqual(rAt24h.out, [
      `${evId} MSG to "Peer": FAILED(OFFLINE) (sent by session ${SENDER})`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);

    const rAfter = await runCmd(ws, ['status'], { session: FOREIGN, clock: exact24h });
    assert.equal(rAfter.code, EXIT.OK);
    assert.deepEqual(rAfter.out, ['no open events']);
  });

  await withTempHome('wsr-sender-24h-direct-and-fallbacks-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const directId = uid(103);
    const noDlId = uid(104);
    const badDateId = uid(105);
    const ownerLateId = uid(106);

    // 1) Foreign discovers an unended due event at exactly 24 h past deadline.
    const { filePath: directFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: directId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'DirectPeer',
      createdAt: new Date(T0).toISOString(),
      firstAttemptAt: new Date(T0).toISOString(),
      deadlineAt: new Date(T0 + HOUR).toISOString(),
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const rDirect = await runCmd(ws, ['status'], {
      session: FOREIGN,
      clock: { t: T0 + HOUR + DAY },
      routes,
    });
    assert.equal(rDirect.code, EXIT.UNPROVEN);
    assert.deepEqual(rDirect.out, [
      `${directId} MSG to "DirectPeer": UNVERIFIABLE (sent by session ${SENDER})`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(directFile), 'reportPending'), false);

    // 2) No deadlineAt: uses createdAt + DEADLINE_MS + 24 h.
    const { filePath: noDlFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: noDlId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'NoDlPeer',
      createdAt: new Date(T0).toISOString(),
      firstAttemptAt: null,
      deadlineAt: null,
      attempts: [],
      state: 'DONE',
      endState: 'FAILED(NOT_SENT)',
      reportPending: true,
    });
    const rNoDlEarly = await runCmd(ws, ['status'], {
      session: FOREIGN,
      clock: { t: T0 + DEADLINE_MS + DAY - 1 },
    });
    assert.equal(rNoDlEarly.code, EXIT.OK);
    assert.deepEqual(rNoDlEarly.out, ['no open events']);
    assert.equal((await readJson(noDlFile)).reportPending, true);

    const rNoDlAt = await runCmd(ws, ['status'], {
      session: FOREIGN,
      clock: { t: T0 + DEADLINE_MS + DAY },
    });
    assert.equal(rNoDlAt.code, EXIT.FAIL);
    assert.deepEqual(rNoDlAt.out, [
      `${noDlId} MSG to "NoDlPeer": FAILED(NOT_SENT) (sent by session ${SENDER})`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(noDlFile), 'reportPending'), false);

    // 3) Neither deadlineAt nor readable createdAt: reported at once with suffix.
    const { filePath: badDateFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: badDateId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'BadDatePeer',
      createdAt: 'not-a-date',
      firstAttemptAt: null,
      deadlineAt: null,
      attempts: [],
      state: 'DONE',
      endState: 'FAILED(NOT_SENT)',
      reportPending: true,
    });
    const rBadDate = await runCmd(ws, ['status'], { session: FOREIGN, clock: { t: T0 } });
    assert.equal(rBadDate.code, EXIT.FAIL);
    assert.deepEqual(rBadDate.out, [
      `${badDateId} MSG to "BadDatePeer": FAILED(NOT_SENT) (sent by session ${SENDER})`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(badDateFile), 'reportPending'), false);

    // 4) Owner returning after 24 h gets no suffix.
    await writeOutboxEntry(ws.stateDir, {
      eventId: ownerLateId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'LateOwnerPeer',
      createdAt: new Date(T0).toISOString(),
      firstAttemptAt: new Date(T0).toISOString(),
      deadlineAt: new Date(T0 + HOUR).toISOString(),
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });
    const rOwnerLate = await runCmd(ws, ['status'], {
      session: SENDER,
      clock: { t: T0 + HOUR + 2 * DAY },
    });
    assert.equal(rOwnerLate.code, EXIT.FAIL);
    assert.deepEqual(rOwnerLate.out, [
      `${ownerLateId} MSG to "LateOwnerPeer": FAILED(OFFLINE)`,
      'no open events',
    ]);
  });
});

test('unknown sender: next session gets it at once without suffix', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-unknown-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const dashId = uid(107);
    const badHdrId = uid(108);

    const { filePath: dashFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: dashId,
      projectId: '-',
      from: '-',
      targetId: TARGET,
      targetName: 'DashPeer',
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });
    const { ev: badEv, filePath: badFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: badHdrId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'CorruptHdrPeer',
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      state: 'DONE',
      endState: 'FAILED(NO_ACCESS)',
      reportPending: true,
    });
    await writeJson(badFile, { ...badEv, header: 'unreadable header' });

    const r = await runCmd(ws, ['status'], { session: FOREIGN, clock: { t: T0 } });
    assert.equal(r.code, EXIT.FAIL);
    assert.deepEqual(r.out, [
      `${dashId} MSG to "DashPeer": FAILED(OFFLINE)`,
      `${badHdrId} MSG to "CorruptHdrPeer": FAILED(NO_ACCESS)`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(dashFile), 'reportPending'), false);
    assert.equal(Object.hasOwn(await readJson(badFile), 'reportPending'), false);
  });
});

test('tick finds the result: foreign prints nothing, sender gets the report once', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-tick-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(109);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'TickPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    const rTick = await runCmd(ws, ['tick'], { session: FOREIGN, clock, routes });
    assert.equal(rTick.code, EXIT.UNPROVEN);
    assert.deepEqual(rTick.out, []);
    assert.deepEqual(rTick.err, []);
    const afterTick = await readJson(filePath);
    assert.equal(afterTick.endState, 'UNVERIFIABLE');
    assert.equal(afterTick.reportPending, true);

    const rForeign = await runCmd(ws, ['status'], { session: FOREIGN, clock });
    assert.equal(rForeign.code, EXIT.OK);
    assert.deepEqual(rForeign.out, ['no open events']);
    assert.equal((await readJson(filePath)).reportPending, true);

    const rSender = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rSender.code, EXIT.UNPROVEN);
    assert.deepEqual(rSender.out, [
      `${evId} MSG to "TickPeer": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);
  });
});

test('project message to a seat fails: member gets nothing, main gets report once', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-project-seat-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, mainId, childId, seatRoleId, mainRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const seatEvId = uid(110);
    const mainEvId = uid(111);
    const seatEv = makeSlotEvent(proj, {
      eventId: seatEvId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      createdAt,
      deadlineAt,
    });
    const mainEv = makeSlotEvent(proj, {
      eventId: mainEvId,
      typ: 'MSG',
      roleId: mainRoleId,
      targetId: TARGET,
      targetName: 'main',
      createdAt,
      deadlineAt,
    });
    proj.slots[0].events.push(seatEv);
    proj.mainEvents = [mainEv];
    await writeJson(projFile, proj);

    const routes = {
      [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    const rMember = await runCmd(ws, ['status'], { session: childId, clock, routes });
    assert.equal(rMember.code, EXIT.OK);
    assert.deepEqual(rMember.out, ['no open events']);
    const pAfterMember = await readJson(projFile);
    assert.equal(pAfterMember.slots[0].events[0].endState, 'UNVERIFIABLE');
    assert.equal(pAfterMember.slots[0].events[0].reportPending, true);
    assert.equal(pAfterMember.mainEvents[0].endState, 'UNVERIFIABLE');
    assert.equal(pAfterMember.mainEvents[0].reportPending, true);

    // A second member command does not acquire the state lock when nothing belongs to it.
    const lock = await acquireLock(ws.stateDir, rMember.deps);
    try {
      const rMember2 = await runCmd(ws, ['status'], {
        session: childId,
        clock,
        extraDeps: { lockWaitMs: 0 },
      });
      assert.equal(rMember2.code, EXIT.OK);
      assert.deepEqual(rMember2.out, ['no open events']);
    } finally {
      await lock.release();
    }

    const rMain = await runCmd(ws, ['status'], { session: mainId, clock });
    assert.equal(rMain.code, EXIT.UNPROVEN);
    assert.deepEqual(rMain.out, [
      `${seatEvId} WORK to "Worker": UNVERIFIABLE`,
      `${mainEvId} MSG to "main": UNVERIFIABLE`,
      'no open events',
    ]);
    const pAfterMain = await readJson(projFile);
    assert.equal(Object.hasOwn(pAfterMain.slots[0].events[0], 'reportPending'), false);
    assert.equal(Object.hasOwn(pAfterMain.mainEvents[0], 'reportPending'), false);

    const rMainAgain = await runCmd(ws, ['status'], { session: mainId, clock });
    assert.equal(rMainAgain.code, EXIT.OK);
    assert.deepEqual(rMainAgain.out, ['no open events']);
  });
});

test('project message with main switch in between: new main gets it, old main does not', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-main-switch-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const seatEvId = uid(112);
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: seatEvId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      from: OLD_MAIN,
      createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    }));
    await writeJson(projFile, proj);

    // The helper only accepts paths spelled like os.tmpdir(), which can be a link or a short name.
    const stateDir = path.join(os.tmpdir(), path.basename(ws.root), path.relative(ws.root, ws.stateDir));
    await switchByHand({ stateDir, successorId: NEW_MAIN, at: T0 - 5 * MIN, status: 'CONFIRMED' });
    // Mark switch events created by switchByHand as already confirmed so only seatEvId is pending.
    const switched = await readJson(projFile);
    for (const s of switched.slots) {
      for (const e of s.events) {
        if (e.eventId !== seatEvId) { e.state = 'DONE'; e.endState = 'CONFIRMED'; }
      }
    }
    for (const e of switched.mainEvents ?? []) {
      e.state = 'DONE';
      e.endState = 'CONFIRMED';
    }
    await writeJson(projFile, switched);

    const clock = { t: T0 };

    const rOldMain = await runCmd(ws, ['status'], { session: OLD_MAIN, clock });
    assert.equal(rOldMain.code, EXIT.OK);
    assert.deepEqual(rOldMain.out, ['no open events']);
    const afterOld = await readJson(projFile);
    assert.equal(afterOld.slots[0].events.find((e) => e.eventId === seatEvId).reportPending, true);

    const rNewMain = await runCmd(ws, ['status'], { session: NEW_MAIN, clock });
    assert.equal(rNewMain.code, EXIT.FAIL);
    assert.deepEqual(rNewMain.out, [
      `${seatEvId} WORK to "Worker": FAILED(OFFLINE)`,
      'no open events',
    ]);
    const afterNew = await readJson(projFile);
    assert.equal(Object.hasOwn(afterNew.slots[0].events.find((e) => e.eventId === seatEvId), 'reportPending'), false);
  });
});

test('crash after saving and before printing: foreign result stays held; owner keeps existing behavior', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-crash-foreign-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(113);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'CrashPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    // Simulate crash in output sink after foreign session has saved the finalized event.
    const rCrash = await runCmd(ws, ['status'], {
      session: FOREIGN,
      clock,
      routes,
      extraDeps: {
        out: () => { throw new Error('simulated crash before printing'); },
      },
    });
    assert.equal(rCrash.code, EXIT.FAIL);
    const afterCrash = await readJson(filePath);
    assert.equal(afterCrash.endState, 'UNVERIFIABLE');
    assert.equal(afterCrash.reportPending, true);

    // Sender still receives the report once later.
    const rSender = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rSender.code, EXIT.UNPROVEN);
    assert.deepEqual(rSender.out, [
      `${evId} MSG to "CrashPeer": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);
  });

  await withTempHome('wsr-sender-crash-owner-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(114);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'OwnerCrashPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    const rCrash = await runCmd(ws, ['status'], {
      session: SENDER,
      clock,
      routes,
      extraDeps: {
        out: () => { throw new Error('simulated crash before printing'); },
      },
    });
    assert.equal(rCrash.code, EXIT.FAIL);
    const afterCrash = await readJson(filePath);
    assert.equal(afterCrash.endState, 'UNVERIFIABLE');
    assert.equal(Object.hasOwn(afterCrash, 'reportPending'), false);

    // Owner already saved without reportPending, matching existing save-before-print order.
    const rNext = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rNext.code, EXIT.OK);
    assert.deepEqual(rNext.out, ['no open events']);
  });
});

test('closed project follows the same rule for an outbox event and a project event', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-closed-project-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, projId, mainId, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const slotEvId = uid(115);
    const outboxEvId = uid(116);
    proj.status = 'CLOSED';
    proj.closedAt = new Date(T0 - 2 * MIN).toISOString();
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: slotEvId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      createdAt,
      deadlineAt,
    }));
    await writeJson(projFile, proj);

    const { filePath: outboxFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: outboxEvId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      roleId: seatRoleId,
      targetId: mainId,
      targetName: 'Main',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt: new Date(T0 + 30 * MIN).toISOString(),
      state: 'OPEN',
      endState: null,
    });

    const routes = {
      [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    // Unrelated session finalizes both: gets nothing and exits 0.
    const rOther = await runCmd(ws, ['status'], { session: OTHER, clock, routes });
    assert.equal(rOther.code, EXIT.OK);
    assert.deepEqual(rOther.out, ['no open events']);
    assert.equal((await readJson(outboxFile)).endState, 'FAILED(CLOSING)');
    assert.equal((await readJson(outboxFile)).reportPending, true);
    const pAfterOther = await readJson(projFile);
    assert.equal(pAfterOther.slots[0].events[0].endState, 'UNVERIFIABLE');
    assert.equal(pAfterOther.slots[0].events[0].reportPending, true);

    // Main gets only the project event, not the member's outbox question.
    const rMain = await runCmd(ws, ['status'], { session: mainId, clock });
    assert.equal(rMain.code, EXIT.UNPROVEN);
    assert.deepEqual(rMain.out, [
      `${slotEvId} WORK to "Worker": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.equal((await readJson(outboxFile)).reportPending, true);
    assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events[0], 'reportPending'), false);

    // Member gets its own outbox question once.
    const rMember = await runCmd(ws, ['status'], { session: childId, clock });
    assert.equal(rMember.code, EXIT.FAIL);
    assert.deepEqual(rMember.out, [
      `${outboxEvId} QUESTION to "Main": FAILED(CLOSING)`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(outboxFile), 'reportPending'), false);
  });
});

test('wsr uninstall prints foreign results', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-uninstall-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const heldId = uid(117);
    const dueId = uid(118);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();

    const { filePath: heldFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: heldId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'HeldPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });
    const { filePath: dueFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: dueId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'DuePeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });

    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const r = await runCmd(ws, ['uninstall'], {
      session: FOREIGN,
      clock: { t: T0 },
      routes,
      withFakeDroid: true,
      updateCheck: installedRouter(ws.home),
    });
    assert.equal(r.code, EXIT.OK);
    assert.ok(r.out.includes(`${heldId} MSG to "HeldPeer": FAILED(OFFLINE)`), `got: ${JSON.stringify(r.out)}`);
    assert.ok(r.out.includes(`${dueId} MSG to "DuePeer": UNVERIFIABLE`), `got: ${JSON.stringify(r.out)}`);
    assert.equal(Object.hasOwn(await readJson(heldFile), 'reportPending'), false);
    assert.equal(Object.hasOwn(await readJson(dueFile), 'reportPending'), false);
  });
});

for (const [status, endState] of [[401, 'FAILED(AUTH)'], [403, 'FAILED(NO_ACCESS)']]) test(`question redirected by MAIN_SWITCH during receive fails with ${status}: held for asking session once, hidden from foreign`, { timeout: CASE_MS }, async () => {
  await withTempHome(`wsr-sender-redirect-${status}-`, async (ws) => {
    await seedBaseState(ws.stateDir);
    const projId = uid(50);
    const roleId = uid(51);
    const handoffId = uid(52);
    const mwEvId = uid(53);
    const qEvId = uid(119);

    await writeJson(path.join(ws.stateDir, 'sessions', `${MEMBER}.json`), {
      formatVersion: FORMAT_VERSION,
      membership: {
        projectId: projId,
        roleId,
        mainSessionId: OLD_MAIN,
        mainHost: COMP_MAIN,
        projectName: 'DemoProj',
      },
      ledger: {},
    });

    const { filePath: qFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: qEvId,
      typ: 'QUESTION',
      projectId: projId,
      from: MEMBER,
      roleId,
      targetId: OLD_MAIN,
      targetName: 'DemoProj',
      text: 'Which endpoint should be used?',
      createdAt: new Date(T0 - 5 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 5 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 55 * MIN).toISOString(),
      state: 'OPEN',
      endState: null,
    });

    const mwMsg = buildMessage({
      typ: 'MAIN_SWITCH',
      eventId: mwEvId,
      projectId: projId,
      from: OLD_MAIN,
      target: MEMBER,
      roleId,
      name: 'DemoProj',
      text: mainSwitchText({
        projectName: 'DemoProj',
        handoffId,
        successorId: NEW_MAIN,
        mainHost: COMP_MAIN,
      }),
    });

    let newMainPosts = 0;
    const routes = {
      [`POST ${msgsPath(NEW_MAIN)}`]: (rec) => {
        newMainPosts += 1;
        // ACK for MAIN_SWITCH succeeds; redirected QUESTION is refused.
        if (String(rec.body?.text ?? '').startsWith('[wsr/1 ACK ')) {
          return { status: 200, json: { ok: true } };
        }
        return { status, json: { error: 'refused' } };
      },
      'POST /api/v0/droid/execute': { status, json: { error: 'refused' } },
    };
    const clock = { t: T0 };

    const rRecv = await runCmd(ws, ['receive', mwMsg.body], { session: MEMBER, clock, routes });
    assert.equal(rRecv.code, EXIT.OK);
    assert.ok(rRecv.out[0].startsWith(`receive: MAIN_SWITCH e=${mwEvId}`), `got: ${JSON.stringify(rRecv.out)}`);
    assert.equal(rRecv.out.some((l) => l.includes(endState)), false);
    assert.equal(newMainPosts, 2);

    const afterRecv = await readJson(qFile);
    assert.equal(afterRecv.target.sessionId, NEW_MAIN);
    assert.equal(afterRecv.state, 'DONE');
    assert.equal(afterRecv.endState, endState);
    assert.equal(afterRecv.reportPending, true);

    const rForeign = await runCmd(ws, ['status'], { session: FOREIGN, clock });
    assert.equal(rForeign.code, EXIT.OK);
    assert.deepEqual(rForeign.out, ['no open events']);
    assert.equal((await readJson(qFile)).reportPending, true);

    const rAsker = await runCmd(ws, ['status'], { session: MEMBER, clock });
    assert.equal(rAsker.code, EXIT.FAIL);
    assert.deepEqual(rAsker.out, [
      `${qEvId} QUESTION to "DemoProj": ${endState}`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(qFile), 'reportPending'), false);

    const rAskerAgain = await runCmd(ws, ['status'], { session: MEMBER, clock });
    assert.equal(rAskerAgain.code, EXIT.OK);
    assert.deepEqual(rAskerAgain.out, ['no open events']);
  });
});

test('one pass with own and foreign failures prints only own and uses only own exit code', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-mixed-pass-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const ownEvId = uid(120);
    const foreignEvId = uid(121);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();

    // Own event ends with FAILED(NOT_SENT) (exit 1); foreign event ends with UNVERIFIABLE (exit 4).
    const { filePath: ownFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: ownEvId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'OwnTarget',
      createdAt,
      firstAttemptAt: null,
      deadlineAt,
      attempts: [],
      state: 'OPEN',
      endState: null,
    });
    const { filePath: foreignFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: foreignEvId,
      projectId: '-',
      from: FOREIGN,
      targetId: TARGET,
      targetName: 'ForeignTarget',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });

    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    const rSender = await runCmd(ws, ['status'], { session: SENDER, clock, routes });
    assert.equal(rSender.code, EXIT.FAIL);
    assert.deepEqual(rSender.out, [
      `${ownEvId} MSG to "OwnTarget": FAILED(NOT_SENT)`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(ownFile), 'reportPending'), false);
    const fAfter = await readJson(foreignFile);
    assert.equal(fAfter.endState, 'UNVERIFIABLE');
    assert.equal(fAfter.reportPending, true);

    const rForeign = await runCmd(ws, ['status'], { session: FOREIGN, clock });
    assert.equal(rForeign.code, EXIT.UNPROVEN);
    assert.deepEqual(rForeign.out, [
      `${foreignEvId} MSG to "ForeignTarget": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(foreignFile), 'reportPending'), false);
  });
});

test('refused message: sender sees "when you sent it." exit 0; another session after 24 h sees "when it was sent." exit 0 plus suffix', { timeout: CASE_MS }, async () => {
  const routes = {
    [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
  };

  // Case A: read by sender
  await withTempHome('wsr-sender-refused-owner-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(122);
    const createdAt = new Date(T0).toISOString();
    const deadlineAt = new Date(T0 + HOUR).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'RefusedPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'unknown', status: 413, errno: null }],
      state: 'OPEN',
      endState: null,
    });

    const rForeignEarly = await runCmd(ws, ['status'], {
      session: FOREIGN,
      clock: { t: T0 + 61 * MIN },
      routes,
      extraDeps: { sentIsSuccess: true },
    });
    assert.equal(rForeignEarly.code, EXIT.OK);
    assert.deepEqual(rForeignEarly.out, ['no open events']);
    assert.equal((await readJson(filePath)).reportPending, true);

    const rSender = await runCmd(ws, ['status'], {
      session: SENDER,
      clock: { t: T0 + 62 * MIN },
      extraDeps: { sentIsSuccess: true },
    });
    assert.equal(rSender.code, EXIT.OK);
    assert.deepEqual(rSender.out, [
      `${evId} MSG to "RefusedPeer": not sent: refused by the server (HTTP 413). Already reported when you sent it.`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);
  });

  // Case B: read by another session after 24 h
  await withTempHome('wsr-sender-refused-foreign-24h-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(123);
    const createdAt = new Date(T0).toISOString();
    const deadlineAt = new Date(T0 + HOUR).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'RefusedPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'unknown', status: 413, errno: null }],
      state: 'OPEN',
      endState: null,
    });

    const rForeignLate = await runCmd(ws, ['status'], {
      session: FOREIGN,
      clock: { t: T0 + HOUR + DAY },
      routes,
      extraDeps: { sentIsSuccess: true },
    });
    assert.equal(rForeignLate.code, EXIT.OK);
    assert.deepEqual(rForeignLate.out, [
      `${evId} MSG to "RefusedPeer": not sent: refused by the server (HTTP 413). Already reported when it was sent. (sent by session ${SENDER})`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);
  });
});

test('failed save of foreign event hides "(result not saved)" line while keeping error and exit code', { timeout: CASE_MS }, async () => {
  // Outbox foreign event failed save
  await withTempHome('wsr-sender-failed-save-outbox-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(124);
    const createdAt = new Date(T0 - 20 * MIN).toISOString();
    const deadlineAt = new Date(T0 + 40 * MIN).toISOString();
    await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'FailSavePeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      attempts: [{ k: 1, at: new Date(T0 - 15 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
      state: 'OPEN',
      endState: null,
    });

    const outboxDir = normPath(path.join(ws.stateDir, 'outbox'));
    let outboxRenames = 0;
    const routes = {
      [`POST ${msgsPath(TARGET)}`]: { status: 403, json: { error: 'forbidden' } },
      'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
    };
    const fsOverrides = {
      rename: async (orig, src, dst) => {
        if (path.dirname(normPath(dst)) === outboxDir) {
          outboxRenames += 1;
          // 1st rename saves ATTEMPT; 2nd rename saves post-attempt result -> fail it.
          if (outboxRenames === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        return orig(src, dst);
      },
    };

    const rForeign = await runCmd(ws, ['status'], {
      session: FOREIGN,
      clock: { t: T0 },
      routes,
      fsOverrides,
    });
    assert.equal(rForeign.code, EXIT.NOT_WRITABLE);
    assert.deepEqual(rForeign.out, []);
    assert.ok(rForeign.err.some((l) => l.includes('NOT_WRITABLE')), `got err: ${JSON.stringify(rForeign.err)}`);
    assert.equal(rForeign.err.some((l) => l.includes(evId) || l.includes('result not saved')), false);
  });

  // Project foreign event failed save vs own event failed save
  await withTempHome('wsr-sender-failed-save-project-', async (ws) => {
    const createdAt = new Date(T0 - 20 * MIN).toISOString();
    const deadlineAt = new Date(T0 + 40 * MIN).toISOString();
    const { proj, projFile, mainId, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const seatEvId = uid(125);
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: seatEvId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      createdAt,
      deadlineAt,
      attempts: [{ k: 1, at: new Date(T0 - 15 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    }));
    await writeJson(projFile, proj);

    const projectsDir = normPath(path.join(ws.stateDir, 'projects'));
    const routes = {
      [`POST ${msgsPath(childId)}`]: { status: 403, json: { error: 'forbidden' } },
      'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
    };

    let projRenames = 0;
    const failSecondProjRename = () => ({
      rename: async (orig, src, dst) => {
        if (path.dirname(normPath(dst)) === projectsDir) {
          projRenames += 1;
          if (projRenames === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        return orig(src, dst);
      },
    });

    const rMember = await runCmd(ws, ['status'], {
      session: childId,
      clock: { t: T0 },
      routes,
      fsOverrides: failSecondProjRename(),
    });
    assert.equal(rMember.code, EXIT.NOT_WRITABLE);
    assert.deepEqual(rMember.out, []);
    assert.ok(rMember.err.some((l) => l.includes('NOT_WRITABLE')));
    assert.equal(rMember.err.some((l) => l.includes(seatEvId) || l.includes('result not saved')), false);

    // Reset event state so owner hits the same failed save and DOES see "(result not saved)".
    await writeJson(projFile, proj);
    projRenames = 0;
    const rMain = await runCmd(ws, ['status'], {
      session: mainId,
      clock: { t: T0 },
      routes,
      fsOverrides: failSecondProjRename(),
    });
    assert.equal(rMain.code, EXIT.NOT_WRITABLE);
    assert.deepEqual(rMain.out, [
      `${seatEvId} WORK to "Worker": FAILED(NO_ACCESS) (result not saved)`,
    ]);
    assert.ok(rMain.err.some((l) => l.includes('NOT_WRITABLE')));
  });
});

test('late ACK on held expired outbox event prints the result once in receive', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-late-ack-outbox-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(126);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'Peer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    const rForeign = await runCmd(ws, ['status'], { session: FOREIGN, clock, routes });
    assert.equal(rForeign.code, EXIT.OK);
    assert.equal((await readJson(filePath)).reportPending, true);

    const lateAck = buildReply({ typ: 'ACK', ref: evId, from: TARGET, target: SENDER });
    const rRecv = await runCmd(ws, ['receive', lateAck], { session: SENDER, clock });
    assert.equal(rRecv.code, EXIT.UNPROVEN);
    assert.deepEqual(rRecv.out, [`${evId} MSG to "Peer": UNVERIFIABLE`]);
    assert.deepEqual(rRecv.err, []);

    const saved = await readJson(filePath);
    assert.equal(saved.endState, 'UNVERIFIABLE');
    assert.equal(Object.hasOwn(saved, 'reportPending'), false);
    assert.equal(saved.log.length, 1);
    assert.equal(saved.log[0].typ, 'ACK');
  });
});

test('late ACK on held expired project event prints the result once in receive', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-late-ack-project-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, mainId, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const evId = uid(127);
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: evId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      createdAt,
      deadlineAt,
    }));
    await writeJson(projFile, proj);

    const routes = {
      [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };

    const rTick = await runCmd(ws, ['tick'], { session: '', clock, routes });
    assert.equal(rTick.code, EXIT.UNPROVEN);
    assert.equal((await readJson(projFile)).slots[0].events[0].reportPending, true);

    const lateAck = buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId });
    const rRecv = await runCmd(ws, ['receive', lateAck], { session: mainId, clock });
    assert.equal(rRecv.code, EXIT.UNPROVEN);
    assert.deepEqual(rRecv.out, [`${evId} WORK to "Worker": UNVERIFIABLE`]);
    assert.deepEqual(rRecv.err, []);

    const savedEv = (await readJson(projFile)).slots[0].events[0];
    assert.equal(savedEv.endState, 'UNVERIFIABLE');
    assert.equal(Object.hasOwn(savedEv, 'reportPending'), false);
    assert.equal(savedEv.log.length, 1);
    assert.equal(savedEv.log[0].typ, 'ACK');
  });
});

test('late NACK to previous main holds newly reached failure for current main and ignores already-seen result', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-prev-main-nack-', async (ws) => {
    const createdAt = new Date(T0 - 6 * MIN).toISOString();
    const deadlineAt = new Date(T0 + 54 * MIN).toISOString();
    const { proj, projFile, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const evId = uid(128);
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: evId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      from: OLD_MAIN,
      createdAt,
      deadlineAt,
    }));
    await writeJson(projFile, proj);

    // The helper only accepts paths spelled like os.tmpdir(), which can be a link or a short name.
    const stateDir = path.join(os.tmpdir(), path.basename(ws.root), path.relative(ws.root, ws.stateDir));
    await switchByHand({ stateDir, successorId: NEW_MAIN, at: T0 - 5 * MIN, status: 'OPEN' });
    const switched = await readJson(projFile);
    for (const s of switched.slots) {
      for (const e of s.events) {
        if (e.eventId !== evId) { e.state = 'DONE'; e.endState = 'CONFIRMED'; }
      }
    }
    for (const e of switched.mainEvents ?? []) {
      e.state = 'DONE';
      e.endState = 'CONFIRMED';
    }
    await writeJson(projFile, switched);

    const clock = { t: T0 };
    const mk = await runCmd(ws, ['messages'], { session: OLD_MAIN, clock });
    assert.equal(mk.code, EXIT.OK);
    const msgFile = path.join(ws.messagesDir, 'prev-main-nack.txt');
    const nack = buildReply({ typ: 'NACK', reason: 'UNKNOWN_TYPE', ref: evId, from: childId, target: OLD_MAIN });
    await fsp.writeFile(msgFile, nack, 'utf8');

    // Previous main records the failure for the current main, prints a neutral line, keeps exit code, and consumes the file.
    const rPrev = await runCmd(ws, ['receive', '--file', msgFile], { session: OLD_MAIN, clock });
    assert.equal(rPrev.code, EXIT.FAIL);
    assert.deepEqual(rPrev.out, [`receive: e=${evId} recorded for the current main`]);
    assert.deepEqual(rPrev.err, []);
    assert.equal(exists(msgFile), false);

    const afterPrev = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === evId);
    assert.equal(afterPrev.endState, 'FAILED(REJECTED:UNKNOWN_TYPE)');
    assert.equal(afterPrev.reportPending, true);

    // Current main gets the failure once at its next command.
    const rNew1 = await runCmd(ws, ['status'], { session: NEW_MAIN, clock });
    assert.equal(rNew1.code, EXIT.FAIL);
    assert.deepEqual(rNew1.out, [
      `${evId} WORK to "Worker": FAILED(REJECTED:UNKNOWN_TYPE)`,
      'no open events',
    ]);
    const afterNew1 = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === evId);
    assert.equal(Object.hasOwn(afterNew1, 'reportPending'), false);

    // Current main sees nothing on a follow-up command.
    const rNew2 = await runCmd(ws, ['status'], { session: NEW_MAIN, clock });
    assert.equal(rNew2.code, EXIT.OK);
    assert.deepEqual(rNew2.out, ['no open events']);

    // A later NACK for the already-seen result must not mark it pending again.
    const lateNack = buildReply({ typ: 'NACK', reason: 'UNASSIGNED', ref: evId, from: childId, target: OLD_MAIN });
    const rPrevLate = await runCmd(ws, ['receive', lateNack], { session: OLD_MAIN, clock });
    assert.equal(rPrevLate.code, EXIT.FAIL);
    assert.deepEqual(rPrevLate.out, [`receive: e=${evId} recorded for the current main`]);
    const afterPrevLate = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === evId);
    assert.equal(Object.hasOwn(afterPrevLate, 'reportPending'), false);
    assert.equal(afterPrevLate.log.length, 2);

    const rNew3 = await runCmd(ws, ['status'], { session: NEW_MAIN, clock });
    assert.equal(rNew3.code, EXIT.OK);
    assert.deepEqual(rNew3.out, ['no open events']);
  });
});

for (const otherKind of ['status', 'tick']) {
  test(`uninstall prints a report held by a concurrent ${otherKind} between taking held reports and processing due events`, { timeout: CASE_MS }, async () => {
    await withTempHome(`wsr-sender-uninst-gap1-${otherKind}-`, async (ws) => {
      await seedBaseState(ws.stateDir);
      const evId = uid(129);
      const createdAt = new Date(T0 - 70 * MIN).toISOString();
      const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
      const { filePath } = await writeOutboxEntry(ws.stateDir, {
        eventId: evId,
        projectId: '-',
        from: SENDER,
        targetId: TARGET,
        targetName: 'Peer',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        state: 'OPEN',
        endState: null,
      });
      const routes = {
        [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      };
      const clock = { t: T0 };
      let overlapped = false;

      const r = await runCmd(ws, ['uninstall'], {
        session: FOREIGN,
        clock,
        routes,
        withFakeDroid: true,
        updateCheck: installedRouter(ws.home),
        extraDeps: {
          processDue: async (ctx) => {
            if (!overlapped) {
              overlapped = true;
              const otherArgv = otherKind === 'tick' ? ['tick'] : ['status'];
              const otherSession = otherKind === 'tick' ? '' : FOREIGN;
              await runCmd(ws, otherArgv, { session: otherSession, clock, routes });
            }
            return processDue(ctx);
          },
        },
      });
      assert.equal(overlapped, true);
      assert.equal(r.code, EXIT.OK);
      const matches = r.out.filter((l) => l === `${evId} MSG to "Peer": UNVERIFIABLE`);
      assert.equal(matches.length, 1, `expected report once without suffix, got: ${JSON.stringify(r.out)}`);
      assert.equal(r.out.some((l) => l.includes('sent by session')), false);
      assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);
    });
  });

  test(`uninstall prints outbox and project reports held by a concurrent ${otherKind} before the uninstall lock`, { timeout: CASE_MS }, async () => {
    await withTempHome(`wsr-sender-uninst-gap2-${otherKind}-`, async (ws) => {
      const createdAt = new Date(T0 - 50 * MIN).toISOString();
      const deadlineAt = new Date(T0 + 10 * MIN).toISOString();
      const { proj, projFile, childId, seatRoleId } = await createActiveProjectWithSeat({
        stateDir: ws.stateDir,
        mainId: OLD_MAIN,
        childId: MEMBER,
        withRequest: false,
      });
      const slotEvId = uid(130);
      const outboxEvId = uid(131);
      proj.status = 'CLOSED';
      proj.closedAt = new Date(T0 - 2 * MIN).toISOString();
      proj.slots[0].events.push(makeSlotEvent(proj, {
        eventId: slotEvId,
        typ: 'WORK',
        roleId: seatRoleId,
        targetId: childId,
        targetName: 'Worker',
        createdAt,
        deadlineAt,
      }));
      await writeJson(projFile, proj);

      const { filePath: outboxFile } = await writeOutboxEntry(ws.stateDir, {
        eventId: outboxEvId,
        projectId: '-',
        from: SENDER,
        targetId: TARGET,
        targetName: 'Peer',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        state: 'OPEN',
        endState: null,
      });
      const routes = {
        [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
        [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      };
      const clock = { t: T0 };
      let overlapped = false;

      const r = await runCmd(ws, ['uninstall'], {
        session: FOREIGN,
        clock,
        routes,
        withFakeDroid: true,
        updateCheck: installedRouter(ws.home),
        extraDeps: {
          processDueSlots: async (ctx) => {
            const res = await processDueSlots(ctx);
            if (!overlapped) {
              overlapped = true;
              clock.t = T0 + 15 * MIN;
              const otherArgv = otherKind === 'tick' ? ['tick'] : ['status'];
              const otherSession = otherKind === 'tick' ? '' : OTHER;
              await runCmd(ws, otherArgv, { session: otherSession, clock, routes });
            }
            return res;
          },
        },
      });
      assert.equal(overlapped, true);
      assert.equal(r.code, EXIT.OK);
      assert.equal(
        r.out.filter((l) => l === `${outboxEvId} MSG to "Peer": UNVERIFIABLE`).length,
        1,
        `expected outbox report once without suffix, got: ${JSON.stringify(r.out)}`,
      );
      assert.equal(
        r.out.filter((l) => l === `${slotEvId} WORK to "Worker": UNVERIFIABLE`).length,
        1,
        `expected project report once without suffix, got: ${JSON.stringify(r.out)}`,
      );
      assert.equal(r.out.some((l) => l.includes('sent by session')), false);
      assert.equal(Object.hasOwn(await readJson(outboxFile), 'reportPending'), false);
      assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events[0], 'reportPending'), false);
    });
  });
}

test('refused uninstall due to a blocker leaves newly held results pending for their owner', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-uninst-refused-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(132);
    const createdAt = new Date(T0 - 50 * MIN).toISOString();
    const deadlineAt = new Date(T0 + 10 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'Peer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };
    let overlapped = false;

    const r = await runCmd(ws, ['uninstall'], {
      session: FOREIGN,
      clock,
      routes,
      withFakeDroid: true,
      updateCheck: installedRouter(ws.home),
      extraDeps: {
        processDueSlots: async (ctx) => {
          const res = await processDueSlots(ctx);
          if (!overlapped) {
            overlapped = true;
            clock.t = T0 + 15 * MIN;
            await runCmd(ws, ['status'], { session: FOREIGN, clock, routes });
            await createActiveProjectWithSeat({
              stateDir: ws.stateDir,
              mainId: OLD_MAIN,
              childId: MEMBER,
              withRequest: false,
            });
          }
          return res;
        },
      },
    });
    assert.equal(overlapped, true);
    assert.equal(r.code, EXIT.REJECTED);
    assert.equal(r.execFileCalls.length, 0);
    assert.equal(r.out.some((l) => l.includes(evId)), false);
    assert.equal((await readJson(filePath)).reportPending, true);

    const rOwner = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rOwner.code, EXIT.UNPROVEN);
    assert.deepEqual(rOwner.out, [
      `${evId} MSG to "Peer": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);
  });
});

test('late ACK after deadline to previous main prints neutral line and holds unproven result for current main', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-prev-main-late-ack-deadline-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const evId = uid(133);
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: evId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      from: OLD_MAIN,
      createdAt,
      deadlineAt,
    }));
    await writeJson(projFile, proj);

    const stateDir = path.join(os.tmpdir(), path.basename(ws.root), path.relative(ws.root, ws.stateDir));
    await switchByHand({ stateDir, successorId: NEW_MAIN, at: T0 - 5 * MIN, status: 'OPEN' });
    const switched = await readJson(projFile);
    for (const s of switched.slots) {
      for (const e of s.events) {
        if (e.eventId !== evId) { e.state = 'DONE'; e.endState = 'CONFIRMED'; }
      }
    }
    for (const e of switched.mainEvents ?? []) {
      e.state = 'DONE';
      e.endState = 'CONFIRMED';
    }
    await writeJson(projFile, switched);

    const routes = {
      [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };
    const lateAck = buildReply({ typ: 'ACK', ref: evId, from: childId, target: OLD_MAIN });

    const rPrev = await runCmd(ws, ['receive', lateAck], { session: OLD_MAIN, clock, routes });
    assert.equal(rPrev.code, EXIT.UNPROVEN);
    assert.deepEqual(rPrev.out, [`receive: e=${evId} recorded for the current main`]);
    assert.deepEqual(rPrev.err, []);

    const afterPrev = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === evId);
    assert.equal(afterPrev.endState, 'UNVERIFIABLE');
    assert.equal(afterPrev.reportPending, true);
    assert.equal(afterPrev.log.length, 1);
    assert.equal(afterPrev.log[0].typ, 'ACK');

    const rNew1 = await runCmd(ws, ['status'], { session: NEW_MAIN, clock });
    assert.equal(rNew1.code, EXIT.UNPROVEN);
    assert.deepEqual(rNew1.out, [
      `${evId} WORK to "Worker": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events.find((e) => e.eventId === evId), 'reportPending'), false);

    const rNew2 = await runCmd(ws, ['status'], { session: NEW_MAIN, clock });
    assert.equal(rNew2.code, EXIT.OK);
    assert.deepEqual(rNew2.out, ['no open events']);
  });
});

test('late ACK to previous main on an already-seen failure prints neutral line and does not mark it pending again', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-prev-main-late-ack-seen-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const evId = uid(134);
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: evId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      from: OLD_MAIN,
      createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
    }));
    await writeJson(projFile, proj);

    const stateDir = path.join(os.tmpdir(), path.basename(ws.root), path.relative(ws.root, ws.stateDir));
    await switchByHand({ stateDir, successorId: NEW_MAIN, at: T0 - 5 * MIN, status: 'OPEN' });
    const switched = await readJson(projFile);
    for (const s of switched.slots) {
      for (const e of s.events) {
        if (e.eventId !== evId) { e.state = 'DONE'; e.endState = 'CONFIRMED'; }
      }
    }
    for (const e of switched.mainEvents ?? []) {
      e.state = 'DONE';
      e.endState = 'CONFIRMED';
    }
    await writeJson(projFile, switched);

    const clock = { t: T0 };
    const lateAck = buildReply({ typ: 'ACK', ref: evId, from: childId, target: OLD_MAIN });
    const rPrev = await runCmd(ws, ['receive', lateAck], { session: OLD_MAIN, clock });
    assert.equal(rPrev.code, EXIT.FAIL);
    assert.deepEqual(rPrev.out, [`receive: e=${evId} recorded for the current main`]);
    assert.deepEqual(rPrev.err, []);

    const afterPrev = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === evId);
    assert.equal(afterPrev.endState, 'FAILED(OFFLINE)');
    assert.equal(Object.hasOwn(afterPrev, 'reportPending'), false);
    assert.equal(afterPrev.log.length, 1);
    assert.equal(afterPrev.log[0].typ, 'ACK');

    const rNew = await runCmd(ws, ['status'], { session: NEW_MAIN, clock });
    assert.equal(rNew.code, EXIT.OK);
    assert.deepEqual(rNew.out, ['no open events']);
  });
});

test('duplicate suppression matches event id and end state across different wordings and prints changed end states', { timeout: CASE_MS }, async () => {
  // 1) Refused plain MSG with sentIsSuccess: pre-command prints refusal wording, reply path skips UNVERIFIABLE wording.
  await withTempHome('wsr-sender-dedup-wording-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(135);
    const createdAt = new Date(T0).toISOString();
    const deadlineAt = new Date(T0 + HOUR).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'Peer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'unknown', status: 413, errno: null }],
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 + 61 * MIN };

    const rTick = await runCmd(ws, ['tick'], { session: '', clock, routes });
    assert.equal(rTick.code, EXIT.UNPROVEN);
    assert.equal((await readJson(filePath)).reportPending, true);

    const lateAck = buildReply({ typ: 'ACK', ref: evId, from: TARGET, target: SENDER });
    const rRecv = await runCmd(ws, ['receive', lateAck], {
      session: SENDER,
      clock,
      extraDeps: { sentIsSuccess: true },
    });
    assert.equal(rRecv.code, EXIT.UNPROVEN);
    assert.deepEqual(rRecv.out, [
      `${evId} MSG to "Peer": not sent: refused by the server (HTTP 413). Already reported when you sent it.`,
    ]);
    assert.deepEqual(rRecv.err, []);
    const saved = await readJson(filePath);
    assert.equal(Object.hasOwn(saved, 'reportPending'), false);
    assert.equal(saved.log.length, 1);
    assert.equal(saved.log[0].typ, 'ACK');
  });

  // 2) Late ACK upgrading MAIN_SWITCH from PROVEN_IN_HISTORY to CONFIRMED still prints the new CONFIRMED line.
  await withTempHome('wsr-sender-dedup-changed-endstate-', async (ws) => {
    const { proj, projFile, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const stateDir = path.join(os.tmpdir(), path.basename(ws.root), path.relative(ws.root, ws.stateDir));
    const { mainSwitchEventIds } = await switchByHand({ stateDir, successorId: NEW_MAIN, at: T0 - 70 * MIN, status: 'OPEN' });
    const mwEvId = mainSwitchEventIds[0];
    const switched = await readJson(projFile);
    const mwEv = switched.slots[0].events.find((e) => e.eventId === mwEvId);
    mwEv.firstAttemptAt = new Date(T0 - 70 * MIN).toISOString();
    mwEv.deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    mwEv.attempts = [{ k: 1, at: mwEv.firstAttemptAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
    mwEv.state = 'OPEN';
    for (const e of switched.mainEvents ?? []) {
      e.state = 'DONE';
      e.endState = 'CONFIRMED';
    }
    await writeJson(projFile, switched);

    const routes = {
      [`GET ${msgsPath(childId)}?role=user&limit=50`]: {
        status: 200,
        json: { messages: [{ role: 'user', text: mwEv.body }] },
      },
    };
    const clock = { t: T0 };

    const rTick = await runCmd(ws, ['tick'], { session: '', clock, routes });
    assert.equal(rTick.code, EXIT.UNPROVEN);
    const afterTick = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === mwEvId);
    assert.equal(afterTick.endState, 'PROVEN_IN_HISTORY');
    assert.equal(afterTick.reportPending, true);

    const lateAck = buildReply({ typ: 'ACK', ref: mwEvId, from: childId, target: NEW_MAIN });
    const rRecv = await runCmd(ws, ['receive', lateAck], { session: NEW_MAIN, clock });
    assert.equal(rRecv.code, EXIT.UNPROVEN);
    assert.equal(
      rRecv.out.includes(`${mwEvId} MAIN_SWITCH to "Worker": PROVEN_IN_HISTORY (without processing confirmation)`),
      true,
      `expected held PROVEN_IN_HISTORY line, got: ${JSON.stringify(rRecv.out)}`,
    );
    assert.equal(
      rRecv.out.includes(`${mwEvId} MAIN_SWITCH to "Worker": CONFIRMED`),
      true,
      `expected upgraded CONFIRMED line, got: ${JSON.stringify(rRecv.out)}`,
    );
    const afterRecv = (await readJson(projFile)).slots[0].events.find((e) => e.eventId === mwEvId);
    assert.equal(afterRecv.endState, 'CONFIRMED');
  });
});

for (const otherKind of ['status', 'tick']) {
  test(`late reply clears reportPending on outbox event ended by concurrent ${otherKind} after first scan`, { timeout: CASE_MS }, async () => {
    await withTempHome(`wsr-sender-r3-outbox-${otherKind}-`, async (ws) => {
      await seedBaseState(ws.stateDir);
      const evId = uid(136);
      const createdAt = new Date(T0 - 70 * MIN).toISOString();
      const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
      const { filePath } = await writeOutboxEntry(ws.stateDir, {
        eventId: evId,
        projectId: '-',
        from: SENDER,
        targetId: TARGET,
        targetName: 'Peer',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        state: 'OPEN',
        endState: null,
      });
      const routes = {
        [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      };
      const clock = { t: T0 };
      const lateAck = buildReply({ typ: 'ACK', ref: evId, from: TARGET, target: SENDER });
      let overlapped = false;

      const rRecv = await runCmd(ws, ['receive', lateAck], {
        session: SENDER,
        clock,
        routes,
        extraDeps: {
          processDue: async (ctx) => {
            if (!overlapped) {
              overlapped = true;
              const otherArgv = otherKind === 'tick' ? ['tick'] : ['status'];
              const otherSession = otherKind === 'tick' ? '' : FOREIGN;
              await runCmd(ws, otherArgv, { session: otherSession, clock, routes });
            }
            return processDue(ctx);
          },
        },
      });
      assert.equal(overlapped, true);
      assert.equal(rRecv.code, EXIT.UNPROVEN);
      assert.deepEqual(rRecv.out, [`${evId} MSG to "Peer": UNVERIFIABLE`]);
      assert.deepEqual(rRecv.err, []);

      const saved = await readJson(filePath);
      assert.equal(saved.endState, 'UNVERIFIABLE');
      assert.equal(Object.hasOwn(saved, 'reportPending'), false);
      assert.equal(saved.log.length, 1);
      assert.equal(saved.log[0].typ, 'ACK');

      const rNext = await runCmd(ws, ['status'], { session: SENDER, clock });
      assert.equal(rNext.code, EXIT.OK);
      assert.deepEqual(rNext.out, ['no open events']);
    });
  });

  test(`late reply clears reportPending on project event ended by concurrent ${otherKind} after first scan`, { timeout: CASE_MS }, async () => {
    await withTempHome(`wsr-sender-r3-project-${otherKind}-`, async (ws) => {
      const createdAt = new Date(T0 - 70 * MIN).toISOString();
      const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
      const { proj, projFile, mainId, childId, seatRoleId } = await createActiveProjectWithSeat({
        stateDir: ws.stateDir,
        mainId: OLD_MAIN,
        childId: MEMBER,
        withRequest: false,
      });
      const evId = uid(137);
      proj.slots[0].events.push(makeSlotEvent(proj, {
        eventId: evId,
        typ: 'WORK',
        roleId: seatRoleId,
        targetId: childId,
        targetName: 'Worker',
        createdAt,
        deadlineAt,
      }));
      await writeJson(projFile, proj);

      const routes = {
        [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      };
      const clock = { t: T0 };
      const lateAck = buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId });
      let overlapped = false;

      const rRecv = await runCmd(ws, ['receive', lateAck], {
        session: mainId,
        clock,
        routes,
        extraDeps: {
          processDueSlots: async (ctx) => {
            if (!overlapped) {
              overlapped = true;
              const otherArgv = otherKind === 'tick' ? ['tick'] : ['status'];
              const otherSession = otherKind === 'tick' ? '' : childId;
              await runCmd(ws, otherArgv, { session: otherSession, clock, routes });
            }
            return processDueSlots(ctx);
          },
        },
      });
      assert.equal(overlapped, true);
      assert.equal(rRecv.code, EXIT.UNPROVEN);
      assert.deepEqual(rRecv.out, [`${evId} WORK to "Worker": UNVERIFIABLE`]);
      assert.deepEqual(rRecv.err, []);

      const savedEv = (await readJson(projFile)).slots[0].events[0];
      assert.equal(savedEv.endState, 'UNVERIFIABLE');
      assert.equal(Object.hasOwn(savedEv, 'reportPending'), false);
      assert.equal(savedEv.log.length, 1);
      assert.equal(savedEv.log[0].typ, 'ACK');

      const rNext = await runCmd(ws, ['status'], { session: mainId, clock });
      assert.equal(rNext.code, EXIT.OK);
      assert.deepEqual(rNext.out, ['no open events']);
    });
  });
}

test('uninstall refused by a blocker appearing before the slot pass prints nothing and keeps held flags for owners', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-r3-uninst-before-slot-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const slotEvId = uid(138);
    const outboxEvId = uid(139);
    proj.status = 'CLOSED';
    proj.closedAt = new Date(T0 - MIN).toISOString();
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: slotEvId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      createdAt,
      deadlineAt,
    }));
    await writeJson(projFile, proj);

    const { filePath: outboxFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: outboxEvId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'Peer',
      createdAt,
      firstAttemptAt: null,
      deadlineAt,
      attempts: [],
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };
    let overlapped = false;

    const r = await runCmd(ws, ['uninstall'], {
      session: FOREIGN,
      clock,
      routes,
      withFakeDroid: true,
      updateCheck: installedRouter(ws.home),
      extraDeps: {
        processDue: async (ctx) => {
          if (!overlapped) {
            overlapped = true;
            await runCmd(ws, ['tick'], { session: '', clock, routes });
            await writeJson(path.join(ws.stateDir, 'sessions', `${OTHER}.json`), {
              formatVersion: FORMAT_VERSION,
              membership: {
                projectId: uid(888),
                roleId: uid(889),
                mainSessionId: OLD_MAIN,
                mainHost: COMP_MAIN,
                projectName: 'ActiveMemberProj',
              },
              ledger: {},
            });
          }
          return processDue(ctx);
        },
      },
    });
    assert.equal(overlapped, true);
    assert.equal(r.code, EXIT.REJECTED);
    assert.equal(r.execFileCalls.length, 0);
    assert.equal(r.out.some((l) => l.includes(slotEvId) || l.includes(outboxEvId)), false);
    assert.equal((await readJson(outboxFile)).reportPending, true);
    assert.equal((await readJson(projFile)).slots[0].events[0].reportPending, true);

    const rSender = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rSender.code, EXIT.FAIL);
    assert.deepEqual(rSender.out, [
      `${outboxEvId} MSG to "Peer": FAILED(NOT_SENT)`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(outboxFile), 'reportPending'), false);

    const rMain = await runCmd(ws, ['status'], { session: OLD_MAIN, clock });
    assert.equal(rMain.code, EXIT.UNPROVEN);
    assert.deepEqual(rMain.out, [
      `${slotEvId} WORK to "Worker": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events[0], 'reportPending'), false);
  });
});

test('uninstall refused by a blocker appearing before the outbox pass prints nothing and keeps held flags for owners', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-r3-uninst-before-outbox-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const heldForeignId = uid(140);
    const heldOwnId = uid(141);
    const dueId = uid(142);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();

    const { filePath: foreignFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: heldForeignId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'ForeignPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });
    const { filePath: ownFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: heldOwnId,
      projectId: '-',
      from: FOREIGN,
      targetId: TARGET,
      targetName: 'OwnPeer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(NO_ACCESS)',
      reportPending: true,
    });
    const { filePath: dueFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: dueId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'DuePeer',
      createdAt,
      firstAttemptAt: null,
      deadlineAt,
      attempts: [],
      state: 'OPEN',
      endState: null,
    });
    const clock = { t: T0 };
    let blockerAdded = false;

    const r = await runCmd(ws, ['uninstall'], {
      session: FOREIGN,
      clock,
      withFakeDroid: true,
      updateCheck: installedRouter(ws.home),
      extraDeps: {
        processDue: async (ctx) => {
          if (!blockerAdded) {
            blockerAdded = true;
            await writeJson(path.join(ws.stateDir, 'sessions', `${OTHER}.json`), {
              formatVersion: FORMAT_VERSION,
              membership: {
                projectId: uid(890),
                roleId: uid(891),
                mainSessionId: OLD_MAIN,
                mainHost: COMP_MAIN,
                projectName: 'BlockerProj',
              },
              ledger: {},
            });
          }
          return processDue(ctx);
        },
      },
    });
    assert.equal(blockerAdded, true);
    assert.equal(r.code, EXIT.REJECTED);
    assert.equal(r.execFileCalls.length, 0);
    assert.equal(
      r.out.some((l) => l.includes(heldForeignId) || l.includes(heldOwnId) || l.includes(dueId)),
      false,
      `refused uninstall must print no event reports, got: ${JSON.stringify(r.out)}`,
    );
    assert.equal((await readJson(foreignFile)).reportPending, true);
    assert.equal((await readJson(ownFile)).reportPending, true);
    assert.equal((await readJson(dueFile)).endState, 'FAILED(NOT_SENT)');
    assert.equal((await readJson(dueFile)).reportPending, true);

    const rSender = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rSender.code, EXIT.FAIL);
    assert.deepEqual(rSender.out, [
      `${heldForeignId} MSG to "ForeignPeer": FAILED(OFFLINE)`,
      `${dueId} MSG to "DuePeer": FAILED(NOT_SENT)`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(foreignFile), 'reportPending'), false);
    assert.equal(Object.hasOwn(await readJson(dueFile), 'reportPending'), false);

    const rOwn = await runCmd(ws, ['status'], { session: FOREIGN, clock });
    assert.equal(rOwn.code, EXIT.FAIL);
    assert.deepEqual(rOwn.out, [
      `${heldOwnId} MSG to "OwnPeer": FAILED(NO_ACCESS)`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(ownFile), 'reportPending'), false);
  });
});

test('successful uninstall prints own, foreign, and over-24h results once each without suffix', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-r3-uninst-all-no-suffix-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const ownId = uid(143);
    const foreignId = uid(144);
    const staleId = uid(145);
    const recentCreated = new Date(T0 - 70 * MIN).toISOString();
    const recentDeadline = new Date(T0 - 10 * MIN).toISOString();
    const oldCreated = new Date(T0 - 2 * DAY - HOUR).toISOString();
    const oldDeadline = new Date(T0 - 2 * DAY).toISOString();

    const { filePath: ownFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: ownId,
      projectId: '-',
      from: FOREIGN,
      targetId: TARGET,
      targetName: 'OwnPeer',
      createdAt: recentCreated,
      firstAttemptAt: recentCreated,
      deadlineAt: recentDeadline,
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });
    const { filePath: foreignFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: foreignId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'ForeignPeer',
      createdAt: recentCreated,
      firstAttemptAt: null,
      deadlineAt: recentDeadline,
      attempts: [],
      state: 'OPEN',
      endState: null,
    });
    const { filePath: staleFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: staleId,
      projectId: '-',
      from: OLD_MAIN,
      targetId: TARGET,
      targetName: 'StalePeer',
      createdAt: oldCreated,
      firstAttemptAt: oldCreated,
      deadlineAt: oldDeadline,
      state: 'DONE',
      endState: 'FAILED(NO_ACCESS)',
      reportPending: true,
    });

    const r = await runCmd(ws, ['uninstall'], {
      session: FOREIGN,
      clock: { t: T0 },
      withFakeDroid: true,
      updateCheck: installedRouter(ws.home),
    });
    assert.equal(r.code, EXIT.OK);
    assert.equal(r.out.filter((l) => l === `${ownId} MSG to "OwnPeer": FAILED(OFFLINE)`).length, 1);
    assert.equal(r.out.filter((l) => l === `${foreignId} MSG to "ForeignPeer": FAILED(NOT_SENT)`).length, 1);
    assert.equal(r.out.filter((l) => l === `${staleId} MSG to "StalePeer": FAILED(NO_ACCESS)`).length, 1);
    assert.equal(r.out.some((l) => l.includes('sent by session')), false);
    assert.equal(Object.hasOwn(await readJson(ownFile), 'reportPending'), false);
    assert.equal(Object.hasOwn(await readJson(foreignFile), 'reportPending'), false);
    assert.equal(Object.hasOwn(await readJson(staleFile), 'reportPending'), false);
  });
});

test('uninstall prints held results before execFile starts in both text and --json modes', { timeout: CASE_MS }, async () => {
  for (const asJson of [false, true]) {
    await withTempHome(`wsr-sender-r3-uninst-before-exec-${asJson ? 'json' : 'text'}-`, async (ws) => {
      const createdAt = new Date(T0 - 50 * MIN).toISOString();
      const deadlineAt = new Date(T0 + 10 * MIN).toISOString();
      const { proj, projFile, childId, seatRoleId } = await createActiveProjectWithSeat({
        stateDir: ws.stateDir,
        mainId: OLD_MAIN,
        childId: MEMBER,
        withRequest: false,
      });
      const slotEvId = uid(146);
      const outboxEvId = uid(147);
      proj.status = 'CLOSED';
      proj.closedAt = new Date(T0 - 2 * MIN).toISOString();
      proj.slots[0].events.push(makeSlotEvent(proj, {
        eventId: slotEvId,
        typ: 'WORK',
        roleId: seatRoleId,
        targetId: childId,
        targetName: 'Worker',
        createdAt,
        deadlineAt,
      }));
      await writeJson(projFile, proj);

      const { filePath: outboxFile } = await writeOutboxEntry(ws.stateDir, {
        eventId: outboxEvId,
        projectId: '-',
        from: SENDER,
        targetId: TARGET,
        targetName: 'Peer',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        state: 'OPEN',
        endState: null,
      });
      const routes = {
        [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
        [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      };
      const clock = { t: T0 };
      let overlapped = false;
      const seenOut = [];
      const seenErr = [];
      let atExecOut = null;
      let atExecErr = null;

      const argv = asJson ? ['uninstall', '--json'] : ['uninstall'];
      const r = await runCmd(ws, argv, {
        session: FOREIGN,
        clock,
        routes,
        withFakeDroid: true,
        updateCheck: installedRouter(ws.home),
        extraDeps: {
          out: (l) => seenOut.push(l),
          err: (l) => seenErr.push(l),
          processDueSlots: async (ctx) => {
            const res = await processDueSlots(ctx);
            if (!overlapped) {
              overlapped = true;
              clock.t = T0 + 15 * MIN;
              await runCmd(ws, ['tick'], { session: '', clock, routes });
            }
            return res;
          },
          execFile: async () => {
            atExecOut = [...seenOut];
            atExecErr = [...seenErr];
            throw Object.assign(new Error('simulated stop during plugin removal'), { code: 'SIGTERM' });
          },
        },
      });
      assert.equal(overlapped, true);
      assert.equal(r.code, EXIT.FAIL);
      const outboxLine = `${outboxEvId} MSG to "Peer": UNVERIFIABLE`;
      const slotLine = `${slotEvId} WORK to "Worker": UNVERIFIABLE`;
      const beforeSink = asJson ? atExecErr : atExecOut;
      const totalSink = asJson ? seenErr : seenOut;
      assert.equal(beforeSink.filter((l) => l === outboxLine).length, 1, `expected outbox line before execFile, got: ${JSON.stringify(beforeSink)}`);
      assert.equal(beforeSink.filter((l) => l === slotLine).length, 1, `expected slot line before execFile, got: ${JSON.stringify(beforeSink)}`);
      assert.equal(totalSink.filter((l) => l === outboxLine).length, 1);
      assert.equal(totalSink.filter((l) => l === slotLine).length, 1);
      if (asJson) {
        assert.equal(atExecOut.length, 0);
        assert.deepEqual(JSON.parse(seenOut[0]), { uninstalled: false, exit: 'SIGTERM' });
      }
      assert.equal(Object.hasOwn(await readJson(outboxFile), 'reportPending'), false);
      assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events[0], 'reportPending'), false);
    });
  }
});

test('uninstall failure halfway through taking held results prints already-saved ones once and skips execFile', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-r3-uninst-partial-take-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const ev1Id = uid(148);
    const ev2Id = uid(149);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();

    const { filePath: f1 } = await writeOutboxEntry(ws.stateDir, {
      eventId: ev1Id,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'PeerOne',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });
    const { filePath: f2 } = await writeOutboxEntry(ws.stateDir, {
      eventId: ev2Id,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'PeerTwo',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'DONE',
      endState: 'FAILED(NO_ACCESS)',
      reportPending: true,
    });

    const outboxDir = normPath(path.join(ws.stateDir, 'outbox'));
    let outboxRenames = 0;
    const r = await runCmd(ws, ['uninstall'], {
      session: FOREIGN,
      clock: { t: T0 },
      withFakeDroid: true,
      updateCheck: installedRouter(ws.home),
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (path.dirname(normPath(dst)) === outboxDir) {
            outboxRenames += 1;
            if (outboxRenames === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(r.code, EXIT.NOT_WRITABLE);
    assert.equal(r.execFileCalls.length, 0);
    assert.deepEqual(r.out, [`${ev1Id} MSG to "PeerOne": FAILED(OFFLINE)`]);
    assert.ok(r.err.some((l) => l.includes('NOT_WRITABLE')));
    assert.equal(Object.hasOwn(await readJson(f1), 'reportPending'), false);
    assert.equal((await readJson(f2)).reportPending, true);

    const rSender = await runCmd(ws, ['status'], { session: SENDER, clock: { t: T0 } });
    assert.equal(rSender.code, EXIT.FAIL);
    assert.deepEqual(rSender.out, [
      `${ev2Id} MSG to "PeerTwo": FAILED(NO_ACCESS)`,
      'no open events',
    ]);
    assert.equal(Object.hasOwn(await readJson(f2), 'reportPending'), false);
  });
});

for (const otherKind of ['status', 'tick']) {
  test(`outbox NACK UNASSIGNED after concurrent ${otherKind}: failing membership write keeps reportPending for next command`, { timeout: CASE_MS }, async () => {
    await withTempHome(`wsr-sender-nack-membership-fail-${otherKind}-`, async (ws) => {
      await seedBaseState(ws.stateDir);
      const projId = uid(60);
      const roleId = uid(61);
      const evId = uid(150);
      const sessFile = path.join(ws.stateDir, 'sessions', `${MEMBER}.json`);
      await writeJson(sessFile, {
        formatVersion: FORMAT_VERSION,
        membership: {
          projectId: projId,
          roleId,
          mainSessionId: OLD_MAIN,
          mainHost: COMP_MAIN,
          projectName: 'DemoProj',
        },
        ledger: {},
      });

      const createdAt = new Date(T0 - 70 * MIN).toISOString();
      const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
      const { filePath } = await writeOutboxEntry(ws.stateDir, {
        eventId: evId,
        typ: 'QUESTION',
        projectId: projId,
        from: MEMBER,
        roleId,
        targetId: OLD_MAIN,
        targetName: 'DemoProj',
        text: 'Needs confirmation.',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        state: 'OPEN',
        endState: null,
      });

      const routes = {
        [`GET ${msgsPath(OLD_MAIN)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      };
      const clock = { t: T0 };
      const nack = buildReply({ typ: 'NACK', reason: 'UNASSIGNED', ref: evId, from: OLD_MAIN, target: MEMBER });
      let overlapped = false;
      let membershipWriteFailed = false;

      const rRecv = await runCmd(ws, ['receive', nack], {
        session: MEMBER,
        clock,
        routes,
        extraDeps: {
          processDue: async (ctx) => {
            if (!overlapped) {
              overlapped = true;
              const otherArgv = otherKind === 'tick' ? ['tick'] : ['status'];
              const otherSession = otherKind === 'tick' ? '' : FOREIGN;
              await runCmd(ws, otherArgv, { session: otherSession, clock, routes });
            }
            return processDue(ctx);
          },
        },
        fsOverrides: {
          rename: async (orig, src, dst) => {
            if (sameCanonicalPath(dst, sessFile)) {
              membershipWriteFailed = true;
              throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
            }
            return orig(src, dst);
          },
        },
      });
      assert.equal(overlapped, true);
      assert.equal(membershipWriteFailed, true);
      assert.equal(rRecv.code, EXIT.NOT_WRITABLE);
      assert.deepEqual(rRecv.out, []);
      assert.ok(rRecv.err.some((l) => l.includes('NOT_WRITABLE')));

      const saved = await readJson(filePath);
      assert.equal(saved.endState, 'UNVERIFIABLE');
      assert.equal(saved.reportPending, true);
      assert.equal(saved.log.length, 1);
      assert.equal(saved.log[0].typ, 'NACK');
      assert.equal(saved.log[0].reason, 'UNASSIGNED');
      assert.ok((await readJson(sessFile)).membership);

      const rNext = await runCmd(ws, ['status'], { session: MEMBER, clock });
      assert.equal(rNext.code, EXIT.UNPROVEN);
      assert.deepEqual(rNext.out, [
        `${evId} QUESTION to "DemoProj": UNVERIFIABLE`,
        'no open events',
      ]);
      assert.deepEqual(rNext.err, []);
      assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);

      const rAfter = await runCmd(ws, ['status'], { session: MEMBER, clock });
      assert.equal(rAfter.code, EXIT.OK);
      assert.deepEqual(rAfter.out, ['no open events']);
      assert.deepEqual(rAfter.err, []);
    });
  });
}

test('outbox late reply: failing final mark-removal write keeps reportPending for next command', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-outbox-last-write-fail-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const evId = uid(151);
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      from: SENDER,
      targetId: TARGET,
      targetName: 'Peer',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });
    const routes = {
      [`GET ${msgsPath(TARGET)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };
    const lateAck = buildReply({ typ: 'ACK', ref: evId, from: TARGET, target: SENDER });
    let overlapped = false;
    let outboxRenames = 0;

    const rRecv = await runCmd(ws, ['receive', lateAck], {
      session: SENDER,
      clock,
      routes,
      extraDeps: {
        processDue: async (ctx) => {
          if (!overlapped) {
            overlapped = true;
            await runCmd(ws, ['tick'], { session: '', clock, routes });
          }
          return processDue(ctx);
        },
      },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (sameCanonicalPath(dst, filePath)) {
            outboxRenames += 1;
            // 1st rename records the reply; 2nd rename removes reportPending -> fail it.
            if (outboxRenames === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(overlapped, true);
    assert.equal(outboxRenames, 2);
    assert.equal(rRecv.code, EXIT.NOT_WRITABLE);
    assert.deepEqual(rRecv.out, []);
    assert.ok(rRecv.err.some((l) => l.includes('NOT_WRITABLE')));

    const saved = await readJson(filePath);
    assert.equal(saved.endState, 'UNVERIFIABLE');
    assert.equal(saved.reportPending, true);
    assert.equal(saved.log.length, 1);
    assert.equal(saved.log[0].typ, 'ACK');

    const rNext = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rNext.code, EXIT.UNPROVEN);
    assert.deepEqual(rNext.out, [
      `${evId} MSG to "Peer": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.deepEqual(rNext.err, []);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);

    const rAfter = await runCmd(ws, ['status'], { session: SENDER, clock });
    assert.equal(rAfter.code, EXIT.OK);
    assert.deepEqual(rAfter.out, ['no open events']);
    assert.deepEqual(rAfter.err, []);
  });
});

test('project late reply: failing final mark-removal write keeps reportPending for next command', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-project-last-write-fail-', async (ws) => {
    const createdAt = new Date(T0 - 70 * MIN).toISOString();
    const deadlineAt = new Date(T0 - 10 * MIN).toISOString();
    const { proj, projFile, mainId, childId, seatRoleId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId: OLD_MAIN,
      childId: MEMBER,
      withRequest: false,
    });
    const evId = uid(152);
    proj.slots[0].events.push(makeSlotEvent(proj, {
      eventId: evId,
      typ: 'WORK',
      roleId: seatRoleId,
      targetId: childId,
      targetName: 'Worker',
      createdAt,
      deadlineAt,
    }));
    await writeJson(projFile, proj);

    const routes = {
      [`GET ${msgsPath(childId)}?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    };
    const clock = { t: T0 };
    const lateAck = buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId });
    let overlapped = false;
    let projRenames = 0;

    const rRecv = await runCmd(ws, ['receive', lateAck], {
      session: mainId,
      clock,
      routes,
      extraDeps: {
        processDueSlots: async (ctx) => {
          if (!overlapped) {
            overlapped = true;
            await runCmd(ws, ['tick'], { session: '', clock, routes });
          }
          return processDueSlots(ctx);
        },
      },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (sameCanonicalPath(dst, projFile)) {
            projRenames += 1;
            // 1st rename records the reply; 2nd rename removes reportPending -> fail it.
            if (projRenames === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(overlapped, true);
    assert.equal(projRenames, 2);
    assert.equal(rRecv.code, EXIT.NOT_WRITABLE);
    assert.deepEqual(rRecv.out, []);
    assert.ok(rRecv.err.some((l) => l.includes('NOT_WRITABLE')));

    const savedEv = (await readJson(projFile)).slots[0].events[0];
    assert.equal(savedEv.endState, 'UNVERIFIABLE');
    assert.equal(savedEv.reportPending, true);
    assert.equal(savedEv.log.length, 1);
    assert.equal(savedEv.log[0].typ, 'ACK');

    const rNext = await runCmd(ws, ['status'], { session: mainId, clock });
    assert.equal(rNext.code, EXIT.UNPROVEN);
    assert.deepEqual(rNext.out, [
      `${evId} WORK to "Worker": UNVERIFIABLE`,
      'no open events',
    ]);
    assert.deepEqual(rNext.err, []);
    assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events[0], 'reportPending'), false);

    const rAfter = await runCmd(ws, ['status'], { session: mainId, clock });
    assert.equal(rAfter.code, EXIT.OK);
    assert.deepEqual(rAfter.out, ['no open events']);
    assert.deepEqual(rAfter.err, []);
  });
});

test('open outbox NACK UNASSIGNED: failing membership write sets reportPending and next command shows failure once', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-open-nack-membership-fail-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const projId = uid(62);
    const roleId = uid(63);
    const evId = uid(153);
    const sessFile = path.join(ws.stateDir, 'sessions', `${MEMBER}.json`);
    await writeJson(sessFile, {
      formatVersion: FORMAT_VERSION,
      membership: {
        projectId: projId,
        roleId,
        mainSessionId: OLD_MAIN,
        mainHost: COMP_MAIN,
        projectName: 'DemoProj',
      },
      ledger: {},
    });

    const createdAt = new Date(T0 - 5 * MIN).toISOString();
    const deadlineAt = new Date(T0 + 55 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: MEMBER,
      roleId,
      targetId: OLD_MAIN,
      targetName: 'DemoProj',
      text: 'Needs confirmation.',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });

    const clock = { t: T0 };
    const nack = buildReply({ typ: 'NACK', reason: 'UNASSIGNED', ref: evId, from: OLD_MAIN, target: MEMBER });
    let membershipWriteFailed = false;

    const rRecv = await runCmd(ws, ['receive', nack], {
      session: MEMBER,
      clock,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (sameCanonicalPath(dst, sessFile)) {
            membershipWriteFailed = true;
            throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(membershipWriteFailed, true);
    assert.equal(rRecv.code, EXIT.NOT_WRITABLE);
    assert.deepEqual(rRecv.out, []);
    assert.ok(rRecv.err.some((l) => l.includes('NOT_WRITABLE')));

    const saved = await readJson(filePath);
    assert.equal(saved.state, 'DONE');
    assert.equal(saved.endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.equal(saved.reportPending, true);
    assert.equal(saved.log.length, 1);
    assert.equal(saved.log[0].typ, 'NACK');
    assert.equal(saved.log[0].reason, 'UNASSIGNED');
    assert.ok((await readJson(sessFile)).membership);

    const rNext = await runCmd(ws, ['status'], { session: MEMBER, clock });
    assert.equal(rNext.code, EXIT.FAIL);
    assert.deepEqual(rNext.out, [
      `${evId} QUESTION to "DemoProj": FAILED(REJECTED:UNASSIGNED)`,
      'no open events',
    ]);
    assert.deepEqual(rNext.err, []);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);

    const rAfter = await runCmd(ws, ['status'], { session: MEMBER, clock });
    assert.equal(rAfter.code, EXIT.OK);
    assert.deepEqual(rAfter.out, ['no open events']);
    assert.deepEqual(rAfter.err, []);
  });
});

test('open outbox NACK UNASSIGNED: succeeds with one print, removed membership, no mark left, and silent next command', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-sender-open-nack-membership-ok-', async (ws) => {
    await seedBaseState(ws.stateDir);
    const projId = uid(64);
    const roleId = uid(65);
    const evId = uid(154);
    const sessFile = path.join(ws.stateDir, 'sessions', `${MEMBER}.json`);
    await writeJson(sessFile, {
      formatVersion: FORMAT_VERSION,
      membership: {
        projectId: projId,
        roleId,
        mainSessionId: OLD_MAIN,
        mainHost: COMP_MAIN,
        projectName: 'DemoProj',
      },
      ledger: {},
    });

    const createdAt = new Date(T0 - 5 * MIN).toISOString();
    const deadlineAt = new Date(T0 + 55 * MIN).toISOString();
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: MEMBER,
      roleId,
      targetId: OLD_MAIN,
      targetName: 'DemoProj',
      text: 'Needs confirmation.',
      createdAt,
      firstAttemptAt: createdAt,
      deadlineAt,
      state: 'OPEN',
      endState: null,
    });

    const clock = { t: T0 };
    const nack = buildReply({ typ: 'NACK', reason: 'UNASSIGNED', ref: evId, from: OLD_MAIN, target: MEMBER });

    const rRecv = await runCmd(ws, ['receive', nack], { session: MEMBER, clock });
    assert.equal(rRecv.code, EXIT.FAIL);
    assert.deepEqual(rRecv.out, [
      'receive: project membership "DemoProj" removed (UNASSIGNED)',
      `${evId} QUESTION to "DemoProj": FAILED(REJECTED:UNASSIGNED)`,
    ]);
    assert.deepEqual(rRecv.err, []);

    const saved = await readJson(filePath);
    assert.equal(saved.state, 'DONE');
    assert.equal(saved.endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.equal(Object.hasOwn(saved, 'reportPending'), false);
    assert.equal(saved.log.length, 1);
    assert.equal(saved.log[0].typ, 'NACK');
    assert.equal(saved.log[0].reason, 'UNASSIGNED');
    assert.equal((await readJson(sessFile)).membership, null);

    const rNext = await runCmd(ws, ['status'], { session: MEMBER, clock });
    assert.equal(rNext.code, EXIT.OK);
    assert.deepEqual(rNext.out, ['no open events']);
    assert.deepEqual(rNext.err, []);
  });
});
