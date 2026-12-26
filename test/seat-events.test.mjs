import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, buildReply, pathMod } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME, acquireLock } from '../workstream-router/bin/state.mjs';
import { fixedPrefixUid as uid, homeEntry, sessionDetail } from '../test-helpers/session-api.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readOnlyProject, snapshotTree } from '../test-helpers/state-snapshots.mjs';

const FAKE_KEY = 'test-key-not-real';
const COMP_A = 'comp-host-alpha';
const COMP_B = 'comp-host-beta';
const MIN = 60 * 1000;
const roleUid = (hex8, n = 1) => `${hex8}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RAW_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-new    Updated model',
  '',
].join('\n');

function makeFakeFetch(routes = {}, onCall) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, headers, body, signal: init.signal };
    calls.push(rec);
    if (onCall) await onCall(rec);
    const key = `${method} ${u.pathname}`;
    const handler = typeof routes === 'function'
      ? routes
      : (routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*']);
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    if (spec instanceof Error) throw spec;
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

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-seat-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function homePage(workstreams, { hasMore = false, nextCursor = null } = {}) {
  return { status: 200, json: { workstreams, pagination: { hasMore, nextCursor } } };
}

function listPage(sessions, { hasMore = false, nextCursor = null } = {}) {
  return { status: 200, json: { sessions, pagination: { hasMore, nextCursor } } };
}

function computersList(computers = [{ id: COMP_A, name: 'Host Alpha' }]) {
  return { status: 200, json: { computers } };
}

function standardRoutes(ownId, {
  title = 'Project Alpha', access = 'owner', computerId = COMP_A, computers, extra = {},
} = {}) {
  const compList = computers ?? [{ id: computerId, name: 'Host Alpha' }];
  return {
    'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(ownId, { title, access })]),
    [`GET /api/v0/sessions/${ownId}`]: sessionDetail(ownId, { title, computerId }),
    'GET /api/v0/computers': computersList(compList),
    ...extra,
  };
}

function makeEnv(tmp, {
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, onFetch, execFile, sleep, restOptions, lockWaitMs,
} = {}) {
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedFs = {
    stat: async (orig, p, ...r) => (p === defaultProg ? { isFile: () => true } : orig(p, ...r)),
    access: async (orig, p, ...r) => (p === defaultProg ? undefined : orig(p, ...r)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(mergedFs, { stateDir });
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [];
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  let seq = uuidStart;
  const fakeExec = execFile ?? (async () => ({ stdout: HELP_MODELS }));
  const fakeSleep = sleep ?? (async (ms) => { clk.t += ms; });
  const hasPath = Object.keys(env).some((k) => (process.platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...(hasPath ? {} : { PATH: defaultBin }), ...env },
    fetch: recFetch.fetch,
    execFile: fakeExec,
    sleep: fakeSleep,
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(restOptions ? { restOptions } : {}),
    ...(lockWaitMs !== undefined ? { lockWaitMs } : {}),
  };
  return {
    deps, out, err, clock: clk, stateDir,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    deletes: () => recFetch.calls.filter((c) => c.method === 'DELETE'),
  };
}

async function writeCatalog(stateDir, templates) {
  await fsp.mkdir(stateDir, { recursive: true });
  await fsp.writeFile(
    path.join(stateDir, 'catalog.json'),
    JSON.stringify({ formatVersion: 1, templates }, null, 2) + '\n',
    'utf8',
  );
}

async function writeProjectFile(stateDir, proj) {
  const pDir = path.join(stateDir, 'projects');
  await fsp.mkdir(pDir, { recursive: true });
  await fsp.writeFile(path.join(pDir, `${proj.projectId}.json`), JSON.stringify(proj, null, 2) + '\n', 'utf8');
}

async function writeDueOutboxRetry(stateDir, { eventId, targetId, createdAt, deadlineAt, attempts }) {
  const { header, body } = buildMessage({ typ: 'MSG', eventId, from: '-', target: targetId, name: 'Main', text: 'due retry' });
  const ev = {
    formatVersion: FORMAT_VERSION, eventId, typ: 'MSG', kind: 'free', projectId: '-',
    target: { sessionId: targetId, name: 'Peer' }, header, body,
    createdAt, firstAttemptAt: createdAt,
    deadlineAt: deadlineAt ?? new Date(Date.parse(createdAt) + 60 * MIN).toISOString(),
    attempts, state: 'OPEN', endState: null, log: [],
  };
  const oDir = path.join(stateDir, 'outbox');
  await fsp.mkdir(oDir, { recursive: true });
  await fsp.writeFile(path.join(oDir, `${eventId}.json`), JSON.stringify(ev, null, 2) + '\n', 'utf8');
}

async function setupActiveProject(tmp, mainId, {
  title = 'Project Alpha', computerId = COMP_A, clock,
  templates = [{ id: 'dev', title: 'Backend Dev', text: 'Implement API endpoints.' }],
} = {}) {
  const e = makeEnv(tmp, { routes: standardRoutes(mainId, { title, computerId }), env: { FACTORY_SESSION_ID: mainId }, clock });
  assert.equal(await runCli(['start'], e.deps), EXIT.OK);
  if (templates) await writeCatalog(e.stateDir, templates);
  const proj = await readOnlyProject(e.stateDir);
  return { stateDir: e.stateDir, proj };
}

function makeModelCheckRoutes(targetId, {
  answerModelId = 'model-orch', patchSpec, postSpec, historyFn, onCheck,
} = {}) {
  let checkBody = null;
  let seq = 0;
  return {
    [`PATCH /api/v0/sessions/${targetId}`]: patchSpec ?? { status: 200, json: { ok: true } },
    [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
      const txt = rec.body?.text ?? '';
      if (txt.startsWith('[wsr/1 CHECK ')) {
        checkBody = txt;
        if (onCheck) onCheck(txt, rec);
      }
      return typeof postSpec === 'function' ? postSpec(rec) : (postSpec ?? { status: 200, json: { ok: true } });
    },
    [`GET /api/v0/sessions/${targetId}/messages`]: (rec) => {
      if (historyFn) return historyFn(rec, checkBody);
      seq += 2;
      return {
        status: 200,
        json: {
          messages: [
            { seq, role: 'assistant', modelId: answerModelId, text: 'ok' },
            { seq: seq - 1, role: 'user', text: checkBody },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      };
    },
  };
}

function makeAssignEvent(proj, { eventId, roleId, sessionId, name, at, deadlineAt, attempts }) {
  const until = new Date(Date.parse(at) + 50 * MIN).toISOString();
  const msg = buildMessage({
    typ: 'ASSIGN', eventId, projectId: proj.projectId, from: proj.main.sessionId,
    target: sessionId, roleId, name: proj.name, text: `project=${proj.name} mainHost=${proj.stateHost} until=${until}`,
  });
  return {
    eventId, typ: 'ASSIGN', kind: 'slot', target: { sessionId, name },
    header: msg.header, body: msg.body, createdAt: at, firstAttemptAt: at,
    deadlineAt: deadlineAt ?? new Date(Date.parse(at) + 60 * MIN).toISOString(),
    attempts: attempts ?? [{ k: 1, at, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state: 'OPEN', endState: null, log: [],
  };
}

function makePlannedWorkEvent(proj, { eventId, roleId, sessionId, name, createdAt, text = 'Do task' }) {
  const msg = buildMessage({
    typ: 'WORK', eventId, projectId: proj.projectId, from: proj.main.sessionId,
    target: sessionId, roleId, name: proj.name, text,
  });
  return {
    eventId, typ: 'WORK', kind: 'slot', target: { sessionId, name },
    header: msg.header, body: msg.body, createdAt,
    firstAttemptAt: null, deadlineAt: null, attempts: [], state: 'PLANNED', endState: null, log: [],
  };
}

function makeWorkEvent(proj, { eventId, roleId, sessionId, name, at, deadlineAt, attempts, state = 'OPEN', text = 'Do task' }) {
  const msg = buildMessage({
    typ: 'WORK', eventId, projectId: proj.projectId, from: proj.main.sessionId,
    target: sessionId, roleId, name: proj.name, text,
  });
  return {
    eventId, typ: 'WORK', kind: 'slot', target: { sessionId, name },
    header: msg.header, body: msg.body, createdAt: at, firstAttemptAt: at,
    deadlineAt: deadlineAt ?? new Date(Date.parse(at) + 60 * MIN).toISOString(),
    attempts: attempts ?? [{ k: 1, at, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state, endState: null, log: [],
  };
}

function makeAnswerEvent(proj, { eventId, roleId, sessionId, name, at, deadlineAt, attempts, state = 'OPEN', text = 'frage=q1 source=user\n\nUse port 8080.' }) {
  const msg = buildMessage({
    typ: 'ANSWER', eventId, projectId: proj.projectId, from: proj.main.sessionId,
    target: sessionId, roleId, name: proj.name, text,
  });
  return {
    eventId, typ: 'ANSWER', kind: 'slot', target: { sessionId, name },
    header: msg.header, body: msg.body, createdAt: at, firstAttemptAt: at,
    deadlineAt: deadlineAt ?? new Date(Date.parse(at) + 60 * MIN).toISOString(),
    attempts: attempts ?? [{ k: 1, at, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state, endState: null, log: [],
  };
}

function spawnChildScript(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
      killSignal: 'SIGKILL',
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

const lockExists = (stateDir) => fsp.lstat(path.join(stateDir, 'locks', 'state')).then(() => true, () => false);

// ---------------------------------------------------------------------------
// 1. Retry cap and shared budget with outbox retries
// ---------------------------------------------------------------------------
test('cap: 12 due ASSIGN retries + 3 planned WORK sends 10+3 then 2+0; shared budget with 4 outbox sends 4+6 then 0+6', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const assignTargets = new Set(), workTargets = new Set();
    for (let i = 0; i < 12; i += 1) {
      const sid = uid(100 + i), rid = uid(200 + i), eid = uid(300 + i);
      assignTargets.add(sid);
      proj.slots.push({
        roleId: rid, name: `AssignSeat-${i}`, source: { kind: 'existing', id: sid },
        sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: eid, roleId: rid, sessionId: sid, name: `AssignSeat-${i}`, at: t0 })],
      });
    }
    for (let i = 0; i < 3; i += 1) {
      const sid = uid(400 + i), rid = uid(500 + i), eid = uid(600 + i);
      workTargets.add(sid);
      proj.slots.push({
        roleId: rid, name: `WorkSeat-${i}`, source: { kind: 'existing', id: sid },
        sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'Do work',
        events: [makePlannedWorkEvent(proj, { eventId: eid, roleId: rid, sessionId: sid, name: `WorkSeat-${i}`, createdAt: t0 })],
      });
    }
    await writeProjectFile(stateDir, proj);

    clock.t = Date.parse(t0) + 10 * MIN;
    const okPost = { '*': (rec) => (rec.method === 'POST' ? { status: 200, json: { ok: true } } : { status: 404, json: {} }) };

    // Runs independent of FACTORY_SESSION_ID (no session set in env)
    const e1 = makeEnv(tmp, { clock, routes: okPost });
    assert.equal(await runCli(['status'], e1.deps), EXIT.OK);
    const aPosts1 = e1.posts().filter((c) => assignTargets.has(c.path.split('/')[4]));
    const wPosts1 = e1.posts().filter((c) => workTargets.has(c.path.split('/')[4]));
    assert.equal(aPosts1.length, 10);
    assert.equal(wPosts1.length, 3);

    const e2 = makeEnv(tmp, { clock, routes: okPost });
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    const aPosts2 = e2.posts().filter((c) => assignTargets.has(c.path.split('/')[4]));
    const wPosts2 = e2.posts().filter((c) => workTargets.has(c.path.split('/')[4]));
    assert.equal(aPosts2.length, 2);
    assert.equal(wPosts2.length, 0);
  });

  // Second case: 4 due outbox retries + 12 due ASSIGN retries
  await withTempHome(async (tmp) => {
    const mainId = uid(1), t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const outboxTargets = new Set(), assignTargets = new Set();
    for (let i = 0; i < 4; i += 1) {
      const sid = uid(700 + i);
      outboxTargets.add(sid);
      await writeDueOutboxRetry(stateDir, {
        eventId: uid(750 + i), targetId: sid, createdAt: t0,
        attempts: [{ k: 1, at: t0, endpoint: 'messages', class: '404', status: 404, errno: null }],
      });
    }
    for (let i = 0; i < 12; i += 1) {
      const sid = uid(800 + i), rid = uid(850 + i), eid = uid(900 + i);
      assignTargets.add(sid);
      proj.slots.push({
        roleId: rid, name: `Slot-${i}`, source: { kind: 'existing', id: sid },
        sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: eid, roleId: rid, sessionId: sid, name: `Slot-${i}`, at: t0 })],
      });
    }
    await writeProjectFile(stateDir, proj);

    clock.t = Date.parse(t0) + 10 * MIN;
    const okPost = { '*': (rec) => (rec.method === 'POST' ? { status: 200, json: { ok: true } } : { status: 404, json: {} }) };

    const e1 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost });
    assert.equal(await runCli(['status'], e1.deps), EXIT.OK);
    assert.equal(e1.posts().filter((c) => outboxTargets.has(c.path.split('/')[4])).length, 4);
    assert.equal(e1.posts().filter((c) => assignTargets.has(c.path.split('/')[4])).length, 6);

    const e2 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost });
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(e2.posts().filter((c) => outboxTargets.has(c.path.split('/')[4])).length, 0);
    assert.equal(e2.posts().filter((c) => assignTargets.has(c.path.split('/')[4])).length, 6);
  });

  // Third case: 10 due outbox retries use the whole budget; 12 due ASSIGN retries wait
  await withTempHome(async (tmp) => {
    const mainId = uid(1), t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const outboxTargets = new Set(), assignTargets = new Set();
    for (let i = 0; i < 10; i += 1) {
      const sid = uid(1700 + i);
      outboxTargets.add(sid);
      await writeDueOutboxRetry(stateDir, {
        eventId: uid(1750 + i), targetId: sid, createdAt: t0,
        attempts: [{ k: 1, at: t0, endpoint: 'messages', class: '404', status: 404, errno: null }],
      });
    }
    for (let i = 0; i < 12; i += 1) {
      const sid = uid(1800 + i), rid = uid(1850 + i), eid = uid(1900 + i);
      assignTargets.add(sid);
      proj.slots.push({
        roleId: rid, name: `Full-${i}`, source: { kind: 'existing', id: sid },
        sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: eid, roleId: rid, sessionId: sid, name: `Full-${i}`, at: t0 })],
      });
    }
    await writeProjectFile(stateDir, proj);

    clock.t = Date.parse(t0) + 10 * MIN;
    const okPost = { '*': (rec) => (rec.method === 'POST' ? { status: 200, json: { ok: true } } : { status: 404, json: {} }) };

    const e1 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost });
    assert.equal(await runCli(['status'], e1.deps), EXIT.OK);
    assert.equal(e1.posts().filter((c) => outboxTargets.has(c.path.split('/')[4])).length, 10);
    assert.equal(e1.posts().filter((c) => assignTargets.has(c.path.split('/')[4])).length, 0);

    const e2 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost });
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(e2.posts().filter((c) => outboxTargets.has(c.path.split('/')[4])).length, 0);
    assert.equal(e2.posts().filter((c) => assignTargets.has(c.path.split('/')[4])).length, 10);
  });
});

test('cap: outbox retries crossing their deadline during the call still count against the 10-retry cap', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), t0 = '2026-05-01T12:00:00.000Z';
    const callStart = Date.parse(t0) + 10 * MIN;
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const outboxTargets = new Set(), assignTargets = new Set();
    const outboxDeadline = new Date(callStart + 1).toISOString();
    for (let i = 0; i < 4; i += 1) {
      const sid = uid(700 + i);
      outboxTargets.add(sid);
      await writeDueOutboxRetry(stateDir, {
        eventId: uid(750 + i), targetId: sid, createdAt: t0, deadlineAt: outboxDeadline,
        attempts: [{ k: 1, at: t0, endpoint: 'messages', class: '404', status: 404, errno: null }],
      });
    }
    for (let i = 0; i < 12; i += 1) {
      const sid = uid(800 + i), rid = uid(850 + i), eid = uid(900 + i);
      assignTargets.add(sid);
      proj.slots.push({
        roleId: rid, name: `Slot-${i}`, source: { kind: 'existing', id: sid },
        sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: eid, roleId: rid, sessionId: sid, name: `Slot-${i}`, at: t0 })],
      });
    }
    await writeProjectFile(stateDir, proj);

    clock.t = callStart;
    let outboxPosts = 0;
    const routes = {
      '*': (rec) => {
        if (rec.method === 'POST') {
          if (outboxTargets.has(rec.path.split('/')[4])) {
            outboxPosts += 1;
            if (outboxPosts === 4) clock.t += 1;
          }
          return { status: 200, json: { ok: true } };
        }
        return { status: 404, json: {} };
      },
    };

    const e1 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], e1.deps), EXIT.OK);
    assert.equal(e1.posts().filter((c) => outboxTargets.has(c.path.split('/')[4])).length, 4);
    assert.equal(e1.posts().filter((c) => assignTargets.has(c.path.split('/')[4])).length, 6);

    const e2 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], e2.deps), EXIT.UNPROVEN);
    assert.equal(e2.posts().filter((c) => outboxTargets.has(c.path.split('/')[4])).length, 0);
    assert.equal(e2.posts().filter((c) => assignTargets.has(c.path.split('/')[4])).length, 6);
  });
});

test('cap: an outbox event written by another process during the call does not count as a retry of this call', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const outboxTargets = new Set(), assignTargets = new Set();
    for (let i = 0; i < 4; i += 1) {
      const sid = uid(700 + i);
      outboxTargets.add(sid);
      await writeDueOutboxRetry(stateDir, {
        eventId: uid(750 + i), targetId: sid, createdAt: t0,
        attempts: [{ k: 1, at: t0, endpoint: 'messages', class: '404', status: 404, errno: null }],
      });
    }
    for (let i = 0; i < 12; i += 1) {
      const sid = uid(800 + i), rid = uid(850 + i), eid = uid(900 + i);
      assignTargets.add(sid);
      proj.slots.push({
        roleId: rid, name: `Slot-${i}`, source: { kind: 'existing', id: sid },
        sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: eid, roleId: rid, sessionId: sid, name: `Slot-${i}`, at: t0 })],
      });
    }
    await writeProjectFile(stateDir, proj);

    clock.t = Date.parse(t0) + 10 * MIN;
    let written = false;
    const routes = {
      '*': async (rec) => {
        if (rec.method !== 'POST') return { status: 404, json: {} };
        if (!written && outboxTargets.has(rec.path.split('/')[4])) {
          written = true;
          await writeDueOutboxRetry(stateDir, {
            eventId: uid(799), targetId: uid(798), createdAt: new Date(clock.t).toISOString(),
            attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: '404', status: 404, errno: null }],
          });
        }
        return { status: 200, json: { ok: true } };
      },
    };

    const e1 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], e1.deps), EXIT.OK);
    assert.equal(written, true);
    assert.equal(e1.posts().filter((c) => outboxTargets.has(c.path.split('/')[4])).length, 4);
    assert.equal(e1.posts().filter((c) => assignTargets.has(c.path.split('/')[4])).length, 6);
  });
});
// ---------------------------------------------------------------------------
// 2. Per event lifecycle: attempts 2 & 3 identical body, no 4th, +60 history
// ---------------------------------------------------------------------------
test('per event: ASSIGN retries at +10 and +20 with identical body, no 4th at +30, +60 history proves or marks unproven', async () => {
  for (const [label, hasHeader, expectedEnd] of [
    ['proven', true, 'PROVEN_IN_HISTORY'],
    ['unproven', false, 'UNVERIFIABLE'],
  ]) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      const ev = makeAssignEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0 });
      proj.slots.push({
        roleId, name: 'Worker', source: { kind: 'existing', id: childId },
        sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'work', events: [ev],
      });
      await writeProjectFile(stateDir, proj);

      const routes = {
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
        [`GET /api/v0/sessions/${childId}/messages`]: {
          status: 200,
          json: {
            messages: hasHeader
              ? [{ role: 'user', text: ev.body }]
              : [{ role: 'user', text: 'different content' }],
          },
        },
      };

      // +10 min: attempt 2
      clock.t = Date.parse(t0) + 10 * MIN;
      const e10 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], e10.deps), EXIT.OK, `${label} +10`);
      assert.equal(e10.posts().length, 1);
      assert.equal(e10.posts()[0].body.text, ev.body);

      // +20 min: attempt 3
      clock.t = Date.parse(t0) + 20 * MIN;
      const e20 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], e20.deps), EXIT.OK, `${label} +20`);
      assert.equal(e20.posts().length, 1);
      assert.equal(e20.posts()[0].body.text, ev.body);

      // +30 min: no 4th attempt
      clock.t = Date.parse(t0) + 30 * MIN;
      const e30 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], e30.deps), EXIT.OK, `${label} +30`);
      assert.equal(e30.posts().length, 0);
      assert.equal(e30.calls.length, 0);

      // +60 min: one history GET, ASSIGN ends with expectedEnd, exit 4; in the same call
      // the seat moves to RELEASING and the first RELEASE goes to the child
      clock.t = Date.parse(t0) + 60 * MIN;
      const e60 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN, `${label} +60`);
      assert.equal(e60.posts().length, 1);
      assert.equal(e60.posts()[0].path, `/api/v0/sessions/${childId}/messages`);
      const relBody = e60.posts()[0].body.text;
      assert.ok(relBody.startsWith('[wsr/1 RELEASE '), relBody);
      assert.ok([`p=${proj.projectId}`, `f=${mainId}`, `r=${roleId}`].every((x) => relBody.includes(x)), relBody);
      assert.equal(e60.calls.filter((c) => c.method === 'GET' && c.path === `/api/v0/sessions/${childId}/messages`).length, 1);
      const after = await readOnlyProject(stateDir);
      assert.equal(after.slots[0].state, 'RELEASING');
      assert.equal(after.slots[0].events[0].state, 'DONE');
      assert.equal(after.slots[0].events[0].endState, expectedEnd);
      assert.equal(after.slots[0].events[0].attempts.length, 3);
      const rel = after.slots[0].events.find((e) => e.typ === 'RELEASE');
      assert.equal(rel.body, relBody);
      assert.equal(rel.endState, null);

      // +70 min: the RELEASE is retried with the identical body, seat stays RELEASING
      clock.t = Date.parse(t0) + 70 * MIN;
      const e70 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], e70.deps), EXIT.OK, `${label} +70`);
      assert.equal(e70.posts().length, 1);
      assert.equal(e70.posts()[0].body.text, relBody);
      assert.equal((await readOnlyProject(stateDir)).slots[0].state, 'RELEASING');

      // +80 min: third RELEASE attempt; +120 min: RELEASE deadline ends it, seat RELEASED
      clock.t = Date.parse(t0) + 80 * MIN;
      const e80 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], e80.deps), EXIT.OK, `${label} +80`);
      assert.equal(e80.posts().length, 1);
      clock.t = Date.parse(t0) + 120 * MIN;
      const e120 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      await runCli(['status'], e120.deps);
      assert.equal(e120.posts().length, 0);
      const done = await readOnlyProject(stateDir);
      assert.equal(done.slots[0].state, 'RELEASED');
      assert.equal(done.slots[0].events.find((e) => e.typ === 'RELEASE').state, 'DONE');

      // Later call: sends nothing, reads nothing, writes nothing
      clock.t = Date.parse(t0) + 130 * MIN;
      const eLater = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eLater.deps), EXIT.OK, `${label} +130`);
      assert.equal(eLater.calls.length, 0);
      assert.equal(eLater.fsMutating.length, 0);
    });
  }
});

// ---------------------------------------------------------------------------
// 3. Producer -> consumer roundtrip: ASSIGN -> ACK -> planned WORK -> send -> ACK
// ---------------------------------------------------------------------------
test('producer -> consumer: team add --existing, child receive ASSIGN, main receive ACK, status sends WORK, child receive WORK, main receive ACK -> CONFIRMED', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const { stateDir: mainState } = await setupActiveProject(mainHome, mainId, { clock });
      const wf = path.join(mainHome, 'task.txt');
      await fsp.writeFile(wf, 'Build the parser module.', 'utf8');

      // Main: team add --existing
      const sentToChild = [];
      const eAdd = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Parser Worker' })]),
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Parser Worker', computerId: COMP_B }),
          [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
            sentToChild.push(rec.body.text);
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);
      assert.equal(sentToChild.length, 1);

      // Child: receive ASSIGN -> sends ACK back to main
      const repliesToMain = [];
      const eChildAssign = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
            repliesToMain.push(rec.body.text);
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['receive', sentToChild[0]], eChildAssign.deps), EXIT.OK);
      assert.equal(repliesToMain.length, 1);
      assert.match(repliesToMain[0], /^\[wsr\/1 ACK /);

      // Main: receive ACK -> seat ACTIVE + planned WORK
      const eMainAck1 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['receive', repliesToMain[0]], eMainAck1.deps), EXIT.OK);
      const projAfterAck1 = await readOnlyProject(mainState);
      assert.equal(projAfterAck1.slots[0].state, 'ACTIVE');
      const plannedWork = projAfterAck1.slots[0].events.find((ev) => ev.typ === 'WORK');
      assert.ok(plannedWork);
      assert.equal(plannedWork.state, 'PLANNED');

      // Main: next wsr status sends WORK with exact stored body
      const workSent = [];
      const eStatus = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
            workSent.push(rec.body.text);
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
      assert.equal(workSent.length, 1);
      assert.equal(workSent[0], plannedWork.body);

      // Child: receive WORK -> exit 0, sends ACK back to main
      const workReplies = [];
      const eChildWork = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
            workReplies.push(rec.body.text);
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['receive', workSent[0]], eChildWork.deps), EXIT.OK);
      assert.equal(workReplies.length, 1);
      assert.match(workReplies[0], /^\[wsr\/1 ACK /);

      // Main: receive WORK ACK -> WORK endState CONFIRMED
      const eMainAck2 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['receive', workReplies[0]], eMainAck2.deps), EXIT.OK);
      const projAfterAck2 = await readOnlyProject(mainState);
      const doneWork = projAfterAck2.slots[0].events.find((ev) => ev.typ === 'WORK');
      assert.equal(doneWork.state, 'DONE');
      assert.equal(doneWork.endState, 'CONFIRMED');

      // Further status sends no WORK again
      clock.t += 15 * MIN;
      const eAgain = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } },
      });
      assert.equal(await runCli(['status'], eAgain.deps), EXIT.OK);
      assert.equal(eAgain.posts().length, 0);
      assert.equal(eAgain.fsMutating.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// 4. --dry lists deadline, first WORK send, and budgeted retry with 0 writes/POSTs
// ---------------------------------------------------------------------------
test('dry: status --dry and list --dry show deadline, planned WORK send, and ASSIGN retry with 0 writes and 0 mutating HTTP', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), s1 = uid(2), s2 = uid(3);
    const r1 = uid(10), r2 = uid(11), evDead = uid(21), evRetry = uid(22), evWork = uid(23);
    const clock = { t: Date.parse('2026-05-01T12:15:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push(
      {
        roleId: r1, name: 'AssignBot', source: { kind: 'existing', id: s1 },
        sessionId: s1, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [
          makeAssignEvent(proj, { eventId: evDead, roleId: r1, sessionId: s1, name: 'AssignBot', at: '2026-05-01T10:00:00.000Z' }),
          makeAssignEvent(proj, { eventId: evRetry, roleId: r1, sessionId: s1, name: 'AssignBot', at: '2026-05-01T12:00:00.000Z' }),
        ],
      },
      {
        roleId: r2, name: 'WorkBot', source: { kind: 'existing', id: s2 },
        sessionId: s2, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'Do it',
        events: [
          makePlannedWorkEvent(proj, { eventId: evWork, roleId: r2, sessionId: s2, name: 'WorkBot', createdAt: '2026-05-01T12:05:00.000Z' }),
        ],
      },
    );
    await writeProjectFile(stateDir, proj);
    const before = await snapshotTree(stateDir);

    for (const argv of [['status', '--dry'], ['list', '--dry']]) {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(argv, e.deps), EXIT.OK, argv.join(' '));
      assert.equal(e.posts().length, 0);
      assert.equal(e.patches().length, 0);
      assert.equal(e.deletes().length, 0);
      assert.equal(e.fsMutating.length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
      assert.ok(e.out.includes(`deadline e=${evDead} ASSIGN to "AssignBot": history check`), e.out.join('\n'));
      assert.ok(e.out.includes(`send e=${evWork} WORK to "WorkBot": attempt 1/3`), e.out.join('\n'));
      assert.ok(e.out.includes(`retry e=${evRetry} ASSIGN to "AssignBot": attempt 2/3`), e.out.join('\n'));
    }

    const eJson = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['status', '--dry', '--json'], eJson.deps), EXIT.OK);
    assert.equal(eJson.fsMutating.length, 0);
    const parsed = JSON.parse(eJson.out[0]);
    assert.equal(parsed.dry, true);
    assert.deepEqual(parsed.due.map((x) => x.id), [evDead, evWork, evRetry]);
  });
});

// ---------------------------------------------------------------------------
// 5. Crash injection after pre-send save of WORK first send
// ---------------------------------------------------------------------------
test('crash injection: failure after pre-send save of WORK leaves ATTEMPT; next status waits until +10 min and retries same eventId', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), evWork = uid(20);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const workEv = makePlannedWorkEvent(proj, { eventId: evWork, roleId, sessionId: childId, name: 'Worker', createdAt: t0 });
    proj.slots.push({
      roleId, name: 'Worker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'Do task', events: [workEv],
    });
    await writeProjectFile(stateDir, proj);

    let crashed = false;
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const eCrash = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst === projFile) {
            crashed = true;
            throw new Error('simulated crash after pre-send save');
          }
        },
      },
    });
    const code = await runCli(['status'], eCrash.deps);
    assert.equal(code, EXIT.NOT_WRITABLE);
    assert.equal(crashed, true);
    assert.equal(eCrash.posts().length, 0);
    assert.equal(await lockExists(stateDir), false);

    const midProj = await readOnlyProject(stateDir);
    assert.equal(midProj.slots[0].events[0].state, 'ATTEMPT');
    assert.equal(midProj.slots[0].events[0].attempts.length, 1);

    // Immediately (same clock): NOT due yet -> 0 POSTs
    const routes = { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } };
    const eSoon = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eSoon.deps), EXIT.OK);
    assert.equal(eSoon.posts().length, 0);

    // At +10 min: retries with the same eventId, exactly 1 POST
    clock.t = Date.parse(t0) + 10 * MIN;
    const eDue = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eDue.deps), EXIT.OK);
    assert.equal(eDue.posts().length, 1);
    assert.equal(eDue.posts()[0].body.text, workEv.body);
    assert.ok(eDue.posts()[0].body.text.includes(`e=${evWork}`));

    // Mark event final via ACK -> never sent again at +25 min or +60 min
    const ack = buildReply({ typ: 'ACK', ref: evWork, from: childId, target: mainId });
    const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck.deps), EXIT.OK);
    assert.equal((await readOnlyProject(stateDir)).slots[0].events[0].endState, 'CONFIRMED');

    for (const offsetMin of [25, 60]) {
      clock.t = Date.parse(t0) + offsetMin * MIN;
      const eFinal = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eFinal.deps), EXIT.OK);
      assert.equal(eFinal.posts().length, 0);
      assert.equal(eFinal.fsMutating.length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. team show
// ---------------------------------------------------------------------------
test('team show: UNCLEAR and STARTING display UNCLEAR, candidate search, paging, incomplete, redaction, json, non-UNCLEAR', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childActive = uid(2);
    const ridUnclear = roleUid('a1b2c3d4', 1);
    const ridStarting = roleUid('b2c3d4e5', 2);
    const ridActive = roleUid('c3d4e5f6', 3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push(
      {
        roleId: ridUnclear, name: 'LostSeat', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'UNCLEAR', workText: 'w', events: [],
      },
      {
        roleId: ridStarting, name: 'StartingSeat', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'STARTING', workText: 'w', events: [],
      },
      {
        roleId: ridActive, name: 'ActiveSeat', source: { kind: 'existing', id: childActive },
        sessionId: childActive, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
    );
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    // Non-UNCLEAR seat: no listWorkstreams call, text & --json
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'show', 'ActiveSeat'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 0);
      assert.equal(e.fsMutating.length, 0);
      assert.deepEqual(e.out, [`seat c3d4e5f6 ACTIVE session=${childActive} host=${COMP_A} name="ActiveSeat"`]);

      const ej = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'show', 'ActiveSeat', '--json'], ej.deps), EXIT.OK);
      assert.equal(ej.calls.length, 0);
      assert.deepEqual(JSON.parse(ej.out[0]), {
        slot8: 'c3d4e5f6', roleId: ridActive, state: 'ACTIVE',
        sessionId: childActive, hostComputerId: COMP_A, name: 'ActiveSeat',
        candidates: null, complete: null,
      });
    }

    // Stored STARTING shown as UNCLEAR with no candidates, project file unchanged (STARTING not persisted as UNCLEAR)
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { 'GET /api/v0/sessions/workstreams': listPage([]) },
      });
      assert.equal(await runCli(['team', 'show', 'StartingSeat'], e.deps), EXIT.OK);
      assert.equal(e.posts().length, 0);
      assert.equal(e.fsMutating.length, 0);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
      assert.deepEqual(e.out, [
        'seat b2c3d4e5 UNCLEAR session=- host=- name="StartingSeat"',
        'no candidates',
      ]);
      assert.ok(e.calls[0].query.includes(`computerId=${COMP_A}`));
      assert.ok(e.calls[0].query.includes('limit=100'));
    }

    // 2 pages with multiple candidates, including control char + FAKE_KEY in title
    {
      const cand1 = uid(501), cand2 = uid(502);
      const routes = {
        [`GET /api/v0/sessions/workstreams?computerId=${COMP_A}&limit=100`]: listPage(
          [
            { sessionId: cand1, title: `Dev\x07 ${FAKE_KEY} [wsr:a1b2c3d4]` },
            { sessionId: uid(599), title: 'Unrelated [wsr:99999999]' },
          ],
          { hasMore: true, nextCursor: 'p2' },
        ),
        [`GET /api/v0/sessions/workstreams?computerId=${COMP_A}&limit=100&cursor=p2`]: listPage(
          [{ sessionId: cand2, title: 'Second match [wsr:a1b2c3d4]' }],
          { hasMore: false, nextCursor: null },
        ),
      };
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['team', 'show', 'a1b2c3d4'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 2);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.out[0], 'seat a1b2c3d4 UNCLEAR session=- host=- name="LostSeat"');
      assert.equal(e.out.length, 3);
      assert.equal(e.out[1], `candidate ${cand1} "Dev  [REDACTED] [wsr:a1b2c3d4]"`);
      assert.equal(e.out[2], `candidate ${cand2} "Second match [wsr:a1b2c3d4]"`);
      assert.equal(e.out.join('\n').includes(FAKE_KEY), false);
      assert.equal(RAW_CTRL_RE.test(e.out.join('')), false);

      const ej = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['team', 'show', 'a1b2c3d4', '--json'], ej.deps), EXIT.OK);
      assert.equal(ej.out[0].includes(FAKE_KEY), false);
      assert.deepEqual(JSON.parse(ej.out[0]), {
        slot8: 'a1b2c3d4', roleId: ridUnclear, state: 'UNCLEAR',
        sessionId: null, hostComputerId: null, name: 'LostSeat',
        candidates: [
          { sessionId: cand1, title: 'Dev  [REDACTED] [wsr:a1b2c3d4]' },
          { sessionId: cand2, title: 'Second match [wsr:a1b2c3d4]' },
        ],
        complete: true,
      });
    }

    // Single candidate
    {
      const solo = uid(505);
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { 'GET /api/v0/sessions/workstreams': listPage([{ sessionId: solo, title: 'Solo [wsr:a1b2c3d4]' }]) },
      });
      assert.equal(await runCli(['team', 'show', 'LostSeat'], e.deps), EXIT.OK);
      assert.deepEqual(e.out, [
        'seat a1b2c3d4 UNCLEAR session=- host=- name="LostSeat"',
        `candidate ${solo} "Solo [wsr:a1b2c3d4]"`,
      ]);
    }

    // 10 pages with hasMore: true -> search incomplete
    {
      let pages = 0;
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams': () => {
            pages += 1;
            return listPage([], { hasMore: true, nextCursor: `cur-${pages}` });
          },
        },
      });
      assert.equal(await runCli(['team', 'show', 'LostSeat'], e.deps), EXIT.OK);
      assert.equal(pages, 10);
      assert.deepEqual(e.out, [
        'seat a1b2c3d4 UNCLEAR session=- host=- name="LostSeat"',
        'search incomplete',
      ]);
    }

    // Unusable page -> search incomplete (text and --json)
    {
      const routes = { 'GET /api/v0/sessions/workstreams': { status: 200, json: { bad: true } } };
      const et = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['team', 'show', 'LostSeat'], et.deps), EXIT.OK);
      assert.deepEqual(et.out, [
        'seat a1b2c3d4 UNCLEAR session=- host=- name="LostSeat"',
        'search incomplete',
      ]);

      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['team', 'show', 'LostSeat', '--json'], e.deps), EXIT.OK);
      const parsed = JSON.parse(e.out[0]);
      assert.equal(parsed.complete, false);
      assert.deepEqual(parsed.candidates, []);
    }
  });
});

test('team show: HTTP 503 on first page -> exit 0, UNCLEAR, search incomplete, empty json, no body leak', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), ridUnclear = roleUid('a1b2c3d4', 1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    proj.slots.push({
      roleId: ridUnclear, name: 'LostSeat', source: { kind: 'template', id: 'dev' },
      sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'UNCLEAR', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);

    const sentinel = 'unique-503-backend-overloaded-body';
    const routes = { 'GET /api/v0/sessions/workstreams': { status: 503, text: sentinel } };

    const et = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['team', 'show', 'LostSeat'], et.deps), EXIT.OK);
    assert.equal(et.fsMutating.length, 0);
    assert.deepEqual(et.out, [
      'seat a1b2c3d4 UNCLEAR session=- host=- name="LostSeat"',
      'search incomplete',
    ]);
    assert.equal(et.out.includes('no candidates'), false);
    assert.deepEqual(et.err, []);
    assert.equal(et.out.join('\n').includes(sentinel), false);
    assert.equal(et.err.join('\n').includes(sentinel), false);

    const ej = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['team', 'show', 'LostSeat', '--json'], ej.deps), EXIT.OK);
    assert.equal(ej.fsMutating.length, 0);
    assert.deepEqual(ej.err, []);
    const parsed = JSON.parse(ej.out[0]);
    assert.equal(parsed.state, 'UNCLEAR');
    assert.equal(parsed.complete, false);
    assert.deepEqual(parsed.candidates, []);
    assert.equal(ej.out.join('\n').includes(sentinel), false);
    assert.equal(ej.err.join('\n').includes(sentinel), false);
  });
});

test('team show: candidate on page 1, HTTP 503 on page 2 -> exit 0, page 1 candidate listed, search incomplete', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), cand1 = uid(501), ridUnclear = roleUid('a1b2c3d4', 1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    proj.slots.push({
      roleId: ridUnclear, name: 'LostSeat', source: { kind: 'template', id: 'dev' },
      sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'UNCLEAR', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);

    const sentinel = 'unique-page2-503-gateway-error-body';
    const routes = {
      [`GET /api/v0/sessions/workstreams?computerId=${COMP_A}&limit=100`]: listPage(
        [{ sessionId: cand1, title: 'Page one match [wsr:a1b2c3d4]' }],
        { hasMore: true, nextCursor: 'p2' },
      ),
      [`GET /api/v0/sessions/workstreams?computerId=${COMP_A}&limit=100&cursor=p2`]: {
        status: 503, text: sentinel,
      },
    };

    const et = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['team', 'show', 'LostSeat'], et.deps), EXIT.OK);
    assert.equal(et.calls.length, 2);
    assert.equal(et.fsMutating.length, 0);
    assert.deepEqual(et.out, [
      'seat a1b2c3d4 UNCLEAR session=- host=- name="LostSeat"',
      `candidate ${cand1} "Page one match [wsr:a1b2c3d4]"`,
      'search incomplete',
    ]);
    assert.deepEqual(et.err, []);
    assert.equal(et.out.join('\n').includes(sentinel), false);
    assert.equal(et.err.join('\n').includes(sentinel), false);

    const ej = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['team', 'show', 'LostSeat', '--json'], ej.deps), EXIT.OK);
    assert.equal(ej.calls.length, 2);
    assert.equal(ej.fsMutating.length, 0);
    assert.deepEqual(ej.err, []);
    const parsed = JSON.parse(ej.out[0]);
    assert.equal(parsed.complete, false);
    assert.deepEqual(parsed.candidates, [{ sessionId: cand1, title: 'Page one match [wsr:a1b2c3d4]' }]);
    assert.equal(ej.out.join('\n').includes(sentinel), false);
    assert.equal(ej.err.join('\n').includes(sentinel), false);
  });
});

test('team show: timeout and network error on a page -> exit 0, UNCLEAR, search incomplete, empty json', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), ridUnclear = roleUid('a1b2c3d4', 1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    proj.slots.push({
      roleId: ridUnclear, name: 'LostSeat', source: { kind: 'template', id: 'dev' },
      sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'UNCLEAR', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);

    const cases = [
      {
        label: 'timeout',
        sentinel: 'unique-timeout-abort-detail',
        makeOpts: (sentinel) => {
          let cb = null;
          return {
            restOptions: { setTimeout: (fn) => { cb = fn; return 1; }, clearTimeout: () => {} },
            routes: {
              'GET /api/v0/sessions/workstreams': (rec) => new Promise((_, reject) => {
                rec.signal.addEventListener('abort', () => reject(Object.assign(new Error(sentinel), { name: 'AbortError' })));
                cb();
              }),
            },
          };
        },
      },
      {
        label: 'network',
        sentinel: 'unique-network-econnrefused-detail',
        makeOpts: (sentinel) => ({
          routes: {
            'GET /api/v0/sessions/workstreams': () => Object.assign(new TypeError(sentinel), { code: 'ECONNREFUSED' }),
          },
        }),
      },
    ];

    for (const { label, sentinel, makeOpts } of cases) {
      const et = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, ...makeOpts(sentinel) });
      assert.equal(await runCli(['team', 'show', 'LostSeat'], et.deps), EXIT.OK, `${label} text`);
      assert.equal(et.fsMutating.length, 0, `${label} text writes`);
      assert.deepEqual(et.out, [
        'seat a1b2c3d4 UNCLEAR session=- host=- name="LostSeat"',
        'search incomplete',
      ], `${label} text output`);
      assert.equal(et.out.includes('no candidates'), false, `${label} text no candidates`);
      assert.deepEqual(et.err, [], `${label} text stderr`);
      assert.equal(et.out.join('\n').includes(sentinel), false, `${label} text leak`);

      const ej = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, ...makeOpts(sentinel) });
      assert.equal(await runCli(['team', 'show', 'LostSeat', '--json'], ej.deps), EXIT.OK, `${label} json`);
      assert.equal(ej.fsMutating.length, 0, `${label} json writes`);
      assert.deepEqual(ej.err, [], `${label} json stderr`);
      const parsed = JSON.parse(ej.out[0]);
      assert.equal(parsed.state, 'UNCLEAR', `${label} json state`);
      assert.equal(parsed.complete, false, `${label} json complete`);
      assert.deepEqual(parsed.candidates, [], `${label} json candidates`);
      assert.equal(ej.out.join('\n').includes(sentinel), false, `${label} json leak`);
    }
  });
});

test('team show: HTTP 401 and HTTP 403 on first page -> REST error exit, no search incomplete, 0 state writes', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), ridUnclear = roleUid('a1b2c3d4', 1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    proj.slots.push({
      roleId: ridUnclear, name: 'LostSeat', source: { kind: 'template', id: 'dev' },
      sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'UNCLEAR', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);
    const before = await snapshotTree(stateDir);

    for (const [status, expectedCode] of [[401, 'AUTH'], [403, 'HTTP']]) {
      const routes = { 'GET /api/v0/sessions/workstreams': { status, json: { error: `status-${status}` } } };
      for (const argv of [['team', 'show', 'LostSeat'], ['team', 'show', 'LostSeat', '--json']]) {
        const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
        assert.equal(await runCli(argv, e.deps), EXIT.FAIL, `${status} ${argv.join(' ')}`);
        assert.deepEqual(e.out, [], `${status} ${argv.join(' ')} stdout`);
        assert.equal(e.out.join('\n').includes('search incomplete'), false);
        assert.equal(e.err.join('\n').includes('search incomplete'), false);
        assert.ok(e.err[0].startsWith(`${expectedCode}: `), `${status} err=${e.err[0]}`);
        assert.equal(e.fsMutating.length, 0, `${status} writes`);
        assert.deepEqual(await snapshotTree(stateDir), before);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 7. team resolve
// ---------------------------------------------------------------------------
test('team resolve: ok from UNCLEAR and STARTING, refusal codes WRONG_MARKER, NOT_OWNED, WRONG_HOST, OCCUPIED, wrong state, missing --session', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), found1 = uid(2), found2 = uid(3), occSid = uid(4);
    const ridU = roleUid('11223344', 1);
    const ridS = roleUid('22334455', 2);
    const ridM = roleUid('33445566', 3);
    const ridOcc = roleUid('44556677', 4);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push(
      {
        roleId: ridU, name: 'UnclearSeat', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'UNCLEAR', workText: 'w', events: [],
      },
      {
        roleId: ridS, name: 'StartingSeat', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'STARTING', workText: 'w', events: [],
      },
      {
        roleId: ridM, name: 'ModelSeat', source: { kind: 'template', id: 'dev' },
        sessionId: uid(9), hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'MODEL', workText: 'w', events: [],
      },
      {
        roleId: ridOcc, name: 'BusySeat', source: { kind: 'existing', id: occSid },
        sessionId: occSid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
    );
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    // Missing --session -> exit 2
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'resolve', 'UnclearSeat'], e.deps), EXIT.USAGE);
      assert.equal(e.fsMutating.length, 0);
    }

    // Wrong state -> exit 7 INVALID_STATE, unchanged
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'resolve', 'ModelSeat', '--session', found1], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /INVALID_STATE/);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // NOT_OWNED
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { 'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(found1, { access: 'shared', title: 'X [wsr:11223344]' })]) },
      });
      assert.equal(await runCli(['team', 'resolve', 'UnclearSeat', '--session', found1], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /NOT_OWNED/);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // WRONG_MARKER
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { 'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(found1, { title: 'No marker here' })]) },
      });
      assert.equal(await runCli(['team', 'resolve', 'UnclearSeat', '--session', found1], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /WRONG_MARKER/);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // WRONG_HOST
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(found1, { title: 'Lost [wsr:11223344]' })]),
          [`GET /api/v0/sessions/${found1}`]: sessionDetail(found1, { computerId: COMP_B }),
        },
      });
      assert.equal(await runCli(['team', 'resolve', 'UnclearSeat', '--session', found1], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /WRONG_HOST: Session host does not match project host/);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // OCCUPIED
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(occSid, { title: 'Busy [wsr:11223344]' })]),
          [`GET /api/v0/sessions/${occSid}`]: sessionDetail(occSid, { computerId: COMP_A }),
        },
      });
      assert.equal(await runCli(['team', 'resolve', 'UnclearSeat', '--session', occSid], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /OCCUPIED/);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // Ok from UNCLEAR -> MODEL, 0 POST, 0 PATCH
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(found1, { title: 'Found [wsr:11223344]' })]),
          [`GET /api/v0/sessions/${found1}`]: sessionDetail(found1, { computerId: COMP_A }),
        },
      });
      assert.equal(await runCli(['team', 'resolve', 'UnclearSeat', '--session', found1], e.deps), EXIT.OK);
      assert.equal(e.posts().length, 0);
      assert.equal(e.patches().length, 0);
      assert.deepEqual(e.out, [`team resolve: seat 11223344 MODEL session=${found1} name="UnclearSeat"`]);
      const s = (await readOnlyProject(stateDir)).slots.find((x) => x.roleId === ridU);
      assert.equal(s.state, 'MODEL');
      assert.equal(s.sessionId, found1);
      assert.equal(s.hostComputerId, COMP_A);
    }

    // Ok from stored STARTING -> MODEL
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(found2, { title: 'Found2 [wsr:22334455]' })]),
          [`GET /api/v0/sessions/${found2}`]: sessionDetail(found2, { computerId: COMP_A }),
        },
      });
      assert.equal(await runCli(['team', 'resolve', 'StartingSeat', '--session', found2], e.deps), EXIT.OK);
      assert.equal(e.posts().length, 0);
      assert.equal(e.patches().length, 0);
      const s = (await readOnlyProject(stateDir)).slots.find((x) => x.roleId === ridS);
      assert.equal(s.state, 'MODEL');
      assert.equal(s.sessionId, found2);
      assert.equal(s.hostComputerId, COMP_A);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. team cancel
// ---------------------------------------------------------------------------
test('team cancel: DRAFT -> DISCARDED (no reason), MODEL unchanged, ASSIGNING shows deadline, ACTIVE names wsr team release', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), sZ = uid(2), sA = uid(3);
    const ridE = roleUid('aa11bb22', 1);
    const ridM = roleUid('bb22cc33', 2);
    const ridZ = roleUid('cc33dd44', 3);
    const ridA = roleUid('dd44ee55', 4);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const assignEv = makeAssignEvent(proj, { eventId: uid(50), roleId: ridZ, sessionId: sZ, name: 'Assigning', at: t0 });
    proj.slots.push(
      {
        roleId: ridE, name: 'DraftSeat', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'DRAFT', workText: 'w', events: [],
      },
      {
        roleId: ridM, name: 'ModelSeat', source: { kind: 'template', id: 'dev' },
        sessionId: uid(8), hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'MODEL', workText: 'w', events: [],
      },
      {
        roleId: ridZ, name: 'Assigning', source: { kind: 'existing', id: sZ },
        sessionId: sZ, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w', events: [assignEv],
      },
      {
        roleId: ridA, name: 'ActiveWorker', source: { kind: 'existing', id: sA },
        sessionId: sA, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
    );
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    // MODEL -> exit 7 unchanged
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'cancel', 'ModelSeat'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /INVALID_STATE/);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // ASSIGNING -> exit 7 with deadline time
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'cancel', 'Assigning'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), new RegExp(`INVALID_STATE: seat is being assigned; the assignment expires at ${assignEv.deadlineAt.replace('.', '\\.')}`));
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // ACTIVE -> exit 7 naming wsr team release
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'cancel', 'ActiveWorker'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /INVALID_STATE: seat is active; use: wsr team release ActiveWorker/);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // DRAFT -> DISCARDED, no reason key, 0 POST
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'cancel', 'DraftSeat'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(e.out, ['team cancel: seat aa11bb22 DISCARDED name="DraftSeat"']);
      const s = (await readOnlyProject(stateDir)).slots.find((x) => x.roleId === ridE);
      assert.equal(s.state, 'DISCARDED');
      assert.equal(Object.prototype.hasOwnProperty.call(s, 'reason'), false);
    }
  });
});

// ---------------------------------------------------------------------------
// 9. team drop
// ---------------------------------------------------------------------------
test('team drop: notes per state/source, removes reason, 0 fetch, never says abgebrochen, refusals, frees session for new team add', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), sidTplM = uid(2), sidTplF = uid(3), sidExF = uid(4), sidZ = uid(5), sidA = uid(6);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const slots = [
      {
        roleId: roleUid('01010101', 1), name: 'DropUnclear', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'UNCLEAR', workText: 'w', events: [],
      },
      {
        roleId: roleUid('02020202', 2), name: 'DropStarting', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'STARTING', workText: 'w', events: [],
      },
      {
        roleId: roleUid('03030303', 3), name: 'DropTplModel', source: { kind: 'template', id: 'dev' },
        sessionId: sidTplM, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'MODEL', workText: 'w', events: [],
      },
      {
        roleId: roleUid('04040404', 4), name: 'DropTplFail', source: { kind: 'template', id: 'dev' },
        sessionId: sidTplF, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'MODEL_FAILED', reason: 'MISMATCH', workText: 'w', events: [],
      },
      {
        roleId: roleUid('05050505', 5), name: 'DropExFail', source: { kind: 'existing', id: sidExF },
        sessionId: sidExF, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: null },
        state: 'MODEL_FAILED', reason: 'NO_RESPONSE', workText: 'w', events: [],
      },
      {
        roleId: roleUid('06060606', 6), name: 'DraftNoDrop', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'DRAFT', workText: 'w', events: [],
      },
      {
        roleId: roleUid('07070707', 7), name: 'AssignNoDrop', source: { kind: 'existing', id: sidZ },
        sessionId: sidZ, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: uid(77), roleId: roleUid('07070707', 7), sessionId: sidZ, name: 'AssignNoDrop', at: t0 })],
      },
      {
        roleId: roleUid('08080808', 8), name: 'ActiveNoDrop', source: { kind: 'existing', id: sidA },
        sessionId: sidA, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
    ];
    proj.slots.push(...slots);
    await writeProjectFile(stateDir, proj);

    const checkNoGermanAbortWord = (e) => {
      assert.equal([...e.out, ...e.err].join('\n').toLowerCase().includes('abgebrochen'), false);
    };

    // Refusals: DRAFT, ASSIGNING, ACTIVE
    for (const [name, pat] of [
      ['DraftNoDrop', /INVALID_STATE/],
      ['AssignNoDrop', /seat is being assigned; the assignment expires at/],
      ['ActiveNoDrop', /seat is active; use: wsr team release ActiveNoDrop/],
    ]) {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'drop', name], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), pat);
      assert.equal(e.calls.length, 0);
      assert.equal(e.fsMutating.length, 0);
      checkNoGermanAbortWord(e);
    }

    // UNCLEAR -> start unclear
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'drop', 'DropUnclear'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(e.out, ['team drop: seat 01010101 DISCARDED session=- name="DropUnclear"', 'start unclear']);
      checkNoGermanAbortWord(e);
    }

    // STARTING -> start unclear (--json)
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'drop', 'DropStarting', '--json'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(JSON.parse(e.out[0]), {
        slot8: '02020202', roleId: roleUid('02020202', 2), state: 'DISCARDED',
        sessionId: null, name: 'DropStarting', note: 'start unclear',
      });
      checkNoGermanAbortWord(e);
    }

    // Template MODEL -> continues running without a project; archive if no longer needed
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'drop', 'DropTplModel'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(e.out, [
        `team drop: seat 03030303 DISCARDED session=${sidTplM} name="DropTplModel"`,
        'continues running without a project; archive if no longer needed',
      ]);
      checkNoGermanAbortWord(e);
    }

    // Template MODEL_FAILED -> note + reason removed
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'drop', 'DropTplFail'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(e.out, [
        `team drop: seat 04040404 DISCARDED session=${sidTplF} name="DropTplFail"`,
        'continues running without a project; archive if no longer needed',
      ]);
      const s = (await readOnlyProject(stateDir)).slots.find((x) => x.name === 'DropTplFail');
      assert.equal(s.state, 'DISCARDED');
      assert.equal(Object.prototype.hasOwnProperty.call(s, 'reason'), false);
      assert.equal(s.sessionId, sidTplF);
      checkNoGermanAbortWord(e);
    }

    // Existing MODEL_FAILED -> no line 2, reason removed, --json note: null
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'drop', 'DropExFail'], e.deps), EXIT.OK);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(e.out, [`team drop: seat 05050505 DISCARDED session=${sidExF} name="DropExFail"`]);
      const s = (await readOnlyProject(stateDir)).slots.find((x) => x.name === 'DropExFail');
      assert.equal(s.state, 'DISCARDED');
      assert.equal(Object.prototype.hasOwnProperty.call(s, 'reason'), false);
      checkNoGermanAbortWord(e);

      // Verify --json note: null on a second existing MODEL_FAILED seat
      const p2 = await readOnlyProject(stateDir);
      const sidEx2 = uid(55);
      p2.slots.push({
        roleId: roleUid('09090909', 9), name: 'DropExJson', source: { kind: 'existing', id: sidEx2 },
        sessionId: sidEx2, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: null },
        state: 'MODEL_FAILED', reason: 'MISMATCH', workText: 'w', events: [],
      });
      await writeProjectFile(stateDir, p2);
      const ej = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'drop', 'DropExJson', '--json'], ej.deps), EXIT.OK);
      assert.equal(ej.calls.length, 0);
      assert.deepEqual(JSON.parse(ej.out[0]), {
        slot8: '09090909', roleId: roleUid('09090909', 9), state: 'DISCARDED',
        sessionId: sidEx2, name: 'DropExJson', note: null,
      });
      checkNoGermanAbortWord(ej);
    }

    // Session of dropped seat is free for a new team add (not OCCUPIED)
    const wf = path.join(tmp, 'new-task.txt');
    await fsp.writeFile(wf, 'Fresh assignment', 'utf8');
    const eReAdd = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(sidExF, { title: 'Reused Session' })]),
        [`GET /api/v0/sessions/${sidExF}`]: sessionDetail(sidExF, { title: 'Reused Session', computerId: COMP_A }),
        [`POST /api/v0/sessions/${sidExF}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--existing', sidExF, '--model', 'unchanged', '--text-file', wf], eReAdd.deps),
      EXIT.OK,
    );
  });
});

// ---------------------------------------------------------------------------
// 10. team continue
// ---------------------------------------------------------------------------
test('team continue: from MODEL runs PATCH+CHECK+ASSIGN with 0 start POST; from MODEL_FAILED succeeds and clears reason or fails exit 1; UNCLEAR exit 7', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childM = uid(2), childF = uid(3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    // Start a template seat where CHECK fails so we get MODEL_FAILED after 1 start POST
    const eAddFail = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childF, computerId: COMP_A, messageId: uid(901) } },
        ...makeModelCheckRoutes(childF, { answerModelId: 'wrong-model' }),
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], eAddFail.deps),
      EXIT.FAIL,
    );
    let totalStartPosts = eAddFail.posts().filter((c) => c.path === '/api/v0/sessions/workstreams').length;
    assert.equal(totalStartPosts, 1);

    // Also add a seat sitting in MODEL (after start-201, before CHECK) and an UNCLEAR seat
    const curProj = await readOnlyProject(stateDir);
    const ridM = roleUid('778899aa', 10), ridU = roleUid('8899aabb', 11);
    curProj.slots.push(
      {
        roleId: ridM, name: 'ReadyModel', source: { kind: 'template', id: 'dev' },
        sessionId: childM, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'MODEL', workText: 'Implement API endpoints.', events: [],
      },
      {
        roleId: ridU, name: 'UnclearSeat', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'UNCLEAR', workText: 'w', events: [],
      },
    );
    await writeProjectFile(stateDir, curProj);

    // From UNCLEAR -> exit 7 INVALID_STATE
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'continue', 'UnclearSeat', '--force'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /INVALID_STATE/);
      assert.equal(e.calls.length, 0);
    }

    // From MODEL -> PATCH, CHECK, ASSIGN; 0 start POSTs
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childM, { answerModelId: 'model-orch' }),
      });
      assert.equal(await runCli(['team', 'continue', 'ReadyModel', '--force'], e.deps), EXIT.OK);
      totalStartPosts += e.posts().filter((c) => c.path === '/api/v0/sessions/workstreams').length;
      assert.equal(totalStartPosts, 1);
      assert.equal(e.patches().length, 1);
      assert.ok(e.posts().some((c) => c.body?.text?.startsWith('[wsr/1 CHECK ')));
      assert.ok(e.posts().some((c) => c.body?.text?.startsWith('[wsr/1 ASSIGN ')));
      assert.deepEqual(e.out, [`team continue: seat 778899aa ASSIGNING session=${childM} name="ReadyModel"`]);
      const s = (await readOnlyProject(stateDir)).slots.find((x) => x.roleId === ridM);
      assert.equal(s.state, 'ASSIGNING');
    }

    // From MODEL_FAILED with wrong model again -> exit 1 MODEL_FAILED
    const failedSlot8 = curProj.slots[0].roleId.slice(0, 8).toLowerCase();
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childF, { answerModelId: 'still-wrong' }),
      });
      assert.equal(await runCli(['team', 'continue', failedSlot8, '--json', '--force'], e.deps), EXIT.FAIL);
      const parsed = JSON.parse(e.out[0]);
      assert.equal(parsed.state, 'MODEL_FAILED');
      assert.equal(parsed.reason, 'MISMATCH');
      assert.equal(e.posts().filter((c) => c.body?.text?.startsWith('[wsr/1 ASSIGN ')).length, 0);
    }

    // From MODEL_FAILED with correct model -> ASSIGNING, reason removed
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childF, { answerModelId: 'model-orch' }),
      });
      assert.equal(await runCli(['team', 'continue', failedSlot8, '--force'], e.deps), EXIT.OK);
      assert.equal(e.posts().filter((c) => c.path === '/api/v0/sessions/workstreams').length, 0);
      assert.deepEqual(e.out, [`team continue: seat ${failedSlot8} ASSIGNING session=${childF} name="Backend Dev"`]);
      const s = (await readOnlyProject(stateDir)).slots.find((x) => x.sessionId === childF);
      assert.equal(s.state, 'ASSIGNING');
      assert.equal(Object.prototype.hasOwnProperty.call(s, 'reason'), false);
    }
  });
});

// ---------------------------------------------------------------------------
// 11. Seat lookup and project-main guard
// ---------------------------------------------------------------------------
test('seat lookup: slot8 (lower/upper) wins over name, exact name, ambiguous exit 2 with list, unknown exit 2, non-main exit 7 NO_PROJECT', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), otherId = uid(99);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push(
      {
        roleId: roleUid('deadbeef', 1), name: 'Alpha', source: { kind: 'existing', id: uid(2) },
        sessionId: uid(2), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
      {
        roleId: roleUid('cafebabe', 2), name: 'deadbeef', source: { kind: 'existing', id: uid(3) },
        sessionId: uid(3), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
      {
        roleId: roleUid('1111aaaa', 3), name: 'DupName', source: { kind: 'existing', id: uid(4) },
        sessionId: uid(4), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
      {
        roleId: roleUid('2222bbbb', 4), name: 'DupName', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'STARTING', workText: 'w', events: [],
      },
    );
    await writeProjectFile(stateDir, proj);

    // Lowercase and uppercase slot8 win over the seat named "deadbeef"
    for (const arg of ['deadbeef', 'DEADBEEF']) {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'show', arg], e.deps), EXIT.OK);
      assert.equal(e.fsMutating.length, 0);
      assert.match(e.out[0], /^seat deadbeef ACTIVE .* name="Alpha"$/);
    }

    // Exact name match
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'show', 'Alpha'], e.deps), EXIT.OK);
      assert.equal(e.fsMutating.length, 0);
      assert.match(e.out[0], /^seat deadbeef ACTIVE/);
    }

    // Ambiguous name -> exit 2 with list of matches (including STARTING shown as UNCLEAR)
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'show', 'DupName'], e.deps), EXIT.USAGE);
      assert.equal(e.fsMutating.length, 0);
      const errText = e.err.join('\n');
      assert.ok(errText.includes('  - 1111aaaa ACTIVE DupName'), errText);
      assert.ok(errText.includes('  - 2222bbbb UNCLEAR DupName'), errText);
    }

    // Unknown seat -> exit 2
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'show', 'NoSuchSeat'], e.deps), EXIT.USAGE);
      assert.equal(e.fsMutating.length, 0);
      assert.match(e.err.join('\n'), /unknown seat/);
    }

    // Outside main of an active project -> exit 7 NO_PROJECT
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: otherId } });
      assert.equal(await runCli(['team', 'show', 'Alpha'], e.deps), EXIT.REJECTED);
      assert.equal(e.fsMutating.length, 0);
      assert.match(e.err.join('\n'), /NO_PROJECT/);
    }
  });
});

// ---------------------------------------------------------------------------
// 12. model set updates orchestrator model on matching ACTIVE seat of main project
// ---------------------------------------------------------------------------
test('model set: ok check on ACTIVE seat updates seat.models.orchestrator with no new events; failed check leaves project unchanged', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push({
      roleId: roleUid('abcdef12', 1), name: 'ActiveChild', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    // Failed check -> project bytes unchanged, 0 fs writes
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childId, { answerModelId: 'wrong-model' }),
      });
      assert.equal(await runCli(['model', 'set', childId, 'model-new', '--force'], e.deps), EXIT.FAIL);
      assert.equal(e.fsMutating.length, 0);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // Ok check from non-main session -> no project write
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: otherId },
        routes: makeModelCheckRoutes(childId, { answerModelId: 'model-new' }),
      });
      assert.equal(await runCli(['model', 'set', childId, 'model-new', '--force'], e.deps), EXIT.OK);
      assert.equal(e.fsMutating.length, 0);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    }

    // Ok check on main -> updates models.orchestrator, events stay empty, no POST other than CHECK
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childId, { answerModelId: 'model-new' }),
      });
      assert.equal(await runCli(['model', 'set', childId, 'model-new', '--force'], e.deps), EXIT.OK);
      assert.deepEqual(e.out, ['model set: ok modelId=model-new']);
      assert.equal(e.posts().length, 1);
      assert.ok(e.posts()[0].body.text.startsWith('[wsr/1 CHECK '));
      const after = await readOnlyProject(stateDir);
      assert.equal(after.slots[0].models.orchestrator, 'model-new');
      assert.equal(after.slots[0].models.agent, 'model-agent');
      assert.deepEqual(after.slots[0].events, []);
    }
  });
});

test('model set: DISCARDED seat with same sessionId before ACTIVE seat stays byte-identical while ACTIVE seat updates', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const droppedSeat = {
      roleId: roleUid('11111111', 1), name: 'DroppedChild', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: 'model-old', agent: 'model-agent' },
      state: 'DISCARDED', workText: 'old work', events: [],
    };
    const activeSeat = {
      roleId: roleUid('22222222', 2), name: 'ActiveChild', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'ACTIVE', workText: 'new work', events: [],
    };
    proj.slots.push(droppedSeat, activeSeat);
    await writeProjectFile(stateDir, proj);
    const droppedJsonBefore = JSON.stringify((await readOnlyProject(stateDir)).slots[0]);

    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: makeModelCheckRoutes(childId, { answerModelId: 'model-new' }),
    });
    assert.equal(await runCli(['model', 'set', childId, 'model-new', '--force'], e.deps), EXIT.OK);
    assert.deepEqual(e.out, ['model set: ok modelId=model-new']);

    const after = await readOnlyProject(stateDir);
    assert.equal(after.slots[1].models.orchestrator, 'model-new');
    assert.equal(after.slots[1].models.agent, 'model-agent');
    assert.equal(JSON.stringify(after.slots[0]), droppedJsonBefore);
  });
});

// ---------------------------------------------------------------------------
// 13. Crash injection: ASSIGN retry pre-send save
// ---------------------------------------------------------------------------
test('crash injection: ASSIGN retry crash after pre-send save at +10 min leaves attempts=2 and retries same body at +20 min', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), evAssign = uid(20);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const assignEv = {
      ...makeAssignEvent(proj, {
        eventId: evAssign, roleId, sessionId: childId, name: 'Worker', at: t0,
        attempts: [{ k: 1, at: t0, endpoint: null, class: null, status: null, errno: null }],
      }),
      state: 'ATTEMPT',
    };
    proj.slots.push({
      roleId, name: 'Worker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ASSIGNING', workText: 'Do task', events: [assignEv],
    });
    await writeProjectFile(stateDir, proj);

    const routes = { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } };
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    let crashed = false;

    clock.t = Date.parse(t0) + 10 * MIN;
    const eCrash = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId }, routes,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst === projFile) {
            crashed = true;
            throw new Error('simulated crash after ASSIGN retry pre-send save');
          }
        },
      },
    });
    assert.equal(await runCli(['status'], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(crashed, true);
    assert.equal(eCrash.posts().length, 0);
    assert.equal(await lockExists(stateDir), false);

    const midEv = (await readOnlyProject(stateDir)).slots[0].events[0];
    assert.equal(midEv.state, 'ATTEMPT');
    assert.equal(midEv.attempts.length, 2);

    // Immediately at +10 min: not due yet -> 0 POSTs
    const eSoon = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eSoon.deps), EXIT.OK);
    assert.equal(eSoon.posts().length, 0);

    // At +20 min: retries with same eventId and byte-identical body
    clock.t = Date.parse(t0) + 20 * MIN;
    const eDue = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eDue.deps), EXIT.OK);
    assert.equal(eDue.posts().length, 1);
    assert.equal(eDue.posts()[0].body.text, assignEv.body);
    assert.ok(eDue.posts()[0].body.text.includes(`e=${evAssign}`));

    // Mark ASSIGN final via ACK -> 0 POSTs for this ASSIGN event at +25 min and +60 min
    const ack = buildReply({ typ: 'ACK', ref: evAssign, from: childId, target: mainId });
    const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck.deps), EXIT.OK);
    assert.equal((await readOnlyProject(stateDir)).slots[0].events.find((x) => x.eventId === evAssign).endState, 'CONFIRMED');

    for (const offsetMin of [25, 60]) {
      clock.t = Date.parse(t0) + offsetMin * MIN;
      const eFinal = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eFinal.deps), EXIT.OK);
      assert.equal(eFinal.posts().filter((c) => c.body?.text?.includes(`e=${evAssign}`)).length, 0);
      assert.equal(eFinal.calls.filter((c) => c.method === 'GET').length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 14. Crash injection: WORK retry pre-send save
// ---------------------------------------------------------------------------
test('crash injection: WORK retry crash after pre-send save at +10 min leaves attempts=2 and retries same body at +20 min', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), evWork = uid(20);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const workEv = makeWorkEvent(proj, {
      eventId: evWork, roleId, sessionId: childId, name: 'Worker', at: t0,
      attempts: [{ k: 1, at: t0, endpoint: null, class: null, status: null, errno: null }],
      state: 'ATTEMPT',
    });
    proj.slots.push({
      roleId, name: 'Worker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'Do task', events: [workEv],
    });
    await writeProjectFile(stateDir, proj);

    const routes = { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } };
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    let crashed = false;

    clock.t = Date.parse(t0) + 10 * MIN;
    const eCrash = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId }, routes,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst === projFile) {
            crashed = true;
            throw new Error('simulated crash after WORK retry pre-send save');
          }
        },
      },
    });
    assert.equal(await runCli(['status'], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(crashed, true);
    assert.equal(eCrash.posts().length, 0);
    assert.equal(await lockExists(stateDir), false);

    const midEv = (await readOnlyProject(stateDir)).slots[0].events[0];
    assert.equal(midEv.state, 'ATTEMPT');
    assert.equal(midEv.attempts.length, 2);

    // Immediately at +10 min: not due yet -> 0 POSTs
    const eSoon = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eSoon.deps), EXIT.OK);
    assert.equal(eSoon.posts().length, 0);

    // At +20 min: retries with same eventId and byte-identical body
    clock.t = Date.parse(t0) + 20 * MIN;
    const eDue = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eDue.deps), EXIT.OK);
    assert.equal(eDue.posts().length, 1);
    assert.equal(eDue.posts()[0].body.text, workEv.body);
    assert.ok(eDue.posts()[0].body.text.includes(`e=${evWork}`));

    // Mark WORK final via ACK -> 0 POSTs at +25 min and +60 min
    const ack = buildReply({ typ: 'ACK', ref: evWork, from: childId, target: mainId });
    const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck.deps), EXIT.OK);
    assert.equal((await readOnlyProject(stateDir)).slots[0].events[0].endState, 'CONFIRMED');

    for (const offsetMin of [25, 60]) {
      clock.t = Date.parse(t0) + offsetMin * MIN;
      const eFinal = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eFinal.deps), EXIT.OK);
      assert.equal(eFinal.posts().length, 0);
      assert.equal(eFinal.fsMutating.length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 15. Crash injection: after POST, on second project-file rename (before/after write)
// ---------------------------------------------------------------------------
test('crash injection: post-send rename crash (before and after write) sends 1 POST, retries same eventId at +10 min, 0 after ACK', async () => {
  for (const variant of ['before-write', 'after-write']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evWork = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      const workEv = makePlannedWorkEvent(proj, { eventId: evWork, roleId, sessionId: childId, name: 'Worker', createdAt: t0 });
      proj.slots.push({
        roleId, name: 'Worker', source: { kind: 'existing', id: childId },
        sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'Do task', events: [workEv],
      });
      await writeProjectFile(stateDir, proj);

      const allPosted = [];
      const routes = {
        [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
          allPosted.push(rec.body.text);
          return { status: 200, json: { ok: true } };
        },
      };
      const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      let projRenames = 0, crashed = false;

      const eCrash = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId }, routes,
        fsOverrides: {
          rename: async (orig, src, dst) => {
            if (dst === projFile) {
              projRenames += 1;
              if (projRenames === 2) {
                crashed = true;
                if (variant === 'after-write') await orig(src, dst);
                throw new Error(`simulated post-send crash (${variant})`);
              }
            }
            return orig(src, dst);
          },
        },
      });
      assert.equal(await runCli(['status'], eCrash.deps), EXIT.NOT_WRITABLE, variant);
      assert.equal(crashed, true, variant);
      assert.equal(projRenames, 2, variant);
      assert.equal(eCrash.posts().length, 1, variant);
      assert.equal(eCrash.posts()[0].body.text, workEv.body, variant);
      assert.equal(await lockExists(stateDir), false, variant);

      const midEv = (await readOnlyProject(stateDir)).slots[0].events[0];
      assert.equal(midEv.attempts.length, 1, variant);
      assert.equal(midEv.state, variant === 'before-write' ? 'ATTEMPT' : 'OPEN', variant);
      assert.equal(midEv.attempts[0].class, variant === 'before-write' ? null : 'accepted', variant);

      // Immediately at t0: not due yet -> 0 POSTs
      const eSoon = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eSoon.deps), EXIT.OK, variant);
      assert.equal(eSoon.posts().length, 0, variant);

      // At +10 min: at-least-once retry with same eventId and byte-identical body
      clock.t = Date.parse(t0) + 10 * MIN;
      const eDue = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eDue.deps), EXIT.OK, variant);
      assert.equal(eDue.posts().length, 1, variant);
      assert.equal(eDue.posts()[0].body.text, workEv.body, variant);
      assert.ok(eDue.posts()[0].body.text.includes(`e=${evWork}`), variant);

      // Mark final via ACK -> 0 POSTs at +25 min and +60 min
      const ack = buildReply({ typ: 'ACK', ref: evWork, from: childId, target: mainId });
      const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['receive', ack], eAck.deps), EXIT.OK, variant);
      assert.equal((await readOnlyProject(stateDir)).slots[0].events[0].endState, 'CONFIRMED', variant);

      for (const offsetMin of [25, 60]) {
        clock.t = Date.parse(t0) + offsetMin * MIN;
        const eFinal = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
        assert.equal(await runCli(['status'], eFinal.deps), EXIT.OK, variant);
        assert.equal(eFinal.posts().length, 0, variant);
        assert.equal(eFinal.fsMutating.length, 0, variant);
      }

      // Every POST across all runs carried the same eventId and body
      assert.equal(allPosted.length, 2, variant);
      assert.ok(allPosted.every((txt) => txt === workEv.body && txt.includes(`e=${evWork}`)), variant);
    });
  }
});

// ---------------------------------------------------------------------------
// 16. Crash injection: deadline end-state save (history and finalize paths)
// ---------------------------------------------------------------------------
test('crash injection: deadline end-state save crash recovers on next status with one report line, 0 POSTs, and silence at +25/+60 min', async () => {
  for (const [label, attempts, expectedExit, expectedEnd] of [
    ['history', null, EXIT.UNPROVEN, 'PROVEN_IN_HISTORY'],
    ['finalize', [], EXIT.FAIL, 'FAILED(NOT_SENT)'],
  ]) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evAssign = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      const assignEv = makeAssignEvent(proj, {
        eventId: evAssign, roleId, sessionId: childId, name: 'Worker', at: t0,
        ...(attempts !== null ? { attempts } : {}),
      });
      proj.slots.push({
        roleId, name: 'Worker', source: { kind: 'existing', id: childId },
        sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w', events: [assignEv],
      });
      await writeProjectFile(stateDir, proj);

      const routes = {
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
        [`GET /api/v0/sessions/${childId}/messages`]: {
          status: 200,
          json: { messages: [{ role: 'user', text: assignEv.body }] },
        },
      };
      const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      let crashed = false;

      // Deadline reached at +60 min -> crash before end-state rename commits
      clock.t = Date.parse(t0) + 60 * MIN;
      const eCrash = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId }, routes,
        fsOverrides: {
          rename: async (orig, src, dst) => {
            if (!crashed && dst === projFile) {
              crashed = true;
              throw new Error(`simulated crash on deadline save (${label})`);
            }
            return orig(src, dst);
          },
        },
      });
      assert.equal(await runCli(['status'], eCrash.deps), EXIT.NOT_WRITABLE, label);
      assert.equal(crashed, true, label);
      assert.equal(eCrash.posts().length, 0, label);
      assert.equal(eCrash.out.filter((l) => l.includes(evAssign)).length, 0, label);
      assert.equal(await lockExists(stateDir), false, label);
      assert.equal((await readOnlyProject(stateDir)).slots[0].events[0].endState, null, label);

      // Next status sets end state, writes the report line once, moves the seat to RELEASING
      // and sends exactly one POST: the first RELEASE to the child
      const eRecover = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eRecover.deps), expectedExit, label);
      assert.equal(eRecover.posts().length, 1, label);
      assert.equal(eRecover.posts()[0].path, `/api/v0/sessions/${childId}/messages`, label);
      const relBody = eRecover.posts()[0].body.text;
      assert.ok(relBody.startsWith('[wsr/1 RELEASE '), `${label}: ${relBody}`);
      const reportLines = eRecover.out.filter((l) => l.includes(evAssign) && l.includes(expectedEnd));
      assert.equal(reportLines.length, 1, `${label}: ${eRecover.out.join('\n')}`);
      const recovered = (await readOnlyProject(stateDir)).slots[0];
      const doneEv = recovered.events[0];
      assert.equal(doneEv.state, 'DONE', label);
      assert.equal(doneEv.endState, expectedEnd, label);
      assert.equal(recovered.state, 'RELEASING', label);
      assert.equal(recovered.events.filter((e) => e.typ === 'RELEASE').length, 1, label);

      // +85 min: one RELEASE retry with the identical body; +120 min: the RELEASE reaches its
      // end state, seat RELEASED, 0 POSTs. No later call repeats the ASSIGN report line.
      for (const offsetMin of [25, 60]) {
        clock.t = Date.parse(t0) + (60 + offsetMin) * MIN;
        const eLater = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
        const code = await runCli(['status'], eLater.deps);
        if (offsetMin === 25) assert.equal(code, EXIT.OK, `${label} +${offsetMin}`);
        assert.equal(eLater.posts().length, offsetMin === 25 ? 1 : 0, `${label} +${offsetMin}`);
        if (offsetMin === 25) assert.equal(eLater.posts()[0].body.text, relBody, label);
        assert.equal(eLater.out.filter((l) => l.includes(evAssign)).length, 0, `${label} +${offsetMin}`);
        const seat = (await readOnlyProject(stateDir)).slots[0];
        assert.equal(seat.state, offsetMin === 25 ? 'RELEASING' : 'RELEASED', `${label} +${offsetMin}`);
        assert.equal(seat.events.filter((e) => e.typ === 'RELEASE').length, 1, `${label} +${offsetMin}`);
      }

      // Later status call sends 0 POSTs and 0 GETs and writes nothing
      clock.t = Date.parse(t0) + 130 * MIN;
      const eQuiet = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eQuiet.deps), EXIT.OK, `${label} +130`);
      assert.equal(eQuiet.calls.length, 0, `${label} +130`);
      assert.equal(eQuiet.fsMutating.length, 0, `${label} +130`);
    });
  }
});

// ---------------------------------------------------------------------------
// 17. Crash injection: crash after pre-send save leaves no lock; held OS lock blocks due status; recovery runs without unlock
// ---------------------------------------------------------------------------
test('crash injection: crash after pre-send save recovers without unlock; held OS lock blocks due status with exit 7 LOCK_BUSY', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), evWork = uid(20);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const workEv = makePlannedWorkEvent(proj, { eventId: evWork, roleId, sessionId: childId, name: 'Worker', createdAt: t0 });
    proj.slots.push({
      roleId, name: 'Worker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'Do task', events: [workEv],
    });
    await writeProjectFile(stateDir, proj);

    const routes = { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } };
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    let crashed = false;

    // Crash after pre-send save
    const eCrash = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId }, routes,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst === projFile) {
            crashed = true;
            throw new Error('simulated abrupt crash after pre-send save');
          }
        },
      },
    });
    assert.equal(await runCli(['status'], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    assert.equal(await lockExists(stateDir), false);

    // While another process holds the OS lock, due status exits 7 LOCK_BUSY with 0 POSTs and 0 writes
    clock.t = Date.parse(t0) + 10 * MIN;
    const holder = await acquireLock(stateDir, {
      fs: fsp, platform: process.platform, randomUUID: () => uid(999),
    });
    try {
      const eBlocked = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes, lockWaitMs: 500 });
      assert.equal(await runCli(['status'], eBlocked.deps), EXIT.REJECTED);
      assert.match(eBlocked.err.join('\n'), /LOCK_BUSY/);
      assert.equal(eBlocked.posts().length, 0);
      assert.equal(eBlocked.fsMutating.length, 0);
    } finally {
      await holder.release();
    }

    // Once free (no unlock needed), due status sends the same eventId
    const eDue = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eDue.deps), EXIT.OK);
    assert.equal(eDue.posts().length, 1);
    assert.equal(eDue.posts()[0].body.text, workEv.body);

    const ack = buildReply({ typ: 'ACK', ref: evWork, from: childId, target: mainId });
    const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck.deps), EXIT.OK);
    assert.equal((await readOnlyProject(stateDir)).slots[0].events[0].endState, 'CONFIRMED');

    for (const offsetMin of [25, 60]) {
      clock.t = Date.parse(t0) + offsetMin * MIN;
      const eFinal = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
      assert.equal(await runCli(['status'], eFinal.deps), EXIT.OK);
      assert.equal(eFinal.posts().length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 18. Pin: due ASSIGN/WORK retries on seats in non-matching states are skipped
// ---------------------------------------------------------------------------
test('seat state guard: due ASSIGN retry on ACTIVE/DISCARDED and due WORK retry on DISCARDED send 0 POSTs and stay unchanged', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), s1 = uid(2), s2 = uid(3), s3 = uid(4);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push(
      {
        roleId: uid(11), name: 'LateAckActive', source: { kind: 'existing', id: s1 },
        sessionId: s1, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: uid(21), roleId: uid(11), sessionId: s1, name: 'LateAckActive', at: t0 })],
      },
      {
        roleId: uid(12), name: 'DroppedAssign', source: { kind: 'existing', id: s2 },
        sessionId: s2, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'DISCARDED', workText: 'w',
        events: [makeAssignEvent(proj, { eventId: uid(22), roleId: uid(12), sessionId: s2, name: 'DroppedAssign', at: t0 })],
      },
      {
        roleId: uid(13), name: 'DroppedWork', source: { kind: 'existing', id: s3 },
        sessionId: s3, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'DISCARDED', workText: 'w',
        events: [makeWorkEvent(proj, { eventId: uid(23), roleId: uid(13), sessionId: s3, name: 'DroppedWork', at: t0 })],
      },
    );
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    clock.t = Date.parse(t0) + 10 * MIN;
    const routes = { '*': { status: 200, json: { ok: true } } };

    const eDry = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status', '--dry', '--json'], eDry.deps), EXIT.OK);
    assert.deepEqual(JSON.parse(eDry.out[0]).due, []);
    assert.equal(eDry.fsMutating.length, 0);

    const eStatus = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
    assert.equal(eStatus.posts().length, 0);
    assert.equal(eStatus.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
  });
});

// ---------------------------------------------------------------------------
// 19. Pin: recheck under the state lock skips first WORK and retry if seat becomes DISCARDED
// ---------------------------------------------------------------------------
test('recheck under lock: seat flipped to DISCARDED on lock acquire skips both first WORK send and due retry', async () => {
  for (const mode of ['first-work', 'retry-assign']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      if (mode === 'first-work') {
        proj.slots.push({
          roleId, name: 'Worker', source: { kind: 'existing', id: childId },
          sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ACTIVE', workText: 'Do task',
          events: [makePlannedWorkEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', createdAt: t0 })],
        });
      } else {
        proj.slots.push({
          roleId, name: 'Worker', source: { kind: 'existing', id: childId },
          sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ASSIGNING', workText: 'Do task',
          events: [makeAssignEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0 })],
        });
        clock.t = Date.parse(t0) + 10 * MIN;
      }
      await writeProjectFile(stateDir, proj);

      const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      const locksDir = path.join(stateDir, 'locks');
      let flipped = false;

      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } },
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!flipped && p === locksDir) {
              flipped = true;
              const cur = JSON.parse(await fsp.readFile(projFile, 'utf8'));
              cur.slots[0].state = 'DISCARDED';
              await fsp.writeFile(projFile, JSON.stringify(cur, null, 2) + '\n', 'utf8');
            }
            return orig(p, ...rest);
          },
        },
      });
      assert.equal(await runCli(['status'], e.deps), EXIT.OK, mode);
      assert.equal(flipped, true, mode);
      assert.equal(e.posts().length, 0, mode);
      const afterEv = (await readOnlyProject(stateDir)).slots[0].events[0];
      assert.equal(afterEv.attempts.length, mode === 'first-work' ? 0 : 1, mode);
      assert.equal(afterEv.state, mode === 'first-work' ? 'PLANNED' : 'OPEN', mode);
    });
  }
});

// ---------------------------------------------------------------------------
// 19b. Pin: recheck under the state lock skips first WORK and retry if the project is closed
// ---------------------------------------------------------------------------
test('recheck under lock: project closed on lock acquire skips both first WORK send and due retry', async () => {
  for (const mode of ['first-work', 'retry-assign']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      if (mode === 'first-work') {
        proj.slots.push({
          roleId, name: 'Worker', source: { kind: 'existing', id: childId },
          sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ACTIVE', workText: 'Do task',
          events: [makePlannedWorkEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', createdAt: t0 })],
        });
      } else {
        proj.slots.push({
          roleId, name: 'Worker', source: { kind: 'existing', id: childId },
          sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ASSIGNING', workText: 'Do task',
          events: [makeAssignEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0 })],
        });
        clock.t = Date.parse(t0) + 10 * MIN;
      }
      await writeProjectFile(stateDir, proj);

      const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      const locksDir = path.join(stateDir, 'locks');
      let flipped = false;

      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } },
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!flipped && p === locksDir) {
              flipped = true;
              const cur = JSON.parse(await fsp.readFile(projFile, 'utf8'));
              cur.status = 'CLOSED';
              cur.closedAt = new Date(clock.t).toISOString();
              await fsp.writeFile(projFile, JSON.stringify(cur, null, 2) + '\n', 'utf8');
            }
            return orig(p, ...rest);
          },
        },
      });
      assert.equal(await runCli(['status'], e.deps), EXIT.OK, mode);
      assert.equal(flipped, true, mode);
      assert.equal(e.posts().length, 0, mode);
      const afterEv = (await readOnlyProject(stateDir)).slots[0].events[0];
      assert.equal(afterEv.attempts.length, mode === 'first-work' ? 0 : 1, mode);
      assert.equal(afterEv.state, mode === 'first-work' ? 'PLANNED' : 'OPEN', mode);
    });
  }
});

test('recheck under lock: WORK retry past deadline on lock acquire skips history when closing and resolves UNVERIFIABLE when open', async () => {
  for (const mode of ['closing', 'open']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      proj.slots.push({
        roleId, name: 'Worker', source: { kind: 'existing', id: childId },
        sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'Do task',
        events: [{
          ...makePlannedWorkEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', createdAt: t0 }),
          firstAttemptAt: t0,
          deadlineAt: new Date(Date.parse(t0) + 60 * MIN).toISOString(),
          attempts: [{ k: 1, at: t0, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
          state: 'OPEN',
        }],
      });
      await writeProjectFile(stateDir, proj);
      clock.t = Date.parse(t0) + 10 * MIN;

      const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      const locksDir = path.join(stateDir, 'locks');
      let moved = false;
      let lockCalls = 0;

      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
          [`GET /api/v0/sessions/${childId}/messages`]: { status: 200, json: { messages: [] } },
        },
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (p === locksDir) {
              lockCalls += 1;
              if (!moved) {
                moved = true;
                clock.t = Date.parse(t0) + 61 * MIN;
                if (mode === 'closing') {
                  const cur = JSON.parse(await fsp.readFile(projFile, 'utf8'));
                  cur.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
                  await fsp.writeFile(projFile, JSON.stringify(cur, null, 2) + '\n', 'utf8');
                }
              }
            }
            return orig(p, ...rest);
          },
        },
      });
      const code = await runCli(['status'], e.deps);
      assert.equal(moved, true, mode);
      assert.equal(lockCalls, 1, mode);
      assert.equal(e.posts().length, 0, mode);
      const msgGets = e.calls.filter((c) => c.method === 'GET' && c.path === `/api/v0/sessions/${childId}/messages`);
      const afterEv = (await readOnlyProject(stateDir)).slots[0].events[0];
      assert.equal(afterEv.attempts.length, 1, mode);
      if (mode === 'closing') {
        assert.equal(code, EXIT.OK, mode);
        assert.equal(msgGets.length, 0, mode);
        assert.equal(afterEv.endState, null, mode);
        assert.equal(afterEv.state, 'OPEN', mode);
      } else {
        assert.equal(code, EXIT.UNPROVEN, mode);
        assert.equal(msgGets.length, 1, mode);
        assert.equal(afterEv.endState, 'UNVERIFIABLE', mode);
        assert.equal(afterEv.state, 'DONE', mode);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 20. Pin (intended change for deadline rule): closed project ignores due retry and first WORK; expired ASSIGN ends once via history check
// ---------------------------------------------------------------------------
test('closed project: due ASSIGN retry and planned WORK send 0 POSTs; expired ASSIGN ends once via history check (deadline rule)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), s1 = uid(2), s2 = uid(3);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const ev22Init = makeAssignEvent(proj, { eventId: uid(22), roleId: uid(11), sessionId: s1, name: 'ClosedAssign', at: t0 });
    const ev23Init = makePlannedWorkEvent(proj, { eventId: uid(23), roleId: uid(12), sessionId: s2, name: 'ClosedWork', createdAt: t0 });
    proj.status = 'CLOSED';
    proj.slots.push(
      {
        roleId: uid(11), name: 'ClosedAssign', source: { kind: 'existing', id: s1 },
        sessionId: s1, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [
          makeAssignEvent(proj, { eventId: uid(21), roleId: uid(11), sessionId: s1, name: 'ClosedAssign', at: '2026-05-01T10:00:00.000Z' }),
          ev22Init,
        ],
      },
      {
        roleId: uid(12), name: 'ClosedWork', source: { kind: 'existing', id: s2 },
        sessionId: s2, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'Do task',
        events: [ev23Init],
      },
    );
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    clock.t = Date.parse(t0) + 15 * MIN;
    const routes = { '*': { status: 200, json: { ok: true, messages: [] } } };

    const eDry = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status', '--dry', '--json'], eDry.deps), EXIT.OK);
    assert.deepEqual(JSON.parse(eDry.out[0]).due, [
      { id: uid(21), summary: `deadline e=${uid(21)} ASSIGN to "ClosedAssign": history check` },
    ]);
    assert.equal(eDry.fsMutating.length, 0);
    assert.equal(eDry.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);

    const eStatus = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.UNPROVEN);
    assert.equal(eStatus.posts().length, 0);
    assert.equal(eStatus.calls.length, 1);
    assert.equal(eStatus.calls[0].method, 'GET');
    assert.equal(eStatus.calls[0].path, `/api/v0/sessions/${s1}/messages`);
    assert.deepEqual(
      eStatus.out.filter((l) => l.includes(uid(21))),
      [`${uid(21)} ASSIGN to "ClosedAssign": UNVERIFIABLE`],
    );

    const saved = await readOnlyProject(stateDir);
    assert.equal(saved.slots[0].state, 'ASSIGNING');
    assert.equal(saved.slots[0].events[0].state, 'DONE');
    assert.equal(saved.slots[0].events[0].endState, 'UNVERIFIABLE');
    assert.deepEqual(saved.slots[0].events[1], ev22Init);
    assert.equal(saved.slots[1].state, 'ACTIVE');
    assert.deepEqual(saved.slots[1].events[0], ev23Init);

    const bytesAfter = await fsp.readFile(projPath);
    const eStatus2 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eStatus2.deps), EXIT.OK);
    assert.equal(eStatus2.calls.length, 0);
    assert.equal(eStatus2.posts().length, 0);
    assert.equal(eStatus2.fsMutating.length, 0);
    assert.equal(eStatus2.out.some((l) => l.includes(uid(21))), false);
    assert.deepEqual(await fsp.readFile(projPath), bytesAfter);
  });
});

// ---------------------------------------------------------------------------
// 21. Pin: slot retry reaching final end state emits one stdout report line and exit 1
// ---------------------------------------------------------------------------
test('final retry report: third failed ASSIGN/WORK attempt emits exactly one stdout report line and exits 1', async () => {
  const refused = () => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
  });

  for (const [typ, seatState, priorCls, routesFor, expectedEnd] of [
    [
      'ASSIGN', 'ASSIGNING', '404',
      (sid) => ({
        [`POST /api/v0/sessions/${sid}/messages`]: { status: 404, json: { error: 'not found' } },
        'POST /api/v0/droid/execute': { status: 404, json: { error: 'not found' } },
      }),
      'FAILED(TARGET_GONE)',
    ],
    [
      'WORK', 'ACTIVE', 'not_sent',
      () => () => refused(),
      'FAILED(OFFLINE)',
    ],
  ]) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const t1 = '2026-05-01T12:10:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      const priorAttempts = [
        { k: 1, at: t0, endpoint: 'messages', class: priorCls, status: priorCls === '404' ? 404 : null, errno: null },
        { k: 2, at: t1, endpoint: 'messages', class: priorCls, status: priorCls === '404' ? 404 : null, errno: null },
      ];
      const ev = typ === 'ASSIGN'
        ? makeAssignEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0, attempts: priorAttempts })
        : makeWorkEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0, attempts: priorAttempts });
      proj.slots.push({
        roleId, name: 'Worker', source: { kind: 'existing', id: childId },
        sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: seatState, workText: 'Do task', events: [ev],
      });
      await writeProjectFile(stateDir, proj);

      clock.t = Date.parse(t0) + 20 * MIN;
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: routesFor(childId) });
      assert.equal(await runCli(['status'], e.deps), EXIT.FAIL, typ);

      const expectedLine = `${evId} ${typ} to "Worker": ${expectedEnd}`;
      const matched = e.out.filter((l) => l.includes(evId));
      assert.deepEqual(matched, [expectedLine], `${typ}: ${e.out.join('\n')}`);

      const saved = (await readOnlyProject(stateDir)).slots[0].events[0];
      assert.equal(saved.state, 'DONE', typ);
      assert.equal(saved.endState, expectedEnd, typ);
      assert.equal(saved.attempts.length, 3, typ);
    });
  }
});

// ---------------------------------------------------------------------------
// 22. Pin: team resolve OCCUPIED refuses at entry step with 0 fs writes and 0 POST/PATCH
// ---------------------------------------------------------------------------
test('team resolve OCCUPIED: refused at entry step with exit 7, 0 mutating fs calls, and 0 POST/PATCH even with a due WORK event', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), occSid = uid(2);
    const ridU = roleUid('11223344', 1), ridOcc = roleUid('44556677', 2);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push(
      {
        roleId: ridU, name: 'UnclearSeat', source: { kind: 'template', id: 'dev' },
        sessionId: null, hostComputerId: null, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'UNCLEAR', workText: 'w', events: [],
      },
      {
        roleId: ridOcc, name: 'BusySeat', source: { kind: 'existing', id: occSid },
        sessionId: occSid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'Do task',
        events: [makePlannedWorkEvent(proj, { eventId: uid(30), roleId: ridOcc, sessionId: occSid, name: 'BusySeat', createdAt: t0 })],
      },
    );
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(occSid, { title: 'Busy [wsr:11223344]' })]),
        [`GET /api/v0/sessions/${occSid}`]: sessionDetail(occSid, { computerId: COMP_A }),
        [`POST /api/v0/sessions/${occSid}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(await runCli(['team', 'resolve', 'UnclearSeat', '--session', occSid], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /OCCUPIED/);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
    assert.equal(e.patches().length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
  });
});

// ---------------------------------------------------------------------------
// 23. Pin: team continue on MODEL seat with sessionId null refuses with exit 7
// ---------------------------------------------------------------------------
test('team continue guard: MODEL seat with null sessionId is refused with exit 7 INVALID_STATE, 0 calls, and 0 fs writes', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    proj.slots.push({
      roleId: roleUid('99aabbcc', 1), name: 'BrokenModel', source: { kind: 'template', id: 'dev' },
      sessionId: null, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'MODEL', workText: 'Do task', events: [],
    });
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'continue', 'BrokenModel', '--force'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /INVALID_STATE/);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
  });
});

test('team continue guard: already-occupied session in MODEL or MODEL_FAILED is refused at preflight with exit 7 OCCUPIED, 0 REST calls, and 0 fs writes', async () => {
  for (const state of ['MODEL', 'MODEL_FAILED']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), otherMainId = uid(2), occSid = uid(3);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      proj.slots.push({
        roleId: roleUid('778899aa', 1), name: 'StaleSeat', source: { kind: 'template', id: 'dev' },
        sessionId: occSid, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state, ...(state === 'MODEL_FAILED' ? { reason: 'NO_RESPONSE' } : {}),
        workText: 'Do task', events: [],
      });
      await writeProjectFile(stateDir, proj);
      await writeProjectFile(stateDir, {
        formatVersion: FORMAT_VERSION,
        projectId: uid(900),
        name: 'Other Project',
        status: 'ACTIVE',
        stateHost: COMP_A,
        createdAt: t0,
        main: { sessionId: otherMainId, hostComputerId: COMP_A },
        slots: [{
          roleId: roleUid('bbccddee', 1), name: 'OwnerSeat', source: { kind: 'existing', id: occSid },
          sessionId: occSid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ACTIVE', workText: 'Active work', events: [],
        }],
      });

      const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      const bytesBefore = await fsp.readFile(projPath);

      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          [`PATCH /api/v0/sessions/${occSid}`]: { status: 200, json: { ok: true } },
          [`POST /api/v0/sessions/${occSid}/messages`]: { status: 200, json: { ok: true } },
        },
      });
      assert.equal(await runCli(['team', 'continue', 'StaleSeat', '--force'], e.deps), EXIT.REJECTED, state);
      assert.match(e.err.join('\n'), /OCCUPIED/, state);
      assert.equal(e.patches().length, 0, state);
      assert.equal(e.posts().length, 0, state);
      assert.equal(e.calls.length, 0, state);
      assert.equal(e.fsMutating.length, 0, state);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore, state);
    });
  }
});

test('team continue race guard: occupancy before stamp, PATCH, or CHECK exits 7 OCCUPIED without writing modelAt or sending blocked requests', async () => {
  const cases = [
    { name: 'before-stamp', injectAtLock: 1, expectPatches: 0, expectPosts: 0, expectModelAt: false },
    { name: 'before-patch', injectAtLock: 2, expectPatches: 0, expectPosts: 0, expectModelAt: true },
    { name: 'before-check', injectAtLock: 3, expectPatches: 1, expectPosts: 0, expectModelAt: true },
  ];
  for (const tc of cases) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), otherMainId = uid(2), targetSid = uid(3);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      proj.slots.push({
        roleId: roleUid('66778899', 1), name: 'RaceSeat', source: { kind: 'template', id: 'dev' },
        sessionId: targetSid, hostComputerId: COMP_A, models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'MODEL', workText: 'Do task', events: [],
      });
      await writeProjectFile(stateDir, proj);
      const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      const bytesBefore = await fsp.readFile(projPath);
      const locksDir = path.join(stateDir, 'locks');
      let lockAcquires = 0;
      let injected = false;

      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          [`PATCH /api/v0/sessions/${targetSid}`]: { status: 200, json: { ok: true } },
          [`POST /api/v0/sessions/${targetSid}/messages`]: { status: 200, json: { ok: true } },
        },
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (p === locksDir) {
              lockAcquires += 1;
              if (!injected && lockAcquires === tc.injectAtLock) {
                injected = true;
                await writeProjectFile(stateDir, {
                  formatVersion: FORMAT_VERSION,
                  projectId: uid(901),
                  name: 'Racing Project',
                  status: 'ACTIVE',
                  stateHost: COMP_A,
                  createdAt: t0,
                  main: { sessionId: otherMainId, hostComputerId: COMP_A },
                  slots: [{
                    roleId: roleUid('aabbccdd', 1), name: 'Racer', source: { kind: 'existing', id: targetSid },
                    sessionId: targetSid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
                    state: 'ACTIVE', workText: 'Claimed', events: [],
                  }],
                });
              }
            }
            return orig(p, ...rest);
          },
        },
      });

      assert.equal(await runCli(['team', 'continue', 'RaceSeat', '--force'], e.deps), EXIT.REJECTED, tc.name);
      assert.equal(injected, true, tc.name);
      assert.match(e.err.join('\n'), /OCCUPIED/, tc.name);
      assert.equal(e.patches().length, tc.expectPatches, tc.name);
      assert.equal(e.posts().length, tc.expectPosts, tc.name);

      const savedProj = JSON.parse(await fsp.readFile(projPath, 'utf8'));
      const savedSeat = savedProj.slots.find((s) => s.name === 'RaceSeat');
      assert.equal(savedSeat.state, 'MODEL', tc.name);
      if (!tc.expectModelAt) {
        assert.equal(savedSeat.modelAt, undefined, tc.name);
        assert.deepEqual(await fsp.readFile(projPath), bytesBefore, tc.name);
      } else {
        assert.equal(typeof savedSeat.modelAt, 'string', tc.name);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 24. Closed-project deadlines, outbox event type reporting, and rename crash recovery
// ---------------------------------------------------------------------------
test('closed project deadline: WORK with 3 attempts stays open before deadline, ends PROVEN_IN_HISTORY after deadline, second status is no-op', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
    const t0 = '2026-05-01T12:00:00.000Z';
    const t1 = '2026-05-01T12:10:00.000Z';
    const t2 = '2026-05-01T12:20:00.000Z';
    const deadlineAt = '2026-05-01T13:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const workEv = makeWorkEvent(proj, {
      eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0, deadlineAt,
      attempts: [
        { k: 1, at: t0, endpoint: 'messages', class: 'accepted', status: 200, errno: null },
        { k: 2, at: t1, endpoint: 'messages', class: 'accepted', status: 200, errno: null },
        { k: 3, at: t2, endpoint: 'messages', class: 'accepted', status: 200, errno: null },
      ],
    });
    proj.slots.push({
      roleId, name: 'Worker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'RELEASED', workText: 'Do task', events: [workEv],
    });
    await writeProjectFile(stateDir, proj);

    clock.t = Date.parse(t0) + 30 * MIN;
    const eClose = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK);
    const closedProj = await readOnlyProject(stateDir);
    assert.equal(closedProj.status, 'CLOSED');
    assert.equal(typeof closedProj.closedAt, 'string');

    clock.t = Date.parse(t0) + 40 * MIN;
    const eBefore = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['status'], eBefore.deps), EXIT.OK);
    assert.equal(eBefore.calls.length, 0);
    assert.deepEqual(eBefore.out, [
      `open ${evId} WORK to "Worker": attempts 3/3, expires ${deadlineAt}`,
    ]);

    clock.t = Date.parse(t0) + 61 * MIN;
    const historyRoutes = {
      [`GET /api/v0/sessions/${childId}/messages`]: {
        status: 200,
        json: {
          messages: [{ seq: 1, role: 'user', text: workEv.body }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };
    const eAfter = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: historyRoutes });
    assert.equal(await runCli(['status'], eAfter.deps), EXIT.UNPROVEN);
    assert.equal(eAfter.posts().length, 0);
    assert.equal(eAfter.calls.length, 1);
    assert.equal(eAfter.calls[0].method, 'GET');
    assert.deepEqual(eAfter.out, [
      `${evId} WORK to "Worker": PROVEN_IN_HISTORY (without processing confirmation)`,
      'no open events',
    ]);

    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const saved = await readOnlyProject(stateDir);
    assert.equal(saved.slots[0].events[0].state, 'DONE');
    assert.equal(saved.slots[0].events[0].endState, 'PROVEN_IN_HISTORY');
    const bytesAfter = await fsp.readFile(projPath);

    const eSecond = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: historyRoutes });
    assert.equal(await runCli(['status'], eSecond.deps), EXIT.OK);
    assert.deepEqual(eSecond.out, ['no open events']);
    assert.equal(eSecond.calls.length, 0);
    assert.equal(eSecond.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesAfter);
  });
});

test('closed project deadline: WORK without header in history ends UNVERIFIABLE with exit 4', async () => {
  const setupClosedWork = async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const workEv = makeWorkEvent(proj, {
      eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0,
      attempts: [
        { k: 1, at: t0, endpoint: 'messages', class: 'accepted', status: 200, errno: null },
        { k: 2, at: '2026-05-01T12:10:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null },
        { k: 3, at: '2026-05-01T12:20:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null },
      ],
    });
    proj.status = 'CLOSED';
    proj.closedAt = '2026-05-01T12:30:00.000Z';
    proj.slots.push({
      roleId, name: 'Worker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'RELEASED', workText: 'Do task', events: [workEv],
    });
    await writeProjectFile(stateDir, proj);

    clock.t = Date.parse(t0) + 61 * MIN;
    const routes = {
      [`GET /api/v0/sessions/${childId}/messages`]: {
        status: 200,
        json: {
          messages: [{ seq: 1, role: 'user', text: 'unrelated message without header' }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };
    return { mainId, evId, clock, stateDir, proj, routes };
  };

  await withTempHome(async (tmp) => {
    const { mainId, evId, clock, stateDir, proj, routes } = await setupClosedWork(tmp);
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], e.deps), EXIT.UNPROVEN);
    assert.equal(e.posts().length, 0);
    assert.equal(e.calls.length, 1);
    assert.deepEqual(e.out, [
      `${evId} WORK to "Worker": UNVERIFIABLE`,
      'no open events',
    ]);

    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const saved = await readOnlyProject(stateDir);
    assert.equal(saved.slots[0].events[0].state, 'DONE');
    assert.equal(saved.slots[0].events[0].endState, 'UNVERIFIABLE');
    const bytesAfter = await fsp.readFile(projPath);

    const e2 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.deepEqual(e2.out, ['no open events']);
    assert.equal(e2.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesAfter);
  });

  await withTempHome(async (tmp) => {
    const { mainId, evId, clock, stateDir, routes } = await setupClosedWork(tmp);
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status', '--json'], e.deps), EXIT.UNPROVEN);
    assert.equal(e.posts().length, 0);
    assert.equal(e.calls.length, 1);
    assert.deepEqual(e.err, [
      `${evId} WORK to "Worker": UNVERIFIABLE`,
    ]);
    assert.equal(e.out.length, 1);
    assert.deepEqual(JSON.parse(e.out[0]), { events: [] });

    const saved = await readOnlyProject(stateDir);
    assert.equal(saved.slots[0].events[0].state, 'DONE');
    assert.equal(saved.slots[0].events[0].endState, 'UNVERIFIABLE');
  });
});

test('closed project deadline: expired ASSIGN and ANSWER report their real event types', async () => {
  const setupClosedAssignAndAnswer = async (tmp) => {
    const mainId = uid(1), s1 = uid(2), s2 = uid(3);
    const rid1 = uid(11), rid2 = uid(12), assignId = uid(21), answerId = uid(22);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const assignEv = makeAssignEvent(proj, { eventId: assignId, roleId: rid1, sessionId: s1, name: 'AssignSeat', at: t0 });
    const answerEv = makeAnswerEvent(proj, { eventId: answerId, roleId: rid2, sessionId: s2, name: 'AnswerSeat', at: t0 });
    proj.status = 'CLOSED';
    proj.closedAt = '2026-05-01T12:30:00.000Z';
    proj.slots.push(
      {
        roleId: rid1, name: 'AssignSeat', source: { kind: 'existing', id: s1 },
        sessionId: s1, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'RELEASED', workText: 'w', events: [assignEv],
      },
      {
        roleId: rid2, name: 'AnswerSeat', source: { kind: 'existing', id: s2 },
        sessionId: s2, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'RELEASED', workText: 'w', events: [answerEv],
      },
    );
    await writeProjectFile(stateDir, proj);

    clock.t = Date.parse(t0) + 61 * MIN;
    const routes = {
      [`GET /api/v0/sessions/${s1}/messages`]: {
        status: 200,
        json: { messages: [{ seq: 1, role: 'user', text: assignEv.body }], pagination: { hasMore: false, nextCursor: null } },
      },
      [`GET /api/v0/sessions/${s2}/messages`]: {
        status: 200,
        json: { messages: [], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    return { mainId, assignId, answerId, clock, stateDir, routes };
  };

  await withTempHome(async (tmp) => {
    const { mainId, assignId, answerId, clock, stateDir, routes } = await setupClosedAssignAndAnswer(tmp);
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], e.deps), EXIT.UNPROVEN);
    assert.equal(e.posts().length, 0);
    assert.equal(e.calls.length, 2);
    assert.deepEqual(e.out, [
      `${assignId} ASSIGN to "AssignSeat": PROVEN_IN_HISTORY (without processing confirmation)`,
      `${answerId} ANSWER to "AnswerSeat": UNVERIFIABLE`,
      'no open events',
    ]);

    const saved = await readOnlyProject(stateDir);
    assert.equal(saved.slots[0].events[0].state, 'DONE');
    assert.equal(saved.slots[0].events[0].endState, 'PROVEN_IN_HISTORY');
    assert.equal(saved.slots[1].events[0].state, 'DONE');
    assert.equal(saved.slots[1].events[0].endState, 'UNVERIFIABLE');
  });

  await withTempHome(async (tmp) => {
    const { mainId, assignId, answerId, clock, stateDir, routes } = await setupClosedAssignAndAnswer(tmp);
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status', '--json'], e.deps), EXIT.UNPROVEN);
    assert.equal(e.posts().length, 0);
    assert.equal(e.calls.length, 2);
    assert.deepEqual(e.err, [
      `${assignId} ASSIGN to "AssignSeat": PROVEN_IN_HISTORY (without processing confirmation)`,
      `${answerId} ANSWER to "AnswerSeat": UNVERIFIABLE`,
    ]);
    assert.equal(e.out.length, 1);
    assert.deepEqual(JSON.parse(e.out[0]), { events: [] });

    const saved = await readOnlyProject(stateDir);
    assert.equal(saved.slots[0].events[0].state, 'DONE');
    assert.equal(saved.slots[0].events[0].endState, 'PROVEN_IN_HISTORY');
    assert.equal(saved.slots[1].events[0].state, 'DONE');
    assert.equal(saved.slots[1].events[0].endState, 'UNVERIFIABLE');
  });
});

test('closed project deadline: status --dry lists expired event as due with 0 writes and 0 REST calls', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const workEv = makeWorkEvent(proj, { eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0 });
    proj.status = 'CLOSED';
    proj.closedAt = '2026-05-01T12:30:00.000Z';
    proj.slots.push({
      roleId, name: 'Worker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'RELEASED', workText: 'Do task', events: [workEv],
    });
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);

    clock.t = Date.parse(t0) + 61 * MIN;
    const expectedSummary = `deadline e=${evId} WORK to "Worker": history check`;

    const eDry = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['status', '--dry'], eDry.deps), EXIT.OK);
    assert.equal(eDry.fsMutating.length, 0);
    assert.equal(eDry.calls.length, 0);
    assert.equal(eDry.out.includes('dry: due events: 1'), true);
    assert.equal(eDry.out.includes(expectedSummary), true);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);

    const eDryJson = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['status', '--dry', '--json'], eDryJson.deps), EXIT.OK);
    assert.equal(eDryJson.fsMutating.length, 0);
    assert.equal(eDryJson.calls.length, 0);
    assert.deepEqual(JSON.parse(eDryJson.out[0]).due, [{ id: evId, summary: expectedSummary }]);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
  });
});

test('outbox deadline report: QUESTION prints QUESTION on stdout and --json stderr; event without typ falls back to MSG', async () => {
  const writeOutboxQuestion = async (stateDir, { eventId, mainId, childId, roleId, projectId, at, includeTyp = true, targetName = 'Project Alpha' }) => {
    const msg = buildMessage({
      typ: includeTyp ? 'QUESTION' : 'MSG', eventId, projectId: includeTyp ? projectId : '-',
      from: childId, target: mainId, roleId: includeTyp ? roleId : '-', name: targetName, text: 'Which port?',
    });
    const ev = {
      formatVersion: FORMAT_VERSION, eventId, ...(includeTyp ? { typ: 'QUESTION' } : {}), kind: 'slot',
      projectId: includeTyp ? projectId : '-',
      target: { sessionId: mainId, name: targetName }, header: msg.header, body: msg.body,
      createdAt: at, firstAttemptAt: at, deadlineAt: new Date(Date.parse(at) + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    };
    const oDir = path.join(stateDir, 'outbox');
    await fsp.mkdir(oDir, { recursive: true });
    await fsp.writeFile(path.join(oDir, `${eventId}.json`), JSON.stringify(ev, null, 2) + '\n', 'utf8');
    return ev;
  };

  // Text status with outbox QUESTION
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), qId = uid(30), projectId = uid(40);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const qEv = await writeOutboxQuestion(stateDir, { eventId: qId, mainId, childId, roleId, projectId, at: t0 });

    clock.t = Date.parse(t0) + 61 * MIN;
    const routes = {
      [`GET /api/v0/sessions/${mainId}/messages`]: {
        status: 200,
        json: { messages: [{ seq: 1, role: 'user', text: qEv.body }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: childId }, routes });
    assert.equal(await runCli(['status'], e.deps), EXIT.UNPROVEN);
    assert.equal(e.posts().length, 0);
    assert.deepEqual(e.out, [
      `${qId} QUESTION to "Project Alpha": PROVEN_IN_HISTORY (without processing confirmation)`,
      'no open events',
    ]);
    const saved = JSON.parse(await fsp.readFile(path.join(stateDir, 'outbox', `${qId}.json`), 'utf8'));
    assert.equal(saved.state, 'DONE');
    assert.equal(saved.endState, 'PROVEN_IN_HISTORY');
  });

  // JSON status: report line goes to stderr with QUESTION
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), qId = uid(31), projectId = uid(40);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const qEv = await writeOutboxQuestion(stateDir, { eventId: qId, mainId, childId, roleId, projectId, at: t0 });

    clock.t = Date.parse(t0) + 61 * MIN;
    const routes = {
      [`GET /api/v0/sessions/${mainId}/messages`]: {
        status: 200,
        json: { messages: [{ seq: 1, role: 'user', text: qEv.body }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: childId }, routes });
    assert.equal(await runCli(['status', '--json'], e.deps), EXIT.UNPROVEN);
    assert.equal(e.posts().length, 0);
    assert.deepEqual(e.err, [
      `${qId} QUESTION to "Project Alpha": PROVEN_IN_HISTORY (without processing confirmation)`,
    ]);
    assert.deepEqual(JSON.parse(e.out[0]), { events: [] });
  });

  // Outbox event without typ still falls back to MSG
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(10), legacyId = uid(32), projectId = uid(40);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const legacyEv = await writeOutboxQuestion(stateDir, {
      eventId: legacyId, mainId, childId, roleId, projectId, at: t0, includeTyp: false, targetName: 'Peer',
    });

    clock.t = Date.parse(t0) + 61 * MIN;
    const routes = {
      [`GET /api/v0/sessions/${mainId}/messages`]: {
        status: 200,
        json: { messages: [{ seq: 1, role: 'user', text: legacyEv.body }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: childId }, routes });
    assert.equal(await runCli(['status'], e.deps), EXIT.UNPROVEN);
    assert.deepEqual(e.out, [
      `${legacyId} MSG to "Peer": PROVEN_IN_HISTORY (without processing confirmation)`,
      'no open events',
    ]);
  });
});

const CRASH_CLOSED_DEADLINE_SCRIPT = `
import * as fsp from 'node:fs/promises';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const home = process.env.WSR_HOME;
const mainId = process.env.WSR_MAIN_ID;
const childId = process.env.WSR_CHILD_ID;
const mode = process.env.WSR_MODE;
const historyText = process.env.WSR_HISTORY_TEXT;
const nowMs = Number(process.env.WSR_NOW_MS);
let projRenames = 0;
const fs = {
  ...fsp,
  rename: async (src, dst) => {
    const isProj = String(dst).includes(path.sep + 'projects' + path.sep);
    if (isProj) {
      projRenames += 1;
      if (mode === 'before-rename-' + projRenames) process.exit(9);
    }
    const res = await fsp.rename(src, dst);
    if (isProj && mode === 'after-rename-' + projRenames) process.exit(9);
    return res;
  },
};
const fetch = async (url, init = {}) => {
  const u = new URL(url), m = (init.method || 'GET').toUpperCase();
  if (m === 'GET' && u.pathname === '/api/v0/sessions/' + childId + '/messages') {
    const json = { messages: [{ seq: 1, role: 'user', text: historyText }], pagination: { hasMore: false, nextCursor: null } };
    const raw = JSON.stringify(json);
    return { ok: true, status: 200, text: async () => raw, json: async () => json };
  }
  const raw = JSON.stringify({ error: 'unexpected ' + m + ' ' + u.pathname });
  return { ok: false, status: 500, text: async () => raw, json: async () => JSON.parse(raw) };
};
const code = await runCli(['status'], {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home },
  fs, platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId },
  fetch, now: () => new Date(nowMs),
  out: (l) => console.log(l), err: (l) => console.error(l),
});
process.exit(code);
`;

test('closed project deadline crash: before-rename leaves OPEN and next status ends once; after-rename leaves DONE and next status is no-op', { timeout: 30000 }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  for (const mode of ['before-rename-1', 'after-rename-1']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), roleId = uid(10), evId = uid(20);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

      const workEv = makeWorkEvent(proj, {
        eventId: evId, roleId, sessionId: childId, name: 'Worker', at: t0,
        attempts: [
          { k: 1, at: t0, endpoint: 'messages', class: 'accepted', status: 200, errno: null },
          { k: 2, at: '2026-05-01T12:10:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null },
          { k: 3, at: '2026-05-01T12:20:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null },
        ],
      });
      proj.status = 'CLOSED';
      proj.closedAt = '2026-05-01T12:30:00.000Z';
      proj.slots.push({
        roleId, name: 'Worker', source: { kind: 'existing', id: childId },
        sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'RELEASED', workText: 'Do task', events: [workEv],
      });
      await writeProjectFile(stateDir, proj);
      const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      const bytesBefore = await fsp.readFile(projPath);

      clock.t = Date.parse(t0) + 61 * MIN;
      const res = await spawnChildScript(CRASH_CLOSED_DEADLINE_SCRIPT, {
        WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId,
        WSR_MODE: mode, WSR_HISTORY_TEXT: workEv.body, WSR_NOW_MS: String(clock.t),
      });
      assert.equal(res.code, 9, `${mode}: stderr=${res.stderr}`);
      assert.equal(await lockExists(stateDir), false, mode);

      const historyRoutes = {
        [`GET /api/v0/sessions/${childId}/messages`]: {
          status: 200,
          json: { messages: [{ seq: 1, role: 'user', text: workEv.body }], pagination: { hasMore: false, nextCursor: null } },
        },
      };

      if (mode === 'before-rename-1') {
        assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
        const beforeEv = (await readOnlyProject(stateDir)).slots[0].events[0];
        assert.equal(beforeEv.state, 'OPEN');
        assert.equal(beforeEv.endState, null);

        const eNext = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: historyRoutes });
        assert.equal(await runCli(['status'], eNext.deps), EXIT.UNPROVEN);
        assert.equal(eNext.posts().length, 0);
        assert.equal(eNext.calls.length, 1);
        assert.deepEqual(eNext.out, [
          `${evId} WORK to "Worker": PROVEN_IN_HISTORY (without processing confirmation)`,
          'no open events',
        ]);
        const afterEv = (await readOnlyProject(stateDir)).slots[0].events[0];
        assert.equal(afterEv.state, 'DONE');
        assert.equal(afterEv.endState, 'PROVEN_IN_HISTORY');

        const bytesEnded = await fsp.readFile(projPath);
        const eDone = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: historyRoutes });
        assert.equal(await runCli(['status'], eDone.deps), EXIT.OK);
        assert.deepEqual(eDone.out, ['no open events']);
        assert.equal(eDone.calls.length, 0);
        assert.deepEqual(await fsp.readFile(projPath), bytesEnded);
      } else {
        const afterEv = (await readOnlyProject(stateDir)).slots[0].events[0];
        assert.equal(afterEv.state, 'DONE');
        assert.equal(afterEv.endState, 'PROVEN_IN_HISTORY');
        const bytesAfter = await fsp.readFile(projPath);

        const eNext = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: historyRoutes });
        assert.equal(await runCli(['status'], eNext.deps), EXIT.OK);
        assert.deepEqual(eNext.out, ['no open events']);
        assert.equal(eNext.calls.length, 0);
        assert.equal(eNext.fsMutating.length, 0);
        assert.deepEqual(await fsp.readFile(projPath), bytesAfter);
      }
    });
  }
});
