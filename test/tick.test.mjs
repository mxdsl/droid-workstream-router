import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { runInProcess, startChild } from '../test-helpers/tick-driver.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';
import { fixedPrefixUid as uid, msgsPath } from '../test-helpers/session-api.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for `wsr tick`: it works off what is due exactly like the next valid command
// would, without any output, and leaves the results for the next command to report. Sequential
// single-actor tick/status calls run in-process through the shared tick driver with captured
// stdout/stderr/console/warning streams; lock, concurrency, open-handle, and kill cases run in
// their own child process.
const IS_WIN = process.platform === 'win32';
const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;
const T0 = Date.parse('2026-05-01T12:00:00.000Z');
const CASE_MS = 60000;
// Deadline steps run 120 ms after the deadline, so they hold whether a deadline closes at the
// deadline itself or only after a 60 ms grace window for answers plus 60 ms for their visibility.
const AT_DEADLINE = T0 + 60 * MIN + 120;

const live = new Set();
let pauseSeq = 0;

// Starts one wsr process. now is the fixed clock, routes the fake REST.
function startWsr(root, home, argv, {
  now = T0, routes = {}, ownId = '', uuidStart = 900, pauseDir = '', pauseMatch = '',
  lockWaitMs, budgetMs, restTimeoutMs, noKey = false,
} = {}) {
  return startChild(root, home, argv, {
    live, now, routes, ownId, uuidStart, pauseDir, pauseMatch,
    lockWaitMs, budgetMs, restTimeoutMs, noKey,
  });
}

const spawnTick = (root, home, o = {}) => startWsr(root, home, ['tick'], o).done;
const runInProc = (_root, home, argv, {
  now = T0, routes = {}, ownId = '', uuidStart = 900, lockWaitMs, budgetMs, restTimeoutMs, noKey = false,
} = {}) => runInProcess(home, argv, {
  now, routes, ownId, uuidStart, lockWaitMs, budgetMs, restTimeoutMs, noKey,
});
const tick = (root, home, o = {}) => runInProc(root, home, ['tick'], o);
const status = (root, home, o = {}) => runInProc(root, home, ['status'], o);
const show = (r) => JSON.stringify({ code: r.code, signal: r.signal, result: r.result, stdout: r.stdout.slice(0, 600), stderr: r.stderr.slice(0, 600), calls: r.calls.length });
const callKeys = (r) => r.calls.map((c) => `${c.method} ${c.path}${c.query}${c.first ? ` ${c.first}` : ''}`);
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-tick-'));
  try {
    await fn(root);
  } finally {
    for (const c of live) { try { c.kill('SIGKILL'); } catch {} }
    if (live.size) await sleep(50);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const newHome = (root, name) => {
  const home = path.join(root, name);
  fs.mkdirSync(home, { recursive: true });
  return home;
};

// A second home with the same state, so tick and today's command start from the same files.
const cloneHome = (root, from, name) => {
  const home = path.join(root, name);
  fs.cpSync(from, home, { recursive: true });
  return home;
};

const stateDirOf = (home) => path.join(home, STATE_DIR_NAME);

// File contents below the state directory. locks/ is left out: its form differs between
// lock implementations and it holds no outcome.
function snapshotState(home) {
  const out = {};
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === 'locks') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { out[`${r}/`] = ''; walk(p, r); } else out[r] = fs.readFileSync(p, 'utf8');
    }
  };
  if (fs.existsSync(stateDirOf(home))) walk(stateDirOf(home), '');
  return out;
}

const outboxEvents = (home) => {
  const dir = path.join(stateDirOf(home), 'outbox');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
};

const onlyProject = (home) => {
  const dir = path.join(stateDirOf(home), 'projects');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  return JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
};

// Asserts the tick ran silently: nothing on the real stdout or stderr of the process.
function assertSilent(r, what = 'tick') {
  assert.equal(r.stdout, '', `${what} wrote to stdout: ${show(r)}`);
  assert.equal(r.stderr, '', `${what} wrote to stderr: ${show(r)}`);
}

// In-process setup with the commands of today, used to build the state a tick starts from.
function fakeFetch(routes, calls) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, path: u.pathname, query: u.search, body };
    calls.push(rec);
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[`${method} ${u.pathname}`] ?? routes['*'];
    if (!handler) return { ok: false, status: 404, text: async () => '{"error":"unhandled"}' };
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200, raw = JSON.stringify(spec.json ?? {});
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
}

async function cli(home, argv, { now = T0, routes = {}, ownId, uuidStart = 100 } = {}) {
  const calls = [], out = [], err = [];
  let seq = uuidStart;
  const bin = IS_WIN ? 'C:\\fake-bin' : '/fake-bin';
  const prog = path.join(bin, IS_WIN ? 'droid.exe' : 'droid');
  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
    fs: {
      ...fsp,
      stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
      access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
    },
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, PATH: bin, ...(ownId ? { FACTORY_SESSION_ID: ownId } : {}) },
    fetch: fakeFetch(routes, calls),
    execFile: async () => ({ stdout: 'Usage: droid exec [options]\n\nAvailable Models:\n  model-a   Model A\n' }),
    sleep: async () => {},
    now: () => new Date(now),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    updateCheck: installedRouter(home),
  };
  const code = await runCli(argv, deps);
  return { code, out, err, calls };
}

const wsList = (...items) => ({
  'GET /api/v0/sessions/workstreams/home': { status: 200, json: { workstreams: items } },
});

// One free message sent at T0 whose POST answers with postStatus; returns the posted header.
async function sendOne(home, { targetId = uid(1), title = 'SilentTarget', postStatus = 200 } = {}) {
  let header = null;
  const msgFile = path.join(home, `send-one-${targetId}.txt`);
  fs.writeFileSync(msgFile, 'hello\n', 'utf8');
  const r = await cli(home, ['send', targetId, '--file', msgFile], {
    routes: {
      ...wsList({ sessionId: targetId, title }),
      [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
        header = rec.body.text.split('\n')[0];
        return { status: postStatus, json: {} };
      },
    },
  });
  assert.equal(r.code, EXIT.PENDING, JSON.stringify(r.err));
  return { targetId, header };
}

async function broadcast(home, n, { postStatus = 200, prefix = 'Target' } = {}) {
  const ws = Array.from({ length: n }, (_, i) => ({ sessionId: uid(i + 1), title: `${prefix}-${i + 1}` }));
  const routes = { ...wsList(...ws), '*': (rec) => (rec.method === 'POST' ? { status: postStatus, json: {} } : { status: 403, json: {} }) };
  for (let i = 0; i < ws.length; i += 1) {
    const msgFile = path.join(home, `send-multi-${i + 1}.txt`);
    fs.writeFileSync(msgFile, 'rollout\n', 'utf8');
    const r = await cli(home, ['send', ws[i].sessionId, '--file', msgFile], { routes, uuidStart: 100 + i * 10 });
    assert.equal(r.code, EXIT.PENDING, JSON.stringify(r.err));
  }
  return ws;
}

// Runs `wsr tick` and then `wsr status` in a, and `wsr status` alone (today's next valid command)
// in b, with the same clock, REST answers and id sequence. The tick makes the REST calls status
// makes and ends silently with the same exit code; the status after it makes no REST call and
// prints and returns what status alone does; both homes end with the same state files.
// follow: false leaves out the status after the tick, for steps that leave due work for later.
async function tickVsStatus(root, a, b, opts, { exit, follow = true }) {
  const rt = await tick(root, a, opts);
  assert.equal(rt.code, exit, show(rt));
  assertSilent(rt);
  const rs = await status(root, b, opts);
  assert.equal(rs.code, exit, `status: ${show(rs)}`);
  assert.deepEqual(callKeys(rt), callKeys(rs), 'tick and status made different REST calls');
  if (!follow) {
    assert.deepEqual(snapshotState(a), snapshotState(b), 'tick and status left different state files');
    return { rt, rs };
  }
  const ra = await status(root, a, opts);
  assert.equal(ra.code, rs.code, `status after tick: ${show(ra)}`);
  assert.deepEqual(ra.calls, [], 'status after tick made REST calls');
  assert.equal(ra.stdout, rs.stdout, 'status after tick printed other lines than status alone');
  assert.equal(ra.stderr, rs.stderr);
  assert.deepEqual(snapshotState(a), snapshotState(b), 'tick and status left different state files');
  return { rt, rs, ra };
}

test('tick F24: at the deadline one history read finds the header -> PROVEN_IN_HISTORY, exit 4, no output; the next command reports it once, like status alone', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId, header } = await sendOne(a, { title: 'TargetA' });
    const b = cloneHome(root, a, 'b');
    const routes = {
      [`GET ${msgsPath(targetId)}?role=user&limit=50`]: {
        status: 200, json: { messages: [{ role: 'assistant', text: header }, { role: 'user', text: `${header}\n\nhello` }] },
      },
    };
    const { rt, ra } = await tickVsStatus(root, a, b, { now: AT_DEADLINE, routes }, { exit: EXIT.UNPROVEN });
    assert.deepEqual(callKeys(rt), [`GET ${msgsPath(targetId)}?role=user&limit=50`]);
    const [ev] = outboxEvents(a);
    assert.equal(ev.endState, 'PROVEN_IN_HISTORY');
    assert.match(ra.stdout, new RegExp(ev.eventId), 'the status after the tick did not report the result');
    // Reported once: the command after that one has nothing left to report.
    const again = await status(root, a, { now: AT_DEADLINE, routes });
    assert.equal(again.code, EXIT.OK, show(again));
    assert.doesNotMatch(again.stdout, new RegExp(ev.eventId));
  });
});

test('tick F25 / F59a: history 403 -> UNVERIFIABLE like status; the next tick makes 0 REST calls and 0 writes, exit 0', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    const b = cloneHome(root, a, 'b');
    const routes = { [`GET ${msgsPath(targetId)}`]: { status: 403, json: { error: 'forbidden' } } };
    const { rt } = await tickVsStatus(root, a, b, { now: AT_DEADLINE, routes }, { exit: EXIT.UNPROVEN });
    assert.equal(rt.calls.filter((c) => c.method === 'POST').length, 0);
    assert.equal(outboxEvents(a)[0].endState, 'UNVERIFIABLE');
    const before = snapshotState(a);
    const r2 = await tick(root, a, { now: T0 + 65 * MIN, routes });
    assert.equal(r2.code, EXIT.OK, show(r2));
    assertSilent(r2);
    assert.deepEqual(r2.calls, []);
    assert.equal(r2.result.writes, 0, 'second tick called a writing fs function');
    assert.deepEqual(snapshotState(a), before);
  });
});

test('tick F73: 11 free events past the deadline -> 11 history reads, 0 POST, all UNVERIFIABLE, same files as status', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await broadcast(a, 11);
    const b = cloneHome(root, a, 'b');
    const routes = { '*': { status: 403, json: {} } };
    const { rt } = await tickVsStatus(root, a, b, { now: AT_DEADLINE, routes }, { exit: EXIT.UNPROVEN });
    assert.equal(rt.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/messages')).length, 11);
    assert.equal(rt.calls.filter((c) => c.method === 'POST').length, 0);
    assert.deepEqual(outboxEvents(a).map((e) => e.endState), Array(11).fill('UNVERIFIABLE'));
  });
});

test('tick 429 and 5xx: 12 due retries -> 10 per tick (MAX_DUE_RETRIES), then 2; 503 is not retried; every step equals status', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await broadcast(a, 12, { postStatus: 429 });
    const b = cloneHome(root, a, 'b');
    const r1 = await tickVsStatus(root, a, b, { now: T0 + 10 * MIN, routes: { '*': { status: 429, json: {} } } }, { exit: EXIT.OK, follow: false });
    assert.equal(r1.rt.calls.filter((c) => c.method === 'POST').length, 10);
    const r2 = await tickVsStatus(root, a, b, { now: T0 + 10 * MIN, routes: { '*': { status: 503, json: {} } } }, { exit: EXIT.OK, follow: false });
    assert.equal(r2.rt.calls.filter((c) => c.method === 'POST').length, 2);
    const r3 = await tickVsStatus(root, a, b, { now: T0 + 20 * MIN, routes: { '*': { status: 200, json: {} } } }, { exit: EXIT.OK, follow: false });
    assert.equal(r3.rt.calls.filter((c) => c.method === 'POST').length, 10, 'the 503 events must wait for the deadline');
    const events = outboxEvents(a);
    assert.equal(events.filter((e) => e.attempts.length === 3).length, 10);
    assert.equal(events.filter((e) => e.attempts.length === 2 && e.attempts[1].class === 'unknown').length, 2);
    assert.ok(events.every((e) => !e.endState));
  });
});

const homeOf = (sessionId, title) => ({
  status: 200,
  json: {
    workstreams: [{
      sessionId, title, status: 'running', access: 'owner', needsActionCount: 0, preview: 'preview',
      createdAt: '2026-05-01T10:00:00.000Z', updatedAt: '2026-05-01T11:00:00.000Z',
    }],
    pagination: { hasMore: false, nextCursor: null },
  },
});

// Project with one seat whose ASSIGN ACK never arrived (F54 / F74 / F59b).
async function setupLostAssignAck(home) {
  const mainId = uid(1), childId = uid(2);
  const st = await cli(home, ['start'], {
    ownId: mainId,
    routes: {
      'GET /api/v0/sessions/workstreams/home': homeOf(mainId, 'LostAckProj'),
      [`GET /api/v0/sessions/${mainId}`]: { status: 200, json: { sessionId: mainId, title: 'LostAckProj', status: 'running', computerId: 'comp-a' } },
      'GET /api/v0/computers': { status: 200, json: { computers: [{ id: 'comp-a', name: 'Host A' }] } },
    },
  });
  assert.equal(st.code, EXIT.OK, JSON.stringify(st.err));
  const wf = path.join(home, 'w.txt');
  fs.writeFileSync(wf, 'task');
  let assignText = null;
  const add = await cli(home, ['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], {
    ownId: mainId, uuidStart: 200,
    routes: {
      'GET /api/v0/sessions/workstreams/home': homeOf(childId, 'GhostChild'),
      [`GET /api/v0/sessions/${childId}`]: { status: 200, json: { sessionId: childId, title: 'GhostChild', status: 'running', computerId: 'comp-b' } },
      [`POST ${msgsPath(childId)}`]: (rec) => { assignText = rec.body.text; return { status: 200, json: { ok: true } }; },
    },
  });
  assert.equal(add.code, EXIT.OK, JSON.stringify(add.err));
  assert.ok(assignText);
  return { mainId, childId, assignText };
}

test('tick F74 / F59b: lost ASSIGN ACK -> at the deadline history + RELEASING + one RELEASE; at the RELEASE deadline RELEASED; both steps equal status', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { mainId, childId, assignText } = await setupLostAssignAck(a);
    const b = cloneHome(root, a, 'b');
    const step1 = {
      now: AT_DEADLINE, ownId: mainId,
      routes: {
        [`GET ${msgsPath(childId)}`]: { status: 200, json: { messages: [{ role: 'user', text: assignText }] } },
        [`POST ${msgsPath(childId)}`]: { status: 200, json: { ok: true } },
      },
    };
    const s1 = await tickVsStatus(root, a, b, step1, { exit: EXIT.UNPROVEN });
    assert.equal(s1.rt.calls.filter((c) => c.method === 'GET').length, 1);
    const posts = s1.rt.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 1);
    assert.match(posts[0].first, /^\[wsr\/1 RELEASE /);
    const p1 = onlyProject(a);
    assert.equal(p1.slots[0].state, 'RELEASING');
    const rel = p1.slots[0].events.find((e) => e.typ === 'RELEASE');
    assert.ok(rel?.deadlineAt);

    const step2 = {
      now: Date.parse(rel.deadlineAt) + 120, ownId: mainId,
      routes: { [`GET ${msgsPath(childId)}`]: { status: 403, json: { error: 'denied' } } },
    };
    const s2 = await tickVsStatus(root, a, b, step2, { exit: EXIT.UNPROVEN });
    assert.equal(s2.rt.calls.filter((c) => c.method === 'POST').length, 0);
    const p2 = onlyProject(a);
    assert.equal(p2.slots[0].state, 'RELEASED');
    assert.equal(p2.slots[0].events.find((e) => e.typ === 'RELEASE').endState, 'UNVERIFIABLE');
    assert.notEqual(p2.status, 'CLOSED', 'only project close closes a project');
  });
});

test('tick stale: a retry due three days ago is not sent late; the long past deadline gets one history read, like status', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a, { postStatus: 429 });
    const b = cloneHome(root, a, 'b');
    const routes = { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} }, '*': { status: 200, json: {} } };
    const { rt } = await tickVsStatus(root, a, b, { now: T0 + 3 * 24 * 60 * MIN, routes }, { exit: EXIT.UNPROVEN });
    assert.deepEqual(callKeys(rt), [`GET ${msgsPath(targetId)}?role=user&limit=50`]);
    assert.equal(outboxEvents(a)[0].attempts.length, 1);
  });
});

test('tick empty: no state, nothing due, no project -> exit 0, 0 REST calls, 0 writes, no output, no state directory created', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const empty = newHome(root, 'empty');
    const r0 = await tick(root, empty, { routes: { '*': { status: 200, json: {} } } });
    assert.equal(r0.code, EXIT.OK, show(r0));
    assertSilent(r0);
    assert.deepEqual(r0.calls, []);
    assert.equal(r0.result.writes, 0, 'tick without state called a writing fs function');
    assert.equal(fs.existsSync(stateDirOf(empty)), false, 'tick created the state directory');

    const a = newHome(root, 'a');
    await sendOne(a);
    const before = snapshotState(a);
    const r1 = await tick(root, a, { now: T0 + 59 * MIN, routes: { '*': { status: 200, json: {} } } });
    assert.equal(r1.code, EXIT.OK, show(r1));
    assertSilent(r1);
    assert.deepEqual(r1.calls, [], 'tick before the deadline and before a retry made REST calls');
    assert.equal(r1.result.writes, 0, 'tick with nothing due called a writing fs function');
    assert.deepEqual(snapshotState(a), before);
  });
});

test('tick broken: an outbox file with invalid JSON -> exit 5 like status, but no output, 0 REST calls, 0 writes', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendOne(a);
    fs.writeFileSync(path.join(stateDirOf(a), 'outbox', `${uid(77)}.json`), '{not json');
    const before = snapshotState(a);
    const routes = { '*': { status: 403, json: {} } };
    const rt = await tick(root, a, { now: AT_DEADLINE, routes });
    assert.equal(rt.code, EXIT.VERSION, show(rt));
    assertSilent(rt);
    assert.deepEqual(rt.calls, []);
    assert.equal(rt.result.writes, 0);
    assert.deepEqual(snapshotState(a), before);
    const rs = await status(root, a, { now: AT_DEADLINE, routes });
    assert.equal(rs.code, EXIT.VERSION, show(rs));
    assert.match(rs.stderr, /FORMATVERSION/);
  });
});

test('tick fail-closed without API key: due deadline -> exit 1, no output, 0 REST calls, 0 writes, event stays open', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendOne(a);
    const before = snapshotState(a);
    const rt = await tick(root, a, { now: AT_DEADLINE, routes: { '*': { status: 403, json: {} } }, noKey: true });
    assert.equal(rt.code, EXIT.FAIL, show(rt));
    assertSilent(rt);
    assert.deepEqual(rt.calls, []);
    assert.equal(rt.result.writes, 0);
    assert.deepEqual(snapshotState(a), before);
  });
});

test('tick hanging API: the run budget stops new calls; what is left stays due and the next tick finishes it; end state equals one status', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await broadcast(a, 11);
    const b = cloneHome(root, a, 'b');
    const now = AT_DEADLINE;
    const rt = await spawnTick(root, a, { now, routes: { '*': { hang: true } }, budgetMs: 1000, restTimeoutMs: 700 });
    assert.equal(rt.code, EXIT.UNPROVEN, show(rt));
    assertSilent(rt);
    const gets = rt.calls.filter((c) => c.method === 'GET').length;
    assert.ok(gets >= 1 && gets <= 3, `tick made ${gets} history reads with a 1000 ms budget and a 700 ms call timeout`);
    assert.ok(rt.result.ms < 1000 + 700 + 1500, `tick ran ${rt.result.ms} ms`);
    assert.ok(rt.wallMs < 8000, `tick process took ${rt.wallMs} ms to end`);
    const mid = outboxEvents(a);
    assert.equal(mid.filter((e) => e.endState === 'UNVERIFIABLE').length, gets);
    assert.equal(mid.filter((e) => !e.endState).length, 11 - gets);

    const routes = { '*': { status: 403, json: {} } };
    const r2 = await tick(root, a, { now, routes });
    assert.equal(r2.code, EXIT.UNPROVEN, show(r2));
    assert.equal(r2.calls.length, 11 - gets);
    const rs = await status(root, b, { now, routes });
    assert.equal(rs.code, EXIT.UNPROVEN, show(rs));
    const ra = await status(root, a, { now, routes });
    assert.equal(ra.code, EXIT.UNPROVEN, show(ra));
    assert.deepEqual(ra.calls, []);
    const lines = (r) => r.stdout.split('\n').filter(Boolean).sort();
    assert.deepEqual(lines(ra), lines(rs), 'status after two ticks printed other lines than status alone');
    assert.deepEqual(snapshotState(a), snapshotState(b));
  });
});

// A wsr process that holds the state lock: it stops in its write phase before it renames a
// file whose name matches pauseMatch, until release() is called or it is killed.
async function holdLock(root, home, argv, o) {
  pauseSeq += 1;
  const pauseDir = path.join(root, `pause-${pauseSeq}`);
  fs.mkdirSync(pauseDir, { recursive: true });
  const proc = startWsr(root, home, argv, { ...o, pauseDir });
  await waitFor(() => fs.existsSync(path.join(pauseDir, 'inside')) || proc.child.exitCode !== null, 'holder inside the lock');
  if (!fs.existsSync(path.join(pauseDir, 'inside'))) assert.fail(`holder ended before it held the lock: ${show(await proc.done)}`);
  return { proc, release: () => fs.writeFileSync(path.join(pauseDir, 'go'), '') };
}

const COMPUTERS = { 'GET /api/v0/computers': { status: 200, json: { computers: [{ id: 'comp-a', computerId: 'comp-a', name: 'A' }] } } };

test('tick with a busy lock: ends at once with exit 7, no output, 0 REST calls, no state change; the work stays for the next tick', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    // The holder runs before the deadline, so it has nothing due itself.
    const h = await holdLock(root, a, ['host', 'set', 'comp-a'], { now: T0 + 30 * MIN, routes: COMPUTERS, pauseMatch: '^config\\.json$' });
    const before = snapshotState(a);
    const routes = { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} } };
    const rt = await spawnTick(root, a, { now: AT_DEADLINE, routes });
    assert.equal(rt.code, EXIT.REJECTED, show(rt));
    assertSilent(rt);
    assert.deepEqual(rt.calls, []);
    assert.ok(rt.result.ms < 3000, `tick waited ${rt.result.ms} ms for the lock`);
    assert.deepEqual(snapshotState(a), before);
    h.release();
    const rh = await h.proc.done;
    assert.equal(rh.code, EXIT.OK, show(rh));
    const r2 = await tick(root, a, { now: AT_DEADLINE, routes });
    assert.equal(r2.code, EXIT.UNPROVEN, show(r2));
    assert.equal(r2.calls.length, 1);
    assert.equal(outboxEvents(a)[0].endState, 'UNVERIFIABLE');
  });
});

test('tick twice at once: the second tick finds the lock busy and does nothing; one history read in total (G15b)', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    const eventId = outboxEvents(a)[0].eventId;
    const routes = { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} } };
    const now = AT_DEADLINE;
    const t1 = await holdLock(root, a, ['tick'], { now, routes, pauseMatch: `^${eventId}\\.json$` });
    assert.equal(t1.proc.calls().length, 1, 'first tick did not read the history before writing');
    const t2 = await spawnTick(root, a, { now, routes });
    assert.equal(t2.code, EXIT.REJECTED, show(t2));
    assertSilent(t2, 'second tick');
    assert.deepEqual(t2.calls, []);
    t1.release();
    const r1 = await t1.proc.done;
    assert.equal(r1.code, EXIT.UNPROVEN, show(r1));
    assertSilent(r1, 'first tick');
    const t3 = await tick(root, a, { now, routes });
    assert.equal(t3.code, EXIT.OK, show(t3));
    assert.deepEqual(t3.calls, []);
    assert.equal(r1.calls.length + t2.calls.length + t3.calls.length, 1);
    assert.equal(outboxEvents(a)[0].endState, 'UNVERIFIABLE');
  });
});

test('tick next to a command: whichever holds the lock does the work once; the other makes no REST call (G15b)', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const now = AT_DEADLINE;
    // The command holds the lock, the tick comes second.
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    const routes = { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} } };
    const eventId = outboxEvents(a)[0].eventId;
    const cmd = await holdLock(root, a, ['status'], { now, routes, pauseMatch: `^${eventId}\\.json$` });
    const ta = await spawnTick(root, a, { now, routes });
    assert.equal(ta.code, EXIT.REJECTED, show(ta));
    assertSilent(ta);
    assert.deepEqual(ta.calls, []);
    cmd.release();
    const rc = await cmd.proc.done;
    assert.equal(rc.code, EXIT.UNPROVEN, show(rc));
    assert.equal(rc.calls.length, 1);
    const tb = await tick(root, a, { now, routes });
    assert.equal(tb.code, EXIT.OK, show(tb));
    assert.deepEqual(tb.calls, []);

    // The tick holds the lock, the command comes second: it either fails on the busy lock
    // or waits and then finds nothing left to do.
    const b = newHome(root, 'b');
    await sendOne(b);
    const eventB = outboxEvents(b)[0].eventId;
    const tk = await holdLock(root, b, ['tick'], { now, routes, pauseMatch: `^${eventB}\\.json$` });
    const st = startWsr(root, b, ['status'], { now, routes, lockWaitMs: 20000 });
    await waitFor(() => st.hasStarted() || st.child.exitCode !== null, 'command started');
    await sleep(500);
    tk.release();
    const [rt, rs] = await Promise.all([tk.proc.done, st.done]);
    assert.equal(rt.code, EXIT.UNPROVEN, show(rt));
    assertSilent(rt);
    assert.ok([EXIT.OK, EXIT.REJECTED].includes(rs.code), show(rs));
    assert.deepEqual(rs.calls, [], 'the command repeated the history read the tick made');
    assert.equal(rt.calls.length, 1);
    assert.equal(outboxEvents(b)[0].endState, 'UNVERIFIABLE');
  });
});

test('tick killed while its retry POST hangs: same state as a killed status; after unlock the next tick and status end equal', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendOne(a, { postStatus: 429 });
    const b = cloneHome(root, a, 'b');
    const hang = { now: T0 + 10 * MIN, routes: { '*': { hang: true } } };
    for (const [home, argv] of [[a, ['tick']], [b, ['status']]]) {
      const p = startWsr(root, home, argv, hang);
      await waitFor(() => p.calls().some((c) => c.method === 'POST') || p.child.exitCode !== null, `${argv[0]} POST`);
      if (!p.calls().some((c) => c.method === 'POST')) assert.fail(`${argv[0]} ended before its POST: ${show(await p.done)}`);
      hardKill(p.child);
      const r = await p.done;
      assert.notEqual(r.code, 0);
    }
    assert.deepEqual(snapshotState(a), snapshotState(b), 'a killed tick left other files than a killed status');
    const next = { now: T0 + 20 * MIN, routes: { '*': { status: 200, json: {} } } };
    const rt = await spawnTick(root, a, next);
    assertSilent(rt);
    const rs = await startWsr(root, b, ['status'], next).done;
    assert.equal(rt.code, rs.code, `tick ${show(rt)} / status ${show(rs)}`);
    assert.deepEqual(callKeys(rt), callKeys(rs));
    assert.deepEqual(snapshotState(a), snapshotState(b));
  });
});

// A project file of a format this version does not read, next to a valid outbox.
function writeBrokenProject(home) {
  const pdir = path.join(stateDirOf(home), 'projects');
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, `${uid(55)}.json`), JSON.stringify({ formatVersion: 99, projectId: uid(55) }) + '\n');
}

const countIn = (s, id) => (s.match(new RegExp(id, 'g')) ?? []).length;

test('status with a broken project file and a due outbox deadline: rejected at full version gate with exit 5, 0 writes, 0 REST', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    writeBrokenProject(a);
    const before = snapshotState(a);
    const rs = await status(root, a, { now: AT_DEADLINE, routes: { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} } } });
    assert.equal(rs.code, EXIT.VERSION, show(rs));
    assert.equal(rs.stdout, '', show(rs));
    assert.match(rs.stderr, /FORMATVERSION/, show(rs));
    assert.equal(rs.result.writes, 0, show(rs));
    assert.deepEqual(rs.calls, []);
    assert.deepEqual(snapshotState(a), before);
    assert.equal(outboxEvents(a)[0].endState, null);
  });
});

test('tick with a broken project file: rejected silently at full version gate with exit 5, 0 writes, 0 REST, state byte-identical', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    writeBrokenProject(a);
    const before = snapshotState(a);
    const o = { now: AT_DEADLINE, routes: { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} } } };
    const rt = await tick(root, a, o);
    assert.equal(rt.code, EXIT.VERSION, show(rt));
    assertSilent(rt);
    assert.equal(rt.result.writes, 0, show(rt));
    assert.deepEqual(rt.calls, []);
    assert.deepEqual(snapshotState(a), before);
    assert.equal(outboxEvents(a)[0].endState, null);
    const r1 = await status(root, a, o);
    assert.equal(r1.code, EXIT.VERSION, show(r1));
    assert.equal(r1.stdout, '', show(r1));
    assert.match(r1.stderr, /FORMATVERSION/, show(r1));
    assert.equal(r1.result.writes, 0, show(r1));
    assert.deepEqual(r1.calls, []);
    assert.deepEqual(snapshotState(a), before);
  });
});

test('list after a tick reports the held result once, exit 4, no history read; the second list does not', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    const eventId = outboxEvents(a)[0].eventId;
    const o = { now: AT_DEADLINE, routes: { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} }, ...wsList({ sessionId: uid(9), title: 'Other' }) } };
    const rt = await tick(root, a, o);
    assert.equal(rt.code, EXIT.UNPROVEN, show(rt));
    const rl = await startWsr(root, a, ['list'], o).done;
    assert.equal(rl.code, EXIT.UNPROVEN, show(rl));
    assert.equal(countIn(rl.stdout, eventId), 1, `list did not report the held result: ${show(rl)}`);
    assert.ok(!rl.calls.some((c) => c.path.endsWith('/messages')), 'list read the history again');
    const rl2 = await startWsr(root, a, ['list'], o).done;
    assert.equal(rl2.code, EXIT.OK, show(rl2));
    assert.equal(countIn(rl2.stdout, eventId), 0);
  });
});

test('two status after a tick, the second one waiting for the lock: the held result is reported once in total', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId } = await sendOne(a);
    const eventId = outboxEvents(a)[0].eventId;
    const routes = { [`GET ${msgsPath(targetId)}`]: { status: 403, json: {} } };
    const now = AT_DEADLINE;
    const rt = await tick(root, a, { now, routes });
    assert.equal(rt.code, EXIT.UNPROVEN, show(rt));
    const c1 = await holdLock(root, a, ['status'], { now, routes, pauseMatch: `^${eventId}\\.json$` });
    const c2 = startWsr(root, a, ['status'], { now, routes, lockWaitMs: 20000 });
    await sleep(1000);
    c1.release();
    const [r1, r2] = await Promise.all([c1.proc.done, c2.done]);
    assert.deepEqual([...r1.calls, ...r2.calls], []);
    assert.equal(countIn(r1.stdout + r2.stdout, eventId), 1, `held result printed ${countIn(r1.stdout + r2.stdout, eventId)} times: ${show(r1)} / ${show(r2)}`);
  });
});

test('tick budget spent inside the seat phase: after the ASSIGN history read no RELEASE starts; the next tick sends it', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { mainId, childId, assignText } = await setupLostAssignAck(a);
    const routes = {
      [`GET ${msgsPath(childId)}`]: { delay: 650, status: 200, json: { messages: [{ role: 'user', text: assignText }] } },
      [`POST ${msgsPath(childId)}`]: { status: 200, json: { ok: true } },
    };
    const rt = await tick(root, a, { now: AT_DEADLINE, ownId: mainId, budgetMs: 500, restTimeoutMs: 2000, routes });
    assertSilent(rt);
    assert.equal(rt.calls.filter((c) => c.method === 'GET').length, 1, show(rt));
    assert.equal(rt.calls.filter((c) => c.method === 'POST').length, 0, `RELEASE started after the budget: ${callKeys(rt).join(' | ')}`);
    const rt2 = await tick(root, a, { now: AT_DEADLINE, ownId: mainId, routes });
    assertSilent(rt2);
    assert.ok(rt2.calls.some((c) => c.method === 'POST' && /^\[wsr\/1 RELEASE /.test(c.first ?? '')), `next tick did not send the RELEASE: ${callKeys(rt2).join(' | ')}`);
  });
});

test('tick without API key: due deadline -> exit 1, event open, then status closes it UNVERIFIABLE with exit 4 and no REST; nothing due -> exit 0', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendOne(a);
    const c = cloneHome(root, a, 'c');
    const o = { now: AT_DEADLINE, routes: { '*': { status: 403, json: {} } }, noKey: true };
    const rt = await tick(root, a, o);
    assert.equal(rt.code, EXIT.FAIL, show(rt));
    assertSilent(rt);
    assert.equal(outboxEvents(a)[0].endState ?? null, null);
    const rs = await status(root, a, o);
    assert.equal(rs.code, EXIT.UNPROVEN, show(rs));
    assert.deepEqual(rs.calls, []);
    assert.equal(outboxEvents(a)[0].endState, 'UNVERIFIABLE');
    const r0 = await tick(root, c, { now: T0 + 30 * MIN, routes: {}, noKey: true });
    assert.equal(r0.code, EXIT.OK, show(r0));
    assertSilent(r0);
    assert.deepEqual(r0.calls, []);
    assert.equal(r0.result.writes, 0);
  });
});

test('tick holds an outbox result, then uninstall reports it once with 0 REST calls and the same exit code as uninstall alone', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId, header } = await sendOne(a, { title: 'TargetA' });
    const eventId = outboxEvents(a)[0].eventId;
    const b = cloneHome(root, a, 'b');
    const routes = {
      [`GET ${msgsPath(targetId)}?role=user&limit=50`]: {
        status: 200, json: { messages: [{ role: 'assistant', text: header }, { role: 'user', text: `${header}\n\nhello` }] },
      },
    };
    const rt = await tick(root, a, { now: AT_DEADLINE, routes });
    assert.equal(rt.code, EXIT.UNPROVEN, show(rt));
    assertSilent(rt);
    assert.deepEqual(callKeys(rt), [`GET ${msgsPath(targetId)}?role=user&limit=50`]);
    assert.equal(outboxEvents(a)[0].endState, 'PROVEN_IN_HISTORY');

    const ub = await cli(b, ['uninstall'], { now: AT_DEADLINE, routes });
    assert.equal(ub.code, EXIT.OK, JSON.stringify(ub.err));
    assert.equal(ub.calls.length, 1);
    assert.equal(countIn(ub.out.join('\n'), eventId), 1, JSON.stringify(ub.out));

    const ua = await cli(a, ['uninstall'], { now: AT_DEADLINE, routes });
    assert.equal(ua.code, ub.code, JSON.stringify(ua.err));
    assert.deepEqual(ua.calls, [], 'uninstall after tick made REST calls for the held outbox event');
    assert.equal(countIn(ua.out.join('\n'), eventId), 1, JSON.stringify(ua.out));
    assert.equal(ua.out[0], ub.out[0], 'uninstall after tick printed a different event line than uninstall alone');
    assert.match(ua.out[0], /PROVEN_IN_HISTORY/);
    assert.deepEqual(ua.err, ub.err);
    assert.deepEqual(snapshotState(a), snapshotState(b));

    const sa = await status(root, a, { now: AT_DEADLINE, routes });
    assert.equal(sa.code, EXIT.OK, show(sa));
    assert.deepEqual(sa.calls, []);
    assert.equal(countIn(sa.stdout, eventId), 0);
  });
});

test('tick holds a seat result, then uninstall reports it once with 0 REST calls and the same exit code as uninstall alone', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { mainId, childId, assignText } = await setupLostAssignAck(a);
    const p = onlyProject(a);
    const eventId = p.slots[0].events.find((e) => e.typ === 'ASSIGN').eventId;
    p.status = 'CLOSED';
    p.closedAt = new Date(T0 + 10 * MIN).toISOString();
    p.slots[0].state = 'RELEASED';
    fs.writeFileSync(path.join(stateDirOf(a), 'projects', `${p.projectId}.json`), JSON.stringify(p, null, 2) + '\n');
    const b = cloneHome(root, a, 'b');
    const routes = {
      [`GET ${msgsPath(childId)}`]: { status: 200, json: { messages: [{ role: 'user', text: assignText }] } },
    };
    const rt = await tick(root, a, { now: AT_DEADLINE, ownId: mainId, routes });
    assert.equal(rt.code, EXIT.UNPROVEN, show(rt));
    assertSilent(rt);
    assert.equal(rt.calls.filter((c) => c.method === 'GET').length, 1);
    assert.equal(rt.calls.filter((c) => c.method === 'POST').length, 0);
    assert.equal(onlyProject(a).slots[0].events.find((e) => e.eventId === eventId).endState, 'PROVEN_IN_HISTORY');

    const ub = await cli(b, ['uninstall'], { now: AT_DEADLINE, ownId: mainId, routes });
    assert.equal(ub.code, EXIT.OK, JSON.stringify(ub.err));
    assert.equal(ub.calls.length, 1);
    assert.equal(countIn(ub.out.join('\n'), eventId), 1, JSON.stringify(ub.out));

    const ua = await cli(a, ['uninstall'], { now: AT_DEADLINE, ownId: mainId, routes });
    assert.equal(ua.code, ub.code, JSON.stringify(ua.err));
    assert.deepEqual(ua.calls, [], 'uninstall after tick made REST calls for the held seat event');
    assert.equal(countIn(ua.out.join('\n'), eventId), 1, JSON.stringify(ua.out));
    assert.equal(ua.out[0], ub.out[0], 'uninstall after tick printed a different event line than uninstall alone');
    assert.match(ua.out[0], /PROVEN_IN_HISTORY/);
    assert.deepEqual(ua.err, ub.err);
    assert.deepEqual(snapshotState(a), snapshotState(b));

    const sa = await status(root, a, { now: AT_DEADLINE, ownId: mainId, routes });
    assert.equal(sa.code, EXIT.OK, show(sa));
    assert.deepEqual(sa.calls, []);
    assert.equal(countIn(sa.stdout, eventId), 0);
  });
});

// Guard from the review of the tick: a tick that finishes a retry through runAttempt marks the
// result for the next command, for the outbox and for a seat. Each step equals status alone.
test('guard: tick finishes an outbox retry with 401 -> the next status reports FAILED(AUTH) once, exit 1, like status alone', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendOne(a, { postStatus: 429 });
    const eventId = outboxEvents(a)[0].eventId;
    const b = cloneHome(root, a, 'b');
    const { ra, rs } = await tickVsStatus(root, a, b, { now: T0 + 10 * MIN, routes: { '*': { status: 401, json: {} } } }, { exit: EXIT.FAIL });
    assert.equal(rs.calls.filter((c) => c.method === 'POST').length, 1);
    assert.match(ra.stdout, /FAILED\(AUTH\)/);
    assert.equal(countIn(ra.stdout, eventId), 1, show(ra));
    const again = await status(root, a, { now: T0 + 10 * MIN });
    assert.equal(again.code, EXIT.OK, show(again));
    assert.equal(countIn(again.stdout, eventId), 0);
  });
});

test('guard: tick finishes a seat RELEASE retry with 401 -> the next status reports FAILED(AUTH) once, exit 1, like status alone', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { mainId, childId, assignText } = await setupLostAssignAck(a);
    const first = await cli(a, ['status'], {
      now: AT_DEADLINE, ownId: mainId,
      routes: {
        [`GET ${msgsPath(childId)}`]: { status: 200, json: { messages: [{ role: 'user', text: assignText }] } },
        [`POST ${msgsPath(childId)}`]: { status: 429, json: {} },
      },
    });
    assert.equal(first.code, EXIT.UNPROVEN, JSON.stringify(first));
    const rel = onlyProject(a).slots[0].events.find((e) => e.typ === 'RELEASE');
    assert.ok(rel && !rel.endState, 'the RELEASE must wait for a retry');
    const b = cloneHome(root, a, 'b');
    const { ra, rs } = await tickVsStatus(root, a, b, { now: AT_DEADLINE + 10 * MIN, ownId: mainId, routes: { '*': { status: 401, json: {} } } }, { exit: EXIT.FAIL });
    assert.equal(rs.calls.filter((c) => c.method === 'POST').length, 1);
    assert.match(ra.stdout, /FAILED\(AUTH\)/);
    assert.equal(countIn(ra.stdout, rel.eventId), 1, show(ra));
  });
});

test('S12-06 mixed workload: due WORK retry + UNCLEAR seat reads each outbox file at most once and sends main notice in first tick', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = newHome(root, 'mixed-s12-06');
    const sdir = stateDirOf(home);
    const stateDirId = uid(500);
    const projId = uid(501);
    const mainRole = uid(502);
    const mainId = uid(503);
    const workRole = uid(504);
    const childId = uid(505);
    const unclearRole = uid(506);
    const workEvId = uid(507);
    const codeVer = JSON.parse(fs.readFileSync(new URL('../workstream-router/.factory-plugin/plugin.json', import.meta.url), 'utf8')).version;

    fs.mkdirSync(path.join(sdir, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(sdir, 'outbox'), { recursive: true });
    fs.writeFileSync(path.join(sdir, 'format.json'), JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId, codeVersion: codeVer }));
    fs.writeFileSync(path.join(sdir, 'config.json'), JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: 'computer-a' }));

    const createdAt = new Date(T0).toISOString();
    const deadlineAt = new Date(T0 + 60 * MIN).toISOString();
    fs.writeFileSync(path.join(sdir, 'projects', `${projId}.json`), JSON.stringify({
      formatVersion: FORMAT_VERSION,
      projectId: projId,
      name: 'MixedTickProj',
      status: 'ACTIVE',
      stateHost: 'computer-a',
      stateDirId,
      main: { roleId: mainRole, sessionId: mainId },
      slots: [
        {
          roleId: workRole,
          name: 'WorkSeat',
          source: { kind: 'existing', id: childId },
          sessionId: childId,
          hostComputerId: 'computer-a',
          models: { orchestrator: 'model-a', agent: null },
          state: 'ACTIVE',
          workText: 'do work',
          events: [{
            eventId: workEvId,
            typ: 'WORK',
            kind: 'slot',
            target: { sessionId: childId, name: 'WorkSeat' },
            header: `[wsr/1 WORK e=${workEvId}]`,
            body: 'do work',
            createdAt,
            firstAttemptAt: createdAt,
            deadlineAt,
            attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
            state: 'OPEN',
            endState: null,
            log: [],
          }],
        },
        {
          roleId: unclearRole,
          name: 'UnclearSeat',
          source: { kind: 'template', id: 'core-development-partner' },
          sessionId: null,
          hostComputerId: null,
          models: { orchestrator: 'model-a', agent: 'model-a' },
          state: 'UNCLEAR',
          workText: 'unclear task',
          events: [],
        },
      ],
      questions: [],
      ledger: {},
    }));

    for (let i = 1; i <= 200; i += 1) {
      const evId = uid(600 + i);
      fs.writeFileSync(path.join(sdir, 'outbox', `${evId}.json`), JSON.stringify({
        formatVersion: FORMAT_VERSION,
        eventId: evId,
        typ: 'MSG',
        kind: 'free',
        projectId: '-',
        target: { sessionId: uid(999), name: 'Done' },
        header: `[wsr/1 MSG e=${evId}]`,
        body: 'done',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
        state: 'DONE',
        endState: 'CONFIRMED',
        log: [],
      }));
    }

    const outboxDir = path.join(sdir, 'outbox');
    const perFileReads = new Map();
    let totalOutboxReads = 0;
    const spyFs = {
      ...fsp,
      readFile: async (p, ...rest) => {
        if (path.dirname(p) === outboxDir) {
          totalOutboxReads += 1;
          const base = path.basename(p);
          perFileReads.set(base, (perFileReads.get(base) ?? 0) + 1);
          await sleep(10);
        }
        return fsp.readFile(p, ...rest);
      },
    };
    const calls = [];
    const code = await runCli(['tick'], {
      fs: spyFs,
      os: { homedir: () => home, userInfo: () => ({ homedir: home }) },
      env: { FACTORY_API_KEY: FAKE_KEY },
      now: () => new Date(T0 + 15 * MIN),
      tickBudgetMs: 2500,
      fetch: async (url, init = {}) => {
        const u = new URL(url);
        calls.push({ method: String(init.method ?? 'GET').toUpperCase(), path: u.pathname });
        const raw = JSON.stringify({ ok: true });
        return { ok: true, status: 200, text: async () => raw, json: async () => JSON.parse(raw) };
      },
    });

    assert.equal(code, EXIT.OK);
    const maxPerFile = Math.max(0, ...perFileReads.values());
    assert.ok(maxPerFile <= 1, `expected each outbox file read at most once per tick, got max ${maxPerFile} (total=${totalOutboxReads})`);
    assert.ok(totalOutboxReads <= 200, `expected <= 200 outbox reads, got ${totalOutboxReads}`);
    const mainPosts = calls.filter((c) => c.method === 'POST' && c.path === `/api/v0/sessions/${mainId}/messages`);
    assert.equal(mainPosts.length, 1, `expected 1 main notice POST in first tick, got ${JSON.stringify(calls)}`);
    const projAfter = JSON.parse(fs.readFileSync(path.join(sdir, 'projects', `${projId}.json`), 'utf8'));
    const unclearAfter = projAfter.slots.find((s) => s.roleId === unclearRole);
    assert.equal(typeof unclearAfter?.noticeAt, 'string', 'noticeAt must be set on UNCLEAR seat in first tick');
  });
});

test('many expired unacknowledged outbox deadlines + due retry exhausting budget in processDue does not delay UNCLEAR main notice', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = newHome(root, 'due-budget-notice');
    const sdir = stateDirOf(home);
    const stateDirId = uid(1500);
    const projId = uid(1501);
    const mainRole = uid(1502);
    const mainId = uid(1503);
    const unclearRole = uid(1504);
    const codeVer = JSON.parse(fs.readFileSync(new URL('../workstream-router/.factory-plugin/plugin.json', import.meta.url), 'utf8')).version;

    fs.mkdirSync(path.join(sdir, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(sdir, 'outbox'), { recursive: true });
    fs.writeFileSync(path.join(sdir, 'format.json'), JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId, codeVersion: codeVer }));
    fs.writeFileSync(path.join(sdir, 'config.json'), JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: 'computer-a' }));

    const createdAt = new Date(T0).toISOString();
    const deadlineAt = new Date(T0 + 60 * MIN).toISOString();
    fs.writeFileSync(path.join(sdir, 'projects', `${projId}.json`), JSON.stringify({
      formatVersion: FORMAT_VERSION,
      projectId: projId,
      name: 'BudgetNoticeProj',
      status: 'ACTIVE',
      stateHost: 'computer-a',
      stateDirId,
      main: { roleId: mainRole, sessionId: mainId },
      slots: [
        {
          roleId: unclearRole,
          name: 'UnclearSeat',
          source: { kind: 'template', id: 'core-development-partner' },
          sessionId: null,
          hostComputerId: null,
          models: { orchestrator: 'model-a', agent: 'model-a' },
          state: 'UNCLEAR',
          workText: 'unclear task',
          events: [],
        },
      ],
      questions: [],
      ledger: {},
    }));

    for (let i = 1; i <= 199; i += 1) {
      const evId = uid(1600 + i);
      fs.writeFileSync(path.join(sdir, 'outbox', `${evId}.json`), JSON.stringify({
        formatVersion: FORMAT_VERSION,
        eventId: evId,
        typ: 'MSG',
        kind: 'free',
        projectId: '-',
        target: { sessionId: uid(1999), name: 'Peer' },
        header: `[wsr/1 MSG e=${evId}]`,
        body: 'expired unacked message',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
        state: 'OPEN',
        endState: null,
        log: [],
      }));
    }

    const retryId = uid(1900);
    const retryAt = new Date(T0 + 50 * MIN).toISOString();
    const retryDeadline = new Date(T0 + 110 * MIN).toISOString();
    fs.writeFileSync(path.join(sdir, 'outbox', `${retryId}.json`), JSON.stringify({
      formatVersion: FORMAT_VERSION,
      eventId: retryId,
      typ: 'MSG',
      kind: 'free',
      projectId: '-',
      target: { sessionId: uid(1998), name: 'RetryPeer' },
      header: `[wsr/1 MSG e=${retryId}]`,
      body: 'due retry message',
      createdAt: retryAt,
      firstAttemptAt: retryAt,
      deadlineAt: retryDeadline,
      attempts: [{ k: 1, at: retryAt, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
      state: 'OPEN',
      endState: null,
      log: [],
    }));

    const calls = [];
    const code = await runCli(['tick'], {
      fs: fsp,
      os: { homedir: () => home, userInfo: () => ({ homedir: home }) },
      env: { FACTORY_API_KEY: FAKE_KEY },
      now: () => new Date(T0 + 65 * MIN),
      tickBudgetMs: 1000,
      fetch: async (url, init = {}) => {
        const u = new URL(url);
        const method = String(init.method ?? 'GET').toUpperCase();
        calls.push({ method, path: u.pathname });
        if (method === 'GET') {
          await sleep(25);
          const raw = JSON.stringify({ messages: [] });
          return { ok: true, status: 200, text: async () => raw, json: async () => JSON.parse(raw) };
        }
        const raw = JSON.stringify({ ok: true });
        return { ok: true, status: 200, text: async () => raw, json: async () => JSON.parse(raw) };
      },
    });

    assert.equal(code, EXIT.UNPROVEN);
    const historyGets = calls.filter((c) => c.method === 'GET' && c.path === `/api/v0/sessions/${uid(1999)}/messages`);
    assert.ok(historyGets.length > 0 && historyGets.length < 199, `expected processDue to exhaust tickBudgetMs mid-deadlines, got ${historyGets.length} GETs`);
    assert.equal(calls.filter((c) => c.method === 'POST' && c.path === `/api/v0/sessions/${uid(1998)}/messages`).length, 0);
    const mainPosts = calls.filter((c) => c.method === 'POST' && c.path === `/api/v0/sessions/${mainId}/messages`);
    assert.equal(mainPosts.length, 1, `expected 1 UNCLEAR main notice POST in first tick, got ${mainPosts.length}`);
    const projAfter = JSON.parse(fs.readFileSync(path.join(sdir, 'projects', `${projId}.json`), 'utf8'));
    const unclearAfter = projAfter.slots.find((s) => s.roleId === unclearRole);
    assert.equal(typeof unclearAfter?.noticeAt, 'string', 'noticeAt must be set on UNCLEAR seat in first tick');
  });
});

