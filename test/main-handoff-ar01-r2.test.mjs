import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { switchByHand } from './helpers/main-handoff.mjs';
import { readJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import {
  makeFakeFetch,
  makePagedSessionRoutes as makeSessionRoutes,
  msgsPath,
  uid,
} from '../test-helpers/session-api.mjs';

// AR-01: CONFIRMED is a final state for seat.mainSwitch.status that no later path overwrites.

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_CHILD = 'comp-child';

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-ar01-r2-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, { routes = {}, env = {}, clock, uuidStart = 100 } = {}) {
  const stateDir = pathMod(process.platform).join(homeDir, STATE_DIR_NAME);
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: fsp,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return {
    deps, out, err, stateDir, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

async function writeJson(p, v) { await fsp.writeFile(p, `${JSON.stringify(v, null, 2)}\n`, 'utf8'); }

async function deliverText(homeDir, workDir, targetId, text, { routes, clock, uuidStart }) {
  const file = path.join(workDir, `msg-${uuidStart}-${Math.random().toString(16).slice(2)}.txt`);
  await fsp.writeFile(file, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: targetId }, clock, uuidStart });
  assertStateInTemp(homeDir, ['receive', '--file', file], e.deps);
  const code = await runCli(['receive', '--file', file], e.deps);
  return { code, ...e };
}

async function setupRetriedMainwechsel(ws, { clock }) {
  const mainId = uid(1), succId = uid(2), childId = uid(3), handoffId = uid(501);
  const projectName = 'Project Alpha';
  const routes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_CHILD },
  ]);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 10 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);

  const taskFile = path.join(ws.workDir, 'task.txt');
  await fsp.writeFile(taskFile, 'Do work.', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 20 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps), EXIT.OK);

  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 30 });
  await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts().find((p) => p.path === msgsPath(mainId)).body.text, { routes, clock, uuidStart: 40 });

  const projDir = path.join(eStart.stateDir, 'projects');
  const projFile = path.join(projDir, (await fsp.readdir(projDir)).find((f) => f.endsWith('.json')));
  const proj = await readJson(projFile);
  const atIso = new Date(clock.t).toISOString();
  const { mainwechselEventIds } = await switchByHand({
    stateDir: eStart.stateDir, projectId: proj.projectId, successorId: succId,
    handoffId, at: atIso, status: 'OPEN',
  });
  const oldMwEvId = mainwechselEventIds[0];

  // Mark takeover + WORK settled and fail the original MAIN_SWITCH so wsr handoff main-switch can run
  const p = await readJson(projFile);
  for (const ev of p.slots[0].events) {
    if (ev.eventId !== oldMwEvId && !ev.endState) { ev.state = 'DONE'; ev.endState = 'CONFIRMED'; }
  }
  for (const ev of p.mainEvents ?? []) {
    if (!ev.endState) { ev.state = 'DONE'; ev.endState = 'CONFIRMED'; }
  }
  const oldEv = p.slots[0].events.find((e) => e.eventId === oldMwEvId);
  oldEv.state = 'DONE';
  oldEv.endState = 'PROVEN_IN_HISTORY';
  p.slots[0].mainSwitch.status = 'PROVEN_IN_HISTORY';
  p.slots[0].mainSwitch.reported = true;
  await writeJson(projFile, p);

  // S runs wsr handoff main-switch Worker -> creates newMwEvId with stand=OPEN
  clock.t += MIN;
  const eMw = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 200 });
  assertStateInTemp(ws.mainHome, ['handoff', 'main-switch', 'Worker'], eMw.deps);
  assert.equal(await runCli(['handoff', 'main-switch', 'Worker'], eMw.deps), EXIT.PENDING);
  const mwPost = eMw.posts().find((x) => x.path === msgsPath(childId) && headerOf(x.body.text)?.typ === 'MAIN_SWITCH');
  assert.ok(mwPost);
  const newMwEvId = headerOf(mwPost.body.text).eventId;
  assert.notEqual(newMwEvId, oldMwEvId);

  // Late ACK arrives on the ORIGINAL MAIN_SWITCH (oldMwEvId) -> sets stand = CONFIRMED
  clock.t += MIN;
  const lateAck = buildReply({ typ: 'ACK', ref: oldMwEvId, from: childId, target: succId });
  const rLateAck = await deliverText(ws.mainHome, ws.workDir, succId, lateAck, { routes, clock, uuidStart: 240 });
  assert.equal(rLateAck.code, EXIT.OK, JSON.stringify(rLateAck.err));
  const pAfterAck = await readJson(projFile);
  assert.equal(pAfterAck.slots[0].mainSwitch.status, 'CONFIRMED');
  assert.equal(pAfterAck.slots[0].mainSwitch.eventId, newMwEvId);

  return { mainId, succId, childId, handoffId, oldMwEvId, newMwEvId, newMwBody: mwPost.body.text, projectName, routes, projFile, proj: pAfterAck };
}

test('AR-01: late ACK on original MAIN_SWITCH after handoff mainSwitch stays CONFIRMED when new eventId expires, and answers are not blocked', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { succId, childId, newMwEvId, routes, projFile, proj } = await setupRetriedMainwechsel(ws, { clock });

    // Advance past 60 min deadline with no second ACK -> tick finalizes newMwEvId (UNVERIFIABLE)
    clock.t += 65 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);

    const pAfterExpiry = await readJson(projFile);
    const expiredNewEv = pAfterExpiry.slots[0].events.find((e) => e.eventId === newMwEvId);
    assert.equal(expiredNewEv.endState, 'UNVERIFIABLE', 'new MAIN_SWITCH event itself must expire');
    assert.equal(
      pAfterExpiry.slots[0].mainSwitch.status,
      'CONFIRMED',
      `CONFIRMED must remain final after new eventId expires, got ${pAfterExpiry.slots[0].mainSwitch.status}`,
    );

    // Status must not emit a W7 hint
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 });
    await runCli(['status'], eStatus.deps);
    assert.equal(eStatus.out.some((l) => l.includes('did not confirm the main change')), false, JSON.stringify(eStatus.out));

    // A question from child answered by S must go out immediately (not blocked/held)
    const qBody = buildMessage({
      typ: 'QUESTION', eventId: uid(701), projectId: proj.projectId, from: childId,
      target: succId, roleId: proj.slots[0].roleId, name: 'Worker', text: 'Need confirmation?',
    }).body;
    const rQ = await deliverText(ws.mainHome, ws.workDir, succId, qBody, { routes, clock, uuidStart: 340 });
    assert.equal(rQ.code, EXIT.OK, JSON.stringify(rQ.err));
    const qId = (await readJson(projFile)).questions[0].questionId;

    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 360 });
    assertStateInTemp(ws.mainHome, ['answer', qId, '--source', 'user', 'Proceed'], eAns.deps);
    const ansCode = await runCli(['answer', qId, '--source', 'user', 'Proceed'], eAns.deps);
    assert.equal(ansCode, EXIT.PENDING, `answer should be sent and awaiting ACK (exit 3), err=${JSON.stringify(eAns.err)}`);
    assert.equal(eAns.out.some((l) => l.includes('waits until seat')), false, `answer must not be held: ${JSON.stringify(eAns.out)}`);
    const ansPosts = eAns.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER');
    assert.equal(ansPosts.length, 1, 'answer must be posted immediately without being held');
  });
});

test('AR-01: late NACK on new MAIN_SWITCH after late ACK on original MAIN_SWITCH does not overwrite CONFIRMED', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { mainId, succId, childId, newMwEvId, routes, projFile } = await setupRetriedMainwechsel(ws, { clock });

    // A NACK arrives for the open newMwEvId via handleSlotReply
    clock.t += MIN;
    const nackBody = buildReply({ typ: 'NACK', ref: newMwEvId, from: childId, target: mainId, reason: 'UNKNOWN_TYPE' });
    await deliverText(ws.mainHome, ws.workDir, mainId, nackBody, { routes, clock, uuidStart: 400 });

    const pAfterNack = await readJson(projFile);
    assert.equal(
      pAfterNack.slots[0].mainSwitch.status,
      'CONFIRMED',
      `handleSlotReply must not overwrite CONFIRMED on NACK of new eventId, got ${pAfterNack.slots[0].mainSwitch.status}`,
    );
  });
});

test('AR-01: history entry (PROVEN_IN_HISTORY) on new MAIN_SWITCH after late ACK does not overwrite CONFIRMED', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { succId, childId, newMwEvId, newMwBody, routes, projFile, proj } = await setupRetriedMainwechsel(ws, { clock });

    const historyRoutes = {
      ...routes,
      [`GET ${msgsPath(childId)}`]: {
        status: 200,
        json: {
          messages: [{ role: 'user', text: newMwBody }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };

    clock.t += 65 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: historyRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 500 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);

    const pAfterHist = await readJson(projFile);
    const histNewEv = pAfterHist.slots[0].events.find((e) => e.eventId === newMwEvId);
    assert.equal(histNewEv.endState, 'PROVEN_IN_HISTORY', 'new MAIN_SWITCH must finalize as PROVEN_IN_HISTORY via history');
    assert.equal(
      pAfterHist.slots[0].mainSwitch.status,
      'CONFIRMED',
      `history PROVEN_IN_HISTORY must not overwrite CONFIRMED, got ${pAfterHist.slots[0].mainSwitch.status}`,
    );

    // Status must not emit W7 hint, and answers must not be held
    const eStatus = makeEnv(ws.mainHome, { routes: historyRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 520 });
    await runCli(['status'], eStatus.deps);
    assert.equal(eStatus.out.some((l) => l.includes('did not confirm the main change')), false, JSON.stringify(eStatus.out));

    const qBody = buildMessage({
      typ: 'QUESTION', eventId: uid(702), projectId: proj.projectId, from: childId,
      target: succId, roleId: proj.slots[0].roleId, name: 'Worker', text: 'History check ok?',
    }).body;
    await deliverText(ws.mainHome, ws.workDir, succId, qBody, { routes: historyRoutes, clock, uuidStart: 540 });
    const qId = (await readJson(projFile)).questions[0].questionId;

    const eAns = makeEnv(ws.mainHome, { routes: historyRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 560 });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Yes'], eAns.deps), EXIT.PENDING);
    assert.equal(eAns.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ANSWER').length, 1);
  });
});

test('AR-01: wsr handoff main-switch when stand === CONFIRMED rejects NO_MAIN_SWITCH (exit 7) and keeps CONFIRMED', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { succId, routes, projFile } = await setupRetriedMainwechsel(ws, { clock });
    const rawBefore = await fsp.readFile(projFile);

    const eRetry = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 600 });
    assertStateInTemp(ws.mainHome, ['handoff', 'main-switch', 'Worker'], eRetry.deps);
    const code = await runCli(['handoff', 'main-switch', 'Worker'], eRetry.deps);

    assert.equal(code, EXIT.REJECTED, `expected exit 7 NO_MAIN_SWITCH, got ${code}: err=${JSON.stringify(eRetry.err)}`);
    assert.equal(eRetry.err.some((l) => l.startsWith('NO_MAIN_SWITCH:')), true, JSON.stringify(eRetry.err));
    assert.equal(eRetry.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    assert.equal((await readJson(projFile)).slots[0].mainSwitch.status, 'CONFIRMED');
  });
});
