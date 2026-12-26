import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, acquireLock, withState } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply } from '../workstream-router/bin/delivery.mjs';
import { hasLocalArchiveEvidence } from '../workstream-router/bin/project.mjs';
import { processDueSlots } from '../workstream-router/bin/team.mjs';
import { runInProcess, spawnChildSync, startChild } from '../test-helpers/tick-driver.mjs';
import { fixedPrefixUid as uid, msgsPath } from '../test-helpers/session-api.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for a tick that finds the main of an open project archived. Only the tick on the
// host that holds the project checks. The first sign is local: the settings file of the main
// session carries archivedAt. Only then, at most once per check interval, the tick makes one full
// read of the workstream home list; it never reads the main session itself (a read with
// computerId can wake an ended session). A sure answer closes the project: every ACTIVE seat gets
// exactly one RELEASE. Every unclear answer leaves the project as it is.
// Single-process ticks run in-process through runCli with a fixed clock, a fake REST, and
// captured stdout/stderr/console/warning streams; lock, kill, and concurrency cases use
// spawnTick/startTick in their own child process.
const IS_WIN = process.platform === 'win32';
const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;
const T0 = Date.parse('2026-05-01T12:00:00.000Z');
const NOW = T0 + 5 * MIN;
const CASE_MS = 60000;
const ARCHIVED_AT = '2026-05-01T12:03:00.000Z';

const live = new Set();

// Starts one `wsr tick` process.
function startTick(root, home, { now = NOW, routes = {}, uuidStart = 900, budgetMs, restTimeoutMs, noKey = false, perfClock = false } = {}) {
  return startChild(root, home, ['tick'], {
    live, now, routes, uuidStart, budgetMs, restTimeoutMs, noKey, perfClock,
  });
}

const spawnTick = (root, home, o = {}) => startTick(root, home, o).done;

function tick(_root, home, {
  now = NOW, routes = {}, uuidStart = 900, budgetMs, restTimeoutMs, noKey = false, perfClock = false,
} = {}) {
  return runInProcess(home, ['tick'], {
    now, routes, uuidStart, budgetMs, restTimeoutMs, noKey, perfClock,
  });
}
const show = (r) => JSON.stringify({ code: r.code, signal: r.signal, result: r.result, stdout: r.stdout.slice(0, 400), stderr: r.stderr.slice(0, 400), calls: r.calls.map((c) => `${c.method} ${c.path}${c.query}`) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, what, ms = 20000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(20);
  }
}

function hardKill(child) {
  if (IS_WIN) {
    const r = spawnSync('taskkill', ['/F', '/PID', String(child.pid)], { windowsHide: true, timeout: 10000 });
    assert.equal(r.status, 0, 'taskkill /F failed');
  } else {
    child.kill('SIGKILL');
  }
}

async function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-arch-'));
  try {
    await fn(root);
  } finally {
    for (const c of live) { try { c.kill('SIGKILL'); } catch {} }
    await sleep(50);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const newHome = (root, name = 'a') => {
  const home = path.join(root, name);
  fs.mkdirSync(home, { recursive: true });
  return home;
};


const stateDirOf = (home) => path.join(home, STATE_DIR_NAME);
const projectFile = (home, pid) => path.join(stateDirOf(home), 'projects', `${pid}.json`);
const readProject = (home, pid) => JSON.parse(fs.readFileSync(projectFile(home, pid), 'utf8'));
const writeProject = (home, p) => fs.writeFileSync(projectFile(home, p.projectId), JSON.stringify(p, null, 2) + '\n');
// Project contents without the field a check stamps, to compare before and after.
const withoutStamp = (p) => { const { mainCheckAt: _a, ...rest } = p; return rest; };

// The session folders of the agent program in a test home; each holds <id>.settings.json files.
const sessionsDir = (home) => path.join(home, '.' + 'factory', 'sessions');
function writeSettings(home, id, settings, { folder = '-tmp-proj', name } = {}) {
  const dir = path.join(sessionsDir(home), folder);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name ?? `${id}.settings.json`);
  fs.writeFileSync(file, typeof settings === 'string' ? settings : JSON.stringify(settings, null, 2));
  return file;
}
const archiveMain = (home, id = MAIN, opts) => writeSettings(home, id,
  { model: 'm', tags: [{ name: 'root' }], archivedAt: ARCHIVED_AT }, opts);
const unarchive = (file) => {
  const { archivedAt: _a, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify(rest, null, 2));
};

function assertSilent(r) {
  assert.equal(r.stdout, '', `tick wrote to stdout: ${show(r)}`);
  assert.equal(r.stderr, '', `tick wrote to stderr: ${show(r)}`);
}

function fakeFetch(routes, calls, onFetch) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, path: u.pathname, query: u.search, body };
    calls.push(rec);
    await onFetch?.(rec);
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[`${method} ${u.pathname}`] ?? routes['*'];
    if (!handler) return { ok: false, status: 404, text: async () => '{"error":"unhandled"}' };
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200, raw = JSON.stringify(spec.json ?? {});
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
}

// In-process command of today, used for the setup and for commands by hand.
async function cli(home, argv, {
  now = T0, routes = {}, ownId, uuidStart = 100, onFetch, afterRename, runner = runCli, extraDeps = {}, noKey = false,
} = {}) {
  const calls = [], out = [], err = [];
  let seq = uuidStart;
  const bin = IS_WIN ? 'C:\\fake-bin' : '/fake-bin';
  const prog = path.join(bin, IS_WIN ? 'droid.exe' : 'droid');
  const baseFs = {
    ...fsp,
    stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
    access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
    ...(afterRename ? { rename: async (a, b) => { await fsp.rename(a, b); await afterRename(b); } } : {}),
  };
  const { fs: extraFs, env: extraEnv, ...restExtra } = extraDeps;
  const fsDeps = extraFs ? { ...baseFs, ...extraFs } : baseFs;
  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
    fs: fsDeps, platform: process.platform,
    env: {
      ...(noKey ? {} : { FACTORY_API_KEY: FAKE_KEY }),
      PATH: bin,
      ...(ownId ? { FACTORY_SESSION_ID: ownId } : {}),
      ...(extraEnv ?? {}),
    },
    fetch: fakeFetch(routes, calls, onFetch),
    execFile: async () => ({ stdout: 'Usage: droid exec [options]\n\nAvailable Models:\n  model-a   Model A\n  model-b   Model B\n', stderr: '' }),
    sleep: async () => {},
    now: () => new Date(now), randomUUID: () => uid(++seq),
    out: (l) => out.push(l), err: (l) => err.push(l),
    ...restExtra,
  };
  const code = await runner(argv, deps);
  return { code, out, err, calls };
}

const MAIN = uid(1);
const childOf = (n) => uid(10 + n);
const detailPath = (id) => `/api/v0/sessions/${id}`;
const HOME_PATH = '/api/v0/sessions/workstreams/home';
const stampAt = (t) => new Date(t).toISOString();
const FUTURE_MODEL_AT = stampAt(T0 + 30 * 24 * 60 * MIN);

// Fixtures stay neutral for seat restart and main notices: MODEL gets a future modelAt and
// UNCLEAR/STARTING get noticeAt, because the archived-main tests below are not about restarting a
// seat left in MODEL (separate tests at the end cover that interaction).
function seat(n, state) {
  const bound = state !== 'UNCLEAR' && state !== 'DRAFT';
  return {
    roleId: uid(500 + n), name: `Child-${n}`, source: { kind: 'existing', id: childOf(n) },
    sessionId: bound ? childOf(n) : null, hostComputerId: bound ? 'comp-b' : null,
    models: { orchestrator: null, agent: null }, state,
    ...(state === 'MODEL' ? { modelAt: FUTURE_MODEL_AT } : {}),
    ...(state === 'UNCLEAR' || state === 'STARTING' ? { noticeAt: stampAt(T0) } : {}),
    workText: 'task', events: [],
  };
}

function markClosing(home, pid, extra = {}) {
  const next = {
    ...readProject(home, pid),
    closing: { reason: 'MAIN_ARCHIVED', mainSessionId: MAIN, at: stampAt(T0 + 2 * MIN) },
    mainCheckAt: stampAt(T0 + 2 * MIN),
    ...extra,
  };
  writeProject(home, next);
  return next;
}

function modelCheckRoutes(sessionId, model) {
  let checkBody = null;
  return {
    [`PATCH ${detailPath(sessionId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(sessionId)}`]: (rec) => {
      if (/^\[wsr\/1 CHECK /.test(rec.body?.text ?? '')) checkBody = rec.body.text;
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(sessionId)}`]: () => ({
      status: 200,
      json: {
        messages: checkBody
          ? [{ role: 'user', seq: 1, text: checkBody }, { role: 'assistant', seq: 2, modelId: model, text: 'ok' }]
          : [],
        pagination: { hasMore: false, nextCursor: null },
      },
    }),
  };
}

// A project started with today's `start` on host comp-a, then given the seats.
async function setupProject(home, states, { mainId = MAIN, title = 'ArchProj' } = {}) {
  const st = await cli(home, ['start'], {
    ownId: mainId,
    routes: {
      [`GET ${HOME_PATH}`]: {
        status: 200,
        json: { workstreams: [{ sessionId: mainId, title, status: 'running', access: 'owner' }], pagination: { hasMore: false, nextCursor: null } },
      },
      [`GET ${detailPath(mainId)}`]: { status: 200, json: { sessionId: mainId, title, status: 'running', computerId: 'comp-a' } },
      'GET /api/v0/computers': { status: 200, json: { computers: [{ id: 'comp-a', name: 'Host A' }] } },
    },
  });
  assert.equal(st.code, EXIT.OK, JSON.stringify(st.err));
  const dir = path.join(stateDirOf(home), 'projects');
  const file = fs.readdirSync(dir).find((f) => f.endsWith('.json'));
  const p = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  p.slots = states.map((s, i) => seat(i + 1, s));
  writeProject(home, p);
  return p;
}

// A second project in the same state folder, copied from the first one.
function addProject(home, base, { projectId, mainId, ...fields }) {
  const p = { ...JSON.parse(JSON.stringify(base)), projectId, main: { roleId: uid(700), sessionId: mainId }, slots: [], ...fields };
  writeProject(home, p);
  return p;
}

// The live form of the home list: entries carry sessionId, title, status, access and a few more fields.
const entry = (id) => ({ sessionId: id, title: 'Other', status: 'idle', access: 'owner', attention: null,
  needsActionCount: 0, preview: '', createdAt: '2026-05-01T11:00:00.000Z', updatedAt: '2026-05-01T11:00:00.000Z' });
const homeList = (...ids) => ({ status: 200, json: { workstreams: ids.map(entry), pagination: { hasMore: false, nextCursor: null } } });

// Main archived: its settings file says so (written by the test) and the home list does not hold it.
function archivedRoutes(children, extra = {}) {
  return {
    [`GET ${HOME_PATH}`]: homeList(uid(99)),
    ...Object.fromEntries(children.map((c) => [`POST ${msgsPath(c)}`, { status: 200, json: { ok: true } }])),
    ...extra,
  };
}

const homeCalls = (r) => r.calls.filter((c) => c.method === 'GET' && c.path === HOME_PATH);
const releasePosts = (r, childId) => r.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(childId) && /^\[wsr\/1 RELEASE /.test(c.first ?? ''));
const workPosts = (r) => r.calls.filter((c) => c.method === 'POST' && /^\[wsr\/1 WORK /.test(c.first ?? ''));
const posts = (r) => r.calls.filter((c) => c.method !== 'GET');
// A RELEASE may be posted again as a retry of the same event; a second RELEASE is a new event id.
const releaseIds = (runs, childId) => new Set(runs.flatMap((r) => releasePosts(r, childId))
  .map((c) => /^\[wsr\/1 RELEASE e=(\S+) /.exec(c.first)[1].toLowerCase()));
const releaseCount = (p) => p.slots.flatMap((s) => s.events).filter((e) => e.typ === 'RELEASE').length;

// The check never reads the session of the main and never names a computer: a session read with
// computerId can wake an ended session.
function assertNoWake(...runs) {
  for (const r of runs) {
    const bad = r.calls.filter((c) => /computerId/i.test(c.query ?? '') || c.path === detailPath(MAIN));
    assert.deepEqual(bad, [], `a REST call read the main or named a computer: ${show(r)}`);
  }
}

const seatOf = (p, n) => p.slots.find((s) => s.roleId === uid(500 + n));

test('archived main: the next tick on the main host closes the project, each ACTIVE seat gets exactly one RELEASE, other seats as specified; a tick after the check interval adds nothing', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'ACTIVE', 'MODEL', 'UNCLEAR', 'ASSIGNING', 'RELEASED', 'MODEL_FAILED']);
    archiveMain(a);
    const routes = archivedRoutes([childOf(1), childOf(2)]);
    const r1 = await tick(root, a, { routes });
    assertSilent(r1);
    assert.equal(r1.code, EXIT.OK, show(r1));
    assert.equal(homeCalls(r1).length, 1, `expected one full home read: ${show(r1)}`);
    assertNoWake(r1);
    assert.equal(releasePosts(r1, childOf(1)).length, 1, show(r1));
    assert.equal(releasePosts(r1, childOf(2)).length, 1, show(r1));
    assert.equal(posts(r1).length, 2, `only the two RELEASE may be posted: ${show(r1)}`);
    const p1 = readProject(a, p0.projectId);
    assert.equal(p1.closing?.reason, 'MAIN_ARCHIVED', JSON.stringify(p1.closing));
    assert.equal(p1.closing?.mainSessionId, MAIN);
    assert.notEqual(p1.status, 'CLOSED', 'open ASSIGNING and RELEASING seats keep the project from closing yet');
    for (const n of [1, 2]) {
      assert.equal(seatOf(p1, n).state, 'RELEASING');
      assert.equal(seatOf(p1, n).events.filter((e) => e.typ === 'RELEASE').length, 1);
    }
    assert.equal(seatOf(p1, 3).state, 'DISCARDED');
    assert.equal(seatOf(p1, 7).state, 'DISCARDED');
    assert.deepEqual(seatOf(p1, 4), seatOf(p0, 4));
    assert.deepEqual(seatOf(p1, 5), seatOf(p0, 5));
    assert.deepEqual(seatOf(p1, 6), seatOf(p0, 6));
    const r2 = await tick(root, a, { now: NOW + 11 * MIN, routes });
    assertSilent(r2);
    assert.equal(homeCalls(r2).length, 0, `a closing project is not checked again: ${show(r2)}`);
    assert.equal(posts(r2).length, releasePosts(r2, childOf(1)).length + releasePosts(r2, childOf(2)).length, `second tick posted something else: ${show(r2)}`);
    for (const c of [childOf(1), childOf(2)]) assert.equal(releaseIds([r1, r2], c).size, 1, `second RELEASE event: ${show(r2)}`);
    assert.equal(releaseCount(readProject(a, p0.projectId)), 2);
  });
});

test('archived main: once the RELEASE has ended the project is CLOSED with closedReason MAIN_ARCHIVED, without a further check', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'UNCLEAR']);
    archiveMain(a);
    const r1 = await tick(root, a, { routes: archivedRoutes([childOf(1)]) });
    assert.equal(releasePosts(r1, childOf(1)).length, 1, show(r1));
    const rel = readProject(a, p0.projectId).slots[0].events.find((e) => e.typ === 'RELEASE');
    assert.ok(rel?.deadlineAt, 'RELEASE has no deadline');
    const r2 = await tick(root, a, {
      now: Date.parse(rel.deadlineAt) + 120,
      routes: { [`GET ${msgsPath(childOf(1))}`]: { status: 403, json: {} }, [`GET ${HOME_PATH}`]: homeList(uid(99)) },
    });
    assertSilent(r2);
    assert.equal(homeCalls(r2).length, 0, show(r2));
    assert.equal(posts(r2).length, 0, show(r2));
    const p2 = readProject(a, p0.projectId);
    assert.equal(p2.slots[0].state, 'RELEASED');
    assert.equal(p2.slots[1].state, 'UNCLEAR', 'an UNCLEAR seat stays as it is and does not block the close');
    assert.equal(p2.status, 'CLOSED', JSON.stringify({ status: p2.status, closing: p2.closing }));
    assert.equal(p2.closedReason, 'MAIN_ARCHIVED');
  });
});

// Unclear local evidence: the check reads only the settings file, makes no REST call and writes
// nothing, so the tick leaves the same state as any other command.
const UNCLEAR_LOCAL = [
  ['no settings file', () => {}],
  ['settings without archivedAt (running main)', (h) => writeSettings(h, MAIN, { model: 'm', tags: [] })],
  ['archivedAt null', (h) => writeSettings(h, MAIN, { archivedAt: null })],
  ['archivedAt empty', (h) => writeSettings(h, MAIN, { archivedAt: '  ' })],
  ['archivedAt a number', (h) => writeSettings(h, MAIN, { archivedAt: 1714564800000 })],
  ['archivedAt not a time', (h) => writeSettings(h, MAIN, { archivedAt: 'yesterday' })],
  ['archivedAt nested', (h) => writeSettings(h, MAIN, { sessionSettings: { archivedAt: ARCHIVED_AT } })],
  ['settings not JSON', (h) => writeSettings(h, MAIN, '{"archivedAt": "2026-05-01T12:03:00.000Z"')],
  ['settings a JSON array', (h) => writeSettings(h, MAIN, '["archivedAt"]')],
  ['only a backup file', (h) => writeSettings(h, MAIN, { archivedAt: ARCHIVED_AT }, { name: `${MAIN}.settings.json.bak` })],
  ['settings of another session only', (h) => writeSettings(h, uid(77), { archivedAt: ARCHIVED_AT })],
  ['two settings files in two folders', (h) => { archiveMain(h); archiveMain(h, MAIN, { folder: '-tmp-other' }); }],
];

for (const [name, prepare] of UNCLEAR_LOCAL) {
  test(`unclear local evidence (${name}): no REST call, the project is not written`, { timeout: CASE_MS }, async () => {
    await withRoot(async (root) => {
      const a = newHome(root);
      const p0 = await setupProject(a, ['ACTIVE', 'MODEL']);
      prepare(a);
      const r = await tick(root, a, { routes: archivedRoutes([childOf(1)]) });
      assertSilent(r);
      assert.equal(r.code, EXIT.OK, show(r));
      assert.deepEqual(r.calls, [], `unclear local evidence led to a REST call: ${show(r)}`);
      assert.equal(r.result?.writes, 0, `unclear local evidence led to a write: ${show(r)}`);
      assert.deepEqual(readProject(a, p0.projectId), p0, 'unclear evidence changed the project');
    });
  });
}

// Unclear home list: the settings file says archived, the one full home read is not sure.
const UNCLEAR_HOME = [
  ['home list holds the main', homeList(uid(99), MAIN)],
  ['home list holds the main in upper case', homeList(MAIN.toUpperCase())],
  ['home list incomplete (hasMore without cursor)', { status: 200, json: { workstreams: [], pagination: { hasMore: true, nextCursor: null } } }],
  ['home list malformed', { status: 200, json: { items: [] } }],
  ['home entry without sessionId', { status: 200, json: { workstreams: [{ id: MAIN, title: 'x' }], pagination: { hasMore: false, nextCursor: null } } }],
  ['home entry with a sessionId that is no id', { status: 200, json: { workstreams: [{ ...entry(uid(99)), sessionId: 'main' }], pagination: { hasMore: false, nextCursor: null } } }],
  ['home list 500', { status: 500, json: {} }],
  ['home list 429', { status: 429, json: {} }],
  ['home list 403', { status: 403, json: {} }],
  ['home list timeout', { hang: true }, { restTimeoutMs: 400 }],
];

for (const [name, spec, opts = {}] of UNCLEAR_HOME) {
  test(`unclear home list (${name}): one home read, nothing else happens`, { timeout: CASE_MS }, async () => {
    await withRoot(async (root) => {
      const a = newHome(root);
      const p0 = await setupProject(a, ['ACTIVE', 'MODEL']);
      archiveMain(a);
      const r = await tick(root, a, { routes: archivedRoutes([childOf(1)], { [`GET ${HOME_PATH}`]: spec }), ...opts });
      assertSilent(r);
      assert.equal(homeCalls(r).length, 1, `expected one home read: ${show(r)}`);
      assertNoWake(r);
      assert.equal(posts(r).length, 0, `unclear answer led to a write call: ${show(r)}`);
      assert.deepEqual(withoutStamp(readProject(a, p0.projectId)), withoutStamp(p0), 'unclear answer changed the project');
    });
  });
}

test('throttle: after a check the main is not checked again within 10 minutes, then once more', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const routes = { [`GET ${HOME_PATH}`]: homeList(MAIN) };
    const r1 = await tick(root, a, { routes });
    assert.equal(homeCalls(r1).length, 1, show(r1));
    const r2 = await tick(root, a, { now: NOW + 5 * MIN, routes });
    assert.equal(r2.calls.length, 0, `checked again within the interval: ${show(r2)}`);
    const r3 = await tick(root, a, { now: NOW + 9 * MIN, routes });
    assert.equal(r3.calls.length, 0, `checked again within the interval: ${show(r3)}`);
    const r4 = await tick(root, a, { now: NOW + 11 * MIN, routes });
    assert.equal(homeCalls(r4).length, 1, `not checked after the interval: ${show(r4)}`);
    assertNoWake(r1, r4);
  });
});

test('clock jump: a check stamp far in the future counts as due, one a few minutes ahead does not', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    writeProject(a, { ...readProject(a, p0.projectId), mainCheckAt: stampAt(NOW + 5 * MIN) });
    const r1 = await tick(root, a, { routes: archivedRoutes([childOf(1)]) });
    assert.equal(r1.calls.length, 0, `a stamp 5 min ahead is within the interval: ${show(r1)}`);
    writeProject(a, { ...readProject(a, p0.projectId), mainCheckAt: stampAt(NOW + 365 * 24 * 60 * MIN) });
    const r2 = await tick(root, a, { routes: archivedRoutes([childOf(1)]) });
    assert.equal(releasePosts(r2, childOf(1)).length, 1, `a stamp a year ahead kept the check from running: ${show(r2)}`);
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED');
  });
});

test('only the host that holds the project checks: a project whose stateHost is another computer is not checked; an invalid main id is not asked for; a closed project is not checked', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    archiveMain(a, uid(2));
    archiveMain(a, uid(3));
    const foreign = addProject(a, p0, { projectId: uid(801), mainId: uid(2), stateHost: 'comp-z', slots: [seat(8, 'ACTIVE')] });
    const broken = addProject(a, p0, { projectId: uid(802), mainId: 'not-a-session' });
    const closed = addProject(a, p0, { projectId: uid(803), mainId: uid(3), status: 'CLOSED', closedAt: new Date(T0).toISOString() });
    const r = await tick(root, a, { routes: archivedRoutes([childOf(1), childOf(8)]) });
    assertSilent(r);
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED', `the own project was not closed: ${show(r)}`);
    assert.equal(homeCalls(r).length, 1, `only the own project may be checked: ${show(r)}`);
    assert.equal(r.calls.filter((c) => c.path.includes('not-a-session')).length, 0);
    assert.equal(releasePosts(r, childOf(8)).length, 0, 'released a seat of a project held for another host');
    assert.deepEqual(readProject(a, foreign.projectId), foreign);
    assert.deepEqual(readProject(a, broken.projectId), broken);
    assert.deepEqual(readProject(a, closed.projectId), closed);
  });
});

test('the main changes while the check runs: the decision is bound to the checked main, nothing is closed', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    archiveMain(a, uid(5));
    const routes = archivedRoutes([childOf(1)], { [`GET ${HOME_PATH}`]: { ...homeList(uid(99)), delay: 1500 } });
    const run = startTick(root, a, { routes });
    await waitFor(() => run.calls().some((c) => c.path === HOME_PATH), 'the home read');
    const cur = readProject(a, p0.projectId);
    writeProject(a, { ...cur, main: { ...cur.main, sessionId: uid(5) } });
    const r = await run.done;
    assertSilent(r);
    assert.equal(posts(r).length, 0, `released after the main changed: ${show(r)}`);
    const p1 = readProject(a, p0.projectId);
    assert.equal(p1.closing, undefined);
    assert.equal(p1.slots[0].state, 'ACTIVE');
  });
});

test('the main is restored while the check runs: the settings file is read again before the decision, nothing is closed', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    const file = archiveMain(a);
    const routes = archivedRoutes([childOf(1)], { [`GET ${HOME_PATH}`]: { ...homeList(uid(99)), delay: 1500 } });
    const run = startTick(root, a, { routes });
    await waitFor(() => run.calls().some((c) => c.path === HOME_PATH), 'the home read');
    unarchive(file);
    const r = await run.done;
    assertSilent(r);
    assert.equal(homeCalls(r).length, 1, show(r));
    assert.equal(posts(r).length, 0, `released after the main was restored: ${show(r)}`);
    assert.deepEqual(withoutStamp(readProject(a, p0.projectId)), withoutStamp(p0));
  });
});

test('budget spent before the check: no home read, nothing closed; the next due check closes', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const r1 = await tick(root, a, { routes: archivedRoutes([childOf(1)]), budgetMs: 0 });
    assertSilent(r1);
    assert.equal(homeCalls(r1).length, 0, `home read after the budget: ${show(r1)}`);
    assert.equal(posts(r1).length, 0);
    assert.equal(readProject(a, p0.projectId).closing, undefined);
    const r2 = await tick(root, a, { now: NOW + 11 * MIN, routes: archivedRoutes([childOf(1)]) });
    assert.equal(releasePosts(r2, childOf(1)).length, 1, show(r2));
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED');
  });
});

test('three ACTIVE seats whose RELEASE hangs: the budget is checked before each RELEASE, the rest goes out with the next tick, one RELEASE per seat', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'ACTIVE', 'ACTIVE']);
    archiveMain(a);
    const hang = Object.fromEntries([1, 2, 3].map((n) => [`POST ${msgsPath(childOf(n))}`, { hang: true }]));
    const started = Date.now();
    const r1 = await tick(root, a, { routes: archivedRoutes([], hang), budgetMs: 500, restTimeoutMs: 1500, perfClock: true });
    const ms = Date.now() - started;
    assertSilent(r1);
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED', show(r1));
    assert.equal(posts(r1).length, 1, `a RELEASE was posted after the budget was spent: ${show(r1)}`);
    assert.ok(ms < 8000, `tick took ${ms} ms`);
    const r2 = await tick(root, a, { now: NOW + MIN, routes: archivedRoutes([childOf(1), childOf(2), childOf(3)]) });
    const all = [r1, r2];
    for (const n of [1, 2, 3]) {
      assert.equal(all.reduce((k, r) => k + releasePosts(r, childOf(n)).length, 0), 1, `RELEASE count for seat ${n}: ${all.map(show).join(' / ')}`);
      assert.equal(seatOf(readProject(a, p0.projectId), n).events.filter((e) => e.typ === 'RELEASE').length, 1);
    }
  });
});

test('tick killed during the RELEASE post: the next tick does not post a second RELEASE and does not check again', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const run = startTick(root, a, { routes: archivedRoutes([], { [`POST ${msgsPath(childOf(1))}`]: { hang: true } }) });
    await waitFor(() => run.calls().some((c) => c.method === 'POST'), 'the RELEASE post');
    hardKill(run.child);
    const r1 = await run.done;
    assert.equal(releasePosts(r1, childOf(1)).length, 1, show(r1));
    const p1 = readProject(a, p0.projectId);
    assert.equal(p1.closing?.reason, 'MAIN_ARCHIVED');
    assert.equal(p1.slots[0].state, 'RELEASING');
    const r2 = await spawnTick(root, a, { now: NOW + 11 * MIN, routes: archivedRoutes([childOf(1)]) });
    assertSilent(r2);
    assert.equal(releaseIds([r1, r2], childOf(1)).size, 1, `second RELEASE after the crash: ${show(r2)}`);
    assert.equal(homeCalls(r2).length, 0, show(r2));
    assert.equal(releaseCount(readProject(a, p0.projectId)), 1);
  });
});

test('tick killed during the home read: nothing is closed; the next due check closes with one RELEASE', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const run = startTick(root, a, { routes: archivedRoutes([childOf(1)], { [`GET ${HOME_PATH}`]: { hang: true } }) });
    await waitFor(() => run.calls().some((c) => c.path === HOME_PATH), 'the home read');
    hardKill(run.child);
    await run.done;
    assert.deepEqual(withoutStamp(readProject(a, p0.projectId)), withoutStamp(p0));
    const r2 = await spawnTick(root, a, { now: NOW + 11 * MIN, routes: archivedRoutes([childOf(1)]) });
    assert.equal(releasePosts(r2, childOf(1)).length, 1, show(r2));
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED');
  });
});

test('two ticks at the same time: one check, one RELEASE per ACTIVE seat in total', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'ACTIVE']);
    archiveMain(a);
    const routes = archivedRoutes([childOf(1), childOf(2)], { [`GET ${HOME_PATH}`]: { ...homeList(uid(99)), delay: 300 } });
    const [r1, r2] = await Promise.all([spawnTick(root, a, { routes }), spawnTick(root, a, { routes, uuidStart: 950 })]);
    const r3 = await spawnTick(root, a, { now: NOW + MIN, routes });
    const all = [r1, r2, r3];
    assertNoWake(...all);
    assert.equal(all.reduce((n, r) => n + homeCalls(r).length, 0), 1, all.map(show).join(' / '));
    for (const c of [childOf(1), childOf(2)]) {
      assert.equal(all.reduce((n, r) => n + releasePosts(r, c).length, 0), 1, `RELEASE count for ${c}: ${all.map(show).join(' / ')}`);
    }
    const p = readProject(a, p0.projectId);
    assert.equal(p.closing?.reason, 'MAIN_ARCHIVED');
    assert.equal(releaseCount(p), 2);
  });
});

test('other work due in the same tick: the check still runs and the ACTIVE seat gets one RELEASE, after any WORK that was due before', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ASSIGNING']);
    const s = seatOf(p0, 1);
    const ack = buildReply({ typ: 'ACK', ref: uid(600), from: childOf(1), target: MAIN });
    writeProject(a, { ...p0, slots: [{ ...s, events: [assignEvent(p0, s, uid(600))] }] });
    const rec = await cli(a, ['receive', ack], { now: NOW, ownId: MAIN });
    assert.equal(rec.code, EXIT.OK, JSON.stringify(rec));
    assert.equal(seatOf(readProject(a, p0.projectId), 1).state, 'ACTIVE', 'the ACK did not make the seat ACTIVE');
    archiveMain(a);
    const r = await tick(root, a, { now: NOW + MIN, routes: archivedRoutes([childOf(1)]) });
    assertSilent(r);
    assert.equal(homeCalls(r).length, 1, `the check was skipped while other work was due: ${show(r)}`);
    assert.equal(releasePosts(r, childOf(1)).length, 1, show(r));
    assert.ok(workPosts(r).length <= 1, show(r));
    const order = r.calls.filter((c) => c.method === 'POST').map((c) => /^\[wsr\/1 (\S+) /.exec(c.first)?.[1]);
    assert.equal(order.at(-1), 'RELEASE', `a post followed the RELEASE: ${show(r)}`);
    assert.equal(seatOf(readProject(a, p0.projectId), 1).state, 'RELEASING');
  });
});

// An ASSIGN that went out and waits for its ACK.
function assignEvent(p, s, eventId) {
  const at = new Date(T0).toISOString();
  const { header, body } = buildMessage({ typ: 'ASSIGN', eventId, projectId: p.projectId, from: MAIN,
    target: s.sessionId, roleId: s.roleId, name: p.name, text: `project=${p.name}` });
  return { eventId, typ: 'ASSIGN', kind: 'slot', target: { sessionId: s.sessionId, name: s.name }, header, body,
    createdAt: at, firstAttemptAt: at, deadlineAt: new Date(T0 + 60 * MIN).toISOString(),
    attempts: [{ k: 1, at, endpoint: 'messages', class: 'ok', status: 200, errno: null }],
    state: 'GESENDET', endState: null, log: [] };
}

test('ACK of an open ASSIGN after the close started: the seat that becomes ACTIVE gets exactly one RELEASE and no WORK, then the project closes', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'ASSIGNING']);
    const s2 = seatOf(p0, 2);
    writeProject(a, { ...p0, slots: [seatOf(p0, 1), { ...s2, events: [assignEvent(p0, s2, uid(600))] }] });
    archiveMain(a);
    const r1 = await tick(root, a, { routes: archivedRoutes([childOf(1), childOf(2)]) });
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED', show(r1));
    assert.equal(releasePosts(r1, childOf(2)).length, 0, 'a ASSIGNING seat keeps its open ASSIGN');
    const ack = buildReply({ typ: 'ACK', ref: uid(600), from: childOf(2), target: MAIN });
    const rec = await cli(a, ['receive', ack], { now: NOW + MIN, ownId: MAIN, routes: archivedRoutes([childOf(1), childOf(2)]) });
    assert.equal(rec.code, EXIT.OK, JSON.stringify(rec));
    assert.equal(workPosts(rec).length, 0, `WORK was sent: ${JSON.stringify(rec.calls)}`);
    const r2 = await tick(root, a, { now: NOW + 2 * MIN, routes: archivedRoutes([childOf(1), childOf(2)]) });
    const r3 = await tick(root, a, { now: NOW + 13 * MIN, routes: archivedRoutes([childOf(1), childOf(2)]) });
    const all = [r1, r2, r3];
    assert.equal(rec.calls.filter((c) => c.method === 'POST').length, 0, `receive posted: ${JSON.stringify(rec.calls)}`);
    assert.equal(releaseIds(all, childOf(2)).size, 1, all.map(show).join(' / '));
    assert.equal(all.reduce((k, r) => k + workPosts(r).length, 0), 0, `WORK was sent: ${all.map(show).join(' / ')}`);
    const p = readProject(a, p0.projectId);
    assert.equal(seatOf(p, 2).state, 'RELEASING');
    assert.equal(seatOf(p, 2).events.filter((e) => e.typ === 'RELEASE').length, 1);
  });
});

test('team release by hand before the tick: that seat keeps its one RELEASE, the other ACTIVE seat gets one', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'ACTIVE']);
    const hand = await cli(a, ['team', 'release', 'Child-1'], { now: NOW, ownId: MAIN, routes: { [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: {} } } });
    assert.equal(hand.code, EXIT.OK, JSON.stringify(hand.err));
    archiveMain(a);
    const r = await tick(root, a, { now: NOW + MIN, routes: archivedRoutes([childOf(1), childOf(2)]) });
    assertSilent(r);
    assert.equal(releasePosts(r, childOf(1)).length, 0, `second RELEASE for the seat released by hand: ${show(r)}`);
    assert.equal(releasePosts(r, childOf(2)).length, 1, show(r));
    const p = readProject(a, p0.projectId);
    assert.equal(p.closing?.reason, 'MAIN_ARCHIVED');
    assert.equal(seatOf(p, 1).events.filter((e) => e.typ === 'RELEASE').length, 1);
  });
});

test('commands by hand after the tick: team release, project close and team add are refused with CLOSING and post nothing', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'ACTIVE']);
    archiveMain(a);
    const r = await tick(root, a, { routes: archivedRoutes([childOf(1)], { [`POST ${msgsPath(childOf(2))}`]: { hang: true } }), budgetMs: 300, restTimeoutMs: 400, perfClock: true });
    const p1 = readProject(a, p0.projectId);
    assert.equal(p1.closing?.reason, 'MAIN_ARCHIVED', show(r));
    const routes = {
      ...archivedRoutes([childOf(1), childOf(2), uid(30)]),
      [`GET ${detailPath(uid(30))}`]: { status: 200, json: { sessionId: uid(30), computerId: 'comp-b' } },
    };
    const later = NOW + 30 * 1000;
    const textFile = path.join(root, 'work.txt');
    fs.writeFileSync(textFile, 'task');
    const rel = await cli(a, ['team', 'release', 'Child-2'], { now: later, ownId: MAIN, routes });
    const close = await cli(a, ['project', 'close'], { now: later, ownId: MAIN, routes });
    const add = await cli(a, ['team', 'add', '--existing', uid(30), '--model', 'unchanged', '--text-file', textFile], { now: later, ownId: MAIN, routes });
    for (const [what, x] of [['team release', rel], ['project close', close], ['team add', add]]) {
      assert.equal(x.code, EXIT.REJECTED, `${what}: ${JSON.stringify(x)}`);
      assert.ok(x.err.some((l) => l.startsWith('CLOSING')), `${what} not refused as closing: ${JSON.stringify(x.err)}`);
      assert.equal(x.calls.filter((c) => c.method === 'POST' && !/^\[wsr\/1 RELEASE /.test(c.body?.text ?? '')).length, 0, `${what} posted: ${JSON.stringify(x.calls)}`);
    }
    const p2 = readProject(a, p0.projectId);
    assert.equal(p2.slots.length, 2, 'team add added a seat to a closing project');
    assert.equal(seatOf(p2, 1).events.filter((e) => e.typ === 'RELEASE').length, 1);
  });
});

test('tick without API key and an archived main: exit 1, no REST call, project unchanged', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const r = await tick(root, a, { routes: archivedRoutes([childOf(1)]), noKey: true });
    assertSilent(r);
    assert.equal(r.code, EXIT.FAIL, show(r));
    assert.deepEqual(r.calls, []);
    assert.deepEqual(readProject(a, p0.projectId), p0);
  });
});

test('tick without API key and no local evidence: exit 0, no REST call, nothing written', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    writeSettings(a, MAIN, { model: 'm', tags: [] });
    const r = await tick(root, a, { routes: archivedRoutes([childOf(1)]), noKey: true });
    assertSilent(r);
    assert.equal(r.code, EXIT.OK, `a main check without local evidence needed the key: ${show(r)}`);
    assert.deepEqual(r.calls, []);
    assert.equal(r.result?.writes, 0, show(r));
    assert.deepEqual(readProject(a, p0.projectId), p0);
  });
});

test('template add racing the closing decision: refused in the second lock with CLOSING, no session created, DRAFT seat does not block close', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, []);
    let injected = false;
    const newChild = uid(30);
    const routes = {
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newChild, computerId: 'comp-a' } },
      ...modelCheckRoutes(newChild, 'model-a'),
    };
    const res = await cli(a, ['team', 'add', '--template', 'core-development-partner', '--model', 'model-a', '--agent-model', 'model-b'], {
      now: NOW,
      ownId: MAIN,
      routes,
      afterRename: (dest) => {
        if (injected || path.resolve(dest) !== path.resolve(projectFile(a, p0.projectId))) return;
        const cur = readProject(a, p0.projectId);
        if (cur.slots.some((s) => s.state === 'DRAFT')) {
          injected = true;
          markClosing(a, p0.projectId);
        }
      },
    });
    assert.equal(injected, true, 'afterRename hook did not observe the DRAFT seat write from the first lock');
    assert.equal(res.code, EXIT.REJECTED, `template add racing closing must exit 7: ${JSON.stringify(res)}`);
    assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `template add must fail with CLOSING in the second lock: ${JSON.stringify(res.err)}`);
    assert.equal(posts(res).length, 0, `template add must not POST or create a workstream after closing is set: ${JSON.stringify(res.calls)}`);

    const pMid = readProject(a, p0.projectId);
    assert.equal(pMid.slots.length, 1, 'DRAFT seat saved by the first lock must remain in the project');
    assert.equal(pMid.slots[0].state, 'DRAFT', `seat stopped before the second lock must stay DRAFT, got ${pMid.slots[0].state}`);

    archiveMain(a);
    const rt = await tick(root, a, { now: NOW + MIN, routes: archivedRoutes([]) });
    assertSilent(rt);
    assert.equal(rt.code, EXIT.OK, `tick closing project with DRAFT seat must exit 0: ${show(rt)}`);
    assert.deepEqual(rt.calls, [], `closing project with only DRAFT seat must make 0 REST calls: ${show(rt)}`);
    const pEnd = readProject(a, p0.projectId);
    assert.equal(pEnd.status, 'CLOSED', 'DRAFT seat must not block closing the project');
    assert.equal(pEnd.closedReason, 'MAIN_ARCHIVED', 'closedReason must be MAIN_ARCHIVED');
    assert.equal(pEnd.slots[0].state, 'DRAFT', 'DRAFT seat must stay DRAFT when the project closes');
  });
});

test('seat reaches MODEL after the closing decision: team continue exits 7 and later ticks mark it DISCARDED and close without PATCH or ASSIGN', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const r1 = await tick(root, a, { routes: archivedRoutes([childOf(1)]) });
    assertSilent(r1);
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED', `first tick did not mark project closing: ${show(r1)}`);
    const rel = readProject(a, p0.projectId).slots[0].events.find((e) => e.typ === 'RELEASE');
    assert.ok(rel?.deadlineAt, 'RELEASE event missing deadlineAt after first tick');

    // Simulate a racing command finishing start and saving a second seat in MODEL with fresh modelAt.
    const cur = readProject(a, p0.projectId);
    const lateSeat = { ...seat(2, 'MODEL'), models: { orchestrator: 'model-a', agent: null }, modelAt: stampAt(NOW) };
    writeProject(a, { ...cur, slots: [...cur.slots, lateSeat] });

    const cont = await cli(a, ['team', 'continue', 'Child-2', '--force'], {
      now: NOW + MIN,
      ownId: MAIN,
      routes: modelCheckRoutes(childOf(2), 'model-a'),
    });
    assert.equal(cont.code, EXIT.REJECTED, `team continue on a closing project must exit 7: ${JSON.stringify(cont)}`);
    assert.ok(cont.err.some((l) => l.startsWith('CLOSING')), `team continue must fail with CLOSING: ${JSON.stringify(cont.err)}`);
    assert.equal(posts(cont).length, 0, `team continue on a closing project must not PATCH or POST: ${JSON.stringify(cont.calls)}`);

    const closeRoutes = {
      [`GET ${msgsPath(childOf(1))}`]: { status: 403, json: {} },
      [`GET ${HOME_PATH}`]: homeList(uid(99)),
      [`PATCH ${detailPath(childOf(2))}`]: { status: 200, json: { ok: true } },
      [`POST ${msgsPath(childOf(2))}`]: { status: 200, json: { ok: true } },
    };
    const r2 = await tick(root, a, { now: Date.parse(rel.deadlineAt) + 120, routes: closeRoutes });
    const r3 = await tick(root, a, { now: Date.parse(rel.deadlineAt) + 2 * MIN, routes: closeRoutes });
    assertSilent(r2);
    assertSilent(r3);
    const allCalls = [...r2.calls, ...r3.calls];
    assert.equal(allCalls.filter((c) => c.method === 'PATCH').length, 0, `closing tick must not PATCH late MODEL seat: ${show(r2)} / ${show(r3)}`);
    assert.equal(allCalls.filter((c) => c.method === 'POST' && c.path === msgsPath(childOf(2))).length, 0, `closing tick must not POST ASSIGN to late MODEL seat: ${show(r2)} / ${show(r3)}`);

    const pEnd = readProject(a, p0.projectId);
    assert.equal(seatOf(pEnd, 1).state, 'RELEASED', 'released ACTIVE seat must reach RELEASED after deadline');
    assert.equal(seatOf(pEnd, 2).state, 'DISCARDED', 'MODEL seat added after closing decision must become DISCARDED in a later tick');
    assert.equal(pEnd.status, 'CLOSED', 'closing project must reach CLOSED once RELEASE ends and MODEL seat is DISCARDED');
    assert.equal(pEnd.closedReason, 'MAIN_ARCHIVED', 'closedReason must be MAIN_ARCHIVED');
  });
});

test('team resolve racing the closing decision: refused in the runTeamManage lock with CLOSING and UNCLEAR seat stays unbound', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['UNCLEAR']);
    const s1 = seatOf(p0, 1);
    const slot8 = s1.roleId.slice(0, 8).toLowerCase();
    const candidateId = uid(31);
    const markedTitle = `Child-1 [wsr:${slot8}]`;
    let injected = false;
    const routes = {
      [`GET ${HOME_PATH}`]: {
        status: 200,
        json: { workstreams: [{ sessionId: candidateId, title: markedTitle, status: 'running', access: 'owner' }], pagination: { hasMore: false, nextCursor: null } },
      },
      [`GET ${detailPath(candidateId)}`]: {
        status: 200,
        json: { sessionId: candidateId, title: markedTitle, status: 'running', computerId: 'comp-a' },
      },
    };
    const res = await cli(a, ['team', 'resolve', 'Child-1', '--session', candidateId], {
      now: NOW,
      ownId: MAIN,
      routes,
      onFetch: (rec) => {
        if (!injected && rec.method === 'GET' && rec.path === detailPath(candidateId)) {
          injected = true;
          markClosing(a, p0.projectId);
        }
      },
    });
    assert.equal(injected, true, 'onFetch did not observe the precheck session read for team resolve');
    assert.equal(res.code, EXIT.REJECTED, `team resolve racing closing must exit 7: ${JSON.stringify(res)}`);
    assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `team resolve must fail with CLOSING under the lock: ${JSON.stringify(res.err)}`);
    const sAfter = seatOf(readProject(a, p0.projectId), 1);
    assert.equal(sAfter.state, 'UNCLEAR', `seat must remain UNCLEAR when closing is set before the lock, got ${sAfter.state}`);
    assert.equal(sAfter.sessionId, null, `seat must not receive a sessionId when closing is set before the lock, got ${sAfter.sessionId}`);
  });
});

test('team add existing without model change racing the closing decision: refused in the runAssign lock with CLOSING, no ASSIGN and no new seat', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    const targetId = uid(32);
    const workFile = path.join(root, 'existing-same-model.txt');
    fs.writeFileSync(workFile, 'task\n', 'utf8');
    let injected = false;
    const routes = {
      [`GET ${HOME_PATH}`]: {
        status: 200,
        json: { workstreams: [{ sessionId: targetId, title: 'Peer', status: 'running', access: 'owner' }], pagination: { hasMore: false, nextCursor: null } },
      },
      [`GET ${detailPath(targetId)}`]: { status: 200, json: { sessionId: targetId, title: 'Peer', status: 'running', computerId: 'comp-b' } },
      [`POST ${msgsPath(targetId)}`]: { status: 200, json: { ok: true } },
    };
    const res = await cli(a, ['team', 'add', '--existing', targetId, '--model', 'unchanged', '--text-file', workFile], {
      now: NOW,
      ownId: MAIN,
      routes,
      onFetch: (rec) => {
        if (!injected && rec.method === 'GET' && rec.path === detailPath(targetId)) {
          injected = true;
          markClosing(a, p0.projectId);
        }
      },
    });
    assert.equal(injected, true, 'onFetch did not observe the precheck target session read');
    assert.equal(res.code, EXIT.REJECTED, `team add --existing --model unchanged racing closing must exit 7: ${JSON.stringify(res)}`);
    assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `team add --existing --model unchanged must fail with CLOSING in runAssign: ${JSON.stringify(res.err)}`);
    assert.equal(posts(res).length, 0, `team add --existing --model unchanged must not POST ASSIGN after closing is set: ${JSON.stringify(res.calls)}`);
    assert.equal(readProject(a, p0.projectId).slots.length, 1, 'team add --existing --model unchanged must not add a new seat after closing is set');
  });
});

test('team add existing with a model racing the closing decision: refused in the first runTeamAdd lock with CLOSING, no PATCH, no POST, no new seat', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    const targetId = uid(33);
    const workFile = path.join(root, 'existing-with-model.txt');
    fs.writeFileSync(workFile, 'task\n', 'utf8');
    let injected = false;
    const routes = {
      [`GET ${HOME_PATH}`]: {
        status: 200,
        json: { workstreams: [{ sessionId: targetId, title: 'PeerModel', status: 'running', access: 'owner' }], pagination: { hasMore: false, nextCursor: null } },
      },
      [`GET ${detailPath(targetId)}`]: { status: 200, json: { sessionId: targetId, title: 'PeerModel', status: 'running', computerId: 'comp-b' } },
      ...modelCheckRoutes(targetId, 'model-a'),
    };
    const res = await cli(a, ['team', 'add', '--existing', targetId, '--model', 'model-a', '--text-file', workFile, '--force'], {
      now: NOW,
      ownId: MAIN,
      routes,
      onFetch: (rec) => {
        if (!injected && rec.method === 'GET' && rec.path === detailPath(targetId)) {
          injected = true;
          markClosing(a, p0.projectId);
        }
      },
    });
    assert.equal(injected, true, 'onFetch did not observe the precheck target session read');
    assert.equal(res.code, EXIT.REJECTED, `team add --existing --model racing closing must exit 7: ${JSON.stringify(res)}`);
    assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `team add --existing --model must fail with CLOSING in the first lock: ${JSON.stringify(res.err)}`);
    assert.equal(res.calls.filter((c) => c.method === 'PATCH').length, 0, `team add --existing --model must not PATCH model after closing is set: ${JSON.stringify(res.calls)}`);
    assert.equal(posts(res).length, 0, `team add --existing --model must not POST or PATCH after closing is set: ${JSON.stringify(res.calls)}`);
    assert.equal(readProject(a, p0.projectId).slots.length, 1, 'team add --existing --model must not add a new seat after closing is set');
  });
});

test('team continue racing the closing decision at model PATCH: refused in runAssign with CLOSING and no ASSIGN post', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['MODEL_FAILED']);
    const s1 = { ...seatOf(p0, 1), models: { orchestrator: 'model-a', agent: null }, reason: 'CHECK_TIMEOUT' };
    writeProject(a, { ...p0, slots: [s1] });
    let injected = false;
    const res = await cli(a, ['team', 'continue', 'Child-1', '--force'], {
      now: NOW,
      ownId: MAIN,
      routes: modelCheckRoutes(childOf(1), 'model-a'),
      onFetch: (rec) => {
        if (!injected && rec.method === 'PATCH' && rec.path === detailPath(childOf(1))) {
          injected = true;
          markClosing(a, p0.projectId);
        }
      },
    });
    assert.equal(injected, true, 'onFetch did not observe the model PATCH during team continue');
    assert.equal(res.code, EXIT.REJECTED, `team continue racing closing at PATCH must exit 7: ${JSON.stringify(res)}`);
    assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `team continue must fail with CLOSING in runAssign after model check: ${JSON.stringify(res.err)}`);
    const assignPosts = res.calls.filter((c) => c.method === 'POST' && /^\[wsr\/1 ASSIGN /.test(c.body?.text ?? ''));
    assert.equal(assignPosts.length, 0, `team continue must not POST ASSIGN after closing was set during model check: ${JSON.stringify(res.calls)}`);
    assert.notEqual(seatOf(readProject(a, p0.projectId), 1).state, 'ASSIGNING', 'seat must not transition to ASSIGNING after closing was set');
  });
});

test('budget checked before every home list page: slow page 1 exhausts budget so page 2 is skipped; later fast check reads both pages and closes', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const page1 = { workstreams: [entry(uid(98))], pagination: { hasMore: true, nextCursor: 'c2' } };
    const page2 = { workstreams: [entry(uid(99))], pagination: { hasMore: false, nextCursor: null } };
    const slowRoutes = {
      [`GET ${HOME_PATH}`]: { status: 200, delay: 1800, json: page1 },
      [`GET ${HOME_PATH} cursor=c2`]: { status: 200, json: page2 },
      [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: { ok: true } },
    };
    const r1 = await tick(root, a, { routes: slowRoutes, budgetMs: 800, perfClock: true });
    assertSilent(r1);
    assert.equal(homeCalls(r1).length, 1, `expected exactly one home read (page 1 only) before budget expiry: ${show(r1)}`);
    assert.equal(r1.calls.filter((c) => (c.query ?? '').includes('cursor=c2')).length, 0, `page 2 (cursor=c2) must not be fetched after budget expiry: ${show(r1)}`);
    assert.equal(posts(r1).length, 0, `incomplete paged home check must not post RELEASE: ${show(r1)}`);
    assert.equal(readProject(a, p0.projectId).closing, undefined, 'incomplete paged home check must not mark project closing');

    const fastRoutes = {
      [`GET ${HOME_PATH}`]: { status: 200, json: page1 },
      [`GET ${HOME_PATH} cursor=c2`]: { status: 200, json: page2 },
      [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: { ok: true } },
    };
    const r2 = await tick(root, a, { now: NOW + 11 * MIN, routes: fastRoutes });
    assertSilent(r2);
    assert.equal(homeCalls(r2).length, 2, `later due check with fast pages must read both home pages: ${show(r2)}`);
    assert.equal(r2.calls.filter((c) => (c.query ?? '').includes('cursor=c2')).length, 1, `later due check must read page 2 with cursor=c2: ${show(r2)}`);
    assert.equal(releasePosts(r2, childOf(1)).length, 1, `later due check must post RELEASE for ACTIVE seat: ${show(r2)}`);
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED', 'later due check must mark project closing');
  });
});

test('closing project skips seat restart and main notices: zero REST calls, MODEL seats DISCARDED, UNCLEAR and STARTING unchanged, project CLOSED', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, []);
    const oldModelAt = stampAt(T0 - 2 * 60 * MIN);
    const s1 = { ...seat(1, 'MODEL'), models: { orchestrator: 'model-a', agent: null }, modelAt: oldModelAt };
    const s3 = {
      ...seat(3, 'MODEL_FAILED'), models: { orchestrator: 'model-a', agent: null },
      reason: 'REQUIRES_FORCE', restart: { phase: 'DONE', at: oldModelAt },
    };
    const { noticeAt: _n4, ...s4 } = seat(4, 'UNCLEAR');
    const { noticeAt: _n5, ...s5 } = seat(5, 'STARTING');
    markClosing(a, p0.projectId, { slots: [s1, s3, s4, s5] });

    const r = await tick(root, a, { routes: { '*': { status: 200, json: { ok: true } } } });
    assertSilent(r);
    assert.equal(r.code, EXIT.OK, `tick on closing project must exit 0: ${show(r)}`);
    assert.deepEqual(r.calls, [], `closing project must skip restart and notices with 0 REST calls: ${show(r)}`);

    const p1 = readProject(a, p0.projectId);
    assert.equal(seatOf(p1, 1).state, 'DISCARDED', 'old MODEL seat in closing project must become DISCARDED');
    assert.equal(seatOf(p1, 3).state, 'DISCARDED', 'ended MODEL_FAILED seat in closing project must become DISCARDED');
    assert.deepEqual(seatOf(p1, 4), s4, 'UNCLEAR seat in closing project must stay unchanged without noticeAt');
    assert.equal(seatOf(p1, 4).noticeAt, undefined, 'UNCLEAR seat in closing project must not be stamped with noticeAt');
    assert.deepEqual(seatOf(p1, 5), s5, 'STARTING seat in closing project must stay unchanged without noticeAt');
    assert.equal(seatOf(p1, 5).noticeAt, undefined, 'STARTING seat in closing project must not be stamped with noticeAt');
    assert.equal(p1.status, 'CLOSED', 'closing project without blocking seats must become CLOSED');
    assert.equal(p1.closedReason, 'MAIN_ARCHIVED', 'closedReason must be MAIN_ARCHIVED');
  });
});

test('closing project without API key and only an UNCLEAR seat without noticeAt: exits 0, zero REST calls, project CLOSED, seat unchanged', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['UNCLEAR']);
    const { noticeAt: _n, ...s1 } = seatOf(p0, 1);
    markClosing(a, p0.projectId, { slots: [s1] });

    const r = await tick(root, a, { routes: { '*': { status: 200, json: { ok: true } } }, noKey: true });
    assertSilent(r);
    assert.equal(r.code, EXIT.OK, `closing project needing no REST must exit 0 without API key: ${show(r)}`);
    assert.deepEqual(r.calls, [], `tick without API key must make 0 REST calls: ${show(r)}`);
    const p1 = readProject(a, p0.projectId);
    assert.equal(p1.status, 'CLOSED', 'closing project with only UNCLEAR seat must close without API key');
    assert.equal(p1.closedReason, 'MAIN_ARCHIVED', 'closedReason must be MAIN_ARCHIVED');
    assert.deepEqual(seatOf(p1, 1), s1, 'UNCLEAR seat must stay unchanged without noticeAt');
  });
});

test('restart in the middle of a phase ends when main check decides closing: seat becomes DISCARDED and next tick makes no PATCH, ASSIGN, or main post', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE', 'MODEL']);
    const oldModelAt = stampAt(T0 - 2 * 60 * MIN);
    const s2 = { ...seatOf(p0, 2), models: { orchestrator: 'model-a', agent: null }, modelAt: oldModelAt };
    writeProject(a, { ...p0, slots: [seatOf(p0, 1), s2] });
    archiveMain(a);

    const routes = archivedRoutes([childOf(1), childOf(2)], {
      [`PATCH ${detailPath(childOf(2))}`]: { status: 200, json: { ok: true } },
      [`GET ${msgsPath(childOf(2))}`]: { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } },
      [`POST ${msgsPath(MAIN)}`]: { status: 200, json: { ok: true } },
    });
    const r1 = await tick(root, a, { now: NOW, routes });
    assertSilent(r1);
    assert.equal(r1.code, EXIT.OK, `first tick must exit 0: ${show(r1)}`);
    const p1 = readProject(a, p0.projectId);
    assert.equal(p1.closing?.reason, 'MAIN_ARCHIVED', `main check did not mark project closing after restart step: ${show(r1)}`);
    assert.equal(seatOf(p1, 2).state, 'DISCARDED', `mid-restart MODEL seat must become DISCARDED once closing is decided, got ${seatOf(p1, 2).state}`);
    assert.equal(seatOf(p1, 1).state, 'RELEASING', 'ACTIVE seat must move to RELEASING after closing is decided');
    assert.equal(releasePosts(r1, childOf(1)).length, 1, `ACTIVE seat must get one RELEASE in tick 1: ${show(r1)}`);
    assert.equal(seatOf(p1, 1).events.filter((e) => e.typ === 'RELEASE').length, 1, 'ACTIVE seat must have exactly one RELEASE event');

    const r2 = await tick(root, a, { now: NOW + 11 * MIN, routes });
    assertSilent(r2);
    assert.equal(r2.calls.filter((c) => c.method === 'PATCH').length, 0, `second tick must not PATCH after closing: ${show(r2)}`);
    assert.equal(r2.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(childOf(2))).length, 0, `second tick must not POST to seat 2: ${show(r2)}`);
    assert.equal(r2.calls.filter((c) => c.method === 'POST' && /^\[wsr\/1 ASSIGN /.test(c.first ?? '')).length, 0, `second tick must not POST ASSIGN: ${show(r2)}`);
    assert.equal(r2.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)).length, 0, `second tick must not POST to main: ${show(r2)}`);
  });
});

test('closing project refuses team continue and team resolve with CLOSING while allowing team show, team cancel and team drop', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['MODEL_FAILED', 'UNCLEAR', 'DRAFT']);
    const s1 = { ...seatOf(p0, 1), models: { orchestrator: 'model-a', agent: null }, reason: 'CHECK_TIMEOUT' };
    markClosing(a, p0.projectId, { slots: [s1, seatOf(p0, 2), seatOf(p0, 3)] });
    const pBefore = readProject(a, p0.projectId);
    const slot8 = seatOf(pBefore, 2).roleId.slice(0, 8).toLowerCase();
    const candId = uid(34);
    const markedTitle = `Child-2 [wsr:${slot8}]`;
    const routes = {
      [`GET ${HOME_PATH}`]: {
        status: 200,
        json: { workstreams: [{ sessionId: candId, title: markedTitle, status: 'running', access: 'owner' }], pagination: { hasMore: false, nextCursor: null } },
      },
      [`GET ${detailPath(candId)}`]: {
        status: 200,
        json: { sessionId: candId, title: markedTitle, status: 'running', computerId: 'comp-a' },
      },
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: candId, title: markedTitle }], pagination: { hasMore: false, nextCursor: null } },
      },
      ...modelCheckRoutes(childOf(1), 'model-a'),
    };

    const cont = await cli(a, ['team', 'continue', 'Child-1', '--force'], { now: NOW, ownId: MAIN, routes });
    assert.equal(cont.code, EXIT.REJECTED, `team continue on a closing project must exit 7: ${JSON.stringify(cont)}`);
    assert.ok(cont.err.some((l) => l.startsWith('CLOSING')), `team continue on a closing project must report CLOSING: ${JSON.stringify(cont.err)}`);
    assert.equal(posts(cont).length, 0, `team continue on a closing project must make no PATCH or POST: ${JSON.stringify(cont.calls)}`);
    assert.deepEqual(readProject(a, p0.projectId), pBefore, 'team continue on a closing project must leave seats unchanged');

    const resv = await cli(a, ['team', 'resolve', 'Child-2', '--session', candId], { now: NOW, ownId: MAIN, routes });
    assert.equal(resv.code, EXIT.REJECTED, `team resolve on a closing project must exit 7: ${JSON.stringify(resv)}`);
    assert.ok(resv.err.some((l) => l.startsWith('CLOSING')), `team resolve on a closing project must report CLOSING: ${JSON.stringify(resv.err)}`);
    assert.equal(posts(resv).length, 0, `team resolve on a closing project must make no PATCH or POST: ${JSON.stringify(resv.calls)}`);
    assert.deepEqual(readProject(a, p0.projectId), pBefore, 'team resolve on a closing project must leave seats unchanged');

    const sh = await cli(a, ['team', 'show', 'Child-2'], { now: NOW, ownId: MAIN, routes });
    assert.equal(sh.code, EXIT.OK, `team show must stay allowed (exit 0) on a closing project: ${JSON.stringify(sh)}`);

    const cn = await cli(a, ['team', 'cancel', 'Child-3'], { now: NOW, ownId: MAIN, routes });
    assert.equal(cn.code, EXIT.OK, `team cancel of DRAFT seat must stay allowed (exit 0) on a closing project: ${JSON.stringify(cn)}`);
    assert.equal(seatOf(readProject(a, p0.projectId), 3).state, 'DISCARDED', 'team cancel must move DRAFT seat to DISCARDED');

    const dr = await cli(a, ['team', 'drop', 'Child-2'], { now: NOW, ownId: MAIN, routes });
    assert.equal(dr.code, EXIT.OK, `team drop of UNCLEAR seat must stay allowed (exit 0) on a closing project: ${JSON.stringify(dr)}`);
    assert.equal(seatOf(readProject(a, p0.projectId), 2).state, 'DISCARDED', 'team drop must move UNCLEAR seat to DISCARDED');
  });
});

// ---------------------------------------------------------------------------
// Delivery boundary, complete evidence scan, answer refusal, and blocked due work
// ---------------------------------------------------------------------------

const headerTypeOf = (c) => /^\[wsr\/1 (\w+) /.exec(c.first ?? c.body?.text ?? '')?.[1] ?? null;

function slotEvent(typ, p, s, eventId, { planned = false, status = 429, attemptClass = 'not_sent' } = {}) {
  const at = stampAt(T0);
  const { header, body } = buildMessage({
    typ,
    eventId,
    projectId: p.projectId,
    from: MAIN,
    target: s.sessionId,
    roleId: s.roleId,
    name: p.name,
    text: typ === 'ANSWER' ? 'frage=q source=user\n\nuse 8080' : 'do the work',
  });
  return {
    eventId,
    typ,
    kind: 'slot',
    target: { sessionId: s.sessionId, name: s.name },
    header,
    body,
    createdAt: at,
    firstAttemptAt: planned ? null : at,
    deadlineAt: planned ? null : stampAt(T0 + 60 * MIN),
    attempts: planned ? [] : [{ k: 1, at, endpoint: 'messages', class: attemptClass, status, errno: null }],
    state: planned ? 'PLANNED' : 'OPEN',
    endState: null,
    log: [],
  };
}

function readSingleOutbox(home) {
  const dir = path.join(stateDirOf(home), 'outbox');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
  assert.equal(files.length, 1, `expected exactly 1 outbox file, found ${JSON.stringify(files)}`);
  const file = path.join(dir, files[0]);
  return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('unreadable session subfolder makes local archive evidence unclear even when another subfolder holds an archived settings file', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const hidden = path.dirname(writeSettings(a, MAIN, {}, { folder: '-other-session-root' }));

    const r1 = await cli(a, ['tick'], {
      now: NOW,
      routes: archivedRoutes([childOf(1)]),
      extraDeps: {
        fs: {
          readdir: async (dir, ...args) => {
            if (path.resolve(String(dir)) === path.resolve(hidden)) {
              throw Object.assign(new Error('unreadable session directory'), { code: 'EACCES' });
            }
            return fsp.readdir(dir, ...args);
          },
        },
      },
    });
    assert.equal(r1.code, EXIT.OK, `unclear evidence tick must exit 0: ${JSON.stringify(r1)}`);
    assert.deepEqual(r1.out, [], 'tick must write nothing to stdout');
    assert.deepEqual(r1.err, [], 'tick must write nothing to stderr');
    assert.deepEqual(r1.calls, [], `unreadable session subfolder must prevent any REST call: ${JSON.stringify(r1.calls)}`);
    assert.deepEqual(readProject(a, p0.projectId), p0, 'unreadable session subfolder must leave project unchanged (no mainCheckAt, no closing)');

    // Control check: once the unreadable subfolder is gone, the same archived settings file triggers the closing check.
    fs.rmSync(hidden, { recursive: true, force: true });
    const r2 = await cli(a, ['tick'], { now: NOW + MIN, routes: archivedRoutes([childOf(1)]) });
    assert.equal(homeCalls(r2).length, 1, `archived settings file without unreadable subfolder must trigger Home read: ${JSON.stringify(r2)}`);
    assert.equal(readProject(a, p0.projectId).closing?.reason, 'MAIN_ARCHIVED', 'control tick must mark project closing');
  });
});

test('unreadable session subfolder during decision re-check under lock leaves project open without closing or RELEASE', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ACTIVE']);
    archiveMain(a);
    const extraDir = path.join(sessionsDir(a), '-other-empty-root');
    fs.mkdirSync(extraDir, { recursive: true });

    let homeRead = false;
    const r = await cli(a, ['tick'], {
      now: NOW,
      routes: archivedRoutes([childOf(1)]),
      onFetch: (rec) => {
        if (rec.method === 'GET' && rec.path === HOME_PATH) homeRead = true;
      },
      extraDeps: {
        fs: {
          readdir: async (dir, ...args) => {
            if (homeRead && path.resolve(String(dir)) === path.resolve(extraDir)) {
              throw Object.assign(new Error('unreadable session directory on re-check'), { code: 'EACCES' });
            }
            return fsp.readdir(dir, ...args);
          },
        },
      },
    });
    assert.equal(r.code, EXIT.OK, `tick with re-check error must exit 0: ${JSON.stringify(r)}`);
    assert.equal(homeRead, true, `first scan succeeded so tick must read Home list before decision re-check: ${JSON.stringify(r)}`);
    assert.equal(homeCalls(r).length, 1, `expected one Home read: ${JSON.stringify(r.calls)}`);
    assert.deepEqual(posts(r), [], `re-check readdir EACCES must prevent RELEASE or any writing POST: ${JSON.stringify(r.calls)}`);
    const pAfter = readProject(a, p0.projectId);
    assert.equal(pAfter.closing, undefined, 're-check readdir EACCES must not set closing');
    assert.ok(pAfter.mainCheckAt, 'mainCheckAt stamp before Home read is expected to stay recorded');
    assert.equal(seatOf(pAfter, 1).state, 'ACTIVE', 'seat must stay ACTIVE when decision re-check fails');
    assert.equal(releaseCount(pAfter), 0, 'no RELEASE event may be created when decision re-check fails');
  });
});

test('unreadable sessions root or matching settings file makes evidence unclear, while a plain file in sessions root is ignored', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    // 1) Sessions root itself throws EACCES on readdir -> unclear, 0 REST.
    const a1 = newHome(root, 'root-eacces');
    const p1 = await setupProject(a1, ['ACTIVE']);
    archiveMain(a1);
    const r1 = await cli(a1, ['tick'], {
      now: NOW,
      routes: archivedRoutes([childOf(1)]),
      extraDeps: {
        fs: {
          readdir: async (dir, ...args) => {
            if (path.resolve(String(dir)) === path.resolve(sessionsDir(a1))) {
              throw Object.assign(new Error('unreadable sessions root'), { code: 'EACCES' });
            }
            return fsp.readdir(dir, ...args);
          },
        },
      },
    });
    assert.equal(r1.code, EXIT.OK, `sessions root EACCES tick must exit 0: ${JSON.stringify(r1)}`);
    assert.deepEqual(r1.calls, [], `sessions root EACCES must make 0 REST calls: ${JSON.stringify(r1.calls)}`);
    assert.deepEqual(readProject(a1, p1.projectId), p1, 'sessions root EACCES must leave project unchanged');

    // 2) Matching settings file throws EACCES on readFile -> unclear, 0 REST.
    const a2 = newHome(root, 'file-eacces');
    const p2 = await setupProject(a2, ['ACTIVE']);
    const settingsFile = archiveMain(a2);
    const r2 = await cli(a2, ['tick'], {
      now: NOW,
      routes: archivedRoutes([childOf(1)]),
      extraDeps: {
        fs: {
          readFile: async (file, ...args) => {
            if (path.resolve(String(file)) === path.resolve(settingsFile)) {
              throw Object.assign(new Error('unreadable settings file'), { code: 'EACCES' });
            }
            return fsp.readFile(file, ...args);
          },
        },
      },
    });
    assert.equal(r2.code, EXIT.OK, `settings file EACCES tick must exit 0: ${JSON.stringify(r2)}`);
    assert.deepEqual(r2.calls, [], `settings file EACCES must make 0 REST calls: ${JSON.stringify(r2.calls)}`);
    assert.deepEqual(readProject(a2, p2.projectId), p2, 'settings file EACCES must leave project unchanged');

    // 3) Plain file directly inside sessions/ is ignored: archived settings file still counts as evidence.
    const a3 = newHome(root, 'plain-file-ignored');
    const p3 = await setupProject(a3, ['ACTIVE']);
    archiveMain(a3);
    fs.writeFileSync(path.join(sessionsDir(a3), 'README.txt'), 'plain file in sessions root\n', 'utf8');
    const r3 = await cli(a3, ['tick'], { now: NOW, routes: archivedRoutes([childOf(1)]) });
    assert.equal(r3.code, EXIT.OK, `plain file in sessions root must not block tick: ${JSON.stringify(r3)}`);
    assert.equal(homeCalls(r3).length, 1, `plain file in sessions root must be ignored so Home read runs: ${JSON.stringify(r3)}`);
    const p3After = readProject(a3, p3.projectId);
    assert.equal(p3After.closing?.reason, 'MAIN_ARCHIVED', 'plain file in sessions root must not prevent closing decision');
    assert.equal(releaseCount(p3After), 1, 'ACTIVE seat must receive RELEASE when only a plain file sits in sessions root');
  });
});

test('queued ASSIGN after 429 is never retried after closing, gets one RELEASE after deadline, and then closes the project', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, []);
    const work = path.join(a, 'work.txt');
    fs.writeFileSync(work, 'do the work\n', 'utf8');
    const child = childOf(1);

    const queued = await cli(a, ['team', 'add', '--existing', child, '--model', 'unchanged', '--text-file', work], {
      now: T0,
      ownId: MAIN,
      routes: {
        [`GET ${HOME_PATH}`]: homeList(child),
        [`GET ${detailPath(child)}`]: { status: 200, json: { sessionId: child, computerId: 'comp-b' } },
        [`POST ${msgsPath(child)}`]: { status: 429, json: {} },
      },
    });
    assert.equal(queued.code, EXIT.OK, `team add queueing ASSIGN with 429 must exit 0: ${JSON.stringify(queued)}`);
    assert.equal(readProject(a, p0.projectId).slots[0].events[0].attempts[0].status, 429);

    archiveMain(a);
    const r1 = await tick(root, a, { now: T0 + MIN, routes: archivedRoutes([child]) });
    assertSilent(r1);
    const pMid = readProject(a, p0.projectId);
    assert.equal(pMid.closing?.reason, 'MAIN_ARCHIVED', `tick must decide closing with queued ASSIGN present: ${show(r1)}`);
    assert.equal(pMid.slots[0].state, 'ASSIGNING', 'seat with open ASSIGN must stay ASSIGNING until deadline');
    const assignEv = pMid.slots[0].events.find((e) => e.typ === 'ASSIGN');
    assert.ok(assignEv?.deadlineAt, 'ASSIGN event must have a deadlineAt');

    // Before deadline (when retry would have been due): no ASSIGN POST at all.
    const r2 = await tick(root, a, { now: T0 + 11 * MIN, routes: archivedRoutes([child]) });
    const r3 = await tick(root, a, { now: T0 + 25 * MIN, routes: archivedRoutes([child]) });
    assertSilent(r2);
    assertSilent(r3);
    assert.deepEqual(
      [...r2.calls, ...r3.calls].map(headerTypeOf).filter(Boolean),
      [],
      `queued ASSIGN must not be retried after closing: ${show(r2)} / ${show(r3)}`,
    );

    // After ASSIGN deadline: history check ends ASSIGN, ended-ASSIGN release path sends exactly one RELEASE, never ASSIGN.
    const afterAssignDeadline = Date.parse(assignEv.deadlineAt) + 120;
    const deadlineRoutes = {
      [`GET ${HOME_PATH}`]: homeList(uid(99)),
      [`GET ${msgsPath(child)}`]: { status: 403, json: {} },
      [`POST ${msgsPath(child)}`]: { status: 200, json: {} },
    };
    const r4 = await tick(root, a, { now: afterAssignDeadline, routes: deadlineRoutes });
    const r5 = await tick(root, a, { now: afterAssignDeadline + 2 * MIN, routes: deadlineRoutes });
    assertSilent(r4);
    assertSilent(r5);
    const postDeadlineTypes = [...r4.calls, ...r5.calls].map(headerTypeOf).filter(Boolean);
    assert.equal(
      postDeadlineTypes.filter((t) => t === 'ASSIGN').length,
      0,
      `no ASSIGN may ever be sent after closing: ${show(r4)} / ${show(r5)}`,
    );
    assert.equal(
      releaseIds([r4, r5], child).size,
      1,
      `seat must receive exactly one RELEASE after ASSIGN deadline: ${show(r4)} / ${show(r5)}`,
    );

    const relEv = readProject(a, p0.projectId).slots[0].events.find((e) => e.typ === 'RELEASE');
    assert.ok(relEv?.deadlineAt, 'RELEASE event must be created with deadlineAt after ASSIGN ends');

    // After RELEASE deadline: seat ends RELEASED and project closes CLOSED.
    const afterRelDeadline = Date.parse(relEv.deadlineAt) + 120;
    const r6 = await tick(root, a, { now: afterRelDeadline, routes: deadlineRoutes });
    const r7 = await tick(root, a, { now: afterRelDeadline + 2 * MIN, routes: deadlineRoutes });
    assertSilent(r6);
    assertSilent(r7);
    assert.equal(
      [...r6.calls, ...r7.calls].map(headerTypeOf).filter((t) => t === 'ASSIGN').length,
      0,
      'no ASSIGN may be sent while closing finishes',
    );
    const pEnd = readProject(a, p0.projectId);
    assert.equal(pEnd.slots[0].state, 'RELEASED', `seat must reach RELEASED after RELEASE ends, got ${pEnd.slots[0].state}`);
    assert.equal(pEnd.status, 'CLOSED', `project must reach CLOSED once RELEASE ends, got ${pEnd.status}`);
    assert.equal(pEnd.closedReason, 'MAIN_ARCHIVED', 'closedReason must be MAIN_ARCHIVED');
  });
});

test('WORK queued during Home read before an interrupted closing write is never sent on recovery ticks; only RELEASE posts', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ASSIGNING']);
    const s = seatOf(p0, 1);
    const child = s.sessionId;
    const evId = uid(600);
    writeProject(a, { ...p0, slots: [{ ...s, events: [assignEvent(p0, s, evId)] }] });
    archiveMain(a);

    let ackRan = false;
    let ackRes = null;
    let interrupted = false;
    const first = await cli(a, ['tick'], {
      now: T0 + MIN,
      routes: archivedRoutes([child]),
      onFetch: async (rec) => {
        if (rec.path !== HOME_PATH) return;
        ackRes = await cli(a, ['receive', buildReply({ typ: 'ACK', ref: evId, from: child, target: MAIN })], {
          now: T0 + MIN,
          ownId: MAIN,
        });
        ackRan = true;
      },
      afterRename: async (dest) => {
        if (path.resolve(String(dest)) !== path.resolve(projectFile(a, p0.projectId))) return;
        if (readProject(a, p0.projectId).closing) {
          interrupted = true;
          throw Object.assign(new Error('interrupt immediately after committing closing'), { code: 'EIO' });
        }
      },
    });
    assert.equal(ackRan, true, `ACK did not run during Home read (Home read missing): ${JSON.stringify(first)}`);
    assert.equal(ackRes?.code, EXIT.OK, `receive ACK during Home read must succeed: ${JSON.stringify(ackRes)}`);
    assert.equal(interrupted, true, `closing write was not observed by afterRename: ${JSON.stringify(first)}`);
    assert.equal(first.code, EXIT.NOT_WRITABLE, `interrupted closing tick must exit 6: ${JSON.stringify(first)}`);

    const mid = readProject(a, p0.projectId);
    assert.equal(mid.closing?.reason, 'MAIN_ARCHIVED', 'closing must already be durable before interruption');
    assert.equal(mid.slots[0].events.find((e) => e.typ === 'WORK')?.state, 'PLANNED', 'queued WORK must still be PLANNED');

    const r2 = await tick(root, a, { now: T0 + 2 * MIN, routes: archivedRoutes([child]) });
    assertSilent(r2);
    assert.equal(r2.code, EXIT.OK, `recovery tick must exit 0: ${show(r2)}`);
    assert.deepEqual(
      r2.calls.map(headerTypeOf).filter(Boolean),
      ['RELEASE'],
      `recovery tick must send only RELEASE and never WORK: ${show(r2)}`,
    );

    const r3 = await tick(root, a, { now: T0 + 12 * MIN, routes: archivedRoutes([child]) });
    assertSilent(r3);
    assert.equal(workPosts(r3).length, 0, `later tick must never send blocked WORK: ${show(r3)}`);
    assert.equal(
      r3.calls.filter((c) => c.method !== 'GET' && headerTypeOf(c) !== 'RELEASE').length,
      0,
      `later tick must not make any non-RELEASE writing call: ${show(r3)}`,
    );
  });
});

test('closing project never sends a due WORK retry, a due ANSWER retry, or an unsent planned WORK; each ACTIVE seat gets RELEASE instead', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const cases = [
      ['work-retry', 'WORK', { planned: false }],
      ['answer-retry', 'ANSWER', { planned: false }],
      ['work-planned', 'WORK', { planned: true }],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const [label, typ, opts] = cases[i];
      const h = newHome(root, `blocked-${label}`);
      const p0 = await setupProject(h, ['ACTIVE']);
      const s1 = seatOf(p0, 1);
      const ev = slotEvent(typ, p0, s1, uid(610 + i), opts);
      markClosing(h, p0.projectId, { slots: [{ ...s1, events: [ev] }] });

      const r = await tick(root, h, { now: T0 + 11 * MIN, routes: archivedRoutes([childOf(1)]) });
      assertSilent(r);
      assert.equal(r.code, EXIT.OK, `${label}: tick must exit 0: ${show(r)}`);
      const sentTypes = r.calls.filter((c) => c.method !== 'GET').map(headerTypeOf);
      assert.deepEqual(
        sentTypes,
        ['RELEASE'],
        `${label}: closing tick must send only RELEASE and never ${typ}: ${show(r)}`,
      );
      const p1 = readProject(h, p0.projectId);
      assert.equal(seatOf(p1, 1).state, 'RELEASING', `${label}: ACTIVE seat must move to RELEASING`);
      assert.equal(releaseCount(p1), 1, `${label}: ACTIVE seat must have exactly one RELEASE event`);
    }
  });
});

const modelCheckScenarios = [
  {
    label: 'team continue',
    setup: async (_root, a) => {
      const p0 = await setupProject(a, ['MODEL']);
      const s = seatOf(p0, 1);
      writeProject(a, { ...p0, slots: [{ ...s, models: { orchestrator: 'model-a', agent: null } }] });
      const child = childOf(1);
      return { p0, child, argv: ['team', 'continue', 'Child-1', '--force'], routes: modelCheckRoutes(child, 'model-a') };
    },
  },
  {
    label: 'team add template',
    setup: async (_root, a) => {
      const p0 = await setupProject(a, []);
      const child = childOf(1);
      return {
        p0,
        child,
        argv: ['team', 'add', '--template', 'core-development-partner', '--model', 'model-a', '--agent-model', 'model-b'],
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: child, computerId: 'comp-a' } },
          ...modelCheckRoutes(child, 'model-a'),
        },
      };
    },
  },
  {
    label: 'team add existing with model',
    setup: async (root, a) => {
      const p0 = await setupProject(a, []);
      const child = childOf(1);
      const workFile = path.join(root, 'model-check-existing.txt');
      fs.writeFileSync(workFile, 'task\n', 'utf8');
      return {
        p0,
        child,
        argv: ['team', 'add', '--existing', child, '--model', 'model-a', '--text-file', workFile, '--force'],
        routes: {
          [`GET ${HOME_PATH}`]: homeList(child),
          [`GET ${detailPath(child)}`]: { status: 200, json: { sessionId: child, title: 'Peer', status: 'running', computerId: 'comp-b' } },
          ...modelCheckRoutes(child, 'model-a'),
        },
      };
    },
  },
];

for (const scenario of modelCheckScenarios) {
  test(`tick during model PATCH of ${scenario.label} finds lock busy without deciding, and command finishes normally with CHECK and ASSIGN`, { timeout: CASE_MS }, async () => {
    await withRoot(async (root) => {
      const a = newHome(root);
      const { p0, child, argv, routes } = await scenario.setup(root, a);
      archiveMain(a);

      let tickRan = false;
      let tickRes = null;
      let projBeforeTick = null;
      let projAfterTick = null;
      const r = await cli(a, argv, {
        ownId: MAIN,
        now: T0,
        routes,
        onFetch: async (rec) => {
          if (rec.method === 'PATCH' && !tickRan) {
            tickRan = true;
            projBeforeTick = readProject(a, p0.projectId);
            tickRes = await cli(a, ['tick'], { now: T0 + MIN, routes: archivedRoutes([child]) });
            projAfterTick = readProject(a, p0.projectId);
          }
        },
      });
      assert.equal(tickRan, true, `${scenario.label}: onFetch did not observe PATCH`);
      assert.equal(
        tickRes?.code,
        EXIT.REJECTED,
        `${scenario.label}: tick during PATCH must exit 7 (busy OS lock): ${JSON.stringify(tickRes)}`,
      );
      assert.deepEqual(tickRes?.out, [], `${scenario.label}: busy-lock tick must write nothing to stdout`);
      assert.deepEqual(tickRes?.err, [], `${scenario.label}: busy-lock tick must write nothing to stderr`);
      assert.deepEqual(tickRes?.calls, [], `${scenario.label}: busy-lock tick must make 0 REST calls`);
      assert.deepEqual(
        projAfterTick,
        projBeforeTick,
        `${scenario.label}: busy-lock tick during PATCH must leave project unchanged (no closing, closedReason, or mainCheckAt change)`,
      );
      assert.equal(r.code, EXIT.OK, `${scenario.label}: command must finish normally after busy-lock tick: ${JSON.stringify(r)}`);
      assert.equal(
        r.calls.some((c) => c.method === 'POST' && /^\[wsr\/1 CHECK /.test(c.body?.text ?? '')),
        true,
        `${scenario.label}: command must send CHECK after PATCH completes: ${JSON.stringify(r.calls)}`,
      );
      assert.equal(
        r.calls.some((c) => c.method === 'POST' && /^\[wsr\/1 ASSIGN /.test(c.body?.text ?? '')),
        true,
        `${scenario.label}: command must send ASSIGN after CHECK succeeds: ${JSON.stringify(r.calls)}`,
      );
      assert.equal(
        readProject(a, p0.projectId).slots[0]?.state,
        'ASSIGNING',
        `${scenario.label}: seat must reach ASSIGNING`,
      );
    });
  });

  test(`closing decision between model PATCH and CHECK of ${scenario.label} sends no CHECK, exits 7 with CLOSING, and leaves seat as tick left it`, { timeout: CASE_MS }, async () => {
    await withRoot(async (root) => {
      const a = newHome(root);
      const { p0, child, argv, routes } = await scenario.setup(root, a);
      archiveMain(a);

      const locksDir = path.resolve(path.join(stateDirOf(a), 'locks'));
      let patchSeen = false;
      let tickRan = false;
      let seamHits = 0;
      let closeRes = null;
      let projAfterTick = null;
      let seatAfterTick = null;
      const writesAfterTick = [];

      const r = await cli(a, argv, {
        ownId: MAIN,
        now: T0,
        routes,
        onFetch: async (rec) => {
          if (tickRan && rec.method !== 'GET') writesAfterTick.push(rec);
          if (rec.method === 'PATCH') patchSeen = true;
        },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (patchSeen && !tickRan && path.resolve(String(p)) === locksDir) {
                tickRan = true;
                seamHits += 1;
                closeRes = await cli(a, ['tick'], { now: T0 + MIN, routes: archivedRoutes([child]) });
                projAfterTick = readProject(a, p0.projectId);
                seatAfterTick = projAfterTick.slots[0];
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      assert.equal(patchSeen, true, `${scenario.label}: onFetch did not observe PATCH`);
      assert.equal(seamHits, 1, `${scenario.label}: lstat seam between PATCH and CHECK must fire exactly once, got ${seamHits}`);
      assert.equal(closeRes?.code, EXIT.OK, `${scenario.label}: tick between PATCH and CHECK must exit 0: ${JSON.stringify(closeRes)}`);
      assert.equal(
        projAfterTick?.closedReason,
        'MAIN_ARCHIVED',
        `${scenario.label}: tick between PATCH and CHECK must close archived-main project: ${JSON.stringify(projAfterTick)}`,
      );
      assert.equal(r.code, EXIT.REJECTED, `${scenario.label}: command after closing must exit 7: ${JSON.stringify(r)}`);
      assert.ok(
        r.err.some((l) => l.startsWith('CLOSING')),
        `${scenario.label}: command after closing must fail with CLOSING: ${JSON.stringify(r.err)}`,
      );
      assert.deepEqual(
        writesAfterTick,
        [],
        `${scenario.label}: command must not send CHECK or any other writing call after closing tick: ${JSON.stringify(writesAfterTick)}`,
      );
      assert.deepEqual(
        readProject(a, p0.projectId).slots[0],
        seatAfterTick,
        `${scenario.label}: command must leave seat exactly as the closing tick left it`,
      );
    });
  });
}

test('team continue racing closing between pre-check and modelAt stamp exits 7 with CLOSING without writing modelAt or sending PATCH', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['MODEL_FAILED']);
    const s1 = { ...seatOf(p0, 1), models: { orchestrator: 'model-a', agent: null }, reason: 'CHECK_TIMEOUT' };
    writeProject(a, { ...p0, slots: [s1] });
    assert.equal(s1.modelAt, undefined, 'fixture MODEL_FAILED seat must start without modelAt');

    const locksDir = path.resolve(path.join(stateDirOf(a), 'locks'));
    let injected = false;
    const res = await cli(a, ['team', 'continue', 'Child-1', '--force'], {
      now: NOW,
      ownId: MAIN,
      routes: modelCheckRoutes(childOf(1), 'model-a'),
      extraDeps: {
        fs: {
          lstat: async (p, ...args) => {
            if (!injected && path.resolve(String(p)) === locksDir) {
              injected = true;
              markClosing(a, p0.projectId);
            }
            return fsp.lstat(p, ...args);
          },
        },
      },
    });
    assert.equal(injected, true, 'lstat seam did not fire before the stamp lock of team continue');
    assert.equal(res.code, EXIT.REJECTED, `team continue racing closing before stamp must exit 7: ${JSON.stringify(res)}`);
    assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `team continue must report CLOSING: ${JSON.stringify(res.err)}`);
    assert.deepEqual(posts(res), [], `team continue stopped before stamp must send no PATCH or POST: ${JSON.stringify(res.calls)}`);
    const sAfter = seatOf(readProject(a, p0.projectId), 1);
    assert.equal(sAfter.modelAt, undefined, `modelAt must not be written when closing wins before stamp, got ${sAfter.modelAt}`);
    assert.equal(sAfter.state, 'MODEL_FAILED', `seat state must stay MODEL_FAILED, got ${sAfter.state}`);
  });
});

test('team continue racing closing after stamping modelAt and before PATCH exits 7 with CLOSING without sending PATCH', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['MODEL_FAILED']);
    const s1 = { ...seatOf(p0, 1), models: { orchestrator: 'model-a', agent: null }, reason: 'CHECK_TIMEOUT' };
    writeProject(a, { ...p0, slots: [s1] });

    let injected = false;
    const res = await cli(a, ['team', 'continue', 'Child-1', '--force'], {
      now: NOW,
      ownId: MAIN,
      routes: modelCheckRoutes(childOf(1), 'model-a'),
      afterRename: (dest) => {
        if (injected || path.resolve(String(dest)) !== path.resolve(projectFile(a, p0.projectId))) return;
        const cur = readProject(a, p0.projectId);
        if (seatOf(cur, 1)?.modelAt) {
          injected = true;
          markClosing(a, p0.projectId);
        }
      },
    });
    assert.equal(injected, true, 'afterRename seam did not observe the modelAt stamp write of team continue');
    assert.equal(res.code, EXIT.REJECTED, `team continue racing closing after stamp must exit 7: ${JSON.stringify(res)}`);
    assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `team continue must report CLOSING before PATCH: ${JSON.stringify(res.err)}`);
    assert.deepEqual(posts(res), [], `team continue must not send PATCH, CHECK, or ASSIGN after closing: ${JSON.stringify(res.calls)}`);
  });
});

test('team add (template and existing with model) racing closing before first write or before PATCH exits 7 with CLOSING without further writes', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const workFile = path.join(root, 'race-work.txt');
    fs.writeFileSync(workFile, 'task\n', 'utf8');

    // (a) template add: closing committed after pre-check, before first lock (DRAFT).
    {
      const h = newHome(root, 'tpl-before-first-lock');
      const p0 = await setupProject(h, []);
      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      const newChild = uid(41);
      let injected = false;
      const res = await cli(h, ['team', 'add', '--template', 'core-development-partner', '--model', 'model-a', '--agent-model', 'model-b'], {
        now: NOW,
        ownId: MAIN,
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newChild, computerId: 'comp-a' } },
          ...modelCheckRoutes(newChild, 'model-a'),
        },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (!injected && path.resolve(String(p)) === locksDir) {
                injected = true;
                markClosing(h, p0.projectId);
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      assert.equal(injected, true, 'template add (a): lstat seam did not fire before first lock');
      assert.equal(res.code, EXIT.REJECTED, `template add (a): must exit 7: ${JSON.stringify(res)}`);
      assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `template add (a): must report CLOSING: ${JSON.stringify(res.err)}`);
      assert.deepEqual(posts(res), [], `template add (a): must not create session or PATCH: ${JSON.stringify(res.calls)}`);
      assert.equal(readProject(h, p0.projectId).slots.length, 0, 'template add (a): must not add seat');
    }

    // (b) template add: closing committed after createWorkstream saves MODEL+modelAt, before PATCH.
    {
      const h = newHome(root, 'tpl-before-patch');
      const p0 = await setupProject(h, []);
      const newChild = uid(42);
      let injected = false;
      const res = await cli(h, ['team', 'add', '--template', 'core-development-partner', '--model', 'model-a', '--agent-model', 'model-b'], {
        now: NOW,
        ownId: MAIN,
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newChild, computerId: 'comp-a' } },
          ...modelCheckRoutes(newChild, 'model-a'),
        },
        afterRename: (dest) => {
          if (injected || path.resolve(String(dest)) !== path.resolve(projectFile(h, p0.projectId))) return;
          const cur = readProject(h, p0.projectId);
          if (cur.slots.some((s) => s.state === 'MODEL')) {
            injected = true;
            markClosing(h, p0.projectId);
          }
        },
      });
      assert.equal(injected, true, 'template add (b): afterRename did not observe MODEL write after createWorkstream');
      assert.equal(res.code, EXIT.REJECTED, `template add (b): must exit 7 before PATCH: ${JSON.stringify(res)}`);
      assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `template add (b): must report CLOSING before PATCH: ${JSON.stringify(res.err)}`);
      assert.equal(
        res.calls.filter((c) => c.method === 'PATCH').length,
        0,
        `template add (b): must not send PATCH after closing: ${JSON.stringify(res.calls)}`,
      );
      assert.equal(
        res.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(newChild)).length,
        0,
        `template add (b): must not send CHECK or ASSIGN after closing: ${JSON.stringify(res.calls)}`,
      );
    }

    // (c) existing with model: closing committed after pre-check, before first lock (MODEL+modelAt).
    {
      const h = newHome(root, 'ex-before-first-lock');
      const p0 = await setupProject(h, []);
      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      const targetId = uid(43);
      let injected = false;
      const res = await cli(h, ['team', 'add', '--existing', targetId, '--model', 'model-a', '--text-file', workFile, '--force'], {
        now: NOW,
        ownId: MAIN,
        routes: {
          [`GET ${HOME_PATH}`]: homeList(targetId),
          [`GET ${detailPath(targetId)}`]: { status: 200, json: { sessionId: targetId, title: 'Peer', status: 'running', computerId: 'comp-b' } },
          ...modelCheckRoutes(targetId, 'model-a'),
        },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (!injected && path.resolve(String(p)) === locksDir) {
                injected = true;
                markClosing(h, p0.projectId);
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      assert.equal(injected, true, 'existing with model (c): lstat seam did not fire before first lock');
      assert.equal(res.code, EXIT.REJECTED, `existing with model (c): must exit 7: ${JSON.stringify(res)}`);
      assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `existing with model (c): must report CLOSING: ${JSON.stringify(res.err)}`);
      assert.deepEqual(posts(res), [], `existing with model (c): must send no PATCH or POST: ${JSON.stringify(res.calls)}`);
      assert.equal(readProject(h, p0.projectId).slots.length, 0, 'existing with model (c): must not add seat or write modelAt');
    }

    // (d) existing with model: closing committed after first lock stamps MODEL+modelAt, before PATCH.
    {
      const h = newHome(root, 'ex-before-patch');
      const p0 = await setupProject(h, []);
      const targetId = uid(44);
      let injected = false;
      const res = await cli(h, ['team', 'add', '--existing', targetId, '--model', 'model-a', '--text-file', workFile, '--force'], {
        now: NOW,
        ownId: MAIN,
        routes: {
          [`GET ${HOME_PATH}`]: homeList(targetId),
          [`GET ${detailPath(targetId)}`]: { status: 200, json: { sessionId: targetId, title: 'Peer', status: 'running', computerId: 'comp-b' } },
          ...modelCheckRoutes(targetId, 'model-a'),
        },
        afterRename: (dest) => {
          if (injected || path.resolve(String(dest)) !== path.resolve(projectFile(h, p0.projectId))) return;
          const cur = readProject(h, p0.projectId);
          if (cur.slots.some((s) => s.state === 'MODEL')) {
            injected = true;
            markClosing(h, p0.projectId);
          }
        },
      });
      assert.equal(injected, true, 'existing with model (d): afterRename did not observe MODEL+modelAt stamp');
      assert.equal(res.code, EXIT.REJECTED, `existing with model (d): must exit 7 before PATCH: ${JSON.stringify(res)}`);
      assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `existing with model (d): must report CLOSING before PATCH: ${JSON.stringify(res.err)}`);
      assert.deepEqual(posts(res), [], `existing with model (d): must send no PATCH, CHECK, or ASSIGN after closing: ${JSON.stringify(res.calls)}`);
    }
  });
});

test('router notice to main carries projectId and ends FAILED(CLOSING) when project is closing, closed, or missing, while legacy notice without projectId still retries', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const queueNotice = async (name, extraStates = []) => {
      const h = newHome(root, name);
      const p0 = await setupProject(h, ['UNCLEAR', ...extraStates]);
      const slots = p0.slots.map((s, idx) => {
        if (idx === 0) {
          const { noticeAt: _n, ...withoutNotice } = s;
          return withoutNotice;
        }
        return s.state === 'ASSIGNING' ? { ...s, events: [assignEvent(p0, s, uid(600))] } : s;
      });
      writeProject(h, { ...p0, slots });
      const first = await tick(root, h, {
        now: T0 + MIN,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 429, json: {} } },
      });
      assertSilent(first);
      assert.equal(
        first.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)).length,
        1,
        `${name}: initial router notice must attempt 1 POST to main: ${show(first)}`,
      );
      const { file, data } = readSingleOutbox(h);
      assert.equal(
        data.projectId,
        p0.projectId,
        `${name}: router notice outbox entry must carry projectId (${p0.projectId}), got ${JSON.stringify(data.projectId)}`,
      );
      return { h, p0, file };
    };

    // 1) Project becomes closing after archived-main decision.
    {
      const { h, p0, file } = await queueNotice('notice-closing', ['ASSIGNING']);
      archiveMain(h);
      const close = await tick(root, h, { now: T0 + 2 * MIN, routes: archivedRoutes([]) });
      assertSilent(close);
      assert.equal(readProject(h, p0.projectId).closing?.reason, 'MAIN_ARCHIVED', show(close));

      const later = await tick(root, h, {
        now: T0 + 12 * MIN,
        routes: archivedRoutes([], { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } }),
      });
      assertSilent(later);
      assert.deepEqual(
        later.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)),
        [],
        `closing project must not retry router notice to archived main: ${show(later)}`,
      );
      assert.equal(
        JSON.parse(fs.readFileSync(file, 'utf8')).endState,
        'FAILED(CLOSING)',
        'closing project router notice must end with FAILED(CLOSING)',
      );
    }

    // 2) Project is already CLOSED.
    {
      const { h, p0, file } = await queueNotice('notice-closed');
      writeProject(h, { ...readProject(h, p0.projectId), status: 'CLOSED', closedAt: stampAt(T0 + 2 * MIN) });
      const later = await tick(root, h, {
        now: T0 + 12 * MIN,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
      });
      assertSilent(later);
      assert.deepEqual(
        later.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)),
        [],
        `CLOSED project must not retry router notice: ${show(later)}`,
      );
      assert.equal(
        JSON.parse(fs.readFileSync(file, 'utf8')).endState,
        'FAILED(CLOSING)',
        'CLOSED project router notice must end with FAILED(CLOSING)',
      );
    }

    // 3) Project file is missing.
    {
      const { h, p0, file } = await queueNotice('notice-missing-project');
      fs.unlinkSync(projectFile(h, p0.projectId));
      const later = await tick(root, h, {
        now: T0 + 12 * MIN,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
      });
      assertSilent(later);
      assert.deepEqual(
        later.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)),
        [],
        `missing project must not retry router notice: ${show(later)}`,
      );
      assert.equal(
        JSON.parse(fs.readFileSync(file, 'utf8')).endState,
        'FAILED(CLOSING)',
        'router notice for missing project must end with FAILED(CLOSING)',
      );
    }

    // 4) Legacy notice without projectId ends as FAILED(LEGACY_ENTRY) with 0 POSTs; free notice with projectId "-" still retries.
    {
      const { h, p0, file } = await queueNotice('notice-legacy');
      const { projectId: _omit, ...legacy } = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify(legacy, null, 2) + '\n', 'utf8');
      markClosing(h, p0.projectId);
      const later = await tick(root, h, {
        now: T0 + 12 * MIN,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
      });
      assertSilent(later);
      assert.equal(later.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)).length, 0);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).endState, 'FAILED(LEGACY_ENTRY)');
    }
  });
});

test('answer on a closing project and answer racing closing between pre-check and lock both exit 7 with CLOSING and post nothing', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const makeQuestion = (s1) => ({
      questionId: uid(650),
      eventId: uid(651),
      roleId: s1.roleId,
      childName: s1.name,
      sessionId: childOf(1),
      text: 'which port?',
      receivedAt: stampAt(T0),
      ack: null,
      answer: null,
    });

    // 1) Already closing before pre-check.
    {
      const h = newHome(root, 'answer-closing');
      const p0 = await setupProject(h, ['ACTIVE']);
      const q = makeQuestion(seatOf(p0, 1));
      markClosing(h, p0.projectId, { questions: [q] });
      const before = readProject(h, p0.projectId);

      const res = await cli(h, ['answer', q.questionId, '--source', 'user', 'use 8080'], {
        now: NOW,
        ownId: MAIN,
        routes: { [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: {} } },
      });
      assert.equal(res.code, EXIT.REJECTED, `answer on closing project must exit 7: ${JSON.stringify(res)}`);
      assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `answer on closing project must report CLOSING: ${JSON.stringify(res.err)}`);
      assert.deepEqual(posts(res), [], `answer on closing project must not POST ANSWER: ${JSON.stringify(res.calls)}`);
      assert.deepEqual(readProject(h, p0.projectId), before, 'answer on closing project must leave project unchanged');
    }

    // 2) Closing committed between prepareAnswer pre-check and runAnswer lock.
    {
      const h = newHome(root, 'answer-race');
      const p0 = await setupProject(h, ['ACTIVE']);
      const q = makeQuestion(seatOf(p0, 1));
      writeProject(h, { ...p0, questions: [q] });

      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      let injected = false;
      const res = await cli(h, ['answer', q.questionId, '--source', 'user', 'use 8080'], {
        now: NOW,
        ownId: MAIN,
        routes: { [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: {} } },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (!injected && path.resolve(String(p)) === locksDir) {
                injected = true;
                markClosing(h, p0.projectId);
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      assert.equal(injected, true, 'lstat seam did not fire between answer pre-check and runAnswer lock');
      assert.equal(res.code, EXIT.REJECTED, `answer racing closing must exit 7: ${JSON.stringify(res)}`);
      assert.ok(res.err.some((l) => l.startsWith('CLOSING')), `answer racing closing must report CLOSING under lock: ${JSON.stringify(res.err)}`);
      assert.deepEqual(posts(res), [], `answer racing closing must not POST ANSWER: ${JSON.stringify(res.calls)}`);
      const pAfter = readProject(h, p0.projectId);
      assert.equal(pAfter.questions[0].answer, null, 'question must remain unanswered when closing wins before lock');
      assert.equal(seatOf(pAfter, 1).events.length, 0, 'no ANSWER event may be saved when closing wins before lock');
    }
  });
});

test('closing project whose only work is a blocked ASSIGN needs no API key, never takes the OS lock, and is not listed as due', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root);
    const p0 = await setupProject(a, ['ASSIGNING']);
    const s1 = seatOf(p0, 1);
    const assignEvId = uid(660);
    const blockedAssign = slotEvent('ASSIGN', p0, s1, assignEvId, { planned: false });
    markClosing(a, p0.projectId, { slots: [{ ...s1, events: [blockedAssign] }] });

    const dueNow = T0 + 11 * MIN; // past 10-min retry spacing, well before 60-min deadline

    // 1) Tick without API key -> exit 0, silent, 0 REST.
    const rNoKey = await tick(root, a, { now: dueNow, routes: archivedRoutes([childOf(1)]), noKey: true });
    assertSilent(rNoKey);
    assert.equal(rNoKey.code, EXIT.OK, `tick with only blocked ASSIGN must exit 0 without API key: ${show(rNoKey)}`);
    assert.deepEqual(rNoKey.calls, [], `tick with only blocked ASSIGN must make 0 REST calls: ${show(rNoKey)}`);

    // 2) Tick while another process/handle holds the OS lock -> still exit 0 (never tries the lock).
    const lock = await acquireLock(stateDirOf(a), {
      fs: fsp,
      platform: process.platform,
      pid: process.pid,
      randomUUID: () => uid(777),
      now: () => new Date(dueNow),
      lockWaitMs: 0,
    });
    try {
      const rLocked = await spawnTick(root, a, { now: dueNow, routes: archivedRoutes([childOf(1)]) });
      assertSilent(rLocked);
      assert.equal(
        rLocked.code,
        EXIT.OK,
        `tick with only blocked ASSIGN must not try the OS lock and must exit 0 while lock is held: ${show(rLocked)}`,
      );
      assert.deepEqual(rLocked.calls, [], `tick with busy lock must make 0 REST calls: ${show(rLocked)}`);
    } finally {
      await lock.release();
    }

    // 3) status --dry / status --dry --json and status do not list or execute the blocked ASSIGN as due.
    const dryText = await cli(a, ['status', '--dry'], { now: dueNow, noKey: true });
    assert.equal(dryText.code, EXIT.OK, `status --dry must exit 0: ${JSON.stringify(dryText)}`);
    assert.ok(
      dryText.out.includes('dry: due events: 0'),
      `status --dry must report 0 due events for blocked ASSIGN, got ${JSON.stringify(dryText.out)}`,
    );
    assert.equal(
      dryText.out.some((l) => l.includes(assignEvId)),
      false,
      `status --dry must not list blocked ASSIGN ${assignEvId} as due: ${JSON.stringify(dryText.out)}`,
    );

    const dryJson = await cli(a, ['status', '--dry', '--json'], { now: dueNow, noKey: true });
    assert.equal(dryJson.code, EXIT.OK, `status --dry --json must exit 0: ${JSON.stringify(dryJson)}`);
    const parsedDry = JSON.parse(dryJson.out.join('\n'));
    assert.deepEqual(parsedDry.due, [], `status --dry --json must report empty due list: ${JSON.stringify(parsedDry)}`);

    const st = await cli(a, ['status'], { now: dueNow, noKey: true });
    assert.equal(st.code, EXIT.OK, `status with only blocked ASSIGN must exit 0 without API key: ${JSON.stringify(st)}`);
    assert.deepEqual(st.calls, [], `status must not retry blocked ASSIGN: ${JSON.stringify(st.calls)}`);
  });
});

test('slot-phase first send re-checks closing under lock: planned WORK on ACTIVE seat is skipped when closing commits after selection, while control without closing sends it', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const dueNow = T0 + 11 * MIN;
    const recentCheckAt = stampAt(dueNow - MIN);

    const runCase = async (name, injectClosing) => {
      const h = newHome(root, name);
      const p0 = await setupProject(h, ['ACTIVE']);
      const s1 = seatOf(p0, 1);
      const workEvId = uid(670);
      const plannedWork = slotEvent('WORK', p0, s1, workEvId, { planned: true });
      writeProject(h, { ...p0, mainCheckAt: recentCheckAt, slots: [{ ...s1, events: [plannedWork] }] });

      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      let lockCalls = 0;
      let seamHits = 0;
      let fetchesBeforeSeam = 0;
      let closingAtSeam = null;
      let attemptsAtSeam = null;

      const r = await cli(h, ['tick'], {
        now: dueNow,
        routes: { [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: {} } },
        onFetch: () => {
          if (seamHits === 0) fetchesBeforeSeam += 1;
        },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (path.resolve(String(p)) === locksDir) {
                lockCalls += 1;
                if (seamHits === 0) {
                  seamHits += 1;
                  const cur = readProject(h, p0.projectId);
                  closingAtSeam = cur.closing;
                  attemptsAtSeam = seatOf(cur, 1).events.find((e) => e.eventId === workEvId)?.attempts?.length ?? -1;
                  if (injectClosing) {
                    markClosing(h, p0.projectId, {
                      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: MAIN, at: stampAt(dueNow) },
                      mainCheckAt: recentCheckAt,
                    });
                  }
                }
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      return { h, p0, workEvId, r, lockCalls, seamHits, fetchesBeforeSeam, closingAtSeam, attemptsAtSeam };
    };

    // Race case: closing committed after slot selection and before the slot-phase lock.
    const raced = await runCase('first-send-race', true);
    assert.equal(raced.seamHits, 1, `seam must fire exactly once before slot-phase lock, got ${raced.seamHits}`);
    assert.equal(raced.closingAtSeam, undefined, 'project must not yet be closing when seam fires');
    assert.equal(raced.attemptsAtSeam, 0, 'planned WORK must still have 0 attempts when seam fires');
    assert.equal(raced.fetchesBeforeSeam, 0, 'no REST call may occur before the slot-phase lock seam');
    assert.equal(raced.r.code, EXIT.OK, `tick must exit 0: ${JSON.stringify(raced.r)}`);
    assert.deepEqual(raced.r.out, [], 'tick must write nothing to stdout');
    assert.deepEqual(raced.r.err, [], 'tick must write nothing to stderr');
    const sentTypes = raced.r.calls.filter((c) => c.method !== 'GET').map(headerTypeOf);
    assert.equal(
      sentTypes.some((t) => t === 'WORK' || t === 'ANSWER' || t === 'ASSIGN'),
      false,
      `tick must not send WORK, ANSWER, or ASSIGN after closing commits before lock: ${JSON.stringify(sentTypes)}`,
    );
    assert.deepEqual(sentTypes, ['RELEASE'], `only RELEASE may leave for ACTIVE seat: ${JSON.stringify(sentTypes)}`);
    const pAfter = readProject(raced.h, raced.p0.projectId);
    const workAfter = seatOf(pAfter, 1).events.find((e) => e.eventId === raced.workEvId);
    assert.equal(workAfter?.attempts?.length, 0, 'blocked planned WORK must have no new attempt');
    assert.equal(seatOf(pAfter, 1).state, 'RELEASING', 'ACTIVE seat must move to RELEASING with RELEASE');

    // Control case: same setup and seam position without injecting closing sends planned WORK.
    const ctrl = await runCase('first-send-control', false);
    assert.equal(ctrl.seamHits, 1, 'control seam must fire exactly once');
    assert.equal(ctrl.closingAtSeam, undefined, 'control project must not be closing at seam');
    assert.equal(ctrl.attemptsAtSeam, 0, 'control planned WORK must have 0 attempts at seam');
    assert.equal(ctrl.fetchesBeforeSeam, 0, 'control must make 0 REST calls before seam');
    assert.equal(ctrl.r.code, EXIT.OK, `control tick must exit 0: ${JSON.stringify(ctrl.r)}`);
    assert.deepEqual(ctrl.r.out, [], 'control tick must write nothing to stdout');
    assert.deepEqual(ctrl.r.err, [], 'control tick must write nothing to stderr');
    assert.deepEqual(
      ctrl.r.calls.filter((c) => c.method !== 'GET').map(headerTypeOf),
      ['WORK'],
      `control tick must send planned WORK: ${JSON.stringify(ctrl.r.calls)}`,
    );
    const pCtrl = readProject(ctrl.h, ctrl.p0.projectId);
    const ctrlWork = seatOf(pCtrl, 1).events.find((e) => e.eventId === ctrl.workEvId);
    assert.equal(ctrlWork?.attempts?.length, 1, 'control tick must record attempt 1 on planned WORK');
    assert.equal(ctrlWork?.endState, null, 'control planned WORK must remain open while awaiting ACK');
    assert.equal(seatOf(pCtrl, 1).state, 'ACTIVE', 'control seat must remain ACTIVE');
  });
});

test('slot-phase retry re-checks closing under lock: due WORK and ANSWER retries on ACTIVE seats are skipped when closing commits after selection, while control without closing retries both', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const dueNow = T0 + 11 * MIN;
    const recentCheckAt = stampAt(dueNow - MIN);

    const runCase = async (name, injectClosing) => {
      const h = newHome(root, name);
      const p0 = await setupProject(h, ['ACTIVE', 'ACTIVE']);
      const s1 = seatOf(p0, 1);
      const s2 = seatOf(p0, 2);
      const workEvId = uid(671);
      const answerEvId = uid(672);
      const dueWork = slotEvent('WORK', p0, s1, workEvId, { planned: false });
      const dueAnswer = slotEvent('ANSWER', p0, s2, answerEvId, { planned: false });
      writeProject(h, {
        ...p0,
        mainCheckAt: recentCheckAt,
        slots: [{ ...s1, events: [dueWork] }, { ...s2, events: [dueAnswer] }],
      });

      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      let lockCalls = 0;
      let seamHits = 0;
      let fetchesBeforeSeam = 0;
      let closingAtSeam = null;
      let workAttemptsAtSeam = null;
      let answerAttemptsAtSeam = null;

      const r = await cli(h, ['tick'], {
        now: dueNow,
        routes: {
          [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: {} },
          [`POST ${msgsPath(childOf(2))}`]: { status: 200, json: {} },
        },
        onFetch: () => {
          if (seamHits === 0) fetchesBeforeSeam += 1;
        },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (path.resolve(String(p)) === locksDir) {
                lockCalls += 1;
                if (seamHits === 0) {
                  seamHits += 1;
                  const cur = readProject(h, p0.projectId);
                  closingAtSeam = cur.closing;
                  workAttemptsAtSeam = seatOf(cur, 1).events.find((e) => e.eventId === workEvId)?.attempts?.length ?? -1;
                  answerAttemptsAtSeam = seatOf(cur, 2).events.find((e) => e.eventId === answerEvId)?.attempts?.length ?? -1;
                  if (injectClosing) {
                    markClosing(h, p0.projectId, {
                      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: MAIN, at: stampAt(dueNow) },
                      mainCheckAt: recentCheckAt,
                    });
                  }
                }
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      return {
        h, p0, workEvId, answerEvId, r, lockCalls, seamHits,
        fetchesBeforeSeam, closingAtSeam, workAttemptsAtSeam, answerAttemptsAtSeam,
      };
    };

    // Race case: closing committed after slot selection and before the slot-phase lock.
    const raced = await runCase('retry-active-race', true);
    assert.equal(raced.seamHits, 1, `seam must fire exactly once before slot-phase lock, got ${raced.seamHits}`);
    assert.equal(raced.closingAtSeam, undefined, 'project must not yet be closing when seam fires');
    assert.equal(raced.workAttemptsAtSeam, 1, 'due WORK must still have only its initial attempt when seam fires');
    assert.equal(raced.answerAttemptsAtSeam, 1, 'due ANSWER must still have only its initial attempt when seam fires');
    assert.equal(raced.fetchesBeforeSeam, 0, 'no REST call may occur before the slot-phase lock seam');
    assert.equal(raced.r.code, EXIT.OK, `tick must exit 0: ${JSON.stringify(raced.r)}`);
    assert.deepEqual(raced.r.out, [], 'tick must write nothing to stdout');
    assert.deepEqual(raced.r.err, [], 'tick must write nothing to stderr');
    const sentTypes = raced.r.calls.filter((c) => c.method !== 'GET').map(headerTypeOf);
    assert.equal(
      sentTypes.some((t) => t === 'WORK' || t === 'ANSWER' || t === 'ASSIGN'),
      false,
      `tick must not retry WORK, ANSWER, or ASSIGN after closing commits before lock: ${JSON.stringify(sentTypes)}`,
    );
    assert.deepEqual(sentTypes, ['RELEASE', 'RELEASE'], `only RELEASE may leave for the two ACTIVE seats: ${JSON.stringify(sentTypes)}`);
    const pAfter = readProject(raced.h, raced.p0.projectId);
    assert.equal(seatOf(pAfter, 1).events.find((e) => e.eventId === raced.workEvId)?.attempts?.length, 1, 'blocked WORK must have no new attempt');
    assert.equal(seatOf(pAfter, 2).events.find((e) => e.eventId === raced.answerEvId)?.attempts?.length, 1, 'blocked ANSWER must have no new attempt');
    assert.equal(seatOf(pAfter, 1).state, 'RELEASING', 'seat 1 must move to RELEASING');
    assert.equal(seatOf(pAfter, 2).state, 'RELEASING', 'seat 2 must move to RELEASING');

    // Control case: same setup and seam position without injecting closing retries both WORK and ANSWER.
    const ctrl = await runCase('retry-active-control', false);
    assert.equal(ctrl.seamHits, 1, 'control seam must fire exactly once');
    assert.equal(ctrl.closingAtSeam, undefined, 'control project must not be closing at seam');
    assert.equal(ctrl.workAttemptsAtSeam, 1, 'control WORK must have 1 attempt at seam');
    assert.equal(ctrl.answerAttemptsAtSeam, 1, 'control ANSWER must have 1 attempt at seam');
    assert.equal(ctrl.fetchesBeforeSeam, 0, 'control must make 0 REST calls before seam');
    assert.equal(ctrl.r.code, EXIT.OK, `control tick must exit 0: ${JSON.stringify(ctrl.r)}`);
    assert.deepEqual(ctrl.r.out, [], 'control tick must write nothing to stdout');
    assert.deepEqual(ctrl.r.err, [], 'control tick must write nothing to stderr');
    assert.deepEqual(
      ctrl.r.calls.filter((c) => c.method !== 'GET').map(headerTypeOf).sort(),
      ['ANSWER', 'WORK'],
      `control tick must retry both WORK and ANSWER: ${JSON.stringify(ctrl.r.calls)}`,
    );
    const pCtrl = readProject(ctrl.h, ctrl.p0.projectId);
    const ctrlWork = seatOf(pCtrl, 1).events.find((e) => e.eventId === ctrl.workEvId);
    const ctrlAnswer = seatOf(pCtrl, 2).events.find((e) => e.eventId === ctrl.answerEvId);
    assert.equal(ctrlWork?.attempts?.length, 2, 'control WORK must record attempt 2');
    assert.equal(ctrlAnswer?.attempts?.length, 2, 'control ANSWER must record attempt 2');
    assert.equal(ctrlWork?.endState, null, 'control WORK must remain open while awaiting ACK');
    assert.equal(ctrlAnswer?.endState, null, 'control ANSWER must remain open while awaiting ACK');
    assert.equal(seatOf(pCtrl, 1).state, 'ACTIVE', 'control seat 1 must remain ACTIVE');
    assert.equal(seatOf(pCtrl, 2).state, 'ACTIVE', 'control seat 2 must remain ACTIVE');
  });
});

test('slot-phase retry re-checks closing under lock: due ASSIGN retry after 429 on ASSIGNING seat is skipped when closing commits after selection, while control without closing retries it', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const dueNow = T0 + 11 * MIN;
    const recentCheckAt = stampAt(dueNow - MIN);

    const runCase = async (name, injectClosing) => {
      const h = newHome(root, name);
      const p0 = await setupProject(h, ['ASSIGNING']);
      const s1 = seatOf(p0, 1);
      const assignEvId = uid(673);
      const dueAssign = slotEvent('ASSIGN', p0, s1, assignEvId, { planned: false });
      writeProject(h, { ...p0, mainCheckAt: recentCheckAt, slots: [{ ...s1, events: [dueAssign] }] });

      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      let lockCalls = 0;
      let seamHits = 0;
      let fetchesBeforeSeam = 0;
      let closingAtSeam = null;
      let attemptsAtSeam = null;

      const r = await cli(h, ['tick'], {
        now: dueNow,
        routes: { [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: {} } },
        onFetch: () => {
          if (seamHits === 0) fetchesBeforeSeam += 1;
        },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (path.resolve(String(p)) === locksDir) {
                lockCalls += 1;
                if (seamHits === 0) {
                  seamHits += 1;
                  const cur = readProject(h, p0.projectId);
                  closingAtSeam = cur.closing;
                  attemptsAtSeam = seatOf(cur, 1).events.find((e) => e.eventId === assignEvId)?.attempts?.length ?? -1;
                  if (injectClosing) {
                    markClosing(h, p0.projectId, {
                      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: MAIN, at: stampAt(dueNow) },
                      mainCheckAt: recentCheckAt,
                    });
                  }
                }
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      return { h, p0, assignEvId, r, lockCalls, seamHits, fetchesBeforeSeam, closingAtSeam, attemptsAtSeam };
    };

    // Race case: closing committed after slot selection and before the slot-phase lock.
    const raced = await runCase('retry-assign-race', true);
    assert.equal(raced.seamHits, 1, `seam must fire exactly once before slot-phase lock, got ${raced.seamHits}`);
    assert.equal(raced.closingAtSeam, undefined, 'project must not yet be closing when seam fires');
    assert.equal(raced.attemptsAtSeam, 1, 'due ASSIGN must still have only its initial 429 attempt when seam fires');
    assert.equal(raced.fetchesBeforeSeam, 0, 'no REST call may occur before the slot-phase lock seam');
    assert.equal(raced.r.code, EXIT.OK, `tick must exit 0: ${JSON.stringify(raced.r)}`);
    assert.deepEqual(raced.r.out, [], 'tick must write nothing to stdout');
    assert.deepEqual(raced.r.err, [], 'tick must write nothing to stderr');
    assert.deepEqual(
      raced.r.calls,
      [],
      `tick must not retry ASSIGN or post anything when closing commits before lock: ${JSON.stringify(raced.r.calls)}`,
    );
    const pAfter = readProject(raced.h, raced.p0.projectId);
    assert.equal(seatOf(pAfter, 1).events.find((e) => e.eventId === raced.assignEvId)?.attempts?.length, 1, 'blocked ASSIGN must have no new attempt');
    assert.equal(seatOf(pAfter, 1).state, 'ASSIGNING', 'ASSIGNING seat must remain ASSIGNING until deadline');

    // Control case: same setup and seam position without injecting closing retries ASSIGN.
    const ctrl = await runCase('retry-assign-control', false);
    assert.equal(ctrl.seamHits, 1, 'control seam must fire exactly once');
    assert.equal(ctrl.closingAtSeam, undefined, 'control project must not be closing at seam');
    assert.equal(ctrl.attemptsAtSeam, 1, 'control ASSIGN must have 1 attempt at seam');
    assert.equal(ctrl.fetchesBeforeSeam, 0, 'control must make 0 REST calls before seam');
    assert.equal(ctrl.r.code, EXIT.OK, `control tick must exit 0: ${JSON.stringify(ctrl.r)}`);
    assert.deepEqual(ctrl.r.out, [], 'control tick must write nothing to stdout');
    assert.deepEqual(ctrl.r.err, [], 'control tick must write nothing to stderr');
    assert.deepEqual(
      ctrl.r.calls.filter((c) => c.method !== 'GET').map(headerTypeOf),
      ['ASSIGN'],
      `control tick must retry ASSIGN: ${JSON.stringify(ctrl.r.calls)}`,
    );
    const pCtrl = readProject(ctrl.h, ctrl.p0.projectId);
    const ctrlAssign = seatOf(pCtrl, 1).events.find((e) => e.eventId === ctrl.assignEvId);
    assert.equal(ctrlAssign?.attempts?.length, 2, 'control ASSIGN must record attempt 2');
    assert.equal(ctrlAssign?.endState, null, 'control ASSIGN must remain open while awaiting ACK');
    assert.equal(seatOf(pCtrl, 1).state, 'ASSIGNING', 'control seat must remain ASSIGNING');
  });
});

// ---------------------------------------------------------------------------
// Delivery boundary extensions: child question, project model set,
// lock-independent model check race, incomplete local scan, blocked outbox
// ---------------------------------------------------------------------------

function listOutboxFiles(home) {
  const dir = path.join(stateDirOf(home), 'outbox');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
}

async function setupSameHostChild(home, { child = childOf(1), assignEvId = uid(680) } = {}) {
  const p0 = await setupProject(home, ['ASSIGNING']);
  const s = seatOf(p0, 1);
  const assignMsg = buildMessage({
    typ: 'ASSIGN',
    eventId: assignEvId,
    projectId: p0.projectId,
    roleId: s.roleId,
    from: MAIN,
    target: child,
    name: p0.name,
    text: `project=${p0.name} mainHost=comp-a until=${stampAt(T0 + 60 * MIN)}`,
  });
  writeProject(home, { ...p0, slots: [{ ...s, hostComputerId: 'comp-a', events: [assignEvent(p0, s, assignEvId)] }] });
  const incoming = await cli(home, ['receive', assignMsg.body], {
    now: T0,
    ownId: child,
    routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
  });
  assert.equal(incoming.code, EXIT.OK, `child receive ASSIGN failed: ${JSON.stringify(incoming)}`);
  const ack = await cli(home, ['receive', buildReply({ typ: 'ACK', ref: assignEvId, from: child, target: MAIN })], {
    now: T0,
    ownId: MAIN,
  });
  assert.equal(ack.code, EXIT.OK, `main receive ACK failed: ${JSON.stringify(ack)}`);
  const pAfter = readProject(home, p0.projectId);
  // Clear the planned WORK queued by ACK so question commands do not trigger an unrelated slot lock.
  writeProject(home, { ...pAfter, slots: pAfter.slots.map((sl) => ({ ...sl, events: [] })) });
  return { p0: readProject(home, p0.projectId), child };
}

function runSyncTick(root, home, { now = T0 + MIN, routes = {}, uuidStart = 900, noKey = false } = {}) {
  return spawnChildSync(root, home, ['tick'], {
    now, routes, uuidStart, noKey, timeoutMs: 20000,
  });
}

// Runs a model-check command and triggers a real closing tick in a child process at the first
// point after the PATCH response where the OS lock is free (independent of any CHECK lock).
async function runLockIndependentModelRace(root, home, { p0, child, argv, ownId = MAIN, routes, now = T0 }) {
  archiveMain(home);
  let patchDone = false;
  let tickClosed = false;
  let tickRes = null;
  let projAfterTick = null;
  let seq = 2500;
  const writesAfterTick = [];
  const tickRoutes = archivedRoutes([child]);

  const tryCloseTick = () => {
    if (!patchDone || tickClosed) return;
    const res = runSyncTick(root, home, { now: now + MIN, routes: tickRoutes });
    if (res.code === EXIT.REJECTED) return; // OS lock still held by PATCH; retry at next hook
    tickRes = res;
    tickClosed = true;
    projAfterTick = readProject(home, p0.projectId);
  };

  const patchKey = `PATCH ${detailPath(child)}`;
  const origPatch = routes[patchKey];
  const wrappedRoutes = {
    ...routes,
    [patchKey]: async (rec) => {
      const spec = typeof origPatch === 'function' ? await origPatch(rec) : (origPatch ?? { status: 200, json: { ok: true } });
      patchDone = true;
      return spec;
    },
  };

  const wrapFsTrigger = (fn) => async (...args) => {
    tryCloseTick();
    return fn(...args);
  };

  const res = await cli(home, argv, {
    ownId,
    now,
    routes: wrappedRoutes,
    onFetch: (rec) => {
      if (patchDone && !tickClosed && rec.method !== 'GET') tryCloseTick();
      if (tickClosed && rec.method !== 'GET') writesAfterTick.push(rec);
    },
    extraDeps: {
      randomUUID: () => {
        tryCloseTick();
        return uid(++seq);
      },
      now: () => {
        tryCloseTick();
        return new Date(now);
      },
      fs: {
        lstat: wrapFsTrigger((...a) => fsp.lstat(...a)),
        readFile: wrapFsTrigger((...a) => fsp.readFile(...a)),
        readdir: wrapFsTrigger((...a) => fsp.readdir(...a)),
        realpath: wrapFsTrigger((...a) => fsp.realpath(...a)),
      },
    },
  });
  return { res, patchDone, tickClosed, tickRes, projAfterTick, writesAfterTick };
}

test('same-host child question is refused with CLOSING when closing commits before runQuestion lock or when seat is RELEASING after RELEASE 429', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    // 1) Closing decision lands between prepareQuestion pre-check and runQuestion lock.
    {
      const h = newHome(root, 'question-race');
      const { p0, child } = await setupSameHostChild(h);
      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      let injected = false;
      const q = await cli(h, ['question', 'Which interface?'], {
        now: T0 + 2 * MIN,
        ownId: child,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (!injected && path.resolve(String(p)) === locksDir) {
                injected = true;
                markClosing(h, p0.projectId);
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      assert.equal(injected, true, 'lstat seam did not fire between question pre-check and runQuestion lock');
      assert.equal(q.code, EXIT.REJECTED, `question racing closing must exit 7: ${JSON.stringify(q)}`);
      assert.ok(q.err.some((l) => l.startsWith('CLOSING')), `question racing closing must report CLOSING: ${JSON.stringify(q.err)}`);
      assert.deepEqual(posts(q), [], `question racing closing must send no POST: ${JSON.stringify(q.calls)}`);
      assert.deepEqual(listOutboxFiles(h), [], 'question racing closing must create no outbox entry');
    }

    // 2) Child on same host whose project is closing and seat is RELEASING after RELEASE HTTP 429.
    {
      const h = newHome(root, 'question-closing-429');
      const { p0, child } = await setupSameHostChild(h);
      archiveMain(h);
      const closeTick = await tick(root, h, {
        now: T0 + MIN,
        routes: archivedRoutes([child], { [`POST ${msgsPath(child)}`]: { status: 429, json: {} } }),
      });
      assertSilent(closeTick);
      const mid = readProject(h, p0.projectId);
      assert.equal(mid.closing?.reason, 'MAIN_ARCHIVED', `tick must mark project closing: ${show(closeTick)}`);
      assert.equal(seatOf(mid, 1).state, 'RELEASING', 'seat must be RELEASING after RELEASE 429');

      const q = await cli(h, ['question', 'Which interface?'], {
        now: T0 + 2 * MIN,
        ownId: child,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
      });
      assert.equal(q.code, EXIT.REJECTED, `question on closing project must exit 7: ${JSON.stringify(q)}`);
      assert.ok(q.err.some((l) => l.startsWith('CLOSING')), `question on closing project must report CLOSING: ${JSON.stringify(q.err)}`);
      assert.deepEqual(posts(q), [], `question on closing project must send no POST: ${JSON.stringify(q.calls)}`);
      assert.deepEqual(listOutboxFiles(h), [], 'question on closing project must create no outbox entry');
    }
  });
});

test('queued QUESTION after 429 before closing is never retried and ends FAILED(CLOSING) without an API key', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'question-queued-429');
    const { p0, child } = await setupSameHostChild(h);
    const q = await cli(h, ['question', 'Which port?'], {
      now: T0 + MIN,
      ownId: child,
      routes: { [`POST ${msgsPath(MAIN)}`]: { status: 429, json: {} } },
    });
    assert.equal(q.code, EXIT.PENDING, `initial QUESTION after 429 must exit 3: ${JSON.stringify(q)}`);
    assert.equal(q.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)).length, 1, 'initial QUESTION must attempt 1 POST');
    const { file, data } = readSingleOutbox(h);
    assert.equal(data.typ, 'QUESTION');
    assert.equal(data.projectId, p0.projectId, `QUESTION outbox entry must carry projectId (${p0.projectId}), got ${JSON.stringify(data.projectId)}`);
    assert.equal(data.endState, null);

    // Keep the project open in closing state with a ASSIGNING seat whose deadline is far out.
    const s1 = seatOf(p0, 1);
    const openAssign = { ...assignEvent(p0, s1, uid(681)), deadlineAt: stampAt(T0 + 120 * MIN) };
    markClosing(h, p0.projectId, { slots: [{ ...s1, state: 'ASSIGNING', events: [openAssign] }] });

    const later = await tick(root, h, {
      now: T0 + 12 * MIN,
      noKey: true,
      routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
    });
    assertSilent(later);
    assert.equal(later.code, EXIT.OK, `tick finalizing blocked QUESTION without API key must exit 0: ${show(later)}`);
    assert.deepEqual(later.calls, [], `tick must not retry blocked QUESTION: ${show(later)}`);
    const ended = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(ended.endState, 'FAILED(CLOSING)', `blocked QUESTION must end FAILED(CLOSING), got ${ended.endState}`);
    assert.equal(ended.attempts.length, 1, 'blocked QUESTION must not record a second attempt');
  });
});

test('question whose membership project is not in local state posts normally, carries projectId, and still retries after 429', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    // 1) Immediate 200 delivery.
    {
      const h = newHome(root, 'question-remote-ok');
      const { p0, child } = await setupSameHostChild(h);
      fs.unlinkSync(projectFile(h, p0.projectId));

      const q = await cli(h, ['question', 'Which branch?'], {
        now: T0 + MIN,
        ownId: child,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
      });
      assert.equal(q.code, EXIT.PENDING, `remote-project question must exit 3: ${JSON.stringify(q)}`);
      assert.equal(
        q.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN) && headerTypeOf(c) === 'QUESTION').length,
        1,
        `remote-project question must post QUESTION to main: ${JSON.stringify(q.calls)}`,
      );
      const { data } = readSingleOutbox(h);
      assert.equal(data.typ, 'QUESTION');
      assert.equal(data.projectId, p0.projectId, `remote-project QUESTION outbox entry must carry projectId (${p0.projectId}), got ${JSON.stringify(data.projectId)}`);
    }

    // 2) Queued after 429 -> still retries on a later tick because missing project is normal on another host.
    {
      const h = newHome(root, 'question-remote-retry');
      const { p0, child } = await setupSameHostChild(h);
      fs.unlinkSync(projectFile(h, p0.projectId));

      const q = await cli(h, ['question', 'Which branch?'], {
        now: T0 + MIN,
        ownId: child,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 429, json: {} } },
      });
      assert.equal(q.code, EXIT.PENDING, `remote-project question after 429 must exit 3: ${JSON.stringify(q)}`);
      const { file, data } = readSingleOutbox(h);
      assert.equal(data.projectId, p0.projectId);

      const retryTick = await tick(root, h, {
        now: T0 + 12 * MIN,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} } },
      });
      assertSilent(retryTick);
      assert.equal(
        retryTick.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN) && headerTypeOf(c) === 'QUESTION').length,
        1,
        `remote-project QUESTION must retry when due: ${show(retryTick)}`,
      );
      const after = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(after.attempts.length, 2, 'remote-project QUESTION must record retry attempt 2');
      assert.equal(after.endState, null, 'remote-project QUESTION must stay open after retry 200');
    }
  });
});

test('model set on a project seat is refused with CLOSING when project is already closing (main or third session), while a target without a local project seat succeeds', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const thirdSession = uid(999);
    const freeTarget = uid(88);

    // 1) Main runs model set on an ACTIVE child of an already-closing project -> 0 PATCH, exit 7.
    {
      const h = newHome(root, 'ms-closing-main');
      const p0 = await setupProject(h, ['ACTIVE']);
      const child = childOf(1);
      markClosing(h, p0.projectId);
      const before = readProject(h, p0.projectId);

      const r = await cli(h, ['model', 'set', child, 'model-a', '--force'], {
        now: NOW,
        ownId: MAIN,
        routes: modelCheckRoutes(child, 'model-a'),
      });
      assert.equal(r.code, EXIT.REJECTED, `model set by main on closing project seat must exit 7: ${JSON.stringify(r)}`);
      assert.ok(r.err.some((l) => l.startsWith('CLOSING')), `model set must report CLOSING: ${JSON.stringify(r.err)}`);
      assert.deepEqual(posts(r), [], `model set on closing project must send 0 PATCH/POST: ${JSON.stringify(r.calls)}`);
      assert.deepEqual(readProject(h, p0.projectId), before, 'project and seat model must remain unchanged');
    }

    // 2) Third session runs model set on that child of an already-closing project -> 0 PATCH, exit 7.
    {
      const h = newHome(root, 'ms-closing-third');
      const p0 = await setupProject(h, ['ACTIVE']);
      const child = childOf(1);
      markClosing(h, p0.projectId);
      const before = readProject(h, p0.projectId);

      const r = await cli(h, ['model', 'set', child, 'model-a', '--force'], {
        now: NOW,
        ownId: thirdSession,
        routes: modelCheckRoutes(child, 'model-a'),
      });
      assert.equal(r.code, EXIT.REJECTED, `model set by third session on closing project seat must exit 7: ${JSON.stringify(r)}`);
      assert.ok(r.err.some((l) => l.startsWith('CLOSING')), `third-session model set must report CLOSING: ${JSON.stringify(r.err)}`);
      assert.deepEqual(posts(r), [], `third-session model set on closing project must send 0 PATCH/POST: ${JSON.stringify(r.calls)}`);
      assert.deepEqual(readProject(h, p0.projectId), before, 'project and seat model must remain unchanged');
    }

    // 3) Control: target session without a seat in any local project -> PATCH, CHECK, exit 0.
    {
      const h = newHome(root, 'ms-control-free');
      const p0 = await setupProject(h, ['ACTIVE']);
      markClosing(h, p0.projectId);

      const r = await cli(h, ['model', 'set', freeTarget, 'model-a', '--force'], {
        now: NOW,
        ownId: MAIN,
        routes: modelCheckRoutes(freeTarget, 'model-a'),
      });
      assert.equal(r.code, EXIT.OK, `model set on target without local project seat must exit 0: ${JSON.stringify(r)}`);
      assert.equal(r.calls.some((c) => c.method === 'PATCH' && c.path === detailPath(freeTarget)), true, 'control model set must send PATCH');
      assert.equal(r.calls.some((c) => c.method === 'POST' && headerTypeOf(c) === 'CHECK'), true, 'control model set must send CHECK');
    }
  });
});

test('tick during model set PATCH on a project seat finds OS lock busy without deciding, and model set finishes normally', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'ms-tick-during-patch');
    const p0 = await setupProject(h, ['ACTIVE']);
    const child = childOf(1);
    archiveMain(h);

    let tickRan = false;
    let tickRes = null;
    let projBeforeTick = null;
    let projAfterTick = null;
    const r = await cli(h, ['model', 'set', child, 'model-a', '--force'], {
      now: T0,
      ownId: MAIN,
      routes: modelCheckRoutes(child, 'model-a'),
      onFetch: async (rec) => {
        if (rec.method === 'PATCH' && !tickRan) {
          tickRan = true;
          projBeforeTick = readProject(h, p0.projectId);
          tickRes = await cli(h, ['tick'], { now: T0 + MIN, routes: archivedRoutes([child]) });
          projAfterTick = readProject(h, p0.projectId);
        }
      },
    });
    assert.equal(tickRan, true, 'onFetch did not observe PATCH of model set');
    assert.equal(tickRes?.code, EXIT.REJECTED, `tick during model set PATCH must exit 7 (busy OS lock): ${JSON.stringify(tickRes)}`);
    assert.deepEqual(tickRes?.out, [], 'busy-lock tick must write nothing to stdout');
    assert.deepEqual(tickRes?.err, [], 'busy-lock tick must write nothing to stderr');
    assert.deepEqual(tickRes?.calls, [], 'busy-lock tick must make 0 REST calls');
    assert.deepEqual(projAfterTick, projBeforeTick, 'busy-lock tick during model set PATCH must leave project unchanged');
    assert.equal(r.code, EXIT.OK, `model set must finish normally with exit 0: ${JSON.stringify(r)}`);
    assert.equal(r.calls.some((c) => c.method === 'PATCH' && c.path === detailPath(child)), true, 'model set must send PATCH');
    assert.equal(r.calls.some((c) => c.method === 'POST' && headerTypeOf(c) === 'CHECK'), true, 'model set must send CHECK');
    assert.equal(seatOf(readProject(h, p0.projectId), 1).models.orchestrator, 'model-a', 'seat model must be updated after normal model set');
  });
});

test('third session model set on a project seat stops with CLOSING when closing lands after PATCH and before CHECK', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'ms-race-third');
    const p0 = await setupProject(h, ['ACTIVE']);
    const child = childOf(1);
    const thirdSession = uid(999);

    const race = await runLockIndependentModelRace(root, h, {
      p0,
      child,
      argv: ['model', 'set', child, 'model-a', '--force'],
      ownId: thirdSession,
      routes: modelCheckRoutes(child, 'model-a'),
    });
    assert.equal(race.patchDone, true, 'PATCH did not run');
    assert.equal(race.tickClosed, true, 'closing tick did not run after PATCH');
    assert.deepEqual(
      race.writesAfterTick,
      [],
      `third-session model set must not send CHECK after closing: ${JSON.stringify(race.writesAfterTick)}`,
    );
    assert.equal(race.res.code, EXIT.REJECTED, `third-session model set after closing must exit 7: ${JSON.stringify(race.res)}`);
    assert.ok(race.res.err.some((l) => l.startsWith('CLOSING')), `third-session model set must report CLOSING: ${JSON.stringify(race.res.err)}`);
    assert.equal(race.projAfterTick?.closing?.reason, 'MAIN_ARCHIVED', `tick must close archived-main project: ${show(race.tickRes)}`);
    assert.equal(seatOf(readProject(h, p0.projectId), 1).models.orchestrator, null, 'seat model must stay unchanged after refused model set');
  });
});

const lockIndependentScenarios = [
  ...modelCheckScenarios,
  {
    label: 'model set',
    setup: async (_root, a) => {
      const p0 = await setupProject(a, ['ACTIVE']);
      const child = childOf(1);
      return { p0, child, argv: ['model', 'set', child, 'model-a', '--force'], routes: modelCheckRoutes(child, 'model-a') };
    },
  },
];

for (const scenario of lockIndependentScenarios) {
  test(`lock-independent closing race after PATCH and before CHECK of ${scenario.label} sends only PATCH and exits 7 with CLOSING`, { timeout: CASE_MS }, async () => {
    await withRoot(async (root) => {
      const a = newHome(root);
      const { p0, child, argv, routes } = await scenario.setup(root, a);

      const race = await runLockIndependentModelRace(root, a, { p0, child, argv, ownId: MAIN, routes });
      assert.equal(race.patchDone, true, `${scenario.label}: PATCH did not run`);
      assert.equal(race.tickClosed, true, `${scenario.label}: closing tick did not run at unlocked point after PATCH`);
      assert.deepEqual(
        race.writesAfterTick,
        [],
        `${scenario.label}: must not send CHECK or any write after closing decision: ${JSON.stringify(race.writesAfterTick)}`,
      );
      assert.equal(
        race.res.calls.filter((c) => c.method === 'POST' && headerTypeOf(c) === 'CHECK').length,
        0,
        `${scenario.label}: CHECK must never be sent after closing decision: ${JSON.stringify(race.res.calls)}`,
      );
      assert.equal(race.res.code, EXIT.REJECTED, `${scenario.label}: must exit 7 after closing: ${JSON.stringify(race.res)}`);
      assert.ok(
        race.res.err.some((l) => l.startsWith('CLOSING')),
        `${scenario.label}: must report CLOSING: ${JSON.stringify(race.res.err)}`,
      );
      assert.equal(
        race.projAfterTick?.closing?.reason,
        'MAIN_ARCHIVED',
        `${scenario.label}: child tick must have decided closing: ${show(race.tickRes)}`,
      );
      const afterProj = readProject(a, p0.projectId);
      assert.deepEqual(
        afterProj.slots[0],
        race.projAfterTick.slots[0],
        `${scenario.label}: seat must stay as the closing tick left it`,
      );
      if (scenario.label === 'model set') {
        assert.equal(afterProj.slots[0].models.orchestrator, null, 'model set must leave seat model unchanged');
      }
    });
  });
}

const INCOMPLETE_SCAN_CASES = [
  {
    label: 'duplicate settings subfolder EPERM',
    prepare: (h, atCheckpoint) => {
      const visible = archiveMain(h);
      const hidden = path.join(sessionsDir(h), '-second-session-root');
      fs.mkdirSync(hidden, { recursive: true });
      const dupFile = path.join(hidden, `${MAIN}.settings.json`);
      if (atCheckpoint === 'precheck') {
        fs.writeFileSync(dupFile, JSON.stringify({ model: 'm' }, null, 2));
      }
      return {
        verifyPresent: () => { assert.ok(fs.existsSync(dupFile), 'duplicate settings file must exist on disk'); },
        fsHooks: (shouldFail) => ({
          readdir: async (dir, ...args) => {
            if (shouldFail() && path.resolve(String(dir)) === path.resolve(hidden)) {
              if (!fs.existsSync(dupFile)) fs.writeFileSync(dupFile, JSON.stringify({ model: 'm' }, null, 2));
              throw Object.assign(new Error('permission denied on duplicate settings subfolder'), { code: 'EPERM' });
            }
            return fsp.readdir(dir, ...args);
          },
        }),
        visible,
      };
    },
  },
  {
    label: 'sessions root EPERM',
    prepare: (h) => {
      const visible = archiveMain(h);
      const rootDir = sessionsDir(h);
      return {
        fsHooks: (shouldFail) => ({
          readdir: async (dir, ...args) => {
            if (shouldFail() && path.resolve(String(dir)) === path.resolve(rootDir)) {
              throw Object.assign(new Error('permission denied on sessions root'), { code: 'EPERM' });
            }
            return fsp.readdir(dir, ...args);
          },
        }),
        visible,
      };
    },
  },
  {
    label: 'matching settings file EPERM',
    prepare: (h) => {
      const visible = archiveMain(h);
      return {
        fsHooks: (shouldFail) => ({
          readFile: async (file, ...args) => {
            if (shouldFail() && path.resolve(String(file)) === path.resolve(visible)) {
              throw Object.assign(new Error('permission denied reading settings file'), { code: 'EPERM' });
            }
            return fsp.readFile(file, ...args);
          },
        }),
        visible,
      };
    },
  },
  {
    label: 'matching settings file vanishes ENOENT',
    prepare: (h) => {
      const visible = archiveMain(h);
      return {
        fsHooks: (shouldFail) => ({
          readFile: async (file, ...args) => {
            if (shouldFail() && path.resolve(String(file)) === path.resolve(visible)) {
              throw Object.assign(new Error('settings file vanished between listing and read'), { code: 'ENOENT' });
            }
            return fsp.readFile(file, ...args);
          },
        }),
        visible,
      };
    },
  },
  {
    label: 'listed subfolder vanishes ENOENT',
    prepare: (h) => {
      const visible = archiveMain(h);
      const vanishingDir = path.join(sessionsDir(h), '-vanishing-subfolder');
      fs.mkdirSync(vanishingDir, { recursive: true });
      return {
        fsHooks: (shouldFail) => ({
          readdir: async (dir, ...args) => {
            if (shouldFail() && path.resolve(String(dir)) === path.resolve(vanishingDir)) {
              throw Object.assign(new Error('listed subfolder vanished before listing'), { code: 'ENOENT' });
            }
            return fsp.readdir(dir, ...args);
          },
        }),
        visible,
      };
    },
  },
];

test('incomplete local archive scan at pre-check (EPERM and ENOENT) makes 0 REST calls and leaves project byte-identical', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    for (let i = 0; i < INCOMPLETE_SCAN_CASES.length; i += 1) {
      const sc = INCOMPLETE_SCAN_CASES[i];
      const h = newHome(root, `scan-pre-${i}`);
      const p0 = await setupProject(h, ['ACTIVE']);
      const projPath = projectFile(h, p0.projectId);
      const projBytesBefore = fs.readFileSync(projPath);
      const { fsHooks, verifyPresent } = sc.prepare(h, 'precheck');

      const r = await cli(h, ['tick'], {
        now: NOW,
        routes: archivedRoutes([childOf(1)]),
        extraDeps: { fs: fsHooks(() => true) },
      });
      verifyPresent?.();
      assert.equal(r.code, EXIT.OK, `${sc.label} (pre-check): tick must exit 0: ${JSON.stringify(r)}`);
      assert.deepEqual(r.out, [], `${sc.label} (pre-check): tick must write nothing to stdout`);
      assert.deepEqual(r.err, [], `${sc.label} (pre-check): tick must write nothing to stderr`);
      assert.deepEqual(r.calls, [], `${sc.label} (pre-check): must make 0 REST calls: ${JSON.stringify(r.calls)}`);
      assert.deepEqual(fs.readFileSync(projPath), projBytesBefore, `${sc.label} (pre-check): project file must remain byte-identical`);
      assert.equal(readProject(h, p0.projectId).closing, undefined, `${sc.label} (pre-check): must not set closing`);
      assert.equal(releaseCount(readProject(h, p0.projectId)), 0, `${sc.label} (pre-check): must create 0 RELEASE events`);
    }

    // Control: without scan errors, the same archived settings file closes the project.
    const hc = newHome(root, 'scan-pre-control');
    const pc = await setupProject(hc, ['ACTIVE']);
    archiveMain(hc);
    const rc = await cli(hc, ['tick'], { now: NOW, routes: archivedRoutes([childOf(1)]) });
    assert.equal(homeCalls(rc).length, 1, `control scan without errors must trigger Home read: ${JSON.stringify(rc)}`);
    assert.equal(readProject(hc, pc.projectId).closing?.reason, 'MAIN_ARCHIVED', 'control scan must mark project closing');
  });
});

test('incomplete local archive scan under stamp lock (EPERM and ENOENT) makes 0 REST calls and leaves project byte-identical', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    for (let i = 0; i < INCOMPLETE_SCAN_CASES.length; i += 1) {
      const sc = INCOMPLETE_SCAN_CASES[i];
      const h = newHome(root, `scan-stamp-${i}`);
      const p0 = await setupProject(h, ['ACTIVE']);
      const projPath = projectFile(h, p0.projectId);
      const projBytesBefore = fs.readFileSync(projPath);
      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      const { fsHooks, verifyPresent } = sc.prepare(h, 'stamp');

      let stampLockEntered = false;
      const baseHooks = fsHooks(() => stampLockEntered);
      const r = await cli(h, ['tick'], {
        now: NOW,
        routes: archivedRoutes([childOf(1)]),
        extraDeps: {
          fs: {
            ...baseHooks,
            lstat: async (p, ...args) => {
              if (path.resolve(String(p)) === locksDir) stampLockEntered = true;
              return fsp.lstat(p, ...args);
            },
          },
        },
      });
      assert.equal(stampLockEntered, true, `${sc.label} (stamp lock): tick did not enter stamp lock after passing pre-check`);
      verifyPresent?.();
      assert.equal(r.code, EXIT.OK, `${sc.label} (stamp lock): tick must exit 0: ${JSON.stringify(r)}`);
      assert.deepEqual(r.out, [], `${sc.label} (stamp lock): tick must write nothing to stdout`);
      assert.deepEqual(r.err, [], `${sc.label} (stamp lock): tick must write nothing to stderr`);
      assert.deepEqual(r.calls, [], `${sc.label} (stamp lock): must make 0 REST calls: ${JSON.stringify(r.calls)}`);
      assert.deepEqual(fs.readFileSync(projPath), projBytesBefore, `${sc.label} (stamp lock): project file must remain byte-identical`);
      assert.equal(readProject(h, p0.projectId).closing, undefined, `${sc.label} (stamp lock): must not set closing`);
      assert.equal(releaseCount(readProject(h, p0.projectId)), 0, `${sc.label} (stamp lock): must create 0 RELEASE events`);
    }
  });
});

test('incomplete local archive scan under decision lock (EPERM and ENOENT) leaves project open with 0 RELEASE after Home read', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    for (let i = 0; i < INCOMPLETE_SCAN_CASES.length; i += 1) {
      const sc = INCOMPLETE_SCAN_CASES[i];
      const h = newHome(root, `scan-decision-${i}`);
      const p0 = await setupProject(h, ['ACTIVE']);
      const projPath = projectFile(h, p0.projectId);
      const { fsHooks, verifyPresent } = sc.prepare(h, 'decision');

      let homeRead = false;
      let bytesAtHomeRead = null;
      const r = await cli(h, ['tick'], {
        now: NOW,
        routes: archivedRoutes([childOf(1)]),
        onFetch: (rec) => {
          if (rec.method === 'GET' && rec.path === HOME_PATH) {
            homeRead = true;
            bytesAtHomeRead = fs.readFileSync(projPath);
          }
        },
        extraDeps: { fs: fsHooks(() => homeRead) },
      });
      assert.equal(homeRead, true, `${sc.label} (decision lock): tick did not perform Home read before decision lock`);
      verifyPresent?.();
      assert.equal(r.code, EXIT.OK, `${sc.label} (decision lock): tick must exit 0: ${JSON.stringify(r)}`);
      assert.deepEqual(r.out, [], `${sc.label} (decision lock): tick must write nothing to stdout`);
      assert.deepEqual(r.err, [], `${sc.label} (decision lock): tick must write nothing to stderr`);
      assert.equal(homeCalls(r).length, 1, `${sc.label} (decision lock): expected 1 Home read: ${JSON.stringify(r.calls)}`);
      assert.deepEqual(posts(r), [], `${sc.label} (decision lock): must send no RELEASE or POST: ${JSON.stringify(r.calls)}`);
      assert.deepEqual(fs.readFileSync(projPath), bytesAtHomeRead, `${sc.label} (decision lock): project file must remain byte-identical after Home read`);
      const pAfter = readProject(h, p0.projectId);
      assert.equal(pAfter.closing, undefined, `${sc.label} (decision lock): must not set closing`);
      assert.deepEqual(withoutStamp(pAfter), withoutStamp(p0), `${sc.label} (decision lock): project content aside from stamp must be unchanged`);
      assert.equal(releaseCount(pAfter), 0, `${sc.label} (decision lock): must create 0 RELEASE events`);
    }
  });
});

async function assertBlockedOutboxLifecycle(root, h, { file, evId, checkNow, label }) {
  // 1) status --dry and status --dry --json list no retry or deadline line for the blocked entry.
  const dryText = await cli(h, ['status', '--dry'], { now: checkNow, noKey: true });
  assert.equal(dryText.code, EXIT.OK, `${label}: status --dry must exit 0: ${JSON.stringify(dryText)}`);
  assert.ok(dryText.out.includes('dry: due events: 0'), `${label}: status --dry must report 0 due events, got ${JSON.stringify(dryText.out)}`);
  assert.equal(
    dryText.out.some((l) => /^(retry|deadline)\b/.test(l) || l.includes(evId)),
    false,
    `${label}: status --dry must not list retry or deadline line for blocked entry: ${JSON.stringify(dryText.out)}`,
  );
  const dryJson = await cli(h, ['status', '--dry', '--json'], { now: checkNow, noKey: true });
  assert.equal(dryJson.code, EXIT.OK, `${label}: status --dry --json must exit 0: ${JSON.stringify(dryJson)}`);
  assert.deepEqual(JSON.parse(dryJson.out.join('\n')).due, [], `${label}: status --dry --json due must be empty`);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).endState, null, `${label}: --dry must leave entry untouched`);

  // 2) tick while another process holds the OS lock -> exit 0, silent, 0 REST, nothing written.
  const bytesBeforeLockTick = fs.readFileSync(file);
  const lock = await acquireLock(stateDirOf(h), {
    fs: fsp,
    platform: process.platform,
    pid: process.pid,
    randomUUID: () => uid(778),
    now: () => new Date(checkNow),
    lockWaitMs: 0,
  });
  try {
    const rLocked = await spawnTick(root, h, {
      now: checkNow,
      routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} }, [`GET ${msgsPath(MAIN)}`]: { status: 200, json: { messages: [] } } },
    });
    assertSilent(rLocked);
    assert.equal(rLocked.code, EXIT.OK, `${label}: tick with busy OS lock must exit 0: ${show(rLocked)}`);
    assert.deepEqual(rLocked.calls, [], `${label}: tick with busy OS lock must make 0 REST calls: ${show(rLocked)}`);
    assert.deepEqual(fs.readFileSync(file), bytesBeforeLockTick, `${label}: tick with busy OS lock must write nothing`);
  } finally {
    await lock.release();
  }

  // 3) tick without API key -> exit 0, silent, 0 REST, entry ends FAILED(CLOSING).
  const rNoKey = await tick(root, h, {
    now: checkNow,
    noKey: true,
    routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {} }, [`GET ${msgsPath(MAIN)}`]: { status: 200, json: { messages: [] } } },
  });
  assertSilent(rNoKey);
  assert.equal(rNoKey.code, EXIT.OK, `${label}: tick without API key must exit 0: ${show(rNoKey)}`);
  assert.deepEqual(rNoKey.calls, [], `${label}: tick without API key must make 0 REST calls (no retry, no history read): ${show(rNoKey)}`);
  const ended = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(ended.state, 'DONE', `${label}: blocked outbox entry must reach state DONE`);
  assert.equal(ended.endState, 'FAILED(CLOSING)', `${label}: blocked outbox entry must end FAILED(CLOSING), got ${ended.endState}`);
  assert.equal(ended.attempts.length, 1, `${label}: blocked outbox entry must have no second attempt`);
}

test('blocked router notice in a closing project (retry due, deadline passed, not yet due) is hidden from dry-run, skips busy lock silently, and finalizes locally without API key', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const timings = [
      ['retry-due', T0 + 12 * MIN],
      ['deadline-passed', T0 + 62 * MIN],
      ['not-yet-due', T0 + 3 * MIN],
    ];
    for (const [timing, checkNow] of timings) {
      const h = newHome(root, `blocked-notice-${timing}`);
      const p0 = await setupProject(h, ['UNCLEAR', 'ASSIGNING']);
      const { noticeAt: _n, ...s1NoNotice } = seatOf(p0, 1);
      const s2 = seatOf(p0, 2);
      const longAssign = { ...assignEvent(p0, s2, uid(685)), deadlineAt: stampAt(T0 + 180 * MIN) };
      writeProject(h, { ...p0, slots: [s1NoNotice, { ...s2, events: [longAssign] }] });

      const first = await tick(root, h, {
        now: T0 + MIN,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 429, json: {} } },
      });
      assertSilent(first);
      const { file, data } = readSingleOutbox(h);
      assert.equal(data.projectId, p0.projectId, `router notice (${timing}) must carry projectId`);
      markClosing(h, p0.projectId);

      await assertBlockedOutboxLifecycle(root, h, {
        file,
        evId: data.eventId,
        checkNow,
        label: `router-notice/${timing}`,
      });
    }
  });
});

test('blocked QUESTION entry with projectId in a closing project (retry due, deadline passed, not yet due) is hidden from dry-run, skips busy lock silently, and finalizes locally without API key', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const timings = [
      ['retry-due', T0 + 12 * MIN],
      ['deadline-passed', T0 + 62 * MIN],
      ['not-yet-due', T0 + 3 * MIN],
    ];
    for (const [timing, checkNow] of timings) {
      const h = newHome(root, `blocked-question-${timing}`);
      const { p0, child } = await setupSameHostChild(h);
      const q = await cli(h, ['question', 'Which config?'], {
        now: T0 + MIN,
        ownId: child,
        routes: { [`POST ${msgsPath(MAIN)}`]: { status: 429, json: {} } },
      });
      assert.equal(q.code, EXIT.PENDING, `initial QUESTION (${timing}) must exit 3: ${JSON.stringify(q)}`);
      const { file, data } = readSingleOutbox(h);
      assert.equal(data.typ, 'QUESTION');
      assert.equal(data.projectId, p0.projectId, `QUESTION (${timing}) must carry projectId`);

      // Keep project in closing state with a ASSIGNING seat whose deadline is far past checkNow.
      const s1 = seatOf(p0, 1);
      const longAssign = { ...assignEvent(p0, s1, uid(686)), deadlineAt: stampAt(T0 + 180 * MIN) };
      markClosing(h, p0.projectId, { slots: [{ ...s1, state: 'ASSIGNING', events: [longAssign] }] });

      await assertBlockedOutboxLifecycle(root, h, {
        file,
        evId: data.eventId,
        checkNow,
        label: `question/${timing}`,
      });
    }
  });
});

const writeCallsOf = (r) => r.calls
  .filter((c) => c.method !== 'GET')
  .map((c) => `${c.method} ${c.path}${c.method === 'POST' ? ` ${/^\[wsr\/1 (\w+) /.exec(c.body?.text ?? c.body?.prompt ?? '')?.[1] ?? '-'}` : ''}`);

test('model check lock holds across 405 transport fallback to execute so a racing tick cannot close before the fallback', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root);
    const p = await setupProject(h, ['MODEL']);
    const child = childOf(1);
    const s = seatOf(p, 1);
    writeProject(h, { ...p, slots: [{ ...s, models: { orchestrator: 'model-a', agent: null } }] });
    archiveMain(h);

    let during;
    let atFallback;
    let checkBody;
    const r = await cli(h, ['team', 'continue', 'Child-1', '--force'], {
      ownId: MAIN,
      routes: {
        [`PATCH ${detailPath(child)}`]: { status: 200 },
        [`POST ${msgsPath(child)}`]: async ({ body }) => {
          if (/^\[wsr\/1 CHECK /.test(body.text)) {
            during = await spawnTick(root, h, { now: T0 + MIN, routes: archivedRoutes([child]) });
            return { status: 405 };
          }
          return { status: 200 };
        },
        'POST /api/v0/droid/execute': ({ body }) => {
          checkBody = body.prompt;
          atFallback = readProject(h, p.projectId).closing?.reason ?? '-';
          return { status: 200 };
        },
        [`GET ${msgsPath(child)}`]: () => ({
          status: 200,
          json: {
            messages: [
              { role: 'user', seq: 1, text: checkBody },
              { role: 'assistant', seq: 2, modelId: 'model-a', text: 'ok' },
            ],
          },
        }),
      },
    });

    const methods = writeCallsOf(r);
    assert.deepEqual([during?.code, during?.calls, atFallback, r.code], [EXIT.REJECTED, [], '-', EXIT.OK]);
    assert.deepEqual(methods, [
      `PATCH ${detailPath(child)}`,
      `POST ${msgsPath(child)} CHECK`,
      'POST /api/v0/droid/execute CHECK',
      `POST ${msgsPath(child)} ASSIGN`,
    ]);
  });
});

test('model set re-classifies an initially seatless target under lock before CHECK and stops with CLOSING when the target becomes a seat of a closing project during PATCH', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root);
    const p = await setupProject(h, []);
    const child = childOf(1);
    const work = path.join(root, 'work.txt');
    fs.writeFileSync(work, 'Fixture work');

    let between;
    const r = await cli(h, ['model', 'set', child, 'model-a', '--force'], {
      ownId: MAIN,
      routes: modelCheckRoutes(child, 'model-a'),
      onFetch: async (call) => {
        if (call.method !== 'PATCH') return;
        let assign;
        const add = await cli(h, ['team', 'add', '--existing', child, '--model', 'unchanged', '--text-file', work], {
          ownId: MAIN,
          now: T0 + MIN,
          uuidStart: 300,
          routes: {
            [`GET ${HOME_PATH}`]: homeList(child),
            [`GET ${detailPath(child)}`]: { status: 200, json: { sessionId: child, title: 'Child', computerId: 'comp-a' } },
            [`POST ${msgsPath(child)}`]: ({ body }) => { assign = body.text; return { status: 200 }; },
          },
        });
        if (add.code !== 0) { between = { add: add.code, err: add.err }; return; }
        const accept = await cli(h, ['receive', assign], {
          ownId: child,
          now: T0 + MIN,
          routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200 } },
        });
        const ev = readProject(h, p.projectId).slots[0].events[0];
        const ack = await cli(h, ['receive', buildReply({ typ: 'ACK', ref: ev.eventId, from: child, target: MAIN })], {
          ownId: MAIN,
          now: T0 + MIN,
          uuidStart: 450,
          routes: { [`POST ${msgsPath(child)}`]: { status: 200 } },
        });
        const active = readProject(h, p.projectId).slots[0].state;
        archiveMain(h);
        const t = await tick(root, h, {
          now: T0 + 2 * MIN,
          routes: archivedRoutes([child], { [`POST ${msgsPath(child)}`]: { status: 429 } }),
        });
        const at = readProject(h, p.projectId);
        between = {
          add: add.code,
          accept: accept.code,
          ack: ack.code,
          active,
          tick: t.code,
          reason: at.closing?.reason,
          seat: at.slots[0].state,
        };
      },
    });

    assert.deepEqual(between, {
      add: EXIT.OK,
      accept: EXIT.OK,
      ack: EXIT.OK,
      active: 'ACTIVE',
      tick: EXIT.OK,
      reason: 'MAIN_ARCHIVED',
      seat: 'RELEASING',
    });
    assert.deepEqual(
      { exit: r.code, writes: writeCallsOf(r) },
      { exit: EXIT.REJECTED, writes: [`PATCH ${detailPath(child)}`] },
    );
    assert.match(r.err.join('\n'), /CLOSING/);
  });
});

test('resumed tick acquires a separate OS lock per queued RELEASE in processDueSlots', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'resumed-rel-locks');
    const p0 = await setupProject(h, ['ACTIVE', 'ACTIVE', 'ACTIVE']);
    archiveMain(h);

    // Tick 1: closes project, queues 3 RELEASE events, exhausts budget right after the first POST.
    let perfMs = 0;
    const r1 = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([childOf(1), childOf(2), childOf(3)]),
      onFetch: (rec) => {
        if (rec.method === 'POST') perfMs = 200;
      },
      extraDeps: { tickBudgetMs: 100, perfNow: () => perfMs },
    });
    assert.equal(r1.code, EXIT.OK, JSON.stringify(r1));
    assert.deepEqual(r1.out, []);
    assert.deepEqual(r1.err, []);
    assert.equal(r1.calls.filter((c) => c.method === 'POST').length, 1, `tick 1 must send only 1 RELEASE before budget runs out: ${JSON.stringify(r1.calls)}`);
    const p1 = readProject(h, p0.projectId);
    assert.equal(p1.closing?.reason, 'MAIN_ARCHIVED');
    assert.equal(seatOf(p1, 1).events.filter((e) => e.typ === 'RELEASE')[0]?.attempts.length, 1);
    assert.equal(seatOf(p1, 2).events.filter((e) => e.typ === 'RELEASE')[0]?.attempts.length, 0);
    assert.equal(seatOf(p1, 3).events.filter((e) => e.typ === 'RELEASE')[0]?.attempts.length, 0);

    // Tick 2: resumed tick processes the 2 remaining queued RELEASE events via processDueSlots.
    const stateDir = stateDirOf(h);
    const locksDir = path.resolve(path.join(stateDir, 'locks'));
    const trace = [];
    const lockHeldDuringPosts = [];
    let lockCalls = 0;
    let lockFreeBeforeSecond = false;
    let probeSeq = 780;
    const probeLock = () => acquireLock(stateDir, {
      fs: fsp,
      platform: process.platform,
      pid: process.pid,
      randomUUID: () => uid(++probeSeq),
      now: () => new Date(NOW + MIN),
      lockWaitMs: 0,
    });

    const r2 = await cli(h, ['tick'], {
      now: NOW + MIN,
      routes: archivedRoutes([childOf(2), childOf(3)]),
      onFetch: async (rec) => {
        if (rec.method === 'POST' && /^\[wsr\/1 RELEASE /.test(rec.body?.text ?? '')) {
          trace.push(`POST:${rec.path}`);
          let held = false;
          try {
            const probe = await probeLock();
            await probe.release();
          } catch (err) {
            held = err?.code === 'LOCK_BUSY';
          }
          lockHeldDuringPosts.push(held);
        }
      },
      extraDeps: {
        fs: {
          lstat: async (p, ...args) => {
            if (path.resolve(String(p)) === locksDir) {
              lockCalls += 1;
              trace.push('LOCK');
              if (lockCalls === 2) {
                const probe = await probeLock();
                await probe.release();
                lockFreeBeforeSecond = true;
              }
            }
            return fsp.lstat(p, ...args);
          },
        },
      },
    });

    assert.equal(r2.code, EXIT.OK, JSON.stringify(r2));
    assert.deepEqual(r2.out, []);
    assert.deepEqual(r2.err, []);
    assert.ok(lockCalls >= 2, `expected one lock per queued RELEASE (>= 2), got ${lockCalls}; trace=${JSON.stringify(trace)}`);
    assert.deepEqual(
      trace,
      ['LOCK', `POST:${msgsPath(childOf(2))}`, 'LOCK', `POST:${msgsPath(childOf(3))}`],
      `OS lock must be acquired and released per RELEASE, not held across both POSTs`,
    );
    assert.equal(lockFreeBeforeSecond, true, 'OS lock must be released between the first and second RELEASE POST');
    assert.deepEqual(lockHeldDuringPosts, [true, true], 'OS lock must be held during each RELEASE POST');

    const p2 = readProject(h, p0.projectId);
    for (const n of [1, 2, 3]) {
      const rels = seatOf(p2, n).events.filter((e) => e.typ === 'RELEASE');
      assert.equal(rels.length, 1, `seat ${n} must have exactly one RELEASE event`);
      assert.equal(rels[0].attempts.length, 1, `seat ${n} RELEASE must have exactly one attempt`);
      assert.equal(rels[0].attempts[0].class, 'accepted', `seat ${n} RELEASE attempt must be accepted`);
      assert.equal(rels[0].state, 'OPEN', `seat ${n} RELEASE must be OPEN`);
    }
    const allPosts = [...r1.calls, ...r2.calls].filter((c) => c.method === 'POST');
    assert.equal(allPosts.length, 3, `expected 3 RELEASE POSTs total: ${JSON.stringify(allPosts)}`);
  });
});

test('model set does not recreate a state directory moved aside after runCheck checkStateDir', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const child = childOf(1);
    for (const timing of ['after-checkStateDir', 'before-os-lock']) {
      const h = newHome(root, `ms-moved-${timing}`);
      await setupProject(h, []);
      const stateDir = stateDirOf(h);
      const movedAside = path.join(root, `moved-${timing}`);
      const triggerPath = timing === 'after-checkStateDir'
        ? path.resolve(stateDir)
        : path.resolve(path.join(stateDir, 'locks'));

      let patchDone = false;
      let moved = false;
      const r = await cli(h, ['model', 'set', child, 'model-a', '--force'], {
        ownId: MAIN,
        routes: modelCheckRoutes(child, 'model-a'),
        onFetch: (rec) => {
          if (rec.method === 'PATCH') patchDone = true;
        },
        extraDeps: {
          fs: {
            lstat: async (p, ...args) => {
              if (patchDone && !moved && path.resolve(String(p)) === triggerPath) {
                moved = true;
                try {
                  return await fsp.lstat(p, ...args);
                } finally {
                  fs.renameSync(stateDir, movedAside);
                }
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });

      assert.equal(moved, true, `${timing}: seam did not trigger`);
      assert.equal(r.code, EXIT.OK, `${timing}: model set must succeed: ${JSON.stringify(r)}`);
      assert.equal(fs.existsSync(stateDir), false, `${timing}: state directory must stay absent after being moved aside`);
      assert.equal(fs.existsSync(path.join(stateDir, 'format.json')), false, `${timing}: format.json must not be initialized`);
      assert.equal(fs.existsSync(movedAside), true, `${timing}: moved-aside directory must still exist`);
    }

    // Verify darwin tryOsLock ifExists path uses non-recursive mkdir and treats ENOENT as absent without recreating dir.
    const fakeHome = '/fake-darwin-home';
    const fakeStateDir = path.posix.join(fakeHome, STATE_DIR_NAME);
    const fakeLocksDir = path.posix.join(fakeStateDir, 'locks');
    let stateExists = true;
    const mkdirCalls = [];
    let absentCalled = false;
    let fnCalled = false;
    const darwinDeps = {
      os: { userInfo: () => ({ homedir: fakeHome, username: 'test' }), homedir: () => fakeHome },
      platform: 'darwin',
      env: {},
      pid: process.pid,
      now: () => new Date(NOW),
      randomUUID: () => uid(790),
      fs: {
        lstat: async (p) => {
          if (p === fakeStateDir) {
            if (stateExists) return { isDirectory: () => true, isSymbolicLink: () => false };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          if (p === fakeLocksDir) {
            stateExists = false;
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        readFile: async () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        mkdir: async (p, opts) => {
          mkdirCalls.push({ p, opts });
          if (opts?.recursive) return undefined;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        open: async () => {
          throw new Error('open should not be called when non-recursive mkdir returns ENOENT');
        },
      },
    };
    const res = await withState([], darwinDeps, async () => {
      fnCalled = true;
      return 'ran-fn';
    }, {
      ifExists: true,
      onAbsent: () => {
        absentCalled = true;
        return 'ran-absent';
      },
    });
    assert.equal(res, 'ran-absent');
    assert.equal(absentCalled, true);
    assert.equal(fnCalled, false);
    assert.deepEqual(mkdirCalls, [{ p: fakeLocksDir, opts: undefined }]);
  });
});

test('resumed tick re-checks overBudget inside per-RELEASE lock and skips sending when budget expires during lock acquisition', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'resumed-rel-budget-in-lock');
    const p0 = await setupProject(h, ['ACTIVE', 'ACTIVE', 'ACTIVE']);
    archiveMain(h);

    // Tick 1: queues 3 RELEASE events, exhausts budget right after seat 1 POST, leaving seats 2 and 3 unsent.
    let perf1 = 0;
    const r1 = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([childOf(1), childOf(2), childOf(3)]),
      onFetch: (rec) => { if (rec.method === 'POST') perf1 = 200; },
      extraDeps: { tickBudgetMs: 100, perfNow: () => perf1 },
    });
    assert.equal(r1.code, EXIT.OK, JSON.stringify(r1));
    assert.equal(r1.calls.filter((c) => c.method === 'POST').length, 1);

    // Tick 2: budget expires during lock acquisition (lstat on locksDir) for the 2nd queued RELEASE (seat 3).
    const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
    let perf2 = 0;
    let lockCalls = 0;
    const r2 = await cli(h, ['tick'], {
      now: NOW + MIN,
      routes: archivedRoutes([childOf(2), childOf(3)]),
      extraDeps: {
        tickBudgetMs: 100,
        perfNow: () => perf2,
        fs: {
          lstat: async (p, ...args) => {
            if (path.resolve(String(p)) === locksDir) {
              lockCalls += 1;
              if (lockCalls === 2) perf2 = 150;
            }
            return fsp.lstat(p, ...args);
          },
        },
      },
    });

    assert.equal(r2.code, EXIT.OK, JSON.stringify(r2));
    assert.equal(lockCalls, 2, `expected 2 lock attempts before budget expired inside 2nd lock, got ${lockCalls}`);
    const r2Posts = r2.calls.filter((c) => c.method === 'POST');
    assert.equal(r2Posts.length, 1, `2nd RELEASE must not be posted when budget expires during lock acquisition: ${JSON.stringify(r2Posts)}`);
    assert.equal(r2Posts[0].path, msgsPath(childOf(2)));

    const p2 = readProject(h, p0.projectId);
    assert.equal(seatOf(p2, 2).events.filter((e) => e.typ === 'RELEASE')[0]?.attempts.length, 1);
    assert.equal(seatOf(p2, 3).events.filter((e) => e.typ === 'RELEASE')[0]?.attempts.length, 0, 'seat 3 RELEASE attempts must remain 0');
  });
});

test('processDueSlots preserves phase order: due RELEASE runs before planned WORK under tight budget', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'phase-order-release-before-work');
    const p0 = await setupProject(h, ['ASSIGNING', 'ACTIVE']);
    const s1 = seatOf(p0, 1);
    const s2 = seatOf(p0, 2);
    const endedAssign = {
      ...assignEvent(p0, s1, uid(690)),
      deadlineAt: stampAt(T0 + 2 * MIN),
      state: 'DONE',
      endState: 'UNCLEAR',
    };
    const workEvId = uid(691);
    const workMsg = buildMessage({
      typ: 'WORK', eventId: workEvId, projectId: p0.projectId, from: MAIN,
      target: s2.sessionId, roleId: s2.roleId, name: p0.name, text: 'planned task',
    });
    const plannedWork = {
      eventId: workEvId, typ: 'WORK', kind: 'slot',
      target: { sessionId: s2.sessionId, name: s2.name },
      header: workMsg.header, body: workMsg.body,
      createdAt: stampAt(T0), firstAttemptAt: null, deadlineAt: null,
      attempts: [], state: 'PLANNED', endState: null, log: [],
    };
    writeProject(h, {
      ...p0,
      slots: [
        { ...s1, events: [endedAssign] },
        { ...s2, events: [plannedWork] },
      ],
    });

    let perfMs = 0;
    const r = await cli(h, ['tick'], {
      now: NOW,
      routes: {
        [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: { ok: true } },
        [`POST ${msgsPath(childOf(2))}`]: { status: 200, json: { ok: true } },
      },
      onFetch: (rec) => {
        if (rec.method === 'POST') perfMs = 200;
      },
      extraDeps: { tickBudgetMs: 100, perfNow: () => perfMs },
    });

    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    const postCalls = r.calls.filter((c) => c.method === 'POST');
    assert.equal(postCalls.length, 1, `budget allows only 1 POST: ${JSON.stringify(postCalls)}`);
    assert.equal(postCalls[0].path, msgsPath(childOf(1)), `expected RELEASE to seat 1 before WORK to seat 2, got ${JSON.stringify(postCalls)}`);
    assert.match(postCalls[0].body?.text ?? '', /^\[wsr\/1 RELEASE /);
    assert.equal(workPosts(r).length, 0, `WORK must not be posted before due RELEASE: ${JSON.stringify(postCalls)}`);

    const p1 = readProject(h, p0.projectId);
    assert.equal(seatOf(p1, 1).state, 'RELEASING');
    assert.equal(seatOf(p1, 1).events.filter((e) => e.typ === 'RELEASE').length, 1);
    assert.equal(seatOf(p1, 2).events.find((e) => e.eventId === workEvId)?.attempts.length, 0);
  });
});

test('processDueSlots orders all four seat message kinds and respects budget at every lock and POST boundary', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const p1 = `POST:${msgsPath(childOf(1))}`;
    const p2 = `POST:${msgsPath(childOf(2))}`;
    const p3 = `POST:${msgsPath(childOf(3))}`;
    const p4 = `POST:${msgsPath(childOf(4))}`;
    const cases = [
      {
        name: 'no-budget-limit',
        trace: ['LOCK', p4, p3, 'LOCK', p2, 'LOCK', p1],
        attempts: [2, 1, 2, 1],
      },
      {
        name: 'budget-exhausted-before-first-lock',
        exhaustBeforeSlots: true,
        trace: [],
        attempts: [1, 0, 1, 0],
      },
      {
        name: 'budget-exhausted-during-first-lock',
        exhaustOnLock: 1,
        trace: ['LOCK'],
        attempts: [1, 0, 1, 0],
      },
      {
        name: 'budget-exhausted-during-seat-4-post',
        exhaustOnPost: msgsPath(childOf(4)),
        trace: ['LOCK', p4],
        attempts: [1, 0, 1, 1],
      },
      {
        name: 'budget-exhausted-during-seat-3-post',
        exhaustOnPost: msgsPath(childOf(3)),
        trace: ['LOCK', p4, p3],
        attempts: [1, 0, 2, 1],
      },
      {
        name: 'budget-exhausted-during-seat-2-lock',
        exhaustOnLock: 2,
        trace: ['LOCK', p4, p3, 'LOCK'],
        attempts: [1, 0, 2, 1],
      },
      {
        name: 'budget-exhausted-during-seat-2-post',
        exhaustOnPost: msgsPath(childOf(2)),
        trace: ['LOCK', p4, p3, 'LOCK', p2],
        attempts: [1, 1, 2, 1],
      },
      {
        name: 'budget-exhausted-during-seat-1-lock',
        exhaustOnLock: 3,
        trace: ['LOCK', p4, p3, 'LOCK', p2, 'LOCK'],
        attempts: [1, 1, 2, 1],
      },
    ];

    const makeSeatEv = (typ, proj, s, eventId, planned) => {
      const at = stampAt(T0);
      const msg = buildMessage({
        typ, eventId, projectId: proj.projectId, from: MAIN,
        target: s.sessionId, roleId: s.roleId, name: proj.name,
        text: typ === 'RELEASE' ? `project=${proj.name}` : 'do the work',
      });
      return {
        eventId, typ, kind: 'slot',
        target: { sessionId: s.sessionId, name: s.name },
        header: msg.header, body: msg.body,
        createdAt: at,
        firstAttemptAt: planned ? null : at,
        deadlineAt: planned ? null : stampAt(T0 + 60 * MIN),
        attempts: planned ? [] : [{ k: 1, at, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
        state: planned ? 'PLANNED' : 'OPEN',
        endState: null, log: [],
      };
    };

    for (const c of cases) {
      const h = newHome(root, c.name);
      const proj = await setupProject(h, ['RELEASING', 'RELEASING', 'ACTIVE', 'ACTIVE']);
      const s1 = seatOf(proj, 1);
      const s2 = seatOf(proj, 2);
      const s3 = seatOf(proj, 3);
      const s4 = seatOf(proj, 4);
      writeProject(h, {
        ...proj,
        slots: [
          { ...s1, events: [makeSeatEv('RELEASE', proj, s1, uid(692), false)] },
          { ...s2, events: [makeSeatEv('RELEASE', proj, s2, uid(693), true)] },
          { ...s3, events: [makeSeatEv('WORK', proj, s3, uid(694), false)] },
          { ...s4, events: [makeSeatEv('WORK', proj, s4, uid(695), true)] },
        ],
      });

      const locksDir = path.resolve(path.join(stateDirOf(h), 'locks'));
      const trace = [];
      let lockCalls = 0;
      let perfMs = 0;
      const r = await cli(h, ['tick'], {
        // 15 minutes after T0 makes the 10-minute 429 retries due while staying well before the 60-minute deadline.
        now: T0 + 15 * MIN,
        routes: {
          [`POST ${msgsPath(childOf(1))}`]: { status: 200, json: { ok: true } },
          [`POST ${msgsPath(childOf(2))}`]: { status: 200, json: { ok: true } },
          [`POST ${msgsPath(childOf(3))}`]: { status: 200, json: { ok: true } },
          [`POST ${msgsPath(childOf(4))}`]: { status: 200, json: { ok: true } },
        },
        onFetch: (rec) => {
          if (rec.method === 'POST') {
            trace.push(`POST:${rec.path}`);
            if (c.exhaustOnPost === rec.path) perfMs = 200;
          }
        },
        extraDeps: {
          ...(c.exhaustBeforeSlots || c.exhaustOnPost || c.exhaustOnLock ? { tickBudgetMs: 100, perfNow: () => perfMs } : {}),
          ...(c.exhaustBeforeSlots ? { processDueSlots: (ctx) => { perfMs = 200; return processDueSlots(ctx); } } : {}),
          fs: {
            lstat: async (p, ...args) => {
              if (path.resolve(String(p)) === locksDir) {
                lockCalls += 1;
                trace.push('LOCK');
                if (c.exhaustOnLock === lockCalls) perfMs = 200;
              }
              return fsp.lstat(p, ...args);
            },
          },
        },
      });

      assert.equal(r.code, EXIT.OK, `${c.name}: expected exit 0, got ${JSON.stringify(r)}`);
      assert.deepEqual(r.out, [], `${c.name}: expected empty stdout`);
      assert.deepEqual(r.err, [], `${c.name}: expected empty stderr`);
      assert.deepEqual(trace, c.trace, `${c.name}: unexpected lock/POST trace`);
      const after = readProject(h, proj.projectId);
      const gotAttempts = [1, 2, 3, 4].map((n) => seatOf(after, n).events[0].attempts.length);
      assert.deepEqual(gotAttempts, c.attempts, `${c.name}: unexpected attempt counts per seat`);
    }
  });
});

test('model set does not recreate a state directory moved aside after OS lock acquisition and before readFormat completes', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'ms-moved-after-lock');
    await setupProject(h, []);
    const child = childOf(1);
    const stateDir = stateDirOf(h);
    const formatPath = path.resolve(path.join(stateDir, 'format.json'));
    const movedAside = path.join(root, 'moved-after-lock');

    let patchDone = false;
    let formatReadsAfterPatch = 0;
    let moved = false;
    let lockHeldAtMove = false;

    const r = await cli(h, ['model', 'set', child, 'model-a', '--force'], {
      ownId: MAIN,
      routes: modelCheckRoutes(child, 'model-a'),
      onFetch: (rec) => {
        if (rec.method === 'PATCH') patchDone = true;
      },
      extraDeps: {
        fs: {
          readFile: async (p, ...args) => {
            if (patchDone && path.resolve(String(p)) === formatPath) {
              formatReadsAfterPatch += 1;
              if (formatReadsAfterPatch === 2 && !moved) {
                try {
                  const probe = await acquireLock(stateDir, {
                    fs: fsp,
                    platform: process.platform,
                    pid: process.pid,
                    randomUUID: () => uid(795),
                    now: () => new Date(NOW),
                    lockWaitMs: 0,
                  });
                  await probe.release();
                } catch (err) {
                  lockHeldAtMove = err?.code === 'LOCK_BUSY';
                }
                fs.renameSync(stateDir, movedAside);
                moved = true;
              }
            }
            return fsp.readFile(p, ...args);
          },
        },
      },
    });

    assert.equal(moved, true, 'readFile seam after OS lock did not trigger');
    assert.equal(lockHeldAtMove, true, 'OS lock must be held when moving stateDir aside before readFormat');
    assert.equal(r.code, EXIT.OK, `model set must succeed: ${JSON.stringify(r)}`);
    assert.equal(fs.existsSync(stateDir), false, 'state directory must stay absent after being moved aside');
    assert.equal(fs.existsSync(formatPath), false, 'format.json must not be created');
    assert.equal(fs.existsSync(movedAside), true, 'moved-aside directory must still exist');
  });
});

const relUnderDir = (rootDir, target) => path.relative(path.resolve(rootDir), path.resolve(String(target)));
const isUnderDir = (rootDir, target) => {
  const rel = relUnderDir(rootDir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const isSubdirOf = (rootDir, target) => {
  const rel = relUnderDir(rootDir, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

test('shared local archive scan: three due projects scan session folders once in the first check', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'shared-scan-once');
    const p1 = await setupProject(h, [], { mainId: uid(801), title: 'ScanOne' });
    addProject(h, p1, { projectId: uid(802), mainId: uid(803), name: 'ScanTwo' });
    addProject(h, p1, { projectId: uid(804), mainId: uid(805), name: 'ScanThree' });

    const sessRoot = sessionsDir(h);
    const folderCount = 5;
    for (let i = 0; i < folderCount; i += 1) {
      writeSettings(h, uid(890 + i), { model: 'm' }, { folder: `-proj-empty-${i}` });
    }
    fs.writeFileSync(path.join(sessRoot, 'stray-file.txt'), 'not a directory');

    let rootReads = 0;
    let subdirReads = 0;
    const r = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([]),
      extraDeps: {
        fs: {
          readdir: async (p, ...args) => {
            if (path.resolve(String(p)) === path.resolve(sessRoot)) rootReads += 1;
            else if (isSubdirOf(sessRoot, p)) subdirReads += 1;
            return fsp.readdir(p, ...args);
          },
        },
      },
    });

    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, []);
    assert.deepEqual(r.calls, []);
    assert.equal(rootReads, 1, `expected 1 sessions root readdir across 3 due projects, got ${rootReads}`);
    assert.equal(subdirReads, folderCount, `expected ${folderCount} subfolder readdir calls across 3 due projects, got ${subdirReads}`);
  });
});

test('shared local archive scan: folder reads run in parallel with at most 8 in flight', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'shared-scan-concurrency');
    await setupProject(h, [], { mainId: uid(811), title: 'ConcProj' });

    const sessRoot = sessionsDir(h);
    const folderCount = 24;
    for (let i = 0; i < folderCount; i += 1) {
      fs.mkdirSync(path.join(sessRoot, `-proj-conc-${String(i).padStart(2, '0')}`), { recursive: true });
    }

    let inFlight = 0;
    let maxInFlight = 0;
    let subdirReads = 0;
    const r = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([]),
      extraDeps: {
        fs: {
          readdir: async (p, ...args) => {
            if (!isSubdirOf(sessRoot, p)) return fsp.readdir(p, ...args);
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            subdirReads += 1;
            try {
              await new Promise((resolve) => setImmediate(resolve));
              return await fsp.readdir(p, ...args);
            } finally {
              inFlight -= 1;
            }
          },
        },
      },
    });

    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, []);
    assert.deepEqual(r.calls, []);
    assert.equal(subdirReads, folderCount, `expected ${folderCount} subfolder reads, got ${subdirReads}`);
    assert.equal(inFlight, 0, 'all subfolder reads must complete before tick returns');
    assert.ok(maxInFlight > 1, `expected parallel subfolder reads (maxInFlight > 1), got ${maxInFlight}`);
    assert.ok(maxInFlight <= 8, `expected at most 8 subfolder reads in flight, got ${maxInFlight}`);
  });
});

test('shared local archive scan: a folder read error leaves all three due projects open with no REST calls', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'shared-scan-error');
    const p1 = await setupProject(h, [], { mainId: uid(821), title: 'ErrOne' });
    const p2 = addProject(h, p1, { projectId: uid(822), mainId: uid(823), name: 'ErrTwo' });
    const p3 = addProject(h, p1, { projectId: uid(824), mainId: uid(825), name: 'ErrThree' });
    const projs = [p1, p2, p3];

    archiveMain(h, uid(821), { folder: '-proj-a1' });
    archiveMain(h, uid(823), { folder: '-proj-a2' });
    archiveMain(h, uid(825), { folder: '-proj-a3' });
    const brokenDir = path.join(sessionsDir(h), '-proj-zzz-broken');
    fs.mkdirSync(brokenDir, { recursive: true });

    const beforeBytes = projs.map((p) => fs.readFileSync(projectFile(h, p.projectId)));

    const r = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([]),
      extraDeps: {
        fs: {
          readdir: async (p, ...args) => {
            if (path.resolve(String(p)) === path.resolve(brokenDir)) {
              throw Object.assign(new Error('permission denied on folder'), { code: 'EPERM' });
            }
            return fsp.readdir(p, ...args);
          },
        },
      },
    });

    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, []);
    assert.deepEqual(r.calls, []);
    for (let i = 0; i < projs.length; i += 1) {
      const p = projs[i];
      assert.deepEqual(fs.readFileSync(projectFile(h, p.projectId)), beforeBytes[i], `project ${p.name} file must stay unchanged`);
      const after = readProject(h, p.projectId);
      assert.equal(after.status, 'ACTIVE', `project ${p.name} must stay open`);
      assert.equal(after.closing, undefined, `project ${p.name} must not enter closing`);
    }
  });
});

test('shared local archive scan: a project restored between the first check and the fresh check under lock stays open', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'shared-scan-restored');
    const p0 = await setupProject(h, ['ACTIVE'], { mainId: uid(831), title: 'RestoredProj' });
    const settingsFile = archiveMain(h, uid(831));
    const settingsPath = path.resolve(settingsFile);
    const projPath = projectFile(h, p0.projectId);
    const projBytesBefore = fs.readFileSync(projPath);
    const stateDir = stateDirOf(h);
    const locksDir = path.resolve(path.join(stateDir, 'locks'));

    const events = [];
    let restored = false;
    let freshCheckUnderLock = false;
    const r = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([childOf(1)]),
      extraDeps: {
        fs: {
          readFile: async (p, ...args) => {
            const raw = await fsp.readFile(p, ...args);
            if (path.resolve(String(p)) === settingsPath) {
              const hasArchivedAt = typeof JSON.parse(raw).archivedAt === 'string';
              events.push(hasArchivedAt ? 'read:archived' : 'read:restored');
              if (restored) {
                try {
                  const probe = await acquireLock(stateDir, {
                    fs: fsp,
                    platform: process.platform,
                    pid: process.pid,
                    randomUUID: () => uid(839),
                    now: () => new Date(NOW),
                    lockWaitMs: 0,
                  });
                  await probe.release();
                } catch (err) {
                  freshCheckUnderLock = err?.code === 'LOCK_BUSY';
                }
              }
            }
            return raw;
          },
          lstat: async (p, ...args) => {
            if (!restored && path.resolve(String(p)) === locksDir) {
              unarchive(settingsFile);
              restored = true;
              events.push('restore-at-lock');
            }
            return fsp.lstat(p, ...args);
          },
        },
      },
    });

    assert.deepEqual(events, ['read:archived', 'restore-at-lock', 'read:restored'],
      `expected first check read (archived), restore on lock entry, then fresh check read (restored); got ${JSON.stringify(events)}`);
    assert.equal(freshCheckUnderLock, true, 'fresh check must read the settings file while holding the state lock');
    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, []);
    assert.deepEqual(r.calls, []);
    assert.deepEqual(fs.readFileSync(projPath), projBytesBefore, 'project file must stay unchanged');
    const after = readProject(h, p0.projectId);
    assert.equal(after.status, 'ACTIVE');
    assert.equal(after.closing, undefined);
    assert.equal(releaseCount(after), 0);
  });
});

test('shared local archive scan: no due project performs no session folder scan', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'shared-scan-no-due');
    const p1 = await setupProject(h, [], { mainId: uid(841), title: 'RecentProj' });
    writeProject(h, { ...p1, mainCheckAt: stampAt(NOW - 2 * MIN) });
    addProject(h, p1, { projectId: uid(842), mainId: uid(843), name: 'ClosedProj', status: 'CLOSED' });
    addProject(h, p1, { projectId: uid(844), mainId: uid(845), name: 'OtherHostProj', stateHost: 'comp-other' });

    archiveMain(h, uid(841), { folder: '-proj-1' });
    archiveMain(h, uid(843), { folder: '-proj-2' });
    archiveMain(h, uid(845), { folder: '-proj-3' });

    const sessRoot = sessionsDir(h);
    let sessionReads = 0;
    const r = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([]),
      extraDeps: {
        fs: {
          readdir: async (p, ...args) => {
            if (isUnderDir(sessRoot, p)) sessionReads += 1;
            return fsp.readdir(p, ...args);
          },
        },
      },
    });

    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, []);
    assert.deepEqual(r.calls, []);
    assert.equal(sessionReads, 0, `expected 0 session folder reads with no due project, got ${sessionReads}`);
  });
});

test('shared local archive scan: decides each project independently including case-insensitive file names', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const h = newHome(root, 'shared-scan-independent');
    const archivedId = uid(851);
    const dupId = uid(853);
    const invalidId = uid(855);
    const unreadableId = uid(857);

    const pArchived = await setupProject(h, [], { mainId: archivedId, title: 'ArchivedCase' });
    const pDup = addProject(h, pArchived, { projectId: uid(852), mainId: dupId, name: 'DuplicateFiles' });
    const pInvalid = addProject(h, pArchived, { projectId: uid(854), mainId: invalidId, name: 'InvalidJson' });
    const pUnreadable = addProject(h, pArchived, { projectId: uid(856), mainId: unreadableId, name: 'UnreadableFile' });

    archiveMain(h, archivedId, { folder: '-proj-archived', name: `${archivedId}.SETTINGS.JSON` });
    archiveMain(h, dupId, { folder: '-proj-dup-1' });
    archiveMain(h, dupId, { folder: '-proj-dup-2' });
    writeSettings(h, invalidId, '{not valid json', { folder: '-proj-invalid' });
    const unreadableFile = archiveMain(h, unreadableId, { folder: '-proj-unreadable' });
    fs.writeFileSync(path.join(sessionsDir(h), `${archivedId}.settings.json`), 'root file ignored');

    const stayOpen = [pDup, pInvalid, pUnreadable];
    const stayBytes = stayOpen.map((p) => fs.readFileSync(projectFile(h, p.projectId)));

    const r = await cli(h, ['tick'], {
      now: NOW,
      routes: archivedRoutes([]),
      extraDeps: {
        fs: {
          readFile: async (p, ...args) => {
            if (path.resolve(String(p)) === path.resolve(unreadableFile)) {
              throw Object.assign(new Error('permission denied on settings file'), { code: 'EPERM' });
            }
            return fsp.readFile(p, ...args);
          },
        },
      },
    });

    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.err, []);
    assert.equal(homeCalls(r).length, 1, `only the single archived project should trigger Home read: ${JSON.stringify(r.calls)}`);

    const closedProj = readProject(h, pArchived.projectId);
    assert.equal(closedProj.status, 'CLOSED');
    assert.equal(closedProj.closedReason, 'MAIN_ARCHIVED');

    for (let i = 0; i < stayOpen.length; i += 1) {
      const p = stayOpen[i];
      assert.deepEqual(fs.readFileSync(projectFile(h, p.projectId)), stayBytes[i], `project ${p.name} file must stay unchanged`);
      const after = readProject(h, p.projectId);
      assert.equal(after.status, 'ACTIVE', `project ${p.name} must stay open`);
      assert.equal(after.closing, undefined, `project ${p.name} must not enter closing`);
    }
  });
});

const evidenceDeps = (home, readdir) => ({
  os: { userInfo: () => ({ homedir: home }) },
  platform: process.platform,
  fs: readdir ? { ...fsp, readdir } : fsp,
});

const sortedReaddir = (sessRoot, onSubdir) => async (p, ...args) => {
  if (path.resolve(String(p)) === path.resolve(sessRoot)) {
    const entries = await fsp.readdir(p, ...args);
    return entries.sort((a, b) => String(a.name ?? a).localeCompare(String(b.name ?? b)));
  }
  if (onSubdir && isSubdirOf(sessRoot, p)) return onSubdir(p, ...args);
  return fsp.readdir(p, ...args);
};

test('local archive evidence: valid match, case-insensitive id, duplicates, and missing match', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const letterId = `a0b1c2d3-e4f5-4000-8000-${'abc'.padStart(12, '0')}`;
    const hValid = newHome(root, 'ev-valid');
    writeSettings(hValid, letterId, { archivedAt: ARCHIVED_AT });
    assert.equal(await hasLocalArchiveEvidence(letterId, evidenceDeps(hValid)), true);
    assert.equal(await hasLocalArchiveEvidence(letterId.toUpperCase(), evidenceDeps(hValid)), true);

    const dupId = uid(901);
    const hDup = newHome(root, 'ev-dup');
    writeSettings(hDup, dupId, { archivedAt: ARCHIVED_AT }, { folder: '-proj-1' });
    writeSettings(hDup, dupId, { archivedAt: ARCHIVED_AT }, { folder: '-proj-2' });
    assert.equal(await hasLocalArchiveEvidence(dupId, evidenceDeps(hDup)), false);

    const hOther = newHome(root, 'ev-other');
    writeSettings(hOther, uid(902), { archivedAt: ARCHIVED_AT }, { folder: '-proj-1' });
    assert.equal(await hasLocalArchiveEvidence(uid(903), evidenceDeps(hOther)), false);
  });
});

test('local archive evidence: invalid or missing archivedAt returns false', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const cases = [
      ['non-date', { archivedAt: 'not-a-date' }],
      ['empty', { archivedAt: '' }],
      ['number', { archivedAt: 1714564800000 }],
      ['missing', { model: 'm' }],
    ];
    const id = uid(904);
    for (const [label, settings] of cases) {
      const h = newHome(root, `ev-bad-${label}`);
      writeSettings(h, id, settings);
      assert.equal(await hasLocalArchiveEvidence(id, evidenceDeps(h)), false, `expected false for ${label}`);
    }
  });
});

test('local archive evidence: unreadable folder returns false whether it fails before or after the match is found', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const id = uid(905);
    for (const [label, failFolder] of [['before', '-proj-00'], ['after', '-proj-99']]) {
      const h = newHome(root, `ev-eacces-${label}`);
      const sessRoot = sessionsDir(h);
      const matchDir = path.dirname(writeSettings(h, id, { archivedAt: ARCHIVED_AT }, { folder: '-proj-50' }));
      const failDir = path.join(sessRoot, failFolder);
      fs.mkdirSync(failDir, { recursive: true });
      let onMatchRead;
      const matchRead = new Promise((resolve) => { onMatchRead = resolve; });
      const readdir = sortedReaddir(sessRoot, async (p, ...args) => {
        if (path.resolve(String(p)) === path.resolve(failDir)) {
          if (label === 'after') {
            await matchRead;
            await new Promise((resolve) => setImmediate(resolve));
          }
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        const entries = await fsp.readdir(p, ...args);
        if (path.resolve(String(p)) === path.resolve(matchDir)) onMatchRead();
        return entries;
      });
      assert.equal(await hasLocalArchiveEvidence(id, evidenceDeps(h, readdir)), false, `expected false when failing folder fails ${label}`);
    }
  });
});

test('local archive evidence: scans 24 folders in parallel with at most 8 open reads', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const id = uid(906);
    const h = newHome(root, 'ev-many-ok');
    const sessRoot = sessionsDir(h);
    const folders = Array.from({ length: 24 }, (_, i) => `-proj-${String(i).padStart(2, '0')}`);
    for (const folder of folders) fs.mkdirSync(path.join(sessRoot, folder), { recursive: true });
    writeSettings(h, id, { archivedAt: ARCHIVED_AT }, { folder: folders.at(-1) });

    let inFlight = 0;
    let maxInFlight = 0;
    const seen = [];
    const readdir = sortedReaddir(sessRoot, async (p, ...args) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      seen.push(path.basename(String(p)));
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await fsp.readdir(p, ...args);
      } finally {
        inFlight -= 1;
      }
    });

    assert.equal(await hasLocalArchiveEvidence(id, evidenceDeps(h, readdir)), true);
    assert.equal(inFlight, 0);
    assert.ok(maxInFlight > 1, `expected parallel folder reads, got maxInFlight=${maxInFlight}`);
    assert.ok(maxInFlight <= 8, `expected at most 8 open reads, got maxInFlight=${maxInFlight}`);
    assert.deepEqual([...seen].sort(), folders);
  });
});

test('local archive evidence: stops starting folders after a read error among 24 folders', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const id = uid(907);
    const h = newHome(root, 'ev-many-err');
    const sessRoot = sessionsDir(h);
    const folders = Array.from({ length: 24 }, (_, i) => `-proj-${String(i).padStart(2, '0')}`);
    for (const folder of folders) fs.mkdirSync(path.join(sessRoot, folder), { recursive: true });
    writeSettings(h, id, { archivedAt: ARCHIVED_AT }, { folder: folders.at(-1) });
    const firstDir = path.join(sessRoot, folders[0]);

    let inFlight = 0;
    let reads = 0;
    const readdir = sortedReaddir(sessRoot, async (p, ...args) => {
      inFlight += 1;
      reads += 1;
      try {
        await new Promise((resolve) => setImmediate(resolve));
        if (path.resolve(String(p)) === path.resolve(firstDir)) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return await fsp.readdir(p, ...args);
      } finally {
        inFlight -= 1;
      }
    });

    assert.equal(await hasLocalArchiveEvidence(id, evidenceDeps(h, readdir)), false);
    assert.equal(inFlight, 0);
    assert.ok(reads >= 1 && reads <= 8, `expected at most 8 folders read, got ${reads}`);
  });
});
