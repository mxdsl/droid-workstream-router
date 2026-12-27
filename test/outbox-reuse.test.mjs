import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildMessage, takeHeldReports } from '../workstream-router/bin/delivery.mjs';
import { runPreCommandMaintenance } from '../workstream-router/bin/maintenance.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME, pathMod } from '../workstream-router/bin/state.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  COMP_MAIN,
  MIN,
  T0,
  assertStateInTemp,
  createActiveProjectWithSeat,
  makeEnv,
  makeSessionRoutes,
  msgsPath,
  normPath,
  readJson,
  uid,
  withTempHome,
  writeFormat,
  writeJson,
  writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';

const OUTBOX_UUID_JSON_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

function countOutboxFileReads(fsCalls, stateDir) {
  const outboxDir = normPath(path.join(stateDir, 'outbox'));
  const counts = {};
  for (const [op, filePath] of fsCalls) {
    if (op !== 'readFile' || typeof filePath !== 'string') continue;
    const norm = normPath(filePath);
    if (path.dirname(norm) !== outboxDir) continue;
    const base = path.basename(filePath);
    if (!OUTBOX_UUID_JSON_RE.test(base)) continue;
    const id = base.slice(0, -5).toLowerCase();
    counts[id] = (counts[id] ?? 0) + 1;
  }
  return counts;
}

function countLinesMatching(lines, predicate) {
  return lines.filter(predicate).length;
}

async function seedIdleState(ws, { eventIds, heldId = null } = {}) {
  await writeFormat(ws.stateDir, FORMAT_VERSION);
  await writeJson(path.join(ws.stateDir, 'config.json'), {
    formatVersion: FORMAT_VERSION,
    hostComputerId: COMP_MAIN,
  });
  for (const id of eventIds) {
    const isHeld = id === heldId;
    await writeOutboxEntry(ws.stateDir, {
      eventId: id,
      projectId: '-',
      targetId: uid(90),
      targetName: 'Peer',
      createdAt: new Date(T0 - 20 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 20 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 40 * MIN).toISOString(),
      state: isHeld ? 'DONE' : 'OPEN',
      endState: isHeld ? 'UNVERIFIABLE' : null,
      ...(isHeld ? { reportPending: true } : {}),
    });
  }
}

const DUE_RACE_CASES = [
  {
    name: 'due retry',
    makeOpts: (projId, mainId, childId, evId) => ({
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'Main',
      createdAt: new Date(T0 - 20 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 20 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 40 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 15 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
      state: 'OPEN',
      endState: null,
    }),
  },
  {
    name: 'due deadline',
    makeOpts: (projId, mainId, childId, evId) => ({
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'Main',
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 5 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 70 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN',
      endState: null,
    }),
  },
];

test('status reads each outbox file one time fewer without and with a held report', async () => {
  const existingIds = [uid(501), uid(502), uid(503)];

  // No target, no held reports: checkState (1) + takeHeldReports pre-check (0) + status body (1) = 2 per file.
  await withTempHome('wsr-reuse-status-', async (ws) => {
    await seedIdleState(ws, { eventIds: existingIds });
    const e = makeEnv(ws.home, { routes: {} });
    assertStateInTemp(ws.root, ['status'], e.deps);
    assert.equal(await runCli(['status'], e.deps), EXIT.OK);
    assert.deepEqual(countOutboxFileReads(e.fsCalls, ws.stateDir), {
      [uid(501)]: 2,
      [uid(502)]: 2,
      [uid(503)]: 2,
    });
  });

  // With target, no held reports: checkState (1) + takeHeldReports pre-check (0) = 1 per file.
  await withTempHome('wsr-reuse-status-target-', async (ws) => {
    await seedIdleState(ws, { eventIds: existingIds });
    const targetId = uid(2);
    const e = makeEnv(ws.home, {
      routes: makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]),
    });
    assertStateInTemp(ws.root, ['status', targetId], e.deps);
    assert.equal(await runCli(['status', targetId], e.deps), EXIT.OK);
    assert.deepEqual(countOutboxFileReads(e.fsCalls, ws.stateDir), {
      [uid(501)]: 1,
      [uid(502)]: 1,
      [uid(503)]: 1,
    });
  });

  // No target, with held report: checkState (1) + locked takeHeldReports (1) + status body (1) = 3 per file.
  await withTempHome('wsr-reuse-status-held-', async (ws) => {
    await seedIdleState(ws, { eventIds: existingIds, heldId: uid(502) });
    const e = makeEnv(ws.home, { routes: {} });
    assertStateInTemp(ws.root, ['status'], e.deps);
    assert.equal(await runCli(['status'], e.deps), EXIT.UNPROVEN);
    assert.deepEqual(countOutboxFileReads(e.fsCalls, ws.stateDir), {
      [uid(501)]: 3,
      [uid(502)]: 3,
      [uid(503)]: 3,
    });
  });
});

test('send reads each existing outbox file one time fewer without and with a held report', async () => {
  const existingIds = [uid(501), uid(502), uid(503)];

  // No held reports: checkState (1) + takeHeldReports pre-check (0) = 1 per existing file.
  await withTempHome('wsr-reuse-send-', async (ws) => {
    await seedIdleState(ws, { eventIds: existingIds });
    const targetId = uid(2);
    const msgFile = path.join(ws.workDir, 'body.txt');
    await fsp.writeFile(msgFile, 'hello peer\n', 'utf8');
    const e = makeEnv(ws.home, {
      routes: makeSessionRoutes([{ id: uid(1), title: 'Self', computerId: COMP_MAIN }, { id: targetId, title: 'Target', computerId: COMP_MAIN }]),
      uuidStart: 600,
    });
    assertStateInTemp(ws.root, ['send', targetId, '--file', msgFile], e.deps);
    assert.equal(await runCli(['send', targetId, '--file', msgFile], e.deps), EXIT.PENDING);
    assert.deepEqual(countOutboxFileReads(e.fsCalls, ws.stateDir), {
      [uid(501)]: 1,
      [uid(502)]: 1,
      [uid(503)]: 1,
    });
  });

  // With held report: checkState (1) + locked takeHeldReports (1) = 2 per existing file.
  await withTempHome('wsr-reuse-send-held-', async (ws) => {
    await seedIdleState(ws, { eventIds: existingIds, heldId: uid(502) });
    const targetId = uid(2);
    const msgFile = path.join(ws.workDir, 'body.txt');
    await fsp.writeFile(msgFile, 'hello after held\n', 'utf8');
    const e = makeEnv(ws.home, {
      routes: makeSessionRoutes([{ id: uid(1), title: 'Self', computerId: COMP_MAIN }, { id: targetId, title: 'Target', computerId: COMP_MAIN }]),
      uuidStart: 610,
    });
    assertStateInTemp(ws.root, ['send', targetId, '--file', msgFile], e.deps);
    assert.equal(await runCli(['send', targetId, '--file', msgFile], e.deps), EXIT.UNPROVEN);
    assert.deepEqual(countOutboxFileReads(e.fsCalls, ws.stateDir), {
      [uid(501)]: 2,
      [uid(502)]: 2,
      [uid(503)]: 2,
    });
  });
});

test('receive reads each existing outbox file one time fewer without and with a held report', async () => {
  const existingIds = [uid(501), uid(502), uid(503)];

  // No held reports: checkState (1) + takeHeldReports pre-check (0) = 1 per existing file.
  await withTempHome('wsr-reuse-receive-', async (ws) => {
    await seedIdleState(ws, { eventIds: existingIds });
    const ownId = uid(1);
    const fromId = uid(2);
    const { body } = buildMessage({
      typ: 'MSG',
      eventId: uid(701),
      from: fromId,
      target: ownId,
      name: 'Peer',
      text: 'ping',
    });
    const e = makeEnv(ws.home, {
      env: { FACTORY_SESSION_ID: ownId },
      routes: makeSessionRoutes([{ id: fromId, title: 'Peer', computerId: COMP_MAIN }]),
    });
    assertStateInTemp(ws.root, ['receive', body], e.deps);
    const existingReads = () => {
      const counts = countOutboxFileReads(e.fsCalls, ws.stateDir);
      return Object.fromEntries(existingIds.map((id) => [id, counts[id]]));
    };
    assert.equal(await runCli(['receive', body], e.deps), EXIT.OK);
    assert.deepEqual(existingReads(), {
      [uid(501)]: 1,
      [uid(502)]: 1,
      [uid(503)]: 1,
    });
  });

  // With held report: checkState (1) + locked takeHeldReports (1) = 2 per existing file.
  await withTempHome('wsr-reuse-receive-held-', async (ws) => {
    await seedIdleState(ws, { eventIds: existingIds, heldId: uid(502) });
    const ownId = uid(1);
    const fromId = uid(2);
    const { body } = buildMessage({
      typ: 'MSG',
      eventId: uid(702),
      from: fromId,
      target: ownId,
      name: 'Peer',
      text: 'ping with held',
    });
    const e = makeEnv(ws.home, {
      env: { FACTORY_SESSION_ID: ownId },
      routes: makeSessionRoutes([{ id: fromId, title: 'Peer', computerId: COMP_MAIN }]),
    });
    assertStateInTemp(ws.root, ['receive', body], e.deps);
    const existingReads = () => {
      const counts = countOutboxFileReads(e.fsCalls, ws.stateDir);
      return Object.fromEntries(existingIds.map((id) => [id, counts[id]]));
    };
    assert.equal(await runCli(['receive', body], e.deps), EXIT.UNPROVEN);
    assert.deepEqual(existingReads(), {
      [uid(501)]: 2,
      [uid(502)]: 2,
      [uid(503)]: 2,
    });
  });
});

test('takeHeldReports pre-check reuses ctx.outbox on both macOS and Windows and falls back to scanning when ctx.outbox is absent', async () => {
  const platforms = [
    ['win32', 'C:\\fake-home'],
    ['darwin', '/fake-home'],
  ];

  for (const [platform, home] of platforms) {
    const pm = pathMod(platform);
    const stateDir = pm.join(home, STATE_DIR_NAME);
    const evId = uid(505);
    let readdirCalls = 0;
    let readFileCalls = 0;
    const fakeFs = {
      readdir: async () => {
        readdirCalls += 1;
        return [`${evId}.json`];
      },
      readFile: async () => {
        readFileCalls += 1;
        return JSON.stringify({
          formatVersion: FORMAT_VERSION,
          eventId: evId,
          typ: 'MSG',
          state: 'OPEN',
          endState: null,
        });
      },
    };
    const deps = { fs: fakeFs, platform, env: {}, now: () => new Date(T0) };

    const fromCtx = await takeHeldReports({
      argv: [],
      dir: stateDir,
      outbox: [{ formatVersion: FORMAT_VERSION, eventId: evId, state: 'OPEN', endState: null }],
      deps,
    });
    assert.deepEqual(fromCtx, []);
    assert.equal(readdirCalls, 0, `${platform}: expected 0 readdir calls when ctx.outbox is present`);
    assert.equal(readFileCalls, 0, `${platform}: expected 0 readFile calls when ctx.outbox is present`);

    const fromScan = await takeHeldReports({
      argv: [],
      dir: stateDir,
      deps,
    });
    assert.deepEqual(fromScan, []);
    assert.equal(readdirCalls, 1, `${platform}: expected 1 readdir call when ctx.outbox is omitted`);
    assert.equal(readFileCalls, 1, `${platform}: expected 1 readFile call when ctx.outbox is omitted`);
  }
});

test('a report held before a command starts is printed once across consecutive commands and never duplicated if cleared before the lock', async () => {
  await withTempHome('wsr-reuse-held-once-', async (ws) => {
    const heldId = uid(510);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: heldId,
      projectId: '-',
      targetId: uid(2),
      targetName: 'HeldTarget',
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });

    const e1 = makeEnv(ws.home, { routes: {} });
    assertStateInTemp(ws.root, ['status'], e1.deps);
    assert.equal(await runCli(['status'], e1.deps), EXIT.FAIL);
    assert.equal(
      countLinesMatching(e1.out, (l) => l.includes(heldId) && l.includes('FAILED(OFFLINE)')),
      1,
      `first status must print held report once, got: ${JSON.stringify(e1.out)}`,
    );
    const saved = await readJson(filePath);
    assert.equal(Object.hasOwn(saved, 'reportPending'), false);

    const e2 = makeEnv(ws.home, { routes: {} });
    assertStateInTemp(ws.root, ['status'], e2.deps);
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(
      countLinesMatching(e2.out, (l) => l.includes(heldId) || l.includes('FAILED(OFFLINE)')),
      0,
      `second status must not repeat held report, got: ${JSON.stringify(e2.out)}`,
    );
  });

  // Held report cleared by another command between checkState and takeHeldReports lock: printed 0 times.
  await withTempHome('wsr-reuse-held-raced-clear-', async (ws) => {
    const heldId = uid(511);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: heldId,
      projectId: '-',
      targetId: uid(2),
      targetName: 'RacedTarget',
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });

    let cleared = false;
    const locksPath = normPath(path.join(ws.stateDir, 'locks'));
    const e = makeEnv(ws.home, {
      routes: {},
      fsOverrides: {
        lstat: async (orig, p, ...r) => {
          if (!cleared && normPath(p) === locksPath) {
            cleared = true;
            const cur = await readJson(filePath);
            const { reportPending: _drop, ...rest } = cur;
            await writeJson(filePath, rest);
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.root, ['status'], e.deps);
    assert.equal(await runCli(['status'], e.deps), EXIT.OK);
    assert.equal(cleared, true);
    assert.equal(
      countLinesMatching(e.out, (l) => l.includes(heldId) || l.includes('FAILED(OFFLINE)')),
      0,
    );
  });
});

test('a report written by a background tick between the first outbox read and the lock is not lost and appears at the latest in the next command, exactly once', async () => {
  // Case A: no held report in initial checkState; tick writes reportPending after checkState reads outbox.
  await withTempHome('wsr-reuse-tick-between-', async (ws) => {
    const evId = uid(520);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      targetId: uid(2),
      targetName: 'LateTickTarget',
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 5 * MIN).toISOString(),
      state: 'OPEN',
      endState: null,
    });

    let simulatedTick = false;
    const sessionsDir = normPath(path.join(ws.stateDir, 'sessions'));
    const e1 = makeEnv(ws.home, {
      routes: { [`GET ${msgsPath(uid(2))}`]: { status: 403, json: {} } },
      fsOverrides: {
        readdir: async (orig, p, ...r) => {
          if (!simulatedTick && normPath(p) === sessionsDir) {
            simulatedTick = true;
            const cur = await readJson(filePath);
            await writeJson(filePath, {
              ...cur,
              state: 'DONE',
              endState: 'UNVERIFIABLE',
              reportPending: true,
            });
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.root, ['status'], e1.deps);
    const code1 = await runCli(['status'], e1.deps);
    assert.equal(simulatedTick, true, 'simulated background tick must have fired');
    assert.equal(e1.calls.length, 0, 'command 1 must not redo history check after tick finalized event');

    const e2 = makeEnv(ws.home, {
      routes: { [`GET ${msgsPath(uid(2))}`]: { status: 403, json: {} } },
    });
    assertStateInTemp(ws.root, ['status'], e2.deps);
    const code2 = await runCli(['status'], e2.deps);

    const hits1 = countLinesMatching(e1.out, (l) => l.includes(evId) && l.includes('UNVERIFIABLE'));
    const hits2 = countLinesMatching(e2.out, (l) => l.includes(evId) && l.includes('UNVERIFIABLE'));
    assert.equal(hits1 + hits2, 1, `expected report once across cmd1+cmd2; cmd1=${JSON.stringify(e1.out)} cmd2=${JSON.stringify(e2.out)}`);
    assert.equal(hits1 === 1 ? code1 : code2, EXIT.UNPROVEN);
    assert.equal(hits1 === 1 ? code2 : code1, EXIT.OK);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);

    const e3 = makeEnv(ws.home, { routes: {} });
    assertStateInTemp(ws.root, ['status'], e3.deps);
    assert.equal(await runCli(['status'], e3.deps), EXIT.OK);
    assert.equal(countLinesMatching(e3.out, (l) => l.includes(evId)), 0);
  });

  // Case B: another held report already exists in checkState; tick writes a second held report before the lock.
  await withTempHome('wsr-reuse-tick-between-second-', async (ws) => {
    const preHeldId = uid(521);
    const raceId = uid(522);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: preHeldId,
      projectId: '-',
      targetId: uid(2),
      targetName: 'PreHeld',
      state: 'DONE',
      endState: 'FAILED(OFFLINE)',
      reportPending: true,
    });
    const { filePath: raceFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: raceId,
      projectId: '-',
      targetId: uid(3),
      targetName: 'RaceHeld',
      state: 'OPEN',
      endState: null,
    });

    let simulatedTick = false;
    const locksPath = normPath(path.join(ws.stateDir, 'locks'));
    const e1 = makeEnv(ws.home, {
      routes: {},
      fsOverrides: {
        lstat: async (orig, p, ...r) => {
          if (!simulatedTick && normPath(p) === locksPath) {
            simulatedTick = true;
            const cur = await readJson(raceFile);
            await writeJson(raceFile, {
              ...cur,
              state: 'DONE',
              endState: 'UNVERIFIABLE',
              reportPending: true,
            });
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.root, ['status'], e1.deps);
    assert.equal(await runCli(['status'], e1.deps), EXIT.UNPROVEN);
    assert.equal(simulatedTick, true);
    assert.equal(countLinesMatching(e1.out, (l) => l.includes(preHeldId) && l.includes('FAILED(OFFLINE)')), 1);
    assert.equal(countLinesMatching(e1.out, (l) => l.includes(raceId) && l.includes('UNVERIFIABLE')), 1);

    const e2 = makeEnv(ws.home, { routes: {} });
    assertStateInTemp(ws.root, ['status'], e2.deps);
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(countLinesMatching(e2.out, (l) => l.includes(preHeldId) || l.includes(raceId)), 0);
  });
});

test('uninstall prints a report that a background run writes after the first outbox read', async () => {
  await withTempHome('wsr-reuse-uninstall-between-', async (ws) => {
    const evId = uid(525);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      projectId: '-',
      targetId: uid(2),
      targetName: 'LateTickTarget',
      state: 'OPEN',
      endState: null,
    });

    let simulatedTick = false;
    const sessionsDir = normPath(path.join(ws.stateDir, 'sessions'));
    const e = makeEnv(ws.home, {
      routes: {},
      withFakeDroid: true,
      updateCheck: installedRouter(ws.home),
      fsOverrides: {
        readdir: async (orig, p, ...r) => {
          if (!simulatedTick && normPath(p) === sessionsDir) {
            simulatedTick = true;
            const cur = await readJson(filePath);
            await writeJson(filePath, { ...cur, state: 'DONE', endState: 'UNVERIFIABLE', reportPending: true });
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.root, ['uninstall'], e.deps);
    assert.equal(await runCli(['uninstall'], e.deps), EXIT.OK);
    assert.equal(simulatedTick, true);
    assert.equal(countLinesMatching(e.out, (l) => l.includes(evId) && l.includes('UNVERIFIABLE')), 1);
    assert.equal(e.execFileCalls.length, 1);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);
  });
});

test('closing project with an open outbox message reports FAILED(CLOSING) once with exit 1 on interactive command and not again on the next command', async () => {
  await withTempHome('wsr-reuse-close-interactive-', async (ws) => {
    const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      withRequest: false,
    });
    await writeJson(projFile, {
      ...proj,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0 - MIN).toISOString() },
    });
    const evId = uid(530);
    const openOtherId = uid(532);
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'Main',
      state: 'OPEN',
      endState: null,
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: openOtherId,
      projectId: '-',
      targetId: uid(22),
      targetName: 'FreePeer',
      createdAt: new Date(T0 - 10 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 10 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 50 * MIN).toISOString(),
      state: 'OPEN',
      endState: null,
    });

    const e1 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], e1.deps);
    assert.equal(await runCli(['status'], e1.deps), EXIT.FAIL);
    assert.equal(
      countLinesMatching(e1.out, (l) => l.includes(evId) && l.includes('FAILED(CLOSING)')),
      1,
      `interactive status must print FAILED(CLOSING) once, got: ${JSON.stringify(e1.out)}`,
    );
    assert.equal(countLinesMatching(e1.out, (l) => l.startsWith(`open ${openOtherId}`) && l.includes('"FreePeer"')), 1);
    const after1 = await readJson(filePath);
    assert.equal(after1.state, 'DONE');
    assert.equal(after1.endState, 'FAILED(CLOSING)');
    assert.equal(Object.hasOwn(after1, 'reportPending'), false);

    const e2 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], e2.deps);
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(countLinesMatching(e2.out, (l) => l.includes(evId) || l.includes('FAILED(CLOSING)')), 0);
    assert.equal(countLinesMatching(e2.out, (l) => l.startsWith(`open ${openOtherId}`) && l.includes('"FreePeer"')), 1);
  });

  // Also verify --json mode reports FAILED(CLOSING) on stderr, keeps stdout valid JSON, and exits 1.
  await withTempHome('wsr-reuse-close-json-', async (ws) => {
    const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      withRequest: false,
    });
    await writeJson(projFile, { ...proj, status: 'CLOSED', closedAt: new Date(T0 - MIN).toISOString() });
    const evId = uid(531);
    await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'Main',
      state: 'OPEN',
      endState: null,
    });

    const e1 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status', '--json'], e1.deps);
    assert.equal(await runCli(['status', '--json'], e1.deps), EXIT.FAIL);
    assert.deepEqual(JSON.parse(e1.out.join('\n')), { events: [] });
    assert.equal(
      countLinesMatching(e1.err, (l) => l.includes(evId) && l.includes('FAILED(CLOSING)')),
      1,
      `status --json must print FAILED(CLOSING) once on stderr, got: ${JSON.stringify(e1.err)}`,
    );
  });
});

test('partial write failure inside finalizeBlockedOutbox preserves and reports already-saved blocked failures', async () => {
  await withTempHome('wsr-reuse-close-partial-write-', async (ws) => {
    const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      withRequest: false,
    });
    await writeJson(projFile, { ...proj, status: 'CLOSED', closedAt: new Date(T0 - MIN).toISOString() });
    const ev1Id = uid(535);
    const ev2Id = uid(536);
    const { filePath: f1 } = await writeOutboxEntry(ws.stateDir, {
      eventId: ev1Id,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'MainOne',
      state: 'OPEN',
      endState: null,
    });
    const { filePath: f2 } = await writeOutboxEntry(ws.stateDir, {
      eventId: ev2Id,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'MainTwo',
      state: 'OPEN',
      endState: null,
    });

    let outboxRenames = 0;
    const outboxDir = normPath(path.join(ws.stateDir, 'outbox'));
    const eFail = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId },
      routes: {},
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
    assertStateInTemp(ws.root, ['status'], eFail.deps);
    assert.equal(await runCli(['status'], eFail.deps), EXIT.NOT_WRITABLE);
    assert.equal((await readJson(f1)).endState, 'FAILED(CLOSING)');
    assert.equal((await readJson(f2)).endState, null);
    assert.equal(
      countLinesMatching(eFail.out, (l) => l.includes(ev1Id) && l.includes('FAILED(CLOSING)')),
      1,
      `already-saved 1st candidate must be reported on partial write failure, got: ${JSON.stringify(eFail.out)}`,
    );
    assert.equal(countLinesMatching(eFail.out, (l) => l.includes(ev2Id)), 0);

    const eNext = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], eNext.deps);
    assert.equal(await runCli(['status'], eNext.deps), EXIT.FAIL);
    assert.equal(countLinesMatching(eNext.out, (l) => l.includes(ev1Id)), 0);
    assert.equal(countLinesMatching(eNext.out, (l) => l.includes(ev2Id) && l.includes('FAILED(CLOSING)')), 1);
  });
});

test('later error in runPreCommandMaintenance preserves and reports already-finalized blocked failures', async () => {
  await withTempHome('wsr-reuse-close-later-throw-', async (ws) => {
    const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      withRequest: false,
    });
    await writeJson(projFile, { ...proj, status: 'CLOSED', closedAt: new Date(T0 - MIN).toISOString() });
    const blockedId = uid(537);
    const retryId = uid(538);
    await writeOutboxEntry(ws.stateDir, {
      eventId: blockedId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'ClosedMain',
      state: 'OPEN',
      endState: null,
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: retryId,
      typ: 'MSG',
      projectId: '-',
      targetId: uid(9),
      targetName: 'FreePeer',
      createdAt: new Date(T0 - 20 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 20 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 40 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 15 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
      state: 'OPEN',
      endState: null,
    });

    const eFail = makeEnv(ws.home, { routes: {}, env: { FACTORY_API_KEY: '', FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.root, ['status'], eFail.deps);
    assert.equal(await runCli(['status'], eFail.deps), EXIT.FAIL);
    assert.match(eFail.err.join('\n'), /NO_KEY/);
    assert.equal(
      countLinesMatching(eFail.out, (l) => l.includes(blockedId) && l.includes('FAILED(CLOSING)')),
      1,
      `blocked failure finalized before NO_KEY must be reported via onReportPartial, got: ${JSON.stringify(eFail.out)}`,
    );

    const eNext = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId },
      routes: { [`POST ${msgsPath(uid(9))}`]: { status: 200, json: { ok: true } } },
    });
    assertStateInTemp(ws.root, ['status'], eNext.deps);
    assert.equal(await runCli(['status'], eNext.deps), EXIT.OK);
    assert.equal(countLinesMatching(eNext.out, (l) => l.includes(blockedId)), 0);
  });
});

test('runPreCommandMaintenance with holdReports true persists reportPending and does not double-report on success or partial write failure', async () => {
  await withTempHome('wsr-reuse-close-hold-true-', async (ws) => {
    const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      withRequest: false,
    });
    await writeJson(projFile, { ...proj, status: 'CLOSED', closedAt: new Date(T0 - MIN).toISOString() });
    const evId = uid(539);
    const { ev, filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'Main',
      state: 'OPEN',
      endState: null,
    });

    const eHold = makeEnv(ws.home, { routes: {} });
    const immediateReports = [];
    const exit = await runPreCommandMaintenance({
      argv: [],
      dir: ws.stateDir,
      outbox: [ev],
      holdReports: true,
      deps: {
        ...eHold.deps,
        processDue: async () => [],
        processDueSlots: async () => [],
      },
    }, {
      cmd: 'status',
      ownId: '',
      parsed: null,
      onReport: (r) => immediateReports.push(r),
      onHint: () => {},
      onReportPartial: () => {},
      onFlushRest: () => {},
    });
    assert.equal(exit, 0);
    assert.deepEqual(immediateReports, []);
    const heldDisk = await readJson(filePath);
    assert.equal(heldDisk.endState, 'FAILED(CLOSING)');
    assert.equal(heldDisk.reportPending, true);

    const e1 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], e1.deps);
    assert.equal(await runCli(['status'], e1.deps), EXIT.FAIL);
    assert.equal(countLinesMatching(e1.out, (l) => l.includes(evId) && l.includes('FAILED(CLOSING)')), 1);

    const e2 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], e2.deps);
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(countLinesMatching(e2.out, (l) => l.includes(evId)), 0);
  });

  // Partial write failure with holdReports: true must not surface saved reportPending entry via onReportPartial.
  await withTempHome('wsr-reuse-close-hold-partial-', async (ws) => {
    const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      withRequest: false,
    });
    await writeJson(projFile, { ...proj, status: 'CLOSED', closedAt: new Date(T0 - MIN).toISOString() });
    const { ev: ev1 } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(541),
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'MainOne',
      state: 'OPEN',
      endState: null,
    });
    const { ev: ev2 } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(542),
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'MainTwo',
      state: 'OPEN',
      endState: null,
    });

    let outboxRenames = 0;
    const outboxDir = normPath(path.join(ws.stateDir, 'outbox'));
    const eHold = makeEnv(ws.home, {
      routes: {},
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
    const partialItems = [];
    await assert.rejects(() => runPreCommandMaintenance({
      argv: [],
      dir: ws.stateDir,
      outbox: [ev1, ev2],
      holdReports: true,
      deps: { ...eHold.deps, processDue: async () => [], processDueSlots: async () => [] },
    }, {
      cmd: 'status',
      ownId: '',
      parsed: null,
      onReport: () => {},
      onHint: () => {},
      onReportPartial: (items) => partialItems.push(...items),
      onFlushRest: () => {},
    }));
    assert.deepEqual(partialItems, []);

    const eNext = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], eNext.deps);
    assert.equal(await runCli(['status'], eNext.deps), EXIT.FAIL);
    assert.equal(countLinesMatching(eNext.out, (l) => l.includes(uid(541)) && l.includes('FAILED(CLOSING)')), 1);
    assert.equal(countLinesMatching(eNext.out, (l) => l.includes(uid(542)) && l.includes('FAILED(CLOSING)')), 1);
  });
});

test('background tick followed by status reports a closing-project failure once with exit 1', async () => {
  await withTempHome('wsr-reuse-close-tick-first-', async (ws) => {
    const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      withRequest: false,
    });
    await writeJson(projFile, {
      ...proj,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0 - MIN).toISOString() },
    });
    const evId = uid(540);
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: evId,
      typ: 'QUESTION',
      projectId: projId,
      from: childId,
      targetId: mainId,
      targetName: 'Main',
      state: 'OPEN',
      endState: null,
    });

    const eTick = makeEnv(ws.home, { routes: {} });
    assertStateInTemp(ws.root, ['tick'], eTick.deps);
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.deepEqual(eTick.out, []);
    assert.deepEqual(eTick.err, []);
    const afterTick = await readJson(filePath);
    assert.equal(afterTick.endState, 'FAILED(CLOSING)');
    assert.equal(afterTick.reportPending, true);

    const e1 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], e1.deps);
    assert.equal(await runCli(['status'], e1.deps), EXIT.FAIL);
    assert.equal(countLinesMatching(e1.out, (l) => l.includes(evId) && l.includes('FAILED(CLOSING)')), 1);
    assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);

    const e2 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
    assertStateInTemp(ws.root, ['status'], e2.deps);
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(countLinesMatching(e2.out, (l) => l.includes(evId)), 0);
  });
});

test('project blocked between finalizeBlockedOutbox and processDue reports FAILED(CLOSING) once with exit 1 on interactive command', async () => {
  for (const [idx, dc] of DUE_RACE_CASES.entries()) {
    await withTempHome(`wsr-reuse-race-cmd-${idx}-`, async (ws) => {
      const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
        stateDir: ws.stateDir,
        withRequest: false,
      });
      const evId = uid(550 + idx);
      const { filePath } = await writeOutboxEntry(ws.stateDir, dc.makeOpts(projId, mainId, childId, evId));
      // Another command handles these three between the choice and the lock.
      const at = new Date(T0).toISOString(), attempt = (k) => ({ k, at, endpoint: 'messages', class: 'not_sent', status: 429, errno: null });
      const raced = [];
      for (const [i, [pid, chosen, change]] of [
        ['-', {}, { attempts: [attempt(1), attempt(2)] }],
        ['-', { state: 'PLANNED', catchUp: true, attempts: [], firstAttemptAt: null, deadlineAt: null }, { state: 'OPEN', attempts: [attempt(1)], firstAttemptAt: at }],
        ['not-a-project', {}, { state: 'DONE', endState: 'CONFIRMED' }],
      ].entries()) {
        const { ev, filePath: file } = await writeOutboxEntry(ws.stateDir, DUE_RACE_CASES[0].makeOpts(pid, mainId, childId, uid(570 + i)));
        await writeJson(file, { ...ev, ...chosen });
        raced.push([file, { ...ev, ...chosen, ...change }]);
      }

      let closedInRace = false;
      const locksPath = normPath(path.join(ws.stateDir, 'locks'));
      const e1 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId },
        routes: { '*': { status: 200, json: { ok: true } } },
        fsOverrides: {
          lstat: async (orig, p, ...r) => {
            if (!closedInRace && normPath(p) === locksPath) {
              closedInRace = true;
              await writeJson(projFile, { ...proj, status: 'CLOSED', closedAt: new Date(T0).toISOString() });
              for (const [file, after] of raced) await writeJson(file, after);
            }
            return orig(p, ...r);
          },
        },
      });
      assertStateInTemp(ws.root, ['status'], e1.deps);
      assert.equal(await runCli(['status'], e1.deps), EXIT.FAIL, `${dc.name}: interactive race must exit 1`);
      assert.equal(closedInRace, true, `${dc.name}: race hook must have triggered`);
      assert.equal(e1.calls.length, 0, `${dc.name}: blocked entry must not make REST calls`);
      for (const [file, after] of raced) assert.deepEqual(await readJson(file), after);
      assert.equal(
        countLinesMatching(e1.out, (l) => l.includes(evId) && l.includes('FAILED(CLOSING)')),
        1,
        `${dc.name}: interactive race must print FAILED(CLOSING) once, got: ${JSON.stringify(e1.out)}`,
      );
      const saved = await readJson(filePath);
      assert.equal(saved.endState, 'FAILED(CLOSING)');
      assert.equal(Object.hasOwn(saved, 'reportPending'), false);

      const e2 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
      assertStateInTemp(ws.root, ['status'], e2.deps);
      assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
      assert.equal(countLinesMatching(e2.out, (l) => l.includes(evId)), 0);
    });
  }
});

test('project blocked between finalizeBlockedOutbox and processDue holds reportPending in tick and prints once with exit 1 on next command', async () => {
  for (const [idx, dc] of DUE_RACE_CASES.entries()) {
    await withTempHome(`wsr-reuse-race-tick-${idx}-`, async (ws) => {
      const { proj, projFile, projId, mainId, childId } = await createActiveProjectWithSeat({
        stateDir: ws.stateDir,
        withRequest: false,
      });
      const evId = uid(560 + idx);
      const { filePath } = await writeOutboxEntry(ws.stateDir, dc.makeOpts(projId, mainId, childId, evId));

      let closedInRace = false;
      const locksPath = normPath(path.join(ws.stateDir, 'locks'));
      const eTick = makeEnv(ws.home, {
        routes: { '*': { status: 200, json: { ok: true } } },
        fsOverrides: {
          lstat: async (orig, p, ...r) => {
            if (!closedInRace && normPath(p) === locksPath) {
              closedInRace = true;
              await writeJson(projFile, { ...proj, status: 'CLOSED', closedAt: new Date(T0).toISOString() });
            }
            return orig(p, ...r);
          },
        },
      });
      assertStateInTemp(ws.root, ['tick'], eTick.deps);
      const tickCode = await runCli(['tick'], eTick.deps);
      assert.equal(closedInRace, true, `${dc.name}: tick race hook must have triggered`);
      assert.equal(eTick.calls.length, 0, `${dc.name}: tick must not make REST calls for blocked entry`);
      assert.deepEqual(eTick.out, []);
      assert.deepEqual(eTick.err, []);
      assert.equal(tickCode, EXIT.FAIL, `${dc.name}: tick finishBlocked should return report exit 1 like finish`);
      const afterTick = await readJson(filePath);
      assert.equal(afterTick.endState, 'FAILED(CLOSING)');
      assert.equal(afterTick.reportPending, true, `${dc.name}: tick finishBlocked must persist reportPending: true`);

      const e1 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
      assertStateInTemp(ws.root, ['status'], e1.deps);
      assert.equal(await runCli(['status'], e1.deps), EXIT.FAIL);
      assert.equal(
        countLinesMatching(e1.out, (l) => l.includes(evId) && l.includes('FAILED(CLOSING)')),
        1,
        `${dc.name}: status after tick race must print FAILED(CLOSING) once, got: ${JSON.stringify(e1.out)}`,
      );
      assert.equal(Object.hasOwn(await readJson(filePath), 'reportPending'), false);

      const e2 = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: childId }, routes: {} });
      assertStateInTemp(ws.root, ['status'], e2.deps);
      assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
      assert.equal(countLinesMatching(e2.out, (l) => l.includes(evId)), 0);
    });
  }
});

test('messages that did not fail are reported as before (CONFIRMED, PROVEN_IN_HISTORY, and open events)', async () => {
  await withTempHome('wsr-reuse-non-failing-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });

    const heldConfirmedId = uid(570);
    const provenId = uid(571);
    const openId = uid(572);

    await writeOutboxEntry(ws.stateDir, {
      eventId: heldConfirmedId,
      projectId: '-',
      targetId: uid(20),
      targetName: 'ConfirmedPeer',
      state: 'DONE',
      endState: 'CONFIRMED',
      reportPending: true,
    });
    const { ev: provenEv } = await writeOutboxEntry(ws.stateDir, {
      eventId: provenId,
      projectId: '-',
      targetId: uid(21),
      targetName: 'HistoryPeer',
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 5 * MIN).toISOString(),
      state: 'OPEN',
      endState: null,
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: openId,
      projectId: '-',
      targetId: uid(22),
      targetName: 'OpenPeer',
      createdAt: new Date(T0 - 10 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 10 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 50 * MIN).toISOString(),
      state: 'OPEN',
      endState: null,
    });

    const routes = {
      [`GET ${msgsPath(uid(21))}?role=user&limit=50`]: {
        status: 200,
        json: { messages: [{ role: 'user', text: `${provenEv.header}\n\nbody` }] },
      },
    };
    const e1 = makeEnv(ws.home, { routes });
    assertStateInTemp(ws.root, ['status'], e1.deps);
    assert.equal(await runCli(['status'], e1.deps), EXIT.UNPROVEN);
    assert.equal(countLinesMatching(e1.out, (l) => l.includes(heldConfirmedId) && l.includes('CONFIRMED')), 1);
    assert.equal(countLinesMatching(e1.out, (l) => l.includes(provenId) && l.includes('PROVEN_IN_HISTORY (without processing confirmation)')), 1);
    assert.equal(countLinesMatching(e1.out, (l) => l.startsWith(`open ${openId}`) && l.includes('"OpenPeer"')), 1);

    const e2 = makeEnv(ws.home, { routes });
    assertStateInTemp(ws.root, ['status'], e2.deps);
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(countLinesMatching(e2.out, (l) => l.includes(heldConfirmedId) || l.includes(provenId)), 0);
    assert.equal(countLinesMatching(e2.out, (l) => l.startsWith(`open ${openId}`) && l.includes('"OpenPeer"')), 1);
  });
});
