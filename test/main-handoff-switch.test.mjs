import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, acquireLock, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { mainSwitchBlockers } from '../workstream-router/bin/project.mjs';
import {
  mainTakeoverText, mainSwitchText, openMainByHand, switchByHand, writeMainRecord,
} from './helpers/main-handoff.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';
import { extractReply } from '../test-helpers/message-text.mjs';
import { makeProjectWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for main handoff — S6 (switch: W1, Kern 1; M1, M2) and S9 (main check control: W8).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT_A = 'comp-seat-a';
const COMP_SEAT_B = 'comp-seat-b';
const ARCHIVED_AT = '2026-06-01T11:55:00.000Z';

const CLI_URL = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
const STATE_URL = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

const headerOf = (raw) => parseHeader(String(raw ?? '').split('\n')[0]);

function assertStateInTemp(tmp, argv, deps) {
  const resolved = resolveStateDir(argv, deps);
  assert.equal(
    isInsideDir(resolved, tmp),
    true,
    `resolved state dir ${resolved} must lie inside temp dir ${tmp}`,
  );
  return resolved;
}

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-sw-'));
  const mainHome = path.join(root, 'home-main');
  const childAHome = path.join(root, 'home-child-a');
  const childBHome = path.join(root, 'home-child-b');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childAHome, { recursive: true }),
    fsp.mkdir(childBHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childAHome, childBHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeFakeFetch(routes = {}, timeline = null) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, body };
    calls.push(rec);
    if (timeline) timeline.push({ kind: 'fetch', method, path: u.pathname, body });
    const key = `${method} ${u.pathname}`;
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*'];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    if (spec?.throw) throw spec.throw;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => raw,
      json: async () => JSON.parse(raw),
    };
  };
  return { fetch, calls };
}

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100,
  fsOverrides = {}, timeline = null,
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFs = makeRecordingFs(stateDir, fsOverrides, timeline);
  const recFetch = makeFakeFetch(routes, timeline);
  const out = [];
  const err = [];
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
  };
  return {
    deps,
    out,
    err,
    stateDir,
    renames: recFs.renames,
    projWrites: recFs.projWrites,
    calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function makeSessionRoutes(sessions, extraRoutes = {}) {
  const computers = [...new Set(sessions.map((s) => s.computerId).filter(Boolean))];
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: computers.map((id) => ({ computerId: id })) } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: sessions.map((s) => ({
          sessionId: s.id, title: s.title ?? s.id, access: 'owner', status: 'idle', computerId: s.computerId,
        })),
        pagination: { hasMore: false, nextCursor: null },
      },
    },
  };
  for (const s of sessions) {
    routes[`GET ${sessPath(s.id)}`] = {
      status: 200,
      json: { sessionId: s.id, title: s.title ?? s.id, computerId: s.computerId, status: 'idle' },
    };
    routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
    routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [] } };
  }
  return { ...routes, ...extraRoutes };
}

function extractBodyText(postBodyText) {
  const lines = String(postBodyText ?? '').replace(/\r\n/g, '\n').split('\n');
  const hdr = parseHeader(lines[0]);
  assert.ok(hdr, `expected valid [wsr/1 ...] header, got: ${lines[0]}`);
  if (hdr.kind === 'reply') return { hdr, text: lines.slice(2).join('\n').trim() };
  assert.equal(lines[1], '');
  assert.match(lines[2], /^From ".+" \(Workstream-Router\)$/);
  assert.equal(lines[3], '');
  return { hdr, text: lines.slice(4).join('\n') };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides, timeline } = {}) {
  const msgFile = path.join(workDir, `sw-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides, timeline });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

async function addActiveSeat(ws, { mainId, childId, childHome, routes, clock, taskText, uuidBase = 120 }) {
  const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
  await fsp.writeFile(taskFile, taskText, 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase });
  assertStateInTemp(ws.mainHome, ['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps);
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));
  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  const rAssign = await deliverText(childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: uuidBase + 10 });
  assert.equal(rAssign.code, EXIT.OK);
  await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 20 });

  const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase + 30 });
  await runCli(['status'], eSt.deps);
  const workPost = eSt.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'WORK');
  const rWork = await deliverText(childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: uuidBase + 40 });
  assert.equal(rWork.code, EXIT.OK);
  await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: uuidBase + 50 });
}

// Sets up a project with 2 ACTIVE seats (SeatA, SeatB) and optionally 1 RELEASED seat (SeatC).
async function setupSwitchProject(ws, { projectName = 'SwitchProj', clock = { t: T0 }, includeReleased = true } = {}) {
  const mainId = uid(1), succId = uid(2), childAId = uid(3), childBId = uid(4), childCId = uid(5);
  const sessions = [
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    { id: childAId, title: 'SeatA', computerId: COMP_SEAT_A },
    { id: childBId, title: 'SeatB', computerId: COMP_SEAT_B },
    ...(includeReleased ? [{ id: childCId, title: 'SeatC', computerId: COMP_SEAT_B }] : []),
  ];
  const routes = makeSessionRoutes(sessions);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  await addActiveSeat(ws, { mainId, childId: childAId, childHome: ws.childAHome, routes, clock, taskText: 'Task A', uuidBase: 120 });
  await addActiveSeat(ws, { mainId, childId: childBId, childHome: ws.childBHome, routes, clock, taskText: 'Task B', uuidBase: 200 });
  if (includeReleased) {
    await addActiveSeat(ws, { mainId, childId: childCId, childHome: ws.childBHome, routes, clock, taskText: 'Task C', uuidBase: 280 });
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
    assert.equal(await runCli(['team', 'release', 'SeatC'], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    const relPost = eRel.posts().find((p) => p.path === msgsPath(childCId) && headerOf(p.body.text)?.typ === 'RELEASE');
    const rRel = await deliverText(ws.childBHome, ws.workDir, childCId, relPost.body.text, { routes, clock, uuidStart: 360 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rRel.posts()[0].body.text, { routes, clock, uuidStart: 370 });
  }

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  return { routes, mainStateDir, projFile, proj, mainId, succId, childAId, childBId, childCId, clock };
}

// Mirrors makeHandoffOkEv (project.mjs:306-311)
function buildMainHandoffOk({ eventId, proj, from, target, handoffId, seq = 1 }) {
  return buildMessage({
    typ: 'HANDOFF_OK',
    eventId,
    projectId: proj.projectId,
    from,
    target,
    roleId: proj.main.roleId,
    name: proj.name,
    text: `handoff=${handoffId} seq=${seq}`,
  }).body;
}

// Local archive settings file helper (pattern: test/archived-main.test.mjs:200-209)
function writeArchiveEvidence(homeDir, sessionId) {
  const dir = path.join(homeDir, '.' + 'factory', 'sessions', '-tmp-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.settings.json`);
  fs.writeFileSync(file, JSON.stringify({ model: 'm', tags: [{ name: 'root' }], archivedAt: ARCHIVED_AT }, null, 2));
  return file;
}

async function isLockFreeNow(stateDir) {
  try {
    const handle = await acquireLock(stateDir, {
      fs: fsp, platform: process.platform, lockWaitMs: 0, lockPollMs: 1, randomUUID,
    });
    if (handle) await handle.release();
    return true;
  } catch (err) {
    if (err?.code === 'LOCK_BUSY') return false;
    throw err;
  }
}

async function spawnChildScript(script, envVars, { timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...envVars },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`child script timed out after ${timeout}ms; stderr=${stderr}`));
    }, timeout);
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

const CRASH_AFTER_W1_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const { resolveStateDir } = await import(process.env.WSR_STATE_URL);

const home = process.env.WSR_HOME;
const tmpRoot = process.env.WSR_ROOT;
const mainId = process.env.WSR_MAIN_ID;
const succId = process.env.WSR_SUCC_ID;
const argv = JSON.parse(process.env.WSR_ARGV);
let seq = 800;
const uid = (n) => [String(n).padStart(8, '0'), '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');

const fs = {
  ...fsp,
  rename: async (src, dst) => {
    const isProj = String(dst).includes(path.sep + 'projects' + path.sep) && String(dst).endsWith('.json');
    let snap = null;
    if (isProj) { try { snap = JSON.parse(await fsp.readFile(src, 'utf8')); } catch {} }
    const res = await fsp.rename(src, dst);
    if (snap && snap.main && snap.main.sessionId === succId) process.exit(9);
    return res;
  },
};
const fetch = async () => ({ ok: true, status: 200, text: async () => '{"ok":true}', json: async () => ({ ok: true }) });
const clk = { t: Number(process.env.WSR_NOW) };
const deps = {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
  fs, platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId },
  fetch, sleep: async (ms) => { clk.t += ms; }, now: () => new Date(clk.t),
  randomUUID: () => uid(++seq),
  out: (l) => console.log(l),
  err: (l) => console.error(l),
};
const resolved = path.resolve(resolveStateDir(argv, deps));
const rootNorm = path.resolve(tmpRoot);
const inside = process.platform === 'win32'
  ? resolved.toLowerCase().startsWith(rootNorm.toLowerCase() + path.sep)
  : resolved.startsWith(rootNorm + path.sep);
if (!inside) { console.error('STATE_OUTSIDE_TEMP: ' + resolved); process.exit(88); }
process.exit(await runCli(argv, deps));
`;

// ===========================================================================
// S6: Switch (W1, Kern 1)
// ===========================================================================

test('main handoff S6a: HANDOFF_OK switches in 1 project write (p.main=S, predecessors=[M1], model, SWITCHED, 2 MAIN_SWITCH for ACTIVE seats with A9 text, takeover MSG), POST order MAIN_SWITCH -> ACK after lock release -> takeover MSG, exact stdout + A10 line, then questions fails in M1 and succeeds in S (M1, M2)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(601);
    const okEvId = uid(602);
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: true });
    const { routes: baseRoutes, mainStateDir, projFile, proj, mainId, succId, childAId, childBId, childCId } = ctx;
    const seatA = proj.slots.find((s) => s.sessionId === childAId);
    const seatB = proj.slots.find((s) => s.sessionId === childBId);
    const seatC = proj.slots.find((s) => s.sessionId === childCId);
    assert.equal(seatC.state, 'RELEASED');

    const opened = await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-main-next',
      dataEndState: null,
    });

    // Catch M2: ACK on HANDOFF_DATA must NOT switch the main yet
    const dataAck = buildReply({ typ: 'ACK', ref: opened.dataEventId, from: succId, target: mainId });
    const rDataAck = await deliverText(ws.mainHome, ws.workDir, mainId, dataAck, { routes: baseRoutes, clock, uuidStart: 610 });
    assert.equal(rDataAck.code, EXIT.OK, JSON.stringify(rDataAck.err));
    const pAfterDataAck = await readJson(projFile);
    assert.equal(pAfterDataAck.main.sessionId, mainId, 'ACK on HANDOFF_DATA must NOT switch main (M2)');
    assert.equal(pAfterDataAck.handoffs.find((h) => h.handoffId === handoffId).state, 'RECORD');
    assert.equal(pAfterDataAck.slots.flatMap((s) => s.events).filter((e) => e.typ === 'MAIN_SWITCH').length, 0);

    // Track lock state during ACK POST and POST ordering
    let ackSawLockFree = null;
    const postKinds = [];
    const routes = {
      ...baseRoutes,
      [`POST ${msgsPath(childAId)}`]: (rec) => {
        postKinds.push({ target: childAId, typ: headerOf(rec.body.text)?.typ, body: rec.body.text });
        return { status: 200, json: { ok: true } };
      },
      [`POST ${msgsPath(childBId)}`]: (rec) => {
        postKinds.push({ target: childBId, typ: headerOf(rec.body.text)?.typ, body: rec.body.text });
        return { status: 200, json: { ok: true } };
      },
      [`POST ${msgsPath(succId)}`]: async (rec) => {
        const hdr = headerOf(rec.body.text);
        if (hdr?.typ === 'ACK' && OS_LOCK) {
          ackSawLockFree = await isLockFreeNow(mainStateDir);
        }
        postKinds.push({ target: succId, typ: hdr?.typ, body: rec.body.text });
        return { status: 200, json: { ok: true } };
      },
    };

    const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 620 });
    assert.equal(rSw.code, EXIT.OK, `HANDOFF_OK switch failed: out=${JSON.stringify(rSw.out)} err=${JSON.stringify(rSw.err)}`);

    // FS recorder: exactly one switch write containing ALL W1 fields (M1)
    const relProj = `projects/${proj.projectId}.json`;
    const writes = rSw.projWrites.filter((w) => w.rel === relProj).map((w) => w.snap);
    assert.ok(writes.length >= 1, 'expected recorded project writes');
    const swIdx = writes.findIndex((p) => p.main?.sessionId === succId);
    assert.ok(swIdx >= 0, 'expected a project write switching p.main.sessionId to S');
    for (let i = 0; i < swIdx; i += 1) {
      assert.equal(writes[i].main?.sessionId, mainId, `write ${i} before switch must still name M1`);
    }
    for (let i = swIdx; i < writes.length; i += 1) {
      assert.equal(writes[i].main?.sessionId, succId, `write ${i} at/after switch must name S`);
    }

    const sw = writes[swIdx];
    assert.equal(sw.main.sessionId, succId);
    assert.deepEqual(sw.main.predecessors, [mainId]);
    assert.equal(sw.main.models?.orchestrator, 'model-main-next');
    const hSw = sw.handoffs.find((h) => h.handoffId === handoffId);
    assert.equal(hSw.state, 'SWITCHED');
    assert.equal(typeof hSw.switchedAt === 'string' && hSw.switchedAt.length > 0, true);

    const expectedA9 = mainSwitchText({ projectName: proj.name, handoffId, successorId: succId, mainHost: COMP_MAIN });
    for (const activeSeat of [seatA, seatB]) {
      const s = sw.slots.find((x) => x.roleId === activeSeat.roleId);
      const mwEvs = (s.events ?? []).filter((e) => e.typ === 'MAIN_SWITCH');
      assert.equal(mwEvs.length, 1, `switch write must include 1 MAIN_SWITCH for ${activeSeat.name} (M1)`);
      assert.equal(extractBodyText(mwEvs[0].body).text, expectedA9, `MAIN_SWITCH text for ${activeSeat.name} must match A9 exactly`);
      assert.deepEqual(s.mainSwitch, {
        handoffId,
        eventId: mwEvs[0].eventId,
        from: mainId,
        to: activeSeat.sessionId,
        newMain: succId,
        status: 'OPEN',
        ...(s.mainSwitch && 'reported' in s.mainSwitch ? { reported: false } : {}),
      });
    }
    const sCSw = sw.slots.find((x) => x.roleId === seatC.roleId);
    assert.equal((sCSw.events ?? []).filter((e) => e.typ === 'MAIN_SWITCH').length, 0, 'RELEASED seat must get 0 MAIN_SWITCH');
    assert.equal(sCSw.mainSwitch ?? null, null);

    const takeEvSw = (sw.mainEvents ?? []).find((e) => e.typ === 'MSG' && e.target?.sessionId === succId);
    assert.ok(takeEvSw, 'switch write must include takeover MSG in p.mainEvents');
    assert.equal(extractBodyText(takeEvSw.body).text, mainTakeoverText({ projectName: proj.name, handoffId }));

    // POST order: MAIN_SWITCH posts -> ACK to S (after lock released!) -> takeover MSG
    const mwIdxs = postKinds.map((p, i) => (p.typ === 'MAIN_SWITCH' ? i : -1)).filter((i) => i >= 0);
    const ackIdx = postKinds.findIndex((p) => p.target === succId && p.typ === 'ACK');
    const takeIdx = postKinds.findIndex((p) => p.target === succId && p.typ === 'MSG');
    assert.equal(mwIdxs.length, 2, `expected 2 MAIN_SWITCH POSTs, got ${JSON.stringify(postKinds.map((x) => x.typ))}`);
    assert.ok(ackIdx > Math.max(...mwIdxs), `ACK must come after MAIN_SWITCH POSTs: ${JSON.stringify(postKinds.map((x) => x.typ))}`);
    assert.ok(takeIdx > ackIdx, `takeover MSG must come after ACK: ${JSON.stringify(postKinds.map((x) => x.typ))}`);
    if (OS_LOCK) assert.equal(ackSawLockFree, true, 'ACK to S must be sent after releasing the project lock');

    // Exact stdout lines: switched line + A10 switch line
    const id8 = handoffId.slice(0, 8).toLowerCase();
    const switchedIdx = rSw.out.findIndex((l) => l.includes(`receive: HANDOFF_OK e=${okEvId} switched role=main to=${succId}`));
    const a10Line = `handoff ${id8}: switched; session ${succId} is now the main. Tell the user to continue in that session. Decide nothing more for this project and run no main commands; keep running wsr receive for router messages. Run wsr archive-self only after the router says the main change is complete.`;
    const a10Idx = rSw.out.findIndex((l) => l.includes(a10Line));
    assert.ok(switchedIdx >= 0, `missing switched line in:\n${rSw.out.join('\n')}`);
    assert.ok(a10Idx > switchedIdx, `missing exact A10 switch line after switched line:\n${rSw.out.join('\n')}`);

    // Afterwards wsr questions fails in M1 (NO_PROJECT) and succeeds in S
    const eQM1 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 660 });
    assert.equal(await runCli(['questions'], eQM1.deps), EXIT.REJECTED);
    assert.match(eQM1.err.join('\n'), /^NO_PROJECT:/m);

    const eQS = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 670 });
    assert.equal(await runCli(['questions'], eQS.deps), EXIT.OK, JSON.stringify(eQS.err));
  });
});

test('main handoff S6b: first MAIN_SWITCH POST takes 25 s on fake clock -> no 2nd attempt inside W1; next tick sends the 2nd MAIN_SWITCH', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(611);
    const okEvId = uid(612);
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
    const { routes: baseRoutes, mainStateDir, projFile, proj, mainId, succId, childAId, childBId } = ctx;

    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-orch',
      dataEndState: 'CONFIRMED',
    });

    let slowFired = false;
    const routes = {
      ...baseRoutes,
      [`POST ${msgsPath(childAId)}`]: (rec) => {
        if (!slowFired && headerOf(rec.body.text)?.typ === 'MAIN_SWITCH') {
          slowFired = true;
          clock.t += 25000;
        }
        return { status: 200, json: { ok: true } };
      },
      [`POST ${msgsPath(childBId)}`]: (rec) => {
        if (!slowFired && headerOf(rec.body.text)?.typ === 'MAIN_SWITCH') {
          slowFired = true;
          clock.t += 25000;
        }
        return { status: 200, json: { ok: true } };
      },
    };

    const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 700 });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));
    assert.equal(slowFired, true);

    const mwPostsInW1 = rSw.posts().filter((p) => headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    assert.equal(mwPostsInW1.length, 1, `expected only 1 MAIN_SWITCH POST inside W1 after 25s, got ${mwPostsInW1.length}`);

    const pAfterW1 = await readJson(projFile);
    const mwEvents = pAfterW1.slots.map((s) => s.events.find((e) => e.typ === 'MAIN_SWITCH'));
    assert.equal(mwEvents.filter((e) => e.state === 'PLANNED' && e.attempts.length === 0).length, 1, '2nd MAIN_SWITCH must remain PLANNED with 0 attempts');
    assert.equal(mwEvents.filter((e) => e.state === 'OPEN' && e.attempts.length === 1).length, 1, '1st MAIN_SWITCH must be OPEN with 1 attempt');

    // Next tick sends the 2nd MAIN_SWITCH
    const eTick = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 720 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    const tickMwPosts = eTick.posts().filter((p) => headerOf(p.body.text)?.typ === 'MAIN_SWITCH');
    assert.equal(tickMwPosts.length, 1, `next tick must send the remaining MAIN_SWITCH once, got ${tickMwPosts.length}`);
    assert.notEqual(tickMwPosts[0].path, mwPostsInW1[0].path, 'tick must send to the second seat');
  });
});

test('main handoff S6c: process end right after W1 write (child process) -> next tick sends every MAIN_SWITCH and takeover MSG once; repeated HANDOFF_OK -> ACK, no 2nd MAIN_SWITCH', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(621);
    const okEvId = uid(622);
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
    const { routes, mainStateDir, projFile, proj, mainId, succId, childAId, childBId } = ctx;

    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-orch',
      dataEndState: 'CONFIRMED',
    });

    const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });
    const okFile = path.join(ws.workDir, 's6c-ok.txt');
    await fsp.writeFile(okFile, okBody, 'utf8');

    const crashRes = await spawnChildScript(CRASH_AFTER_W1_SCRIPT, {
      WSR_CLI_URL: CLI_URL,
      WSR_STATE_URL: STATE_URL,
      WSR_HOME: ws.mainHome,
      WSR_ROOT: ws.root,
      WSR_MAIN_ID: mainId,
      WSR_SUCC_ID: succId,
      WSR_NOW: String(clock.t),
      WSR_ARGV: JSON.stringify(['receive', '--file', okFile]),
    });
    assert.equal(crashRes.code, 9, `expected crash exit 9 after W1 write, got ${crashRes.code}; stdout=${crashRes.stdout} stderr=${crashRes.stderr}`);

    const pCrashed = await readJson(projFile);
    assert.equal(pCrashed.main.sessionId, succId);
    for (const s of pCrashed.slots) {
      const mw = s.events.find((e) => e.typ === 'MAIN_SWITCH');
      assert.equal(mw.state, 'PLANNED');
      assert.equal(mw.attempts.length, 0);
    }
    const takeEv = pCrashed.mainEvents.find((e) => e.typ === 'MSG' && e.target.sessionId === succId);
    assert.equal(takeEv.state, 'PLANNED');
    assert.equal(takeEv.attempts.length, 0);

    // Next tick sends both MAIN_SWITCH and takeover MSG exactly once
    const eTick1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 750 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick1.deps);
    await runCli(['tick'], eTick1.deps);
    assert.equal(eTick1.posts().filter((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH').length, 1);
    assert.equal(eTick1.posts().filter((p) => p.path === msgsPath(childBId) && headerOf(p.body.text)?.typ === 'MAIN_SWITCH').length, 1);
    assert.equal(eTick1.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'MSG').length, 1);

    // Second tick sends 0 more
    const eTick2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 760 });
    await runCli(['tick'], eTick2.deps);
    assert.equal(eTick2.posts().length, 0);

    // Repeated HANDOFF_OK to M1 -> ACK to S, project byte-identical, no 2nd MAIN_SWITCH
    const rawBeforeRep = await fsp.readFile(projFile);
    const rRep = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 770 });
    assert.equal(rRep.code, EXIT.OK, JSON.stringify(rRep.err));
    const repAck = rRep.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK');
    assert.ok(repAck, 'repeated HANDOFF_OK must send ACK to S');
    assert.equal(rRep.posts().filter((p) => headerOf(p.body.text)?.typ === 'MAIN_SWITCH').length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBeforeRep);
  });
});

test('main handoff S6d: under lock MAIN_CHANGED, SEAT_CHANGED (rebuild seat / open seat handoff), and CLOSING -> DISCARDED with reason, NACK HANDOFF_DISCARDED, zero MAIN_SWITCH', { timeout: CASE_MS }, async () => {
  const cases = [
    {
      label: 'MAIN_CHANGED (via under-lock breakpoint)',
      reason: 'MAIN_CHANGED',
      viaLockBreakpoint: true,
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.main.sessionId = uid(888);
        await writeJson(projFile, p);
      },
    },
    {
      label: 'SEAT_CHANGED (seat in rebuild state RELEASING)',
      reason: 'SEAT_CHANGED',
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.slots[0].state = 'RELEASING';
        await writeJson(projFile, p);
      },
    },
    {
      label: 'SEAT_CHANGED (open seat handoff)',
      reason: 'SEAT_CHANGED',
      mutate: async ({ projFile, childAId, clock }) => {
        const p = await readJson(projFile);
        p.handoffs.push({
          handoffId: uid(889), seq: 1, roleId: p.slots[0].roleId, from: childAId, to: uid(890),
          toHost: COMP_SEAT_A, startHost: COMP_SEAT_A, started: true, startOpen: false,
          attempt: 1, model: 'model-orch', beforeStart: [], openAtStart: [],
          state: 'OFFER', reason: null, createdAt: new Date(clock.t).toISOString(),
        });
        await writeJson(projFile, p);
      },
    },
    {
      label: 'CLOSING (project closing)',
      reason: 'CLOSING',
      mutate: async ({ projFile, mainId, clock }) => {
        const p = await readJson(projFile);
        p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
        await writeJson(projFile, p);
      },
    },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    if (c.viaLockBreakpoint && !OS_LOCK) continue;
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(630 + i);
      const okEvId = uid(640 + i);
      const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
      const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;

      await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-orch',
        dataEndState: 'CONFIRMED',
      });

      let fsOverrides;
      let fired = false;
      if (c.viaLockBreakpoint) {
        const locksPath = path.join(mainStateDir, 'locks');
        fsOverrides = {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              fired = true;
              await c.mutate(ctx);
            }
            return orig(p, ...rest);
          },
        };
      } else {
        await c.mutate(ctx);
      }

      const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });
      const r = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 800 + i, fsOverrides });
      if (c.viaLockBreakpoint) assert.equal(fired, true, `${c.label}: lock breakpoint did not fire`);
      assert.equal(r.code, EXIT.FAIL, `${c.label}: expected exit 1, got ${r.code}: ${JSON.stringify(r.err)}`);
      const rep = extractReply(r.posts().find((p) => p.path === msgsPath(succId)).body.text);
      assert.equal(rep.hdr.typ, 'NACK', `${c.label}: expected NACK`);
      assert.equal(rep.body, 'reason=HANDOFF_DISCARDED', `${c.label}: expected HANDOFF_DISCARDED`);

      const pAfter = await readJson(projFile);
      const h = pAfter.handoffs.find((x) => x.handoffId === handoffId);
      assert.equal(h.state, 'DISCARDED', `${c.label}: entry must be DISCARDED`);
      assert.equal(h.reason, c.reason, `${c.label}: entry reason must be ${c.reason}, got ${h.reason}`);
      assert.equal(pAfter.slots.flatMap((s) => s.events).filter((e) => e.typ === 'MAIN_SWITCH').length, 0, `${c.label}: 0 MAIN_SWITCH allowed`);
      if (c.reason !== 'MAIN_CHANGED') assert.equal(pAfter.main.sessionId, mainId);
    });
  }
});

test('main handoff S6e: overlapping HANDOFF_OK and wsr handoff abort --main -> exactly one wins in both orders', { timeout: CASE_MS }, async (t) => {
  if (!OS_LOCK) {
    t.skip('overlap breakpoint requires an OS lock');
    return;
  }

  // Order 1: HANDOFF_OK wins while abort --main waits before lock
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(651);
    const okEvId = uid(652);
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
    const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-orch',
      dataEndState: 'CONFIRMED',
    });
    const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });

    const locksPath = path.join(mainStateDir, 'locks');
    let fired = false;
    let rOk = null;
    const eAb = makeEnv(ws.mainHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 850,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!fired && normPath(p) === normPath(locksPath)) {
            fired = true;
            rOk = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 860 });
          }
          return orig(p, ...rest);
        },
      },
    });
    const abCode = await runCli(['handoff', 'abort', '--main'], eAb.deps);
    assert.equal(fired, true, 'Order 1 breakpoint did not fire');
    assert.equal(rOk.code, EXIT.OK, `Order 1 HANDOFF_OK must win: ${JSON.stringify(rOk.err)}`);
    assert.equal(abCode, EXIT.REJECTED, `Order 1 abort --main must lose with exit 7, got ${abCode}: ${JSON.stringify(eAb.err)}`);
    const pFinal = await readJson(projFile);
    assert.equal(pFinal.main.sessionId, succId);
    assert.equal(pFinal.handoffs.find((h) => h.handoffId === handoffId).state, 'SWITCHED');
    assert.equal(pFinal.slots.flatMap((s) => s.events).filter((e) => e.typ === 'MAIN_SWITCH').length, 2);
  });

  // Order 2: abort --main wins while HANDOFF_OK waits before lock
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(653);
    const okEvId = uid(654);
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
    const { routes, mainStateDir, projFile, proj, mainId, succId } = ctx;
    await openMainByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-orch',
      dataEndState: 'CONFIRMED',
    });
    const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });

    const locksPath = path.join(mainStateDir, 'locks');
    let fired = false;
    let abCode = null;
    const rOk = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, {
      routes, clock, uuidStart: 870,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!fired && normPath(p) === normPath(locksPath)) {
            fired = true;
            const eAb = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 880 });
            abCode = await runCli(['handoff', 'abort', '--main'], eAb.deps);
          }
          return orig(p, ...rest);
        },
      },
    });
    assert.equal(fired, true, 'Order 2 breakpoint did not fire');
    assert.equal(abCode, EXIT.OK, 'Order 2 abort --main must win');
    assert.equal(rOk.code, EXIT.FAIL, `Order 2 HANDOFF_OK must lose with NACK, got ${rOk.code}`);
    const rep = extractReply(rOk.posts().find((p) => p.path === msgsPath(succId)).body.text);
    assert.equal(rep.hdr.typ, 'NACK');
    assert.equal(rep.body, 'reason=HANDOFF_DISCARDED');
    const pFinal = await readJson(projFile);
    assert.equal(pFinal.main.sessionId, mainId);
    assert.equal(pFinal.handoffs.find((h) => h.handoffId === handoffId).state, 'DISCARDED');
    assert.equal(pFinal.handoffs.find((h) => h.handoffId === handoffId).reason, 'ABORTED');
    assert.equal(pFinal.slots.flatMap((s) => s.events).filter((e) => e.typ === 'MAIN_SWITCH').length, 0);
  });
});

// ===========================================================================
// S9: Main check (W8) — control, green on the base
// ===========================================================================

// Keeps post-W1 events non-due so tick only evaluates main check (both on base and after implementation).
async function quietPostSwitchEvents(projFile, atIso) {
  const p = await readJson(projFile);
  const atMs = Date.parse(atIso);
  for (const s of p.slots ?? []) {
    for (const ev of s.events ?? []) {
      if (ev.typ === 'MAIN_SWITCH' && !ev.endState) {
        ev.state = 'OPEN';
        ev.firstAttemptAt = atIso;
        ev.deadlineAt = new Date(atMs + 60 * MIN).toISOString();
        ev.attempts = [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
      }
    }
  }
  for (const ev of p.mainEvents ?? []) {
    if (ev.typ === 'MSG' && !ev.endState) {
      ev.state = 'DONE';
      ev.endState = 'CONFIRMED';
      ev.firstAttemptAt = atIso;
      ev.deadlineAt = new Date(atMs + 60 * MIN).toISOString();
      ev.attempts = [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
      ev.log = [{ at: atIso, typ: 'ACK', reason: null }];
    }
  }
  await writeJson(projFile, p);
}

test('main handoff S9: W8 main check control (green on base) — M1 archived after W1 does not close; S archived closes as today; W1 between home GET and lock write does not close and writes nothing', { timeout: CASE_MS }, async () => {
  // 1) M1 archived after W1 -> project does NOT close
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
    const { mainStateDir, projFile, proj, mainId, succId, childAId, childBId } = ctx;
    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId: uid(901), at: new Date(T0 - 2 * MIN).toISOString(), status: 'OPEN',
    });
    await quietPostSwitchEvents(projFile, new Date(T0 - 2 * MIN).toISOString());

    writeArchiveEvidence(ws.mainHome, mainId);
    // Home list omits M1 (archived), keeps S (live)
    const routes = makeSessionRoutes([
      { id: succId, title: `${proj.name} main`, computerId: COMP_MAIN },
      { id: childAId, title: 'SeatA', computerId: COMP_SEAT_A },
      { id: childBId, title: 'SeatB', computerId: COMP_SEAT_B },
    ]);

    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 910 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.status, 'ACTIVE');
    assert.equal(pAfter.closing ?? null, null);
    assert.equal(eTick.posts().filter((p) => headerOf(p.body.text)?.typ === 'RELEASE').length, 0);
  });

  // 2) S archived after W1 -> project closes and sends RELEASE to each ACTIVE seat
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
    const { mainStateDir, projFile, proj, mainId, succId, childAId, childBId } = ctx;
    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId: uid(902), at: new Date(T0 - 2 * MIN).toISOString(), status: 'OPEN',
    });
    await quietPostSwitchEvents(projFile, new Date(T0 - 2 * MIN).toISOString());

    writeArchiveEvidence(ws.mainHome, succId);
    // Home list omits S (archived)
    const routes = makeSessionRoutes([
      { id: mainId, title: proj.name, computerId: COMP_MAIN },
      { id: childAId, title: 'SeatA', computerId: COMP_SEAT_A },
      { id: childBId, title: 'SeatB', computerId: COMP_SEAT_B },
    ]);

    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 920 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.closing?.reason, 'MAIN_ARCHIVED');
    assert.equal(pAfter.closing?.mainSessionId, succId);
    assert.equal(eTick.posts().filter((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'RELEASE').length, 1);
    assert.equal(eTick.posts().filter((p) => p.path === msgsPath(childBId) && headerOf(p.body.text)?.typ === 'RELEASE').length, 1);
  });

  // 3) Immediate case: main check takes M1 as candidate; W1 runs between home GET and lock write -> no close, no new project write
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
    const { mainStateDir, projFile, proj, mainId, succId, childAId, childBId } = ctx;
    writeArchiveEvidence(ws.mainHome, mainId);

    let fired = false;
    let rawAfterSwitch = null;
    let writesAtSwitch = 0;
    const baseRoutes = makeSessionRoutes([
      { id: succId, title: `${proj.name} main`, computerId: COMP_MAIN },
      { id: childAId, title: 'SeatA', computerId: COMP_SEAT_A },
      { id: childBId, title: 'SeatB', computerId: COMP_SEAT_B },
    ]);
    let eTick;
    const routes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': async () => {
        if (!fired) {
          fired = true;
          await switchByHand({
            stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
            handoffId: uid(903), at: new Date(T0 - 2 * MIN).toISOString(), status: 'OPEN',
          });
          await quietPostSwitchEvents(projFile, new Date(T0 - 2 * MIN).toISOString());
          rawAfterSwitch = await fsp.readFile(projFile);
          writesAtSwitch = eTick.projWrites.length;
        }
        return baseRoutes['GET /api/v0/sessions/workstreams/home'];
      },
    };

    eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 930 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal(fired, true, 'W1 breakpoint on home GET did not fire');
    assert.equal(eTick.projWrites.length, writesAtSwitch, 'no new project write may happen after W1 switch');
    assert.deepEqual(await fsp.readFile(projFile), rawAfterSwitch, 'project file must stay byte-identical after W1 switch');
    const pFinal = await readJson(projFile);
    assert.equal(pFinal.status, 'ACTIVE');
    assert.equal(pFinal.closing ?? null, null);
    assert.equal(pFinal.main.sessionId, succId);
    assert.equal(eTick.posts().filter((p) => headerOf(p.body.text)?.typ === 'RELEASE').length, 0);
  });
});

// ===========================================================================
// S6f / S6g: Open HANDOFF_DATA handling in handleHandoffOk (main path)
// ===========================================================================

test('main handoff S6f: HANDOFF_OK before data receipt ends open HANDOFF_DATA as DONE/CONFIRMED in the switch write, keeps other events byte-identical, ignores late receipts and repeats, and unblocks main-switch completion', { timeout: CASE_MS }, async (t) => {
  await t.test('ends matching open HANDOFF_DATA in switch write, preserves other events, late ACK/NACK and repeated HANDOFF_OK change nothing', async () => {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(701);
      const okEvId = uid(702);
      const otherHandoffId = uid(703);
      const alreadyEndedId = uid(704);
      const otherHandoffEvId = uid(705);
      const seatRoleEvId = uid(706);

      const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
      const { routes, mainStateDir, projFile, proj, mainId, succId, childAId } = ctx;
      const seatA = proj.slots.find((s) => s.sessionId === childAId);

      const opened = await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-main-next',
        dataEndState: null,
      });

      const pBefore = await readJson(projFile);
      const openDataEv = pBefore.mainEvents.find((e) => e.eventId === opened.dataEventId);
      assert.ok(openDataEv && openDataEv.state === 'OPEN' && openDataEv.endState === null);

      const alreadyEndedEv = { ...openDataEv, eventId: alreadyEndedId, state: 'DONE', endState: 'FAILED(DEADLINE)' };
      const otherHandoffEv = { ...openDataEv, eventId: otherHandoffEvId, handoffId: otherHandoffId, state: 'OPEN', endState: null };
      const seatRoleEv = {
        ...openDataEv,
        eventId: seatRoleEvId,
        target: { sessionId: succId, name: seatA.name },
        state: 'OPEN',
        endState: null,
      };
      pBefore.mainEvents.push(alreadyEndedEv, otherHandoffEv);
      pBefore.slots.find((s) => s.roleId === seatA.roleId).events.push(seatRoleEv);
      await writeJson(projFile, pBefore);

      const snapAlreadyEnded = JSON.stringify(alreadyEndedEv);
      const snapOtherHandoff = JSON.stringify(otherHandoffEv);
      const snapSeatRole = JSON.stringify(seatRoleEv);

      // HANDOFF_OK arrives before any HANDOFF_DATA receipt
      const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });
      const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 710 });
      assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

      // Verify in the SAME project write that switches main
      const relProj = `projects/${proj.projectId}.json`;
      const swSnap = rSw.projWrites.filter((w) => w.rel === relProj).map((w) => w.snap)
        .find((p) => p.main?.sessionId === succId);
      assert.ok(swSnap, 'expected a switch write setting p.main.sessionId to succId');

      const swDataEv = swSnap.mainEvents.find((e) => e.eventId === opened.dataEventId);
      assert.equal(swDataEv?.state, 'DONE', 'switch write must set matching HANDOFF_DATA state=DONE');
      assert.equal(swDataEv?.endState, 'CONFIRMED', 'switch write must set matching HANDOFF_DATA endState=CONFIRMED');
      assert.equal(
        JSON.stringify(swSnap.mainEvents.find((e) => e.eventId === alreadyEndedId)),
        snapAlreadyEnded,
        'already-ended HANDOFF_DATA must stay byte-identical in switch write',
      );
      assert.equal(
        JSON.stringify(swSnap.mainEvents.find((e) => e.eventId === otherHandoffEvId)),
        snapOtherHandoff,
        'other-handoff HANDOFF_DATA must stay byte-identical in switch write',
      );
      assert.equal(
        JSON.stringify(swSnap.slots.find((s) => s.roleId === seatA.roleId).events.find((e) => e.eventId === seatRoleEvId)),
        snapSeatRole,
        'other-role HANDOFF_DATA with same handoffId must stay byte-identical in switch write',
      );

      // Final persisted state and blocker check for the switched data event
      const pAfter = await readJson(projFile);
      const blockersAfter = mainSwitchBlockers(pAfter, mainId);
      assert.equal(
        blockersAfter.some((l) => l.includes(opened.dataEventId.slice(0, 8).toLowerCase())),
        false,
        `mainSwitchBlockers must not cite ended HANDOFF_DATA ${opened.dataEventId.slice(0, 8)}: ${JSON.stringify(blockersAfter)}`,
      );

      // Late ACK and late NACK for HANDOFF_DATA keep DONE/CONFIRMED and SWITCHED
      const lateAck = buildReply({ typ: 'ACK', ref: opened.dataEventId, from: succId, target: mainId });
      const rLateAck = await deliverText(ws.mainHome, ws.workDir, mainId, lateAck, { routes, clock, uuidStart: 720 });
      assert.equal(rLateAck.code, EXIT.OK, JSON.stringify(rLateAck.err));
      const lateNack = buildReply({ typ: 'NACK', ref: opened.dataEventId, from: succId, target: mainId, reason: 'UNKNOWN_TYPE' });
      const rLateNack = await deliverText(ws.mainHome, ws.workDir, mainId, lateNack, { routes, clock, uuidStart: 730 });
      assert.equal(rLateNack.code, EXIT.OK, JSON.stringify(rLateNack.err));

      const pAfterReceipts = await readJson(projFile);
      const evAfterReceipts = pAfterReceipts.mainEvents.find((e) => e.eventId === opened.dataEventId);
      assert.equal(evAfterReceipts.state, 'DONE');
      assert.equal(evAfterReceipts.endState, 'CONFIRMED');
      assert.deepEqual(evAfterReceipts.log.map((l) => l.typ), ['ACK', 'NACK']);
      assert.equal(pAfterReceipts.handoffs.find((h) => h.handoffId === handoffId).state, 'SWITCHED');

      // Repeated HANDOFF_OK (same eventId and new eventId) changes nothing
      const rawBeforeRep = await fsp.readFile(projFile);
      const rRep1 = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 740 });
      assert.equal(rRep1.code, EXIT.OK, JSON.stringify(rRep1.err));
      assert.equal(extractReply(rRep1.posts().find((p) => p.path === msgsPath(succId)).body.text).hdr.typ, 'ACK');
      assert.deepEqual(await fsp.readFile(projFile), rawBeforeRep, 'repeated HANDOFF_OK (same eventId) must leave project byte-identical');

      const okBody2 = buildMainHandoffOk({ eventId: uid(707), proj, from: succId, target: mainId, handoffId, seq: 1 });
      const rRep2 = await deliverText(ws.mainHome, ws.workDir, mainId, okBody2, { routes, clock, uuidStart: 750 });
      assert.equal(rRep2.code, EXIT.OK, JSON.stringify(rRep2.err));
      assert.equal(extractReply(rRep2.posts().find((p) => p.path === msgsPath(succId)).body.text).hdr.typ, 'ACK');
      assert.deepEqual(await fsp.readFile(projFile), rawBeforeRep, 'repeated HANDOFF_OK (new eventId) must leave project byte-identical');
    });
  });

  await t.test('unblocks mainSwitchBlockers, main-handoff completion, and old main archive-self without data receipt', async () => {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(708);
      const okEvId = uid(709);
      const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
      const { routes: baseRoutes, mainStateDir, projFile, proj, mainId, succId, childAId, childBId } = ctx;

      await openMainByHand({
        stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
        handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-main-next',
        dataEndState: null,
      });

      const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });
      const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes: baseRoutes, clock, uuidStart: 760 });
      assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

      // Confirm MAIN_SWITCH for both active seats (addressed to new main) and takeover MSG (addressed to old main)
      const pSw = await readJson(projFile);
      for (const sid of [childAId, childBId]) {
        const seat = pSw.slots.find((s) => s.sessionId === sid);
        const mwEv = seat.events.find((e) => e.typ === 'MAIN_SWITCH');
        const mwAck = buildReply({ typ: 'ACK', ref: mwEv.eventId, from: sid, target: succId });
        const rMw = await deliverText(ws.mainHome, ws.workDir, succId, mwAck, { routes: baseRoutes, clock, uuidStart: 770 });
        assert.equal(rMw.code, EXIT.OK, JSON.stringify(rMw.err));
      }
      const takeEv = pSw.mainEvents.find((e) => e.typ === 'MSG' && e.target?.sessionId === succId);
      assert.ok(takeEv, 'expected takeover MSG in mainEvents');
      const takeAck = buildReply({ typ: 'ACK', ref: takeEv.eventId, from: succId, target: mainId });
      const rTake = await deliverText(ws.mainHome, ws.workDir, mainId, takeAck, { routes: baseRoutes, clock, uuidStart: 780 });
      assert.equal(rTake.code, EXIT.OK, JSON.stringify(rTake.err));

      const pDone = await readJson(projFile);
      assert.deepEqual(
        mainSwitchBlockers(pDone, mainId),
        [],
        'old main must have zero mainSwitchBlockers once seats and takeover confirm without data receipt',
      );
      const hDone = pDone.handoffs.find((h) => h.handoffId === handoffId);
      assert.equal(typeof hDone.completedAt === 'string' && hDone.completedAt.length > 0, true, 'main handoff must record completedAt');
      assert.ok(
        pDone.mainEvents.some((e) => e.typ === 'MSG' && e.target?.sessionId === mainId && e.body.includes(`main_switch=${handoffId} completed`)),
        'completion MSG to old main must be queued',
      );

      // Old main archive-self succeeds (not refused with MAIN_SWITCH_OPEN)
      const archiveRoutes = {
        ...baseRoutes,
        [`DELETE ${sessPath(mainId)}?computerId=${COMP_MAIN}`]: { status: 200, json: { ok: true } },
        [`GET ${sessPath(mainId)}?computerId=${COMP_MAIN}`]: { status: 404, json: { error: 'not found' } },
      };
      const eArch = makeEnv(ws.mainHome, { routes: archiveRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 790 });
      assertStateInTemp(ws.mainHome, ['archive-self'], eArch.deps);
      assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK, `archive-self must not be blocked: ${JSON.stringify(eArch.err)}`);

      // Later main handoff from successor is allowed (dry preflight)
      const nextRecFile = path.join(ws.workDir, 's6f-next-main-rec.json');
      await writeMainRecord(nextRecFile);
      const eNext = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 795 });
      assertStateInTemp(ws.mainHome, ['handoff', 'new', '--main', '--file', nextRecFile, '--dry'], eNext.deps);
      assert.equal(
        await runCli(['handoff', 'new', '--main', '--file', nextRecFile, '--dry'], eNext.deps),
        EXIT.OK,
        `subsequent main handoff must not be refused: ${JSON.stringify(eNext.err)}`,
      );
    });
  });
});

test('main handoff S6g: rejected HANDOFF_OK (CLOSING, SEAT_CHANGED, MAIN_CHANGED) ends matching open HANDOFF_DATA in the discard write, preserves other events, and ignores late receipts and repeats', { timeout: CASE_MS }, async (t) => {
  const newMainId = uid(888);
  const cases = [
    {
      label: 'CLOSING (project closing)',
      reason: 'CLOSING',
      expectedEndState: 'FAILED(CLOSING)',
      mutate: async ({ projFile, mainId, clock }) => {
        const p = await readJson(projFile);
        p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
        await writeJson(projFile, p);
      },
    },
    {
      label: 'CLOSING (project CLOSED)',
      reason: 'CLOSING',
      expectedEndState: 'FAILED(CLOSING)',
      mutate: async ({ projFile, clock }) => {
        const p = await readJson(projFile);
        p.status = 'CLOSED';
        p.closedAt = new Date(clock.t).toISOString();
        await writeJson(projFile, p);
      },
    },
    {
      label: 'SEAT_CHANGED (seat in RELEASING)',
      reason: 'SEAT_CHANGED',
      expectedEndState: 'FAILED(RELEASED)',
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.slots[0].state = 'RELEASING';
        await writeJson(projFile, p);
      },
    },
    {
      label: 'SEAT_CHANGED (open seat handoff)',
      reason: 'SEAT_CHANGED',
      expectedEndState: 'FAILED(RELEASED)',
      mutate: async ({ projFile, childAId, clock }) => {
        const p = await readJson(projFile);
        p.handoffs.push({
          handoffId: uid(889), seq: 1, roleId: p.slots[0].roleId, from: childAId, to: uid(890),
          toHost: COMP_SEAT_A, startHost: COMP_SEAT_A, started: true, startOpen: false,
          attempt: 1, model: 'model-orch', beforeStart: [], openAtStart: [],
          state: 'OFFER', reason: null, createdAt: new Date(clock.t).toISOString(),
        });
        await writeJson(projFile, p);
      },
    },
    {
      label: 'MAIN_CHANGED (under-lock main switch)',
      reason: 'MAIN_CHANGED',
      expectedEndState: 'FAILED(SWITCHED)',
      viaLockBreakpoint: true,
      mutate: async ({ projFile, mainId }) => {
        const p = await readJson(projFile);
        p.main.sessionId = newMainId;
        p.main.predecessors = [...(p.main.predecessors ?? []), mainId];
        await writeJson(projFile, p);
      },
    },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    await t.test(c.label, { skip: c.viaLockBreakpoint && !OS_LOCK && 'requires an OS lock' }, async () => {
      await withTempWorkspace(async (ws) => {
        const clock = { t: T0 };
        const handoffId = uid(730 + i * 5);
        const okEvId = uid(731 + i * 5);
        const otherHandoffId = uid(732 + i * 5);
        const alreadyEndedId = uid(733 + i * 5);
        const otherHandoffEvId = uid(734 + i * 5);
        const seatRoleEvId = uid(780 + i);

        const ctx = await setupSwitchProject(ws, { clock, includeReleased: false });
        const { routes, mainStateDir, projFile, proj, mainId, succId, childAId } = ctx;
        const seatA = proj.slots.find((s) => s.sessionId === childAId);

        const opened = await openMainByHand({
          stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
          handoffId, state: 'RECORD', at: new Date(clock.t).toISOString(), model: 'model-orch',
          dataEndState: null,
        });

        const pSeed = await readJson(projFile);
        const openDataEv = pSeed.mainEvents.find((e) => e.eventId === opened.dataEventId);
        assert.ok(openDataEv && openDataEv.state === 'OPEN' && openDataEv.endState === null);

        const alreadyEndedEv = { ...openDataEv, eventId: alreadyEndedId, state: 'DONE', endState: 'FAILED(DEADLINE)' };
        const otherHandoffEv = { ...openDataEv, eventId: otherHandoffEvId, handoffId: otherHandoffId, state: 'OPEN', endState: null };
        const seatRoleEv = {
          ...openDataEv,
          eventId: seatRoleEvId,
          target: { sessionId: succId, name: seatA.name },
          state: 'OPEN',
          endState: null,
        };
        pSeed.mainEvents.push(alreadyEndedEv, otherHandoffEv);
        pSeed.slots.find((s) => s.roleId === seatA.roleId).events.push(seatRoleEv);
        await writeJson(projFile, pSeed);

        const snapAlreadyEnded = JSON.stringify(alreadyEndedEv);
        const snapOtherHandoff = JSON.stringify(otherHandoffEv);
        const snapSeatRole = JSON.stringify(seatRoleEv);

        let fsOverrides;
        let fired = false;
        if (c.viaLockBreakpoint) {
          const locksPath = path.join(mainStateDir, 'locks');
          fsOverrides = {
            lstat: async (orig, p, ...rest) => {
              if (!fired && normPath(p) === normPath(locksPath)) {
                fired = true;
                await c.mutate(ctx);
              }
              return orig(p, ...rest);
            },
          };
        } else {
          await c.mutate(ctx);
        }

        const okBody = buildMainHandoffOk({ eventId: okEvId, proj, from: succId, target: mainId, handoffId, seq: 1 });
        const r = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 800 + i, fsOverrides });
        if (c.viaLockBreakpoint) assert.equal(fired, true, `${c.label}: lock breakpoint did not fire`);
        assert.equal(r.code, EXIT.FAIL, `${c.label}: expected exit 1, got ${r.code}`);
        const rep = extractReply(r.posts().find((p) => p.path === msgsPath(succId)).body.text);
        assert.equal(rep.hdr.typ, 'NACK');
        assert.equal(rep.body, 'reason=HANDOFF_DISCARDED');

        // Verify in the SAME project write that discards the handoff
        const relProj = `projects/${proj.projectId}.json`;
        const discardSnap = r.projWrites.filter((w) => w.rel === relProj).map((w) => w.snap)
          .find((p) => p.handoffs?.find((h) => h.handoffId === handoffId)?.state === 'DISCARDED');
        assert.ok(discardSnap, `${c.label}: expected a project write discarding the handoff`);
        const hDisc = discardSnap.handoffs.find((h) => h.handoffId === handoffId);
        assert.equal(hDisc.reason, c.reason);

        const discDataEv = discardSnap.mainEvents.find((e) => e.eventId === opened.dataEventId);
        assert.equal(discDataEv?.state, 'DONE', `${c.label}: discard write must set HANDOFF_DATA state=DONE`);
        assert.equal(discDataEv?.endState, c.expectedEndState, `${c.label}: discard write must set HANDOFF_DATA endState=${c.expectedEndState}`);
        assert.equal(
          JSON.stringify(discardSnap.mainEvents.find((e) => e.eventId === alreadyEndedId)),
          snapAlreadyEnded,
          `${c.label}: already-ended HANDOFF_DATA must stay byte-identical`,
        );
        assert.equal(
          JSON.stringify(discardSnap.mainEvents.find((e) => e.eventId === otherHandoffEvId)),
          snapOtherHandoff,
          `${c.label}: other-handoff HANDOFF_DATA must stay byte-identical`,
        );
        assert.equal(
          JSON.stringify(discardSnap.slots.find((s) => s.roleId === seatA.roleId).events.find((e) => e.eventId === seatRoleEvId)),
          snapSeatRole,
          `${c.label}: other-role HANDOFF_DATA must stay byte-identical`,
        );

        // Late ACK and late NACK for HANDOFF_DATA change neither endState nor handoff
        const lateAck = buildReply({ typ: 'ACK', ref: opened.dataEventId, from: succId, target: mainId });
        const rLateAck = await deliverText(ws.mainHome, ws.workDir, mainId, lateAck, { routes, clock, uuidStart: 820 + i });
        assert.equal(rLateAck.code, EXIT.FAIL, `${c.label}: late ACK on FAILED event keeps exit 1`);
        const lateNack = buildReply({ typ: 'NACK', ref: opened.dataEventId, from: succId, target: mainId, reason: 'UNKNOWN_TYPE' });
        const rLateNack = await deliverText(ws.mainHome, ws.workDir, mainId, lateNack, { routes, clock, uuidStart: 830 + i });
        assert.equal(rLateNack.code, EXIT.FAIL, `${c.label}: late NACK on FAILED event keeps exit 1`);

        const pLate = await readJson(projFile);
        const evLate = pLate.mainEvents.find((e) => e.eventId === opened.dataEventId);
        assert.equal(evLate.state, 'DONE');
        assert.equal(evLate.endState, c.expectedEndState);
        assert.deepEqual(evLate.log.map((l) => l.typ), ['ACK', 'NACK']);
        const hLate = pLate.handoffs.find((h) => h.handoffId === handoffId);
        assert.equal(hLate.state, 'DISCARDED');
        assert.equal(hLate.reason, c.reason);

        // Repeated HANDOFF_OK changes nothing (project file byte-identical)
        const rawBeforeRep = await fsp.readFile(projFile);
        const rRep = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 840 + i });
        assert.equal(rRep.code, EXIT.FAIL);
        assert.deepEqual(await fsp.readFile(projFile), rawBeforeRep, `${c.label}: repeated HANDOFF_OK must leave project byte-identical`);
        if (c.reason === 'MAIN_CHANGED') {
          const repToNewMain = buildMainHandoffOk({ eventId: uid(850 + i), proj, from: succId, target: newMainId, handoffId, seq: 1 });
          const rRepNew = await deliverText(ws.mainHome, ws.workDir, newMainId, repToNewMain, { routes, clock, uuidStart: 860 + i });
          assert.equal(rRepNew.code, EXIT.FAIL);
          assert.equal(extractReply(rRepNew.posts().find((p) => p.path === msgsPath(succId)).body.text).body, 'reason=HANDOFF_DISCARDED');
          assert.deepEqual(await fsp.readFile(projFile), rawBeforeRep, `${c.label}: repeated HANDOFF_OK to new main must leave project byte-identical`);
        }
      });
    });
  }
});
