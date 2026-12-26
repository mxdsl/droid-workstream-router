import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { mainwechselText, switchByHand } from './helpers/main-handoff.mjs';
import { readJson } from '../test-helpers/json-files.mjs';
import { makeMutationRecordingFs } from '../test-helpers/recording-fs.mjs';
import { assertStateInTemp, normPath } from '../test-helpers/state-paths.mjs';
import {
  makeFakeFetch,
  makePagedSessionRoutes as makeSessionRoutes,
  msgsPath,
  uid,
} from '../test-helpers/session-api.mjs';

// Coverage for wsr handoff main-switch <seat> (--dry, --json, slot8, format 6->7, CLOSING, mw.an mismatch, W0 lockMain).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_CHILD = 'comp-child';

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-mw-dry-'));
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

function makeEnv(homeDir, { routes = {}, env = {}, clock, uuidStart = 100, fsOverrides = {} } = {}) {
  const stateDir = pathMod(process.platform).join(homeDir, STATE_DIR_NAME);
  const recFs = makeMutationRecordingFs(fsOverrides);
  const recFetch = makeFakeFetch(routes);
  const out = [];
  const err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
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
    deps, out, err, stateDir,
    fsMutating: recFs.mutating,
    calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

async function writeJson(p, v) { await fsp.writeFile(p, `${JSON.stringify(v, null, 2)}\n`, 'utf8'); }

async function setupFailedMainwechsel(ws, { clock }) {
  const mainId = uid(1), succId = uid(2), childId = uid(3), handoffId = uid(901);
  const projectName = 'Project Alpha';
  const routes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_CHILD },
  ]);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 10 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);

  const textFile = path.join(ws.workDir, 'task.txt');
  await fsp.writeFile(textFile, 'Execute assigned task.', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 20 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', textFile], eAdd.deps), EXIT.OK);

  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  assert.ok(assignPost);
  const assignFile = path.join(ws.workDir, 'assign.txt');
  await fsp.writeFile(assignFile, assignPost.body.text, 'utf8');
  const eChild = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 30 });
  assert.equal(await runCli(['receive', '--file', assignFile], eChild.deps), EXIT.OK);
  const ackFile = path.join(ws.workDir, 'ack.txt');
  await fsp.writeFile(ackFile, eChild.posts().find((p) => p.path === msgsPath(mainId)).body.text, 'utf8');
  const eAck = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 40 });
  assert.equal(await runCli(['receive', '--file', ackFile], eAck.deps), EXIT.OK);

  const projDir = path.join(eStart.stateDir, 'projects');
  const projFile = path.join(projDir, (await fsp.readdir(projDir)).find((f) => f.endsWith('.json')));
  const proj = await readJson(projFile);
  const atIso = new Date(clock.t).toISOString();
  const { mainwechselEventIds } = await switchByHand({
    stateDir: eStart.stateDir, projectId: proj.projectId, successorId: succId,
    handoffId, at: atIso, status: 'OPEN',
  });
  const p = await readJson(projFile);
  for (const ev of p.slots[0].events) {
    if (ev.typ !== 'MAIN_SWITCH' && !ev.endState) { ev.state = 'DONE'; ev.endState = 'CONFIRMED'; }
  }
  for (const ev of p.mainEvents ?? []) {
    if (!ev.endState) { ev.state = 'DONE'; ev.endState = 'CONFIRMED'; }
  }
  const mwEvId = mainwechselEventIds[0];
  const mwEv = p.slots[0].events.find((e) => e.eventId === mwEvId);
  mwEv.state = 'DONE';
  mwEv.endState = 'FAILED(REJECTED:UNKNOWN_TYPE)';
  p.slots[0].mainSwitch.status = 'FAILED(REJECTED:UNKNOWN_TYPE)';
  p.slots[0].mainSwitch.reported = true;
  await writeJson(projFile, p);

  return {
    mainId, succId, childId, handoffId, mwEvId, projectName, routes,
    stateDir: eStart.stateDir, projFile, seat: p.slots[0],
    slot8: p.slots[0].roleId.slice(0, 8).toLowerCase(),
  };
}

test('handoff mainSwitch --dry and --dry --json validate without writes or HTTP', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { mainId, succId, childId, routes, stateDir, projFile, seat, slot8 } = await setupFailedMainwechsel(ws, { clock });
    const rawBefore = await fsp.readFile(projFile);

    // Valid --dry by name
    const eDry = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 200 });
    assertStateInTemp(ws.mainHome, ['handoff', 'main-switch', seat.name, '--dry'], eDry.deps);
    assert.equal(await runCli(['handoff', 'main-switch', seat.name, '--dry'], eDry.deps), EXIT.OK, JSON.stringify(eDry.err));
    assert.equal(eDry.calls.length, 0);
    assert.equal(eDry.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    assert.equal(eDry.out.some((l) => l === 'dry: would run handoff main-switch'), true, JSON.stringify(eDry.out));

    // Valid --dry --json by slot8
    const eDryJson = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 210 });
    assert.equal(await runCli(['handoff', 'main-switch', slot8, '--dry', '--json'], eDryJson.deps), EXIT.OK);
    assert.equal(eDryJson.calls.length, 0);
    assert.equal(eDryJson.fsMutating.length, 0);
    const parsed = JSON.parse(eDryJson.out.join('\n'));
    assert.equal(parsed.dry, true);
    assert.equal(parsed.wouldRun, 'handoff main-switch');
    assert.ok(Array.isArray(parsed.due));

    // Missing FACTORY_API_KEY on --dry -> NO_KEY (exit 1, 0 writes, 0 HTTP)
    const eNoKey = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId, FACTORY_API_KEY: '' }, clock, uuidStart: 220 });
    assert.equal(await runCli(['handoff', 'main-switch', seat.name, '--dry'], eNoKey.deps), EXIT.FAIL);
    assert.equal(eNoKey.err.some((l) => l.startsWith('NO_KEY:')), true, JSON.stringify(eNoKey.err));
    assert.equal(eNoKey.calls.length, 0);
    assert.equal(eNoKey.fsMutating.length, 0);

    // Unknown seat -> UsageError (exit 2, 0 writes, 0 HTTP)
    const eUnk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 230 });
    assert.equal(await runCli(['handoff', 'main-switch', 'NoSuchSeat', '--dry'], eUnk.deps), EXIT.USAGE);
    assert.equal(eUnk.calls.length, 0);
    assert.equal(eUnk.fsMutating.length, 0);

    // From M1 with --dry -> NO_PROJECT (exit 7, 0 writes, 0 HTTP)
    const eM1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 240 });
    assert.equal(await runCli(['handoff', 'main-switch', seat.name, '--dry'], eM1.deps), EXIT.REJECTED);
    assert.equal(eM1.err.some((l) => l.startsWith('NO_PROJECT:')), true);
    assert.equal(eM1.calls.length, 0);
    assert.equal(eM1.fsMutating.length, 0);

    // mw.an !== seat.sessionId -> NO_MAIN_SWITCH (exit 7, 0 writes, 0 HTTP)
    const pMismatch = await readJson(projFile);
    pMismatch.slots[0].sessionId = uid(999);
    await writeJson(projFile, pMismatch);
    const eMismatch = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 250 });
    assert.equal(await runCli(['handoff', 'main-switch', slot8, '--dry'], eMismatch.deps), EXIT.REJECTED);
    assert.equal(eMismatch.err.some((l) => l.startsWith('NO_MAIN_SWITCH:')), true);
    assert.equal(eMismatch.calls.length, 0);
    assert.equal(eMismatch.fsMutating.length, 0);

    // seat without mainSwitch -> NO_MAIN_SWITCH (exit 7, 0 writes, 0 HTTP)
    const pNoMw = await readJson(projFile);
    const origMainSwitch = pNoMw.slots[0].mainSwitch;
    pNoMw.slots[0].sessionId = childId;
    delete pNoMw.slots[0].mainSwitch;
    await writeJson(projFile, pNoMw);
    const fmtFile = path.join(stateDir, 'format.json');
    const rawNoMwProj = await fsp.readFile(projFile);
    const rawNoMwFmt = await fsp.readFile(fmtFile);
    const eNoMw = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 255 });
    assert.equal(await runCli(['handoff', 'main-switch', slot8, '--dry'], eNoMw.deps), EXIT.REJECTED, JSON.stringify(eNoMw.err));
    assert.equal(eNoMw.err.some((l) => l.startsWith('NO_MAIN_SWITCH:')), true, JSON.stringify(eNoMw.err));
    assert.equal(eNoMw.calls.length, 0);
    assert.equal(eNoMw.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawNoMwProj);
    assert.deepEqual(await fsp.readFile(fmtFile), rawNoMwFmt);

    // Closing project -> CLOSING (exit 7, 0 writes, 0 HTTP)
    const pClosing = await readJson(projFile);
    pClosing.slots[0].sessionId = childId;
    pClosing.slots[0].mainSwitch = origMainSwitch;
    pClosing.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: succId, at: new Date(T0).toISOString() };
    await writeJson(projFile, pClosing);
    const eClose = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 260 });
    assert.equal(await runCli(['handoff', 'main-switch', slot8, '--dry'], eClose.deps), EXIT.REJECTED);
    assert.equal(eClose.err.some((l) => l.startsWith('CLOSING:')), true);
    assert.equal(eClose.calls.length, 0);
    assert.equal(eClose.fsMutating.length, 0);
  });
});

test(`handoff mainSwitch --json by slot8 on format ${FORMAT_VERSION}`, { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { mainId, succId, childId, handoffId, projectName, routes, stateDir, projFile, slot8 } = await setupFailedMainwechsel(ws, { clock });
    const fmtFile = path.join(stateDir, 'format.json');

    // Non-dry --json on current format sends 1st attempt and outputs JSON schema
    clock.t += MIN;
    const eJson = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'main-switch', slot8, '--json'], eJson.deps), EXIT.PENDING, JSON.stringify(eJson.err));
    assert.equal((await readJson(fmtFile)).formatVersion, FORMAT_VERSION);
    assert.equal((await readJson(projFile)).formatVersion, FORMAT_VERSION);

    const payload = JSON.parse(eJson.out.join('\n'));
    assert.equal(payload.seat, slot8);
    assert.equal(payload.handoffId, handoffId);
    assert.equal(payload.event.target.sessionId, childId);
    assert.equal(payload.event.state, 'OPEN');
    assert.equal(payload.event.endState, null);
    assert.equal(payload.event.attempts, 1);

    const mwPosts = eJson.posts().filter((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    assert.equal(mwPosts.length, 1);
    assert.equal(headerOf(mwPosts[0].body.text).from, mainId);
    assert.equal(
      mwPosts[0].body.text.split('\n').slice(4).join('\n'),
      mainwechselText({ projectName, handoffId, successorId: succId, mainHost: COMP_MAIN }),
    );
  });
});

test('handoff mainSwitch W0 lockMain rejects when main switches between pre-check and lock', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { succId, routes, stateDir, projFile, slot8 } = await setupFailedMainwechsel(ws, { clock });
    const thirdMainId = uid(777);
    const locksPath = path.join(stateDir, 'locks');

    let switched = false;
    const fsOverrides = {
      lstat: async (orig, p, ...rest) => {
        if (!switched && typeof p === 'string' && normPath(p) === normPath(locksPath)) {
          switched = true;
          const cur = await readJson(projFile);
          cur.main.sessionId = thirdMainId;
          await writeJson(projFile, cur);
        }
        return orig(p, ...rest);
      },
    };
    const eRace = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400, fsOverrides });
    const code = await runCli(['handoff', 'main-switch', slot8], eRace.deps);
    assert.equal(switched, true, 'lock hook must have fired');
    assert.equal(code, EXIT.REJECTED);
    assert.equal(eRace.err.some((l) => l.startsWith('NO_PROJECT:')), true, JSON.stringify(eRace.err));
    assert.equal(eRace.calls.length, 0);
  });
});
