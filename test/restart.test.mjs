import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { createRest } from '../workstream-router/bin/rest.mjs';
import { STATE_DIR_NAME, acquireLock } from '../workstream-router/bin/state.mjs';
import { processNotices, processRestarts } from '../workstream-router/bin/team.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { runInProcess, startChild } from '../test-helpers/tick-driver.mjs';
import { fixedPrefixUid as uid, msgsPath, sessPath } from '../test-helpers/session-api.mjs';

// Seam tests for seats a crashed command left behind: a silent `wsr tick` ends a seat left in
// MODEL as REQUIRES_FORCE, never restarts a seat whose start is unclear, and tells the main
// session once about every seat that needs a person.
// Sequential single-actor ticks run in-process through the shared tick driver with a fixed clock
// and fake REST; crashing, killed, or concurrent actors run in their own child process. Without
// an OS lock the state refuses writes, so these tests are skipped there.
const IS_WIN = process.platform === 'win32';
const SKIP = !OS_LOCK && 'needs an OS lock';
const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;
const T0 = Date.parse('2026-05-01T12:00:00.000Z');
const CASE_MS = 90000;
// A seat counts as left behind once the longest model check of a command is over: PATCH and
// CHECK one REST timeout (30 s) each, the 5 min poll, a last history read and one minute, 7.5 min
// from the stamp the command sets right before its check.
const YOUNG = T0 + 1 * MIN;
const AGED = T0 + 8 * MIN;
const AFTER_CHECK = AGED + 30 * 1000;
const MAIN = uid(1);
const CHILD = uid(2);
const HELP = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-a   Model A\n';

const live = new Set();

function startWsr(root, home, argv, { now = T0, routes = {}, ownId = '', uuidStart = 900, budgetMs, restTimeoutMs } = {}) {
  return startChild(root, home, argv, {
    live, now, routes, ownId, uuidStart, budgetMs, restTimeoutMs,
    fakeDroid: true, fastSleep: true, timeoutMs: 60000,
  });
}

let tickSeq = 0;
const spawnTick = (root, home, o = {}) => startWsr(root, home, ['tick'], { uuidStart: 5000 + 100 * (++tickSeq), ...o }).done;
const tick = (_root, home, { now = T0, routes = {}, ownId = '', uuidStart, budgetMs, restTimeoutMs } = {}) => runInProcess(home, ['tick'], {
  now,
  routes,
  ownId,
  uuidStart: uuidStart ?? (5000 + 100 * (++tickSeq)),
  budgetMs,
  restTimeoutMs,
  fakeDroid: true,
  fastSleep: true,
});
const show = (r) => JSON.stringify({ code: r.code, signal: r.signal, stdout: r.stdout.slice(0, 600), stderr: r.stderr.slice(0, 600), calls: r.calls.map((c) => `${c.method} ${c.path} ${c.first ?? ''}`) });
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-restart-'));
  try {
    await fn(root);
  } finally {
    for (const c of live) { try { c.kill('SIGKILL'); } catch {} }
    await sleep(50);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const newHome = (root, name) => {
  const home = path.join(root, name);
  fs.mkdirSync(home, { recursive: true });
  return home;
};
const cloneHome = (root, from, name) => {
  const home = path.join(root, name);
  fs.cpSync(from, home, { recursive: true });
  return home;
};
const stateDirOf = (home) => path.join(home, STATE_DIR_NAME);
const projectFile = (home) => {
  const dir = path.join(stateDirOf(home), 'projects');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  return path.join(dir, files[0]);
};
const onlyProject = (home) => JSON.parse(fs.readFileSync(projectFile(home), 'utf8'));
const editProject = (home, fn) => {
  const file = projectFile(home);
  fs.writeFileSync(file, JSON.stringify(fn(JSON.parse(fs.readFileSync(file, 'utf8'))), null, 2));
};
const seatView = (s) => ({
  state: s.state, reason: s.reason ?? null, sessionId: s.sessionId, models: s.models,
  events: (s.events ?? []).map((e) => ({ typ: e.typ, attempts: e.attempts?.length ?? 0, endState: e.endState })),
});

function assertSilent(r, what = 'tick') {
  assert.equal(r.stdout, '', `${what} wrote to stdout: ${show(r)}`);
  assert.equal(r.stderr, '', `${what} wrote to stderr: ${show(r)}`);
}

const toChild = (r) => r.calls.filter((c) => c.path.startsWith(sessPath(CHILD)));
const patches = (r) => r.calls.filter((c) => c.method === 'PATCH');
const checks = (r) => r.calls.filter((c) => c.method === 'POST' && /^\[wsr\/1 CHECK /.test(c.first ?? ''));
const starts = (r) => r.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
const assigns = (r) => r.calls.filter((c) => c.method === 'POST' && /^\[wsr\/1 ASSIGN /.test(c.first ?? ''));
const notices = (r) => r.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN));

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

// In-process command of today, used to build state and as the reference for `team continue`.
async function cli(home, argv, { now = T0, routes = {}, ownId = MAIN, uuidStart = 100 } = {}) {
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
    execFile: async () => ({ stdout: HELP, stderr: '' }),
    sleep: async () => {},
    now: () => new Date(now),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  const code = await runCli(argv, deps);
  return { code, out, err, calls };
}

const homeOf = (sessionId, title) => ({
  status: 200,
  json: {
    workstreams: [{ sessionId, title, status: 'running', access: 'owner' }],
    pagination: { hasMore: false, nextCursor: null },
  },
});

async function startProject(home, title = 'RestartProj') {
  const st = await cli(home, ['start'], {
    routes: {
      'GET /api/v0/sessions/workstreams/home': homeOf(MAIN, title),
      [`GET ${sessPath(MAIN)}`]: { status: 200, json: { sessionId: MAIN, title, status: 'running', computerId: 'comp-a' } },
      'GET /api/v0/computers': { status: 200, json: { computers: [{ id: 'comp-a', name: 'Host A' }] } },
    },
  });
  assert.equal(st.code, EXIT.OK, JSON.stringify(st.err));
}

const childRoutes = (title = 'Kid') => ({
  'GET /api/v0/sessions/workstreams/home': homeOf(CHILD, title),
  [`GET ${sessPath(CHILD)}`]: { status: 200, json: { sessionId: CHILD, title, status: 'running', computerId: 'comp-a' } },
});

// The command `team add --existing` is killed while its model PATCH hangs: the seat stays in
// MODEL, nothing tells whether the PATCH arrived.
async function crashInModel(root, home, { childTitle = 'Kid' } = {}) {
  await startProject(home);
  const wf = path.join(home, 'work.txt');
  fs.writeFileSync(wf, 'task');
  const run = startWsr(root, home, ['team', 'add', '--existing', CHILD, '--model', 'model-a', '--text-file', wf, '--force'], {
    now: T0, ownId: MAIN, uuidStart: 200, restTimeoutMs: 50000,
    routes: { ...childRoutes(childTitle), [`PATCH ${sessPath(CHILD)}`]: { hang: true } },
  });
  let ended = false;
  run.done.then(() => { ended = true; });
  await waitFor(() => ended || run.calls().some((c) => c.method === 'PATCH'), 'the PATCH of team add');
  if (ended) {
    const r = await run.done;
    assert.fail(`team add exited before PATCH: ${show(r)}`);
  }
  hardKill(run.child);
  await run.done;
  const s = onlyProject(home).slots[0];
  assert.equal(s.state, 'MODEL');
  return s;
}

// The command `team add --template` gets 503 on its start POST: the seat is UNCLEAR, exit 3.
async function unclearSeat(home, { projectTitle = 'RestartProj' } = {}) {
  await startProject(home, projectTitle);
  const r = await cli(home, ['team', 'add', '--template', 'core-development-partner', '--model', 'model-a', '--agent-model', 'model-a'], {
    uuidStart: 300, routes: { 'POST /api/v0/sessions/workstreams': { status: 503, json: { error: 'busy' } } },
  });
  assert.equal(r.code, EXIT.PENDING, JSON.stringify(r));
  const s = onlyProject(home).slots[0];
  assert.equal(s.state, 'UNCLEAR');
  return s;
}

const continueRoutes = () => ({
  [`PATCH ${sessPath(CHILD)}`]: { status: 200, json: {} },
  [`POST ${msgsPath(CHILD)}`]: { status: 200, json: { ok: true } },
  [`POST ${msgsPath(MAIN)}`]: { status: 200, json: { ok: true } },
});
const answered = (checkHeader, modelId = 'model-a') => ({
  [`GET ${msgsPath(CHILD)}`]: { status: 200, json: { messages: [
    { role: 'user', seq: 1, text: `${checkHeader}\n\nModel check.` },
    { role: 'assistant', seq: 2, text: 'ok', modelId },
  ], pagination: { hasMore: false, nextCursor: null } } },
  [`POST ${msgsPath(CHILD)}`]: { status: 200, json: { ok: true } },
  [`POST ${msgsPath(MAIN)}`]: { status: 200, json: { ok: true } },
});

test('restart F72: a seat left in MODEL by a killed command is left alone while young; an aged one gets no PATCH and ends MODEL_FAILED (REQUIRES_FORCE) with one notice; a retry killed in its PATCH or CHECK is reported once too; team continue --force finishes it', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    const b = cloneHome(root, a, 'b');

    const r0 = await tick(root, a, { now: YOUNG, routes: continueRoutes() });
    assertSilent(r0);
    assert.deepEqual(toChild(r0), [], `a young MODEL seat may still belong to a running command: ${show(r0)}`);

    const r1 = await tick(root, a, { now: AGED, routes: continueRoutes() });
    assertSilent(r1);
    assert.equal(patches(r1).length, 0, `the aged MODEL seat must not be PATCHed by tick: ${show(r1)}`);
    assert.equal(checks(r1).length, 0, show(r1));
    assert.equal(starts(r1).length, 0, 'a start POST for a seat that already has a session');
    assert.equal(assigns(r1).length, 0, 'ASSIGN must not be sent by tick');
    assert.equal(notices(r1).length, 1, `expected one notice to main: ${show(r1)}`);
    const failed = onlyProject(a).slots[0];
    assert.equal(failed.state, 'MODEL_FAILED');
    assert.equal(failed.reason, 'REQUIRES_FORCE');
    assert.equal(failed.restart?.phase, 'DONE');

    const r2 = await tick(root, a, { now: AFTER_CHECK, routes: continueRoutes() });
    assertSilent(r2);
    assert.equal(patches(r2).length + checks(r2).length, 0, `no PATCH or CHECK on follow-up tick: ${show(r2)}`);
    assert.equal(notices(r2).length, 0, 'no second notice to the main');

    const retryAt = AFTER_CHECK + MIN;
    for (const hangAt of ['PATCH', 'CHECK']) {
      const c = cloneHome(root, a, `killed-${hangAt}`);
      const hangRoute = hangAt === 'PATCH' ? `PATCH ${sessPath(CHILD)}` : `POST ${msgsPath(CHILD)}`;
      const hand = startWsr(root, c, ['team', 'continue', 'Kid', '--force'], {
        now: retryAt, ownId: MAIN, uuidStart: 3000, restTimeoutMs: 50000,
        routes: { ...continueRoutes(), [hangRoute]: { hang: true } },
      });
      let handEnded = false;
      hand.done.then(() => { handEnded = true; });
      await waitFor(
        () => handEnded || (hangAt === 'PATCH' ? patches({ calls: hand.calls() }).length : checks({ calls: hand.calls() }).length),
        `the ${hangAt} of the hand command`,
      );
      if (handEnded) assert.fail(`${hangAt}: hand command exited before ${hangAt}: ${show(await hand.done)}`);
      const rDuring = await tick(root, c, { now: retryAt + 7 * MIN, routes: continueRoutes() });
      hardKill(hand.child);
      await hand.done;
      assertSilent(rDuring, `tick during ${hangAt}`);
      assert.deepEqual(rDuring.calls, [], `${hangAt}: tick made a REST call while the hand command was still running: ${show(rDuring)}`);
      const counts = [];
      for (const at of [retryAt + 8 * MIN, retryAt + 9 * MIN, retryAt + 20 * MIN]) {
        const r = await tick(root, c, { now: at, routes: continueRoutes() });
        assertSilent(r, `tick after ${hangAt}`);
        assert.deepEqual(toChild(r), [], `${hangAt}: tick called the seat after a killed retry: ${show(r)}`);
        counts.push(notices(r).length);
      }
      assert.deepEqual(counts, [1, 0, 0], `${hangAt}: expected one notice on the first aged tick and none after`);
      const after = onlyProject(c).slots[0];
      assert.equal(after.state, 'MODEL_FAILED', `${hangAt}: seat did not end MODEL_FAILED`);
      assert.equal(after.reason, 'REQUIRES_FORCE', `${hangAt}: seat did not end REQUIRES_FORCE`);
      assert.equal(after.restart?.phase, 'DONE', `${hangAt}: seat restart phase is not DONE`);
    }

    // Reference: the hand command with --force on both homes finishes the seat identically.
    const handRoutes = () => {
      let header = null;
      return {
        [`PATCH ${sessPath(CHILD)}`]: { status: 200, json: {} },
        [`POST ${msgsPath(CHILD)}`]: (rec) => { header ??= rec.body.text.split('\n')[0]; return { status: 200, json: {} }; },
        [`GET ${msgsPath(CHILD)}`]: () => answered(header)[`GET ${msgsPath(CHILD)}`],
      };
    };
    const refA = await cli(a, ['team', 'continue', 'Kid', '--force'], { now: AFTER_CHECK + MIN, uuidStart: 600, routes: handRoutes() });
    assert.equal(refA.code, EXIT.OK, JSON.stringify(refA));
    const refB = await cli(b, ['team', 'continue', 'Kid', '--force'], { now: AGED, uuidStart: 600, routes: handRoutes() });
    assert.equal(refB.code, EXIT.OK, JSON.stringify(refB));
    const sa = onlyProject(a).slots[0], sb = onlyProject(b).slots[0];
    assert.equal(sa.state, 'ASSIGNING');
    assert.deepEqual(seatView(sa), seatView(sb), 'continuing after REQUIRES_FORCE left a different seat');

    const r3 = await tick(root, a, { now: AFTER_CHECK + 2 * MIN, routes: continueRoutes() });
    assert.deepEqual(toChild(r3), [], `the finished continue ran again: ${show(r3)}`);
  });
});

test('restart UNCLEAR: never restarted over many ticks; exactly one message to the main naming the seat and the hand commands, cleaned and without the key', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const seat = await unclearSeat(a, { projectTitle: `Proj ${FAKE_KEY} fk-abc123 \u0007bell` });
    const slot8 = seat.roleId.slice(0, 8);
    const all = [];
    for (const at of [YOUNG, AGED, T0 + 20 * MIN, T0 + 40 * MIN, T0 + 59 * MIN]) {
      const r = await tick(root, a, { now: at, routes: continueRoutes() });
      assertSilent(r);
      assert.equal(starts(r).length, 0, 'UNCLEAR seat restarted');
      assert.equal(patches(r).length, 0);
      all.push(...r.calls);
    }
    const sent = all.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN));
    assert.equal(sent.length, 1, `expected exactly one message to the main, got ${sent.length}`);
    const text = sent[0].text;
    assert.match(sent[0].first, /^\[wsr\/1 MSG /);
    assert.ok(text.includes(slot8), `the message does not name seat ${slot8}: ${text}`);
    assert.ok(text.includes(`wsr team show ${slot8}`), text);
    assert.ok(text.includes(`wsr team drop ${slot8}`), text);
    assert.ok(!text.includes(FAKE_KEY) && !text.includes('fk-abc123'), 'secret in the message');
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text), 'control character in the message');
    const s = onlyProject(a).slots[0];
    assert.equal(s.state, 'UNCLEAR');
    assert.equal(s.sessionId, null);
  });
});

test('restart STARTING: a command killed during its start POST leaves the seat unclear; ticks send no start POST, no PATCH, and one message to the main', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await startProject(a);
    const run = startWsr(root, a, ['team', 'add', '--template', 'core-development-partner', '--model', 'model-a', '--agent-model', 'model-a'], {
      now: T0, ownId: MAIN, uuidStart: 300, restTimeoutMs: 50000,
      routes: { 'POST /api/v0/sessions/workstreams': { hang: true } },
    });
    await waitFor(() => run.calls().some((c) => c.path === '/api/v0/sessions/workstreams'), 'the start POST');
    hardKill(run.child);
    await run.done;
    const before = onlyProject(a).slots[0];
    assert.equal(before.state, 'STARTING');
    let sent = 0;
    for (const at of [AGED, T0 + 30 * MIN]) {
      const r = await tick(root, a, { now: at, routes: continueRoutes() });
      assertSilent(r);
      assert.equal(starts(r).length, 0, 'the start POST was repeated');
      assert.equal(patches(r).length, 0);
      sent += notices(r).length;
    }
    assert.equal(sent, 1, 'expected exactly one message to the main');
    const after = onlyProject(a).slots[0];
    assert.equal(after.sessionId, null);
    assert.ok(['STARTING', 'UNCLEAR'].includes(after.state), after.state);
  });
});

test('restart aged MODEL over many ticks: never sends PATCH (no storm), ends MODEL_FAILED (REQUIRES_FORCE), and the main gets one message', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    const b = cloneHome(root, a, 'b');
    const busy = { ...continueRoutes(), [`PATCH ${sessPath(CHILD)}`]: { status: 429, json: { error: 'slow down' } } };
    let patchCount = 0, sent = 0;
    for (const at of [AGED, AGED + MIN, T0 + 20 * MIN, T0 + 45 * MIN]) {
      const r = await tick(root, a, { now: at, routes: busy });
      assertSilent(r);
      patchCount += patches(r).length;
      sent += notices(r).length;
    }
    assert.equal(patchCount, 0, `expected zero PATCHes over four ticks, got ${patchCount}`);
    assert.equal(sent, 1, 'expected exactly one message to the main');
    const sa = onlyProject(a).slots[0];
    assert.equal(sa.state, 'MODEL_FAILED');
    assert.equal(sa.reason, 'REQUIRES_FORCE');
    assert.equal(sa.restart?.phase, 'DONE');
    const ref = await cli(b, ['team', 'continue', 'Kid', '--force'], { now: AGED, routes: busy });
    assert.equal(ref.code, EXIT.FAIL, JSON.stringify(ref));
    assert.equal(onlyProject(b).slots[0].state, 'MODEL_FAILED');
  });
});

test('restart budget: when the outbox phase spends the budget, the aged MODEL seat waits; the next tick transitions it to REQUIRES_FORCE without PATCH', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    const other = uid(9);
    const msgFile = path.join(root, 'restart-msg1.txt');
    fs.writeFileSync(msgFile, 'hello\n', 'utf8');
    const sendR = await cli(a, ['send', other, '--file', msgFile], {
      now: AGED, uuidStart: 700,
      routes: { 'GET /api/v0/sessions/workstreams/home': homeOf(other, 'Other'), [`POST ${msgsPath(other)}`]: { status: 200, json: {} } },
    });
    assert.equal(sendR.code, EXIT.PENDING, JSON.stringify(sendR));
    const atDeadline = AGED + 60 * MIN + 120;
    const slowHistory = { ...continueRoutes(), [`GET ${msgsPath(other)}`]: { status: 200, json: { messages: [] }, delay: 400 } };
    const r1 = await tick(root, a, { now: atDeadline, routes: slowHistory, budgetMs: 200 });
    assertSilent(r1);
    assert.equal(patches(r1).length, 0, `PATCH after the budget was spent: ${show(r1)}`);
    assert.equal(onlyProject(a).slots[0].state, 'MODEL', 'aged seat should wait when outbox spent budget');
    const r2 = await tick(root, a, { now: atDeadline + MIN, routes: continueRoutes() });
    assertSilent(r2);
    assert.equal(patches(r2).length, 0, `tick must not PATCH: ${show(r2)}`);
    const s2 = onlyProject(a).slots[0];
    assert.equal(s2.state, 'MODEL_FAILED');
    assert.equal(s2.reason, 'REQUIRES_FORCE');
    assert.equal(s2.restart?.phase, 'DONE');
  });
});

test('restart two ticks at once: zero PATCHes and one notice in total', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    const slow = { ...continueRoutes(), [`POST ${msgsPath(MAIN)}`]: { status: 200, json: {}, delay: 300 } };
    const [x, y] = await Promise.all([spawnTick(root, a, { now: AGED, routes: slow }), spawnTick(root, a, { now: AGED, routes: slow })]);
    assertSilent(x);
    assertSilent(y);
    assert.equal(patches(x).length + patches(y).length, 0, `${show(x)} ${show(y)}`);
    assert.equal(checks(x).length + checks(y).length, 0);
    assert.equal(notices(x).length + notices(y).length, 1, `${show(x)} ${show(y)}`);
    const s = onlyProject(a).slots[0];
    assert.equal(s.state, 'MODEL_FAILED');
    assert.equal(s.reason, 'REQUIRES_FORCE');
    assert.equal(s.restart?.phase, 'DONE');
  });
});

// Two ticks could each lose one lock attempt to the other, and then neither told the main.
test('restart notice: a notice that found the lock busy is tried again later in the same tick, a sent one is not; a project closed before its turn is left alone', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await unclearSeat(a);
    const calls = [];
    let seq = 7000;
    const env = { FACTORY_API_KEY: FAKE_KEY };
    const deps = {
      os: { userInfo: () => ({ homedir: a, username: 'test' }), homedir: () => a, tmpdir: os.tmpdir },
      fs: fsp, platform: process.platform, env, lockWaitMs: 0,
      now: () => new Date(YOUNG), randomUUID: () => uid(++seq), out: () => {}, err: () => {},
    };
    const rest = createRest({ env, fetch: fakeFetch({ [`POST ${msgsPath(MAIN)}`]: { status: 503, json: {} } }, calls) });
    const ctx = { argv: [], opts: {}, dir: stateDirOf(a), deps, rest, holdReports: true };
    const posts = () => calls.filter((c) => c.method === 'POST' && c.path === msgsPath(MAIN)).length;

    const lock = await acquireLock(stateDirOf(a), deps);
    try { await processNotices(ctx); } finally { await lock.release(); }
    assert.equal(posts(), 0, 'a notice went out without the lock');
    await processRestarts(ctx);
    assert.equal(posts(), 1, 'the notice was given up after one busy lock');
    await processNotices(ctx);
    await processRestarts(ctx);
    assert.equal(posts(), 1, 'the notice was sent twice');

    const base = onlyProject(a);
    const open = { ...base, slots: [{ ...base.slots[0], state: 'MODEL', sessionId: CHILD, modelAt: new Date(T0 - 60 * MIN).toISOString() }] };
    // overBudget runs after openProjects lists seats and before the seat's lock.
    for (const end of [{ status: 'CLOSED' }, { closing: { reason: 'MAIN_ARCHIVED', mainSessionId: MAIN, at: new Date(YOUNG).toISOString() } }]) {
      editProject(a, () => open);
      let done = false;
      const overBudget = () => { if (!done) { done = true; editProject(a, () => ({ ...open, ...end })); } return false; };
      await processRestarts({ ...ctx, overBudget });
      assert.deepEqual(onlyProject(a).slots, open.slots, `project end ${JSON.stringify(end)} must leave the seat alone`);
    }
    editProject(a, () => open);
    await processRestarts(ctx);
    assert.equal(onlyProject(a).slots[0].state, 'MODEL_FAILED');
  });
});

test('restart broken seat: a MODEL seat without a valid session is skipped without REST; a valid seat in the same project transitions to REQUIRES_FORCE without PATCH', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const good = await crashInModel(root, a);
    editProject(a, (p) => ({ ...p, slots: [...p.slots, { ...good, roleId: uid(77), name: 'Broken', sessionId: 'not-a-session' }] }));
    const r = await tick(root, a, { now: AGED, routes: continueRoutes() });
    assertSilent(r);
    assert.ok(!r.calls.some((c) => c.path.includes('not-a-session')), `REST call for the broken seat: ${show(r)}`);
    assert.equal(patches(r).length, 0, `tick must not PATCH: ${show(r)}`);
    const validSeat = onlyProject(a).slots.find((x) => x.name === 'Kid');
    assert.equal(validSeat.state, 'MODEL_FAILED');
    assert.equal(validSeat.reason, 'REQUIRES_FORCE');
    assert.equal(validSeat.restart?.phase, 'DONE');
    assert.equal(notices(r).length, 1, show(r));
  });
});

test('restart without a valid main session: the aged seat transitions to REQUIRES_FORCE without PATCH, no message goes to an invalid target', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    editProject(a, (p) => ({ ...p, main: { ...p.main, sessionId: 'invalid' } }));
    const r = await tick(root, a, { now: AGED, routes: continueRoutes() });
    assertSilent(r);
    assert.equal(patches(r).length, 0, `tick must not PATCH: ${show(r)}`);
    assert.ok(!r.calls.some((c) => c.path.includes('invalid')), 'message to an invalid main');
    const s = onlyProject(a).slots[0];
    assert.equal(s.state, 'MODEL_FAILED');
    assert.equal(s.reason, 'REQUIRES_FORCE');
    assert.equal(s.restart?.phase, 'DONE');
  });
});

test('restart stale seat without a MODEL time (written by older code): the first tick only notes the time, the seat transitions to REQUIRES_FORCE once aged without PATCH', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    editProject(a, (p) => ({ ...p, slots: p.slots.map(({ modelAt: _m, ...s }) => s) }));
    const r1 = await tick(root, a, { now: AGED, routes: continueRoutes() });
    assertSilent(r1);
    assert.deepEqual(toChild(r1), [], `a seat of unknown age was touched at once: ${show(r1)}`);
    assert.equal(onlyProject(a).slots[0].state, 'MODEL');
    const r2 = await tick(root, a, { now: AGED + 8 * MIN, routes: continueRoutes() });
    assertSilent(r2);
    assert.equal(patches(r2).length, 0, `tick must not PATCH: ${show(r2)}`);
    const s = onlyProject(a).slots[0];
    assert.equal(s.state, 'MODEL_FAILED');
    assert.equal(s.reason, 'REQUIRES_FORCE');
    assert.equal(s.restart?.phase, 'DONE');
    assert.equal(notices(r2).length, 1, show(r2));
  });
});

test('restart message to the main fails (503): it is not sent again by later ticks; the next command reports its result once', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await unclearSeat(a);
    const down = { [`POST ${msgsPath(MAIN)}`]: { status: 503, json: {} }, [`GET ${msgsPath(MAIN)}`]: { status: 200, json: { messages: [] } } };
    let sent = 0;
    for (const at of [YOUNG, T0 + 15 * MIN, T0 + 30 * MIN, T0 + 70 * MIN]) {
      const r = await tick(root, a, { now: at, routes: down });
      assertSilent(r);
      sent += notices(r).length;
    }
    assert.equal(sent, 1, `expected exactly one POST to the main, got ${sent}`);
    const st = await cli(a, ['status'], { now: T0 + 71 * MIN });
    const lines = st.out.filter((l) => /MSG to /.test(l) && /UNVERIFIABLE/.test(l));
    assert.equal(lines.length, 1, JSON.stringify(st.out));
    const st2 = await cli(a, ['status'], { now: T0 + 72 * MIN });
    assert.equal(st2.out.filter((l) => /UNVERIFIABLE/.test(l)).length, 0, JSON.stringify(st2.out));
  });
});

test('restart next to a running hand command: team continue stamps the seat before its model check; a tick while it polls does nothing; once the command died and the wait is over, the tick ends it with REQUIRES_FORCE without PATCH', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    const handAt = T0 + 10 * MIN;
    const hand = startWsr(root, a, ['team', 'continue', 'Kid', '--force'], {
      now: handAt, ownId: MAIN, uuidStart: 3000, restTimeoutMs: 50000,
      routes: { ...continueRoutes(), [`GET ${msgsPath(CHILD)}`]: { hang: true } },
    });
    let handEnded = false;
    hand.done.then(() => { handEnded = true; });
    await waitFor(() => handEnded || hand.calls().some((c) => c.method === 'GET'), 'the poll of the hand command');
    if (handEnded) assert.fail(`hand command exited before poll: ${show(await hand.done)}`);
    const r1 = await spawnTick(root, a, { now: handAt + 5000, routes: continueRoutes() });
    hardKill(hand.child);
    const h = await hand.done;
    assertSilent(r1);
    assert.equal(patches(h).length, 1);
    assert.equal(patches(r1).length + checks(r1).length, 0, `the tick continued a seat whose hand command still polls: ${show(r1)}`);
    const r2 = await tick(root, a, { now: handAt + 7 * MIN, routes: continueRoutes() });
    assert.deepEqual(toChild(r2), [], `the tick did not wait the full model check of the hand command: ${show(r2)}`);
    const r3 = await tick(root, a, { now: handAt + 8 * MIN, routes: continueRoutes() });
    assertSilent(r3);
    assert.equal(patches(r3).length, 0, `tick must not PATCH after hand command died: ${show(r3)}`);
    assert.equal(checks(r3).length, 0);
    const s3 = onlyProject(a).slots[0];
    assert.equal(s3.state, 'MODEL_FAILED');
    assert.equal(s3.reason, 'REQUIRES_FORCE');
    assert.equal(s3.restart?.phase, 'DONE');
    assert.equal(notices(r3).length, 1, show(r3));
  });
});

test('restart next to other seats: an aged MODEL seat and an UNCLEAR seat in one project are both handled in the same tick, with one message each over many ticks', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const good = await crashInModel(root, a);
    editProject(a, (p) => ({ ...p, slots: [
      { ...good, roleId: ['a0790000', '0000', '4000', '8000', '000000000079'].join('-'), name: 'Lost', state: 'UNCLEAR', sessionId: null, events: [], restart: undefined },
      ...p.slots] }));
    const perTick = [];
    for (const at of [AGED, AGED + MIN, AGED + 20 * MIN, AGED + 40 * MIN]) {
      const r = await tick(root, a, { now: at, routes: continueRoutes() });
      assertSilent(r);
      assert.equal(r.code, EXIT.OK, show(r));
      assert.deepEqual(toChild(r), [], `tick called child: ${show(r)}`);
      perTick.push(notices(r));
    }
    const [first, ...later] = perTick;
    assert.equal(first.length, 2, `expected one message per seat in the first tick, got ${first.length}`);
    assert.equal(first.filter((n) => n.text.includes('Seat a0790000 is in UNCLEAR and')).length, 1, 'the other seat was not handled in the same tick');
    assert.equal(first.filter((n) => n.text.includes(`Seat ${good.roleId.slice(0, 8)} is in MODEL_FAILED (REQUIRES_FORCE) and`)).length, 1, 'the aged seat was not handled in the same tick');
    assert.deepEqual(later.flat(), [], 'later ticks sent extra notices');
    const p = onlyProject(a);
    const kid = p.slots.find((x) => x.name === 'Kid');
    assert.equal(kid.state, 'MODEL_FAILED');
    assert.equal(kid.reason, 'REQUIRES_FORCE');
    assert.equal(kid.restart?.phase, 'DONE');
    assert.equal(p.slots.find((x) => x.name === 'Lost').state, 'UNCLEAR');
  });
});

test('restart hand command after the tick ended the seat: team continue removes the restart mark; when it fails, the tick does not tell the main what the person just saw; when it succeeds, no mark is left', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    const r1 = await tick(root, a, { now: AGED, routes: continueRoutes() });
    assert.equal(notices(r1).length, 1, `expected one notice: ${show(r1)}`);
    assert.equal(onlyProject(a).slots[0].restart?.phase, 'DONE');
    const b = cloneHome(root, a, 'b');
    const hand = await cli(a, ['team', 'continue', 'Kid', '--force'], { now: AGED + 10000, uuidStart: 600,
      routes: { [`PATCH ${sessPath(CHILD)}`]: { status: 429, json: {} } } });
    assert.equal(hand.code, EXIT.FAIL, JSON.stringify(hand));
    assert.equal(onlyProject(a).slots[0].restart, undefined, 'team continue left the restart mark');
    const r2 = await tick(root, a, { now: AGED + 20000, routes: continueRoutes() });
    assert.equal(notices(r2).length, 0, 'main told about a failure the person saw at the hand command');
    let header = null;
    const ok = await cli(b, ['team', 'continue', 'Kid', '--force'], { now: AGED + 10000, uuidStart: 600, routes: {
      [`PATCH ${sessPath(CHILD)}`]: { status: 200, json: {} },
      [`POST ${msgsPath(CHILD)}`]: (rec) => { if (/CHECK/.test(rec.body.text.split('\n')[0])) header = rec.body.text.split('\n')[0]; return { status: 200, json: {} }; },
      [`GET ${msgsPath(CHILD)}`]: () => answered(header)[`GET ${msgsPath(CHILD)}`],
    } });
    assert.equal(ok.code, EXIT.OK, JSON.stringify(ok));
    const sb = onlyProject(b).slots[0];
    assert.equal(sb.state, 'ASSIGNING');
    assert.equal(sb.restart, undefined, 'the ASSIGN left the restart mark');
  });
});

test('restart killed while its message to the main hangs: the seat counts as told, the next tick sends nothing', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await unclearSeat(a);
    const run = startWsr(root, a, ['tick'], {
      now: YOUNG, uuidStart: 4000, restTimeoutMs: 50000, routes: { [`POST ${msgsPath(MAIN)}`]: { hang: true } },
    });
    let ended = false;
    run.done.then(() => { ended = true; });
    await waitFor(() => ended || run.calls().some((c) => c.path === msgsPath(MAIN)), 'the message of the tick');
    assert.ok(run.calls().some((c) => c.path === msgsPath(MAIN)), 'the tick did not send the message to the main');
    hardKill(run.child);
    await run.done;
    const r = await spawnTick(root, a, { now: YOUNG + MIN, routes: continueRoutes() });
    assertSilent(r);
    assert.equal(notices(r).length, 0, 'the message was sent again after a crash');
  });
});
test('guard F69: the main stopped after storing ACTIVE and the planned WORK; the next tick sends that WORK once, a second tick sends nothing', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await startProject(a);
    const wf = path.join(a, 'work.txt');
    fs.writeFileSync(wf, 'task');
    let assignHeader = null;
    const add = await cli(a, ['team', 'add', '--existing', CHILD, '--model', 'unchanged', '--text-file', wf], {
      uuidStart: 200,
      routes: { ...childRoutes(), [`POST ${msgsPath(CHILD)}`]: (rec) => { assignHeader = rec.body.text.split('\n')[0]; return { status: 200, json: {} }; } },
    });
    assert.equal(add.code, EXIT.OK, JSON.stringify(add));
    const ref = /e=([0-9a-f-]{36})/.exec(assignHeader)[1];
    const ackFile = path.join(a, 'ack.txt');
    fs.writeFileSync(ackFile, `[wsr/1 ACK ref=${ref} f=${CHILD} t=${MAIN}]\n\naccepted`);
    const rec = await cli(a, ['receive', '--file', ackFile], { now: T0 + MIN, uuidStart: 400 });
    assert.equal(rec.code, EXIT.OK, JSON.stringify(rec));
    const work = onlyProject(a).slots[0].events.find((e) => e.typ === 'WORK');
    assert.equal(work.state, 'PLANNED');
    const r1 = await tick(root, a, { now: T0 + 2 * MIN, routes: continueRoutes() });
    assertSilent(r1);
    const works = r1.calls.filter((c) => c.method === 'POST' && c.first === work.header);
    assert.equal(works.length, 1, show(r1));
    const r2 = await tick(root, a, { now: T0 + 3 * MIN, routes: continueRoutes() });
    assert.equal(r2.calls.filter((c) => c.first === work.header).length, 0, show(r2));
  });
});

test('restart hand command on a seat the tick ended: team continue clears the restart mark and the notice before its own check, so a tick beside its poll does nothing', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await crashInModel(root, a);
    const r1 = await tick(root, a, { now: AGED, routes: continueRoutes() });
    assert.equal(notices(r1).length, 1, `expected initial notice: ${show(r1)}`);
    const endedSeat = onlyProject(a).slots[0];
    assert.equal(endedSeat.state, 'MODEL_FAILED');
    assert.equal(endedSeat.restart?.phase, 'DONE');
    const hand = startWsr(root, a, ['team', 'continue', 'Kid', '--force'], {
      now: AGED + 10000, ownId: MAIN, uuidStart: 3000, restTimeoutMs: 50000,
      routes: { ...continueRoutes(), [`GET ${msgsPath(CHILD)}`]: { hang: true } },
    });
    let handEnded = false;
    hand.done.then(() => { handEnded = true; });
    await waitFor(() => handEnded || hand.calls().some((c) => c.method === 'GET'), 'hand command polling');
    if (handEnded) assert.fail(`hand command exited before poll: ${show(await hand.done)}`);
    const checking = onlyProject(a).slots[0];
    assert.equal(checking.restart, undefined);
    assert.equal(checking.noticeAt, undefined);
    const r2 = await spawnTick(root, a, { now: AGED + 20000, routes: continueRoutes() });
    hardKill(hand.child);
    await hand.done;
    assertSilent(r2);
    assert.deepEqual(toChild(r2), [], `the tick worked on a seat the hand command is checking: ${show(r2)}`);
    assert.equal(notices(r2).length, 0, 'the tick reported a seat the hand command is checking');
  });
});

test('restart after team resolve of a reported seat: resolve clears the notice, so a later tick failure is reported to the main once', { timeout: CASE_MS, skip: SKIP }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const s0 = await unclearSeat(a);
    const r1 = await tick(root, a, { now: YOUNG, routes: continueRoutes() });
    assert.equal(notices(r1).length, 1, `the UNCLEAR seat was not reported: ${show(r1)}`);
    const res = await cli(a, ['team', 'resolve', s0.name, '--session', CHILD], { now: YOUNG + MIN, uuidStart: 500, routes: childRoutes(`Kid [wsr:${s0.roleId.slice(0, 8)}]`) });
    assert.equal(res.code, EXIT.OK, JSON.stringify(res));
    assert.equal(onlyProject(a).slots[0].state, 'MODEL');
    const busy = { ...continueRoutes(), [`PATCH ${sessPath(CHILD)}`]: { status: 429, json: {} } };
    let sent = 0;
    for (const at of [YOUNG + 10 * MIN, YOUNG + 11 * MIN, YOUNG + 20 * MIN]) {
      const r = await tick(root, a, { now: at, routes: busy });
      assertSilent(r);
      sent += notices(r).length;
    }
    assert.equal(onlyProject(a).slots[0].state, 'MODEL_FAILED');
    assert.equal(sent, 1, 'tick failed the resolved seat but the main was not told once');
  });
});
