import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { switchByHand } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';
import { makeOrderedWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for main handoff — archive & completion (W5, W6, W9, A10; M9).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_CHILD = 'comp-child';
const ARCHIVE_ROOT_DIR = `.${'factory'}`;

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
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-arch-'));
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

function extractMessageText(rawBody) {
  const norm = String(rawBody ?? '').replace(/\r\n/g, '\n');
  const parts = norm.split('\n\n');
  assert.ok(parts.length >= 3, `expected header + sender + body, got: ${norm}`);
  return parts.slice(2).join('\n\n');
}

function expectedA10CompletionText({ projectName, handoffId }) {
  return [
    `project=${projectName}`,
    `main_switch=${handoffId} completed`,
    '',
    'The main change is complete. Run `wsr archive-self` and show its output to the user.',
  ].join('\n');
}

async function writeLocalArchiveEvidence(homeDir, sessionId, archivedAtIso) {
  const file = path.join(homeDir, ARCHIVE_ROOT_DIR, 'sessions', 'proj-demo', `${sessionId}.settings.json`);
  await writeJson(file, { sessionId, archivedAt: archivedAtIso });
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `arch-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

function makeOpenEvent({ typ, eventId, projectId, from, targetId, targetName, roleId, senderName, text, atIso }) {
  const { header, body } = buildMessage({
    typ, eventId, projectId, from, target: targetId, roleId, name: senderName, text,
  });
  return {
    eventId,
    typ,
    kind: 'slot',
    target: { sessionId: targetId, name: targetName },
    header,
    body,
    createdAt: atIso,
    firstAttemptAt: atIso,
    deadlineAt: new Date(Date.parse(atIso) + 60 * MIN).toISOString(),
    attempts: [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state: 'OPEN',
    endState: null,
    log: [],
  };
}

async function setupProjectWithTwoSeats(ws, { projectName = 'ArchProj', clock = { t: T0 }, releaseSecond = false } = {}) {
  const mainId = uid(1), succId = uid(2), childAId = uid(3), childBId = uid(4);
  const routes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: succId, title: `${projectName} main`, computerId: COMP_MAIN },
    { id: childAId, title: 'SeatA', computerId: COMP_CHILD },
    { id: childBId, title: 'SeatB', computerId: COMP_CHILD },
  ]);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  for (const [idx, cid] of [[1, childAId], [2, childBId]]) {
    const tf = path.join(ws.workDir, `task-${++msgSeq}.txt`);
    await fsp.writeFile(tf, `Role work ${idx}`, 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 + idx * 40 });
    assert.equal(await runCli(['team', 'add', '--existing', cid, '--model', 'unchanged', '--text-file', tf], eAdd.deps), EXIT.OK);
    const assignPost = eAdd.posts().find((p) => p.path === msgsPath(cid) && headerOf(p.body.text)?.typ === 'ASSIGN');
    assert.ok(assignPost);
    const rA = await deliverText(ws.childHome, ws.workDir, cid, assignPost.body.text, { routes, clock, uuidStart: 130 + idx * 40 });
    assert.equal(rA.code, EXIT.OK);
    const ackA = rA.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(ackA);
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, ackA.body.text, { routes, clock, uuidStart: 140 + idx * 40 })).code, EXIT.OK);

    // Send and ACK initial WORK immediately before adding the next seat
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 145 + idx * 40 });
    await runCli(['tick'], eTick.deps);
    const wp = eTick.posts().find((p) => p.path === msgsPath(cid) && headerOf(p.body.text)?.typ === 'WORK');
    assert.ok(wp);
    const rw = await deliverText(ws.childHome, ws.workDir, cid, wp.body.text, { routes, clock, uuidStart: 150 + idx * 40 });
    assert.equal(rw.code, EXIT.OK);
    const aw = rw.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(aw);
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, aw.body.text, { routes, clock, uuidStart: 155 + idx * 40 })).code, EXIT.OK);
  }

  const mainStateDir = eStart.stateDir;
  if (releaseSecond) {
    const { data: pPre } = await readSingleProject(mainStateDir);
    const seatB = pPre.slots.find((s) => s.sessionId === childBId);
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 280 });
    await runCli(['team', 'release', seatB.name], eRel.deps);
    const relPost = eRel.posts().find((p) => p.path === msgsPath(childBId) && headerOf(p.body.text)?.typ === 'RELEASE');
    assert.ok(relPost);
    const rr = await deliverText(ws.childHome, ws.workDir, childBId, relPost.body.text, { routes, clock, uuidStart: 285 });
    const ra = rr.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(ra);
    await deliverText(ws.mainHome, ws.workDir, mainId, ra.body.text, { routes, clock, uuidStart: 290 });
  }

  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  return {
    mainId, succId, childAId, childBId, projectName, routes, mainStateDir, projFile, proj,
    seatA: proj.slots.find((s) => s.sessionId === childAId),
    seatB: proj.slots.find((s) => s.sessionId === childBId),
  };
}

async function markPostSwitchEventStates(projFile, { mwState = 'OPEN', takeoverState = 'OPEN', atIso }) {
  const p = await readJson(projFile);
  const atMs = Date.parse(atIso);
  for (const s of p.slots ?? []) {
    for (const ev of s.events ?? []) {
      if (ev.typ !== 'MAIN_SWITCH') continue;
      ev.firstAttemptAt = atIso;
      ev.deadlineAt = new Date(atMs + 60 * MIN).toISOString();
      ev.attempts = [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
      if (mwState === 'CONFIRMED') {
        ev.state = 'DONE';
        ev.endState = 'CONFIRMED';
        ev.log = [{ at: atIso, typ: 'ACK', reason: null }];
        if (s.mainSwitch) s.mainSwitch.status = 'CONFIRMED';
      } else {
        ev.state = 'OPEN';
        ev.endState = null;
      }
    }
  }
  for (const ev of p.mainEvents ?? []) {
    if (ev.typ !== 'MSG') continue;
    ev.firstAttemptAt = atIso;
    ev.deadlineAt = new Date(atMs + 60 * MIN).toISOString();
    ev.attempts = [{ k: 1, at: atIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
    if (takeoverState === 'CONFIRMED') {
      ev.state = 'DONE';
      ev.endState = 'CONFIRMED';
      ev.log = [{ at: atIso, typ: 'ACK', reason: null }];
    } else {
      ev.state = 'OPEN';
      ev.endState = null;
    }
  }
  await writeJson(projFile, p);
}

async function spawnChildScript(script, envVars) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...envVars },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// Child process crashes right after the project rename that sets completedAt and appends planned A10 completion MSG.
const CRASH_AFTER_COMPLETION_WRITE_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCli } from ${JSON.stringify(CLI_URL)};
import { STATE_DIR_NAME, resolveStateDir } from ${JSON.stringify(STATE_URL)};

const homeDir = process.env.WSR_HOME;
const rootDir = process.env.WSR_ROOT;
const ownId = process.env.WSR_OWN_ID;
const mainId = process.env.WSR_MAIN_ID;
const handoffId = process.env.WSR_HANDOFF_ID;
const nowMs = Number(process.env.WSR_NOW);
const argv = JSON.parse(process.env.WSR_ARGV);
const stateDir = path.join(homeDir, STATE_DIR_NAME);
const isWin = process.platform === 'win32';
const norm = (p) => (isWin ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));

let seq = 900;
const uid = (n) => [String(n).padStart(8, '0'), '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const wrapped = {};
for (const name of Object.keys(fsp)) {
  if (typeof fsp[name] !== 'function') continue;
  wrapped[name] = async (...args) => {
    if (name === 'rename' && args.length >= 2) {
      const dst = norm(args[1]);
      const projDir = norm(path.join(stateDir, 'projects'));
      if (dst.startsWith(projDir + path.sep) && dst.endsWith('.json')) {
        const snap = JSON.parse(await fsp.readFile(String(args[0]), 'utf8'));
        const res = await fsp.rename(...args);
        const h = (snap.handoffs ?? []).find((x) => x.handoffId === handoffId);
        const hasComp = (snap.mainEvents ?? []).some(
          (e) => e.typ === 'MSG' && e.target?.sessionId === mainId && !e.endState && e.state === 'PLANNED' && (e.attempts?.length ?? 0) === 0,
        );
        if (h?.completedAt && hasComp) process.exit(9);
        return res;
      }
    }
    return fsp[name](...args);
  };
}

const deps = {
  os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
  fs: wrapped,
  platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: ownId },
  fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true}', json: async () => ({ ok: true }) }),
  sleep: async () => {},
  now: () => new Date(nowMs),
  randomUUID: () => uid(++seq),
  out: (l) => process.stdout.write(l + '\\n'),
  err: (l) => process.stderr.write(l + '\\n'),
};
const resolved = resolveStateDir(argv, deps);
if (!norm(resolved).startsWith(norm(rootDir) + path.sep)) process.exit(21);
const code = await runCli(argv, deps);
process.exit(code);
`;

// ===========================================================================
// Old main goes last (W5, W6, W9, A10; M9)
// ===========================================================================

test('main handoff S11a: archive-self from M1 -> MAIN_SWITCH_OPEN (0 HTTP) for (a) unconfirmed ACTIVE seat and (b) open M1 events in p.slots/p.mainEvents (takeover, forwarding); released seat does not block (W5, M9)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1101);
    const openWorkId = uid(1102);
    const fwdEvId = uid(1103);
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, childAId, projectName, routes: baseRoutes, mainStateDir, projFile, proj, seatA, seatB } = ctx;
    const slotA8 = seatA.roleId.slice(0, 8).toLowerCase();
    const slotB8 = seatB.roleId.slice(0, 8).toLowerCase();
    const atIso = new Date(clock.t).toISOString();

    const { mainSwitchEventIds, takeoverEventId } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'OPEN',
    });
    const mwEvId = mainSwitchEventIds[0];
    await markPostSwitchEventStates(projFile, { mwState: 'OPEN', takeoverState: 'OPEN', atIso });

    // Also add an open slot WORK from M1 and an open forwarding MSG from M1 in p.mainEvents;
    // give released seatB a non-confirmed mainSwitch to verify RELEASED seats never block (a).
    const pMod = await readJson(projFile);
    const sA = pMod.slots.find((s) => s.roleId === seatA.roleId);
    const sB = pMod.slots.find((s) => s.roleId === seatB.roleId);
    sB.mainSwitch = { handoffId, eventId: uid(1104), von: mainId, an: sB.sessionId, neu: succId, status: 'OPEN', reported: false };
    sA.events.push(makeOpenEvent({
      typ: 'WORK', eventId: openWorkId, projectId: proj.projectId, from: mainId,
      targetId: childAId, targetName: sA.name, roleId: sA.roleId, senderName: projectName,
      text: 'Open pre-switch M1 work', atIso,
    }));
    pMod.mainEvents.push(makeOpenEvent({
      typ: 'MSG', eventId: fwdEvId, projectId: proj.projectId, from: mainId,
      targetId: succId, targetName: 'main', roleId: proj.main.roleId, senderName: projectName,
      text: `project=${projectName}\nquestion=${uid(1105)} question=00001106 seat=${slotA8}\n\nForwarded`, atIso,
    }));
    await writeJson(projFile, pMod);

    let deletedM1 = false;
    const archRoutes = {
      ...baseRoutes,
      [`DELETE ${sessPath(mainId)}`]: () => { deletedM1 = true; return { status: 200, json: { ok: true } }; },
      [`GET ${sessPath(mainId)}`]: () => (deletedM1
        ? { status: 404, json: { error: 'gone' } }
        : { status: 200, json: { sessionId: mainId, title: projectName, computerId: COMP_MAIN, status: 'idle' } }),
    };

    const runArchM1 = async (uuidStart) => {
      const e = makeEnv(ws.mainHome, { routes: archRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart });
      assertStateInTemp(ws.mainHome, ['archive-self'], e.deps);
      const code = await runCli(['archive-self'], e.deps);
      return { code, ...e };
    };

    // 1) Both (a) and (b) apply -> MAIN_SWITCH_OPEN, exit 7, 0 HTTP, exact line per reason; released seatB NOT mentioned
    const r1 = await runArchM1(300);
    assert.equal(r1.code, EXIT.REJECTED, `archive-self must exit 7 while blockers exist: out=${JSON.stringify(r1.out)} err=${JSON.stringify(r1.err)}`);
    assert.equal(r1.calls.length, 0, 'archive-self refusal must make 0 HTTP');
    assert.equal(r1.err.some((l) => l.startsWith('MAIN_SWITCH_OPEN:')), true, `expected MAIN_SWITCH_OPEN on stderr: ${JSON.stringify(r1.err)}`);
    const all1 = [...r1.out, ...r1.err];
    assert.equal(all1.some((l) => l.includes(`seat ${slotA8} has not confirmed the main change`)), true, `missing reason (a) for seatA: ${JSON.stringify(all1)}`);
    assert.equal(all1.some((l) => l.includes(`seat ${slotB8} has not confirmed the main change`)), false, 'released seatB must NOT count under (a)');
    for (const openId of [mwEvId, openWorkId, takeoverEventId, fwdEvId]) {
      const ev8 = openId.slice(0, 8).toLowerCase();
      assert.equal(all1.some((l) => l.includes(`event ${ev8} from this session is still open`)), true, `missing reason (b) for event ${ev8}: ${JSON.stringify(all1)}`);
    }

    // 2) Confirm seatA (closes (a) and mwEvId), close slot WORK -> takeover MSG & forwarding MSG still block under (b) (M9)
    const p2 = await readJson(projFile);
    const sA2 = p2.slots.find((s) => s.roleId === seatA.roleId);
    sA2.mainSwitch.status = 'CONFIRMED';
    for (const ev of sA2.events) {
      if (ev.eventId === mwEvId || ev.eventId === openWorkId) {
        ev.state = 'DONE';
        ev.endState = 'CONFIRMED';
      }
    }
    await writeJson(projFile, p2);

    const r2 = await runArchM1(320);
    assert.equal(r2.code, EXIT.REJECTED, `takeover and forwarding MSG must still block archive-self (M9): err=${JSON.stringify(r2.err)}`);
    assert.equal(r2.calls.length, 0);
    assert.equal(r2.err.some((l) => l.startsWith('MAIN_SWITCH_OPEN:')), true);
    const all2 = [...r2.out, ...r2.err];
    assert.equal(all2.some((l) => l.includes(`seat ${slotA8} has not confirmed`)), false);
    assert.equal(all2.some((l) => l.includes(`event ${takeoverEventId.slice(0, 8).toLowerCase()} from this session is still open`)), true);
    assert.equal(all2.some((l) => l.includes(`event ${fwdEvId.slice(0, 8).toLowerCase()} from this session is still open`)), true);

    // 3) Close takeover MSG -> forwarding MSG alone still blocks under (b) (M9)
    const p3 = await readJson(projFile);
    const tEv = p3.mainEvents.find((e) => e.eventId === takeoverEventId);
    tEv.state = 'DONE';
    tEv.endState = 'CONFIRMED';
    await writeJson(projFile, p3);

    const r3 = await runArchM1(340);
    assert.equal(r3.code, EXIT.REJECTED, 'open forwarding MSG from M1 must still block archive-self (M9)');
    assert.equal(r3.calls.length, 0);
    assert.equal([...r3.out, ...r3.err].some((l) => l.includes(`event ${fwdEvId.slice(0, 8).toLowerCase()} from this session is still open`)), true);

    // 4) Close forwarding MSG -> no reason left (released seatB ignored) -> archive-self succeeds
    const p4 = await readJson(projFile);
    const fEv = p4.mainEvents.find((e) => e.eventId === fwdEvId);
    fEv.state = 'DONE';
    fEv.endState = 'CONFIRMED';
    await writeJson(projFile, p4);

    const r4 = await runArchM1(360);
    assert.equal(r4.code, EXIT.OK, `archive-self must succeed once all reasons cleared: out=${JSON.stringify(r4.out)} err=${JSON.stringify(r4.err)}`);
    assert.equal(deletedM1, true);
  });
});

test('main handoff S11b: completion message (A10) and completedAt written in one write whether S, M1 or idle tick sees it first; overlapping routers create it once; crash before attempt recovered by tick; then archive-self succeeds (W5, W9, A10)', { timeout: CASE_MS }, async () => {
  // 1) S sees it first (W7: ACK on last MAIN_SWITCH while takeover is already CONFIRMED)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1111);
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, childAId, projectName, routes, mainStateDir, projFile, proj } = ctx;
    const atIso = new Date(clock.t).toISOString();

    const { mainSwitchEventIds } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'OPEN',
    });
    await markPostSwitchEventStates(projFile, { mwState: 'OPEN', takeoverState: 'CONFIRMED', atIso });

    const mwAck = buildReply({ typ: 'ACK', ref: mainSwitchEventIds[0], from: childAId, target: succId });
    const rAckS = await deliverText(ws.mainHome, ws.workDir, succId, mwAck, { routes, clock, uuidStart: 300 });
    assert.equal(rAckS.code, EXIT.OK, JSON.stringify(rAckS.err));

    const projRel = `projects/${proj.projectId}.json`;
    const compWrites = rAckS.orderedWrites.filter((w) => {
      if (w.rel !== projRel || !w.snap) return false;
      const h = (w.snap.handoffs ?? []).find((x) => x.handoffId === handoffId);
      const comp = (w.snap.mainEvents ?? []).find((e) => e.typ === 'MSG' && e.target?.sessionId === mainId);
      return Boolean(h?.completedAt && comp);
    });
    assert.ok(compWrites.length >= 1, 'S receiving last MAIN_SWITCH ACK must set completedAt and add completion MSG in one write');
    const firstWithCompletedAt = rAckS.orderedWrites.find(
      (w) => w.rel === projRel && (w.snap?.handoffs ?? []).find((x) => x.handoffId === handoffId)?.completedAt,
    );
    const compInSameWrite = (firstWithCompletedAt.snap.mainEvents ?? []).filter((e) => e.typ === 'MSG' && e.target?.sessionId === mainId);
    assert.equal(compInSameWrite.length, 1, 'completion MSG must appear in the exact same write as completedAt');
    assert.equal(extractMessageText(compInSameWrite[0].body), expectedA10CompletionText({ projectName, handoffId }));
    assert.equal(headerOf(compInSameWrite[0].body).from, succId);

    const pFinal = await readJson(projFile);
    assert.equal(pFinal.mainEvents.filter((e) => e.typ === 'MSG' && e.target?.sessionId === mainId).length, 1);
  });

  // 2) M1 sees it first (W2: ACK on last open M1 event — takeover MSG — while seatA already CONFIRMED)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1112);
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, projectName, routes, mainStateDir, projFile, proj } = ctx;
    const atIso = new Date(clock.t).toISOString();

    const { takeoverEventId } = await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'CONFIRMED',
    });
    await markPostSwitchEventStates(projFile, { mwState: 'CONFIRMED', takeoverState: 'OPEN', atIso });

    const takeoverAck = buildReply({ typ: 'ACK', ref: takeoverEventId, from: succId, target: mainId });
    const rAckM1 = await deliverText(ws.mainHome, ws.workDir, mainId, takeoverAck, { routes, clock, uuidStart: 320 });
    assert.equal(rAckM1.code, EXIT.OK, JSON.stringify(rAckM1.err));

    const projRel = `projects/${proj.projectId}.json`;
    const firstWithCompletedAt = rAckM1.orderedWrites.find(
      (w) => w.rel === projRel && (w.snap?.handoffs ?? []).find((x) => x.handoffId === handoffId)?.completedAt,
    );
    assert.ok(firstWithCompletedAt, 'M1 finishing last open event via W2 must set completedAt');
    const compInSameWrite = (firstWithCompletedAt.snap.mainEvents ?? []).filter((e) => e.typ === 'MSG' && e.target?.sessionId === mainId);
    assert.equal(compInSameWrite.length, 1, 'completion MSG must be written in the same write as completedAt');
    assert.equal(extractMessageText(compInSameWrite[0].body), expectedA10CompletionText({ projectName, handoffId }));
  });

  // 3) Idle tick with nothing else due creates completion MSG once; then archive-self succeeds
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1113);
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, projectName, routes: baseRoutes, mainStateDir, projFile, proj } = ctx;
    const atIso = new Date(clock.t).toISOString();

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'CONFIRMED',
    });
    await markPostSwitchEventStates(projFile, { mwState: 'CONFIRMED', takeoverState: 'CONFIRMED', atIso });

    // Confirm nothing else is due, then run tick
    const eTick = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 340 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
    await runCli(['tick'], eTick.deps);

    const projRel = `projects/${proj.projectId}.json`;
    const firstWithCompletedAt = eTick.orderedWrites.find(
      (w) => w.rel === projRel && (w.snap?.handoffs ?? []).find((x) => x.handoffId === handoffId)?.completedAt,
    );
    assert.ok(firstWithCompletedAt, 'idle tick with nothing else due must set completedAt');
    const compInSameWrite = (firstWithCompletedAt.snap.mainEvents ?? []).filter((e) => e.typ === 'MSG' && e.target?.sessionId === mainId);
    assert.equal(compInSameWrite.length, 1);
    assert.equal(extractMessageText(compInSameWrite[0].body), expectedA10CompletionText({ projectName, handoffId }));

    const compPosts = eTick.posts().filter((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'MSG');
    assert.equal(compPosts.length, 1, 'idle tick must send completion MSG to M1 once');
    assert.equal(extractMessageText(compPosts[0].body.text), expectedA10CompletionText({ projectName, handoffId }));

    // Deliver completion MSG to M1 -> M1 runs archive-self -> succeeds
    let deletedM1 = false;
    const archRoutes = {
      ...baseRoutes,
      [`DELETE ${sessPath(mainId)}`]: () => { deletedM1 = true; return { status: 200, json: { ok: true } }; },
      [`GET ${sessPath(mainId)}`]: () => (deletedM1
        ? { status: 404, json: { error: 'gone' } }
        : { status: 200, json: { sessionId: mainId, title: projectName, computerId: COMP_MAIN, status: 'idle' } }),
    };
    const rCompM1 = await deliverText(ws.mainHome, ws.workDir, mainId, compPosts[0].body.text, { routes: archRoutes, clock, uuidStart: 350 });
    assert.equal(rCompM1.code, EXIT.OK);
    const eArch = makeEnv(ws.mainHome, { routes: archRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    assertStateInTemp(ws.mainHome, ['archive-self'], eArch.deps);
    assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK, JSON.stringify(eArch.err));
    assert.equal(deletedM1, true);
  });

  // 4) Two overlapping routers (breakpoint before lock acquire) create the completion MSG exactly once
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1114);
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, routes, mainStateDir, projFile, proj } = ctx;
    const atIso = new Date(clock.t).toISOString();

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'CONFIRMED',
    });
    await markPostSwitchEventStates(projFile, { mwState: 'CONFIRMED', takeoverState: 'CONFIRMED', atIso });

    const locksPath = path.join(mainStateDir, 'locks');
    let overlapped = false;
    const eOuter = makeEnv(ws.mainHome, {
      routes,
      env: { FACTORY_SESSION_ID: succId },
      clock,
      uuidStart: 400,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!overlapped && normPath(p) === normPath(locksPath)) {
            overlapped = true;
            const eInner = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
            await runCli(['tick'], eInner.deps);
          }
          return orig(p, ...rest);
        },
      },
    });
    assertStateInTemp(ws.mainHome, ['tick'], eOuter.deps);
    await runCli(['tick'], eOuter.deps);
    assert.equal(overlapped, true, 'overlap breakpoint must fire');

    const pFinal = await readJson(projFile);
    const h = pFinal.handoffs.find((x) => x.handoffId === handoffId);
    assert.ok(h?.completedAt, 'completedAt must be set');
    const comps = pFinal.mainEvents.filter((e) => e.typ === 'MSG' && e.target?.sessionId === mainId);
    assert.equal(comps.length, 1, `overlapping routers must create completion MSG exactly once, got ${comps.length}`);
  });

  // 5) Process end right after completion write before first attempt -> next tick sends completion MSG once (W9)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1115);
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, projectName, routes, mainStateDir, projFile, proj } = ctx;
    const atIso = new Date(clock.t).toISOString();

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'CONFIRMED',
    });
    await markPostSwitchEventStates(projFile, { mwState: 'CONFIRMED', takeoverState: 'CONFIRMED', atIso });

    const crashRes = await spawnChildScript(CRASH_AFTER_COMPLETION_WRITE_SCRIPT, {
      WSR_CLI_URL: CLI_URL,
      WSR_STATE_URL: STATE_URL,
      WSR_HOME: ws.mainHome,
      WSR_ROOT: ws.root,
      WSR_OWN_ID: succId,
      WSR_MAIN_ID: mainId,
      WSR_HANDOFF_ID: handoffId,
      WSR_NOW: String(clock.t),
      WSR_ARGV: JSON.stringify(['tick']),
    });
    assert.equal(crashRes.code, 9, `expected crash exit 9 after completion write, got ${crashRes.code}; stdout=${crashRes.stdout} stderr=${crashRes.stderr}`);

    const pCrashed = await readJson(projFile);
    assert.ok(pCrashed.handoffs.find((x) => x.handoffId === handoffId)?.completedAt);
    const plannedComp = pCrashed.mainEvents.find((e) => e.typ === 'MSG' && e.target?.sessionId === mainId);
    assert.ok(plannedComp);
    assert.equal(plannedComp.state, 'PLANNED');
    assert.equal(plannedComp.attempts.length, 0);

    // Next tick sends completion MSG once
    const eTick1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 500 });
    assertStateInTemp(ws.mainHome, ['tick'], eTick1.deps);
    await runCli(['tick'], eTick1.deps);
    const compPosts = eTick1.posts().filter((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'MSG');
    assert.equal(compPosts.length, 1, 'next tick must send planned completion MSG once');
    assert.equal(extractMessageText(compPosts[0].body.text), expectedA10CompletionText({ projectName, handoffId }));

    // Second tick sends 0 more
    const eTick2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 520 });
    await runCli(['tick'], eTick2.deps);
    assert.equal(eTick2.posts().length, 0);
  });
});

test('main handoff S11c: W6 archive check timing, ARCHIVED, NOT_ARCHIVED, UNCHECKABLE, never NOT_RELEASED [stage-2]', { timeout: CASE_MS }, async () => {
  async function setupCompletedMainHandoff(ws, { clock, handoffId }) {
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, projectName, routes, mainStateDir, projFile, proj } = ctx;
    const atIso = new Date(clock.t).toISOString();
    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'CONFIRMED',
    });
    await markPostSwitchEventStates(projFile, { mwState: 'CONFIRMED', takeoverState: 'CONFIRMED', atIso });
    const p = await readJson(projFile);
    const h = p.handoffs.find((x) => x.handoffId === handoffId);
    h.completedAt = atIso;
    delete h.predecessorRelease;
    await writeJson(projFile, p);
    return { ...ctx, id8: handoffId.slice(0, 8).toLowerCase(), m1_8: mainId.slice(0, 8).toLowerCase() };
  }

  // 1) Before completedAt + 10 min -> 0 HTTP; at +10 min with evidence & M1 absent -> ARCHIVED, 1 line in S, 0 in M1
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1121);
    const { mainId, succId, childAId, projectName, routes: baseRoutes, projFile, id8, m1_8 } = await setupCompletedMainHandoff(ws, { clock, handoffId });
    await writeLocalArchiveEvidence(ws.mainHome, mainId, new Date(T0 + 2 * MIN).toISOString());

    const routesNoM1 = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: succId, title: `${projectName} main`, access: 'owner', status: 'idle', computerId: COMP_MAIN },
            { sessionId: childAId, title: 'SeatA', access: 'owner', status: 'idle', computerId: COMP_CHILD },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };

    // At +9 min (< 10 min): 0 HTTP
    clock.t = T0 + 9 * MIN;
    const eEarly = makeEnv(ws.mainHome, { routes: routesNoM1, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.mainHome, ['tick'], eEarly.deps);
    await runCli(['tick'], eEarly.deps);
    assert.equal(eEarly.calls.length, 0, 'W6 must make 0 HTTP before completedAt + 10 min');

    // At +10 min: W6 checks -> ARCHIVED
    clock.t = T0 + 10 * MIN;
    const eCheck = makeEnv(ws.mainHome, { routes: routesNoM1, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 });
    await runCli(['tick'], eCheck.deps);
    const hAfter = (await readJson(projFile)).handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(hAfter.archive?.status, 'ARCHIVED', `expected ARCHIVED, got ${JSON.stringify(hAfter.archive)}`);

    // M1 gets 0 archive lines; S gets exact line once
    const eM1 = makeEnv(ws.mainHome, { routes: routesNoM1, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    await runCli(['status'], eM1.deps);
    assert.equal(eM1.out.some((l) => l.includes(`handoff ${id8}: predecessor`)), false, 'M1 must not receive archive hint');

    const eS1 = makeEnv(ws.mainHome, { routes: routesNoM1, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 350 });
    await runCli(['status'], eS1.deps);
    const expectedLine = `handoff ${id8}: predecessor ${m1_8} archived`;
    assert.equal(eS1.out.filter((l) => l === expectedLine).length, 1, `S must get "${expectedLine}" once, got ${JSON.stringify(eS1.out)}`);

    const eS2 = makeEnv(ws.mainHome, { routes: routesNoM1, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 360 });
    await runCli(['status'], eS2.deps);
    assert.equal(eS2.out.some((l) => l.includes(`handoff ${id8}: predecessor`)), false, 'S must not receive archive hint twice');
  });

  // 2) M1 stays in home list -> NOT_ARCHIVED from first check + 60 min (never NOT_RELEASED)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1122);
    const { mainId, succId, routes, projFile, id8 } = await setupCompletedMainHandoff(ws, { clock, handoffId });

    // First check at +10 min -> OPEN (not final yet)
    clock.t = T0 + 10 * MIN;
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    await runCli(['tick'], e1.deps);
    const h1 = (await readJson(projFile)).handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(h1.archive?.status, 'OPEN', `first check with M1 in home list must stay OPEN, got ${JSON.stringify(h1.archive)}`);

    // At first check + 60 min (= T0 + 70 min) -> NOT_ARCHIVED
    clock.t = T0 + 70 * MIN;
    const e2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 });
    await runCli(['tick'], e2.deps);
    const h2 = (await readJson(projFile)).handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(h2.archive?.status, 'NOT_ARCHIVED');
    assert.notEqual(h2.archive?.status, 'NOT_RELEASED');

    const eS = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 340 });
    await runCli(['status'], eS.deps);
    assert.equal(
      eS.out.filter((l) => l === `handoff ${id8}: predecessor ${mainId} is not archived; ask the user to archive it in the Factory app`).length,
      1,
      `expected NOT_ARCHIVED hint in S, got ${JSON.stringify(eS.out)}`,
    );
  });

  // 3) Incomplete home list -> UNCHECKABLE after 60 min from first check (never NOT_RELEASED)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1123);
    const { mainId, succId, routes: baseRoutes, projFile, id8 } = await setupCompletedMainHandoff(ws, { clock, handoffId });
    const incompleteRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [], pagination: { hasMore: true, nextCursor: null } },
      },
    };

    clock.t = T0 + 10 * MIN;
    await runCli(['tick'], makeEnv(ws.mainHome, { routes: incompleteRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 }).deps);
    clock.t = T0 + 70 * MIN;
    await runCli(['tick'], makeEnv(ws.mainHome, { routes: incompleteRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 320 }).deps);
    const h = (await readJson(projFile)).handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(h.archive?.status, 'UNCHECKABLE');
    assert.notEqual(h.archive?.status, 'NOT_RELEASED');

    const eS = makeEnv(ws.mainHome, { routes: incompleteRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 340 });
    await runCli(['status'], eS.deps);
    assert.equal(
      eS.out.filter((l) => l === `handoff ${id8}: predecessor ${mainId} could not be checked; ask the user to check it in the Factory app`).length,
      1,
      `expected UNCHECKABLE hint in S, got ${JSON.stringify(eS.out)}`,
    );
  });
});

test('main handoff S11d: W6 project close with open archive check sets UNCHECKABLE without predecessorRelease [stage-2]', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const handoffId = uid(1131);
    const ctx = await setupProjectWithTwoSeats(ws, { clock, releaseSecond: true });
    const { mainId, succId, childAId, routes, mainStateDir, projFile, proj, seatA } = ctx;
    const atIso = new Date(clock.t).toISOString();

    await switchByHand({
      stateDir: mainStateDir, projectId: proj.projectId, successorId: succId,
      handoffId, at: atIso, status: 'CONFIRMED',
    });
    await markPostSwitchEventStates(projFile, { mwState: 'CONFIRMED', takeoverState: 'CONFIRMED', atIso });

    // Release seatA so project can close cleanly via wsr project close
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 300 });
    await runCli(['team', 'release', seatA.name], eRel.deps);
    const relPost = eRel.posts().find((p) => p.path === msgsPath(childAId) && headerOf(p.body.text)?.typ === 'RELEASE');
    assert.ok(relPost);
    // Mark RELEASE CONFIRMED & seatA RELEASED directly (childA still points to M1 in this hand-written switch)
    const pPrep = await readJson(projFile);
    const sA = pPrep.slots.find((s) => s.roleId === seatA.roleId);
    sA.state = 'RELEASED';
    for (const ev of sA.events) {
      if (!ev.endState) { ev.state = 'DONE'; ev.endState = 'CONFIRMED'; }
    }
    const h = pPrep.handoffs.find((x) => x.handoffId === handoffId);
    h.completedAt = atIso;
    h.archive = { status: 'OPEN', since: atIso, at: atIso, reported: false };
    delete h.predecessorRelease;
    await writeJson(projFile, pPrep);

    const eClose = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 350 });
    assertStateInTemp(ws.mainHome, ['project', 'close'], eClose.deps);
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK, JSON.stringify(eClose.err));

    const pClosed = await readJson(projFile);
    assert.equal(pClosed.status, 'CLOSED');
    const hClosed = pClosed.handoffs.find((x) => x.handoffId === handoffId);
    assert.equal(hClosed.archive?.status, 'UNCHECKABLE', `finalizeArchiveOnClose must set UNCHECKABLE without predecessorRelease, got ${JSON.stringify(hClosed.archive)}`);
    assert.notEqual(hClosed.archive?.status, 'NOT_RELEASED');
  });
});
