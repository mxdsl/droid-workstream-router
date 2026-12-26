import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { CODE_VERSION, FORMAT_VERSION } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply } from '../workstream-router/bin/delivery.mjs';
import {
  CASE_MS, COMP_MAIN, DAY, IS_WIN, MIN, T0, assertStateInTemp,
  createActiveProjectWithSeat, createDirLink, exists, makeD1Record, makeEnv,
  makeMainD1Record, makeSessionRoutes, msgsPath, readJson, sameCanonicalPath,
  setMtime, setupUpdateCheckFixture, snapshotDir, tryCreateFileLink, uid,
  withLinkedParentTempHome, withTempHome, writeFormat, writeJson, writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';

const okPost = (id) => ({ [`POST ${msgsPath(id)}`]: { status: 200, json: { ok: true } } });

// ===========================================================================
// O2 & O3: wsr messages folder command and safety checks
// ===========================================================================

test('O2 wsr messages prints path line, creates messages/ and format 8 on fresh install, zero fetch', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-o2-fresh-', async (ws) => {
    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.out, [ws.messagesDir]);
    assert.deepEqual(e.err, []);
    assert.equal(e.calls.length, 0);

    const st = await fsp.lstat(ws.messagesDir);
    assert.equal(st.isDirectory(), true);
    assert.equal(st.isSymbolicLink(), false);
    if (!IS_WIN) assert.equal(st.mode & 0o777, 0o700);

    const fmt = await readJson(path.join(ws.stateDir, 'format.json'));
    assert.equal(fmt.formatVersion, FORMAT_VERSION);
  });

  // Also creates messages/ when format 8 state dir already exists without messages/
  await withTempHome('wsr-o2-existing-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    assert.equal(exists(ws.messagesDir), false);
    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.out, [ws.messagesDir]);
    assert.equal(exists(ws.messagesDir), true);
    assert.equal(e.calls.length, 0);
  });
});

test('O2 wsr messages --json prints exact JSON object with messagesDir and zero fetch', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-o2-json-', async (ws) => {
    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages', '--json'], e.deps);
    const code = await runCli(['messages', '--json'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.out.length, 1);
    assert.deepEqual(JSON.parse(e.out[0]), { messagesDir: ws.messagesDir });
    assert.deepEqual(e.err, []);
    assert.equal(e.calls.length, 0);
    assert.equal(exists(ws.messagesDir), true);
  });
});

test('O2 wsr messages --dry and --dry --json print the same output but create nothing and do not sweep', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-o2-dry-text-', async (ws) => {
    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages', '--dry'], e.deps);
    const code = await runCli(['messages', '--dry'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.out, [ws.messagesDir]);
    assert.equal(exists(ws.stateDir), false);
    assert.equal(e.calls.length, 0);
  });

  await withTempHome('wsr-o2-dry-json-', async (ws) => {
    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages', '--dry', '--json'], e.deps);
    const code = await runCli(['messages', '--dry', '--json'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.out.length, 1);
    assert.deepEqual(JSON.parse(e.out[0]), { messagesDir: ws.messagesDir });
    assert.equal(exists(ws.stateDir), false);
    assert.equal(e.calls.length, 0);
  });

  await withTempHome('wsr-o2-dry-nosweep-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldFile = path.join(ws.messagesDir, 'old.txt');
    await fsp.writeFile(oldFile, 'stale\n', 'utf8');
    await setMtime(oldFile, T0 - 8 * DAY);

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages', '--dry'], e.deps);
    const code = await runCli(['messages', '--dry'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.out, [ws.messagesDir]);
    assert.equal(exists(oldFile), true, '--dry must not sweep old files');

    const eJson = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages', '--dry', '--json'], eJson.deps);
    const codeJson = await runCli(['messages', '--dry', '--json'], eJson.deps);

    assert.equal(codeJson, EXIT.OK, JSON.stringify(eJson.err));
    assert.equal(eJson.out.length, 1);
    assert.deepEqual(JSON.parse(eJson.out[0]), { messagesDir: ws.messagesDir });
    assert.equal(exists(oldFile), true, '--dry --json must not sweep old files');
  });
});

test('O2 wsr messages with due outbox event and update notice prints single line, zero fetch, event byte-identical', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-o2-due-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION, { omitCodeVersion: true });
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(510),
      hasProjectId: true,
      projectId: '-',
      targetId: uid(2),
      createdAt: new Date(T0 - 20 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 20 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 40 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 20 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    });
    const beforeBytes = await fsp.readFile(filePath);

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.out, [ws.messagesDir]);
    assert.deepEqual(e.err, [], 'wsr messages must branch before update/version notice');
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(filePath), beforeBytes, 'due outbox file must stay byte-identical');
  });
});

test('O3 unsafe messages folder (file, real junction/symlink, FS lstat link, realpath mismatch) exits 7 with UNSAFE_MESSAGES_DIR', { timeout: CASE_MS }, async () => {
  // 1) messages is a regular file
  await withTempHome('wsr-o3-file-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.writeFile(ws.messagesDir, 'not a folder\n', 'utf8');

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(code, EXIT.REJECTED);
    assert.deepEqual(e.out, []);
    assert.equal(e.err[0]?.startsWith('UNSAFE_MESSAGES_DIR'), true, JSON.stringify(e.err));
  });

  // 2) messages is a real directory junction (win32) or directory symlink (POSIX)
  await withTempHome('wsr-o3-dirlink-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await createDirLink(ws.outsideDir, ws.messagesDir);

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(code, EXIT.REJECTED);
    assert.deepEqual(e.out, []);
    assert.equal(e.err[0]?.startsWith('UNSAFE_MESSAGES_DIR'), true, JSON.stringify(e.err));
  });

  // 3) Platform-independent FS seam: lstat reports isSymbolicLink() === true
  await withTempHome('wsr-o3-lstat-seam-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });

    const e = makeEnv(ws.home, {
      fsOverrides: {
        lstat: async (orig, p, ...r) => {
          const st = await orig(p, ...r);
          if (sameCanonicalPath(p, ws.messagesDir)) {
            return {
              ...st,
              isDirectory: () => false,
              isFile: () => false,
              isSymbolicLink: () => true,
            };
          }
          return st;
        },
      },
    });
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(code, EXIT.REJECTED);
    assert.deepEqual(e.out, []);
    assert.equal(e.err[0]?.startsWith('UNSAFE_MESSAGES_DIR'), true, JSON.stringify(e.err));
  });

  // 4) Platform-independent FS seam: realpath(messages) differs from join(realpath(stateDir), 'messages')
  await withTempHome('wsr-o3-realpath-seam-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });

    const e = makeEnv(ws.home, {
      fsOverrides: {
        realpath: async (orig, p, ...r) => {
          if (sameCanonicalPath(p, ws.messagesDir)) return path.join(ws.outsideDir, 'messages');
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(code, EXIT.REJECTED);
    assert.deepEqual(e.out, []);
    assert.equal(e.err[0]?.startsWith('UNSAFE_MESSAGES_DIR'), true, JSON.stringify(e.err));
  });
});

test('O3 unsafe messages folder silently disables deletion and sweep in other commands (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-o3-nosweep-link-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await createDirLink(ws.outsideDir, ws.messagesDir);
    const oldOutside = path.join(ws.outsideDir, 'old.txt');
    const inOutside = path.join(ws.outsideDir, 'in.txt');
    await fsp.writeFile(oldOutside, 'do not sweep\n', 'utf8');
    await fsp.writeFile(inOutside, 'do not delete\n', 'utf8');
    await setMtime(oldOutside, T0 - 8 * DAY);

    // Writing status (expired 0-attempt event) must NOT fail with 7 and must NOT sweep
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(520),
      hasProjectId: true,
      projectId: '-',
      targetId: uid(2),
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: null,
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      attempts: [],
    });
    const eStatus = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['status'], eStatus.deps);
    const stCode = await runCli(['status'], eStatus.deps);
    assert.equal(stCode, EXIT.FAIL);
    assert.equal(exists(oldOutside), true);

    // send --file via junction must succeed (exit 3) and NOT delete in.txt
    const targetId = uid(2);
    const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);
    const eSend = makeEnv(ws.home, { routes });
    const argv = ['send', targetId, '--file', path.join(ws.messagesDir, 'in.txt')];
    assertStateInTemp(ws.home, argv, eSend.deps);
    const sendCode = await runCli(argv, eSend.deps);
    assert.equal(sendCode, EXIT.PENDING);
    assert.equal(exists(inOutside), true);
  });

  // Also test realpath mismatch via FS seam
  await withTempHome('wsr-o3-nosweep-rp-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldFile = path.join(ws.messagesDir, 'old.txt');
    const inFile = path.join(ws.messagesDir, 'in.txt');
    await fsp.writeFile(oldFile, 'keep\n', 'utf8');
    await fsp.writeFile(inFile, 'keep me\n', 'utf8');
    await setMtime(oldFile, T0 - 8 * DAY);

    const fsOverrides = {
      realpath: async (orig, p, ...r) => (
        sameCanonicalPath(p, ws.messagesDir) ? path.join(ws.outsideDir, 'messages') : orig(p, ...r)
      ),
    };
    const targetId = uid(2);
    const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);
    const eSend = makeEnv(ws.home, { routes, fsOverrides });
    const argv = ['send', targetId, '--file', inFile];
    assertStateInTemp(ws.home, argv, eSend.deps);
    assert.equal(await runCli(argv, eSend.deps), EXIT.PENDING);
    assert.equal(exists(inFile), true);
    assert.equal(exists(oldFile), true);
  });
});

// ===========================================================================
// L1..L5: Consumed message file deletion, faults, and FILE_MISSING
// ===========================================================================

test('L1 send --file deletes input file directly in messages/ (HTTP 200 and HTTP 429, exit 3)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l1-send-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const targetId = uid(2);

    const f200 = path.join(ws.messagesDir, 'send-200.txt');
    await fsp.writeFile(f200, 'hello 200\n', 'utf8');
    const e200 = makeEnv(ws.home, {
      routes: makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]),
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', f200], e200.deps);
    assert.equal(await runCli(['send', targetId, '--file', f200], e200.deps), EXIT.PENDING);
    assert.equal(exists(f200), false, 'input file in messages/ must be deleted after send (HTTP 200, exit 3)');

    const f429 = path.join(ws.messagesDir, 'send-429.txt');
    await fsp.writeFile(f429, 'hello 429\n', 'utf8');
    const e429 = makeEnv(ws.home, {
      routes: makeSessionRoutes(
        [{ id: targetId, title: 'Target', computerId: COMP_MAIN }],
        { [`POST ${msgsPath(targetId)}`]: { status: 429, json: { error: 'rate limit' } } },
      ),
      uuidStart: 200,
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', f429], e429.deps);
    assert.equal(await runCli(['send', targetId, '--file', f429], e429.deps), EXIT.PENDING);
    assert.equal(exists(f429), false, 'input file in messages/ must be deleted after send (HTTP 429 queued, exit 3)');
  });
});

test('L1 linked-parent HOME: send --file deletes input file directly in messages/ through a linked parent', { timeout: CASE_MS }, async () => {
  await withLinkedParentTempHome('wsr-l1-linked-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const targetId = uid(2);
    const msgFile = path.join(ws.messagesDir, 'linked-send.txt');
    const realMsgFile = path.join(ws.realMessagesDir, 'linked-send.txt');
    await fsp.writeFile(msgFile, 'hello through linked home\n', 'utf8');

    const e = makeEnv(ws.home, {
      routes: makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]),
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', msgFile], e.deps);
    assert.equal(await runCli(['send', targetId, '--file', msgFile], e.deps), EXIT.PENDING);
    assert.equal(exists(realMsgFile), false, 'spec-correct deletion must work when HOME lives below a linked parent');
    assert.equal(exists(msgFile), false);
  });
});

test('L1 win32 case-insensitive path to file directly in messages/ is deleted after send', {
  timeout: CASE_MS,
  skip: !IS_WIN ? 'win32 case-insensitive path test' : false,
}, async () => {
  await withTempHome('wsr-l1-case-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const realFile = path.join(ws.messagesDir, 'MixedCase.txt');
    await fsp.writeFile(realFile, 'case test\n', 'utf8');

    const altCasePath = path.join(ws.messagesDir.toUpperCase(), 'mixedcase.TXT');
    const targetId = uid(2);
    const e = makeEnv(ws.home, {
      routes: makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]),
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', altCasePath], e.deps);
    assert.equal(await runCli(['send', targetId, '--file', altCasePath], e.deps), EXIT.PENDING);
    assert.equal(exists(realFile), false, 'file in messages/ must be deleted even when passed with different letter case on win32');
  });
});

test('L1 files outside messages/, in a subfolder of messages/, and FS-seam link in messages/ are kept (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l1-kept-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(path.join(ws.messagesDir, 'sub'), { recursive: true });
    const targetId = uid(2);
    const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);

    const outsideFile = path.join(ws.workDir, 'out.txt');
    const subFile = path.join(ws.messagesDir, 'sub', 'nested.txt');
    const seamLinkFile = path.join(ws.messagesDir, 'seam-link.txt');
    await fsp.writeFile(outsideFile, 'outside\n', 'utf8');
    await fsp.writeFile(subFile, 'nested\n', 'utf8');
    await fsp.writeFile(seamLinkFile, 'pretend symlink\n', 'utf8');

    const e1 = makeEnv(ws.home, { routes, uuidStart: 100 });
    assertStateInTemp(ws.home, ['send', targetId, '--file', outsideFile], e1.deps);
    assert.equal(await runCli(['send', targetId, '--file', outsideFile], e1.deps), EXIT.PENDING);
    assert.equal(exists(outsideFile), true);

    const e2 = makeEnv(ws.home, { routes, uuidStart: 200 });
    assertStateInTemp(ws.home, ['send', targetId, '--file', subFile], e2.deps);
    assert.equal(await runCli(['send', targetId, '--file', subFile], e2.deps), EXIT.PENDING);
    assert.equal(exists(subFile), true);

    const e3 = makeEnv(ws.home, {
      routes,
      uuidStart: 300,
      fsOverrides: {
        lstat: async (orig, p, ...r) => {
          const st = await orig(p, ...r);
          if (sameCanonicalPath(p, seamLinkFile)) {
            return { ...st, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true };
          }
          return st;
        },
      },
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', seamLinkFile], e3.deps);
    assert.equal(await runCli(['send', targetId, '--file', seamLinkFile], e3.deps), EXIT.PENDING);
    assert.equal(exists(seamLinkFile), true);
  });
});

test('L1 real file symlink in messages/ and its target are kept (control)', { timeout: CASE_MS }, async (t) => {
  await withTempHome('wsr-l1-symlink-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const targetFile = path.join(ws.outsideDir, 'real-target.txt');
    const linkFile = path.join(ws.messagesDir, 'real-link.txt');
    await fsp.writeFile(targetFile, 'linked message\n', 'utf8');
    const linkRes = await tryCreateFileLink(targetFile, linkFile);
    if (!linkRes.ok) {
      t.skip(linkRes.reason);
      return;
    }

    const targetId = uid(2);
    const e = makeEnv(ws.home, {
      routes: makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]),
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', linkFile], e.deps);
    assert.equal(await runCli(['send', targetId, '--file', linkFile], e.deps), EXIT.PENDING);
    assert.equal(exists(linkFile), true, 'symlink in messages/ must be kept');
    assert.equal(exists(targetFile), true, 'symlink target must be kept');
  });
});

test('L2 receive --file deletes consumed branches (MSG, duplicate, known-ref ACK/NACK, CHECK, QUESTION, HANDOFF_OK, slot reply)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-recv-del-', async (ws) => {
    const mainId = uid(1), childId = uid(2), succId = uid(3);
    const projId = uid(10), mainRoleId = uid(11), seatRoleId = uid(12), handoffId = uid(13);
    const assignEvId = uid(14), dataEvId = uid(15);

    const assignMsg = buildMessage({
      typ: 'WORK', eventId: assignEvId, projectId: projId, from: mainId, target: childId,
      roleId: seatRoleId, name: 'DemoProj', text: 'do work',
    });
    const d1 = makeD1Record();
    const d2 = {
      ...d1,
      handoff_id: handoffId, seq: 1, project: projId, role: seatRoleId,
      predecessor: childId, successor: succId, open_questions: [],
    };
    const dataMsg = buildMessage({
      typ: 'HANDOFF_DATA', eventId: dataEvId, projectId: projId, from: mainId, target: succId,
      roleId: seatRoleId, name: 'DemoProj', text: `handoff=${handoffId} seq=1\n\n${JSON.stringify(d2)}`,
    });

    await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId, childId, projId, mainRoleId, seatRoleId,
      slotEvents: [
        {
          eventId: assignEvId, typ: 'WORK', kind: 'slot', target: { sessionId: childId, name: 'Worker' },
          header: assignMsg.header, body: assignMsg.body,
          createdAt: new Date(T0 - 5 * MIN).toISOString(),
          firstAttemptAt: new Date(T0 - 5 * MIN).toISOString(),
          deadlineAt: new Date(T0 + 55 * MIN).toISOString(),
          attempts: [{ k: 1, at: new Date(T0 - 5 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
          state: 'OPEN', endState: null, log: [],
        },
        {
          eventId: dataEvId, typ: 'HANDOFF_DATA', kind: 'slot', target: { sessionId: succId, name: 'Worker' },
          handoffId, header: dataMsg.header, body: dataMsg.body,
          createdAt: new Date(T0 - 5 * MIN).toISOString(),
          firstAttemptAt: new Date(T0 - 5 * MIN).toISOString(),
          deadlineAt: new Date(T0 + 55 * MIN).toISOString(),
          attempts: [{ k: 1, at: new Date(T0 - 5 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
          state: 'OPEN', endState: null, log: [],
        },
      ],
      handoffs: [{
        handoffId, seq: 1, roleId: seatRoleId, from: childId, to: succId, toHost: COMP_MAIN,
        startHost: COMP_MAIN, started: false, startOpen: false, attempt: 1, model: 'model-orch',
        d1, until: new Date(T0 + 45 * MIN).toISOString(), record: d2,
        beforeStart: [assignEvId], openAtStart: [],
        state: 'RECORD', reason: null, createdAt: new Date(T0 - 5 * MIN).toISOString(), switchedAt: null,
      }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });

    const outAckEvId = uid(201);
    const outNackEvId = uid(202);
    await writeOutboxEntry(ws.stateDir, { eventId: outAckEvId, hasProjectId: true, projectId: '-', targetId: childId });
    await writeOutboxEntry(ws.stateDir, { eventId: outNackEvId, hasProjectId: true, projectId: '-', targetId: childId });

    const routes = { ...okPost(mainId), ...okPost(childId), ...okPost(succId) };

    const recvFile = async (name, body, ownId, expectedExit) => {
      const fp = path.join(ws.messagesDir, name);
      await fsp.writeFile(fp, body, 'utf8');
      const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: ownId }, uuidStart: 800 });
      assertStateInTemp(ws.home, ['receive', '--file', fp], e.deps);
      const code = await runCli(['receive', '--file', fp], e.deps);
      assert.equal(code, expectedExit, `${name}: expected exit ${expectedExit}, got ${code}; err=${JSON.stringify(e.err)}`);
      assert.equal(exists(fp), false, `${name}: consumed input file in messages/ must be deleted`);
      return e;
    };

    // 1) Accepted MSG
    const msgBody = buildMessage({ typ: 'MSG', eventId: uid(301), from: mainId, target: childId, name: 'Main', text: 'hello' }).body;
    await recvFile('1-msg.txt', msgBody, childId, EXIT.OK);

    // 2) Duplicate ("already accepted")
    const eDup = await recvFile('2-dup.txt', msgBody, childId, EXIT.OK);
    assert.ok(eDup.out.some((l) => l.includes('already accepted')));

    // 3) Known-ref ACK
    await recvFile('3-ack.txt', buildReply({ typ: 'ACK', ref: outAckEvId, from: childId, target: mainId }), mainId, EXIT.OK);

    // 4) Known-ref NACK (exitOf is 1, still consumed!)
    await recvFile('4-nack-ref.txt', buildReply({ typ: 'NACK', ref: outNackEvId, from: childId, target: mainId, reason: 'OCCUPIED' }), mainId, EXIT.FAIL);

    // 5) CHECK
    const chkBody = buildMessage({ typ: 'CHECK', eventId: uid(302), from: mainId, target: childId, name: 'Main', text: 'ping check' }).body;
    await recvFile('5-check.txt', chkBody, childId, EXIT.OK);

    // 6) Slot reply (ACK for slot WORK)
    await recvFile('6-slot-ack.txt', buildReply({ typ: 'ACK', ref: assignEvId, from: childId, target: mainId }), mainId, EXIT.OK);

    // 7) QUESTION to main
    const qBody = buildMessage({
      typ: 'QUESTION', eventId: uid(303), projectId: projId, from: childId, target: mainId,
      roleId: seatRoleId, name: 'Worker', text: 'Should I proceed?',
    }).body;
    await recvFile('7-question.txt', qBody, mainId, EXIT.OK);

    // 8) HANDOFF_OK to main
    const okBody = buildMessage({
      typ: 'HANDOFF_OK', eventId: uid(304), projectId: projId, from: succId, target: mainId,
      roleId: seatRoleId, name: 'Worker', text: `handoff=${handoffId} seq=1`,
    }).body;
    await recvFile('8-handoff-ok.txt', okBody, mainId, EXIT.OK);
  });
});

test('L2 receive --file keeps unconsumed branches (unknown-ref ACK, damaged message, NACK) (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-recv-keep-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const mainId = uid(1), childId = uid(2);
    const routes = okPost(mainId);

    // 1) unknown-ref ACK
    const fUnk = path.join(ws.messagesDir, 'unk-ack.txt');
    await fsp.writeFile(fUnk, buildReply({ typ: 'ACK', ref: uid(999), from: mainId, target: childId }), 'utf8');
    const eUnk = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.home, ['receive', '--file', fUnk], eUnk.deps);
    assert.equal(await runCli(['receive', '--file', fUnk], eUnk.deps), EXIT.OK);
    assert.equal(exists(fUnk), true, 'unknown-ref ACK must be kept');

    // 2) damaged message
    const intact = buildMessage({ typ: 'MSG', eventId: uid(310), from: mainId, target: childId, name: 'Main', text: 'hello' }).body;
    const fDmg = path.join(ws.messagesDir, 'damaged.txt');
    await fsp.writeFile(fDmg, intact.replace(/sha=[0-9a-f]{16}/, 'sha=0000000000000000'), 'utf8');
    const eDmg = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.home, ['receive', '--file', fDmg], eDmg.deps);
    assert.equal(await runCli(['receive', '--file', fDmg], eDmg.deps), EXIT.FAIL);
    assert.equal(exists(fDmg), true, 'damaged message must be kept');

    // 3) NACK (WORK without membership)
    const fNack = path.join(ws.messagesDir, 'nack-work.txt');
    await fsp.writeFile(fNack, buildMessage({
      typ: 'WORK', eventId: uid(311), projectId: uid(10), from: mainId, target: childId,
      roleId: uid(12), name: 'Main', text: 'unassigned',
    }).body, 'utf8');
    const eNack = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.home, ['receive', '--file', fNack], eNack.deps);
    assert.equal(await runCli(['receive', '--file', fNack], eNack.deps), EXIT.FAIL);
    assert.equal(exists(fNack), true, 'NACKed message must be kept');
  });
});

test('L2 receive --file keeps file when reply is stored but send fails, then deletes on successful replay', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-reply-fail-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const mainId = uid(1), childId = uid(2);
    const fMsg = path.join(ws.messagesDir, 'reply-fail.txt');
    await fsp.writeFile(fMsg, buildMessage({
      typ: 'MSG', eventId: uid(320), from: mainId, target: childId, name: 'Main', text: 'important',
    }).body, 'utf8');

    // First run: ACK POST rejects -> reply stored in ledger, send fails (exit 1), file MUST be kept
    const eFail = makeEnv(ws.home, {
      routes: { [`POST ${msgsPath(mainId)}`]: () => new Error('network down') },
      env: { FACTORY_SESSION_ID: childId },
    });
    assertStateInTemp(ws.home, ['receive', '--file', fMsg], eFail.deps);
    assert.equal(await runCli(['receive', '--file', fMsg], eFail.deps), EXIT.FAIL);
    assert.equal(exists(fMsg), true, 'file must be kept when ACK send failed');

    // Second run: replay succeeds -> file MUST be deleted
    const eOk = makeEnv(ws.home, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.home, ['receive', '--file', fMsg], eOk.deps);
    assert.equal(await runCli(['receive', '--file', fMsg], eOk.deps), EXIT.OK);
    assert.equal(exists(fMsg), false, 'file must be deleted once replay sends the stored ACK');
  });
});

test('L2 question --file and answer --file delete input file in messages/ after storing', { timeout: CASE_MS }, async () => {
  // question --file
  await withTempHome('wsr-l2-question-', async (ws) => {
    const mainId = uid(1), childId = uid(2), projId = uid(10), roleId = uid(12);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'sessions', `${childId}.json`), {
      formatVersion: FORMAT_VERSION,
      membership: { projectId: projId, roleId, mainSessionId: mainId, mainHost: COMP_MAIN, projectName: 'DemoProj' },
      ledger: {},
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const qFile = path.join(ws.messagesDir, 'q.txt');
    await fsp.writeFile(qFile, 'Need guidance on API shape\n', 'utf8');

    const e = makeEnv(ws.home, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.home, ['question', '--file', qFile], e.deps);
    assert.equal(await runCli(['question', '--file', qFile], e.deps), EXIT.PENDING);
    assert.equal(exists(qFile), false, 'question --file input in messages/ must be deleted');
  });

  // answer --file
  await withTempHome('wsr-l2-answer-', async (ws) => {
    const mainId = uid(1), childId = uid(2), seatRoleId = uid(12), qId = uid(330);
    await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId,
      childId,
      seatRoleId,
      questions: [{
        questionId: qId,
        eventId: uid(331),
        roleId: seatRoleId,
        childName: 'Worker',
        sessionId: childId,
        text: 'Which format?',
        receivedAt: new Date(T0 - 5 * MIN).toISOString(),
        ack: null,
        answer: null,
      }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const aFile = path.join(ws.messagesDir, 'a.txt');
    await fsp.writeFile(aFile, 'Use JSON format\n', 'utf8');

    const e = makeEnv(ws.home, { routes: okPost(childId), env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['answer', qId, '--source', 'user', '--file', aFile];
    assertStateInTemp(ws.home, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.PENDING);
    assert.equal(exists(aFile), false, 'answer --file input in messages/ must be deleted');
  });
});

test('L2 team add --text-file deletes input file in messages/ on exit 0', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-team-ok-', async (ws) => {
    const mainId = uid(1), existingId = uid(2), newChildId = uid(3);
    await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId, childId: existingId });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const taskFile = path.join(ws.messagesDir, 'task.txt');
    await fsp.writeFile(taskFile, 'Build module X\n', 'utf8');

    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: newChildId, title: 'NewChild', computerId: COMP_MAIN },
    ]);
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['team', 'add', '--existing', newChildId, '--model', 'unchanged', '--text-file', taskFile];
    assertStateInTemp(ws.home, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal(exists(taskFile), false, 'team add --text-file in messages/ must be deleted on exit 0');
  });
});

test('L2 team add --text-file keeps input file in messages/ on non-zero exit (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-team-fail-', async (ws) => {
    const mainId = uid(1), existingId = uid(2), newChildId = uid(3);
    await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId, childId: existingId });
    await fsp.mkdir(ws.messagesDir, { recursive: true });

    // 1) Refused with REQUIRES_FORCE (exit 7)
    const fSofort = path.join(ws.messagesDir, 'sofort.txt');
    await fsp.writeFile(fSofort, 'Task needing sofort\n', 'utf8');
    const routes = makeSessionRoutes(
      [
        { id: mainId, title: 'Main', computerId: COMP_MAIN },
        { id: newChildId, title: 'NewChild', computerId: COMP_MAIN },
      ],
      { 'POST /api/v0/sessions/workstreams': { status: 400, json: { error: 'rejected' } } },
    );
    const e7 = makeEnv(ws.home, { routes, withFakeDroid: true, env: { FACTORY_SESSION_ID: mainId } });
    const argv7 = ['team', 'add', '--existing', newChildId, '--model', 'model-orch', '--text-file', fSofort];
    assertStateInTemp(ws.home, argv7, e7.deps);
    assert.equal(await runCli(argv7, e7.deps), EXIT.REJECTED);
    assert.equal(exists(fSofort), true);

    // 2) Template custom with createWorkstream 400 -> exit 1
    const fTpl = path.join(ws.messagesDir, 'tpl-fail.txt');
    await fsp.writeFile(fTpl, 'Custom task text\n', 'utf8');
    const e1 = makeEnv(ws.home, { routes, withFakeDroid: true, env: { FACTORY_SESSION_ID: mainId } });
    const argv1 = ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', fTpl];
    assertStateInTemp(ws.home, argv1, e1.deps);
    assert.equal(await runCli(argv1, e1.deps), EXIT.FAIL);
    assert.equal(exists(fTpl), true);
  });
});

test('L2 send --file keeps input file in messages/ when both delivery paths return HTTP 403 (exit 1) (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-send-403-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const targetId = uid(2);
    const f403 = path.join(ws.messagesDir, 'denied-403.txt');
    await fsp.writeFile(f403, 'forbidden payload\n', 'utf8');

    const routes = makeSessionRoutes(
      [{ id: targetId, title: 'Target', computerId: COMP_MAIN }],
      {
        [`POST ${msgsPath(targetId)}`]: { status: 403, json: { error: 'forbidden' } },
        'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
      },
    );
    const e = makeEnv(ws.home, { routes });
    const argv = ['send', targetId, '--file', f403];
    assertStateInTemp(ws.home, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.FAIL);
    assert.equal(e.posts().length, 2, 'both /messages and /droid/execute should be tried');
    const outboxFiles = (await fsp.readdir(path.join(ws.stateDir, 'outbox'))).filter((f) => f.endsWith('.json'));
    assert.equal(outboxFiles.length, 1);
    const ev = await readJson(path.join(ws.stateDir, 'outbox', outboxFiles[0]));
    assert.equal(ev.endState, 'FAILED(NO_ACCESS)');
    assert.equal(exists(f403), true, 'terminal send failure (HTTP 403 -> exit 1) must keep the input file');
  });
});

test('L2 handoff new --file and handoff start --file never delete input file in messages/ (control)', { timeout: CASE_MS }, async () => {
  const emptyWorkstreams = {
    'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
    'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'start unclear' } },
  };

  // 1) handoff start <seat> (exit 3) -> file KEPT
  await withTempHome('wsr-l2-handoff-start-keep-', async (ws) => {
    const mainId = uid(1), childId = uid(2), succId = uid(3);
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId,
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const d1File = path.join(ws.messagesDir, 'd1.json');
    await writeJson(d1File, makeD1Record());

    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: childId, title: 'Worker', computerId: COMP_MAIN },
      { id: succId, title: 'FreeSuccessor', computerId: COMP_MAIN },
    ]);
    const eStart = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argvStart = ['handoff', 'start', seatName, '--to', succId, '--file', d1File, '--passcode', passcode];
    assertStateInTemp(ws.home, argvStart, eStart.deps);
    assert.equal(await runCli(argvStart, eStart.deps), EXIT.PENDING, JSON.stringify(eStart.err));
    assert.equal(exists(d1File), true, 'handoff start must never delete its input file');
  });

  // 2) handoff new <seat> (UNCLEAR, exit 3) -> file KEPT
  await withTempHome('wsr-l2-handoff-seat-new-keep-', async (ws) => {
    const mainId = uid(1), childId = uid(2);
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId,
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const d1File = path.join(ws.messagesDir, 'seat-d1.json');
    await writeJson(d1File, makeD1Record());

    const routes = makeSessionRoutes([{ id: mainId, title: 'Main', computerId: COMP_MAIN }], emptyWorkstreams);
    const eNew = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argvNew = ['handoff', 'new', seatName, '--file', d1File, '--passcode', passcode];
    assertStateInTemp(ws.home, argvNew, eNew.deps);
    assert.equal(await runCli(argvNew, eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    assert.match(eNew.out.join('\n'), /state=UNCLEAR/);
    assert.equal(exists(d1File), true, 'handoff new <seat> must never delete its input file');
  });

  // 3) handoff new <seat> --replace (UNCLEAR, exit 3) -> file KEPT
  await withTempHome('wsr-l2-handoff-seat-ers-keep-', async (ws) => {
    const mainId = uid(1), childId = uid(2), seatRoleId = uid(12);
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId,
      childId,
      seatRoleId,
      handoffs: [{
        handoffId: uid(410), seq: 1, roleId: seatRoleId, from: childId, to: null, toHost: null,
        startHost: COMP_MAIN, started: true, startOpen: true, attempt: 1, model: 'model-orch',
        d1: makeD1Record(), beforeStart: [], openAtStart: [],
        state: 'UNCLEAR', reason: null, createdAt: new Date(T0 - 15 * MIN).toISOString(),
      }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const d1File = path.join(ws.messagesDir, 'seat-ers-d1.json');
    await writeJson(d1File, makeD1Record());

    const routes = makeSessionRoutes([{ id: mainId, title: 'Main', computerId: COMP_MAIN }], emptyWorkstreams);
    const eErs = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argvErs = ['handoff', 'new', seatName, '--file', d1File, '--passcode', passcode, '--replace'];
    assertStateInTemp(ws.home, argvErs, eErs.deps);
    assert.equal(await runCli(argvErs, eErs.deps), EXIT.PENDING, JSON.stringify(eErs.err));
    assert.match(eErs.out.join('\n'), /state=UNCLEAR/);
    assert.equal(exists(d1File), true, 'handoff new <seat> --replace must never delete its input file');
  });

  // 4) handoff new --main (UNCLEAR, exit 3) -> file KEPT
  await withTempHome('wsr-l2-handoff-main-new-keep-', async (ws) => {
    const mainId = uid(1), childId = uid(2);
    await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId, childId });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const mainD1File = path.join(ws.messagesDir, 'main-d1.json');
    await writeJson(mainD1File, makeMainD1Record());

    const routes = makeSessionRoutes([{ id: mainId, title: 'Main', computerId: COMP_MAIN }], emptyWorkstreams);
    const eNew = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argvNew = ['handoff', 'new', '--main', '--file', mainD1File];
    assertStateInTemp(ws.home, argvNew, eNew.deps);
    assert.equal(await runCli(argvNew, eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    assert.match(eNew.out.join('\n'), /state=UNCLEAR/);
    assert.equal(exists(mainD1File), true, 'handoff new --main (UNCLEAR) must never delete its input file');
  });

  // 5) handoff new --main --replace (UNCLEAR, exit 3) -> file KEPT
  await withTempHome('wsr-l2-handoff-main-ers-keep-', async (ws) => {
    const mainId = uid(1), childId = uid(2), mainRoleId = uid(11);
    await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId,
      childId,
      mainRoleId,
      handoffs: [{
        handoffId: uid(411), seq: 1, kind: 'main', roleId: mainRoleId, from: mainId, to: null, toHost: null,
        startHost: COMP_MAIN, started: true, startOpen: true, attempt: 1, model: 'model-orch',
        d1: makeMainD1Record(), beforeStart: [], openAtStart: [],
        state: 'UNCLEAR', reason: null, createdAt: new Date(T0 - 15 * MIN).toISOString(),
      }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const mainD1File = path.join(ws.messagesDir, 'main-ers-d1.json');
    await writeJson(mainD1File, makeMainD1Record());

    const routes = makeSessionRoutes([{ id: mainId, title: 'Main', computerId: COMP_MAIN }], emptyWorkstreams);
    const eErs = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argvErs = ['handoff', 'new', '--main', '--file', mainD1File, '--replace'];
    assertStateInTemp(ws.home, argvErs, eErs.deps);
    assert.equal(await runCli(argvErs, eErs.deps), EXIT.PENDING, JSON.stringify(eErs.err));
    assert.match(eErs.out.join('\n'), /state=UNCLEAR/);
    assert.equal(exists(mainD1File), true, 'handoff new --main --replace (UNCLEAR) must never delete its input file');
  });
});

test('L2 --dry never deletes input file in messages/ (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-dry-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const mainId = uid(1), targetId = uid(2);
    const fSend = path.join(ws.messagesDir, 'dry-send.txt');
    const fRecv = path.join(ws.messagesDir, 'dry-recv.txt');
    await fsp.writeFile(fSend, 'dry body\n', 'utf8');
    await fsp.writeFile(fRecv, buildMessage({ typ: 'MSG', eventId: uid(340), from: mainId, target: targetId, name: 'Main', text: 'hi' }).body, 'utf8');

    const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);
    const eS = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(ws.home, ['send', targetId, '--file', fSend, '--dry'], eS.deps);
    assert.equal(await runCli(['send', targetId, '--file', fSend, '--dry'], eS.deps), EXIT.OK);
    assert.equal(exists(fSend), true);

    const eR = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: targetId } });
    assertStateInTemp(ws.home, ['receive', '--file', fRecv, '--dry'], eR.deps);
    assert.equal(await runCli(['receive', '--file', fRecv, '--dry'], eR.deps), EXIT.OK);
    assert.equal(exists(fRecv), true);
  });
});

test('L2 command whose own exit is 0 still deletes input file when another reported event raises total exit', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-report-exit-', async (ws) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });

    // Expired outbox event whose history check returns 403 -> UNVERIFIABLE (reportExit = 4)
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(550),
      hasProjectId: true,
      projectId: '-',
      targetId: otherId,
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 70 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    });

    const msgFile = path.join(ws.messagesDir, 'own-ok.txt');
    await fsp.writeFile(msgFile, buildMessage({
      typ: 'MSG', eventId: uid(551), from: mainId, target: childId, name: 'Main', text: 'still consumed',
    }).body, 'utf8');

    const routes = {
      ...okPost(mainId),
      [`GET ${msgsPath(otherId)}`]: { status: 403, json: { error: 'forbidden' } },
    };
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.home, ['receive', '--file', msgFile], e.deps);
    const code = await runCli(['receive', '--file', msgFile], e.deps);

    assert.equal(code, EXIT.UNPROVEN, 'reported expired event raises total exit to 4');
    assert.equal(exists(msgFile), false, 'own consumed input file must still be deleted');
  });
});

test('L3 unlink failure with EBUSY and EPERM keeps exit and stdout unchanged and keeps file', { timeout: CASE_MS }, async () => {
  const targetId = uid(2);
  const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);

  // Baseline without fault
  let baseCode, baseOut;
  await withTempHome('wsr-l3-base-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const fp = path.join(ws.messagesDir, 'm.txt');
    await fsp.writeFile(fp, 'fault test\n', 'utf8');
    const e = makeEnv(ws.home, { routes, uuidStart: 100 });
    assertStateInTemp(ws.home, ['send', targetId, '--file', fp], e.deps);
    baseCode = await runCli(['send', targetId, '--file', fp], e.deps);
    baseOut = e.out;
  });

  for (const errCode of ['EBUSY', 'EPERM']) {
    await withTempHome(`wsr-l3-${errCode}-`, async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      await fsp.mkdir(ws.messagesDir, { recursive: true });
      const fp = path.join(ws.messagesDir, 'm.txt');
      await fsp.writeFile(fp, 'fault test\n', 'utf8');

      let unlinkAttempted = false;
      const e = makeEnv(ws.home, {
        routes,
        uuidStart: 100,
        fsOverrides: {
          unlink: async (orig, p, ...r) => {
            if (sameCanonicalPath(p, fp)) {
              unlinkAttempted = true;
              throw Object.assign(new Error(`simulated ${errCode}`), { code: errCode });
            }
            return orig(p, ...r);
          },
        },
      });
      assertStateInTemp(ws.home, ['send', targetId, '--file', fp], e.deps);
      const code = await runCli(['send', targetId, '--file', fp], e.deps);

      assert.equal(unlinkAttempted, true, `${errCode}: router must attempt to unlink consumed file in messages/`);
      assert.equal(code, baseCode);
      assert.deepEqual(e.out, baseOut);
      assert.deepEqual(e.err, [], `${errCode}: unlink failure must stay silent`);
      assert.equal(exists(fp), true, `${errCode}: file remains when unlink fails`);
    });
  }
});

test('L3 linked-parent HOME: unlink failure with EBUSY keeps exit and stdout unchanged and keeps file', { timeout: CASE_MS }, async () => {
  const targetId = uid(2);
  const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);

  let baseCode, baseOut;
  await withLinkedParentTempHome('wsr-l3-linked-base-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const fp = path.join(ws.messagesDir, 'm.txt');
    await fsp.writeFile(fp, 'linked fault test\n', 'utf8');
    const e = makeEnv(ws.home, { routes, uuidStart: 100 });
    assertStateInTemp(ws.home, ['send', targetId, '--file', fp], e.deps);
    baseCode = await runCli(['send', targetId, '--file', fp], e.deps);
    baseOut = e.out;
  });

  await withLinkedParentTempHome('wsr-l3-linked-ebusy-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const fp = path.join(ws.messagesDir, 'm.txt');
    const realFp = path.join(ws.realMessagesDir, 'm.txt');
    await fsp.writeFile(fp, 'linked fault test\n', 'utf8');

    let unlinkAttempted = false;
    const e = makeEnv(ws.home, {
      routes,
      uuidStart: 100,
      fsOverrides: {
        unlink: async (orig, p, ...r) => {
          if (sameCanonicalPath(p, fp)) {
            unlinkAttempted = true;
            throw Object.assign(new Error('simulated EBUSY'), { code: 'EBUSY' });
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', fp], e.deps);
    const code = await runCli(['send', targetId, '--file', fp], e.deps);

    assert.equal(unlinkAttempted, true, 'EBUSY: canonical fs seam must catch unlink(realpath(file)) under linked-parent HOME');
    assert.equal(code, baseCode);
    assert.deepEqual(e.out, baseOut);
    assert.deepEqual(e.err, []);
    assert.equal(exists(realFp), true, 'file must remain when unlink throws EBUSY');
  });
});

test('L4 rerun after deletion exits 2 with cannot read file', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l4-rerun-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const fp = path.join(ws.messagesDir, 'once.txt');
    await fsp.writeFile(fp, 'one-shot\n', 'utf8');

    const targetId = uid(2);
    const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);
    const argv = ['send', targetId, '--file', fp];

    const e1 = makeEnv(ws.home, { routes });
    assertStateInTemp(ws.home, argv, e1.deps);
    assert.equal(await runCli(argv, e1.deps), EXIT.PENDING);
    assert.equal(exists(fp), false, 'first run must delete consumed file');

    const e2 = makeEnv(ws.home, { routes });
    assertStateInTemp(ws.home, argv, e2.deps);
    assert.equal(await runCli(argv, e2.deps), EXIT.USAGE);
    assert.match(e2.err.join('\n'), /cannot read file/i);
    assert.equal(e2.calls.length, 0);
  });
});

test('L4 missing file on receive, question, answer, team add exits 2 with cannot read file (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l4-ctrl-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const missing = path.join(ws.messagesDir, 'missing.txt');
    const commands = [
      ['receive', '--file', missing],
      ['question', '--file', missing],
      ['answer', uid(330), '--source', 'user', '--file', missing],
      ['team', 'add', '--existing', uid(2), '--model', 'unchanged', '--text-file', missing],
    ];
    for (const argv of commands) {
      const e = makeEnv(ws.home);
      assertStateInTemp(ws.home, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, argv.join(' '));
      assert.match(e.err.join('\n'), /cannot read file/i, argv.join(' '));
      assert.equal(e.calls.length, 0);
    }
  });
});

test('L5 missing handoff file on handoff new, handoff new --replace, handoff new --main, and handoff start exits 2 with FILE_MISSING and no state change', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l5-missing-', async (ws) => {
    const mainId = uid(1), childId = uid(2), succId = uid(3);
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId,
    });
    const before = await snapshotDir(ws.stateDir);
    const missing = path.join(ws.messagesDir, 'gone-record.json');

    const commands = [
      ['handoff', 'new', seatName, '--file', missing, '--passcode', passcode],
      ['handoff', 'new', seatName, '--file', missing, '--passcode', passcode, '--replace'],
      ['handoff', 'new', '--main', '--file', missing],
      ['handoff', 'new', '--main', '--file', missing, '--replace'],
      ['handoff', 'start', seatName, '--to', succId, '--file', missing, '--passcode', passcode],
    ];

    for (const argv of commands) {
      const e = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: mainId } });
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2, got ${code}`);
      assert.deepEqual(e.out, []);
      assert.equal(
        e.err[0]?.startsWith(`FILE_MISSING: handoff file ${missing} is missing`),
        true,
        `${argv.join(' ')}: stderr mismatch: ${JSON.stringify(e.err)}`,
      );
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await snapshotDir(ws.stateDir), before);
    }
  });
});

// ===========================================================================
// A1..A4: 7-day sweep rules, own input protection, and deterministic barriers
// ===========================================================================

test('A1 sweep runs in writing status, tick with due work, and messages', { timeout: CASE_MS }, async () => {
  const mkDueOutbox = (stateDir) => writeOutboxEntry(stateDir, {
    eventId: uid(560),
    hasProjectId: true,
    projectId: '-',
    targetId: uid(2),
    createdAt: new Date(T0 - 70 * MIN).toISOString(),
    firstAttemptAt: null,
    deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
    attempts: [],
  });

  // 1) writing status
  await withTempHome('wsr-a1-status-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await mkDueOutbox(ws.stateDir);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldFile = path.join(ws.messagesDir, 'old.txt');
    await fsp.writeFile(oldFile, 'stale\n', 'utf8');
    await setMtime(oldFile, T0 - 8 * DAY);

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['status'], e.deps);
    await runCli(['status'], e.deps);
    assert.equal(exists(oldFile), false, 'writing status must sweep 8-day-old file');
  });

  // 2) tick with due work
  await withTempHome('wsr-a1-tick-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await mkDueOutbox(ws.stateDir);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldFile = path.join(ws.messagesDir, 'old.txt');
    await fsp.writeFile(oldFile, 'stale\n', 'utf8');
    await setMtime(oldFile, T0 - 8 * DAY);

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['tick'], e.deps);
    await runCli(['tick'], e.deps);
    assert.equal(exists(oldFile), false, 'tick with due work must sweep 8-day-old file');
  });

  // 3) wsr messages
  await withTempHome('wsr-a1-msgs-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldFile = path.join(ws.messagesDir, 'old.txt');
    await fsp.writeFile(oldFile, 'stale\n', 'utf8');
    await setMtime(oldFile, T0 - 8 * DAY);

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['messages'], e.deps);
    assert.equal(await runCli(['messages'], e.deps), EXIT.OK);
    assert.equal(exists(oldFile), false, 'wsr messages must sweep 8-day-old file');
  });
});

test('A1 sweep runs exactly once per run across multiple withState calls', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-a1-once-', async (ws) => {
    // 1st withState: syncCodeVersion (codeVersion omitted)
    await writeFormat(ws.stateDir, FORMAT_VERSION, { omitCodeVersion: true });
    // 2nd withState: takeHeldReports (reportPending: true)
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(570),
      hasProjectId: true,
      projectId: '-',
      targetId: uid(2),
      state: 'DONE',
      endState: 'CONFIRMED',
      reportPending: true,
    });
    // 3rd withState: processDue (expired 0-attempt event)
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(571),
      hasProjectId: true,
      projectId: '-',
      targetId: uid(2),
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: null,
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      attempts: [],
    });

    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const old1 = path.join(ws.messagesDir, 'old-1.txt');
    const old2 = path.join(ws.messagesDir, 'old-2.txt');
    await fsp.writeFile(old1, 'first old\n', 'utf8');
    await setMtime(old1, T0 - 8 * DAY);

    let messagesReaddirCount = 0;
    const e = makeEnv(ws.home, {
      fsOverrides: {
        readdir: async (orig, p, ...r) => {
          const res = await orig(p, ...r);
          if (sameCanonicalPath(p, ws.messagesDir)) {
            messagesReaddirCount += 1;
            if (messagesReaddirCount === 1) {
              // Drop a second 8-day-old file right after the first sweep reads the folder;
              // subsequent withState calls in the same run must NOT sweep again.
              await fsp.writeFile(old2, 'dropped after first sweep\n', 'utf8');
              await setMtime(old2, T0 - 8 * DAY);
            }
          }
          return res;
        },
      },
    });
    assertStateInTemp(ws.home, ['status'], e.deps);
    await runCli(['status'], e.deps);

    assert.equal(messagesReaddirCount, 1, `expected messages/ to be swept exactly once, saw ${messagesReaddirCount} readdir calls`);
    assert.equal(exists(old1), false, 'first 8-day-old file must be swept');
    assert.equal(exists(old2), true, 'file dropped after first withState must not be swept by later withState in same run');
  });
});

test('A1 writing list (code-version sync only) sweeps an 8-day-old file in messages/ exactly once', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-a1-list-sync-', async (ws) => {
    // Only write in this run is syncCodeVersion (format.json omits codeVersion; no outbox/projects).
    await writeFormat(ws.stateDir, FORMAT_VERSION, { omitCodeVersion: true });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldFile = path.join(ws.messagesDir, 'old-on-list.txt');
    await fsp.writeFile(oldFile, 'stale\n', 'utf8');
    await setMtime(oldFile, T0 - 8 * DAY);

    let messagesReaddirCount = 0;
    const routes = makeSessionRoutes([{ id: uid(1), title: 'Self', computerId: COMP_MAIN }]);
    const e = makeEnv(ws.home, {
      routes,
      fsOverrides: {
        readdir: async (orig, p, ...r) => {
          const res = await orig(p, ...r);
          if (sameCanonicalPath(p, ws.messagesDir)) messagesReaddirCount += 1;
          return res;
        },
      },
    });
    assertStateInTemp(ws.home, ['list'], e.deps);
    assert.equal(await runCli(['list'], e.deps), EXIT.OK, JSON.stringify(e.err));

    assert.equal(messagesReaddirCount, 1, `expected writing list to sweep messages/ once, saw ${messagesReaddirCount}`);
    assert.equal(exists(oldFile), false, 'writing list must sweep 8-day-old file on its first withState');
    const fmtAfter = await readJson(path.join(ws.stateDir, 'format.json'));
    assert.equal(fmtAfter.codeVersion, CODE_VERSION);
  });
});

test('A1 non-writing runs (--dry, list without writes, update-check, idle tick) do not sweep (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-a1-nosweep-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldFile = path.join(ws.messagesDir, 'keep-old.txt');
    await fsp.writeFile(oldFile, 'must remain\n', 'utf8');
    await setMtime(oldFile, T0 - 8 * DAY);

    const { updateCheck } = await setupUpdateCheckFixture(ws.home, ws.stateDir);
    const routes = makeSessionRoutes([{ id: uid(1), title: 'Self', computerId: COMP_MAIN }]);

    for (const argv of [['status', '--dry'], ['status', '--dry', '--json'], ['list'], ['update-check'], ['tick']]) {
      const e = makeEnv(ws.home, { routes, updateCheck });
      assertStateInTemp(ws.home, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.OK, `${argv.join(' ')}: ${JSON.stringify(e.err)}`);
      assert.equal(exists(oldFile), true, `${argv.join(' ')} must not sweep`);
    }
  });
});

test('A2 sweep deletes files older than 7*24h and keeps exactly 7*24h, 6 days, subfolders, and links', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-a2-ages-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(path.join(ws.messagesDir, 'sub'), { recursive: true });

    const f8d = path.join(ws.messagesDir, 'age-8d.txt');
    const f7dPlus1s = path.join(ws.messagesDir, 'age-7d-plus-1s.txt');
    const fExact7d = path.join(ws.messagesDir, 'age-exact-7d.txt');
    const f6d = path.join(ws.messagesDir, 'age-6d.txt');
    const fSubOld = path.join(ws.messagesDir, 'sub', 'old-in-sub.txt');
    const fSeamLink = path.join(ws.messagesDir, 'seam-link-8d.txt');
    const fOutside = path.join(ws.outsideDir, 'outside-8d.txt');
    const dirLink = path.join(ws.messagesDir, 'dir-link');

    await Promise.all([
      fsp.writeFile(f8d, '8d\n', 'utf8'),
      fsp.writeFile(f7dPlus1s, '7d+1s\n', 'utf8'),
      fsp.writeFile(fExact7d, '7d\n', 'utf8'),
      fsp.writeFile(f6d, '6d\n', 'utf8'),
      fsp.writeFile(fSubOld, 'sub8d\n', 'utf8'),
      fsp.writeFile(fSeamLink, 'link8d\n', 'utf8'),
      fsp.writeFile(fOutside, 'outside8d\n', 'utf8'),
    ]);
    await createDirLink(ws.outsideDir, dirLink);

    await Promise.all([
      setMtime(f8d, T0 - 8 * DAY),
      setMtime(f7dPlus1s, T0 - 7 * DAY - 1000),
      setMtime(fExact7d, T0 - 7 * DAY),
      setMtime(f6d, T0 - 6 * DAY),
      setMtime(fSubOld, T0 - 8 * DAY),
      setMtime(path.join(ws.messagesDir, 'sub'), T0 - 8 * DAY),
      setMtime(fSeamLink, T0 - 8 * DAY),
      setMtime(fOutside, T0 - 8 * DAY),
    ]);

    const e = makeEnv(ws.home, {
      fsOverrides: {
        lstat: async (orig, p, ...r) => {
          const st = await orig(p, ...r);
          if (sameCanonicalPath(p, fSeamLink)) {
            return { ...st, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true };
          }
          return st;
        },
      },
    });
    assertStateInTemp(ws.home, ['messages'], e.deps);
    assert.equal(await runCli(['messages'], e.deps), EXIT.OK, JSON.stringify(e.err));

    assert.equal(exists(f8d), false, '8-day-old file must be deleted');
    assert.equal(exists(f7dPlus1s), false, '7d+1s old file must be deleted');
    assert.equal(exists(fExact7d), true, 'file aged exactly 7*24h must be kept');
    assert.equal(exists(f6d), true, '6-day-old file must be kept');
    assert.equal(exists(fSubOld), true, '8-day-old file in subfolder must be kept');
    assert.equal(exists(fSeamLink), true, 'symlink in messages/ must be kept');
    assert.equal(exists(dirLink), true, 'junction/dir-symlink in messages/ must be kept');
    assert.equal(exists(fOutside), true, 'target outside messages/ must be kept');
  });
});

test('A3 own 8-day-old input file is kept during its run while other 8-day-old files are swept', { timeout: CASE_MS }, async () => {
  // 1) handoff start with an 8-day-old record in messages/
  await withTempHome('wsr-a3-handoff-', async (ws) => {
    const mainId = uid(1), childId = uid(2), succId = uid(3);
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId,
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const ownFile = path.join(ws.messagesDir, 'own-old-d1.json');
    const otherOld = path.join(ws.messagesDir, 'other-old.txt');
    await writeJson(ownFile, makeD1Record());
    await fsp.writeFile(otherOld, 'sweep me\n', 'utf8');
    await setMtime(ownFile, T0 - 8 * DAY);
    await setMtime(otherOld, T0 - 8 * DAY);

    const routes = makeSessionRoutes([
      { id: mainId, title: 'Main', computerId: COMP_MAIN },
      { id: childId, title: 'Worker', computerId: COMP_MAIN },
      { id: succId, title: 'FreeSuccessor', computerId: COMP_MAIN },
    ]);
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['handoff', 'start', seatName, '--to', succId, '--file', ownFile, '--passcode', passcode];
    assertStateInTemp(ws.home, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.PENDING, JSON.stringify(e.err));

    assert.equal(exists(otherOld), false, 'other 8-day-old file must be swept');
    assert.equal(exists(ownFile), true, 'own 8-day-old input file must be kept during its run');
  });

  // 2) receive --file with an 8-day-old message whose ACK POST fails (stored but not consumed)
  await withTempHome('wsr-a3-recv-', async (ws) => {
    const mainId = uid(1), childId = uid(2);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const ownFile = path.join(ws.messagesDir, 'own-old-msg.txt');
    const otherOld = path.join(ws.messagesDir, 'other-old.txt');
    await fsp.writeFile(ownFile, buildMessage({
      typ: 'MSG', eventId: uid(580), from: mainId, target: childId, name: 'Main', text: 'keep own',
    }).body, 'utf8');
    await fsp.writeFile(otherOld, 'sweep me\n', 'utf8');
    await setMtime(ownFile, T0 - 8 * DAY);
    await setMtime(otherOld, T0 - 8 * DAY);

    const e = makeEnv(ws.home, {
      routes: { [`POST ${msgsPath(mainId)}`]: () => new Error('send failed') },
      env: { FACTORY_SESSION_ID: childId },
    });
    assertStateInTemp(ws.home, ['receive', '--file', ownFile], e.deps);
    assert.equal(await runCli(['receive', '--file', ownFile], e.deps), EXIT.FAIL);

    assert.equal(exists(otherOld), false, 'other 8-day-old file must be swept');
    assert.equal(exists(ownFile), true, 'own 8-day-old input file must be kept when not consumed');
  });
});

test('A4 deterministic barrier: file swept between two runs gives later reader exit 2 (L4) and FILE_MISSING (L5)', { timeout: CASE_MS }, async () => {
  // 1) L4: send --file paused before readFile while a second run sweeps messages/
  await withTempHome('wsr-a4-l4-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldMsg = path.join(ws.messagesDir, 'old-send.txt');
    await fsp.writeFile(oldMsg, 'swept before read\n', 'utf8');
    await setMtime(oldMsg, T0 - 8 * DAY);

    let onBarrier, releaseBarrier;
    const barrierReached = new Promise((r) => { onBarrier = r; });
    const proceed = new Promise((r) => { releaseBarrier = r; });

    const targetId = uid(2);
    const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);
    const eA = makeEnv(ws.home, {
      routes,
      fsOverrides: {
        readFile: async (orig, p, ...r) => {
          if (sameCanonicalPath(p, oldMsg)) {
            onBarrier();
            await proceed;
          }
          return orig(p, ...r);
        },
      },
    });
    const argvA = ['send', targetId, '--file', oldMsg];
    assertStateInTemp(ws.home, argvA, eA.deps);
    const runA = runCli(argvA, eA.deps);

    await Promise.race([barrierReached, runA]);
    try {
      const eB = makeEnv(ws.home);
      assertStateInTemp(ws.home, ['messages'], eB.deps);
      assert.equal(await runCli(['messages'], eB.deps), EXIT.OK, JSON.stringify(eB.err));
    } finally {
      releaseBarrier();
    }
    const codeA = await runA;
    assert.equal(codeA, EXIT.USAGE);
    assert.match(eA.err.join('\n'), /cannot read file/i);
    assert.equal(eA.calls.length, 0);
  });

  // 2) L5: handoff start --file paused before readFile while a second run sweeps messages/
  await withTempHome('wsr-a4-l5-', async (ws) => {
    const mainId = uid(1), childId = uid(2), succId = uid(3);
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId,
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldHandoff = path.join(ws.messagesDir, 'old-d1.json');
    await writeJson(oldHandoff, makeD1Record());
    await setMtime(oldHandoff, T0 - 8 * DAY);

    let onBarrier, releaseBarrier;
    const barrierReached = new Promise((r) => { onBarrier = r; });
    const proceed = new Promise((r) => { releaseBarrier = r; });

    const eA = makeEnv(ws.home, {
      env: { FACTORY_SESSION_ID: mainId },
      fsOverrides: {
        readFile: async (orig, p, ...r) => {
          if (sameCanonicalPath(p, oldHandoff)) {
            onBarrier();
            await proceed;
          }
          return orig(p, ...r);
        },
      },
    });
    const argvA = ['handoff', 'start', seatName, '--to', succId, '--file', oldHandoff, '--passcode', passcode];
    assertStateInTemp(ws.home, argvA, eA.deps);
    const runA = runCli(argvA, eA.deps);

    await Promise.race([barrierReached, runA]);
    try {
      const eB = makeEnv(ws.home, { env: { FACTORY_SESSION_ID: mainId } });
      assertStateInTemp(ws.home, ['messages'], eB.deps);
      assert.equal(await runCli(['messages'], eB.deps), EXIT.OK, JSON.stringify(eB.err));
    } finally {
      releaseBarrier();
    }
    const codeA = await runA;
    assert.equal(codeA, EXIT.USAGE);
    assert.equal(
      eA.err[0]?.startsWith(`FILE_MISSING: handoff file ${oldHandoff} is missing`),
      true,
      JSON.stringify(eA.err),
    );
    assert.equal(eA.calls.length, 0);
  });
});

test('A4 concurrent unlink ENOENT in sweep and in post-consume deletion is silent', { timeout: CASE_MS }, async () => {
  // 1) Sweep encounters ENOENT because another run deleted the file first
  await withTempHome('wsr-a4-enoent-sweep-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const raceFile = path.join(ws.messagesDir, 'race-old.txt');
    await fsp.writeFile(raceFile, 'racing\n', 'utf8');
    await setMtime(raceFile, T0 - 8 * DAY);

    let unlinkAttempted = false;
    const e = makeEnv(ws.home, {
      fsOverrides: {
        unlink: async (orig, p, ...r) => {
          if (sameCanonicalPath(p, raceFile)) {
            unlinkAttempted = true;
            await orig(p, ...r).catch(() => {});
            // Now real unlink genuinely throws ENOENT
            return orig(p, ...r);
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.home, ['messages'], e.deps);
    const code = await runCli(['messages'], e.deps);

    assert.equal(unlinkAttempted, true, 'sweep must attempt to unlink the old file');
    assert.equal(code, EXIT.OK);
    assert.deepEqual(e.out, [ws.messagesDir]);
    assert.deepEqual(e.err, []);
  });

  // 2) Post-consume unlink encounters ENOENT because a concurrent sweeper deleted it between read and unlink
  await withTempHome('wsr-a4-enoent-consume-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const raceFile = path.join(ws.messagesDir, 'race-in.txt');
    await fsp.writeFile(raceFile, 'hello\n', 'utf8');

    const targetId = uid(2);
    const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);
    let unlinkAttempted = false;
    const e = makeEnv(ws.home, {
      routes,
      fsOverrides: {
        unlink: async (orig, p, ...r) => {
          if (sameCanonicalPath(p, raceFile)) {
            unlinkAttempted = true;
            await orig(p, ...r).catch(() => {});
            return orig(p, ...r);
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', raceFile], e.deps);
    const code = await runCli(['send', targetId, '--file', raceFile], e.deps);

    assert.equal(unlinkAttempted, true, 'send must attempt to unlink the consumed file');
    assert.equal(code, EXIT.PENDING);
    assert.deepEqual(e.err, []);
  });
});

test('L2 question --file keeps input file in messages/ when first attempt is rejected (HTTP 401)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-question-401-', async (ws) => {
    const mainId = uid(1), childId = uid(2), projId = uid(10), roleId = uid(12);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'sessions', `${childId}.json`), {
      formatVersion: FORMAT_VERSION,
      membership: { projectId: projId, roleId, mainSessionId: mainId, mainHost: COMP_MAIN, projectName: 'DemoProj' },
      ledger: {},
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const qFile = path.join(ws.messagesDir, 'q-401.txt');
    await fsp.writeFile(qFile, 'Blocked by auth\n', 'utf8');

    const e = makeEnv(ws.home, {
      routes: { [`POST ${msgsPath(mainId)}`]: { status: 401, json: { error: 'unauthorized' } } },
      env: { FACTORY_SESSION_ID: childId },
    });
    assertStateInTemp(ws.home, ['question', '--file', qFile], e.deps);
    assert.equal(await runCli(['question', '--file', qFile], e.deps), EXIT.FAIL);
    assert.ok(e.out.some((l) => l.includes('FAILED(AUTH)')), e.out.join('\n'));
    assert.equal(exists(qFile), true, 'rejected question --file must keep input file');
  });
});

test('L2 answer --file keeps input file on 401/403 rejection and deletes it on subsequent accepted send', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l2-answer-rej-', async (ws) => {
    const mainId = uid(1), childId = uid(2), seatRoleId = uid(12), qId = uid(335);
    await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId,
      childId,
      seatRoleId,
      questions: [{
        questionId: qId,
        eventId: uid(336),
        roleId: seatRoleId,
        childName: 'Worker',
        sessionId: childId,
        text: 'Which option?',
        receivedAt: new Date(T0 - 5 * MIN).toISOString(),
        ack: null,
        answer: null,
      }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const aFile = path.join(ws.messagesDir, 'a-rej.txt');
    await fsp.writeFile(aFile, 'Option C\n', 'utf8');
    const argv = ['answer', qId, '--source', 'user', '--file', aFile];

    // 401 -> exit 1, file kept
    const e401 = makeEnv(ws.home, {
      routes: { [`POST ${msgsPath(childId)}`]: { status: 401, json: { error: 'unauthorized' } } },
      env: { FACTORY_SESSION_ID: mainId },
    });
    assertStateInTemp(ws.home, argv, e401.deps);
    assert.equal(await runCli(argv, e401.deps), EXIT.FAIL);
    assert.ok(e401.out.some((l) => l.includes('FAILED(AUTH)')), e401.out.join('\n'));
    assert.equal(exists(aFile), true, '401 rejected answer --file must keep input file');

    // 403+403 -> exit 1, file kept
    const e403 = makeEnv(ws.home, {
      routes: {
        [`POST ${msgsPath(childId)}`]: { status: 403, json: { error: 'forbidden' } },
        'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
      },
      env: { FACTORY_SESSION_ID: mainId },
      uuidStart: 200,
    });
    assert.equal(await runCli(argv, e403.deps), EXIT.FAIL);
    assert.ok(e403.out.some((l) => l.includes('FAILED(NO_ACCESS)')), e403.out.join('\n'));
    assert.equal(exists(aFile), true, '403 rejected answer --file must keep input file');

    // 200 -> exit 3, file deleted
    const e200 = makeEnv(ws.home, {
      routes: okPost(childId),
      env: { FACTORY_SESSION_ID: mainId },
      uuidStart: 300,
    });
    assert.equal(await runCli(argv, e200.deps), EXIT.PENDING);
    assert.equal(exists(aFile), false, 'accepted answer --file must delete input file');
  });
});

test('L2 question --file and answer --file deletion follows own result regardless of other reported failures', { timeout: CASE_MS }, async () => {
  // 1) question --file: own exit 3 with another reported event failing (UNVERIFIABLE -> exit 4) -> file REMOVED
  await withTempHome('wsr-l2-q-own3-other4-', async (ws) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3), projId = uid(10), roleId = uid(12);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'sessions', `${childId}.json`), {
      formatVersion: FORMAT_VERSION,
      membership: { projectId: projId, roleId, mainSessionId: mainId, mainHost: COMP_MAIN, projectName: 'DemoProj' },
      ledger: {},
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(561),
      hasProjectId: true,
      projectId: '-',
      targetId: otherId,
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 70 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const qFile = path.join(ws.messagesDir, 'q-own-ok.txt');
    await fsp.writeFile(qFile, 'Own question succeeds\n', 'utf8');

    const e = makeEnv(ws.home, {
      routes: {
        ...okPost(mainId),
        [`GET ${msgsPath(otherId)}`]: { status: 403, json: { error: 'forbidden' } },
      },
      env: { FACTORY_SESSION_ID: childId },
    });
    assertStateInTemp(ws.home, ['question', '--file', qFile], e.deps);
    assert.equal(await runCli(['question', '--file', qFile], e.deps), EXIT.UNPROVEN);
    assert.equal(exists(qFile), false, 'question --file must be deleted when own exit is 3 despite other report exit 4');
  });

  // 2) question --file: own exit 1 (401) with another reported event succeeding (held CONFIRMED -> reportExit 0) -> file KEPT
  await withTempHome('wsr-l2-q-own1-other0-', async (ws) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3), projId = uid(10), roleId = uid(12);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'sessions', `${childId}.json`), {
      formatVersion: FORMAT_VERSION,
      membership: { projectId: projId, roleId, mainSessionId: mainId, mainHost: COMP_MAIN, projectName: 'DemoProj' },
      ledger: {},
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(562),
      hasProjectId: true,
      projectId: '-',
      targetId: otherId,
      state: 'DONE',
      endState: 'CONFIRMED',
      reportPending: true,
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const qFile = path.join(ws.messagesDir, 'q-own-rej.txt');
    await fsp.writeFile(qFile, 'Own question rejected\n', 'utf8');

    const e = makeEnv(ws.home, {
      routes: { [`POST ${msgsPath(mainId)}`]: { status: 401, json: { error: 'unauthorized' } } },
      env: { FACTORY_SESSION_ID: childId },
    });
    assertStateInTemp(ws.home, ['question', '--file', qFile], e.deps);
    assert.equal(await runCli(['question', '--file', qFile], e.deps), EXIT.FAIL);
    assert.equal(exists(qFile), true, 'question --file must be kept when own exit is 1 even if another report succeeded');
  });

  // 3) answer --file: own exit 3 with another reported event failing (UNVERIFIABLE -> exit 4) -> file REMOVED
  await withTempHome('wsr-l2-a-own3-other4-', async (ws) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3), seatRoleId = uid(12), qId = uid(337);
    await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId,
      childId,
      seatRoleId,
      questions: [{
        questionId: qId,
        eventId: uid(338),
        roleId: seatRoleId,
        childName: 'Worker',
        sessionId: childId,
        text: 'Need answer',
        receivedAt: new Date(T0 - 5 * MIN).toISOString(),
        ack: null,
        answer: null,
      }],
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(563),
      hasProjectId: true,
      projectId: '-',
      targetId: otherId,
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 70 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const aFile = path.join(ws.messagesDir, 'a-own-ok.txt');
    await fsp.writeFile(aFile, 'Own answer succeeds\n', 'utf8');

    const e = makeEnv(ws.home, {
      routes: {
        ...okPost(childId),
        [`GET ${msgsPath(otherId)}`]: { status: 403, json: { error: 'forbidden' } },
      },
      env: { FACTORY_SESSION_ID: mainId },
    });
    const argv = ['answer', qId, '--source', 'user', '--file', aFile];
    assertStateInTemp(ws.home, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.UNPROVEN);
    assert.equal(exists(aFile), false, 'answer --file must be deleted when own exit is 3 despite other report exit 4');
  });

  // 4) answer --file: own exit 1 (401) with another reported event failing (UNVERIFIABLE -> exit 4) -> file KEPT
  await withTempHome('wsr-l2-a-own1-other4-', async (ws) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3), seatRoleId = uid(12), qId = uid(339);
    await createActiveProjectWithSeat({
      stateDir: ws.stateDir,
      mainId,
      childId,
      seatRoleId,
      questions: [{
        questionId: qId,
        eventId: uid(340),
        roleId: seatRoleId,
        childName: 'Worker',
        sessionId: childId,
        text: 'Need answer',
        receivedAt: new Date(T0 - 5 * MIN).toISOString(),
        ack: null,
        answer: null,
      }],
    });
    await writeOutboxEntry(ws.stateDir, {
      eventId: uid(564),
      hasProjectId: true,
      projectId: '-',
      targetId: otherId,
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 70 * MIN).toISOString(),
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 70 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const aFile = path.join(ws.messagesDir, 'a-own-rej.txt');
    await fsp.writeFile(aFile, 'Own answer rejected\n', 'utf8');

    const e = makeEnv(ws.home, {
      routes: {
        [`POST ${msgsPath(childId)}`]: { status: 401, json: { error: 'unauthorized' } },
        [`GET ${msgsPath(otherId)}`]: { status: 403, json: { error: 'forbidden' } },
      },
      env: { FACTORY_SESSION_ID: mainId },
    });
    const argv = ['answer', qId, '--source', 'user', '--file', aFile];
    assertStateInTemp(ws.home, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.UNPROVEN);
    assert.equal(exists(aFile), true, 'answer --file must be kept when own exit is 1 even when another report raises exit to 4');
  });
});

test('L6 message file overwritten during send --file stays with new content while unchanged file is deleted', { timeout: CASE_MS }, async () => {
  const targetId = uid(2);
  const baseRoutes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);

  // Baseline: unchanged file is deleted
  let baseCode, baseOut;
  await withTempHome('wsr-l6-send-base-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const fp = path.join(ws.messagesDir, 'msg.txt');
    await fsp.writeFile(fp, 'first msg\n', 'utf8');
    const e = makeEnv(ws.home, { routes: baseRoutes, uuidStart: 200 });
    assertStateInTemp(ws.home, ['send', targetId, '--file', fp], e.deps);
    baseCode = await runCli(['send', targetId, '--file', fp], e.deps);
    baseOut = e.out;
    assert.equal(exists(fp), false, 'unchanged message file must still be deleted');
  });

  // Overwritten during POST with different-length and same-length bytes -> file stays with new bytes
  for (const [label, replacement] of [
    ['different length', 'replacement message written while sending\n'],
    ['same length', 'other msg\n'],
  ]) {
    await withTempHome('wsr-l6-send-overwrite-', async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      await fsp.mkdir(ws.messagesDir, { recursive: true });
      const fp = path.join(ws.messagesDir, 'msg.txt');
      await fsp.writeFile(fp, 'first msg\n', 'utf8');

      const routes = {
        ...baseRoutes,
        [`POST ${msgsPath(targetId)}`]: async () => {
          await fsp.writeFile(fp, replacement, 'utf8');
          return { status: 200, json: { ok: true } };
        },
      };
      const e = makeEnv(ws.home, { routes, uuidStart: 200 });
      assertStateInTemp(ws.home, ['send', targetId, '--file', fp], e.deps);
      const code = await runCli(['send', targetId, '--file', fp], e.deps);

      assert.equal(code, baseCode, `${label}: exit code must stay unchanged`);
      assert.deepEqual(e.out, baseOut, `${label}: stdout must stay unchanged`);
      assert.deepEqual(e.err, [], `${label}: stderr must stay empty`);
      assert.equal(exists(fp), true, `${label}: overwritten file must not be deleted`);
      assert.equal(await fsp.readFile(fp, 'utf8'), replacement, `${label}: new content must remain intact`);
    });
  }

  // Unreadable at deletion time -> file stays, exit code and output stay unchanged
  await withTempHome('wsr-l6-send-unreadable-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const fp = path.join(ws.messagesDir, 'msg.txt');
    await fsp.writeFile(fp, 'first msg\n', 'utf8');

    let readCount = 0;
    const e = makeEnv(ws.home, {
      routes: baseRoutes,
      uuidStart: 200,
      fsOverrides: {
        readFile: async (orig, p, ...r) => {
          if (sameCanonicalPath(p, fp)) {
            readCount += 1;
            if (readCount >= 2) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' });
          }
          return orig(p, ...r);
        },
      },
    });
    assertStateInTemp(ws.home, ['send', targetId, '--file', fp], e.deps);
    const code = await runCli(['send', targetId, '--file', fp], e.deps);

    assert.equal(readCount, 2, 'deletion check must re-read the file before unlinking');
    assert.equal(code, baseCode);
    assert.deepEqual(e.out, baseOut);
    assert.deepEqual(e.err, []);
    assert.equal(exists(fp), true, 'file that cannot be re-read must stay');
    assert.equal(await fsp.readFile(fp, 'utf8'), 'first msg\n');
  });
});

test('L6 message file overwritten during team add --text-file stays with new content while unchanged file is deleted', { timeout: CASE_MS }, async () => {
  const mainId = uid(1), existingId = uid(2), newChildId = uid(3);
  const baseRoutes = makeSessionRoutes([
    { id: mainId, title: 'Main', computerId: COMP_MAIN },
    { id: newChildId, title: 'NewChild', computerId: COMP_MAIN },
  ]);

  let baseCode, baseOut;
  await withTempHome('wsr-l6-team-base-', async (ws) => {
    await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId, childId: existingId });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const taskFile = path.join(ws.messagesDir, 'task.txt');
    await fsp.writeFile(taskFile, 'Build module X\n', 'utf8');

    const e = makeEnv(ws.home, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, uuidStart: 250 });
    const argv = ['team', 'add', '--existing', newChildId, '--model', 'unchanged', '--text-file', taskFile];
    assertStateInTemp(ws.home, argv, e.deps);
    baseCode = await runCli(argv, e.deps);
    baseOut = e.out;
    assert.equal(baseCode, EXIT.OK, JSON.stringify(e.err));
    assert.equal(exists(taskFile), false, 'unchanged team add --text-file must still be deleted');
  });

  await withTempHome('wsr-l6-team-overwrite-', async (ws) => {
    await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId, childId: existingId });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const taskFile = path.join(ws.messagesDir, 'task.txt');
    await fsp.writeFile(taskFile, 'Build module X\n', 'utf8');
    const replacement = 'Build module Y\n';

    const routes = {
      ...baseRoutes,
      [`POST ${msgsPath(newChildId)}`]: async () => {
        await fsp.writeFile(taskFile, replacement, 'utf8');
        return { status: 200, json: { ok: true } };
      },
    };
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId }, uuidStart: 250 });
    const argv = ['team', 'add', '--existing', newChildId, '--model', 'unchanged', '--text-file', taskFile];
    assertStateInTemp(ws.home, argv, e.deps);
    const code = await runCli(argv, e.deps);

    assert.equal(code, baseCode);
    assert.deepEqual(e.out, baseOut);
    assert.deepEqual(e.err, []);
    assert.equal(exists(taskFile), true, 'overwritten team add --text-file must stay');
    assert.equal(await fsp.readFile(taskFile, 'utf8'), replacement);
  });
});

test('L6 message file overwritten during receive --file stays with new content', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-l6-recv-overwrite-', async (ws) => {
    const mainId = uid(1), childId = uid(2);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const msgFile = path.join(ws.messagesDir, 'recv.txt');
    const msgBody = buildMessage({
      typ: 'MSG', eventId: uid(590), from: mainId, target: childId, name: 'Main', text: 'first incoming',
    }).body;
    const replacement = 'second incoming written concurrently\n';
    await fsp.writeFile(msgFile, msgBody, 'utf8');

    const routes = {
      [`POST ${msgsPath(mainId)}`]: async () => {
        await fsp.writeFile(msgFile, replacement, 'utf8');
        return { status: 200, json: { ok: true } };
      },
    };
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: childId } });
    assertStateInTemp(ws.home, ['receive', '--file', msgFile], e.deps);
    const code = await runCli(['receive', '--file', msgFile], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.err, []);
    assert.equal(exists(msgFile), true, 'overwritten receive --file must stay');
    assert.equal(await fsp.readFile(msgFile, 'utf8'), replacement);
  });
});
