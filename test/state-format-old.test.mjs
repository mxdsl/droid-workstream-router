import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION } from '../workstream-router/bin/state.mjs';
import { runUpdateCheck } from '../workstream-router/bin/update-check.mjs';
import { buildMessage } from '../workstream-router/bin/delivery.mjs';
import { DEFAULT_MAIN_RECORD } from './helpers/main-handoff.mjs';
import { isFsWrite } from '../test-helpers/fs-writes.mjs';
import {
  CASE_MS, COMP_MAIN, DAY, MIN, T0, assertStateInTemp, createActiveProjectWithSeat,
  makeD1Record, makeEnv, makeSessionRoutes, readJson, sameCanonicalPath, setMtime,
  setupUpdateCheckFixture, snapshotDir, stateDirWriteCalls, uid, withTempHome, writeFormat,
  writeJson, writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';

const EXIT_OLD_FORMAT = 8;
const QUESTION_ID = uid(5);
const HANDOFF_ID = uid(4);

function writeCalls(fsCalls) {
  return fsCalls
    .filter(([name, ...args]) => isFsWrite(name, args))
    .map(([name, p]) => `${name}(${p})`);
}

async function writeFullOldState(ws, version, {
  omitStateDirId = false,
  emptyStateDirId = false,
} = {}) {
  const mainId = uid(1);
  const childId = uid(2);
  const projId = uid(10);
  const stateDirId = emptyStateDirId ? '' : uid(901);

  await writeFormat(ws.stateDir, version, {
    stateDirId,
    omitStateDirId,
  });
  await writeJson(path.join(ws.stateDir, 'config.json'), {
    formatVersion: version,
    hostComputerId: COMP_MAIN,
  });
  await writeJson(path.join(ws.stateDir, 'projects', `${projId}.json`), {
    formatVersion: version,
    projectId: projId,
    name: 'LegacyProj',
    status: 'ACTIVE',
    stateHost: COMP_MAIN,
    stateDirId: uid(901),
    main: { roleId: uid(11), sessionId: mainId },
    slots: [],
    questions: [],
    ledger: {},
  });
  await writeOutboxEntry(ws.stateDir, {
    eventId: uid(20),
    formatVersion: version,
    targetId: childId,
    deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
    attempts: [],
    state: 'OPEN',
    endState: null,
  });
  await writeJson(path.join(ws.stateDir, 'sessions', `${childId}.json`), {
    formatVersion: version,
    membership: null,
    ledger: {},
  });
  await fsp.mkdir(ws.messagesDir, { recursive: true });
  const msgFile = path.join(ws.messagesDir, 'keep-old.txt');
  await fsp.writeFile(msgFile, 'do not touch on old format\n', 'utf8');
  await setMtime(msgFile, T0 - 8 * DAY);

  const uc = await setupUpdateCheckFixture(ws.home, ws.stateDir);
  // This folder has no seat and no handoff, so the child session also stands in for the stranger and the successor.
  return { mainId, childId, strangerId: childId, successorId: childId, projId, ...uc };
}

async function writeOldStateWithSeats(ws, version) {
  const base = await writeFullOldState(ws, version);
  const { mainId, childId } = base;
  const strangerId = uid(3);
  const successorId = uid(6);
  const until = new Date(T0 + 30 * MIN).toISOString();
  const { proj, projFile, projId, seatRoleId } = await createActiveProjectWithSeat({
    stateDir: ws.stateDir,
    mainId,
    childId,
    passcode: 'kw-1',
    formatVersion: version,
    slotEvents: [{
      eventId: uid(42),
      typ: 'HANDOFF',
      kind: 'slot',
      handoffId: HANDOFF_ID,
      target: { sessionId: successorId, name: 'Successor' },
      header: `[wsr/1 HANDOFF e=${uid(42)} p=${base.projId} f=${mainId} t=${successorId} r=${uid(12)} len=1 sha=0000000000000000]`,
      body: 'offer',
      state: 'PLANNED',
      endState: null,
      attempts: [{ at: new Date(T0 - 55 * MIN).toISOString(), class: 'ok', status: 200 }],
      createdAt: new Date(T0 - 55 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 5 * MIN).toISOString(),
    }],
    questions: [{
      questionId: QUESTION_ID,
      eventId: uid(41),
      roleId: uid(12),
      sessionId: childId,
      childName: 'Worker',
      text: 'Open question',
      receivedAt: new Date(T0 - 10 * MIN).toISOString(),
      answer: null,
    }],
    handoffs: [{
      handoffId: HANDOFF_ID,
      seq: 1,
      roleId: uid(12),
      from: childId,
      to: successorId,
      toHost: COMP_MAIN,
      until: new Date(T0 - 5 * MIN).toISOString(),
      record: null,
      openAtStart: [],
      beforeStart: [],
      state: 'OFFER',
      reason: null,
      createdAt: new Date(T0 - 5 * MIN).toISOString(),
      switchedAt: null,
    }],
  });
  proj.slots.push({
    roleId: uid(13),
    name: 'Starter',
    sessionId: uid(7),
    hostComputerId: COMP_MAIN,
    state: 'MODEL',
    models: { orchestrator: 'model-orch', agent: 'model-orch' },
    events: [],
  });
  await writeJson(projFile, proj);
  await writeJson(path.join(ws.stateDir, 'sessions', `${childId}.json`), {
    formatVersion: version,
    sessionId: childId,
    membership: {
      projectId: projId,
      roleId: seatRoleId,
      mainSessionId: mainId,
      mainHost: COMP_MAIN,
      projectName: proj.name,
    },
  });
  await writeJson(path.join(ws.stateDir, 'sessions', `${successorId}.json`), {
    formatVersion: version,
    sessionId: successorId,
    handoff: {
      handoffId: HANDOFF_ID,
      seq: 1,
      projectId: projId,
      projectName: proj.name,
      roleId: seatRoleId,
      mainSessionId: mainId,
      mainHost: COMP_MAIN,
      until,
      phase: 'RECORD',
      record: makeD1Record(),
      ok: [],
    },
  });
  const { ev, filePath } = await writeOutboxEntry(ws.stateDir, {
    eventId: uid(21), formatVersion: version, targetId: strangerId, endState: null,
  });
  await writeJson(filePath, { ...ev, state: undefined });
  return { ...base, strangerId, successorId };
}

async function writeOldStateWithGermanWords(ws, version) {
  const base = await writeFullOldState(ws, version);
  const projPath = path.join(ws.stateDir, 'projects', `${base.projId}.json`);
  const proj = await readJson(projPath);
  await writeJson(projPath, { ...proj, status: 'AKTIV' });
  await writeJson(path.join(ws.stateDir, 'projects', `${uid(11)}.json`), {
    formatVersion: version,
    projectId: uid(11),
    name: 'LegacyClosedProj',
    status: 'GESCHLOSSEN',
    closedReason: 'MAIN_ARCHIVIERT',
    stateHost: COMP_MAIN,
    stateDirId: uid(901),
    main: { roleId: uid(13), sessionId: uid(3) },
    slots: [],
    questions: [],
    ledger: {},
  });
  await writeOutboxEntry(ws.stateDir, {
    eventId: uid(20),
    formatVersion: version,
    targetId: base.childId,
    deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
    attempts: [],
    state: 'ENDE',
    endState: 'BESTÄTIGT',
  });
  await writeJson(path.join(ws.stateDir, 'sessions', `${base.childId}.json`), {
    formatVersion: version,
    membership: null,
    uebergabeNr: 1,
    handoff: { phase: 'BESTAETIGT' },
    ledger: {},
  });
  return base;
}

function assertOldFormatStderr(errLines, version, stateDir) {
  assert.ok(
    errLines.length >= 2,
    `expected at least 2 stderr lines for OUTDATED_FORMAT, got: ${JSON.stringify(errLines)}`,
  );
  assert.equal(
    errLines[0].startsWith(`OUTDATED_FORMAT: state format ${version} is no longer supported`),
    true,
    `stderr line 1 mismatch: ${JSON.stringify(errLines[0])}`,
  );
  assert.equal(
    errLines[1].includes(stateDir) && errLines[1].includes('wsr start'),
    true,
    `stderr line 2 must mention ${stateDir} and "wsr start", got: ${JSON.stringify(errLines[1])}`,
  );
}

test(`F1/F2/F3 status exits 8 with OUTDATED_FORMAT and byte-identical state on formats 2..${FORMAT_VERSION - 1}`, { timeout: CASE_MS }, async () => {
  for (const writeState of [writeFullOldState, writeOldStateWithGermanWords]) {
    for (let ver = 2; ver < FORMAT_VERSION; ver += 1) {
      await withTempHome(`wsr-f1-v${ver}-`, async (ws) => {
        const { mainId, childId, updateCheck, spawnCalls } = await writeState(ws, ver);
        const before = await snapshotDir(ws.stateDir);
        const routes = makeSessionRoutes([
          { id: mainId, title: 'Main', computerId: COMP_MAIN },
          { id: childId, title: 'Child', computerId: COMP_MAIN },
        ]);

        const e = makeEnv(ws.home, { routes, updateCheck, env: { FACTORY_SESSION_ID: mainId } });
        assertStateInTemp(ws.home, ['status'], e.deps);
        const code = await runCli(['status'], e.deps);

        assert.equal(code, EXIT_OLD_FORMAT, `format ${ver}: expected exit 8, got ${code}; err=${JSON.stringify(e.err)}`);
        assert.deepEqual(e.out, [], `format ${ver}: stdout must be empty`);
        assertOldFormatStderr(e.err, ver, ws.stateDir);
        assert.equal(e.calls.length, 0, `format ${ver}: expected 0 fetch calls`);
        assert.equal(e.execFileCalls.length, 0, `format ${ver}: expected 0 execFile calls`);
        assert.equal(spawnCalls.length, 0, `format ${ver}: expected 0 spawn calls`);
        assert.deepEqual(writeCalls(e.fsCalls), [], `format ${ver}: expected 0 writes`);
        assert.deepEqual(await snapshotDir(ws.stateDir), before, `format ${ver}: state dir must stay byte-identical`);
      });
    }
  }
});

// The format is refused before the project, the caller or the input is looked at.
// These folders differ in just that: a change that looks first and writes something fails here.
const OLD_STATES = [
  { name: 'empty project', versions: [6, 7], write: writeFullOldState },
  { name: 'seats, question and handoff', versions: [6], write: writeOldStateWithSeats },
  { name: 'German state words', versions: [7], write: writeOldStateWithGermanWords },
];

const RECEIVE_INPUT = {
  name: 'recv-in.txt',
  content: ({ mainId, childId }) => buildMessage({
    typ: 'MSG', eventId: uid(301), from: childId, target: mainId, name: 'Child', text: 'hi',
  }).body,
};
const TEAM_ADD_INPUT = { name: 'team-in.txt', content: () => 'task text\n' };
const MAIN_RECORD_INPUT = { name: 'main-rec.json', content: () => JSON.stringify(DEFAULT_MAIN_RECORD) };
const SEAT_RECORD_INPUT = { name: 'seat-rec.json', content: () => JSON.stringify(makeD1Record()) };

const OLD_FORMAT_COMMANDS = [
  { label: 'status --dry', argv: () => ['status', '--dry'] },
  { label: 'status <target> --dry', argv: ({ strangerId }) => ['status', strangerId, '--dry'] },
  { label: 'status --dry --json', argv: () => ['status', '--dry', '--json'] },
  { label: 'status --json', argv: () => ['status', '--json'] },
  { label: 'list', argv: () => ['list'] },
  { label: 'messages', argv: () => ['messages'] },
  { label: 'start', argv: () => ['start'] },
  { label: 'update-check', argv: () => ['update-check'] },
  { label: 'uninstall --json', argv: () => ['uninstall', '--json'], withFakeDroid: true },
  { label: 'tick', argv: () => ['tick'], silent: true },
  { label: 'direct runUpdateCheck', run: (deps) => runUpdateCheck([], deps), silent: true },
  {
    label: 'send --file <existing>',
    input: { name: 'send-in.txt', content: () => 'payload\n' },
    argv: ({ strangerId, inputPath }) => ['send', strangerId, '--file', inputPath],
  },
  {
    label: 'send --file <missing>',
    input: { name: 'send-missing.txt' },
    argv: ({ strangerId, inputPath }) => ['send', strangerId, '--file', inputPath],
  },
  {
    label: 'receive --file <existing>',
    input: RECEIVE_INPUT,
    argv: ({ inputPath }) => ['receive', '--file', inputPath],
  },
  {
    label: 'team add --existing --text-file <existing>',
    input: TEAM_ADD_INPUT,
    argv: ({ strangerId, inputPath }) => ['team', 'add', '--existing', strangerId, '--model', 'unchanged', '--text-file', inputPath],
  },
  {
    label: 'handoff new <seat> --file <missing>',
    input: { name: 'missing-handoff.json' },
    argv: ({ inputPath }) => ['handoff', 'new', 'Worker', '--file', inputPath, '--passcode', 'kw-1'],
  },
  {
    label: 'handoff new <seat> --file <missing> --replace',
    input: { name: 'missing-handoff.json' },
    argv: ({ inputPath }) => ['handoff', 'new', 'Worker', '--file', inputPath, '--passcode', 'kw-1', '--replace'],
  },
  {
    label: 'handoff new --main --file <missing>',
    input: { name: 'missing-handoff.json' },
    argv: ({ inputPath }) => ['handoff', 'new', '--main', '--file', inputPath],
  },
  {
    // Format is checked before the missing API key.
    label: 'handoff new --main --file <missing> --dry (no key)',
    input: { name: 'missing-handoff.json' },
    argv: ({ inputPath }) => ['handoff', 'new', '--main', '--file', inputPath, '--model', 'model-orch', '--dry'],
    env: { FACTORY_API_KEY: '' },
  },
  {
    label: 'handoff new --main --file <existing> --dry (no key)',
    input: MAIN_RECORD_INPUT,
    argv: ({ inputPath }) => ['handoff', 'new', '--main', '--file', inputPath, '--model', 'model-orch', '--dry'],
    env: { FACTORY_API_KEY: '' },
  },
  {
    label: 'handoff new <seat> --file <existing> --model --dry',
    input: SEAT_RECORD_INPUT,
    argv: ({ inputPath }) => ['handoff', 'new', 'Worker', '--file', inputPath, '--passcode', 'kw-1', '--model', 'model-orch', '--dry'],
  },
  {
    label: 'handoff new --main --file <existing> --dry',
    input: MAIN_RECORD_INPUT,
    argv: ({ inputPath }) => ['handoff', 'new', '--main', '--file', inputPath, '--model', 'model-orch', '--dry'],
  },
  {
    label: 'handoff new --main --file <incomplete> --dry',
    input: { name: 'bad-rec.json', content: () => '{"task":"only one key"}' },
    argv: ({ inputPath }) => ['handoff', 'new', '--main', '--file', inputPath, '--model', 'model-orch', '--dry'],
  },
  {
    label: 'handoff start <seat> --file <missing>',
    input: { name: 'missing-handoff.json' },
    argv: ({ inputPath }) => ['handoff', 'start', 'Worker', '--to', uid(3), '--file', inputPath, '--passcode', 'kw-1'],
  },
  { label: 'handoff main-switch', argv: () => ['handoff', 'main-switch', 'Worker'] },
  { label: 'handoff main-switch --dry', argv: () => ['handoff', 'main-switch', 'Worker', '--dry'] },
  { label: 'list --dry', argv: () => ['list', '--dry'] },
  { label: 'replies --dry', argv: ({ strangerId }) => ['replies', strangerId, '--dry'] },
  { label: 'host set --dry', argv: () => ['host', 'set', COMP_MAIN, '--dry'] },
  { label: 'model set --force --dry', argv: ({ childId }) => ['model', 'set', childId, 'model-orch', '--force', '--dry'] },
  { label: 'model set <own session> --dry', argv: ({ mainId }) => ['model', 'set', mainId, 'model-orch', '--dry'] },
  { label: 'model set --dry', argv: ({ childId }) => ['model', 'set', childId, 'model-orch', '--dry'] },
  {
    label: 'receive --file <existing> --dry',
    input: RECEIVE_INPUT,
    argv: ({ inputPath }) => ['receive', '--file', inputPath, '--dry'],
  },
  { label: 'receive <text> --dry', argv: () => ['receive', 'not a wsr msg', '--dry'] },
  { label: 'detach --dry', argv: () => ['detach', '--dry'], caller: 'childId' },
  { label: 'archive-self --dry', argv: () => ['archive-self', '--dry'], caller: 'childId' },
  { label: 'archive-self --dry (main)', argv: () => ['archive-self', '--dry'] },
  { label: 'project close --dry', argv: () => ['project', 'close', '--dry'] },
  { label: 'project close --dry (other session)', argv: () => ['project', 'close', '--dry'], env: { FACTORY_SESSION_ID: uid(3) } },
  { label: 'uninstall --dry', argv: () => ['uninstall', '--dry'], withFakeDroid: true },
  { label: 'start --dry', argv: () => ['start', '--dry'] },
  { label: 'start --dry (other session)', argv: () => ['start', '--dry'], env: { FACTORY_SESSION_ID: uid(3) } },
  {
    label: 'team add --template --text-file <existing> --dry',
    input: TEAM_ADD_INPUT,
    argv: ({ inputPath }) => ['team', 'add', '--template', 'custom', '--text-file', inputPath, '--model', 'model-orch', '--agent-model', 'model-orch', '--dry'],
  },
  {
    label: 'team add --existing --text-file <existing> --force --dry',
    input: TEAM_ADD_INPUT,
    argv: ({ strangerId, inputPath }) => ['team', 'add', '--existing', strangerId, '--text-file', inputPath, '--model', 'model-orch', '--force', '--dry'],
  },
  {
    label: 'team add --existing --text-file <existing> --dry',
    input: TEAM_ADD_INPUT,
    argv: ({ strangerId, inputPath }) => ['team', 'add', '--existing', strangerId, '--text-file', inputPath, '--model', 'model-orch', '--dry'],
  },
  { label: 'team show --dry', argv: () => ['team', 'show', 'Worker', '--dry'] },
  { label: 'team resolve --dry', argv: ({ strangerId }) => ['team', 'resolve', 'Starter', '--session', strangerId, '--dry'] },
  { label: 'team cancel --dry', argv: () => ['team', 'cancel', 'Starter', '--dry'] },
  { label: 'team drop --dry', argv: () => ['team', 'drop', 'Starter', '--dry'] },
  { label: 'team continue --force --dry', argv: () => ['team', 'continue', 'Starter', '--force', '--dry'] },
  { label: 'team continue --dry', argv: () => ['team', 'continue', 'Starter', '--dry'] },
  { label: 'team release --dry', argv: () => ['team', 'release', 'Worker', '--dry'] },
  { label: 'handoff --dry', argv: () => ['handoff', '--dry'] },
  { label: 'handoff ask --dry', argv: () => ['handoff', 'ask', 'Worker', '--dry'] },
  { label: 'handoff abort <seat> --dry', argv: () => ['handoff', 'abort', 'Worker', '--dry'] },
  { label: 'handoff abort --main --dry', argv: () => ['handoff', 'abort', '--main', '--dry'] },
  {
    label: 'handoff start <seat> --file <missing> --dry',
    input: { name: 'missing-handoff.json' },
    argv: ({ inputPath }) => ['handoff', 'start', 'Worker', '--to', uid(3), '--file', inputPath, '--passcode', 'kw-1', '--dry'],
  },
  {
    label: 'handoff start <seat> --file <existing> --dry',
    input: SEAT_RECORD_INPUT,
    argv: ({ inputPath }) => ['handoff', 'start', 'Worker', '--to', uid(3), '--file', inputPath, '--passcode', 'kw-1', '--dry'],
  },
  { label: 'handoff confirm --dry', argv: () => ['handoff', 'confirm', HANDOFF_ID.slice(0, 8), '--dry'], caller: 'successorId' },
  { label: 'question --dry', argv: () => ['question', 'Need input', '--dry'], caller: 'childId' },
  { label: 'questions --dry', argv: () => ['questions', '--dry'] },
  { label: 'answer --dry', argv: () => ['answer', QUESTION_ID.slice(0, 8), '--source', 'user', 'Done', '--dry'] },
];

for (const row of OLD_FORMAT_COMMANDS) {
  test(`old format (6, 7): ${row.label} exits 8 with byte-identical state`, { timeout: CASE_MS }, async () => {
    for (const state of OLD_STATES) {
      for (const ver of state.versions) {
        await withTempHome(`wsr-old-v${ver}-`, async (ws) => {
          const { mainId, childId, strangerId, successorId, updateCheck, spawnCalls } = await state.write(ws, ver);
          const ids = { mainId, childId, strangerId, successorId };
          const inputPath = row.input ? path.join(ws.workDir, row.input.name) : null;
          if (row.input?.content) {
            await fsp.writeFile(inputPath, row.input.content(ids), 'utf8');
          }
          const before = await snapshotDir(ws.stateDir);
          const routes = makeSessionRoutes(
            [...new Set(Object.values(ids))].map((id) => ({
              id,
              title: id === mainId ? 'Main' : 'Child',
              computerId: COMP_MAIN,
            })),
          );
          const argv = row.argv ? row.argv({ ws, ...ids, inputPath }) : [];
          const e = makeEnv(ws.home, {
            routes,
            updateCheck,
            withFakeDroid: Boolean(row.withFakeDroid),
            env: { FACTORY_SESSION_ID: ids[row.caller ?? 'mainId'], ...row.env },
          });
          assertStateInTemp(ws.home, argv, e.deps);
          const code = row.run ? await row.run(e.deps) : await runCli(argv, e.deps);
          const ctx = `${row.label} (${state.name}, format ${ver})`;

          assert.equal(code, EXIT_OLD_FORMAT, `${ctx}: expected exit 8, got ${code}; err=${JSON.stringify(e.err)}`);
          assert.deepEqual(e.out, [], `${ctx}: stdout must be empty`);
          if (row.silent) {
            assert.deepEqual(e.err, [], `${ctx}: stderr must be empty`);
          } else {
            assertOldFormatStderr(e.err, ver, ws.stateDir);
          }
          assert.equal(e.calls.length, 0, `${ctx}: expected 0 fetch calls`);
          assert.equal(e.execFileCalls.length, 0, `${ctx}: expected 0 execFile calls`);
          assert.equal(spawnCalls.length, 0, `${ctx}: expected 0 spawn calls`);
          assert.deepEqual(writeCalls(e.fsCalls), [], `${ctx}: expected 0 writes`);
          if (inputPath) {
            const fmtPath = path.join(ws.stateDir, 'format.json');
            const readFmtIdx = e.fsCalls.findIndex(([op, p]) => op === 'readFile' && p !== undefined && sameCanonicalPath(p, fmtPath));
            const readInputIdx = e.fsCalls.findIndex(([op, p]) => (op === 'readFile' || op === 'open') && p !== undefined && sameCanonicalPath(p, inputPath));
            assert.ok(readFmtIdx >= 0, `${ctx}: format.json must be read`);
            assert.equal(readInputIdx, -1, `${ctx}: input file must not be read or opened (seen at fs call ${readInputIdx})`);
          }
          assert.deepEqual(await snapshotDir(ws.stateDir), before, `${ctx}: state dir must stay byte-identical`);
        });
      }
    }
  });
}

const OLD_FORMAT_USAGE_COMMANDS = [
  { label: 'send <id> <text> --dry', argv: ({ strangerId }) => ['send', strangerId, 'hello', '--dry'] },
  { label: 'broadcast --all --dry', argv: () => ['broadcast', '--all', 'hello', '--dry'] },
  { label: 'broadcast --match --dry', argv: () => ['broadcast', '--match', 'Other', 'hello', '--dry'] },
];

for (const row of OLD_FORMAT_USAGE_COMMANDS) {
  test(`old format 6: ${row.label} is a usage error and writes nothing`, { timeout: CASE_MS }, async () => {
    await withTempHome('wsr-old-usage-', async (ws) => {
      const { mainId, childId, strangerId, successorId, updateCheck, spawnCalls } = await writeOldStateWithSeats(ws, 6);
      const before = await snapshotDir(ws.stateDir);
      const routes = makeSessionRoutes(
        [...new Set([mainId, childId, strangerId, successorId])].map((id) => ({
          id,
          title: id === mainId ? 'Main' : 'Child',
          computerId: COMP_MAIN,
        })),
      );
      const argv = row.argv({ strangerId });
      const e = makeEnv(ws.home, { routes, updateCheck, env: { FACTORY_SESSION_ID: mainId } });
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${row.label}: expected exit ${EXIT.USAGE}, got ${code}; err=${JSON.stringify(e.err)}`);
      assert.deepEqual(e.out, [], `${row.label}: stdout must be empty`);
      assert.equal(e.err[0]?.startsWith('usage:'), true, `${row.label}: expected usage error, got ${JSON.stringify(e.err)}`);
      assert.equal(e.calls.length, 0, `${row.label}: expected 0 fetch calls`);
      assert.equal(e.execFileCalls.length, 0, `${row.label}: expected 0 execFile calls`);
      assert.equal(spawnCalls.length, 0, `${row.label}: expected 0 spawn calls`);
      assert.deepEqual(writeCalls(e.fsCalls), [], `${row.label}: expected 0 writes`);
      assert.deepEqual(await snapshotDir(ws.stateDir), before, `${row.label}: state dir must stay byte-identical`);
    });
  });
}

test('F4 format 6 with broken stateDirId exits 8 (not 5) with byte-identical state', { timeout: CASE_MS }, async () => {
  for (const opts of [{ emptyStateDirId: true }, { omitStateDirId: true }]) {
    await withTempHome('wsr-f4-broken-', async (ws) => {
      const { mainId, updateCheck } = await writeFullOldState(ws, 6, opts);
      const before = await snapshotDir(ws.stateDir);

      const e = makeEnv(ws.home, { updateCheck, env: { FACTORY_SESSION_ID: mainId } });
      assertStateInTemp(ws.home, ['status'], e.deps);
      const code = await runCli(['status'], e.deps);

      assert.equal(code, EXIT_OLD_FORMAT, `expected exit 8 for format 6 with broken stateDirId, got ${code}`);
      assert.deepEqual(e.out, []);
      assertOldFormatStderr(e.err, 6, ws.stateDir);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(stateDirWriteCalls(e.fsCalls, ws.stateDir), []);
      assert.deepEqual(await snapshotDir(ws.stateDir), before);
    });
  }
});

test(`F4 format ${FORMAT_VERSION} runs normally (control)`, { timeout: CASE_MS }, async () => {
  await withTempHome(`wsr-f4-v${FORMAT_VERSION}-`, async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['status'], e.deps);
    const code = await runCli(['status'], e.deps);
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.calls.length, 0);
  });
});

test(`F4 invalid format versions 1, ${FORMAT_VERSION + 1}, "${FORMAT_VERSION + 1}", ${FORMAT_VERSION + 1}.5 and missing formatVersion exit 5 (control)`, { timeout: CASE_MS }, async () => {
  const cases = [
    { label: 'v1', obj: { formatVersion: 1, stateDirId: uid(901) } },
    { label: `v${FORMAT_VERSION + 1}`, obj: { formatVersion: FORMAT_VERSION + 1, stateDirId: uid(901) } },
    { label: `str${FORMAT_VERSION + 1}`, obj: { formatVersion: String(FORMAT_VERSION + 1), stateDirId: uid(901) } },
    { label: `float${FORMAT_VERSION + 1}.5`, obj: { formatVersion: FORMAT_VERSION + 1.5, stateDirId: uid(901) } },
    { label: 'missing', obj: { stateDirId: uid(901) } },
  ];
  for (const { label, obj } of cases) {
    await withTempHome(`wsr-f4-${label}-`, async (ws) => {
      await writeJson(path.join(ws.stateDir, 'format.json'), obj);
      const before = await snapshotDir(ws.stateDir);
      const e = makeEnv(ws.home);
      assertStateInTemp(ws.home, ['status'], e.deps);
      const code = await runCli(['status'], e.deps);
      assert.equal(code, EXIT.VERSION, `${label}: expected exit 5, got ${code}`);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await snapshotDir(ws.stateDir), before);
    });
  }
});

test(`F4 missing format.json causes status to create format ${FORMAT_VERSION} (control)`, { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-f4-fresh-', async (ws) => {
    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['status'], e.deps);
    const code = await runCli(['status'], e.deps);
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    const fmt = await readJson(path.join(ws.stateDir, 'format.json'));
    assert.equal(fmt.formatVersion, FORMAT_VERSION);
    assert.equal(typeof fmt.stateDirId === 'string' && fmt.stateDirId.length > 0, true);
  });
});
