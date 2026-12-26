import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION } from '../workstream-router/bin/state.mjs';
import {
  CASE_MS, COMP_MAIN, T0, assertStateInTemp, makeEnv, makeSessionRoutes,
  msgsPath, readJson, snapshotDir, stateDirWriteCalls, uid, withTempHome,
  writeFormat, writeJson, writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';

test('S1: exported FORMAT_VERSION equals 8', () => {
  assert.equal(FORMAT_VERSION, 8);
});

test('S4: fresh home writes config, project, session and outbox files with formatVersion 8', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-v8-s4-', async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(1);
    const childId = uid(2);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'FreshProj', computerId: COMP_MAIN },
      { id: childId, title: 'Child', computerId: COMP_MAIN },
    ]);

    const eStart = makeEnv(ws.home, { routes, clock, uuidStart: 100, env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(ws.home, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    const sendFile = path.join(ws.workDir, 's4-send.txt');
    await fsp.writeFile(sendFile, 'hello from fresh home\n', 'utf8');
    const eSend = makeEnv(ws.home, { routes, clock, uuidStart: 200, env: { FACTORY_SESSION_ID: mainId } });
    const sendArgv = ['send', childId, '--file', sendFile];
    assertStateInTemp(ws.home, sendArgv, eSend.deps);
    assert.equal(await runCli(sendArgv, eSend.deps), EXIT.PENDING, JSON.stringify(eSend.err));
    const sentPost = eSend.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(sentPost, 'expected POST to child session');

    const recvFile = path.join(ws.workDir, 's4-recv.txt');
    await fsp.writeFile(recvFile, sentPost.body.text, 'utf8');
    const eRecv = makeEnv(ws.home, { routes, clock, uuidStart: 300, env: { FACTORY_SESSION_ID: childId } });
    const recvArgv = ['receive', '--file', recvFile];
    assertStateInTemp(ws.home, recvArgv, eRecv.deps);
    assert.equal(await runCli(recvArgv, eRecv.deps), EXIT.OK, JSON.stringify(eRecv.err));

    const cfg = await readJson(path.join(ws.stateDir, 'config.json'));
    assert.equal(cfg.formatVersion, 8, 'config.json must have formatVersion 8');

    const projDir = path.join(ws.stateDir, 'projects');
    const projFiles = (await fsp.readdir(projDir)).filter((n) => n.endsWith('.json')).sort();
    assert.equal(projFiles.length, 1, `expected 1 project file, found ${JSON.stringify(projFiles)}`);
    const proj = await readJson(path.join(projDir, projFiles[0]));
    assert.equal(proj.formatVersion, 8, 'projects/*.json must have formatVersion 8');

    const sessDir = path.join(ws.stateDir, 'sessions');
    const sessFiles = (await fsp.readdir(sessDir)).filter((n) => n.endsWith('.json')).sort();
    assert.equal(sessFiles.length, 1, `expected 1 session file, found ${JSON.stringify(sessFiles)}`);
    const sess = await readJson(path.join(sessDir, sessFiles[0]));
    assert.equal(sess.formatVersion, 8, 'sessions/*.json must have formatVersion 8');

    const outboxDir = path.join(ws.stateDir, 'outbox');
    const outboxFiles = (await fsp.readdir(outboxDir)).filter((n) => n.endsWith('.json')).sort();
    assert.equal(outboxFiles.length, 1, `expected 1 outbox file, found ${JSON.stringify(outboxFiles)}`);
    const outbox = await readJson(path.join(outboxDir, outboxFiles[0]));
    assert.equal(outbox.formatVersion, 8, 'outbox/*.json must have formatVersion 8');
  });
});

test('C2 (control): invalid formatVersion 1, "8", 8.5, 9 and missing exit 5 on status', { timeout: CASE_MS }, async () => {
  const cases = [
    { label: 'v1', obj: { formatVersion: 1, stateDirId: uid(901) } },
    { label: 'str8', obj: { formatVersion: '8', stateDirId: uid(901) } },
    { label: 'float8.5', obj: { formatVersion: 8.5, stateDirId: uid(901) } },
    { label: 'v9', obj: { formatVersion: 9, stateDirId: uid(901) } },
    { label: 'missing', obj: { stateDirId: uid(901) } },
  ];
  for (const { label, obj } of cases) {
    await withTempHome(`wsr-v8-c2-${label}-`, async (ws) => {
      await writeJson(path.join(ws.stateDir, 'format.json'), obj);
      const before = await snapshotDir(ws.stateDir);

      const e = makeEnv(ws.home);
      assertStateInTemp(ws.home, ['status'], e.deps);
      const code = await runCli(['status'], e.deps);

      assert.equal(code, EXIT.VERSION, `${label}: expected exit 5, got ${code}`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 fetch calls`);
      assert.deepEqual(stateDirWriteCalls(e.fsCalls, ws.stateDir), [], `${label}: expected 0 state-dir writes`);
      assert.deepEqual(await snapshotDir(ws.stateDir), before, `${label}: state dir must stay byte-identical`);
    });
  }
});

test('C3 (control): mismatched formatVersion in config, projects, sessions or outbox exits 5 on status', { timeout: CASE_MS }, async () => {
  const prevVersion = FORMAT_VERSION - 1;
  const cases = [
    {
      label: 'config',
      writeExtra: (ws) => writeJson(path.join(ws.stateDir, 'config.json'), {
        formatVersion: prevVersion,
        hostComputerId: COMP_MAIN,
      }),
    },
    {
      label: 'projects',
      writeExtra: (ws) => writeJson(path.join(ws.stateDir, 'projects', `${uid(10)}.json`), {
        formatVersion: prevVersion,
        projectId: uid(10),
        name: 'MismatchProj',
        status: 'ACTIVE',
        stateHost: COMP_MAIN,
        stateDirId: uid(900),
        main: { roleId: uid(11), sessionId: uid(1) },
        slots: [],
        questions: [],
        ledger: {},
      }),
    },
    {
      label: 'sessions',
      writeExtra: (ws) => writeJson(path.join(ws.stateDir, 'sessions', `${uid(2)}.json`), {
        formatVersion: prevVersion,
        membership: null,
        ledger: {},
      }),
    },
    {
      label: 'outbox',
      writeExtra: (ws) => writeOutboxEntry(ws.stateDir, {
        eventId: uid(20),
        formatVersion: prevVersion,
        targetId: uid(2),
      }),
    },
  ];

  for (const { label, writeExtra } of cases) {
    await withTempHome(`wsr-v8-c3-${label}-`, async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      await writeExtra(ws);
      const before = await snapshotDir(ws.stateDir);

      const e = makeEnv(ws.home);
      assertStateInTemp(ws.home, ['status'], e.deps);
      const code = await runCli(['status'], e.deps);

      assert.equal(code, EXIT.VERSION, `${label}: expected exit 5, got ${code}; err=${JSON.stringify(e.err)}`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 fetch calls`);
      assert.deepEqual(stateDirWriteCalls(e.fsCalls, ws.stateDir), [], `${label}: expected 0 state-dir writes`);
      assert.deepEqual(await snapshotDir(ws.stateDir), before, `${label}: state dir must stay byte-identical`);
    });
  }
});
