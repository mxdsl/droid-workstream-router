import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { test } from 'node:test';
import { buildMessage, buildReply } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  CASE_MS, MIN, T0, assertStateInTemp, createActiveProjectWithSeat, makeEnv, readJson, uid,
  withTempHome, writeJson, writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';

const MAIN = uid(1);
const CHILD = uid(2);
const OTHER = uid(3);
const WORK_ID = uid(21);
const MSG_ID = uid(22);
const DONE_ID = uid(23);
const at = (ms) => new Date(ms).toISOString();
const CLOSING = { reason: 'MAIN_ARCHIVED', mainSessionId: MAIN, at: at(T0 - 2 * MIN) };

function openEvent(proj, { eventId, typ, roleId, target, name, ...rest }) {
  const createdAt = at(T0 - 5 * MIN);
  const { header, body } = buildMessage({
    typ, eventId, projectId: proj.projectId, from: proj.main.sessionId, target, roleId, name: proj.name, text: 'Do it.',
  });
  return {
    eventId, typ, kind: 'slot', target: { sessionId: target, name }, header, body, createdAt, firstAttemptAt: createdAt,
    deadlineAt: at(T0 + 55 * MIN),
    attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state: 'OPEN', endState: null, log: [], ...rest,
  };
}

// A project whose only seat is released, with one open WORK, one open message of the main role and one confirmed WORK.
async function seedFinished(ws, fields = {}) {
  const seeded = await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId: MAIN, childId: CHILD, withRequest: false });
  const { proj, projFile, seatRoleId, mainRoleId } = seeded;
  const seat = { roleId: seatRoleId, target: CHILD, name: 'Worker' };
  proj.slots[0].state = 'RELEASED';
  proj.slots[0].events = [
    openEvent(proj, { ...seat, eventId: DONE_ID, typ: 'WORK', state: 'DONE', endState: 'CONFIRMED' }),
    openEvent(proj, { ...seat, eventId: WORK_ID, typ: 'WORK' }),
  ];
  proj.mainEvents = [openEvent(proj, { eventId: MSG_ID, typ: 'MSG', roleId: mainRoleId, target: OTHER, name: 'main' })];
  Object.assign(proj, fields);
  await writeJson(projFile, proj);
  return seeded;
}

async function run(ws, argv, { session = MAIN, t = T0, env = {}, readStdin } = {}) {
  const e = makeEnv(ws.home, { clock: { t }, env: { FACTORY_SESSION_ID: session, ...env }, readStdin });
  assertStateInTemp(ws.root, argv, e.deps);
  return { code: await runCli(argv, e.deps), ...e };
}

const ended = (ev) => ({ ...ev, state: 'DONE', endState: 'FAILED(CLOSING)' });

async function assertNothingLeft(ws) {
  for (const t of [T0 + MIN, T0 + 61 * MIN, T0 + 25 * 60 * MIN]) {
    for (const session of [MAIN, CHILD, OTHER]) {
      const r = await run(ws, ['status'], { session, t });
      assert.deepEqual([r.code, r.out, r.calls.length], [EXIT.OK, ['no open events'], 0], `${session} at ${at(t)}`);
    }
  }
}

for (const json of [false, true]) {
  test(`project close ends every open event and names it, nothing is reported later (${json ? 'json' : 'text'})`, { timeout: CASE_MS }, async () => {
    await withTempHome('wsr-close-events-', async (ws) => {
      const { proj, projFile } = await seedFinished(ws);
      const r = await run(ws, ['project', 'close', ...(json ? ['--json'] : [])]);
      assert.equal(r.code, EXIT.OK, r.err.join('\n'));
      if (json) {
        const res = JSON.parse(r.out[0]);
        assert.equal(res.closed, true);
        assert.deepEqual(res.events.map((e) => [e.eventId, e.endState]), [
          [WORK_ID, 'FAILED(CLOSING)'], [MSG_ID, 'FAILED(CLOSING)'],
        ]);
      } else {
        assert.deepEqual(r.out, [
          `close: project "${proj.name}" closed`,
          `${WORK_ID} WORK to "Worker": FAILED(CLOSING)`,
          `${MSG_ID} MSG to "main": FAILED(CLOSING)`,
        ]);
      }
      const p = await readJson(projFile);
      assert.equal(p.status, 'CLOSED');
      assert.deepEqual(p.slots[0].events, [proj.slots[0].events[0], ended(proj.slots[0].events[1])]);
      assert.deepEqual(p.mainEvents, [ended(proj.mainEvents[0])]);
      await assertNothingLeft(ws);
    });
  });
}

test('an ACK that arrives after the close is still recorded as confirmation', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-close-events-', async (ws) => {
    const { projFile } = await seedFinished(ws);
    assert.equal((await run(ws, ['project', 'close'])).code, EXIT.OK);
    for (const [ref, from, line] of [
      [WORK_ID, CHILD, `${WORK_ID} WORK to "Worker": CONFIRMED`], [MSG_ID, OTHER, `${MSG_ID} MSG to "main": CONFIRMED`],
    ]) {
      const ack = buildReply({ typ: 'ACK', ref, from, target: MAIN });
      const r = await run(ws, ['receive', '-'], { readStdin: async () => Buffer.from(ack) });
      assert.deepEqual([r.code, r.out], [EXIT.OK, [line]]);
    }
    const p = await readJson(projFile);
    assert.deepEqual([p.slots[0].events[1], p.mainEvents[0]].map((e) => e.endState), ['CONFIRMED', 'CONFIRMED']);
    await assertNothingLeft(ws);
  });
});

test('a late ACK does not revive a question that a project still closing has ended', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-close-events-', async (ws) => {
    const seeded = await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId: MAIN, childId: CHILD, withRequest: false });
    await writeJson(seeded.projFile, { ...seeded.proj, closing: CLOSING });
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(31), typ: 'QUESTION', projectId: seeded.projId, from: CHILD, roleId: seeded.seatRoleId, targetId: MAIN,
      targetName: 'Main', state: 'DONE', endState: 'FAILED(CLOSING)',
    });
    const ack = buildReply({ typ: 'ACK', ref: uid(31), from: MAIN, target: CHILD });
    const r = await run(ws, ['receive', '-'], { session: CHILD, readStdin: async () => Buffer.from(ack) });
    assert.equal(r.code, EXIT.FAIL);
    assert.equal((await readJson(filePath)).endState, 'FAILED(CLOSING)');
  });
});

test('automatic close ends every open event, nothing is reported later', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-close-events-', async (ws) => {
    const { proj, projFile } = await seedFinished(ws, { closing: CLOSING });
    const r = await run(ws, ['tick'], { session: '' });
    assert.equal(r.code, EXIT.OK);
    const p = await readJson(projFile);
    assert.equal(p.status, 'CLOSED');
    assert.equal(p.closedReason, 'MAIN_ARCHIVED');
    assert.deepEqual(p.slots[0].events, [proj.slots[0].events[0], ended(proj.slots[0].events[1])]);
    assert.deepEqual(p.mainEvents, [ended(proj.mainEvents[0])]);
    await assertNothingLeft(ws);
  });
});

for (const [cmd, noKey] of [['status'], ['tick'], ['tick', true]]) {
  test(`${cmd}${noKey ? ' without API key' : ''} ends work left open in a project that an archived main already closed`, { timeout: CASE_MS }, async () => {
    await withTempHome('wsr-close-events-', async (ws) => {
      const { proj, projFile } = await seedFinished(ws, {
        status: 'CLOSED', closing: CLOSING, closedReason: 'MAIN_ARCHIVED', closedAt: at(T0 - MIN), mainEvents: [],
      });
      const bytes = await fsp.readFile(projFile);
      const dry = await run(ws, ['status', '--dry', '--json']);
      assert.equal(dry.code, EXIT.OK);
      assert.deepEqual(JSON.parse(dry.out[0]).due.map((x) => x.id), [WORK_ID]);
      assert.deepEqual(await fsp.readFile(projFile), bytes);

      const r = await run(ws, [cmd], { session: cmd === 'tick' ? '' : MAIN, env: noKey ? { FACTORY_API_KEY: '' } : {} });
      assert.equal(r.code, noKey ? EXIT.FAIL : EXIT.OK);
      assert.equal(r.calls.length, 0);
      if (cmd === 'status') assert.deepEqual(r.out, ['no open events']);
      assert.deepEqual((await readJson(projFile)).slots[0].events, [proj.slots[0].events[0], ended(proj.slots[0].events[1])]);
      await assertNothingLeft(ws);
    });
  });
}

test('tick without API key still closes a finished project and keeps the exit code of the missing key', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-close-events-', async (ws) => {
    const { projFile } = await seedFinished(ws, { closing: CLOSING });
    const createdAt = at(T0 - 20 * MIN);
    const { filePath } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(30), projectId: '-', from: OTHER, targetId: CHILD, targetName: 'Peer', createdAt, firstAttemptAt: createdAt,
      deadlineAt: at(T0 + 40 * MIN), state: 'OPEN', endState: null,
      attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'not_sent', status: null, errno: 'ENOTFOUND' }],
    });
    const before = await fsp.readFile(filePath);
    const r = await run(ws, ['tick'], { session: '', env: { FACTORY_API_KEY: '' } });
    assert.equal(r.code, EXIT.FAIL);
    assert.equal(r.calls.length, 0);
    assert.equal((await readJson(projFile)).status, 'CLOSED');
    assert.deepEqual(await fsp.readFile(filePath), before);
  });
});
