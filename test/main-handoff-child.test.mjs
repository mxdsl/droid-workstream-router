import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { mainSwitchText, switchByHand } from './helpers/main-handoff.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';
import { extractReply } from '../test-helpers/message-text.mjs';
import { makeOrderedWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for main handoff — S8 (child: Z1, Z2, Z3, W2, W9; M7, M12, M13, M17, M19).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_CHILD = 'comp-child';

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
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-ch-'));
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

function makeFakeFetch(routes = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, body };
    calls.push(rec);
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
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100, fsOverrides = {},
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFs = makeRecordingFs(stateDir, fsOverrides);
  const recFetch = makeFakeFetch(routes);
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
    orderedWrites: recFs.orderedWrites,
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

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `ch-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

async function setupChildMembership(ws, {
  projectName = 'ChildProj', clock = { t: T0 }, childInSharedHome = false,
} = {}) {
  const mainId = uid(1), succId = uid(2), childId = uid(3);
  const childHome = childInSharedHome ? ws.mainHome : ws.childHome;
  const childComp = childInSharedHome ? COMP_MAIN : COMP_CHILD;
  const routes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    { id: childId, title: 'ChildK', computerId: childComp },
  ]);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  const tf = path.join(ws.workDir, `task-${++msgSeq}.txt`);
  await fsp.writeFile(tf, 'Child work', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', tf], eAdd.deps), EXIT.OK);
  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  const rAs = await deliverText(childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 140 });
  assert.equal(rAs.code, EXIT.OK);
  if (childInSharedHome) assert.deepEqual(rAs.posts(), [], 'shared state folder: no receipt is posted');
  else await deliverText(ws.mainHome, ws.workDir, mainId, rAs.posts()[0].body.text, { routes, clock, uuidStart: 160 });

  const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
  await runCli(['status'], eSt.deps);
  const workPost = eSt.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'WORK');
  if (childInSharedHome) {
    assert.equal(workPost, undefined, 'shared state folder: WORK needs no message of its own');
  } else {
    const rW = await deliverText(childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: 200 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rW.posts()[0].body.text, { routes, clock, uuidStart: 220 });
  }

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const childStateDir = pathMod(process.platform).join(childHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];
  if (childInSharedHome) {
    assert.equal(seat.state, 'ACTIVE');
    assert.deepEqual(seat.events.filter((e) => e.typ === 'WORK').map((e) => e.endState), ['CONFIRMED']);
  }
  return { routes, mainStateDir, childStateDir, childHome, projFile, proj, seat, mainId, succId, childId, clock };
}

function buildMainSwitchMsg({ eventId, proj, seat, from, target, handoffId, succId, mainHost = COMP_MAIN, textOverride }) {
  return buildMessage({
    typ: 'MAIN_SWITCH',
    eventId,
    projectId: proj.projectId,
    from,
    target,
    roleId: seat.roleId,
    name: proj.name,
    text: textOverride ?? mainSwitchText({ projectName: proj.name, handoffId, successorId: succId, mainHost }),
  }).body;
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

// Exits with code 9 after the first redirected outbox file rename, the session file rename or the settled HANDOFF_OK rename.
const CRASH_CHILD_Z1_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const { resolveStateDir } = await import(process.env.WSR_STATE_URL);

const home = process.env.WSR_HOME;
const tmpRoot = process.env.WSR_ROOT;
const childId = process.env.WSR_CHILD_ID;
const succId = process.env.WSR_SUCC_ID;
const crashWhen = process.env.WSR_CRASH_WHEN; // 'first-outbox', 'session' or 'ok-settled'
const okId = process.env.WSR_OK_ID;
const argv = JSON.parse(process.env.WSR_ARGV);
let seq = 900;
const uid = (n) => [String(n).padStart(8, '0'), '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');

const fs = {
  ...fsp,
  rename: async (src, dst) => {
    const dstStr = String(dst);
    let snap = null;
    if (dstStr.endsWith('.json')) { try { snap = JSON.parse(await fsp.readFile(src, 'utf8')); } catch {} }
    const res = await fsp.rename(src, dst);
    if (crashWhen === 'first-outbox' && dstStr.includes(path.sep + 'outbox' + path.sep) && snap?.target?.sessionId === succId) {
      process.exit(9);
    }
    if (crashWhen === 'session' && dstStr.includes(path.sep + 'sessions' + path.sep) && snap?.membership?.mainSessionId === succId) {
      process.exit(9);
    }
    if (crashWhen === 'ok-settled' && dstStr.includes(path.sep + 'outbox' + path.sep) && snap?.eventId === okId && snap?.endState === 'CONFIRMED') {
      process.exit(9);
    }
    return res;
  },
};
const fetch = async () => ({ ok: true, status: 200, text: async () => '{"ok":true}', json: async () => ({ ok: true }) });
const clk = { t: Number(process.env.WSR_NOW) };
const deps = {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
  fs, platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: childId },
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
// S8: Child (Z1-Z3, W2)
// ===========================================================================

test('main handoff S8a: MAIN_SWITCH redirects both open QUESTIONs (incl. one with 3 failed attempts) BEFORE writing session file (M12, M13, M7), sends ACK to S, then first attempts to S with new deadline and due retry on failure', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(801);
    const mwEvId = uid(802);
    const ctx = await setupChildMembership(ws, { clock });
    const { routes: baseRoutes, childStateDir, proj, seat, mainId, succId, childId } = ctx;

    // 1) Real wsr question Q2 first with 3 failed HTTP-500 attempts (still OPEN, 3 attempts in attempts[])
    const fail500Routes = { ...baseRoutes, [`POST ${msgsPath(mainId)}`]: { status: 500, json: { error: 'temp fail' } } };
    const eQ2 = makeEnv(ws.childHome, { routes: fail500Routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 310 });
    assertStateInTemp(ws.childHome, ['question', 'Second open question with 3 fails'], eQ2.deps);
    assert.equal(await runCli(['question', 'Second open question with 3 fails'], eQ2.deps), EXIT.PENDING);
    const q2Id = headerOf(eQ2.posts()[0].body.text).eventId;

    clock.t = T0 + 11 * MIN;
    await runCli(['tick'], makeEnv(ws.childHome, { routes: fail500Routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 320 }).deps);
    clock.t = T0 + 22 * MIN;
    await runCli(['tick'], makeEnv(ws.childHome, { routes: fail500Routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 330 }).deps);

    // 2) Real wsr question Q1 at T0 + 23 min (1 accepted attempt)
    clock.t = T0 + 23 * MIN;
    const eQ1 = makeEnv(ws.childHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.childHome, ['question', 'First open question'], eQ1.deps);
    assert.equal(await runCli(['question', 'First open question'], eQ1.deps), EXIT.PENDING);
    const q1Id = headerOf(eQ1.posts()[0].body.text).eventId;

    const q1Before = await readJson(path.join(childStateDir, 'outbox', `${q1Id}.json`));
    const q2Before = await readJson(path.join(childStateDir, 'outbox', `${q2Id}.json`));
    assert.equal(q1Before.attempts.length, 1);
    assert.equal(q2Before.attempts.length, 3, 'Q2 fixture must have 3 failed attempts before Z1');
    assert.equal(q2Before.endState, null, 'Q2 must still be open');

    // Deliver MAIN_SWITCH at T0 + 25 min; make Q2's first attempt to S fail with 500 so retry becomes due
    clock.t = T0 + 25 * MIN;
    const z1PostOrder = [];
    const z1Routes = {
      ...baseRoutes,
      [`POST ${msgsPath(succId)}`]: (rec) => {
        const hdr = headerOf(rec.body.text);
        z1PostOrder.push({ target: succId, typ: hdr?.typ, id: hdr?.eventId ?? hdr?.ref });
        if (hdr?.typ === 'QUESTION' && hdr.eventId === q2Id) return { status: 500, json: { error: 'retry me' } };
        return { status: 200, json: { ok: true } };
      },
      [`POST ${msgsPath(mainId)}`]: (rec) => {
        const hdr = headerOf(rec.body.text);
        z1PostOrder.push({ target: mainId, typ: hdr?.typ, id: hdr?.eventId ?? hdr?.ref });
        return { status: 200, json: { ok: true } };
      },
    };

    const mwBody = buildMainSwitchMsg({ eventId: mwEvId, proj, seat, from: mainId, target: childId, handoffId, succId });
    const rZ1 = await deliverText(ws.childHome, ws.workDir, childId, mwBody, { routes: z1Routes, clock, uuidStart: 400 });
    assert.equal(rZ1.code, EXIT.OK, `MAIN_SWITCH must succeed, got ${rZ1.code}: out=${JSON.stringify(rZ1.out)} err=${JSON.stringify(rZ1.err)}`);

    // Check strict write ordering: BOTH outbox files redirected BEFORE session file written (M12)
    const idxQ1 = rZ1.orderedWrites.findIndex((w) => w.rel === `outbox/${q1Id}.json` && w.snap?.target?.sessionId === succId);
    const idxQ2 = rZ1.orderedWrites.findIndex((w) => w.rel === `outbox/${q2Id}.json` && w.snap?.target?.sessionId === succId);
    const idxSess = rZ1.orderedWrites.findIndex((w) => w.rel === `sessions/${childId}.json` && w.snap?.membership?.mainSessionId === succId);
    assert.ok(idxQ1 >= 0, 'Q1 outbox redirect write must be recorded');
    assert.ok(idxQ2 >= 0, 'Q2 outbox redirect write must be recorded');
    assert.ok(idxSess >= 0, 'session file switch write must be recorded');
    assert.ok(idxSess > idxQ1 && idxSess > idxQ2, `session file must be written AFTER both outbox redirects (M12): q1=${idxQ1}, q2=${idxQ2}, sess=${idxSess}`);

    // Verify redirected outbox snapshots (Z2, M13)
    for (const [label, snap, origId, origAttempts] of [
      ['Q1', rZ1.orderedWrites[idxQ1].snap, q1Id, q1Before.attempts],
      ['Q2', rZ1.orderedWrites[idxQ2].snap, q2Id, q2Before.attempts],
    ]) {
      assert.equal(snap.eventId, origId, `${label}: eventId must stay unchanged`);
      assert.equal(snap.target.sessionId, succId, `${label}: target must be S`);
      assert.equal(headerOf(snap.header).target, succId, `${label}: rebuilt header must target S`);
      assert.equal(headerOf(snap.header).eventId, origId, `${label}: rebuilt header must keep eventId`);
      assert.deepEqual(snap.attempts, [], `${label}: attempts must be cleared on redirect (M13)`);
      assert.equal(snap.firstAttemptAt, null, `${label}: firstAttemptAt must be cleared`);
      assert.equal(snap.deadlineAt, null, `${label}: deadlineAt must be cleared`);
      assert.equal(snap.state, 'PLANNED', `${label}: state must be PLANNED`);
      assert.equal(snap.catchUp, true, `${label}: catchUp must be true`);
      assert.equal(Array.isArray(snap.redirects) && snap.redirects.length === 1, true, `${label}: must record redirects`);
      assert.equal(snap.redirects[0].from, mainId);
      assert.equal(snap.redirects[0].to, succId);
      assert.deepEqual(snap.redirects[0].attempts, origAttempts);
    }

    // Verify session file fields (Z1)
    const sessSnap = rZ1.orderedWrites[idxSess].snap;
    assert.equal(sessSnap.membership.mainSessionId, succId);
    assert.equal(sessSnap.membership.mainHost, COMP_MAIN);
    assert.deepEqual(sessSnap.membership.previousMains, [mainId]);
    assert.equal(sessSnap.membership.mainSwitchId, handoffId);
    assert.equal(sessSnap.ledger[mwEvId]?.replyTo, succId);

    // Verify stdout lines (Z1 + A9)
    assert.equal(
      rZ1.out.some((l) => l.includes(`receive: MAIN_SWITCH e=${mwEvId} project="${proj.name}": main is now ${succId}; 2 open questions redirected`)),
      true,
      `missing Z1 output line:\n${rZ1.out.join('\n')}`,
    );

    // Verify POST order and targets: ACK to S (NOT M1, M7), then 1st attempt of Q1 and Q2 to S
    assert.equal(z1PostOrder.some((p) => p.target === mainId), false, 'must NOT POST ACK or redirected questions to M1 (M7)');
    assert.equal(z1PostOrder[0].target, succId);
    assert.equal(z1PostOrder[0].typ, 'ACK');
    assert.equal(z1PostOrder[0].id, mwEvId);
    const qPosts = z1PostOrder.slice(1).filter((p) => p.typ === 'QUESTION');
    assert.equal(qPosts.length, 2, `expected 2 first-attempt QUESTION POSTs to S, got ${JSON.stringify(z1PostOrder)}`);
    assert.deepEqual(qPosts.map((p) => p.id).sort(), [q1Id, q2Id].sort());

    // Q2 got HTTP 500 on first attempt to S -> after 11 min, tick retries Q2 to S with new deadline
    const q2AfterFirst = await readJson(path.join(childStateDir, 'outbox', `${q2Id}.json`));
    assert.equal(q2AfterFirst.attempts.length, 1);
    assert.equal(Date.parse(q2AfterFirst.deadlineAt), T0 + 85 * MIN, 'redirected question must get a fresh 60m deadline');

    clock.t = T0 + 36 * MIN;
    const eRetry = makeEnv(ws.childHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 420 });
    assertStateInTemp(ws.childHome, ['tick'], eRetry.deps);
    await runCli(['tick'], eRetry.deps);
    const retryPosts = eRetry.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.eventId === q2Id);
    assert.equal(retryPosts.length, 1, 'failed redirected first attempt must become due for retry to S');
  });
});

test('main handoff S8b: process end after 1st outbox redirect -> old membership + 1 question targets S (S accepts, answer held by W3), repeat MAIN_SWITCH completes Z1; process end after session write -> next run sends each question once (W9, M19)', { timeout: CASE_MS }, async () => {
  // 1) Process end after 1st outbox redirect
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(811);
    const mwEvId = uid(812);
    const ctx = await setupChildMembership(ws, { clock });
    const { routes, mainStateDir, childStateDir, projFile, proj, seat, mainId, succId, childId } = ctx;

    // Project in mainHome is already switched to S (status: OPEN)
    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });

    const eQ1 = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['question', 'Crash Q1'], eQ1.deps), EXIT.PENDING);
    const q1Id = headerOf(eQ1.posts()[0].body.text).eventId;
    const eQ2 = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 310 });
    assert.equal(await runCli(['question', 'Crash Q2'], eQ2.deps), EXIT.PENDING);
    const q2Id = headerOf(eQ2.posts()[0].body.text).eventId;

    const mwBody = buildMainSwitchMsg({ eventId: mwEvId, proj, seat, from: mainId, target: childId, handoffId, succId });
    const mwFile = path.join(ws.workDir, 's8b-mw1.txt');
    await fsp.writeFile(mwFile, mwBody, 'utf8');

    const crash1 = await spawnChildScript(CRASH_CHILD_Z1_SCRIPT, {
      WSR_CLI_URL: CLI_URL, WSR_STATE_URL: STATE_URL, WSR_HOME: ws.childHome, WSR_ROOT: ws.root,
      WSR_CHILD_ID: childId, WSR_SUCC_ID: succId, WSR_CRASH_WHEN: 'first-outbox',
      WSR_NOW: String(clock.t), WSR_ARGV: JSON.stringify(['receive', '--file', mwFile]),
    });
    assert.equal(crash1.code, 9, `expected exit 9 after 1st outbox redirect, got ${crash1.code}; stderr=${crash1.stderr}`);

    // Intermediate state: membership still old (M1), 1 question targets S and 1 still targets M1
    const midSess = await readJson(path.join(childStateDir, 'sessions', `${childId}.json`));
    assert.equal(midSess.membership.mainSessionId, mainId, 'membership must still be M1 after crash mid-Z2');
    const q1Mid = await readJson(path.join(childStateDir, 'outbox', `${q1Id}.json`));
    const q2Mid = await readJson(path.join(childStateDir, 'outbox', `${q2Id}.json`));
    const redirectedMid = [q1Mid, q2Mid].filter((q) => q.target.sessionId === succId);
    const oldMid = [q1Mid, q2Mid].filter((q) => q.target.sessionId === mainId);
    assert.equal(redirectedMid.length, 1, 'exactly 1 question must target S after crash');
    assert.equal(oldMid.length, 1, '1 question must still target M1 after crash');

    // Intermediate state is safe: tick sends the redirected question to S -> S accepts it, answer is held by W3
    const eMidTick = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 340 });
    await runCli(['tick'], eMidTick.deps);
    const midQPost = eMidTick.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.eventId === redirectedMid[0].eventId);
    assert.ok(midQPost, 'tick must send the already-redirected question via W9 catchUp');
    const rSAccept = await deliverText(ws.mainHome, ws.workDir, succId, midQPost.body.text, { routes, clock, uuidStart: 350 });
    assert.equal(rSAccept.code, EXIT.OK, JSON.stringify(rSAccept.err));
    const storedQ = (await readJson(projFile)).questions.find((q) => q.eventId === redirectedMid[0].eventId);
    assert.ok(storedQ, 'S must accept redirected question even before child finishes Z1');
    const eSAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['answer', storedQ.questionId.slice(0, 8), '--source', 'user', 'Held answer'], eSAns.deps), EXIT.PENDING);
    assert.equal(eSAns.posts().filter((p) => p.path === msgsPath(childId)).length, 0, 'answer must be held by W3 until child confirms');

    // Repeat of same MAIN_SWITCH redirects 2nd question, writes session file, and sends ACK to S
    const rReplay = await deliverText(ws.childHome, ws.workDir, childId, mwBody, { routes, clock, uuidStart: 370 });
    assert.equal(rReplay.code, EXIT.OK, JSON.stringify(rReplay.err));
    assert.equal((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership.mainSessionId, succId);
    assert.equal((await readJson(path.join(childStateDir, 'outbox', `${oldMid[0].eventId}.json`))).target.sessionId, succId);
    assert.equal(rReplay.posts().some((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK'), true);
  });

  // 2) Process end after session file write -> next run sends each question once (W9, M19)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(815);
    const mwEvId = uid(816);
    const ctx = await setupChildMembership(ws, { clock });
    const { routes, childStateDir, proj, seat, mainId, succId, childId } = ctx;

    const eQ1 = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['question', 'Post-session crash Q1'], eQ1.deps), EXIT.PENDING);
    const q1Id = headerOf(eQ1.posts()[0].body.text).eventId;
    const eQ2 = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 310 });
    assert.equal(await runCli(['question', 'Post-session crash Q2'], eQ2.deps), EXIT.PENDING);
    const q2Id = headerOf(eQ2.posts()[0].body.text).eventId;

    const mwBody = buildMainSwitchMsg({ eventId: mwEvId, proj, seat, from: mainId, target: childId, handoffId, succId });
    const mwFile = path.join(ws.workDir, 's8b-mw2.txt');
    await fsp.writeFile(mwFile, mwBody, 'utf8');

    const crash2 = await spawnChildScript(CRASH_CHILD_Z1_SCRIPT, {
      WSR_CLI_URL: CLI_URL, WSR_STATE_URL: STATE_URL, WSR_HOME: ws.childHome, WSR_ROOT: ws.root,
      WSR_CHILD_ID: childId, WSR_SUCC_ID: succId, WSR_CRASH_WHEN: 'session',
      WSR_NOW: String(clock.t), WSR_ARGV: JSON.stringify(['receive', '--file', mwFile]),
    });
    assert.equal(crash2.code, 9, `expected exit 9 after session write, got ${crash2.code}; stderr=${crash2.stderr}`);
    assert.equal((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership.mainSessionId, succId);

    // Next run (status) sends both redirected questions to S exactly once (W9, M19)
    const eNext1 = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 380 });
    assertStateInTemp(ws.childHome, ['status'], eNext1.deps);
    await runCli(['status'], eNext1.deps);
    const sentIds = eNext1.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'QUESTION').map((p) => headerOf(p.body.text).eventId);
    assert.deepEqual(sentIds.sort(), [q1Id, q2Id].sort(), `next run must send each redirected question once (M19), got ${JSON.stringify(sentIds)}`);

    const eNext2 = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 390 });
    await runCli(['status'], eNext2.deps);
    assert.equal(eNext2.posts().length, 0, 'second run must not re-send redirected questions');
  });
});

test('main handoff S8c: MAIN_SWITCH duplicates (before & under lock) re-run Z2 and send stored ACK to S; repeat with new eventId + same handoffId from M1 -> ACK to S (M17); other handoffId / wrong newMain / invalid fields -> NACK UNASSIGNED', { timeout: CASE_MS }, async () => {
  // 1) Duplicate before lock + repeat with new eventId (same handoffId, M17) + wrong handoffId/newMain
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(821);
    const mwEv1 = uid(822);
    const ctx = await setupChildMembership(ws, { clock });
    const { routes, childStateDir, proj, seat, mainId, succId, childId } = ctx;

    const mwBody1 = buildMainSwitchMsg({ eventId: mwEv1, proj, seat, from: mainId, target: childId, handoffId, succId });
    assert.equal((await deliverText(ws.childHome, ws.workDir, childId, mwBody1, { routes, clock, uuidStart: 400 })).code, EXIT.OK);

    // Plant an un-redirected open QUESTION targeting M1 -> duplicate BEFORE lock must re-run Z2 and send stored ACK to S (not M1)
    const leftoverQId = uid(823);
    const qBuilt = buildMessage({
      typ: 'QUESTION', eventId: leftoverQId, projectId: proj.projectId, from: childId,
      target: mainId, roleId: seat.roleId, name: 'ChildK', text: 'Leftover open question',
    });
    const leftoverFile = path.join(childStateDir, 'outbox', `${leftoverQId}.json`);
    await writeJson(leftoverFile, {
      formatVersion: FORMAT_VERSION, eventId: leftoverQId, typ: 'QUESTION', kind: 'slot', projectId: proj.projectId,
      target: { sessionId: mainId, name: proj.name }, header: qBuilt.header, body: qBuilt.body,
      createdAt: new Date(clock.t).toISOString(), firstAttemptAt: new Date(clock.t).toISOString(),
      deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });

    const rDupPre = await deliverText(ws.childHome, ws.workDir, childId, mwBody1, { routes, clock, uuidStart: 410 });
    assert.equal(rDupPre.code, EXIT.OK, JSON.stringify(rDupPre.err));
    assert.equal((await readJson(leftoverFile)).target.sessionId, succId, 'duplicate before lock must re-run Z2');
    assert.equal(rDupPre.posts().some((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK'), true, 'stored ACK must go to S');
    assert.equal(rDupPre.posts().some((p) => p.path === msgsPath(mainId)), false, 'stored ACK must NOT go to M1');

    // Repeat from M1 with NEW eventId and SAME handoffId when K already names S -> ACK to S, no change (M17)
    const memBefore = (await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership;
    const mwEv2 = uid(824);
    const mwBody2 = buildMainSwitchMsg({ eventId: mwEv2, proj, seat, from: mainId, target: childId, handoffId, succId });
    const rSameH = await deliverText(ws.childHome, ws.workDir, childId, mwBody2, { routes, clock, uuidStart: 420 });
    assert.equal(rSameH.code, EXIT.OK, `repeat with same handoffId from predecessor must succeed (M17): ${JSON.stringify(rSameH.err)}`);
    const ackSameH = rSameH.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.ref === mwEv2);
    assert.ok(ackSameH && extractReply(ackSameH.body.text).hdr.typ === 'ACK', 'repeat from predecessor must ACK S');
    assert.deepEqual((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership, memBefore);

    // Repeat from M1 with DIFFERENT handoffId -> NACK UNASSIGNED
    const mwOtherH = buildMainSwitchMsg({ eventId: uid(825), proj, seat, from: mainId, target: childId, handoffId: uid(899), succId });
    const rOtherH = await deliverText(ws.childHome, ws.workDir, childId, mwOtherH, { routes, clock, uuidStart: 430 });
    assert.equal(rOtherH.code, EXIT.FAIL);
    assert.equal(extractReply(rOtherH.posts().find((p) => p.path === msgsPath(mainId)).body.text).body, 'reason=UNASSIGNED');

    // Repeat from M1 with newMain !== current main -> NACK UNASSIGNED
    const mwWrongNewMain = buildMainSwitchMsg({ eventId: uid(826), proj, seat, from: mainId, target: childId, handoffId, succId: uid(898) });
    const rWrongNewMain = await deliverText(ws.childHome, ws.workDir, childId, mwWrongNewMain, { routes, clock, uuidStart: 440 });
    assert.equal(rWrongNewMain.code, EXIT.FAIL);
    assert.equal(extractReply(rWrongNewMain.posts().find((p) => p.path === msgsPath(mainId)).body.text).body, 'reason=UNASSIGNED');
  });

  // 2) Duplicate UNDER lock (receive.mjs:314-317) -> stored ACK goes to S, not M1
  if (OS_LOCK) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const handoffId = uid(827);
      const mwEvId = uid(828);
      const ctx = await setupChildMembership(ws, { clock });
      const { routes, childStateDir, proj, seat, mainId, succId, childId } = ctx;
      const mwBody = buildMainSwitchMsg({ eventId: mwEvId, proj, seat, from: mainId, target: childId, handoffId, succId });

      const locksPath = path.join(childStateDir, 'locks');
      let fired = false;
      const rDupLock = await deliverText(ws.childHome, ws.workDir, childId, mwBody, {
        routes, clock, uuidStart: 450,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              fired = true;
              const rFirst = await deliverText(ws.childHome, ws.workDir, childId, mwBody, { routes, clock, uuidStart: 460 });
              assert.equal(rFirst.code, EXIT.OK);
            }
            return orig(p, ...rest);
          },
        },
      });
      assert.equal(fired, true, 'under-lock duplicate breakpoint did not fire');
      assert.equal(rDupLock.code, EXIT.OK, JSON.stringify(rDupLock.err));
      assert.equal(rDupLock.posts().some((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK'), true, 'under-lock duplicate ACK must go to S');
      assert.equal(rDupLock.posts().some((p) => p.path === msgsPath(mainId)), false, 'under-lock duplicate ACK must NOT go to M1');
    });
  }

  // 3) Invalid MAIN_SWITCH counter-cases -> NACK UNASSIGNED
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(830);
    const ctx = await setupChildMembership(ws, { clock });
    const { routes, childStateDir, proj, seat, mainId, succId, childId } = ctx;
    const freeId = uid(839);
    const memBefore = (await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership;

    const badCases = [
      ['wrong sender', childId, uid(881), buildMainSwitchMsg({ eventId: uid(831), proj, seat, from: uid(881), target: childId, handoffId, succId })],
      ['wrong project', childId, mainId, buildMainSwitchMsg({ eventId: uid(832), proj: { ...proj, projectId: uid(882) }, seat, from: mainId, target: childId, handoffId, succId })],
      ['wrong role', childId, mainId, buildMainSwitchMsg({ eventId: uid(833), proj, seat: { ...seat, roleId: uid(883) }, from: mainId, target: childId, handoffId, succId })],
      ['no membership', freeId, mainId, buildMainSwitchMsg({ eventId: uid(834), proj, seat, from: mainId, target: freeId, handoffId, succId })],
      ['second text line missing', childId, mainId, buildMainSwitchMsg({ eventId: uid(835), proj, seat, from: mainId, target: childId, handoffId, succId, textOverride: `project=${proj.name}\n\nNo mainSwitch line here` })],
      ['newMain equals sender', childId, mainId, buildMainSwitchMsg({ eventId: uid(836), proj, seat, from: mainId, target: childId, handoffId, succId: mainId })],
    ];

    for (let i = 0; i < badCases.length; i += 1) {
      const [label, targetSess, expectedSender, body] = badCases[i];
      const r = await deliverText(ws.childHome, ws.workDir, targetSess, body, { routes, clock, uuidStart: 470 + i });
      assert.equal(r.code, EXIT.FAIL, `${label}: expected NACK exit 1, got ${r.code}`);
      const nackPost = r.posts().find((p) => p.path === msgsPath(expectedSender));
      assert.ok(nackPost, `${label}: expected NACK POST to ${expectedSender}`);
      const rep = extractReply(nackPost.body.text);
      assert.equal(rep.hdr.typ, 'NACK', `${label}: expected NACK`);
      assert.equal(rep.body, 'reason=UNASSIGNED', `${label}: expected UNASSIGNED, got ${rep.body}`);
    }
    assert.deepEqual((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership, memBefore);
  });
});

test('main handoff S8d: K0 in shared home redirects only its own QUESTIONs; after Z1 K accepts WORK/ANSWER/RELEASE from M1 replying to M1 (W2), rejects WORK from third session, sends new question to S, and NACK UNASSIGNED from M1 does not detach K', { timeout: CASE_MS }, async () => {
  // 1) K0 in shared home with M1 and S: redirects ONLY K0's own questions, never M1/S/other outbox events
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(840);
    const mwEvId = uid(841);
    const otherSessId = uid(842);
    const ctx = await setupChildMembership(ws, { clock, childInSharedHome: true });
    const { routes, mainStateDir, proj, seat, mainId, succId, childId: k0Id } = ctx;

    // K0's own question
    const eK0Q = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: k0Id }, clock, uuidStart: 500 });
    assert.equal(await runCli(['question', 'K0 own question'], eK0Q.deps), EXIT.PENDING);
    const k0QId = headerOf(eK0Q.posts()[0].body.text).eventId;

    // M1's free MSG in the same outbox
    const m1MsgFile = path.join(ws.workDir, 'm1-own.txt');
    await fsp.writeFile(m1MsgFile, 'M1 own message\n', 'utf8');
    const eM1Send = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 510 });
    assert.equal(await runCli(['send', k0Id, '--file', m1MsgFile], eM1Send.deps), EXIT.PENDING);
    const m1EvId = headerOf(eM1Send.posts()[0].body.text).eventId;

    // Another session's QUESTION with same project & roleId but from=otherSessId
    const otherQId = uid(843);
    const otherQBuilt = buildMessage({
      typ: 'QUESTION', eventId: otherQId, projectId: proj.projectId, from: otherSessId,
      target: mainId, roleId: seat.roleId, name: 'Other', text: 'Foreign session question',
    });
    const otherQFile = path.join(mainStateDir, 'outbox', `${otherQId}.json`);
    await writeJson(otherQFile, {
      formatVersion: FORMAT_VERSION, eventId: otherQId, typ: 'QUESTION', kind: 'slot', projectId: proj.projectId,
      target: { sessionId: mainId, name: proj.name }, header: otherQBuilt.header, body: otherQBuilt.body,
      createdAt: new Date(clock.t).toISOString(), firstAttemptAt: new Date(clock.t).toISOString(),
      deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });

    const m1File = path.join(mainStateDir, 'outbox', `${m1EvId}.json`);
    const rawM1Before = await fsp.readFile(m1File);
    const rawOtherBefore = await fsp.readFile(otherQFile);

    const mwBody = buildMainSwitchMsg({ eventId: mwEvId, proj, seat, from: mainId, target: k0Id, handoffId, succId });
    const rK0 = await deliverText(ws.mainHome, ws.workDir, k0Id, mwBody, { routes, clock, uuidStart: 520 });
    assert.equal(rK0.code, EXIT.OK, JSON.stringify(rK0.err));

    assert.equal((await readJson(path.join(mainStateDir, 'outbox', `${k0QId}.json`))).target.sessionId, succId, 'K0 own question must be redirected');
    assert.deepEqual(await fsp.readFile(m1File), rawM1Before, 'M1 outbox file must stay byte-identical');
    assert.deepEqual(await fsp.readFile(otherQFile), rawOtherBefore, 'other session outbox file must stay byte-identical');
  });

  // 2) Post-Z1 on K + W2 on M1: WORK, ANSWER, RELEASE from M1; third session WORK rejected; new question to S; M1 NACK does not detach K
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(850);
    const mwEvId = uid(851);
    const workEvId = uid(852);
    const ansEvId = uid(853);
    const relEvId = uid(854);
    const oldQEvId = uid(855);
    const thirdId = uid(859);
    const ctx = await setupChildMembership(ws, { clock });
    const { routes, mainStateDir, childStateDir, projFile, proj, seat, mainId, succId, childId } = ctx;
    const atIso = new Date(clock.t).toISOString();

    // Plant open WORK, ANSWER, and RELEASE events from M1 on seat in mainHome so M1's W2 can process K's ACKs
    const makeStoredEv = (eventId, typ, text) => {
      const m = buildMessage({ typ, eventId, projectId: proj.projectId, from: mainId, target: childId, roleId: seat.roleId, name: proj.name, text });
      return {
        eventId, typ, kind: 'slot', target: { sessionId: childId, name: seat.name },
        header: m.header, body: m.body, createdAt: atIso, firstAttemptAt: atIso,
        deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
        attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
        state: 'OPEN', endState: null, log: [],
      };
    };
    const workEv = makeStoredEv(workEvId, 'WORK', 'Pre-switch work from M1');
    const ansEv = makeStoredEv(ansEvId, 'ANSWER', 'frage=00000001 source=user\n\nPre-switch answer from M1');
    const relEv = makeStoredEv(relEvId, 'RELEASE', `project=${proj.name}`);

    const pMut = await readJson(projFile);
    pMut.slots[0].events.push(workEv, ansEv, relEv);
    await writeJson(projFile, pMut);

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'OPEN',
    });

    // Switch K to S via Z1
    const mwBody = buildMainSwitchMsg({ eventId: mwEvId, proj, seat, from: mainId, target: childId, handoffId, succId });
    assert.equal((await deliverText(ws.childHome, ws.workDir, childId, mwBody, { routes, clock, uuidStart: 540 })).code, EXIT.OK);

    // WORK from M1 -> accepted by K (Z3), ACK goes to M1, M1 processes via W2
    const rWork = await deliverText(ws.childHome, ws.workDir, childId, workEv.body, { routes, clock, uuidStart: 550 });
    assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
    const workAck = rWork.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK');
    assert.ok(workAck, 'Z3: WORK reply must go to M1');
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, workAck.body.text, { routes, clock, uuidStart: 555 })).code, EXIT.OK);
    assert.equal((await readJson(projFile)).slots[0].events.find((e) => e.eventId === workEvId).endState, 'CONFIRMED');

    // ANSWER from M1 -> accepted by K (Z3), ACK goes to M1, M1 processes via W2
    const rAns = await deliverText(ws.childHome, ws.workDir, childId, ansEv.body, { routes, clock, uuidStart: 560 });
    assert.equal(rAns.code, EXIT.OK, JSON.stringify(rAns.err));
    const ansAck = rAns.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK');
    assert.ok(ansAck, 'Z3: ANSWER reply must go to M1');
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, ansAck.body.text, { routes, clock, uuidStart: 565 })).code, EXIT.OK);
    assert.equal((await readJson(projFile)).slots[0].events.find((e) => e.eventId === ansEvId).endState, 'CONFIRMED');

    // WORK from a third session -> rejected with NACK UNASSIGNED
    const foreignWork = buildMessage({
      typ: 'WORK', eventId: uid(856), projectId: proj.projectId, from: thirdId,
      target: childId, roleId: seat.roleId, name: 'Stranger', text: 'Unauthorized work',
    }).body;
    const rForeign = await deliverText(ws.childHome, ws.workDir, childId, foreignWork, { routes, clock, uuidStart: 570 });
    assert.equal(rForeign.code, EXIT.FAIL);
    assert.equal(extractReply(rForeign.posts().find((p) => p.path === msgsPath(thirdId)).body.text).body, 'reason=UNASSIGNED');

    // New wsr question from K -> goes to S
    const eNewQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 575 });
    assert.equal(await runCli(['question', 'New question after Z1'], eNewQ.deps), EXIT.PENDING);
    assert.equal(eNewQ.posts().filter((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'QUESTION').length, 1);
    assert.equal(eNewQ.posts().filter((p) => p.path === msgsPath(mainId)).length, 0);

    // NACK UNASSIGNED from M1 on an old outbox question does NOT detach K (Z3)
    const oldQBuilt = buildMessage({
      typ: 'QUESTION', eventId: oldQEvId, projectId: proj.projectId, from: childId,
      target: mainId, roleId: seat.roleId, name: 'ChildK', text: 'Old question to M1',
    });
    await writeJson(path.join(childStateDir, 'outbox', `${oldQEvId}.json`), {
      formatVersion: FORMAT_VERSION, eventId: oldQEvId, typ: 'QUESTION', kind: 'slot', projectId: proj.projectId,
      target: { sessionId: mainId, name: proj.name }, header: oldQBuilt.header, body: oldQBuilt.body,
      createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });
    const nackFromM1 = buildReply({ typ: 'NACK', ref: oldQEvId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    await deliverText(ws.childHome, ws.workDir, childId, nackFromM1, { routes, clock, uuidStart: 580 });
    assert.equal((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership?.mainSessionId, succId, 'NACK UNASSIGNED from predecessor M1 must NOT detach K');

    // RELEASE from M1 -> accepted by K (Z3), clears membership, ACK goes to M1, M1 processes via W2 (-> RELEASED)
    const rRel = await deliverText(ws.childHome, ws.workDir, childId, relEv.body, { routes, clock, uuidStart: 585 });
    assert.equal(rRel.code, EXIT.OK, JSON.stringify(rRel.err));
    assert.equal((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership, null);
    const relAck = rRel.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK');
    assert.ok(relAck, 'Z3: RELEASE reply must go to M1');
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, relAck.body.text, { routes, clock, uuidStart: 590 })).code, EXIT.OK);
    const pAfterRel = await readJson(projFile);
    assert.equal(pAfterRel.slots[0].events.find((e) => e.eventId === relEvId).endState, 'CONFIRMED');
    assert.equal(pAfterRel.slots[0].state, 'RELEASED');
  });
});

test('main handoff S8e: stale MAIN_SWITCH ledger duplicate after a second switch (M1->S1->S2) does NOT rerun Z2 (before & under lock); duplicate of current switch E2 still reruns Z2 (R2-02)', { timeout: CASE_MS }, async () => {
  // 1) Stale duplicate E1 caught BEFORE lock + positive control duplicate E2
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const h1 = uid(861), e1 = uid(862), h2 = uid(863), e2 = uid(864), succ2Id = uid(865);
    const ctx = await setupChildMembership(ws, { clock });
    const { routes: baseRoutes, childStateDir, proj, seat, mainId, succId: succ1Id, childId } = ctx;
    const routes = {
      ...baseRoutes,
      [`GET ${sessPath(succ2Id)}`]: { status: 200, json: { sessionId: succ2Id, title: 'MainS2', computerId: COMP_MAIN, status: 'idle' } },
      [`POST ${msgsPath(succ2Id)}`]: { status: 200, json: { ok: true } },
      [`GET ${msgsPath(succ2Id)}`]: { status: 200, json: { messages: [] } },
    };

    // Switch 1: M1 -> S1 (E1, H1)
    const mwBody1 = buildMainSwitchMsg({ eventId: e1, proj, seat, from: mainId, target: childId, handoffId: h1, succId: succ1Id });
    const r1 = await deliverText(ws.childHome, ws.workDir, childId, mwBody1, { routes, clock, uuidStart: 600 });
    assert.equal(r1.code, EXIT.OK, `E1 must succeed: ${JSON.stringify(r1.err)}`);
    assert.equal(r1.posts().some((p) => p.path === msgsPath(succ1Id) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK'), true);

    // Switch 2: S1 -> S2 (E2, H2)
    clock.t += MIN;
    const mwBody2 = buildMainSwitchMsg({ eventId: e2, proj, seat, from: succ1Id, target: childId, handoffId: h2, succId: succ2Id });
    const r2 = await deliverText(ws.childHome, ws.workDir, childId, mwBody2, { routes, clock, uuidStart: 610 });
    assert.equal(r2.code, EXIT.OK, `E2 must succeed: ${JSON.stringify(r2.err)}`);
    assert.equal(r2.posts().some((p) => p.path === msgsPath(succ2Id) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK'), true);

    // K creates a new open question targeting S2
    clock.t += MIN;
    const eQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 620 });
    assertStateInTemp(ws.childHome, ['question', 'Open question for S2'], eQ.deps);
    assert.equal(await runCli(['question', 'Open question for S2'], eQ.deps), EXIT.PENDING);
    const qPost = eQ.posts().find((p) => p.path === msgsPath(succ2Id) && headerOf(p.body.text)?.typ === 'QUESTION');
    assert.ok(qPost, 'new question must target S2');
    const qId = headerOf(qPost.body.text).eventId;

    const qFile = path.join(childStateDir, 'outbox', `${qId}.json`);
    const sessFile = path.join(childStateDir, 'sessions', `${childId}.json`);
    const rawQBefore = await fsp.readFile(qFile);
    const rawSessBefore = await fsp.readFile(sessFile);

    // Stale duplicate of E1 arrives (caught BEFORE lock) -> must NOT rerun Z2; resends stored ACK of E1 to S1 only
    const rDup1 = await deliverText(ws.childHome, ws.workDir, childId, mwBody1, { routes, clock, uuidStart: 630 });
    assert.equal(rDup1.code, EXIT.OK, `stale duplicate E1 (before lock): ${JSON.stringify(rDup1.err)}`);
    assert.deepEqual(await fsp.readFile(qFile), rawQBefore, 'S2 question outbox file must be byte-identical after stale E1 duplicate');
    assert.deepEqual(await fsp.readFile(sessFile), rawSessBefore, 'session file must be byte-identical after stale E1 duplicate');
    const qAfter = await readJson(qFile);
    assert.equal(qAfter.target.sessionId, succ2Id);
    const sessAfter = await readJson(sessFile);
    assert.equal(sessAfter.membership.mainSessionId, succ2Id);
    assert.equal(sessAfter.membership.mainSwitchId, h2);
    assert.equal(rDup1.posts().length, 1, `stale E1 duplicate must send exactly 1 POST, got ${rDup1.posts().length}`);
    assert.equal(rDup1.posts()[0].path, msgsPath(succ1Id), 'stored ACK of E1 must go to S1');
    const dup1Rep = extractReply(rDup1.posts()[0].body.text);
    assert.equal(dup1Rep.hdr.typ, 'ACK');
    assert.equal(dup1Rep.hdr.ref, e1);

    // Positive control: duplicate of current E2 still reruns Z2 (redirects hand-written S1 question -> S2) and resends ACK to S2
    const leftoverQId = uid(866);
    const leftoverBuilt = buildMessage({
      typ: 'QUESTION', eventId: leftoverQId, projectId: proj.projectId, from: childId,
      target: succ1Id, roleId: seat.roleId, name: 'ChildK', text: 'Leftover S1 question',
    });
    const leftoverFile = path.join(childStateDir, 'outbox', `${leftoverQId}.json`);
    await writeJson(leftoverFile, {
      formatVersion: FORMAT_VERSION, eventId: leftoverQId, typ: 'QUESTION', kind: 'slot', projectId: proj.projectId,
      target: { sessionId: succ1Id, name: proj.name }, header: leftoverBuilt.header, body: leftoverBuilt.body,
      createdAt: new Date(clock.t).toISOString(), firstAttemptAt: new Date(clock.t).toISOString(),
      deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });

    const rDup2 = await deliverText(ws.childHome, ws.workDir, childId, mwBody2, { routes, clock, uuidStart: 640 });
    assert.equal(rDup2.code, EXIT.OK, `current duplicate E2 must succeed: ${JSON.stringify(rDup2.err)}`);
    const redirected = await readJson(leftoverFile);
    assert.equal(redirected.target.sessionId, succ2Id, 'duplicate of current E2 must still rerun Z2 and redirect S1 question to S2');
    assert.deepEqual(redirected.attempts, []);
    assert.equal(redirected.catchUp, true);
    const dup2Ack = rDup2.posts().find((p) => p.path === msgsPath(succ2Id) && headerOf(p.body.text)?.typ === 'ACK');
    assert.ok(dup2Ack && extractReply(dup2Ack.body.text).hdr.ref === e2, 'duplicate of E2 must resend stored ACK to S2');
    assert.deepEqual(await fsp.readFile(qFile), rawQBefore, 'already-S2 question stays untouched');
  });

  // 2) Stale duplicate E1 caught UNDER lock (receive.mjs:314-317)
  if (OS_LOCK) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const h1 = uid(871), e1 = uid(872), h2 = uid(873), e2 = uid(874), succ2Id = uid(875);
      const ctx = await setupChildMembership(ws, { clock });
      const { routes: baseRoutes, childStateDir, proj, seat, mainId, succId: succ1Id, childId } = ctx;
      const routes = {
        ...baseRoutes,
        [`GET ${sessPath(succ2Id)}`]: { status: 200, json: { sessionId: succ2Id, title: 'MainS2', computerId: COMP_MAIN, status: 'idle' } },
        [`POST ${msgsPath(succ2Id)}`]: { status: 200, json: { ok: true } },
        [`GET ${msgsPath(succ2Id)}`]: { status: 200, json: { messages: [] } },
      };

      const mwBody1 = buildMainSwitchMsg({ eventId: e1, proj, seat, from: mainId, target: childId, handoffId: h1, succId: succ1Id });
      const mwBody2 = buildMainSwitchMsg({ eventId: e2, proj, seat, from: succ1Id, target: childId, handoffId: h2, succId: succ2Id });

      const locksPath = path.join(childStateDir, 'locks');
      const sessFile = path.join(childStateDir, 'sessions', `${childId}.json`);
      let fired = false;
      let qFile = null;
      let rawQBefore = null;
      let rawSessBefore = null;

      // Outer deliverText reads sessPre (M1, E1 not in ledger yet), then pauses at lock acquire while E1 -> E2 -> Q(S2) complete
      const rDupUnderLock = await deliverText(ws.childHome, ws.workDir, childId, mwBody1, {
        routes, clock, uuidStart: 650,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              fired = true;
              assert.equal((await deliverText(ws.childHome, ws.workDir, childId, mwBody1, { routes, clock, uuidStart: 660 })).code, EXIT.OK);
              assert.equal((await deliverText(ws.childHome, ws.workDir, childId, mwBody2, { routes, clock, uuidStart: 670 })).code, EXIT.OK);
              const eQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 680 });
              assert.equal(await runCli(['question', 'Under-lock S2 question'], eQ.deps), EXIT.PENDING);
              const qPost = eQ.posts().find((x) => x.path === msgsPath(succ2Id) && headerOf(x.body.text)?.typ === 'QUESTION');
              assert.ok(qPost);
              qFile = path.join(childStateDir, 'outbox', `${headerOf(qPost.body.text).eventId}.json`);
              rawQBefore = await fsp.readFile(qFile);
              rawSessBefore = await fsp.readFile(sessFile);
            }
            return orig(p, ...rest);
          },
        },
      });

      assert.equal(fired, true, 'under-lock breakpoint must fire');
      assert.equal(rDupUnderLock.code, EXIT.OK, `stale duplicate E1 (under lock): ${JSON.stringify(rDupUnderLock.err)}`);
      assert.deepEqual(await fsp.readFile(qFile), rawQBefore, 'under-lock stale E1 duplicate must keep S2 question byte-identical');
      assert.deepEqual(await fsp.readFile(sessFile), rawSessBefore, 'under-lock stale E1 duplicate must keep session file byte-identical');
      assert.equal(rDupUnderLock.posts().length, 1, `under-lock stale E1 duplicate must send exactly 1 POST, got ${rDupUnderLock.posts().length}`);
      assert.equal(rDupUnderLock.posts()[0].path, msgsPath(succ1Id), 'under-lock stored ACK of E1 must go to S1');
      const rep = extractReply(rDupUnderLock.posts()[0].body.text);
      assert.equal(rep.hdr.typ, 'ACK');
      assert.equal(rep.hdr.ref, e1);
    });
  }
});

// ===========================================================================
// MAIN_SWITCH for a confirmed seat handoff before the HANDOFF_OK receipt arrives
// ===========================================================================

const COMP_NEW_MAIN = 'comp-new-main';

async function driveConfirmedSeatHandoff(ws, { clock = { t: T0 }, projectName = 'SeatProj' } = {}) {
  const ctx = await setupChildMembership(ws, { projectName, clock });
  const { mainStateDir, projFile, proj, seat, mainId, succId: newMainId, childId } = ctx;
  const seatSuccId = uid(901);
  const seatSuccHome = path.join(ws.root, 'home-seat-succ');
  await fsp.mkdir(seatSuccHome, { recursive: true });

  const routes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: newMainId, title: `${projectName} next`, computerId: COMP_NEW_MAIN },
    { id: childId, title: 'ChildK', computerId: COMP_CHILD },
    { id: seatSuccId, title: 'SeatSuccessor', computerId: COMP_CHILD },
  ]);

  const recFile = path.join(ws.workDir, `seat-rec-${++msgSeq}.json`);
  await writeJson(recFile, {
    task: 'Continue assigned seat work',
    status: 'Initial slice ready for takeover.',
    work_state_ref: 'branch:work/seat-handoff',
    evidence_ref: 'check:green-1',
    next_step: 'Finish verification and report back',
  });

  const passcode = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 700 });
  assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', seatSuccId, '--file', recFile, '--passcode', passcode], eStart.deps);
  const startCode = await runCli(['handoff', 'start', seat.name, '--to', seatSuccId, '--file', recFile, '--passcode', passcode], eStart.deps);
  assert.equal(startCode === EXIT.OK || startCode === EXIT.PENDING, true, JSON.stringify(eStart.err));

  const offerPost = eStart.posts().find((p) => p.path === msgsPath(seatSuccId) && headerOf(p.body.text)?.typ === 'HANDOFF');
  assert.ok(offerPost, 'expected HANDOFF offer POST to seat successor');
  const hEntry = (await readJson(projFile)).handoffs[0];

  const rOffer = await deliverText(seatSuccHome, ws.workDir, seatSuccId, offerPost.body.text, { routes, clock, uuidStart: 710 });
  assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
  const offerAck = rOffer.posts().find((p) => p.path === msgsPath(mainId));
  assert.ok(offerAck, 'expected ACK for HANDOFF offer');

  const rMainOfferAck = await deliverText(ws.mainHome, ws.workDir, mainId, offerAck.body.text, { routes, clock, uuidStart: 720 });
  assert.equal(rMainOfferAck.code, EXIT.OK, JSON.stringify(rMainOfferAck.err));
  const dataPost = rMainOfferAck.posts().find((p) => p.path === msgsPath(seatSuccId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
  assert.ok(dataPost, 'expected HANDOFF_DATA POST to seat successor');

  const rData = await deliverText(seatSuccHome, ws.workDir, seatSuccId, dataPost.body.text, { routes, clock, uuidStart: 730 });
  assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
  const dataAck = rData.posts().find((p) => p.path === msgsPath(mainId));
  assert.ok(dataAck, 'expected ACK for HANDOFF_DATA');
  await deliverText(ws.mainHome, ws.workDir, mainId, dataAck.body.text, { routes, clock, uuidStart: 740 });

  const eConf = makeEnv(seatSuccHome, { routes, env: { FACTORY_SESSION_ID: seatSuccId }, clock, uuidStart: 750 });
  assertStateInTemp(seatSuccHome, ['handoff', 'confirm', hEntry.handoffId.slice(0, 8)], eConf.deps);
  const confCode = await runCli(['handoff', 'confirm', hEntry.handoffId.slice(0, 8)], eConf.deps);
  assert.equal(confCode === EXIT.OK || confCode === EXIT.PENDING, true, JSON.stringify(eConf.err));

  const okPost = eConf.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'HANDOFF_OK');
  assert.ok(okPost, 'expected HANDOFF_OK POST to old main');
  const okEventId = headerOf(okPost.body.text).eventId;
  const seatSuccStateDir = pathMod(process.platform).join(seatSuccHome, STATE_DIR_NAME);

  return {
    routes, mainStateDir, seatSuccHome, seatSuccStateDir, projFile, proj, seat,
    mainId, newMainId, childId, seatSuccId, clock,
    seatHandoffId: hEntry.handoffId, okEventId, okBody: okPost.body.text,
  };
}

async function plantSessionHandoff(homeDir, ownId, handoff, { stateDirId = uid(990), membership = null } = {}) {
  const stateDir = pathMod(process.platform).join(homeDir, STATE_DIR_NAME);
  await writeJson(path.join(stateDir, 'format.json'), {
    formatVersion: FORMAT_VERSION,
    stateDirId,
    codeVersion: CODE_VERSION,
  });
  const sessFile = path.join(stateDir, 'sessions', `${ownId}.json`);
  await writeJson(sessFile, {
    formatVersion: FORMAT_VERSION,
    membership,
    handoff,
    ledger: {},
  });
  return { stateDir, sessFile };
}

function makePlantedHandoff({
  handoffId = uid(910), seq = 1, projectId = uid(911), roleId = uid(912),
  mainSessionId = uid(913), mainHost = COMP_MAIN, projectName = 'PlantedProj',
  until = new Date(T0 + 50 * MIN).toISOString(), phase = 'CONFIRMED', kind, ok = [uid(914)],
} = {}) {
  return {
    ...(kind ? { kind } : {}),
    handoffId,
    seq,
    projectId,
    roleId,
    mainSessionId,
    mainHost,
    projectName,
    until,
    phase,
    record: null,
    ok,
  };
}

test('main handoff confirmed seat: MAIN_SWITCH takes over in one session write, sends ACK only to new main, prints project name, and accepts WORK from new main', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const switchId = uid(920);
    const mwEvId = uid(921);
    const workEvId = uid(922);
    const ctx = await driveConfirmedSeatHandoff(ws, { clock, projectName: 'AlphaProj' });
    const { routes, seatSuccHome, seatSuccStateDir, proj, seat, mainId, newMainId, seatSuccId, seatHandoffId } = ctx;

    const sessFile = path.join(seatSuccStateDir, 'sessions', `${seatSuccId}.json`);
    const sessBefore = await readJson(sessFile);
    assert.equal(sessBefore.membership ?? null, null, 'confirmed seat successor must have no membership yet');
    assert.equal(sessBefore.handoff?.phase, 'CONFIRMED');
    assert.equal(sessBefore.handoff?.kind, undefined);

    const mwBody = buildMainSwitchMsg({
      eventId: mwEvId, proj, seat, from: mainId, target: seatSuccId,
      handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const rSw = await deliverText(seatSuccHome, ws.workDir, seatSuccId, mwBody, { routes, clock, uuidStart: 760 });
    assert.equal(rSw.code, EXIT.OK, `MAIN_SWITCH must succeed, got ${rSw.code}: out=${JSON.stringify(rSw.out)} err=${JSON.stringify(rSw.err)}`);

    // Exactly one session-file write containing the switched membership and no handoff
    const sessWrites = rSw.orderedWrites.filter((w) => w.rel === `sessions/${seatSuccId}.json`);
    assert.equal(sessWrites.length, 1, `expected 1 session write, got ${sessWrites.length}`);
    const snap = sessWrites[0].snap;
    assert.deepEqual(snap.membership, {
      projectId: proj.projectId,
      roleId: seat.roleId,
      mainSessionId: newMainId,
      mainHost: COMP_NEW_MAIN,
      projectName: proj.name,
      handoffId: seatHandoffId,
      previousMains: [mainId],
      mainSwitchId: switchId,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(snap, 'handoff'), false, 'handoff reservation must be removed in the same write');
    assert.equal(snap.ledger[mwEvId]?.replyTo, newMainId);

    // ACK goes to new main only
    assert.equal(rSw.posts().length, 1, `expected 1 POST, got ${rSw.posts().length}`);
    assert.equal(rSw.posts()[0].path, msgsPath(newMainId));
    const ackRep = extractReply(rSw.posts()[0].body.text);
    assert.equal(ackRep.hdr.typ, 'ACK');
    assert.equal(ackRep.hdr.ref, mwEvId);
    assert.equal(ackRep.hdr.target, newMainId);
    assert.equal(rSw.posts().some((p) => p.path === msgsPath(mainId)), false, 'must not POST to old main');

    // Output line includes project name
    assert.equal(
      rSw.out.some((l) => l.includes(`receive: MAIN_SWITCH e=${mwEvId} project="${proj.name}": main is now ${newMainId}; 0 open questions redirected`)),
      true,
      `missing MAIN_SWITCH output line:\n${rSw.out.join('\n')}`,
    );

    // Subsequent WORK from the new main is accepted and ACKed to the new main
    const workMsg = buildMessage({
      typ: 'WORK', eventId: workEvId, projectId: proj.projectId, from: newMainId,
      target: seatSuccId, roleId: seat.roleId, name: proj.name, text: 'First work from new main',
    }).body;
    const rWork = await deliverText(seatSuccHome, ws.workDir, seatSuccId, workMsg, { routes, clock, uuidStart: 770 });
    assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
    assert.equal(rWork.posts().length, 1);
    assert.equal(rWork.posts()[0].path, msgsPath(newMainId));
    assert.equal(extractReply(rWork.posts()[0].body.text).hdr.typ, 'ACK');
    assert.equal(extractReply(rWork.posts()[0].body.text).hdr.ref, workEvId);
  });
});

test('main handoff confirmed seat: open QUESTION is redirected before the session write and sent once without duplicate sends on repeat or early tick', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(930), newMainId = uid(931), seatSuccId = uid(932);
    const projectId = uid(933), roleId = uid(934), seatHandoffId = uid(935);
    const switchId = uid(936), mwEv1 = uid(937), mwEv2 = uid(938), qId = uid(939);
    const projName = 'QuestionProj';
    const routes = makeSessionRoutes([
      { id: mainId, title: projName, computerId: COMP_MAIN },
      { id: newMainId, title: `${projName} next`, computerId: COMP_NEW_MAIN },
      { id: seatSuccId, title: 'SeatSucc', computerId: COMP_CHILD },
    ]);

    const { stateDir } = await plantSessionHandoff(ws.childHome, seatSuccId, makePlantedHandoff({
      handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName,
    }));

    const atIso = new Date(clock.t).toISOString();
    const origAttempts = [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
    const qBuilt = buildMessage({
      typ: 'QUESTION', eventId: qId, projectId, from: seatSuccId,
      target: mainId, roleId, name: 'SeatSucc', text: 'Pending question before switch',
    });
    const qFile = path.join(stateDir, 'outbox', `${qId}.json`);
    await writeJson(qFile, {
      formatVersion: FORMAT_VERSION, eventId: qId, typ: 'QUESTION', kind: 'slot', projectId,
      target: { sessionId: mainId, name: projName }, header: qBuilt.header, body: qBuilt.body,
      createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: origAttempts, state: 'OPEN', endState: null, log: [],
    });

    const proj = { projectId, name: projName };
    const seat = { roleId };
    const mwBody1 = buildMainSwitchMsg({
      eventId: mwEv1, proj, seat, from: mainId, target: seatSuccId,
      handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const rSw = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody1, { routes, clock, uuidStart: 780 });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

    // Redirect outbox write occurs strictly before the single session write
    const idxQ = rSw.orderedWrites.findIndex((w) => w.rel === `outbox/${qId}.json` && w.snap?.target?.sessionId === newMainId);
    const sessWrites = rSw.orderedWrites.filter((w) => w.rel === `sessions/${seatSuccId}.json`);
    const idxSess = rSw.orderedWrites.findIndex((w) => w.rel === `sessions/${seatSuccId}.json` && w.snap?.membership?.mainSessionId === newMainId);
    assert.equal(sessWrites.length, 1, 'must perform one session write');
    assert.ok(idxQ >= 0 && idxSess > idxQ, `redirect write must precede session write: q=${idxQ}, sess=${idxSess}`);

    assert.equal(
      rSw.out.some((l) => l.includes(`receive: MAIN_SWITCH e=${mwEv1} project="${projName}": main is now ${newMainId}; 1 open questions redirected`)),
      true,
      `missing redirected count in output:\n${rSw.out.join('\n')}`,
    );

    // Exactly 1 ACK and 1 redirected QUESTION posted to new main, 0 to old main
    assert.equal(rSw.posts().some((p) => p.path === msgsPath(mainId)), false, 'must not POST to old main');
    const swPosts = rSw.posts().filter((p) => p.path === msgsPath(newMainId));
    assert.equal(swPosts.length, 2, `expected ACK + 1 redirected QUESTION, got ${swPosts.length}`);
    assert.equal(extractReply(swPosts[0].body.text).hdr.typ, 'ACK');
    assert.equal(headerOf(swPosts[1].body.text).typ, 'QUESTION');
    assert.equal(headerOf(swPosts[1].body.text).eventId, qId);

    const qAfter = await readJson(qFile);
    assert.equal(qAfter.target.sessionId, newMainId);
    assert.equal(qAfter.attempts.length, 1);
    assert.equal(qAfter.redirects.length, 1);
    assert.equal(qAfter.redirects[0].from, mainId);
    assert.equal(qAfter.redirects[0].to, newMainId);
    assert.deepEqual(qAfter.redirects[0].attempts, origAttempts);

    // Repeat MAIN_SWITCH (same eventId) does not resend the QUESTION
    const rDup = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody1, { routes, clock, uuidStart: 785 });
    assert.equal(rDup.code, EXIT.OK, JSON.stringify(rDup.err));
    assert.equal(rDup.posts().filter((p) => headerOf(p.body.text)?.typ === 'QUESTION').length, 0);

    // Repeat MAIN_SWITCH (new eventId, same switch id) does not resend the QUESTION
    const mwBody2 = buildMainSwitchMsg({
      eventId: mwEv2, proj, seat, from: mainId, target: seatSuccId,
      handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const rRep = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody2, { routes, clock, uuidStart: 788 });
    assert.equal(rRep.code, EXIT.OK, JSON.stringify(rRep.err));
    assert.equal(rRep.posts().filter((p) => headerOf(p.body.text)?.typ === 'QUESTION').length, 0);

    // Following tick before normal retry interval does not resend the QUESTION
    clock.t = T0 + 5 * MIN;
    const eTick = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: seatSuccId }, clock, uuidStart: 790 });
    assertStateInTemp(ws.childHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    assert.equal(eTick.posts().length, 0, 'tick before retry spacing must not resend redirected question');
  });
});

test('main handoff confirmed seat: repeated MAIN_SWITCH (same eventId and new eventId with same switch id) ACKs new main with no membership change', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(945), newMainId = uid(946), seatSuccId = uid(947);
    const projectId = uid(948), roleId = uid(949), seatHandoffId = uid(950);
    const switchId = uid(951), mwEv1 = uid(952), mwEv2 = uid(953);
    const projName = 'RepeatProj';
    const routes = makeSessionRoutes([
      { id: mainId, title: projName, computerId: COMP_MAIN },
      { id: newMainId, title: `${projName} next`, computerId: COMP_NEW_MAIN },
      { id: seatSuccId, title: 'SeatSucc', computerId: COMP_CHILD },
    ]);

    const { sessFile } = await plantSessionHandoff(ws.childHome, seatSuccId, makePlantedHandoff({
      handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName,
    }));

    const proj = { projectId, name: projName };
    const seat = { roleId };
    const mwBody1 = buildMainSwitchMsg({
      eventId: mwEv1, proj, seat, from: mainId, target: seatSuccId,
      handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const r1 = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody1, { routes, clock, uuidStart: 820 });
    assert.equal(r1.code, EXIT.OK, JSON.stringify(r1.err));

    const rawAfterFirst = await fsp.readFile(sessFile);
    const memAfterFirst = (await readJson(sessFile)).membership;

    // 1) Repeat with same eventId -> stored ACK to new main only, session byte-identical
    const rSameEv = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody1, { routes, clock, uuidStart: 825 });
    assert.equal(rSameEv.code, EXIT.OK, JSON.stringify(rSameEv.err));
    assert.equal(rSameEv.posts().length, 1);
    assert.equal(rSameEv.posts()[0].path, msgsPath(newMainId));
    assert.equal(extractReply(rSameEv.posts()[0].body.text).hdr.typ, 'ACK');
    assert.equal(extractReply(rSameEv.posts()[0].body.text).hdr.ref, mwEv1);
    assert.deepEqual(await fsp.readFile(sessFile), rawAfterFirst);

    // 2) Repeat with new eventId and same switch id -> ACK to new main only, membership unchanged
    const mwBody2 = buildMainSwitchMsg({
      eventId: mwEv2, proj, seat, from: mainId, target: seatSuccId,
      handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const rNewEv = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody2, { routes, clock, uuidStart: 830 });
    assert.equal(rNewEv.code, EXIT.OK, JSON.stringify(rNewEv.err));
    assert.equal(rNewEv.posts().length, 1);
    assert.equal(rNewEv.posts()[0].path, msgsPath(newMainId));
    assert.equal(extractReply(rNewEv.posts()[0].body.text).hdr.typ, 'ACK');
    assert.equal(extractReply(rNewEv.posts()[0].body.text).hdr.ref, mwEv2);
    const sessAfterRepeat = await readJson(sessFile);
    assert.deepEqual(sessAfterRepeat.membership, memAfterFirst);
    assert.equal(sessAfterRepeat.handoff, undefined);
  });
});

test('main handoff confirmed seat: non-eligible handoffs and mismatched MAIN_SWITCH return NACK UNASSIGNED with session unchanged', { timeout: CASE_MS }, async () => {
  const mainId = uid(955), newMainId = uid(956), seatSuccId = uid(957), foreignId = uid(958);
  const projectId = uid(959), roleId = uid(960), seatHandoffId = uid(961), switchId = uid(962);
  const projName = 'RefusalProj';
  const routes = makeSessionRoutes([
    { id: mainId, title: projName, computerId: COMP_MAIN },
    { id: newMainId, title: `${projName} next`, computerId: COMP_NEW_MAIN },
    { id: seatSuccId, title: 'SeatSucc', computerId: COMP_CHILD },
    { id: foreignId, title: 'Foreign', computerId: COMP_MAIN },
  ]);

  const cases = [
    {
      label: 'CONFIRMED main handoff',
      handoff: makePlantedHandoff({ handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, phase: 'CONFIRMED', kind: 'main' }),
      msg: { eventId: uid(963), proj: { projectId, name: projName }, seat: { roleId }, from: mainId, succId: newMainId },
    },
    {
      label: 'seat handoff in OFFER',
      handoff: makePlantedHandoff({ handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, phase: 'OFFER' }),
      msg: { eventId: uid(964), proj: { projectId, name: projName }, seat: { roleId }, from: mainId, succId: newMainId },
    },
    {
      label: 'seat handoff in RECORD',
      handoff: makePlantedHandoff({ handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, phase: 'RECORD' }),
      msg: { eventId: uid(965), proj: { projectId, name: projName }, seat: { roleId }, from: mainId, succId: newMainId },
    },
    {
      label: 'wrong project',
      handoff: makePlantedHandoff({ handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, phase: 'CONFIRMED' }),
      msg: { eventId: uid(966), proj: { projectId: uid(971), name: projName }, seat: { roleId }, from: mainId, succId: newMainId },
    },
    {
      label: 'wrong role',
      handoff: makePlantedHandoff({ handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, phase: 'CONFIRMED' }),
      msg: { eventId: uid(967), proj: { projectId, name: projName }, seat: { roleId: uid(972) }, from: mainId, succId: newMainId },
    },
    {
      label: 'wrong sender',
      handoff: makePlantedHandoff({ handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, phase: 'CONFIRMED' }),
      msg: { eventId: uid(968), proj: { projectId, name: projName }, seat: { roleId }, from: foreignId, succId: newMainId },
    },
    {
      label: 'new main equals sender',
      handoff: makePlantedHandoff({ handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, phase: 'CONFIRMED' }),
      msg: { eventId: uid(969), proj: { projectId, name: projName }, seat: { roleId }, from: mainId, succId: mainId },
    },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const { sessFile } = await plantSessionHandoff(ws.childHome, seatSuccId, c.handoff);
      const rawBefore = await fsp.readFile(sessFile);

      const body = buildMainSwitchMsg({
        eventId: c.msg.eventId, proj: c.msg.proj, seat: c.msg.seat,
        from: c.msg.from, target: seatSuccId, handoffId: switchId, succId: c.msg.succId, mainHost: COMP_NEW_MAIN,
      });
      const r = await deliverText(ws.childHome, ws.workDir, seatSuccId, body, { routes, clock, uuidStart: 840 + i });
      assert.equal(r.code, EXIT.FAIL, `${c.label}: expected NACK exit 1, got ${r.code}`);
      const nackPost = r.posts().find((p) => p.path === msgsPath(c.msg.from));
      assert.ok(nackPost, `${c.label}: expected NACK POST to sender ${c.msg.from}`);
      const rep = extractReply(nackPost.body.text);
      assert.equal(rep.hdr.typ, 'NACK', `${c.label}: expected NACK`);
      assert.equal(rep.body, 'reason=UNASSIGNED', `${c.label}: expected UNASSIGNED, got ${rep.body}`);
      assert.deepEqual(await fsp.readFile(sessFile), rawBefore, `${c.label}: session file must stay unchanged`);
    });
  }
});

test('main handoff confirmed seat: after takeover, different switch id from old main and switch back to old main from new main return NACK UNASSIGNED with session unchanged', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(975), newMainId = uid(976), seatSuccId = uid(977);
    const projectId = uid(978), roleId = uid(979), seatHandoffId = uid(980);
    const switchId1 = uid(981), switchId2 = uid(982), switchId3 = uid(983);
    const projName = 'PostTakeoverRefusalProj';
    const routes = makeSessionRoutes([
      { id: mainId, title: projName, computerId: COMP_MAIN },
      { id: newMainId, title: `${projName} next`, computerId: COMP_NEW_MAIN },
      { id: seatSuccId, title: 'SeatSucc', computerId: COMP_CHILD },
    ]);

    const { sessFile } = await plantSessionHandoff(ws.childHome, seatSuccId, makePlantedHandoff({
      handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName,
    }));

    const proj = { projectId, name: projName };
    const seat = { roleId };
    const mwBody = buildMainSwitchMsg({
      eventId: uid(984), proj, seat, from: mainId, target: seatSuccId,
      handoffId: switchId1, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const rTakeover = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody, { routes, clock, uuidStart: 860 });
    assert.equal(rTakeover.code, EXIT.OK, JSON.stringify(rTakeover.err));

    const rawAfterTakeover = await fsp.readFile(sessFile);

    // 1) Different switch id from old main -> NACK UNASSIGNED, session unchanged
    const diffSwitchBody = buildMainSwitchMsg({
      eventId: uid(985), proj, seat, from: mainId, target: seatSuccId,
      handoffId: switchId2, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const rDiff = await deliverText(ws.childHome, ws.workDir, seatSuccId, diffSwitchBody, { routes, clock, uuidStart: 865 });
    assert.equal(rDiff.code, EXIT.FAIL);
    const diffNack = extractReply(rDiff.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(diffNack.hdr.typ, 'NACK');
    assert.equal(diffNack.body, 'reason=UNASSIGNED');
    assert.deepEqual(await fsp.readFile(sessFile), rawAfterTakeover);

    // 2) Switch back to old main from new main -> NACK UNASSIGNED, session unchanged
    const backBody = buildMainSwitchMsg({
      eventId: uid(986), proj, seat, from: newMainId, target: seatSuccId,
      handoffId: switchId3, succId: mainId, mainHost: COMP_MAIN,
    });
    const rBack = await deliverText(ws.childHome, ws.workDir, seatSuccId, backBody, { routes, clock, uuidStart: 870 });
    assert.equal(rBack.code, EXIT.FAIL);
    const backNack = extractReply(rBack.posts().find((p) => p.path === msgsPath(newMainId)).body.text);
    assert.equal(backNack.hdr.typ, 'NACK');
    assert.equal(backNack.body, 'reason=UNASSIGNED');
    assert.deepEqual(await fsp.readFile(sessFile), rawAfterTakeover);
  });
});

test('main handoff confirmed seat: lost HANDOFF_OK receipt is settled on MAIN_SWITCH takeover so later tick sends nothing to old main and status shows no failure', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const switchId = uid(1001);
    const ctx = await driveConfirmedSeatHandoff(ws, { clock, projectName: 'LostReceiptProj' });
    const {
      routes, mainStateDir, seatSuccHome, seatSuccStateDir, projFile, proj,
      mainId, newMainId, seatSuccId, okEventId, okBody,
    } = ctx;

    // Old main processes HANDOFF_OK and switches the seat, but its ACK is lost (never delivered to successor)
    const rMainOk = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes, clock, uuidStart: 880 });
    assert.equal(rMainOk.code, EXIT.OK, JSON.stringify(rMainOk.err));
    assert.equal((await readJson(projFile)).slots[0].sessionId, seatSuccId);

    // Main changes to newMainId; deliver the resulting MAIN_SWITCH to the seat successor
    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: newMainId,
      handoffId: switchId, at: new Date(clock.t).toISOString(), status: 'OPEN',
    });
    const mwEv = (await readJson(projFile)).slots[0].events.find((e) => e.typ === 'MAIN_SWITCH');
    assert.ok(mwEv, 'expected MAIN_SWITCH event on switched seat');

    const rSw = await deliverText(seatSuccHome, ws.workDir, seatSuccId, mwEv.body, { routes, clock, uuidStart: 885 });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

    const idxOk = rSw.orderedWrites.findIndex((w) => w.rel === `outbox/${okEventId}.json` && w.snap?.endState === 'CONFIRMED');
    const idxSess = rSw.orderedWrites.findIndex((w) => w.rel === `sessions/${seatSuccId}.json` && w.snap?.membership?.mainSessionId === newMainId);
    assert.ok(idxOk >= 0, 'HANDOFF_OK outbox event must be settled as CONFIRMED on takeover');
    assert.ok(idxSess > idxOk, `HANDOFF_OK settle write must precede session write: ok=${idxOk}, sess=${idxSess}`);

    const okAfter = await readJson(path.join(seatSuccStateDir, 'outbox', `${okEventId}.json`));
    assert.equal(okAfter.state, 'DONE');
    assert.equal(okAfter.endState, 'CONFIRMED');

    // Advance past retry spacing (10 min): tick must send nothing more to the old main
    clock.t = T0 + 15 * MIN;
    const eTick = makeEnv(seatSuccHome, { routes, env: { FACTORY_SESSION_ID: seatSuccId }, clock, uuidStart: 890 });
    assertStateInTemp(seatSuccHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);
    assert.equal(eTick.posts().filter((p) => p.path === msgsPath(mainId)).length, 0, 'later tick must not send anything to old main');
    assert.equal(eTick.posts().length, 0, 'later tick must not retry settled HANDOFF_OK');

    // Status shows no open events and no handoff failure
    const eStatus = makeEnv(seatSuccHome, { routes, env: { FACTORY_SESSION_ID: seatSuccId }, clock, uuidStart: 895 });
    assertStateInTemp(seatSuccHome, ['status'], eStatus.deps);
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK, JSON.stringify(eStatus.err));
    const statusOut = eStatus.out.join('\n');
    assert.equal(statusOut.includes('no open events'), true, `expected no open events in status:\n${statusOut}`);
    assert.equal(statusOut.includes('FAILED'), false, `status must not show a failure:\n${statusOut}`);
    assert.equal(statusOut.includes('UNASSIGNED'), false, `status must not show UNASSIGNED:\n${statusOut}`);
  });
});

test('main handoff confirmed seat: crash after HANDOFF_OK settle and before session write completes cleanly on replay with open QUESTION sent once', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(1005), newMainId = uid(1006), seatSuccId = uid(1007);
    const projectId = uid(1008), roleId = uid(1009), seatHandoffId = uid(1010);
    const switchId = uid(1011), mwEvId = uid(1012), okId = uid(1013), qId = uid(1014);
    const projName = 'CrashSettleProj';
    const routes = makeSessionRoutes([
      { id: mainId, title: projName, computerId: COMP_MAIN },
      { id: newMainId, title: `${projName} next`, computerId: COMP_NEW_MAIN },
      { id: seatSuccId, title: 'SeatSucc', computerId: COMP_CHILD },
    ]);

    const { stateDir, sessFile } = await plantSessionHandoff(ws.childHome, seatSuccId, makePlantedHandoff({
      handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName, ok: [okId],
    }));

    const atIso = new Date(clock.t).toISOString();
    const okBuilt = buildMessage({
      typ: 'HANDOFF_OK', eventId: okId, projectId, from: seatSuccId,
      target: mainId, roleId, name: projName, text: `handoff=${seatHandoffId} seq=1`,
    });
    const okFile = path.join(stateDir, 'outbox', `${okId}.json`);
    await writeJson(okFile, {
      formatVersion: FORMAT_VERSION, eventId: okId, typ: 'HANDOFF_OK', kind: 'slot', projectId,
      target: { sessionId: mainId, name: projName }, header: okBuilt.header, body: okBuilt.body,
      createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });

    const qBuilt = buildMessage({
      typ: 'QUESTION', eventId: qId, projectId, from: seatSuccId,
      target: mainId, roleId, name: 'SeatSucc', text: 'Crash recovery question',
    });
    const qFile = path.join(stateDir, 'outbox', `${qId}.json`);
    await writeJson(qFile, {
      formatVersion: FORMAT_VERSION, eventId: qId, typ: 'QUESTION', kind: 'slot', projectId,
      target: { sessionId: mainId, name: projName }, header: qBuilt.header, body: qBuilt.body,
      createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });

    const mwBody = buildMainSwitchMsg({
      eventId: mwEvId, proj: { projectId, name: projName }, seat: { roleId },
      from: mainId, target: seatSuccId, handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const mwFile = path.join(ws.workDir, 'crash-settle-mw.txt');
    await fsp.writeFile(mwFile, mwBody, 'utf8');

    const crash = await spawnChildScript(CRASH_CHILD_Z1_SCRIPT, {
      WSR_CLI_URL: CLI_URL, WSR_STATE_URL: STATE_URL, WSR_HOME: ws.childHome, WSR_ROOT: ws.root,
      WSR_CHILD_ID: seatSuccId, WSR_SUCC_ID: newMainId, WSR_CRASH_WHEN: 'ok-settled', WSR_OK_ID: okId, WSR_NOW: String(clock.t),
      WSR_ARGV: JSON.stringify(['receive', '--file', mwFile]),
    });
    assert.equal(crash.code, 9, `expected exit 9 after settling HANDOFF_OK, got ${crash.code}; stderr=${crash.stderr}`);

    // Intermediate state: HANDOFF_OK settled, session still CONFIRMED without membership
    const okMid = await readJson(okFile);
    assert.equal(okMid.state, 'DONE');
    assert.equal(okMid.endState, 'CONFIRMED');
    const rawOkMid = await fsp.readFile(okFile);
    const sessMid = await readJson(sessFile);
    assert.equal(sessMid.membership ?? null, null, 'membership must still be null after crash before session write');
    assert.equal(sessMid.handoff?.phase, 'CONFIRMED', 'handoff must remain CONFIRMED after crash');
    assert.equal(sessMid.ledger[mwEvId], undefined, 'MAIN_SWITCH eventId must not be in ledger yet');

    // Replay the same MAIN_SWITCH: takeover completes and open QUESTION is sent exactly once
    const rReplay = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody, { routes, clock, uuidStart: 900 });
    assert.equal(rReplay.code, EXIT.OK, JSON.stringify(rReplay.err));

    const sessDone = await readJson(sessFile);
    assert.equal(sessDone.membership?.mainSessionId, newMainId);
    assert.equal(sessDone.handoff, undefined);
    assert.deepEqual(await fsp.readFile(okFile), rawOkMid, 'already-settled HANDOFF_OK must not be rewritten on replay');

    assert.equal(rReplay.posts().some((p) => p.path === msgsPath(mainId)), false, 'replay must not POST to old main');
    const qPosts = rReplay.posts().filter((p) => p.path === msgsPath(newMainId) && headerOf(p.body.text)?.typ === 'QUESTION');
    assert.equal(qPosts.length, 1, `expected QUESTION sent exactly once, got ${qPosts.length}`);
    assert.equal(headerOf(qPosts[0].body.text).eventId, qId);
    assert.equal(
      rReplay.posts().some((p) => p.path === msgsPath(newMainId) && headerOf(p.body.text)?.kind === 'reply' && extractReply(p.body.text).hdr.typ === 'ACK'),
      true,
      'replay must ACK new main',
    );

    const qDone = await readJson(qFile);
    assert.equal(qDone.target.sessionId, newMainId);
    assert.equal(qDone.attempts.length, 1);

    const eCheck = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: seatSuccId }, clock, uuidStart: 905 });
    await runCli(['status'], eCheck.deps);
    assert.equal(eCheck.posts().length, 0, 'follow-up status must not resend the redirected QUESTION');
  });
});

test('main handoff confirmed seat: late ACK and late NACK UNASSIGNED from old main keep membership and settled HANDOFF_OK state and endState unchanged', { timeout: CASE_MS }, async () => {
  for (const lateReply of [
    { label: 'late ACK', typ: 'ACK', reason: null },
    { label: 'late NACK UNASSIGNED', typ: 'NACK', reason: 'UNASSIGNED' },
  ]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const switchId = uid(1020);
      const mwEvId = uid(1021);
      const ctx = await driveConfirmedSeatHandoff(ws, { clock, projectName: 'SettledLateReplyProj' });
      const { routes, seatSuccHome, seatSuccStateDir, proj, seat, mainId, newMainId, seatSuccId, okEventId } = ctx;

      const mwBody = buildMainSwitchMsg({
        eventId: mwEvId, proj, seat, from: mainId, target: seatSuccId,
        handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
      });
      const rSw = await deliverText(seatSuccHome, ws.workDir, seatSuccId, mwBody, { routes, clock, uuidStart: 910 });
      assert.equal(rSw.code, EXIT.OK, `${lateReply.label}: takeover must succeed: ${JSON.stringify(rSw.err)}`);

      const sessFile = path.join(seatSuccStateDir, 'sessions', `${seatSuccId}.json`);
      const okFile = path.join(seatSuccStateDir, 'outbox', `${okEventId}.json`);
      const okBefore = await readJson(okFile);
      assert.equal(okBefore.state, 'DONE', `${lateReply.label}: HANDOFF_OK must be settled DONE on takeover`);
      assert.equal(okBefore.endState, 'CONFIRMED', `${lateReply.label}: HANDOFF_OK must be settled CONFIRMED on takeover`);
      const rawSessBefore = await fsp.readFile(sessFile);
      const memBefore = (await readJson(sessFile)).membership;

      const receipt = buildReply({
        typ: lateReply.typ, ref: okEventId, from: mainId, target: seatSuccId,
        ...(lateReply.reason ? { reason: lateReply.reason } : {}),
      });
      await deliverText(seatSuccHome, ws.workDir, seatSuccId, receipt, { routes, clock, uuidStart: 915 });

      const sessAfter = await readJson(sessFile);
      assert.deepEqual(sessAfter.membership, memBefore, `${lateReply.label}: membership must stay unchanged`);
      assert.equal(sessAfter.handoff, undefined);
      assert.deepEqual(await fsp.readFile(sessFile), rawSessBefore);

      const okAfter = await readJson(okFile);
      assert.equal(okAfter.state, 'DONE', `${lateReply.label}: settled HANDOFF_OK state must remain DONE`);
      assert.equal(okAfter.endState, 'CONFIRMED', `${lateReply.label}: settled HANDOFF_OK endState must remain CONFIRMED`);
    });
  }
});

test('main handoff confirmed seat: takeover settles open handoff.ok events, leaves already-ended HANDOFF_OK unchanged, and leaves unrelated open outbox events untouched', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(1025), newMainId = uid(1026), seatSuccId = uid(1027);
    const projectId = uid(1028), roleId = uid(1029), seatHandoffId = uid(1030);
    const switchId = uid(1031), mwEvId = uid(1032);
    const endedOkId = uid(1033), openOkId = uid(1034), otherOkId = uid(1035), freeMsgId = uid(1036);
    const projName = 'SelectiveSettleProj';
    const routes = makeSessionRoutes([
      { id: mainId, title: projName, computerId: COMP_MAIN },
      { id: newMainId, title: `${projName} next`, computerId: COMP_NEW_MAIN },
      { id: seatSuccId, title: 'SeatSucc', computerId: COMP_CHILD },
    ]);

    const { stateDir } = await plantSessionHandoff(ws.childHome, seatSuccId, makePlantedHandoff({
      handoffId: seatHandoffId, projectId, roleId, mainSessionId: mainId, projectName: projName,
      ok: [endedOkId, openOkId],
    }));

    const atIso = new Date(clock.t).toISOString();
    const makeOkEv = (eventId, { state, endState, hId = seatHandoffId }) => {
      const m = buildMessage({
        typ: 'HANDOFF_OK', eventId, projectId, from: seatSuccId,
        target: mainId, roleId, name: projName, text: `handoff=${hId} seq=1`,
      });
      return {
        formatVersion: FORMAT_VERSION, eventId, typ: 'HANDOFF_OK', kind: 'slot', projectId,
        target: { sessionId: mainId, name: projName }, header: m.header, body: m.body,
        createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
        attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
        state, endState, log: [],
      };
    };

    const endedOkFile = path.join(stateDir, 'outbox', `${endedOkId}.json`);
    const openOkFile = path.join(stateDir, 'outbox', `${openOkId}.json`);
    const otherOkFile = path.join(stateDir, 'outbox', `${otherOkId}.json`);
    const freeMsgFile = path.join(stateDir, 'outbox', `${freeMsgId}.json`);

    await writeJson(endedOkFile, makeOkEv(endedOkId, { state: 'DONE', endState: 'FAILED(DEADLINE)' }));
    await writeJson(openOkFile, makeOkEv(openOkId, { state: 'OPEN', endState: null }));
    await writeJson(otherOkFile, makeOkEv(otherOkId, { state: 'OPEN', endState: null, hId: uid(1037) }));

    const freeBuilt = buildMessage({
      typ: 'MSG', eventId: freeMsgId, projectId: '-', from: seatSuccId,
      target: mainId, roleId: '-', name: 'SeatSucc', text: 'Unrelated open message',
    });
    await writeJson(freeMsgFile, {
      formatVersion: FORMAT_VERSION, eventId: freeMsgId, typ: 'MSG', kind: 'free', projectId: '-',
      target: { sessionId: mainId, name: projName }, header: freeBuilt.header, body: freeBuilt.body,
      createdAt: atIso, firstAttemptAt: atIso, deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });

    const rawEndedBefore = await fsp.readFile(endedOkFile);
    const rawOtherBefore = await fsp.readFile(otherOkFile);
    const rawFreeBefore = await fsp.readFile(freeMsgFile);

    const mwBody = buildMainSwitchMsg({
      eventId: mwEvId, proj: { projectId, name: projName }, seat: { roleId },
      from: mainId, target: seatSuccId, handoffId: switchId, succId: newMainId, mainHost: COMP_NEW_MAIN,
    });
    const rSw = await deliverText(ws.childHome, ws.workDir, seatSuccId, mwBody, { routes, clock, uuidStart: 920 });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

    const idxOpenOk = rSw.orderedWrites.findIndex((w) => w.rel === `outbox/${openOkId}.json` && w.snap?.endState === 'CONFIRMED');
    const idxSess = rSw.orderedWrites.findIndex((w) => w.rel === `sessions/${seatSuccId}.json` && w.snap?.membership?.mainSessionId === newMainId);
    assert.ok(idxOpenOk >= 0, 'open event in handoff.ok must be settled');
    assert.ok(idxSess > idxOpenOk, `open handoff.ok settle must precede session write: ok=${idxOpenOk}, sess=${idxSess}`);

    const openOkAfter = await readJson(openOkFile);
    assert.equal(openOkAfter.state, 'DONE');
    assert.equal(openOkAfter.endState, 'CONFIRMED');

    assert.deepEqual(await fsp.readFile(endedOkFile), rawEndedBefore, 'already-ended HANDOFF_OK must stay byte-identical');
    assert.deepEqual(await fsp.readFile(otherOkFile), rawOtherBefore, 'unrelated open HANDOFF_OK outside handoff.ok must stay byte-identical');
    assert.deepEqual(await fsp.readFile(freeMsgFile), rawFreeBefore, 'unrelated open MSG must stay byte-identical');
  });
});
