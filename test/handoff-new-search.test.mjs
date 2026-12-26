import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { readCheckAnswer } from '../workstream-router/bin/models.mjs';
import { createRest } from '../workstream-router/bin/rest.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import { makeProjectWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for child handoff — S3 (unclear start & search: G2, G3, G6, F7) and S4 (model check: G4, G5, G6).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT = 'comp-seat';
const COMP_OTHER = 'comp-other';

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-alt    Alternate model',
  '',
].join('\n');

const G6_CHECK_LINE = (to) => `successor ${to} has no role in projects on this computer; ask the user to check in the Factory app whether it has other work before archiving it`;

const headerTyp = (text) => parseHeader(String(text ?? '').split('\n')[0])?.typ ?? null;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hsearch-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const otherHome = path.join(root, 'home-other');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childHome, { recursive: true }),
    fsp.mkdir(otherHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childHome, otherHome, workDir });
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
    const rec = { method, url, path: u.pathname, query: u.search, searchParams: u.searchParams, body };
    calls.push(rec);
    if (timeline) timeline.push({ kind: 'fetch', method, path: u.pathname, query: u.search, body });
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
  fsOverrides = {}, helpText = HELP_MODELS, timeline = null, extraDeps = {},
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(stateDir, mergedOverrides, timeline);
  const recFetch = makeFakeFetch(routes, timeline);
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const hasPathKey = Object.keys(env).some((k) => (platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...(!hasPathKey ? { PATH: defaultBin } : {}), ...env },
    fetch: recFetch.fetch,
    execFile: async () => ({ stdout: helpText, stderr: '' }),
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...extraDeps,
  };
  return {
    deps, out, err, stateDir, clk,
    calls: recFetch.calls,
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
  };
}

function makeModelCheckRoutes(targetId, { answerModelId = 'model-orch', patchSpec, postSpec, getSpec } = {}) {
  let checkText = null;
  return {
    [`PATCH ${sessPath(targetId)}`]: patchSpec ?? { status: 200, json: { ok: true } },
    [`POST ${msgsPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) {
        checkText = rec.body.text;
        if (typeof postSpec === 'function') return postSpec(rec, { isCheck: true });
        return { status: 200, json: { ok: true } };
      }
      if (typeof postSpec === 'function') return postSpec(rec, { isCheck: false });
      return postSpec ?? { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(targetId)}`]: (rec) => {
      if (typeof getSpec === 'function') return getSpec(rec, { checkText });
      if (getSpec) return getSpec;
      const msgs = [];
      if (checkText) {
        msgs.push({ role: 'user', seq: 1, text: checkText });
        msgs.push({ role: 'assistant', seq: 2, modelId: answerModelId, text: 'ok' });
      }
      return { status: 200, json: { messages: msgs, pagination: { hasMore: false, nextCursor: null } } };
    },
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
          sessionId: s.id, title: s.title ?? s.id, access: 'owner', status: 'idle',
          ...(s.computerId ? { computerId: s.computerId } : {}),
        })),
        pagination: { hasMore: false, nextCursor: null },
      },
    },
    'GET /api/v0/sessions/workstreams': {
      status: 200,
      json: { sessions: [], pagination: { hasMore: false, nextCursor: null } },
    },
  };
  for (const s of sessions) {
    const sessionJson = { sessionId: s.id, status: 'idle' };
    if (s.title !== undefined) sessionJson.title = s.title;
    if (s.computerId) sessionJson.computerId = s.computerId;
    routes[`GET ${sessPath(s.id)}`] = { status: 200, json: sessionJson };
    if (s.modelAnswer) {
      Object.assign(routes, makeModelCheckRoutes(s.id, { answerModelId: s.modelAnswer }));
    } else {
      routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
      routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } };
    }
  }
  return { ...routes, ...extraRoutes };
}

async function onlyProjectFile(stateDir) {
  const pDir = path.join(stateDir, 'projects');
  const names = (await fsp.readdir(pDir)).filter((n) => n.endsWith('.json'));
  assert.equal(names.length, 1, `expected 1 project file, got ${JSON.stringify(names)}`);
  return path.join(pDir, names[0]);
}

async function deliverText(homeDir, workDir, targetSessionId, text, { routes, clock, uuidStart = 900 } = {}) {
  const msgFile = path.join(workDir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: targetSessionId }, clock, uuidStart });
  assertStateInTemp(path.dirname(homeDir), ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

function makeValidRecord(overrides = {}) {
  return {
    task: 'Finish seat work',
    status: 'Step 2 complete',
    work_state_ref: 'branch feat/work commit abc1234',
    evidence_ref: 'node --test green (42 pass)',
    next_step: 'Implement remaining check',
    ...overrides,
  };
}

async function writeRecordFile(workDir, name, objOrText) {
  const f = path.join(workDir, name);
  const raw = typeof objOrText === 'string' ? objOrText : `${JSON.stringify(objOrText, null, 2)}\n`;
  await fsp.writeFile(f, raw, 'utf8');
  return f;
}

function parsePasscodeFromOut(outLines) {
  const m = outLines.join('\n').match(/\bpasscode=(handoff-[0-9a-f]{8}-[0-9a-f]{8})\b/i);
  assert.ok(m, `expected passcode= line in stdout, got: ${JSON.stringify(outLines)}`);
  return m[1];
}

function makeDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject, hit: false };
}

async function spawnChildScript(script, envVars, { timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...envVars },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`child script timed out after ${timeout}ms; stderr=${stderr}`));
    }, timeout);
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

const reuse = reuseSetup();
async function setupActiveProject(ws, {
  mainId = uid(1), childId = uid(2),
  seatName = 'Worker', projectName = 'SearchProj',
  clock = { t: T0 }, seatHost = COMP_SEAT, orchestratorModel = 'model-orch',
} = {}) {
  const targetTime = clock.t;
  clock.t = targetTime - MIN;
  const baseRoutes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: childId, title: seatName, computerId: seatHost, modelAnswer: orchestratorModel },
  ]);

  await reuse({
    key: { mainId, childId, seatName, projectName, seatHost, orchestratorModel },
    root: ws.root,
    routes: baseRoutes,
    clock,
  }, async (routes) => {
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.root, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    const workFile = path.join(ws.workDir, 'init-work.txt');
    await fsp.writeFile(workFile, 'Initial seat task', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    const addArgs = ['team', 'add', '--existing', childId, '--model', orchestratorModel, '--text-file', workFile, '--force'];
    assertStateInTemp(ws.root, addArgs, eAdd.deps);
    assert.equal(await runCli(addArgs, eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));

    const assignPost = eAdd.posts().find((c) => c.path === msgsPath(childId) && parseHeader(c.body.text.split('\n')[0])?.typ === 'ASSIGN');
    assert.ok(assignPost, 'expected ASSIGN POST');
    const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 140 });
    assert.equal(rAssign.code, EXIT.OK, JSON.stringify(rAssign.err));
    const ackAssign = rAssign.posts().find((c) => c.path === msgsPath(mainId) && parseHeader(c.body.text.split('\n')[0])?.typ === 'ACK');
    assert.ok(ackAssign, 'expected ACK for ASSIGN');
    const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackAssign.body.text, { routes, clock, uuidStart: 160 });
    assert.equal(rMainAck.code, EXIT.OK, JSON.stringify(rMainAck.err));

    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
    await runCli(['status'], eStatus.deps);
    const workPost = eStatus.posts().find((c) => c.path === msgsPath(childId));
    assert.ok(workPost, 'expected initial WORK POST');
    const rWork = await deliverText(ws.childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: 200 });
    assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
    await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: 220 });
  });

  const mainStateDir = path.join(ws.mainHome, STATE_DIR_NAME);
  const projFile = await onlyProjectFile(mainStateDir);
  const proj = await readJson(projFile);
  const seat = proj.slots[0];
  assert.equal(seat.state, 'ACTIVE');
  assert.ok(clock.t <= targetTime, `setupActiveProject overran target clock time (${clock.t} > ${targetTime})`);
  clock.t = targetTime;
  return {
    mainId, childId, mainStateDir, projFile, proj, seat,
    slot8: seat.roleId.slice(0, 8).toLowerCase(),
    routes: baseRoutes, clock,
  };
}

async function runAsk(ws, { routes, mainId, seatName, clock, uuidStart = 300 }) {
  const eAsk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart });
  assertStateInTemp(ws.root, ['handoff', 'ask', seatName], eAsk.deps);
  const code = await runCli(['handoff', 'ask', seatName], eAsk.deps);
  return { code, ...eAsk };
}

async function confirmAsk(ws, rAsk, { routes, mainId, childId, clock, uuidStart = 305 }) {
  const askPost = rAsk.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'WORK');
  assert.ok(askPost, 'expected ask WORK POST');
  const rChild = await deliverText(ws.childHome, ws.workDir, childId, askPost.body.text, { routes, clock, uuidStart });
  assert.equal(rChild.code, EXIT.OK, JSON.stringify(rChild.err));
  const ackPost = rChild.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK');
  assert.ok(ackPost, 'expected ACK for ask WORK');
  const rMain = await deliverText(ws.mainHome, ws.workDir, mainId, ackPost.body.text, { routes, clock, uuidStart: uuidStart + 5 });
  assert.equal(rMain.code, EXIT.OK, JSON.stringify(rMain.err));
}

async function createRivalProjectWithSeat(ws, homeDir, {
  rivalMainId, targetId, rivalName = 'RivalProj', computerId = COMP_MAIN, targetHost = COMP_SEAT, clock, uuidStart = 700,
}) {
  const routes = makeSessionRoutes([
    { id: rivalMainId, title: rivalName, computerId },
    { id: targetId, title: 'RivalSeat', computerId: targetHost },
  ]);
  const eStart = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: rivalMainId }, clock, uuidStart });
  assertStateInTemp(ws.root, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  const wf = path.join(ws.workDir, `rival-work-${rivalMainId.slice(-4)}.txt`);
  await fsp.writeFile(wf, 'Rival task', 'utf8');
  const eAdd = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: rivalMainId }, clock, uuidStart: uuidStart + 10 });
  const addArgs = ['team', 'add', '--existing', targetId, '--model', 'unchanged', '--text-file', wf];
  assertStateInTemp(ws.root, addArgs, eAdd.deps);
  const code = await runCli(addArgs, eAdd.deps);
  assert.ok(code === EXIT.OK || code === EXIT.PENDING, `rival team add --existing failed (${code}): ${JSON.stringify(eAdd.err)}`);
  return { routes };
}

// ============================================================================
// S3: Unclear start and search (G2, G3, G6, F7)
// ============================================================================

test('child handoff S3a: unclear createWorkstream (timeout, 500, 201 without UUID) -> UNCLEAR exit 3 with startOpen; 400 and 403 -> DISCARDED(START_REFUSED) exit 1', { timeout: CASE_MS }, async () => {
  const unclearSpecs = [
    ['timeout', { throw: Object.assign(new Error('aborted'), { name: 'AbortError' }) }],
    ['HTTP 500', { status: 500, json: { error: 'server error' } }],
    ['HTTP 201 missing sessionId', { status: 201, json: { ok: true } }],
    ['HTTP 201 non-UUID sessionId', { status: 201, json: { sessionId: 'not-a-uuid' } }],
  ];
  for (const [label, createSpec] of unclearSpecs) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${label} ask: ${JSON.stringify(rAsk.err)}`);
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, 's3a.json', makeValidRecord());

      const routes = { ...baseRoutes, 'POST /api/v0/sessions/workstreams': createSpec };
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
      assertStateInTemp(ws.root, ['handoff', 'new', seat.name], e.deps);
      const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps);
      assert.equal(code, EXIT.PENDING, `${label}: expected exit 3, got ${code}: ${JSON.stringify(e.err)}`);

      const createCalls = e.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
      assert.equal(createCalls.length, 1, `${label}: expected exactly 1 createWorkstream`);

      const p = await readJson(projFile);
      assert.equal(p.handoffs.length, 1, `${label}: expected 1 handoff entry`);
      const h = p.handoffs[0];
      const id8 = h.handoffId.slice(0, 8);
      assert.equal(h.state, 'UNCLEAR', `${label}: stored state must be UNCLEAR`);
      assert.equal(h.startOpen, true, `${label}: startOpen must remain true`);
      assert.equal(h.to, null, `${label}: to must remain null`);
      assert.equal(h.createdAt, new Date(T0).toISOString(), `${label}: createdAt must be T0`);

      const outLines = e.out.filter(Boolean);
      assert.equal(outLines[outLines.length - 1], `handoff ${id8} state=UNCLEAR`, `${label}: last stdout line`);
      const combined = [...e.out, ...e.err].join('\n');
      assert.ok(combined.includes(`handoff ${id8}: start unclear; do not start again; after ${new Date(T0 + 10 * MIN).toISOString()}`), `${label}: unclear guidance line missing in ${combined}`);
      assert.ok(combined.includes('--replace'), `${label}: --replace hint missing`);
    });
  }

  for (const status of [400, 403]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `HTTP ${status} ask: ${JSON.stringify(rAsk.err)}`);
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, 's3a-refused.json', makeValidRecord());

      const routes = { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status, json: { error: 'refused' } } };
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
      const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps);
      assert.equal(code, EXIT.FAIL, `HTTP ${status}: expected exit 1, got ${code}: ${JSON.stringify(e.err)}`);

      const createCalls = e.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
      assert.equal(createCalls.length, 1, `HTTP ${status}: expected 1 createWorkstream`);

      const p = await readJson(projFile);
      const h = p.handoffs[0];
      const id8 = h.handoffId.slice(0, 8);
      assert.equal(h.state, 'DISCARDED', `HTTP ${status}: state must be DISCARDED`);
      assert.equal(h.reason, 'START_REFUSED', `HTTP ${status}: reason must be START_REFUSED`);
      assert.equal(h.startOpen, false, `HTTP ${status}: startOpen must be false`);
      assert.equal(h.to, null);
      assert.equal(p.slots[0].request?.passcode, kw, `HTTP ${status}: request must remain valid for hand path`);

      const outLines = e.out.filter(Boolean);
      assert.equal(outLines[outLines.length - 1], `handoff ${id8} state=DISCARDED reason=START_REFUSED`, `HTTP ${status}: last stdout line`);
      const combined = [...e.out, ...e.err].join('\n');
      assert.ok(combined.includes(`handoff ${id8}: start refused; ask the user to create a workstream on that computer, then run \`wsr handoff start `), `HTTP ${status}: hand-path line missing in ${combined}`);
      assert.ok(combined.includes('--passcode'), `HTTP ${status}: hand-path line must mention --passcode`);
    });
  }
});

const CRASH_NEW_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const { resolveStateDir } = await import(process.env.WSR_STATE_URL);

const home = process.env.WSR_HOME;
const tmpRoot = process.env.WSR_ROOT;
const mainId = process.env.WSR_MAIN_ID;
const succId = process.env.WSR_SUCC_ID;
const mode = process.env.WSR_MODE;
const markerFile = process.env.WSR_MARKER_FILE;
const argv = JSON.parse(process.env.WSR_ARGV);
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const bin = process.platform === 'win32' ? 'C:\\\\fake-bin' : '/fake-bin';
const prog = path.join(bin, process.platform === 'win32' ? 'droid.exe' : 'droid');
let seq = 500;
let createPostCount = 0;
let patchCount = 0;
const saveMarker = async () => {
  await fsp.writeFile(markerFile, JSON.stringify({ createPostCount, patchCount }), 'utf8');
};
await saveMarker();

const fs = {
  ...fsp,
  stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
  access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
  rename: async (src, dst) => {
    const isProj = String(dst).includes(path.sep + 'projects' + path.sep) && String(dst).endsWith('.json');
    let snap = null;
    if (isProj) { try { snap = JSON.parse(await fsp.readFile(src, 'utf8')); } catch {} }
    const res = await fsp.rename(src, dst);
    if (snap?.handoffs?.some((h) => h.state === 'STARTING') && mode === 'after-starting-before-post') {
      await saveMarker();
      process.exit(9);
    }
    if (snap?.handoffs?.some((h) => h.state === 'MODEL' && h.to === succId) && mode === 'after-model-write') {
      await saveMarker();
      process.exit(9);
    }
    return res;
  },
};

const fetch = async (url, init = {}) => {
  const u = new URL(url);
  const m = (init.method || 'GET').toUpperCase();
  let status = 200, json = { ok: true };
  if (m === 'POST' && u.pathname === '/api/v0/sessions/workstreams') {
    createPostCount += 1;
    await saveMarker();
    if (mode === 'after-post-before-result') process.exit(9);
    status = 201;
    json = { sessionId: succId, computerId: 'comp-seat' };
  } else if (m === 'PATCH' && u.pathname === '/api/v0/sessions/' + succId) {
    patchCount += 1;
    await saveMarker();
  } else if (m === 'GET' && u.pathname === '/api/v0/sessions/workstreams') {
    json = { sessions: [], pagination: { hasMore: false, nextCursor: null } };
  }
  const raw = JSON.stringify(json);
  return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => json };
};

const clk = { t: Date.parse('2026-06-01T12:00:00.000Z') };
const deps = {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
  fs, platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId, PATH: bin },
  fetch, execFile: async () => ({ stdout: 'Available Models:\\n  model-orch\\n', stderr: '' }),
  sleep: async (ms) => { clk.t += ms; },
  now: () => new Date(clk.t),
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
const code = await runCli(argv, deps);
await saveMarker();
process.exit(code);
`;

test('child handoff S3b: child process exit after STARTING write before POST -> 0 POST; after POST before result -> 1 POST; both leave STARTING with startOpen', { timeout: CASE_MS }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;
  const succId = uid(40);

  for (const [mode, expectedPosts] of [['after-starting-before-post', 0], ['after-post-before-result', 1]]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${mode} ask: ${JSON.stringify(rAsk.err)}`);
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, `s3b-${mode}.json`, makeValidRecord());
      const markerFile = path.join(ws.workDir, `marker-${mode}.json`);

      const res = await spawnChildScript(CRASH_NEW_SCRIPT, {
        WSR_CLI_URL: cliUrl,
        WSR_STATE_URL: stateUrl,
        WSR_HOME: ws.mainHome,
        WSR_ROOT: ws.root,
        WSR_MAIN_ID: mainId,
        WSR_SUCC_ID: succId,
        WSR_MODE: mode,
        WSR_MARKER_FILE: markerFile,
        WSR_ARGV: JSON.stringify(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw]),
      });
      assert.equal(res.code, 9, `${mode}: child must exit at process.exit(9), got ${res.code}; stderr=${res.stderr}`);
      const marker = await readJson(markerFile);
      assert.equal(marker.createPostCount, expectedPosts, `${mode}: createWorkstream POST count`);

      const p = await readJson(projFile);
      assert.equal(p.handoffs.length, 1, `${mode}: expected 1 handoff entry`);
      assert.equal(p.handoffs[0].state, 'STARTING', `${mode}: state must remain STARTING`);
      assert.equal(p.handoffs[0].startOpen, true, `${mode}: startOpen must remain true`);
      assert.equal(p.handoffs[0].to, null, `${mode}: to must remain null`);
    });
  }
});

test('child handoff S3c: lock race — call B handoff new --replace makes 0 listWorkstreams while call A holds lock in STARTING, then takes over A session (catches M8)', { skip: !OS_LOCK && 'needs an OS lock', timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const aSuccId = uid(41);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, mainStateDir, projFile, seat, mainId, slot8 } = ctx;

    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3c.json', makeValidRecord());

    const aInPost = makeDeferred();
    const releaseA = makeDeferred();
    let serverCreatedTitle = null;

    const routesA = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': async (rec) => {
        serverCreatedTitle = rec.body.title;
        aInPost.hit = true;
        aInPost.resolve();
        await releaseA.promise;
        return { status: 500, json: { error: 'lost response after create' } };
      },
    };
    const eA = makeEnv(ws.mainHome, { routes: routesA, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assertStateInTemp(ws.root, ['handoff', 'new', seat.name], eA.deps);
    const pA = runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);

    await Promise.race([aInPost.promise, pA]);
    if (!aInPost.hit) {
      const codeA = await pA;
      assert.fail(`Call A exited (${codeA}) before holding lock at createWorkstream POST: ${JSON.stringify(eA.err)}`);
    }

    // Verify STARTING was written before POST while A holds the lock
    const snapDuringA = await readJson(projFile);
    assert.equal(snapDuringA.handoffs[0]?.state, 'STARTING');
    const handoffIdA = snapDuringA.handoffs[0].handoffId;

    const locksPath = path.join(mainStateDir, 'locks');
    const bAtLock = makeDeferred();
    let listCallsWhileAHoldsLock = 0;
    let aReleased = false;
    const routesB = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': () => {
        if (!aReleased) listCallsWhileAHoldsLock += 1;
        return {
          status: 200,
          json: {
            sessions: [{ sessionId: aSuccId, title: serverCreatedTitle, computerId: COMP_SEAT }],
            pagination: { hasMore: false, nextCursor: null },
          },
        };
      },
      ...makeModelCheckRoutes(aSuccId, { answerModelId: 'model-orch' }),
    };
    const eB = makeEnv(ws.mainHome, {
      routes: routesB, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360,
      extraDeps: { lockPollMs: 15 },
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!bAtLock.hit && normPath(p) === normPath(locksPath)) {
            bAtLock.hit = true;
            bAtLock.resolve();
          }
          return orig(p, ...rest);
        },
      },
    });
    let bSettled = false;
    const pB = runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eB.deps)
      .finally(() => { bSettled = true; });

    await Promise.race([bAtLock.promise, pB]);
    await realSleep(80);
    assert.equal(listCallsWhileAHoldsLock, 0, 'Call B must make 0 listWorkstreams while Call A holds lock (M8)');
    assert.equal(bSettled, false, 'Call B must wait on the project lock while Call A holds it');

    aReleased = true;
    releaseA.resolve();
    const [codeA, codeB] = await Promise.all([pA, pB]);
    assert.equal(codeA, EXIT.PENDING, `Call A expected exit 3 (UNCLEAR), got ${codeA}: ${JSON.stringify(eA.err)}`);
    assert.equal(codeB, EXIT.PENDING, `Call B expected exit 3 (OFFER), got ${codeB}: ${JSON.stringify(eB.err)}`);

    assert.equal(listCallsWhileAHoldsLock, 0, 'Call B must not have searched before lock acquisition (M8)');
    const bCreates = eB.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
    assert.equal(bCreates.length, 0, 'Call B must make 0 createWorkstream calls after taking over A session');
    assert.ok(eB.calls.some((c) => c.method === 'GET' && c.path === '/api/v0/sessions/workstreams'), 'Call B must search after acquiring lock');
    assert.ok(eB.patches().some((c) => c.path === sessPath(aSuccId)), 'Call B must PATCH A session');
    assert.ok(eB.posts().some((c) => c.path === msgsPath(aSuccId) && headerTyp(c.body?.text) === 'CHECK'), 'Call B must CHECK A session');
    const handoffPost = eB.posts().find((c) => c.path === msgsPath(aSuccId) && headerTyp(c.body?.text) === 'HANDOFF');
    assert.ok(handoffPost, 'Call B must send HANDOFF to A session');

    const pFinal = await readJson(projFile);
    assert.equal(pFinal.handoffs.length, 1);
    assert.equal(pFinal.handoffs[0].handoffId, handoffIdA);
    assert.equal(pFinal.handoffs[0].seq, 1);
    assert.equal(pFinal.handoffs[0].to, aSuccId);
    assert.equal(pFinal.handoffs[0].state, 'OFFER');
    assert.equal(pFinal.handoffs[0].startOpen, false);
    assert.equal(serverCreatedTitle, `${seat.name} [wsr:${slot8}/1]`);
  });
});

test('child handoff S3d: --replace search — 1 hit take-over, 2 hits AMBIGUOUS_START, incomplete list (500, missing cursor, >10 pages), empty after 10 min -> seq 2', { timeout: CASE_MS }, async () => {
  // 1) Exactly 1 hit -> take-over with same handoffId and seq 1
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(42);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3d-1.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const h1 = (await readJson(projFile)).handoffs[0];
    const id8 = h1.handoffId.slice(0, 8);

    const timeline = [];
    const routesTake = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
      },
      ...makeModelCheckRoutes(hitId, { answerModelId: 'model-orch' }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routesTake, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350, timeline });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
    assert.equal(code2, EXIT.PENDING, JSON.stringify(e2.err));
    assert.equal(e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0, 'take-over must make 0 createWorkstream');

    const idxPatch = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'PATCH' && t.path === sessPath(hitId));
    const idxCheck = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(hitId) && String(t.body?.text ?? '').startsWith('[wsr/1 CHECK '));
    const idxHandoff = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(hitId) && String(t.body?.text ?? '').startsWith('[wsr/1 HANDOFF '));
    assert.ok(idxPatch >= 0 && idxPatch < idxCheck && idxCheck < idxHandoff, `expected PATCH -> CHECK -> HANDOFF order, got ${idxPatch},${idxCheck},${idxHandoff}`);

    const combined = [...e2.out, ...e2.err].join('\n');
    assert.ok(combined.includes(`handoff ${id8}: found started session ${hitId}; checking its model`), `missing takeover line in ${combined}`);
    const outLines = e2.out.filter(Boolean);
    assert.equal(outLines[outLines.length - 1], `handoff ${id8} state=OFFER`);

    const p2 = await readJson(projFile);
    assert.equal(p2.handoffs.length, 1);
    assert.equal(p2.handoffs[0].handoffId, h1.handoffId);
    assert.equal(p2.handoffs[0].seq, 1);
    assert.equal(p2.handoffs[0].to, hitId);
    assert.equal(p2.handoffs[0].toHost, COMP_SEAT);
    assert.equal(p2.handoffs[0].startOpen, false);
    assert.equal(p2.handoffs[0].state, 'OFFER');
  });

  // 2) Two hits -> AMBIGUOUS_START (7), 0 POST, entry unchanged
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hit1 = uid(43), hit2 = uid(44);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3d-2.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const rawBefore = await fsp.readFile(projFile);

    const routesTwo = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [
            { sessionId: hit1, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT },
            { sessionId: hit2, title: `${seat.name} copy [wsr:${slot8}/1]`, computerId: COMP_SEAT },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };
    const e2 = makeEnv(ws.mainHome, { routes: routesTwo, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
    assert.equal(code2, EXIT.REJECTED, `expected exit 7, got ${code2}: ${JSON.stringify(e2.err)}`);
    assert.match(e2.err.join('\n'), /^AMBIGUOUS_START:/m);
    const combined = [...e2.out, ...e2.err].join('\n');
    assert.ok(combined.includes(`session=${hit1} title=`), `expected session=${hit1} line`);
    assert.ok(combined.includes(`session=${hit2} title=`), `expected session=${hit2} line`);
    assert.ok(combined.includes('ask the user to archive all but one of these sessions, then run this command again'));
    assert.equal(e2.posts().length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 3) Incomplete list (500, hasMore without cursor, >10 pages) -> exit 3, 0 createWorkstream, byte-identical
  const incompleteCases = [
    ['HTTP 500 error', () => ({ status: 500, json: { error: 'down' } })],
    ['hasMore without cursor', () => ({ status: 200, json: { sessions: [], pagination: { hasMore: true, nextCursor: null } } })],
    ['more than 10 pages', (() => {
      let n = 0;
      return () => { n += 1; return { status: 200, json: { sessions: [], pagination: { hasMore: true, nextCursor: `cur-${n}` } } }; };
    })()],
  ];
  for (const [label, listHandler] of incompleteCases) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId, childId } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${label} ask: ${JSON.stringify(rAsk.err)}`);
      await confirmAsk(ws, rAsk, { routes: baseRoutes, mainId, childId, clock });
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, 's3d-inc.json', makeValidRecord());

      const e1 = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
      });
      assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
      clock.t = T0 + 11 * MIN;
      const rawBefore = await fsp.readFile(projFile);

      const e2 = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'GET /api/v0/sessions/workstreams': listHandler },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350,
      });
      const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
      assert.equal(code2, EXIT.PENDING, `${label}: expected exit 3, got ${code2}: ${JSON.stringify(e2.err)}`);
      assert.match([...e2.out, ...e2.err].join('\n'), /UNCLEAR/);
      assert.equal(e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0, `${label}: 0 createWorkstream`);
      assert.equal(e2.calls.filter((c) => c.method === 'GET' && c.path === '/api/v0/sessions/workstreams').length <= 10, true, `${label}: at most 10 pages`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must be byte-identical`);
    });
  }

  // 4) Completely empty after 10-min wait -> old DISCARDED(REPLACED) without startOpen, new seq 2 with marker /2, 1 createWorkstream
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succ2Id = uid(45);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3d-empty.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    clock.t = T0 + 11 * MIN;
    const routes2 = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2Id, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succ2Id, { answerModelId: 'model-orch' }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routes2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
    assert.equal(code2, EXIT.PENDING, JSON.stringify(e2.err));

    const creates = e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
    assert.equal(creates.length, 1);
    assert.equal(creates[0].body.title, `${seat.name} [wsr:${slot8}/2]`);

    const p2 = await readJson(projFile);
    assert.equal(p2.handoffs.length, 2);
    assert.equal(p2.handoffs[0].state, 'DISCARDED');
    assert.equal(p2.handoffs[0].reason, 'REPLACED');
    assert.equal(p2.handoffs[0].startOpen, false);
    assert.equal(p2.handoffs[1].seq, 2);
    assert.equal(p2.handoffs[1].to, succ2Id);
    assert.equal(p2.handoffs[1].state, 'OFFER');
  });
});

test('child handoff S3e: abort in UNCLEAR then handoff new without --replace searches first — hit, empty after wait, incomplete (catches M10)', { timeout: CASE_MS }, async () => {
  // 1) Hit found -> G6 line, to set on old entry, then 1 new start
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hit1 = uid(46), succ2 = uid(47);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3e-hit.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK, JSON.stringify(eAb.err));
    assert.equal((await readJson(projFile)).handoffs[0].startOpen, true);

    const timeline = [];
    const routesNext = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: hit1, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
      },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succ2, { answerModelId: 'model-orch' }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routesNext, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360, timeline });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e2.deps);
    assert.equal(code2, EXIT.PENDING, JSON.stringify(e2.err));

    const idxList = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'GET' && t.path === '/api/v0/sessions/workstreams');
    const idxCreate = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === '/api/v0/sessions/workstreams');
    assert.ok(idxList >= 0 && idxList < idxCreate, 'must search before starting new session (M10)');
    assert.equal(e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 1);

    const combined = [...e2.out, ...e2.err].join('\n');
    assert.ok(combined.includes(G6_CHECK_LINE(hit1)), `expected G6 check line for ${hit1} in ${combined}`);
    assert.equal(combined.includes('ask the user to archive it'), false);

    const p2 = await readJson(projFile);
    assert.equal(p2.handoffs[0].to, hit1);
    assert.equal(p2.handoffs[0].startOpen, false);
    assert.equal(p2.handoffs[0].reason, 'ABORTED');
    assert.equal(p2.handoffs[1].seq, 2);
    assert.equal(p2.handoffs[1].to, succ2);
  });

  // 2) Empty after wait -> startOpen cleared, 1 new start
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succ2 = uid(48);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3e-empty.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    clock.t = T0 + 11 * MIN;
    const timeline = [];
    const routesNext = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succ2, { answerModelId: 'model-orch' }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routesNext, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360, timeline });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e2.deps), EXIT.PENDING, JSON.stringify(e2.err));

    const idxList = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'GET' && t.path === '/api/v0/sessions/workstreams');
    const idxCreate = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === '/api/v0/sessions/workstreams');
    assert.ok(idxList >= 0 && idxList < idxCreate, 'empty search must run before new start (M10)');
    const p2 = await readJson(projFile);
    assert.equal(p2.handoffs[0].startOpen, false);
    assert.equal(p2.handoffs[0].to, null);
    assert.equal(p2.handoffs[1].seq, 2);
  });

  // 3) Incomplete -> exit 3, 0 POST, byte-identical
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, childId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    await confirmAsk(ws, rAsk, { routes: baseRoutes, mainId, childId, clock });
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3e-inc.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    clock.t = T0 + 11 * MIN;
    const rawBefore = await fsp.readFile(projFile);
    const e2 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'GET /api/v0/sessions/workstreams': { status: 500, json: { error: 'down' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360,
    });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e2.deps);
    assert.equal(code2, EXIT.PENDING, `expected exit 3, got ${code2}: ${JSON.stringify(e2.err)}`);
    assert.equal(e2.posts().length, 0, 'incomplete search must make 0 POST (M10)');
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});

test('child handoff S3f: taken-over successor rejects model -> DISCARDED(MODEL), G6 line, and L1 list shows it', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(49);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3f.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const id8 = (await readJson(projFile)).handoffs[0].handoffId.slice(0, 8);

    const routesBadModel = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
      },
      ...makeModelCheckRoutes(hitId, { answerModelId: 'model-wrong' }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routesBadModel, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
    assert.equal(code2, EXIT.FAIL, `expected exit 1, got ${code2}: ${JSON.stringify(e2.err)}`);

    const outLines = e2.out.filter(Boolean);
    assert.equal(outLines[outLines.length - 1], `handoff ${id8} state=DISCARDED reason=MODEL`);
    const combined = [...e2.out, ...e2.err].join('\n');
    assert.ok(combined.includes(G6_CHECK_LINE(hitId)), `expected G6 check line in ${combined}`);
    assert.equal(combined.includes('ask the user to archive it'), false);

    const eList = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
    assert.equal(await runCli(['handoff'], eList.deps), EXIT.OK, JSON.stringify(eList.err));
    const listOut = eList.out.join('\n');
    assert.ok(
      listOut.includes(`handoff ${id8} DISCARDED reason=MODEL seat=${slot8} to=${hitId}`) && listOut.includes(`marker=[wsr:${slot8}/1]`),
      `expected L1 line for rejected taken-over handoff in:\n${listOut}`,
    );
  });
});

test('child handoff S3g: hit check (R2-09) — occupied hit (main, seat, rival project), 2 hits on discarded entry, bad sessionId/computerId, occupied between G3 and PATCH', { timeout: CASE_MS }, async () => {
  // 1) Hit is main, current seat holder, or member of another project on this computer
  for (const kind of ['main', 'seat', 'rival']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const rivalMainId = uid(60), rivalTargetId = uid(61), freshSucc = uid(62);
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId, childId, slot8 } = ctx;
      let hitId = kind === 'main' ? mainId : (kind === 'seat' ? childId : rivalTargetId);
      let expectedProjName = kind === 'rival' ? 'RivalProj' : 'SearchProj';
      if (kind === 'rival') {
        await createRivalProjectWithSeat(ws, ws.mainHome, { rivalMainId, targetId: rivalTargetId, rivalName: 'RivalProj', clock, uuidStart: 700 });
      }

      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${kind} ask: ${JSON.stringify(rAsk.err)}`);
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, `s3g-${kind}.json`, makeValidRecord());

      const e1 = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
      });
      assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

      const routesHit = {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': {
          status: 200,
          json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
        },
      };
      const e2 = makeEnv(ws.mainHome, { routes: routesHit, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
      const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
      assert.equal(code2, EXIT.REJECTED, `${kind}: expected exit 7, got ${code2}: ${JSON.stringify(e2.err)}`);
      assert.match(e2.err.join('\n'), /^OCCUPIED:/m, `${kind}: expected OCCUPIED on stderr`);
      const combined = [...e2.out, ...e2.err].join('\n');
      assert.ok(combined.includes(`session=${hitId} project="${expectedProjName}"`), `${kind}: expected occupation details in ${combined}`);
      assert.equal(combined.includes('has no role'), false, `${kind}: must never print 'has no role'`);
      assert.equal(combined.includes('ask the user to archive it'), false, `${kind}: must never print archive instruction`);
      assert.equal(e2.patches().length, 0, `${kind}: 0 PATCH`);
      assert.equal(e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0, `${kind}: 0 createWorkstream`);

      const pMid = await readJson(projFile);
      assert.equal(pMid.handoffs[0].state, 'DISCARDED');
      assert.equal(pMid.handoffs[0].reason, 'INELIGIBLE');
      assert.equal(pMid.handoffs[0].to, hitId);
      assert.equal(pMid.handoffs[0].startOpen, false);

      // Next handoff new (without --replace) starts cleanly once
      const routesFresh = {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: freshSucc, computerId: COMP_SEAT } },
        ...makeModelCheckRoutes(freshSucc, { answerModelId: 'model-orch' }),
      };
      const e3 = makeEnv(ws.mainHome, { routes: routesFresh, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
      const code3 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e3.deps);
      assert.equal(code3, EXIT.PENDING, `${kind} next start: ${JSON.stringify(e3.err)}`);
      assert.equal(e3.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 1);
    });
  }

  // 2) Two hits for a discarded entry -> AMBIGUOUS_START (7), 0 POST
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hit1 = uid(63), hit2 = uid(64);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3g-2hits.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);
    const rawBefore = await fsp.readFile(projFile);

    const routesTwo = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [
            { sessionId: hit1, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT },
            { sessionId: hit2, title: `${seat.name} b [wsr:${slot8}/1]`, computerId: COMP_SEAT },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };
    const e2 = makeEnv(ws.mainHome, { routes: routesTwo, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e2.deps);
    assert.equal(code2, EXIT.REJECTED);
    assert.match(e2.err.join('\n'), /^AMBIGUOUS_START:/m);
    assert.equal(e2.posts().length, 0);
    assert.equal([...e2.out, ...e2.err].join('\n').includes('has no role'), false);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 3) Bad row: non-empty non-UUID sessionId, or hit with different computerId -> exit 3, nothing written
  for (const [label, badRow] of [
    ['non-UUID sessionId', (slot8) => ({ sessionId: 'not-a-valid-uuid', title: `Worker [wsr:${slot8}/1]`, computerId: COMP_SEAT })],
    ['different computerId', (slot8) => ({ sessionId: uid(65), title: `Worker [wsr:${slot8}/1]`, computerId: COMP_OTHER })],
  ]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${label} ask: ${JSON.stringify(rAsk.err)}`);
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, 's3g-bad.json', makeValidRecord());

      const e1 = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
      });
      assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
      const rawBefore = await fsp.readFile(projFile);

      const e2 = makeEnv(ws.mainHome, {
        routes: {
          ...baseRoutes,
          'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [badRow(slot8)], pagination: { hasMore: false, nextCursor: null } } },
        },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350,
      });
      const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
      assert.equal(code2, EXIT.PENDING, `${label}: expected exit 3, got ${code2}: ${JSON.stringify(e2.err)}`);
      assert.equal(e2.posts().length, 0);
      assert.equal([...e2.out, ...e2.err].join('\n').includes('has no role'), false);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: nothing written`);
    });
  }

  // 4) Hit becomes occupied between G3 and PATCH via real team add --existing in rival project on this computer
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(66), rivalMainId = uid(67);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, mainStateDir, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3g-race.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    const locksPath = path.join(mainStateDir, 'locks');
    let searchDone = false;
    let occupiedInjected = false;
    const routesTake = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': () => {
        searchDone = true;
        return {
          status: 200,
          json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
        };
      },
      ...makeModelCheckRoutes(hitId, { answerModelId: 'model-orch' }),
    };
    const e2 = makeEnv(ws.mainHome, {
      routes: routesTake, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          // After G3 completes (searchDone && lock released), before PATCH acquires lock: occupy hitId in rival project
          if (searchDone && !occupiedInjected && normPath(p) === normPath(locksPath)) {
            occupiedInjected = true;
            await createRivalProjectWithSeat(ws, ws.mainHome, {
              rivalMainId, targetId: hitId, rivalName: 'RivalRace', clock, uuidStart: 750,
            });
          }
          return orig(p, ...rest);
        },
      },
    });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
    assert.equal(occupiedInjected, true, 'breakpoint between G3 and PATCH must have fired');
    assert.equal(code2, EXIT.REJECTED, `expected exit 7 OCCUPIED, got ${code2}: ${JSON.stringify(e2.err)}`);
    assert.match(e2.err.join('\n'), /^OCCUPIED:/m);
    assert.equal(e2.patches().length, 0, 'must make 0 PATCH after hit becomes occupied');
    const combined = [...e2.out, ...e2.err].join('\n');
    assert.equal(combined.includes('has no role'), false);
    assert.equal(combined.includes('ask the user to archive it'), false);
    const p2 = await readJson(projFile);
    assert.equal(p2.handoffs[0].state, 'DISCARDED');
    assert.equal(p2.handoffs[0].reason, 'INELIGIBLE');
  });
});

test('child handoff S3h: G6 wording (R3-02) — discarded occupied hit vs unoccupied hit (abort, MODEL) vs occupied on another computer (catches M2)', { timeout: CASE_MS }, async () => {
  // 1) Discarded entry whose only hit is occupied on THIS computer -> to set, only occupation line
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(68), rivalMainId = uid(69), succ2 = uid(70);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    await createRivalProjectWithSeat(ws, ws.mainHome, { rivalMainId, targetId: hitId, rivalName: 'RivalLocal', clock, uuidStart: 700 });

    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3h-occ.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    const routes2 = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
      },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succ2, { answerModelId: 'model-orch' }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routes2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e2.deps), EXIT.PENDING, JSON.stringify(e2.err));

    const combined = [...e2.out, ...e2.err].join('\n');
    assert.ok(combined.includes(`successor ${hitId} is in use: project="RivalLocal"`), `expected occupation line in ${combined}`);
    assert.equal(combined.includes('has no role'), false, 'occupied hit must never print has no role');
    assert.equal(combined.includes('ask the user to archive it'), false);
    const p2 = await readJson(projFile);
    assert.equal(p2.handoffs[0].to, hitId);
    assert.equal(p2.handoffs[0].startOpen, false);
  });

  // 2) Unoccupied hit after abort AND after DISCARDED(MODEL) -> exact G6 check line, never 'ask the user to archive it' (catches M2)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(71), succ2 = uid(72);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3h-unocc.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    // Search finds hitId (unoccupied) for aborted /1, then starts /2 which fails PATCH -> DISCARDED(MODEL)
    const routes2 = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
      },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succ2, { patchSpec: { status: 500, json: { error: 'patch fail' } } }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routes2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e2.deps), EXIT.FAIL, JSON.stringify(e2.err));

    const combined = [...e2.out, ...e2.err].join('\n');
    assert.ok(combined.includes(G6_CHECK_LINE(hitId)), `missing exact G6 check line for aborted hit (M2) in:\n${combined}`);
    assert.ok(combined.includes(G6_CHECK_LINE(succ2)), `missing exact G6 check line for DISCARDED(MODEL) (M2) in:\n${combined}`);
    assert.equal(combined.includes('ask the user to archive it'), false, 'G6 must NEVER say ask the user to archive it (M2)');
  });

  // 3) Hit occupied in a project on ANOTHER computer (invisible here) -> exact G6 check line, never 'ask the user to archive it' (catches M2)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(73), otherMainId = uid(74), succ2 = uid(75);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId, slot8 } = ctx;
    // Register hitId in a project inside ws.otherHome (simulating another computer, invisible to ws.mainHome)
    await createRivalProjectWithSeat(ws, ws.otherHome, {
      rivalMainId: otherMainId, targetId: hitId, rivalName: 'RemoteProj', computerId: COMP_OTHER, targetHost: COMP_SEAT, clock, uuidStart: 700,
    });

    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3h-other.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    const routes2 = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
      },
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succ2, { answerModelId: 'model-orch' }),
    };
    const e2 = makeEnv(ws.mainHome, { routes: routes2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e2.deps), EXIT.PENDING, JSON.stringify(e2.err));

    const combined = [...e2.out, ...e2.err].join('\n');
    assert.ok(combined.includes(G6_CHECK_LINE(hitId)), `remote-occupied hit must get G6 check request (M2) in:\n${combined}`);
    assert.equal(combined.includes('ask the user to archive it'), false, 'G6 must NEVER say ask the user to archive it (M2)');
  });
});

test('child handoff S3i: search budget 20s (R2-08) stops pagination and frees lock; two startOpen entries (/1, /2) on same host share 1 pass', { timeout: CASE_MS }, async () => {
  // 1) Pages taking 15s each -> after 20s no new page, exit 3, nothing written, lock free afterwards
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, childId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    await confirmAsk(ws, rAsk, { routes: baseRoutes, mainId, childId, clock });
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3i-budget.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    clock.t = T0 + 11 * MIN;
    const rawBefore = await fsp.readFile(projFile);
    let pageCalls = 0;
    const e2 = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': () => {
          pageCalls += 1;
          clock.t += 15000;
          return { status: 200, json: { sessions: [], pagination: { hasMore: true, nextCursor: `p${pageCalls + 1}` } } };
        },
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350,
    });
    const code2 = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps);
    assert.equal(code2, EXIT.PENDING, `expected exit 3, got ${code2}: ${JSON.stringify(e2.err)}`);
    assert.equal(pageCalls, 2, `with 15s/page and 20s budget, expected exactly 2 pages, got ${pageCalls}`);
    assert.equal(e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);

    // Lock must be free afterwards
    const eSt = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 390 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK, `lock must be free after budget stop: ${JSON.stringify(eSt.err)}`);
  });

  // 2) Two entries needing search (/1 and /2) on the same computer -> 1 pagination pass; if incomplete, both stay unchanged and 0 POST
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succ3 = uid(76);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, childId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    await confirmAsk(ws, rAsk, { routes: baseRoutes, mainId, childId, clock });
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3i-two.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    // Hand-written second startOpen entry (/2) on the same startHost (no single flow produces two concurrent startOpen entries for one role)
    const pDual = await readJson(projFile);
    const h1 = pDual.handoffs[0];
    pDual.slots[0].handoffSeq = 2;
    pDual.handoffs.push({
      ...h1,
      handoffId: uid(77),
      seq: 2,
      state: 'UNCLEAR',
      reason: null,
      startOpen: true,
      to: null,
      toHost: null,
      createdAt: new Date(T0).toISOString(),
    });
    await writeJson(projFile, pDual);
    clock.t = T0 + 11 * MIN;

    // 2a) Incomplete pass (page 2 fails 500) -> both entries unchanged, 0 createWorkstream
    const rawBefore = await fsp.readFile(projFile);
    let incPage = 0;
    const eInc = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': () => {
          incPage += 1;
          if (incPage === 1) return { status: 200, json: { sessions: [], pagination: { hasMore: true, nextCursor: 'c2' } } };
          return { status: 500, json: { error: 'page 2 failed' } };
        },
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eInc.deps), EXIT.PENDING);
    assert.equal(incPage, 2, 'incomplete pass must not run a second pass for /2');
    assert.equal(eInc.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);

    // 2b) Complete 2-page empty pass -> exactly 1 pass (2 GETs total, not 4), clears both and starts /3
    let okPage = 0;
    const eOk = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': () => {
          okPage += 1;
          if (okPage === 1) return { status: 200, json: { sessions: [], pagination: { hasMore: true, nextCursor: 'c2' } } };
          return { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } };
        },
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ3, computerId: COMP_SEAT } },
        ...makeModelCheckRoutes(succ3, { answerModelId: 'model-orch' }),
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eOk.deps), EXIT.PENDING, JSON.stringify(eOk.err));
    assert.equal(okPage, 2, `expected 1 pass (2 page GETs) for both /1 and /2 on same host, got ${okPage}`);
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.handoffs[0].startOpen, false);
    assert.equal(pAfter.handoffs[1].startOpen, false);
    assert.equal(pAfter.handoffs[1].reason, 'REPLACED');
    assert.equal(pAfter.handoffs[2].seq, 3);
  });
});

test('child handoff S3j: 10-minute wait from STARTING createdAt (F7) and 9:59 -> 10:01 threshold (catches M9)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(78), succ2 = uid(79);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3j.json', makeValidRecord());

    // Slow POST advances clock by 20s before failing 500 -> createdAt MUST be T0 (from STARTING write before POST)
    const e1 = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': () => {
          clock.t += 20000;
          return { status: 500, json: { error: 'slow fail' } };
        },
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
    const h1 = (await readJson(projFile)).handoffs[0];
    const id8 = h1.handoffId.slice(0, 8);
    assert.equal(h1.createdAt, new Date(T0).toISOString(), 'createdAt must come from STARTING write before POST');
    const rawUnclear = await fsp.readFile(projFile);

    // 1) Empty search at T0 + 5 min -> SEARCH_TOO_EARLY (3), 0 POST, nothing written
    clock.t = T0 + 5 * MIN;
    const eEarly = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340,
    });
    const codeEarly = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eEarly.deps);
    assert.equal(codeEarly, EXIT.PENDING, `early empty search expected exit 3, got ${codeEarly}`);
    const earlyCombined = [...eEarly.out, ...eEarly.err].join('\n');
    assert.match(earlyCombined, /SEARCH_TOO_EARLY/);
    assert.ok(earlyCombined.includes(`handoff ${id8}: the earlier start may still appear; run this command again after ${new Date(T0 + 10 * MIN).toISOString()}`));
    assert.equal(eEarly.posts().length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawUnclear);

    // 2) Threshold (catches M9): search starts at createdAt + 9:59, takes 2s -> finishes empty at +10:01 -> STILL SEARCH_TOO_EARLY!
    clock.t = T0 + 10 * MIN - 1000;
    const eThresh = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': () => {
          clock.t += 2000;
          return { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } };
        },
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360,
    });
    const codeThresh = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eThresh.deps);
    assert.equal(codeThresh, EXIT.PENDING, `9:59->10:01 threshold must exit 3 SEARCH_TOO_EARLY (M9), got ${codeThresh}`);
    assert.match([...eThresh.out, ...eThresh.err].join('\n'), /SEARCH_TOO_EARLY/, '9:59->10:01 must report SEARCH_TOO_EARLY (M9)');
    assert.equal(eThresh.posts().length, 0, '9:59->10:01 must make 0 POST (M9)');
    assert.deepEqual(await fsp.readFile(projFile), rawUnclear, '9:59->10:01 must write nothing and keep startOpen (M9)');

    // 3) Empty search at exact createdAt + 10:00 (only +9:40 after the UNCLEAR write!) -> starts /2
    clock.t = T0 + 10 * MIN;
    const eReady = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2, computerId: COMP_SEAT } },
        ...makeModelCheckRoutes(succ2, { answerModelId: 'model-orch' }),
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eReady.deps), EXIT.PENDING, JSON.stringify(eReady.err));
    assert.equal(eReady.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 1);
    const pReady = await readJson(projFile);
    assert.equal(pReady.handoffs[0].reason, 'REPLACED');
    assert.equal(pReady.handoffs[1].seq, 2);
  });

  // 4) Search WITH a hit before createdAt + 10 min -> take-over succeeds!
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(80);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's3j-hit.json', makeValidRecord());

    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    clock.t = T0 + 2 * MIN;
    const eHit = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': {
          status: 200,
          json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
        },
        ...makeModelCheckRoutes(hitId, { answerModelId: 'model-orch' }),
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eHit.deps), EXIT.PENDING, JSON.stringify(eHit.err));
    assert.equal(eHit.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0);
    const p = await readJson(projFile);
    assert.equal(p.handoffs[0].to, hitId);
    assert.equal(p.handoffs[0].state, 'OFFER');
  });
});

// ============================================================================
// S4: Model check (G4, G5, G6)
// ============================================================================

test('child handoff S4a: PATCH error and missing CHECK answer -> DISCARDED(MODEL), exit 1, hint naming to + G6 line, 0 HANDOFF', { timeout: CASE_MS }, async () => {
  const cases = [
    ['PATCH 500', (succId) => makeModelCheckRoutes(succId, { patchSpec: { status: 500, json: { error: 'patch err' } } })],
    ['missing CHECK answer', (succId) => makeModelCheckRoutes(succId, {
      getSpec: (_rec, { checkText }) => ({
        status: 200,
        json: { messages: checkText ? [{ role: 'user', seq: 1, text: checkText }] : [], pagination: { hasMore: false, nextCursor: null } },
      }),
    })],
  ];
  for (const [label, mkRoutes] of cases) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(81);
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${label} ask: ${JSON.stringify(rAsk.err)}`);
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, 's4a.json', makeValidRecord());

      const routes = {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
        ...mkRoutes(succId),
      };
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
      const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps);
      assert.equal(code, EXIT.FAIL, `${label}: expected exit 1, got ${code}: ${JSON.stringify(e.err)}`);

      const p = await readJson(projFile);
      const h = p.handoffs[0];
      const id8 = h.handoffId.slice(0, 8);
      assert.equal(h.state, 'DISCARDED', `${label}: state must be DISCARDED`);
      assert.equal(h.reason, 'MODEL', `${label}: reason must be MODEL`);
      assert.equal(h.to, succId);

      const handoffPosts = e.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF');
      assert.equal(handoffPosts.length, 0, `${label}: must send 0 HANDOFF`);
      const outLines = e.out.filter(Boolean);
      assert.equal(outLines[outLines.length - 1], `handoff ${id8} state=DISCARDED reason=MODEL`, `${label}: last stdout line`);
      const combined = [...e.out, ...e.err].join('\n');
      assert.ok(combined.includes(succId), `${label}: output must name successor to`);
      assert.ok(combined.includes(G6_CHECK_LINE(succId)), `${label}: output must include G6 check line`);
      assert.equal(combined.includes('ask the user to archive it'), false);
    });
  }
});

test('child handoff S4b: concurrent abort (B1), seat release, project closing, or resume while PATCH or CHECK holds lock -> waits for lock, then 0 further HTTP, 0 HANDOFF, G4 end reason', { skip: !OS_LOCK && 'needs an OS lock', timeout: CASE_MS }, async () => {
  // 1) B1 abort while PATCH holds lock, and while CHECK holds lock -> B1 waits for real OS lock; afterwards A makes 0 further HTTP, 0 HANDOFF, HANDOFF_DISCARDED, no 2nd G6
  for (const phase of ['PATCH', 'CHECK']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(82);
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, mainStateDir, projFile, seat, mainId } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${phase} ask: ${JSON.stringify(rAsk.err)}`);
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, `s4b-${phase}.json`, makeValidRecord());

      const inPhase = makeDeferred();
      const releasePhase = makeDeferred();
      let bPromise = null;
      let phaseDone = false;
      const locksPath = path.join(mainStateDir, 'locks');

      const routesA = {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
        ...makeModelCheckRoutes(succId, {
          patchSpec: phase === 'PATCH'
            ? async () => {
              inPhase.hit = true;
              inPhase.resolve();
              await releasePhase.promise;
              phaseDone = true;
              return { status: 200, json: { ok: true } };
            }
            : { status: 200, json: { ok: true } },
          postSpec: phase === 'CHECK'
            ? async (_rec, { isCheck }) => {
              if (isCheck) {
                inPhase.hit = true;
                inPhase.resolve();
                await releasePhase.promise;
                phaseDone = true;
              }
              return { status: 200, json: { ok: true } };
            }
            : undefined,
        }),
      };
      const eA = makeEnv(ws.mainHome, {
        routes: routesA, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (phase === 'PATCH' && phaseDone && bPromise && normPath(p) === normPath(locksPath)) await bPromise;
            return orig(p, ...rest);
          },
        },
        extraDeps: {
          sleep: async (ms) => {
            if (phase === 'CHECK' && phaseDone && bPromise) await bPromise;
            clock.t += ms;
          },
        },
      });
      const pA = runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);

      await Promise.race([inPhase.promise, pA]);
      if (!inPhase.hit) {
        const cA = await pA;
        assert.fail(`${phase}: Call A exited (${cA}) before reaching ${phase}: ${JSON.stringify(eA.err)}`);
      }

      const eB = makeEnv(ws.mainHome, {
        routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360,
        extraDeps: { lockPollMs: 15 },
      });
      let bSettled = false;
      bPromise = runCli(['handoff', 'abort', seat.name], eB.deps).finally(() => { bSettled = true; });
      await realSleep(80);
      assert.equal(bSettled, false, `${phase}: B1 abort must wait while ${phase} holds the project lock`);

      releasePhase.resolve();
      const [codeA, codeB] = await Promise.all([pA, bPromise]);
      assert.equal(codeB, EXIT.OK, `${phase}: B1 abort failed (${codeB}): ${JSON.stringify(eB.err)}`);
      assert.equal(codeA, EXIT.REJECTED, `${phase}: Call A expected exit 7, got ${codeA}: ${JSON.stringify(eA.err)}`);
      assert.match(eA.err.join('\n'), /^HANDOFF_DISCARDED:/m, `${phase}: expected HANDOFF_DISCARDED`);
      assert.equal([...eA.out, ...eA.err].join('\n').includes(G6_CHECK_LINE(succId)), false, `${phase}: Call A must not print a second G6 line`);

      const checkPosts = eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'CHECK');
      const getMsgs = eA.gets().filter((c) => c.path === msgsPath(succId));
      const handoffPosts = eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF');
      if (phase === 'PATCH') assert.equal(checkPosts.length, 0, 'PATCH abort: 0 CHECK');
      assert.equal(getMsgs.length, 0, `${phase}: 0 GET /messages after abort`);
      assert.equal(handoffPosts.length, 0, `${phase}: 0 HANDOFF after abort`);
      assert.equal((await readJson(projFile)).handoffs[0].reason, 'ABORTED');
    });
  }

  // 2) Seat released (wsr team release), project closing, and resume (wsr handoff new --replace) while PATCH or CHECK holds lock
  const lockMutators = [
    {
      label: 'seat released',
      expectedCode: 'INVALID_STATE',
      expectedReason: 'SEAT_CHANGED',
      expectG6: true,
      runConcurrent: async (ws, { baseRoutes, mainId, seat, clock, tag }) => {
        const eRel = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400, extraDeps: { lockPollMs: 15 } });
        const code = await runCli(['team', 'release', seat.name], eRel.deps);
        assert.ok(code === EXIT.OK || code === EXIT.PENDING, `${tag}: team release failed (${code}): ${JSON.stringify(eRel.err)}`);
        return { handoffPosts: 0 };
      },
    },
    {
      label: 'project closing',
      expectedCode: 'CLOSING',
      expectedReason: 'CLOSING',
      expectG6: true,
      syncHook: async ({ projFile, mainId, clock }) => {
        const p = await readJson(projFile);
        p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
        await writeJson(projFile, p);
      },
    },
    {
      label: 'resume (--replace)',
      expectedCode: 'HANDOFF_CONTINUED',
      expectedReason: null,
      expectG6: false,
      runConcurrent: async (ws, { baseRoutes, mainId, seat, succId, recFile, kw, clock, tag }) => {
        const routesRes = { ...baseRoutes, ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }) };
        const eRes = makeEnv(ws.mainHome, { routes: routesRes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420, extraDeps: { lockPollMs: 15 } });
        const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eRes.deps);
        assert.equal(code, EXIT.PENDING, `${tag}: resume failed (${code}): ${JSON.stringify(eRes.err)}`);
        const handoffPosts = eRes.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length;
        return { handoffPosts };
      },
    },
  ];

  for (const phase of ['PATCH', 'CHECK']) {
    for (const sc of lockMutators) {
      const tag = `${sc.label} @${phase}`;
      await withTempWorkspace(async (ws) => {
        const clock = { t: T0 };
        const succId = uid(phase === 'PATCH' ? 83 : 93);
        const ctx = await setupActiveProject(ws, { clock });
        const { routes: baseRoutes, mainStateDir, projFile, seat, mainId } = ctx;
        const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
        assert.equal(rAsk.code, EXIT.PENDING, `${tag} ask: ${JSON.stringify(rAsk.err)}`);
        const kw = parsePasscodeFromOut(rAsk.out);
        const recFile = await writeRecordFile(ws.workDir, `s4b-mut-${phase.toLowerCase()}.json`, makeValidRecord());

        const inPhase = makeDeferred();
        const releasePhase = makeDeferred();
        const locksPath = path.join(mainStateDir, 'locks');
        let phaseDone = false;
        let syncDone = false;
        let bPromise = null;

        const routesA = {
          ...baseRoutes,
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
          ...makeModelCheckRoutes(succId, {
            patchSpec: phase === 'PATCH'
              ? async () => {
                inPhase.hit = true;
                inPhase.resolve();
                await releasePhase.promise;
                phaseDone = true;
                return { status: 200, json: { ok: true } };
              }
              : { status: 200, json: { ok: true } },
            postSpec: phase === 'CHECK'
              ? async (_rec, { isCheck }) => {
                if (isCheck) {
                  inPhase.hit = true;
                  inPhase.resolve();
                  await releasePhase.promise;
                  phaseDone = true;
                }
                return { status: 200, json: { ok: true } };
              }
              : undefined,
          }),
        };
        const eA = makeEnv(ws.mainHome, {
          routes: routesA, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
          fsOverrides: {
            lstat: async (orig, p, ...rest) => {
              if (phase === 'PATCH' && phaseDone && normPath(p) === normPath(locksPath)) {
                if (bPromise) await bPromise;
                if (sc.syncHook && !syncDone) { syncDone = true; await sc.syncHook({ projFile, mainId, clock }); }
              }
              return orig(p, ...rest);
            },
          },
          extraDeps: {
            sleep: async (ms) => {
              if (phase === 'CHECK' && phaseDone) {
                if (bPromise) await bPromise;
                if (sc.syncHook && !syncDone) { syncDone = true; await sc.syncHook({ projFile, mainId, clock }); }
              }
              clock.t += ms;
            },
          },
        });
        const pA = runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);
        await Promise.race([inPhase.promise, pA]);
        if (!inPhase.hit) {
          const cA = await pA;
          assert.fail(`${tag}: Call A exited (${cA}) before ${phase}: ${JSON.stringify(eA.err)}`);
        }

        if (sc.runConcurrent) {
          let bSettled = false;
          bPromise = sc.runConcurrent(ws, { baseRoutes, mainId, seat, succId, recFile, kw, clock, tag }).finally(() => { bSettled = true; });
          await realSleep(80);
          assert.equal(bSettled, false, `${tag}: concurrent command must wait while ${phase} holds lock`);
        }

        releasePhase.resolve();
        const codeA = await pA;
        const bRes = bPromise ? await bPromise : { handoffPosts: 0 };

        assert.equal(codeA, EXIT.REJECTED, `${tag}: expected exit 7, got ${codeA}: ${JSON.stringify(eA.err)}`);
        assert.match(eA.err.join('\n'), new RegExp(`^${sc.expectedCode}:`, 'm'), `${tag}: expected ${sc.expectedCode}`);
        const aCheckPosts = eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'CHECK').length;
        const aGetMsgs = eA.gets().filter((c) => c.path === msgsPath(succId)).length;
        const aHandoffPosts = eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length;
        assert.equal(aCheckPosts, phase === 'CHECK' ? 1 : 0, `${tag}: expected ${phase === 'CHECK' ? 1 : 0} CHECK POST by A`);
        assert.equal(aGetMsgs, 0, `${tag}: expected 0 GET /messages by A`);
        assert.equal(aHandoffPosts, 0, `${tag}: expected 0 HANDOFF by A`);

        const pFinal = await readJson(projFile);
        if (sc.expectedReason) {
          assert.equal(pFinal.handoffs[0].state, 'DISCARDED', `${tag}: state must be DISCARDED`);
          assert.equal(pFinal.handoffs[0].reason, sc.expectedReason, `${tag}: reason must be ${sc.expectedReason}`);
        } else {
          assert.equal(pFinal.handoffs[0].state, 'OFFER', `${tag}: resumed call must remain OFFER`);
          assert.equal(pFinal.handoffs[0].attempt, 2, `${tag}: attempt must be 2`);
          assert.equal(aHandoffPosts + bRes.handoffPosts, 1, `${tag}: expected exactly 1 HANDOFF overall (sent by resume call)`);
        }
        if (sc.expectG6) {
          assert.ok([...eA.out, ...eA.err].join('\n').includes(G6_CHECK_LINE(succId)), `${tag}: expected G6 check line`);
        }
      });
    }
  }
});

test('child handoff S4c: breakpoint between CHECK and first history GET, then abort -> 0 new HTTP calls, 0 HANDOFF (R1-04)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(84);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4c.json', makeValidRecord());

    let callsAtCheck = 0;
    let aborted = false;
    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        postSpec: (_rec, { isCheck }) => {
          if (isCheck) callsAtCheck = eA.calls.length;
          return { status: 200, json: { ok: true } };
        },
      }),
    };
    const eA = makeEnv(ws.mainHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340,
      extraDeps: {
        sleep: async (ms) => {
          if (!aborted) {
            aborted = true;
            const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
            assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK, JSON.stringify(eAb.err));
          }
          clock.t += ms;
        },
      },
    });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);
    assert.equal(aborted, true, 'sleep breakpoint between CHECK and first history GET must have fired');
    assert.equal(code, EXIT.REJECTED, `expected exit 7, got ${code}: ${JSON.stringify(eA.err)}`);
    assert.match(eA.err.join('\n'), /^HANDOFF_DISCARDED:/m);
    assert.equal(eA.calls.length, callsAtCheck, '0 new HTTP calls allowed after abort between CHECK and first history GET');
    assert.equal(eA.gets().filter((c) => c.path === msgsPath(succId)).length, 0);
    assert.equal(eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length, 0);
  });
});

test('child handoff S4d: abort after stop check before GET lets that GET run then stops; abort between history page 1 and page 2 stops before page 2 (catches M19)', { timeout: CASE_MS }, async () => {
  // 1) Abort after stop check (inside poll 1 GET): that GET completes, then 0 further HTTP and 0 HANDOFF
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(85);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4d-1.json', makeValidRecord());

    let getCount = 0;
    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        getSpec: async (_rec, { checkText }) => {
          getCount += 1;
          if (getCount === 1) {
            const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
            assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK, JSON.stringify(eAb.err));
          }
          // Even returning no answer on poll 1 must NOT trigger poll 2 GET
          return { status: 200, json: { messages: checkText ? [{ role: 'user', seq: 1, text: checkText }] : [], pagination: { hasMore: false, nextCursor: null } } };
        },
      }),
    };
    const eA = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);
    assert.equal(code, EXIT.REJECTED, `expected exit 7, got ${code}: ${JSON.stringify(eA.err)}`);
    assert.match(eA.err.join('\n'), /^HANDOFF_DISCARDED:/m);
    assert.equal(getCount, 1, 'poll 1 GET may run, afterwards 0 further GETs (M19)');
    assert.equal(eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length, 0);
  });

  // 2) Abort during history page 1 -> stops before page 2 (0 page-2 GET, 0 HANDOFF; catches M19)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(86);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4d-2.json', makeValidRecord());

    let getCount = 0;
    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        getSpec: async (rec, { checkText }) => {
          getCount += 1;
          const cursor = rec.searchParams.get('cursor');
          if (!cursor) {
            const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
            assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK, JSON.stringify(eAb.err));
            return {
              status: 200,
              json: { messages: [{ role: 'user', seq: 99, text: 'unrelated page 1' }], pagination: { hasMore: true, nextCursor: 'page-2' } },
            };
          }
          return {
            status: 200,
            json: {
              messages: [
                { role: 'user', seq: 1, text: checkText },
                { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' },
              ],
              pagination: { hasMore: false, nextCursor: null },
            },
          };
        },
      }),
    };
    const eA = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);
    assert.equal(code, EXIT.REJECTED, `expected exit 7, got ${code}: ${JSON.stringify(eA.err)}`);
    assert.match(eA.err.join('\n'), /^HANDOFF_DISCARDED:/m);
    assert.equal(getCount, 1, `must stop before page 2 GET after abort on page 1 (M19), got ${getCount} GETs`);
    assert.equal(eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length, 0);
  });
});

test('child handoff S4e: older call whose model failure arrives after a resume writes no DISCARDED(MODEL)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(87);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4e.json', makeValidRecord());

    let resumed = false;
    const routesA = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        getSpec: async (_rec, { checkText }) => {
          if (!resumed) {
            resumed = true;
            const routesB = { ...baseRoutes, ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }) };
            const eB = makeEnv(ws.mainHome, { routes: routesB, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
            const codeB = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eB.deps);
            assert.equal(codeB, EXIT.PENDING, `resume call failed (${codeB}): ${JSON.stringify(eB.err)}`);
          }
          // Older call A now observes a wrong model (failure!)
          return {
            status: 200,
            json: {
              messages: [
                { role: 'user', seq: 1, text: checkText },
                { role: 'assistant', seq: 2, modelId: 'model-wrong', text: 'wrong' },
              ],
              pagination: { hasMore: false, nextCursor: null },
            },
          };
        },
      }),
    };
    const eA = makeEnv(ws.mainHome, { routes: routesA, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    const codeA = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);
    assert.equal(resumed, true, 'resume call must have run during A history GET');
    assert.equal(codeA, EXIT.REJECTED, `older call must exit 7, got ${codeA}: ${JSON.stringify(eA.err)}`);
    assert.match(eA.err.join('\n'), /^HANDOFF_CONTINUED:/m);

    const p = await readJson(projFile);
    assert.equal(p.handoffs[0].state, 'OFFER', 'older failure must not overwrite resumed OFFER with DISCARDED(MODEL)');
    assert.equal(p.handoffs[0].reason, null);
    assert.equal(p.handoffs[0].attempt, 2);
  });
});

test('child handoff S4f: readCheckAnswer awaits async stop and returns null on stop', { timeout: CASE_MS }, async () => {
  const targetId = uid(88);
  const header = `[wsr/1 CHECK ${uid(89)} - - - -]`;

  // 1) Async stop returning false must NOT stop at page 2 (an earlier version forgot the await, treats Promise as truthy and returns null!)
  let getsFalse = 0;
  const restFalse = createRest({
    env: { FACTORY_API_KEY: FAKE_KEY },
    fetch: async (url) => {
      getsFalse += 1;
      const cursor = new URL(url).searchParams.get('cursor');
      const data = !cursor
        ? { messages: [{ role: 'user', seq: 99, text: 'other' }], pagination: { hasMore: true, nextCursor: 'p2' } }
        : {
          messages: [
            { role: 'user', seq: 1, text: `${header}\nping` },
            { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' },
          ],
          pagination: { hasMore: false, nextCursor: null },
        };
      const raw = JSON.stringify(data);
      return { ok: true, status: 200, text: async () => raw, json: async () => data };
    },
  });
  const resFalse = await readCheckAnswer(restFalse, targetId, header, 'model-orch', {
    now: () => new Date(T0),
    stop: async () => false,
  });
  assert.deepEqual(resFalse, { ok: true, modelId: 'model-orch' }, 'readCheckAnswer must await async stop() returning false and read page 2');
  assert.equal(getsFalse, 2);

  // 2) Async stop returning true stops before page 2 and returns null, not an answer
  let getsTrue = 0;
  const restTrue = createRest({
    env: { FACTORY_API_KEY: FAKE_KEY },
    fetch: async () => {
      getsTrue += 1;
      const data = { messages: [{ role: 'user', seq: 99, text: 'other' }], pagination: { hasMore: true, nextCursor: 'p2' } };
      const raw = JSON.stringify(data);
      return { ok: true, status: 200, text: async () => raw, json: async () => data };
    },
  });
  const resTrue = await readCheckAnswer(restTrue, targetId, header, 'model-orch', {
    now: () => new Date(T0),
    stop: async () => true,
  });
  assert.equal(resTrue, null, 'readCheckAnswer must return null on stop');
  assert.equal(getsTrue, 1, 'readCheckAnswer must not fetch page 2 when async stop() resolves true');
});

test('child handoff S4g: child process exit after MODEL write -> handoff new --replace resumes with attempt 2, 0 createWorkstream; stale attempt 1 call gets HANDOFF_CONTINUED; 1 HANDOFF total', { timeout: CASE_MS }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

  // 1) Child process exits right after MODEL write -> resume with --replace uses same to, 0 createWorkstream, attempt 2
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(90);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4g-crash.json', makeValidRecord());
    const markerFile = path.join(ws.workDir, 's4g-marker.json');

    const res = await spawnChildScript(CRASH_NEW_SCRIPT, {
      WSR_CLI_URL: cliUrl,
      WSR_STATE_URL: stateUrl,
      WSR_HOME: ws.mainHome,
      WSR_ROOT: ws.root,
      WSR_MAIN_ID: mainId,
      WSR_SUCC_ID: succId,
      WSR_MODE: 'after-model-write',
      WSR_MARKER_FILE: markerFile,
      WSR_ARGV: JSON.stringify(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw]),
    });
    assert.equal(res.code, 9, `child expected exit 9 after MODEL write, got ${res.code}; stderr=${res.stderr}`);
    const marker = await readJson(markerFile);
    assert.equal(marker.createPostCount, 1);
    assert.equal(marker.patchCount, 0);

    const pMid = await readJson(projFile);
    assert.equal(pMid.handoffs[0].state, 'MODEL');
    assert.equal(pMid.handoffs[0].to, succId);
    assert.equal(pMid.handoffs[0].startOpen, false);
    assert.equal(pMid.handoffs[0].attempt, 1);

    const routesRes = { ...baseRoutes, ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }) };
    const eRes = makeEnv(ws.mainHome, { routes: routesRes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const codeRes = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eRes.deps);
    assert.equal(codeRes, EXIT.PENDING, JSON.stringify(eRes.err));
    assert.equal(eRes.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0, 'resume must make 0 createWorkstream');
    assert.equal(eRes.calls.filter((c) => c.method === 'GET' && c.path === '/api/v0/sessions/workstreams').length, 0, 'resume in MODEL must not search');
    assert.equal(eRes.patches().filter((c) => c.path === sessPath(succId)).length, 1);
    assert.equal(eRes.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'CHECK').length, 1);
    assert.equal(eRes.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length, 1);

    const pAfter = await readJson(projFile);
    assert.equal(pAfter.handoffs[0].attempt, 2);
    assert.equal(pAfter.handoffs[0].to, succId);
    assert.equal(pAfter.handoffs[0].state, 'OFFER');
  });

  // 2) Stale attempt 1 call whose positive answer arrives after attempt 2 resumed -> HANDOFF_CONTINUED, 0 HANDOFF from stale call, 1 HANDOFF overall
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(91);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4g-stale.json', makeValidRecord());

    let bHandoffPosts = 0;
    let resumed = false;
    const routesA = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        getSpec: async (_rec, { checkText }) => {
          if (!resumed) {
            resumed = true;
            const routesB = { ...baseRoutes, ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }) };
            const eB = makeEnv(ws.mainHome, { routes: routesB, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
            const codeB = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eB.deps);
            assert.equal(codeB, EXIT.PENDING, `resume B failed (${codeB}): ${JSON.stringify(eB.err)}`);
            bHandoffPosts = eB.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length;
          }
          return {
            status: 200,
            json: {
              messages: [
                { role: 'user', seq: 1, text: checkText },
                { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' },
              ],
              pagination: { hasMore: false, nextCursor: null },
            },
          };
        },
      }),
    };
    const eA = makeEnv(ws.mainHome, { routes: routesA, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    const codeA = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eA.deps);
    assert.equal(resumed, true);
    assert.equal(codeA, EXIT.REJECTED, `stale attempt 1 call must exit 7, got ${codeA}: ${JSON.stringify(eA.err)}`);
    assert.match(eA.err.join('\n'), /^HANDOFF_CONTINUED:/m);

    const aHandoffPosts = eA.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length;
    assert.equal(aHandoffPosts, 0, 'stale attempt 1 call must send 0 HANDOFF');
    assert.equal(aHandoffPosts + bHandoffPosts, 1, 'exactly 1 HANDOFF overall');
  });
});

test('child handoff S4h: first poll without answer, second poll with answer, no stop -> success (never STOPPED) with order PATCH -> CHECK -> GET -> GET -> HANDOFF (catches M11)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(92);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4h.json', makeValidRecord());

    let pollCount = 0;
    const timeline = [];
    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        getSpec: (_rec, { checkText }) => {
          pollCount += 1;
          if (pollCount === 1) {
            return { status: 200, json: { messages: [{ role: 'user', seq: 1, text: checkText }], pagination: { hasMore: false, nextCursor: null } } };
          }
          return {
            status: 200,
            json: {
              messages: [
                { role: 'user', seq: 1, text: checkText },
                { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' },
              ],
              pagination: { hasMore: false, nextCursor: null },
            },
          };
        },
      }),
    };
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340, timeline });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps);
    assert.equal(code, EXIT.PENDING, `expected exit 3 (OFFER), got ${code}: ${JSON.stringify(e.err)}`);
    assert.equal(pollCount, 2, `expected 2 history polls, got ${pollCount}`);
    assert.equal([...e.out, ...e.err].join('\n').includes('STOPPED'), false, 'must never mention STOPPED');

    const p = await readJson(projFile);
    const id8 = p.handoffs[0].handoffId.slice(0, 8);
    assert.equal(p.handoffs[0].state, 'OFFER');
    assert.equal(e.out.filter(Boolean).at(-1), `handoff ${id8} state=OFFER`);

    const idxPatch = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'PATCH' && t.path === sessPath(succId));
    const idxCheck = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(succId) && String(t.body?.text ?? '').startsWith('[wsr/1 CHECK '));
    const getIdxs = timeline.map((t, i) => (t.kind === 'fetch' && t.method === 'GET' && t.path === msgsPath(succId) ? i : -1)).filter((i) => i >= 0);
    const idxHandoff = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(succId) && String(t.body?.text ?? '').startsWith('[wsr/1 HANDOFF '));
    assert.equal(getIdxs.length, 2, 'expected exactly 2 GET /messages in timeline');
    assert.ok(
      idxPatch >= 0 && idxPatch < idxCheck && idxCheck < getIdxs[0] && getIdxs[0] < getIdxs[1] && getIdxs[1] < idxHandoff,
      `expected strict order PATCH -> CHECK -> GET1 -> GET2 -> HANDOFF (M11), got patch=${idxPatch} check=${idxCheck} gets=${JSON.stringify(getIdxs)} handoff=${idxHandoff}`,
    );
  });
});

test('child handoff S3k: HTTP 401 (AUTH) or NO_KEY on createWorkstream persists DISCARDED(ABORTED) with startOpen:false, keeps incremented handoffSeq, exits 1, and immediate retry succeeds without --replace or SEARCH_TOO_EARLY', { timeout: CASE_MS }, async () => {
  for (const mode of ['AUTH', 'NO_KEY']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(93);
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId, childId, slot8 } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${mode} ask: ${JSON.stringify(rAsk.err)}`);
      await confirmAsk(ws, rAsk, { routes: baseRoutes, mainId, childId, clock });
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, `s3f-${mode}.json`, makeValidRecord());

      const routesFail = mode === 'AUTH'
        ? { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 401, json: { error: 'unauthorized' } } }
        : baseRoutes;
      let cleared = false;
      let envRef = null;
      const fsOverrides = mode === 'NO_KEY'
        ? {
          rename: async (orig, src, dst) => {
            const snap = normPath(dst) === normPath(projFile) ? JSON.parse(await fsp.readFile(src, 'utf8')) : null;
            const res = await orig(src, dst);
            if (!cleared && snap?.handoffs?.some((h) => h.state === 'STARTING')) {
              cleared = true;
              envRef.FACTORY_API_KEY = '';
            }
            return res;
          },
        }
        : {};
      const eFail = makeEnv(ws.mainHome, {
        routes: routesFail, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340, fsOverrides,
      });
      envRef = eFail.deps.env;
      const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
      assertStateInTemp(ws.root, argv, eFail.deps);
      const codeFail = await runCli(argv, eFail.deps);

      if (mode === 'NO_KEY') assert.equal(cleared, true, 'NO_KEY hook must fire right after STARTING write');
      assert.equal(codeFail, EXIT.FAIL, `${mode}: expected exit 1, got ${codeFail}: ${JSON.stringify(eFail.err)}`);
      assert.match(eFail.err.join('\n'), new RegExp(`^${mode}:`, 'm'), `${mode}: expected ${mode} on stderr`);
      const createCallsFail = eFail.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
      assert.equal(createCallsFail.length, mode === 'AUTH' ? 1 : 0, `${mode}: unexpected createWorkstream call count`);

      const pAfterFail = await readJson(projFile);
      assert.equal(pAfterFail.slots[0].handoffSeq, 1, `${mode}: seat.handoffSeq must remain incremented`);
      assert.equal(pAfterFail.handoffs.length, 1, `${mode}: expected 1 handoff entry`);
      const hFail = pAfterFail.handoffs[0];
      assert.equal(hFail.state, 'DISCARDED', `${mode}: state must be DISCARDED`);
      assert.equal(hFail.reason, 'ABORTED', `${mode}: reason must be ABORTED`);
      assert.equal(hFail.startOpen, false, `${mode}: startOpen must be false`);
      assert.equal(hFail.to, null, `${mode}: to must remain null`);
      assert.equal(hFail.seq, 1, `${mode}: seq must be 1`);
      // Immediate retry at T0 (no 10-min wait, no --replace) after fixing credentials succeeds with seq 2
      const routesRetry = {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
        ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
      };
      const eRetry = makeEnv(ws.mainHome, {
        routes: routesRetry, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380,
      });
      const codeRetry = await runCli(argv, eRetry.deps);
      assert.equal(codeRetry, EXIT.PENDING, `${mode} retry: expected exit 3 (OFFER), got ${codeRetry}: ${JSON.stringify(eRetry.err)}`);
      assert.equal(eRetry.calls.filter((c) => c.method === 'GET' && c.path === '/api/v0/sessions/workstreams').length, 0, `${mode} retry: must not search when startOpen is false`);
      const retryCreates = eRetry.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
      assert.equal(retryCreates.length, 1, `${mode} retry: expected 1 createWorkstream`);
      assert.equal(retryCreates[0].body.title, `${seat.name} [wsr:${slot8}/2]`, `${mode} retry: expected marker /2`);

      const pRetry = await readJson(projFile);
      assert.equal(pRetry.slots[0].handoffSeq, 2, `${mode} retry: seat.handoffSeq must increment to 2`);
      assert.equal(pRetry.handoffs.length, 2, `${mode} retry: expected 2 handoff entries`);
      assert.equal(pRetry.handoffs[1].seq, 2);
      assert.equal(pRetry.handoffs[1].to, succId);
      assert.equal(pRetry.handoffs[1].state, 'OFFER');
    });
  }
});

test('child handoff S3l: HTTP 401 (AUTH) or NO_KEY during startOpen search in handoff new rethrows AUTH/NO_KEY (exit 1) instead of UNCLEAR (exit 3)', { timeout: CASE_MS }, async () => {
  for (const mode of ['AUTH', 'NO_KEY']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId, childId } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, `${mode} ask: ${JSON.stringify(rAsk.err)}`);
      await confirmAsk(ws, rAsk, { routes: baseRoutes, mainId, childId, clock });
      const kw = parsePasscodeFromOut(rAsk.out);
      const recFile = await writeRecordFile(ws.workDir, `s3g-${mode}.json`, makeValidRecord());

      // Create an UNCLEAR entry with startOpen: true
      const e1 = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
      });
      assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
      assert.equal((await readJson(projFile)).handoffs[0].startOpen, true);
      const rawBefore = await fsp.readFile(projFile);

      let cleared = false;
      let envRef = null;
      const routesSearch = mode === 'AUTH'
        ? { ...baseRoutes, 'GET /api/v0/sessions/workstreams': { status: 401, json: { error: 'unauthorized' } } }
        : baseRoutes;
      const extraDeps = mode === 'NO_KEY'
        ? {
          processDue: async () => {
            cleared = true;
            envRef.FACTORY_API_KEY = '';
            return [];
          },
        }
        : {};
      const e2 = makeEnv(ws.mainHome, {
        routes: routesSearch, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360, extraDeps,
      });
      envRef = e2.deps.env;
      const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'];
      assertStateInTemp(ws.root, argv, e2.deps);
      const code2 = await runCli(argv, e2.deps);

      if (mode === 'NO_KEY') assert.equal(cleared, true, 'NO_KEY hook must fire before startOpen search');
      assert.equal(code2, EXIT.FAIL, `${mode}: expected exit 1, got ${code2}: ${JSON.stringify(e2.err)}`);
      const errText = e2.err.join('\n');
      assert.match(errText, new RegExp(`^${mode}:`, 'm'), `${mode}: expected ${mode} on stderr`);
      assert.equal(/^UNCLEAR:/m.test(errText), false, `${mode}: must not report UNCLEAR`);
      assert.equal(e2.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0, `${mode}: expected 0 createWorkstream calls`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${mode}: project file must remain byte-identical`);
    });
  }
});

test('child handoff S4i: checkStop throttles directory scans within 1000 ms cache window and never caches positive stop results', { timeout: CASE_MS }, async () => {
  // 1) Multi-poll, multi-page verification reuses recent false checkStop within 1000 ms instead of rescanning projects dir 3-6x per poll
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(95);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4i-throttle.json', makeValidRecord());

    let inVerify = false;
    let projectDirReadsDuringVerify = 0;
    let poll1Pages = 0;
    let poll2Pages = 0;
    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        postSpec: (_rec, { isCheck }) => {
          if (isCheck) inVerify = true;
          return { status: 200, json: { ok: true } };
        },
        getSpec: (rec, { checkText }) => {
          const cursor = rec.searchParams.get('cursor');
          // Advance 100 ms per page fetch so intra-poll stop() calls stay inside the 1000 ms cache window.
          clock.t += 100;
          if (poll1Pages < 3) {
            poll1Pages += 1;
            if (!cursor) {
              return { status: 200, json: { messages: [{ role: 'user', seq: 30, text: 'p1' }], pagination: { hasMore: true, nextCursor: 'p2' } } };
            }
            if (cursor === 'p2') {
              return { status: 200, json: { messages: [{ role: 'user', seq: 20, text: 'p2' }], pagination: { hasMore: true, nextCursor: 'p3' } } };
            }
            return { status: 200, json: { messages: [{ role: 'user', seq: 10, text: checkText }], pagination: { hasMore: false, nextCursor: null } } };
          }
          poll2Pages += 1;
          if (!cursor) {
            return { status: 200, json: { messages: [{ role: 'user', seq: 40, text: 'p2-1' }], pagination: { hasMore: true, nextCursor: 'p2-2' } } };
          }
          inVerify = false;
          return {
            status: 200,
            json: {
              messages: [
                { role: 'assistant', seq: 11, modelId: 'model-orch', text: 'ok' },
                { role: 'user', seq: 10, text: checkText },
              ],
              pagination: { hasMore: false, nextCursor: null },
            },
          };
        },
      }),
    };
    const e = makeEnv(ws.mainHome, {
      routes,
      env: { FACTORY_SESSION_ID: mainId },
      clock,
      uuidStart: 340,
      fsOverrides: {
        readdir: (orig, p, ...rest) => {
          if (inVerify && String(p).replace(/\\/g, '/').endsWith('/projects')) {
            projectDirReadsDuringVerify += 1;
          }
          return orig(p, ...rest);
        },
      },
    });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps);
    assert.equal(code, EXIT.PENDING, `expected exit 3 (OFFER), got ${code}: ${JSON.stringify(e.err)}`);
    assert.equal(poll1Pages, 3);
    assert.equal(poll2Pages, 2);
    // Expected scans during verifyModel: once at t0 (pre-sleep), once at t0+1000 (poll 1),
    // once at t0+3000 (poll 2) = 3 scans instead of 9+ unthrottled scans across pages and loop boundaries.
    assert.equal(projectDirReadsDuringVerify, 3, `expected 3 throttled project dir scans, got ${projectDirReadsDuringVerify}`);
    const p = await readJson(projFile);
    assert.equal(p.handoffs[0].state, 'OFFER');
  });

  // 2) Project closed during poll 1 -> checkStop immediately returns true on next poll after cache expires (no HANDOFF sent)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(96);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's4i-stop.json', makeValidRecord());

    let getCount = 0;
    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        getSpec: async (_rec, { checkText }) => {
          getCount += 1;
          if (getCount === 1) {
            const pCur = await readJson(projFile);
            await fsp.writeFile(projFile, JSON.stringify({ ...pCur, status: 'CLOSED' }, null, 2), 'utf8');
          }
          return { status: 200, json: { messages: [{ role: 'user', seq: 1, text: checkText }], pagination: { hasMore: false, nextCursor: null } } };
        },
      }),
    };
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps);
    assert.equal(code, EXIT.REJECTED, `closed project during verifyModel must exit 7, got ${code}: ${JSON.stringify(e.err)}`);
    assert.match(e.err.join('\n'), /^CLOSING:/m);
    assert.equal(getCount, 1, 'must stop immediately after poll 1 once project is closed');
    assert.equal(e.posts().filter((c) => c.path === msgsPath(succId) && headerTyp(c.body?.text) === 'HANDOFF').length, 0);
  });
});
