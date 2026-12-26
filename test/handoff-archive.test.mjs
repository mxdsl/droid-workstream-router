import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { isInsideDir } from '../test-helpers/state-paths.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for child handoff — S7 (archive check and report: V4, V5).

const FAKE_KEY = 'test-key-not-real';
const DOT_FACTORY = '.' + 'factory';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_OTHER = 'comp-other';

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '',
].join('\n');

const headerTyp = (text) => parseHeader(String(text ?? '').split('\n')[0])?.typ ?? null;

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
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-harch-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const succHome = path.join(root, 'home-succ');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childHome, { recursive: true }),
    fsp.mkdir(succHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childHome, succHome, workDir });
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
    const rec = { method, url, path: u.pathname, query: u.search, searchParams: u.searchParams, body };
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
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100,
  fsOverrides = {}, helpText = HELP_MODELS, extraDeps = {},
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const wrappedFs = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrappedFs[name] = async (...args) => (
      mergedOverrides[name] ? mergedOverrides[name]((...a) => fsp[name](...a), ...args) : fsp[name](...args)
    );
  }
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const hasPathKey = Object.keys(env).some((k) => (platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: wrappedFs,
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
    deletes: () => recFetch.calls.filter((c) => c.method === 'DELETE'),
  };
}

function makeModelCheckRoutes(targetId, { answerModelId = 'model-orch' } = {}) {
  let checkText = null;
  return {
    [`PATCH ${sessPath(targetId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) checkText = rec.body.text;
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(targetId)}`]: () => ({
      status: 200,
      json: {
        messages: checkText
          ? [{ role: 'user', seq: 1, text: checkText }, { role: 'assistant', seq: 2, modelId: answerModelId, text: 'ok' }]
          : [],
        pagination: { hasMore: false, nextCursor: null },
      },
    }),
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
    'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
  };
  for (const s of sessions) {
    routes[`GET ${sessPath(s.id)}`] = {
      status: 200,
      json: { sessionId: s.id, title: s.title ?? s.id, status: 'idle', ...(s.computerId ? { computerId: s.computerId } : {}) },
    };
    if (s.modelAnswer) Object.assign(routes, makeModelCheckRoutes(s.id, { answerModelId: s.modelAnswer }));
    else {
      routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
      routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } };
    }
  }
  return { ...routes, ...extraRoutes };
}

async function writeLocalArchiveEvidence(homeDir, sessionId, atIso) {
  const f = path.join(homeDir, DOT_FACTORY, 'sessions', 'proj-1', `${sessionId}.settings.json`);
  await writeJson(f, { archivedAt: atIso });
  return f;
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

function makeValidRecord() {
  return {
    task: 'Complete archive check work',
    status: 'Step 1 done',
    work_state_ref: 'branch feat/archive commit abc4567',
    evidence_ref: 'node --test green',
    next_step: 'Verify archive check',
  };
}

function parsePasscodeFromOut(outLines) {
  const m = outLines.join('\n').match(/\bpasscode=(handoff-[0-9a-f]{8}-[0-9a-f]{8})\b/i);
  assert.ok(m, `expected passcode= in stdout, got: ${JSON.stringify(outLines)}`);
  return m[1];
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
      reject(new Error(`child timed out after ${timeout}ms; stderr=${stderr}`));
    }, timeout);
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

const reuse = reuseSetup();
// Drives a real project + handoff new + confirm + switch (optionally ACKing PREDECESSOR_RELEASE).
async function setupSwitchedHandoff(ws, {
  mainId = uid(1), childId = uid(2), succId = uid(3),
  seatHost = COMP_MAIN, clock = { t: T0 }, ackRelease = true, releasePostSpec = null, releaseExecSpec = null, expectSwitchExit = EXIT.OK,
} = {}) {
  const baseRoutes = makeSessionRoutes([
    { id: mainId, title: 'ArchProj', computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: seatHost, modelAnswer: 'model-orch' },
    { id: succId, title: 'Succ', computerId: seatHost },
  ]);
  const mainStateDir = path.join(ws.mainHome, STATE_DIR_NAME);

  const { seat, h, id8, okText } = await reuse({
    key: { mainId, childId, succId, seatHost },
    root: ws.root,
    routes: baseRoutes,
    clock,
  }, async (routes) => {
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.root, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    const wf = path.join(ws.workDir, 'init-work.txt');
    await fsp.writeFile(wf, 'Initial task', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'model-orch', '--text-file', wf, '--force'], eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));
    const rAs = await deliverText(ws.childHome, ws.workDir, childId, eAdd.posts().find((c) => headerTyp(c.body.text) === 'ASSIGN').body.text, { routes, clock, uuidStart: 140 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAs.posts()[0].body.text, { routes, clock, uuidStart: 160 });

    const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
    await runCli(['status'], eSt.deps);
    const rW = await deliverText(ws.childHome, ws.workDir, childId, eSt.posts().find((c) => c.path === msgsPath(childId)).body.text, { routes, clock, uuidStart: 200 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rW.posts()[0].body.text, { routes, clock, uuidStart: 220 });

    const projFile = await onlyProjectFile(mainStateDir);
    const seat = (await readJson(projFile)).slots[0];

    const eAsk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.root, ['handoff', 'ask', seat.name], eAsk.deps);
    const codeAsk = await runCli(['handoff', 'ask', seat.name], eAsk.deps);
    assert.equal(codeAsk, EXIT.PENDING, `handoff ask failed (${codeAsk}): ${JSON.stringify(eAsk.err)}`);
    const kw = parsePasscodeFromOut(eAsk.out);

    const recFile = path.join(ws.workDir, 'rec.json');
    await writeJson(recFile, makeValidRecord());
    const newRoutes = {
      ...routes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: seatHost } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };
    const eNew = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    const h = (await readJson(projFile)).handoffs[0];
    const id8 = h.handoffId.slice(0, 8);

    const offerPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 340 });
    const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 350 });
    const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    const rData = await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 360 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 365 });

    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 370 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    const okPost = eConf.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'HANDOFF_OK');
    return { seat, h, id8, okText: okPost.body.text };
  });

  const projFile = await onlyProjectFile(mainStateDir);
  const swRoutes = releasePostSpec ? {
    ...baseRoutes,
    [`POST ${msgsPath(childId)}`]: releasePostSpec,
    ...(releaseExecSpec ? { 'POST /api/v0/droid/execute': releaseExecSpec } : {}),
  } : baseRoutes;
  const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okText, { routes: swRoutes, clock, uuidStart: 380 });
  assert.equal(rSw.code, expectSwitchExit);
  const ackSw = rSw.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'ACK');
  if (ackSw) await deliverText(ws.succHome, ws.workDir, succId, ackSw.body.text, { routes: baseRoutes, clock, uuidStart: 385 });

  const entEv = (await readJson(projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
  assert.ok(entEv, 'expected PREDECESSOR_RELEASE event');

  if (ackRelease) {
    const ackPred = buildReply({ typ: 'ACK', ref: entEv.eventId, from: childId, target: mainId });
    await deliverText(ws.mainHome, ws.workDir, mainId, ackPred, { routes: baseRoutes, clock, uuidStart: 390 });
  }

  return { mainId, childId, succId, projFile, mainStateDir, seat, h, id8, entEv, baseRoutes, clock };
}

// ============================================================================
// S7: Archive check and report (V4, V5)
// ============================================================================

test('child handoff S7a: before release end + 10 min or while release is open -> 0 HTTP; check runs when nothing else is due in tick', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: false });
    const { mainId, childId, entEv, baseRoutes } = ctx;

    // 1) While PREDECESSOR_RELEASE is still open (at +5 min, before retry interval) -> 0 HTTP
    clock.t = T0 + 5 * MIN;
    const eOpen = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    assert.equal(await runCli(['tick'], eOpen.deps), EXIT.OK);
    assert.equal(eOpen.calls.length, 0, 'open PREDECESSOR_RELEASE must not trigger archive check');

    // End PREDECESSOR_RELEASE via ACK at T0 + 5 min
    const ackPred = buildReply({ typ: 'ACK', ref: entEv.eventId, from: childId, target: mainId });
    await deliverText(ws.mainHome, ws.workDir, mainId, ackPred, { routes: baseRoutes, clock, uuidStart: 410 });

    // 2) Before release end + 10 min (at T0 + 14:59) -> 0 HTTP
    clock.t = T0 + 15 * MIN - 1000;
    const eBefore = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eBefore.deps), EXIT.OK);
    assert.equal(eBefore.calls.length, 0, 'before release end + 10 min must make 0 HTTP');

    // 3) At release end + 10 min (T0 + 15:00), with nothing else due in tick -> archive check runs
    clock.t = T0 + 15 * MIN;
    const eDue = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 430 });
    assert.equal(await runCli(['tick'], eDue.deps), EXIT.OK);
    assert.ok(eDue.gets().some((c) => c.path === '/api/v0/sessions/workstreams/home'), 'archive check must run even when nothing else is due in tick');
  });
});

test('child handoff S7b: local archivedAt + from missing in home list -> ARCHIVED and exactly 1 line in main session, none in another session, no second line', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, succId, projFile, id8, baseRoutes } = ctx;
    await writeLocalArchiveEvidence(ws.mainHome, childId, new Date(T0 + 2 * MIN).toISOString());

    const routesAbsent = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: mainId, title: 'ArchProj', access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    clock.t = T0 + 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    const hAfter = (await readJson(projFile)).handoffs[0];
    assert.equal(hAfter.archive?.status, 'ARCHIVED');

    // Another session on same home must NOT see or consume the main's notice
    const eOther = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 430 });
    assert.equal(await runCli(['status'], eOther.deps), EXIT.OK);
    assert.equal(eOther.out.join('\n').includes('predecessor'), false, 'non-main session must not print archive notice');
    assert.equal(Boolean((await readJson(projFile)).handoffs[0].archive?.reported), false);

    // Main session sees the exact archived line once
    const expectedLine = `handoff ${id8}: predecessor ${childId.slice(0, 8)} archived`;
    const eMain1 = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440 });
    assert.equal(await runCli(['status'], eMain1.deps), EXIT.OK);
    assert.equal(eMain1.out.filter((l) => l.includes(expectedLine)).length, 1, `expected archived line once in:\n${eMain1.out.join('\n')}`);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.reported, true);

    // Second main status sees no second line
    const eMain2 = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['status'], eMain2.deps), EXIT.OK);
    assert.equal(eMain2.out.join('\n').includes('predecessor'), false, 'must not repeat archive notice');
  });
});

test('child handoff S7c: from in home list (on page 2) -> OPEN, after first check + 60 min -> NOT_ARCHIVED with V5 line', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, projFile, id8, baseRoutes } = ctx;

    const routesPage2 = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': (rec) => {
        const cur = rec.searchParams.get('cursor');
        if (!cur) {
          return {
            status: 200,
            json: { workstreams: [{ sessionId: mainId, title: 'ArchProj', access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: true, nextCursor: 'p2' } },
          };
        }
        return {
          status: 200,
          json: { workstreams: [{ sessionId: childId, title: 'Worker', access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: false, nextCursor: null } },
        };
      },
    };

    // First check at T0 + 11 min -> OPEN (from found on page 2)
    clock.t = T0 + 11 * MIN;
    const eT1 = makeEnv(ws.mainHome, { routes: routesPage2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eT1.deps), EXIT.OK);
    assert.equal(eT1.gets().filter((c) => c.path === '/api/v0/sessions/workstreams/home').length, 2, 'must read page 2');
    const h1 = (await readJson(projFile)).handoffs[0];
    assert.equal(h1.archive?.status, 'OPEN');
    assert.equal(h1.archive?.since, new Date(T0 + 11 * MIN).toISOString());

    // +58 min after since -> still OPEN
    clock.t = T0 + 69 * MIN;
    const eT2 = makeEnv(ws.mainHome, { routes: routesPage2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 430 });
    assert.equal(await runCli(['tick'], eT2.deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'OPEN');

    // +68 min after since (>= 60 min after first check and >= 10 min after previous check) -> NOT_ARCHIVED
    clock.t = T0 + 79 * MIN;
    const eT3 = makeEnv(ws.mainHome, { routes: routesPage2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440 });
    assert.equal(await runCli(['tick'], eT3.deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'NOT_ARCHIVED');

    const expectedLine = `handoff ${id8}: predecessor ${childId} is not archived; ask the user to archive it in the Factory app`;
    const eSt = makeEnv(ws.mainHome, { routes: routesPage2, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
    assert.equal(eSt.out.filter((l) => l.includes(expectedLine)).length, 1, `expected V5 not archived line in:\n${eSt.out.join('\n')}`);
  });
});

test('child handoff S7d: home list without from but no local archivedAt -> OPEN, after 60 min -> UNCHECKABLE with V5 line', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, projFile, id8, baseRoutes } = ctx;

    const routesAbsent = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: mainId, title: 'ArchProj', access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    clock.t = T0 + 11 * MIN;
    const eT1 = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eT1.deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'OPEN');

    clock.t = T0 + 72 * MIN;
    const eT2 = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 430 });
    assert.equal(await runCli(['tick'], eT2.deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'UNCHECKABLE');

    const expectedLine = `handoff ${id8}: predecessor ${childId} could not be checked; ask the user to check it in the Factory app`;
    const eSt = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
    assert.equal(eSt.out.filter((l) => l.includes(expectedLine)).length, 1);
  });
});

test('child handoff S7e: unclear home list (500, overBudget, hasMore without cursor, invalid row, >10 pages) -> never ARCHIVED, after 60 min UNCHECKABLE, never NOT_ARCHIVED (R2-14, catches M14)', { timeout: CASE_MS }, async () => {
  const unclearModes = [
    ['HTTP 500', () => ({ homeHandler: () => ({ status: 500, json: { error: 'boom' } }), extraDeps: () => ({}) })],
    ['overBudget mid-pagination', () => {
      let page = 0;
      let perf = 0;
      return {
        homeHandler: () => {
          page += 1;
          perf = 500;
          return { status: 200, json: { workstreams: [], pagination: { hasMore: true, nextCursor: `p${page + 1}` } } };
        },
        extraDeps: () => {
          perf = 0;
          return { tickBudgetMs: 100, perfNow: () => perf };
        },
      };
    }],
    ['hasMore without cursor', () => ({
      homeHandler: () => ({ status: 200, json: { workstreams: [], pagination: { hasMore: true, nextCursor: null } } }),
      extraDeps: () => ({}),
    })],
    ['invalid row', () => ({
      homeHandler: () => ({ status: 200, json: { workstreams: [{ sessionId: 'not-a-uuid', title: 'Bad', access: 'owner' }], pagination: { hasMore: false, nextCursor: null } } }),
      extraDeps: () => ({}),
    })],
    ['more than 10 pages', () => {
      let n = 0;
      return {
        homeHandler: () => {
          n += 1;
          return { status: 200, json: { workstreams: [], pagination: { hasMore: true, nextCursor: `c${n}` } } };
        },
        extraDeps: () => ({}),
      };
    }],
  ];

  for (const [label, makeMode] of unclearModes) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
      const { mainId, childId, projFile, id8, baseRoutes } = ctx;
      // Even with local archivedAt present, an unclear home list must NEVER become ARCHIVED or NOT_ARCHIVED (M14)
      await writeLocalArchiveEvidence(ws.mainHome, childId, new Date(T0 + 2 * MIN).toISOString());

      const mode = makeMode();
      const routes = { ...baseRoutes, 'GET /api/v0/sessions/workstreams/home': mode.homeHandler };

      clock.t = T0 + 11 * MIN;
      const eT1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420, extraDeps: mode.extraDeps() });
      assert.equal(await runCli(['tick'], eT1.deps), EXIT.OK, `${label} tick 1`);
      const status1 = (await readJson(projFile)).handoffs[0].archive?.status;
      assert.equal(status1, 'OPEN', `${label}: must be OPEN on first unclear check, got ${status1}`);

      clock.t = T0 + 72 * MIN;
      const eT2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440, extraDeps: mode.extraDeps() });
      assert.equal(await runCli(['tick'], eT2.deps), EXIT.OK, `${label} tick 2`);
      const status2 = (await readJson(projFile)).handoffs[0].archive?.status;
      assert.equal(status2, 'UNCHECKABLE', `${label}: must become UNCHECKABLE after 60 min (never NOT_ARCHIVED, M14), got ${status2}`);

      const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 460 });
      assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
      assert.ok(
        eSt.out.join('\n').includes(`handoff ${id8}: predecessor ${childId} could not be checked; ask the user to check it in the Factory app`),
        `${label}: expected could not be checked line in:\n${eSt.out.join('\n')}`,
      );
    });
  }
});

test('child handoff S7f: local archivedAt disappears during home-list HTTP -> stays OPEN', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, projFile, baseRoutes } = ctx;
    const evFile = await writeLocalArchiveEvidence(ws.mainHome, childId, new Date(T0 + 2 * MIN).toISOString());

    const routes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': async () => {
        await fsp.rm(evFile, { force: true });
        return {
          status: 200,
          json: { workstreams: [{ sessionId: mainId, title: 'ArchProj', access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: false, nextCursor: null } },
        };
      },
    };
    clock.t = T0 + 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'OPEN', 'vanished local evidence during HTTP must keep status OPEN');
  });
});

test('child handoff S7g: fromHost on another computer -> UNCHECKABLE with 0 HTTP', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, seatHost: COMP_OTHER, ackRelease: true });
    const { mainId, childId, projFile, id8, baseRoutes } = ctx;
    await writeLocalArchiveEvidence(ws.mainHome, childId, new Date(T0 + 2 * MIN).toISOString());

    clock.t = T0 + 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal(eTick.calls.length, 0, 'foreign fromHost must make 0 HTTP');
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'UNCHECKABLE');

    const eSt = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
    assert.ok(eSt.out.join('\n').includes(`handoff ${id8}: predecessor ${childId} could not be checked; ask the user to check it in the Factory app`));
  });
});

test('child handoff S7h: release PROVEN_IN_HISTORY -> archive check runs; FAILED (403) and NACK -> NOT_RELEASED with 0 HTTP', { timeout: CASE_MS }, async () => {
  // 1) PROVEN_IN_HISTORY -> archive check runs
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    let relBody = null;
    const ctx = await setupSwitchedHandoff(ws, {
      clock, ackRelease: false,
      releasePostSpec: (rec) => {
        if (headerTyp(rec.body?.text) === 'RELEASE') relBody = rec.body.text;
        return { status: 200, json: { ok: true } };
      },
    });
    const { mainId, childId, projFile, baseRoutes } = ctx;
    const routes = {
      ...baseRoutes,
      [`GET ${msgsPath(childId)}`]: () => ({
        status: 200,
        json: { messages: relBody ? [{ role: 'user', seq: 1, text: relBody }] : [], pagination: { hasMore: false, nextCursor: null } },
      }),
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: mainId, title: 'ArchProj', access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    clock.t = T0 + 65 * MIN;
    assert.equal(await runCli(['tick'], makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 410 }).deps), EXIT.UNPROVEN);
    assert.equal((await readJson(projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE').endState, 'PROVEN_IN_HISTORY');

    await writeLocalArchiveEvidence(ws.mainHome, childId, new Date(T0 + 70 * MIN).toISOString());
    clock.t = T0 + 76 * MIN;
    const eCheck = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eCheck.deps), EXIT.OK);
    assert.ok(eCheck.gets().some((c) => c.path === '/api/v0/sessions/workstreams/home'));
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'ARCHIVED');
  });

  // 2) FAILED (403 on first attempt) -> NOT_RELEASED with 0 HTTP
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, {
      clock, ackRelease: false,
      releasePostSpec: { status: 403, json: { error: 'forbidden' } },
      releaseExecSpec: { status: 403, json: { error: 'forbidden' } },
      expectSwitchExit: EXIT.FAIL,
    });
    const { mainId, projFile, baseRoutes } = ctx;
    assert.match((await readJson(projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE').endState ?? '', /^FAILED/);

    clock.t = T0 + 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal(eTick.calls.length, 0, 'FAILED(403) must set NOT_RELEASED with 0 HTTP');
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'NOT_RELEASED');
  });

  // 3) NACK -> NOT_RELEASED with 0 HTTP
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: false });
    const { mainId, childId, entEv, projFile, baseRoutes } = ctx;
    const nack = buildReply({ typ: 'NACK', ref: entEv.eventId, from: childId, target: mainId, reason: 'UNASSIGNED' });
    await deliverText(ws.mainHome, ws.workDir, mainId, nack, { routes: baseRoutes, clock, uuidStart: 405 });

    clock.t = T0 + 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal(eTick.calls.length, 0, 'NACK must set NOT_RELEASED with 0 HTTP');
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'NOT_RELEASED');
  });
});

test('child handoff S7i: overBudget stops before HTTP; archive check never calls getSession or DELETE for from', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, baseRoutes } = ctx;

    // 1) overBudget before HTTP -> 0 HTTP
    clock.t = T0 + 11 * MIN;
    let perfCalls = 0;
    const eOver = makeEnv(ws.mainHome, {
      routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420,
      extraDeps: { tickBudgetMs: 100, perfNow: () => (perfCalls++ === 0 ? 0 : 500) },
    });
    assert.equal(await runCli(['tick'], eOver.deps), EXIT.OK);
    assert.equal(eOver.calls.length, 0, 'overBudget must stop before HTTP');

    // 2) Normal check -> never calls getSession or DELETE for from
    const eOk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 430 });
    assert.equal(await runCli(['tick'], eOk.deps), EXIT.OK);
    assert.equal(eOk.gets().filter((c) => c.path === sessPath(childId)).length, 0, 'must NEVER call getSession for from');
    assert.equal(eOk.deletes().filter((c) => c.path === sessPath(childId)).length, 0, 'must NEVER call DELETE for from');
  });
});

test('child handoff S7j: closing with open archive check (tick and wsr project close) -> UNCHECKABLE (NOT_RELEASED after unconfirmed release); V5 line appears in main after closing', { timeout: CASE_MS }, async () => {
  // 1) wsr project close with confirmed PREDECESSOR_RELEASE -> UNCHECKABLE, V5 reported after closing
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, succId, projFile, seat, id8, baseRoutes } = ctx;

    const eRel = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 410 });
    await runCli(['team', 'release', seat.name], eRel.deps);
    const rS = await deliverText(ws.succHome, ws.workDir, succId, eRel.posts().find((c) => c.path === msgsPath(succId)).body.text, { routes: baseRoutes, clock, uuidStart: 420 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rS.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 430 });

    const eCl = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440 });
    assert.equal(await runCli(['project', 'close'], eCl.deps), EXIT.OK, JSON.stringify(eCl.err));
    const pClosed = await readJson(projFile);
    assert.equal(pClosed.status, 'CLOSED');
    assert.equal(pClosed.handoffs[0].archive?.status, 'UNCHECKABLE');

    const eSt = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
    assert.ok(eSt.out.join('\n').includes(`handoff ${id8}: predecessor ${childId} could not be checked; ask the user to check it in the Factory app`));
  });

  // 2) Closing via tick (archived main) with OPEN archive check -> UNCHECKABLE, V5 reported after closing
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, succId, projFile, seat, id8, baseRoutes } = ctx;

    const eRel = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 410 });
    await runCli(['team', 'release', seat.name], eRel.deps);
    const rS = await deliverText(ws.succHome, ws.workDir, succId, eRel.posts().find((c) => c.path === msgsPath(succId)).body.text, { routes: baseRoutes, clock, uuidStart: 420 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rS.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 430 });

    // Start archive check -> OPEN
    clock.t = T0 + 11 * MIN;
    assert.equal(await runCli(['tick'], makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 435 }).deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'OPEN');

    // Main archived -> tick closes project -> archive becomes UNCHECKABLE
    await writeLocalArchiveEvidence(ws.mainHome, mainId, new Date(T0 + 15 * MIN).toISOString());
    const closingRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': { status: 200, json: { workstreams: [], pagination: { hasMore: false, nextCursor: null } } },
    };
    clock.t = T0 + 16 * MIN;
    assert.equal(await runCli(['tick'], makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440 }).deps), EXIT.OK);
    const pClosed = await readJson(projFile);
    assert.equal(pClosed.status, 'CLOSED');
    assert.equal(pClosed.handoffs[0].archive?.status, 'UNCHECKABLE');

    const eSt = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
    assert.ok(eSt.out.join('\n').includes(`handoff ${id8}: predecessor ${childId} could not be checked; ask the user to check it in the Factory app`));
  });

  // 3) wsr project close after unconfirmed release (NACK) -> NOT_RELEASED, V5 reported after closing
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: false });
    const { mainId, childId, succId, entEv, projFile, seat, id8, baseRoutes } = ctx;

    const nack = buildReply({ typ: 'NACK', ref: entEv.eventId, from: childId, target: mainId, reason: 'UNASSIGNED' });
    await deliverText(ws.mainHome, ws.workDir, mainId, nack, { routes: baseRoutes, clock, uuidStart: 405 });

    const eRel = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 410 });
    await runCli(['team', 'release', seat.name], eRel.deps);
    const rS = await deliverText(ws.succHome, ws.workDir, succId, eRel.posts().find((c) => c.path === msgsPath(succId)).body.text, { routes: baseRoutes, clock, uuidStart: 420 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rS.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 430 });

    const eCl = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440 });
    assert.equal(await runCli(['project', 'close'], eCl.deps), EXIT.OK);
    const pClosed = await readJson(projFile);
    assert.equal(pClosed.status, 'CLOSED');
    assert.equal(pClosed.handoffs[0].archive?.status, 'NOT_RELEASED');

    const eSt = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
    assert.ok(eSt.out.join('\n').includes(`handoff ${id8}: predecessor ${childId} did not confirm the release; ask the user to archive it in the Factory app`));
  });
});

const CRASH_REPORTED_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const { resolveStateDir } = await import(process.env.WSR_STATE_URL);

const home = process.env.WSR_HOME;
const tmpRoot = process.env.WSR_ROOT;
const mainId = process.env.WSR_MAIN_ID;
const argv = JSON.parse(process.env.WSR_ARGV);
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const bin = process.platform === 'win32' ? 'C:\\\\fake-bin' : '/fake-bin';
const prog = path.join(bin, process.platform === 'win32' ? 'droid.exe' : 'droid');
let seq = 700;

const fs = {
  ...fsp,
  stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
  access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
  rename: async (src, dst) => {
    const isProj = String(dst).includes(path.sep + 'projects' + path.sep) && String(dst).endsWith('.json');
    let snap = null;
    if (isProj) { try { snap = JSON.parse(await fsp.readFile(src, 'utf8')); } catch {} }
    const res = await fsp.rename(src, dst);
    if (snap?.handoffs?.some((h) => h.archive?.reported === true)) {
      process.exit(9);
    }
    return res;
  },
};

const fetch = async () => {
  const raw = JSON.stringify({ ok: true });
  return { ok: true, status: 200, text: async () => raw, json: async () => ({ ok: true }) };
};

const deps = {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
  fs, platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId, PATH: bin },
  fetch, execFile: async () => ({ stdout: '', stderr: '' }),
  sleep: async () => {},
  now: () => new Date(Date.parse('2026-06-01T12:15:00.000Z')),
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

test('child handoff S7k: child process exit after archive.reported written before output -> no second line (limit 12); handoff without predecessorRelease is never checked', { timeout: CASE_MS }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

  // 1) S7k: Process end after archive.reported written and before output -> no second line
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, childId, projFile, baseRoutes } = ctx;
    await writeLocalArchiveEvidence(ws.mainHome, childId, new Date(T0 + 2 * MIN).toISOString());

    const routesAbsent = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: mainId, title: 'ArchProj', access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    clock.t = T0 + 11 * MIN;
    assert.equal(await runCli(['tick'], makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 }).deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'ARCHIVED');

    const childRes = await spawnChildScript(CRASH_REPORTED_SCRIPT, {
      WSR_CLI_URL: cliUrl, WSR_STATE_URL: stateUrl, WSR_HOME: ws.mainHome, WSR_ROOT: ws.root,
      WSR_MAIN_ID: mainId, WSR_ARGV: JSON.stringify(['status']),
    });
    assert.equal(childRes.code, 9, `expected child exit 9 after archive.reported write, got ${childRes.code}; stderr=${childRes.stderr}`);
    assert.equal(childRes.stdout.includes('predecessor'), false, 'child exited before printing notice');
    assert.equal((await readJson(projFile)).handoffs[0].archive?.reported, true);

    const eAfter = makeEnv(ws.mainHome, { routes: routesAbsent, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['status'], eAfter.deps), EXIT.OK);
    assert.equal(eAfter.out.join('\n').includes('predecessor'), false, 'limit 12: must print no second line after reported persisted');
  });

  // 2) S7l: Handoff without predecessorRelease (S9-style handoff fixture) is never checked
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupSwitchedHandoff(ws, { clock, ackRelease: true });
    const { mainId, projFile, baseRoutes } = ctx;

    // Hand-patch: remove predecessorRelease & PREDECESSOR_RELEASE event to model a pre-S10 SWITCHED handoff without release
    const p = await readJson(projFile);
    delete p.handoffs[0].predecessorRelease;
    delete p.handoffs[0].archive;
    p.slots[0].events = p.slots[0].events.filter((e) => e.typ !== 'PREDECESSOR_RELEASE');
    await writeJson(projFile, p);

    clock.t = T0 + 20 * MIN;
    const eTick1 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 460 });
    assert.equal(await runCli(['tick'], eTick1.deps), EXIT.OK);
    assert.equal(eTick1.calls.length, 0, 'handoff without predecessorRelease must make 0 HTTP');
    assert.equal((await readJson(projFile)).handoffs[0].archive, undefined);

    clock.t = T0 + 80 * MIN;
    const eTick2 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 470 });
    assert.equal(await runCli(['tick'], eTick2.deps), EXIT.OK);
    assert.equal(eTick2.calls.length, 0);
    assert.equal((await readJson(projFile)).handoffs[0].archive, undefined);
  });
});
