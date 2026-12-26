import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for child handoff — S8 (abort: B1) and S10 (list: L1).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT = 'comp-seat';

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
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
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-habort-'));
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

function makeRecordingFs(stateDir, overrides = {}) {
  const projWrites = [];
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = async (...args) => {
      if (name === 'rename' && args.length >= 2 && isInsideDir(args[1], stateDir)) {
        const rel = path.relative(stateDir, String(args[1])).replace(/\\/g, '/');
        if (rel.startsWith('projects/') && rel.endsWith('.json')) {
          try {
            const snap = JSON.parse(await fsp.readFile(String(args[0]), 'utf8'));
            projWrites.push({ rel, snap });
          } catch {}
        }
      }
      if (overrides[name]) return overrides[name]((...a) => fsp[name](...a), ...args);
      return fsp[name](...args);
    };
  }
  return { fs: wrapped, projWrites };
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
  const recFs = makeRecordingFs(stateDir, mergedOverrides);
  const recFetch = makeFakeFetch(routes);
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
    projWrites: recFs.projWrites,
    calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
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

async function onlyProjectFile(stateDir) {
  const pDir = path.join(stateDir, 'projects');
  const names = (await fsp.readdir(pDir)).filter((n) => n.endsWith('.json'));
  assert.equal(names.length, 1, `expected 1 project file, got ${JSON.stringify(names)}`);
  return path.join(pDir, names[0]);
}

async function deliverText(homeDir, workDir, targetSessionId, text, { routes, clock, uuidStart = 900, fsOverrides = {}, extraDeps = {} } = {}) {
  const msgFile = path.join(workDir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: targetSessionId }, clock, uuidStart, fsOverrides, extraDeps });
  assertStateInTemp(path.dirname(homeDir), ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

function makeValidRecord() {
  return {
    task: 'Abort and list seam check',
    status: 'Ready',
    work_state_ref: 'branch feat/abort commit 1234567',
    evidence_ref: 'node --test green',
    next_step: 'Verify abort',
  };
}

function parseKennwortFromOut(outLines) {
  const m = outLines.join('\n').match(/\bpasscode=(handoff-[0-9a-f]{8}-[0-9a-f]{8})\b/i);
  assert.ok(m, `expected passcode= in stdout, got: ${JSON.stringify(outLines)}`);
  return m[1];
}

function makeDeferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve, hit: false };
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

async function setupActiveProject(ws, {
  mainId = uid(1), childId = uid(2), seatName = 'Worker', projectName = 'AbortProj', clock = { t: T0 },
} = {}) {
  const baseRoutes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: childId, title: seatName, computerId: COMP_SEAT, modelAnswer: 'model-orch' },
  ]);

  const eStart = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assertStateInTemp(ws.root, ['start'], eStart.deps);
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  const wf = path.join(ws.workDir, 'init-work.txt');
  await fsp.writeFile(wf, 'Initial task', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'model-orch', '--text-file', wf, '--force'], eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));
  const rAs = await deliverText(ws.childHome, ws.workDir, childId, eAdd.posts().find((c) => headerTyp(c.body.text) === 'ASSIGN').body.text, { routes: baseRoutes, clock, uuidStart: 140 });
  await deliverText(ws.mainHome, ws.workDir, mainId, rAs.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 160 });

  const eSt = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
  await runCli(['status'], eSt.deps);
  const rW = await deliverText(ws.childHome, ws.workDir, childId, eSt.posts().find((c) => c.path === msgsPath(childId)).body.text, { routes: baseRoutes, clock, uuidStart: 200 });
  await deliverText(ws.mainHome, ws.workDir, mainId, rW.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 220 });

  const mainStateDir = path.join(ws.mainHome, STATE_DIR_NAME);
  const projFile = await onlyProjectFile(mainStateDir);
  const proj = await readJson(projFile);
  const seat = proj.slots[0];
  return {
    mainId, childId, mainStateDir, projFile, proj, seat,
    slot8: seat.roleId.slice(0, 8).toLowerCase(),
    routes: baseRoutes, clock,
  };
}

const CRASH_STATE_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const { resolveStateDir } = await import(process.env.WSR_STATE_URL);

const home = process.env.WSR_HOME;
const tmpRoot = process.env.WSR_ROOT;
const mainId = process.env.WSR_MAIN_ID;
const succId = process.env.WSR_SUCC_ID;
const targetState = process.env.WSR_TARGET_STATE;
const argv = JSON.parse(process.env.WSR_ARGV);
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const bin = process.platform === 'win32' ? 'C:\\\\fake-bin' : '/fake-bin';
const prog = path.join(bin, process.platform === 'win32' ? 'droid.exe' : 'droid');
let seq = 500;

const fs = {
  ...fsp,
  stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
  access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
  rename: async (src, dst) => {
    const isProj = String(dst).includes(path.sep + 'projects' + path.sep) && String(dst).endsWith('.json');
    let snap = null;
    if (isProj) { try { snap = JSON.parse(await fsp.readFile(src, 'utf8')); } catch {} }
    const res = await fsp.rename(src, dst);
    if (snap?.handoffs?.some((h) => h.state === targetState)) process.exit(9);
    return res;
  },
};
const fetch = async (url, init = {}) => {
  const u = new URL(url);
  const m = (init.method || 'GET').toUpperCase();
  let status = 200, json = { ok: true };
  if (m === 'POST' && u.pathname === '/api/v0/sessions/workstreams') {
    status = 201; json = { sessionId: succId, computerId: 'comp-seat' };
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
process.exit(await runCli(argv, deps));
`;

// ============================================================================
// S8: Abort (B1)
// ============================================================================

test('child handoff S8a: abort in all 5 open states -> DISCARDED(ABORTED) + open handoff events FAILED(ABORTED) in 1 write, 0 HTTP even with due pre-run HANDOFF (catches M15), hint lines, startOpen kept', { timeout: CASE_MS }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

  for (const state of ['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(40);
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, projFile, seat, mainId, slot8 } = ctx;

      const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
      assertStateInTemp(ws.root, ['handoff', 'ask', seat.name], eAsk.deps);
      assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING, `${state} ask: ${JSON.stringify(eAsk.err)}`);
      const kw = parseKennwortFromOut(eAsk.out);
      const recFile = path.join(ws.workDir, `s8a-${state}.json`);
      await writeJson(recFile, makeValidRecord());

      if (state === 'STARTING' || state === 'MODEL') {
        const res = await spawnChildScript(CRASH_STATE_SCRIPT, {
          WSR_CLI_URL: cliUrl, WSR_STATE_URL: stateUrl, WSR_HOME: ws.mainHome, WSR_ROOT: ws.root,
          WSR_MAIN_ID: mainId, WSR_SUCC_ID: succId, WSR_TARGET_STATE: state,
          WSR_ARGV: JSON.stringify(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw]),
        });
        assert.equal(res.code, 9, `${state}: child setup must exit 9, got ${res.code}; stderr=${res.stderr}`);
      } else if (state === 'UNCLEAR') {
        const e1 = makeEnv(ws.mainHome, {
          routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
          env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
        });
        assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
      } else {
        const newRoutes = {
          ...baseRoutes,
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
          ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
        };
        const e1 = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
        assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
        if (state === 'RECORD') {
          const offerPost = e1.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
          const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes: baseRoutes, clock, uuidStart: 340 });
          await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 350 });
        }
        // Advance +15 min so HANDOFF / HANDOFF_DATA retry is DUE in workDue pre-run (catches M15!)
        clock.t = T0 + 15 * MIN;
      }

      const pPre = await readJson(projFile);
      assert.equal(pPre.handoffs[0].state, state, `${state}: setup state`);
      const id8 = pPre.handoffs[0].handoffId.slice(0, 8);

      const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
      assertStateInTemp(ws.root, ['handoff', 'abort', seat.name], eAb.deps);
      const codeAb = await runCli(['handoff', 'abort', seat.name], eAb.deps);
      assert.equal(codeAb, EXIT.OK, `${state}: abort expected exit 0, got ${codeAb}: ${JSON.stringify(eAb.err)}`);
      assert.equal(eAb.calls.length, 0, `${state}: abort must make 0 HTTP even with due pre-run HANDOFF (M15)`);
      assert.equal(eAb.projWrites.length, 1, `${state}: abort must write state in 1 project write`);

      const pAfter = eAb.projWrites[0].snap;
      const hAfter = pAfter.handoffs[0];
      assert.equal(hAfter.state, 'DISCARDED', `${state}: state DISCARDED`);
      assert.equal(hAfter.reason, 'ABORTED', `${state}: reason ABORTED`);

      const hEvs = pAfter.slots[0].events.filter((e) => (e.typ === 'HANDOFF' || e.typ === 'HANDOFF_DATA') && e.handoffId === hAfter.handoffId);
      if (state === 'OFFER' || state === 'RECORD') {
        assert.ok(hEvs.length >= 1, `${state}: expected handoff events`);
        for (const ev of hEvs) {
          if (ev.typ === (state === 'OFFER' ? 'HANDOFF' : 'HANDOFF_DATA')) {
            assert.equal(ev.endState, 'FAILED(ABORTED)', `${state}: open ${ev.typ} must end FAILED(ABORTED) in same write`);
          }
        }
      }

      const combined = [...eAb.out, ...eAb.err].join('\n');
      assert.ok(combined.includes(`handoff ${id8}: aborted`), `${state}: missing aborted line in ${combined}`);
      if (state === 'STARTING' || state === 'UNCLEAR') {
        assert.equal(hAfter.startOpen, true, `${state}: startOpen must remain true`);
        assert.ok(
          combined.includes(`a session titled [wsr:${slot8}/${hAfter.seq}] may exist; the next wsr handoff new for this seat looks for it first`),
          `${state}: missing startOpen hint line in ${combined}`,
        );
      } else {
        assert.ok(combined.includes(G6_CHECK_LINE(succId)), `${state}: missing G6 check line in ${combined}`);
        assert.equal(combined.includes('ask the user to archive it'), false);
      }
    });
  }
});

test('child handoff S8b: late HANDOFF_OK after abort -> NACK HANDOFF_DISCARDED, no switch, no release; NACK frees successor reservation; predecessor seat and questions unchanged', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(41);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, childId } = ctx;

    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING, JSON.stringify(eAsk.err));
    const kw = parseKennwortFromOut(eAsk.out);
    const recFile = path.join(ws.workDir, 's8b.json');
    await writeJson(recFile, makeValidRecord());

    const newRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };
    const eNew = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING);
    const id8 = (await readJson(projFile)).handoffs[0].handoffId.slice(0, 8);

    const offerPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes: baseRoutes, clock, uuidStart: 340 });
    const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 350 });
    const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes: baseRoutes, clock, uuidStart: 360 });

    const eConf = makeEnv(ws.succHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 370 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    const lateOk = eConf.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'HANDOFF_OK').body.text;

    // Main aborts before late HANDOFF_OK arrives
    const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    // Late HANDOFF_OK arrives at main -> NACK HANDOFF_DISCARDED, no switch, no release
    const rLate = await deliverText(ws.mainHome, ws.workDir, mainId, lateOk, { routes: baseRoutes, clock, uuidStart: 390 });
    const nackPost = rLate.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'NACK');
    assert.ok(nackPost, 'expected NACK to successor');
    assert.equal(nackPost.body.text.split('\n')[2], 'reason=HANDOFF_DISCARDED');
    assert.equal(rLate.posts().filter((c) => c.path === msgsPath(childId)).length, 0, '0 POST to predecessor');

    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].sessionId, childId, 'seat must remain with predecessor');
    assert.equal(pAfter.slots[0].events.filter((e) => e.typ === 'PREDECESSOR_RELEASE').length, 0);

    // Deliver NACK to successor -> frees reservation
    const rSuccNack = await deliverText(ws.succHome, ws.workDir, succId, nackPost.body.text, { routes: baseRoutes, clock, uuidStart: 400 });
    assert.equal(rSuccNack.code, EXIT.FAIL);
    const succSess = await readJson(path.join(ws.succHome, STATE_DIR_NAME, 'sessions', `${succId}.json`));
    assert.equal(succSess.handoff, undefined, 'successor reservation must be cleared by NACK');

    // Predecessor can still ask questions and receive answers normally
    const eQ = makeEnv(ws.childHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 410 });
    assert.equal(await runCli(['question', 'Still active after abort?'], eQ.deps), EXIT.PENDING);
    const qPost = eQ.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'QUESTION');
    const rMainQ = await deliverText(ws.mainHome, ws.workDir, mainId, qPost.body.text, { routes: baseRoutes, clock, uuidStart: 420 });
    assert.equal(rMainQ.code, EXIT.OK);
    const qId = (await readJson(projFile)).questions.at(-1).questionId;
    const eAns = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 430 });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Yes, continue'], eAns.deps), EXIT.PENDING);
    assert.ok(eAns.posts().some((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'ANSWER'));
  });
});

test('child handoff S8c: overlapping HANDOFF_OK and abort under OS lock -> exactly one wins in both orders', { skip: !OS_LOCK && 'needs an OS lock', timeout: CASE_MS }, async () => {
  for (const winner of ['abort', 'ok']) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(42);
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, mainStateDir, projFile, seat, mainId, childId } = ctx;

      const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
      assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING, `${winner} ask: ${JSON.stringify(eAsk.err)}`);
      const kw = parseKennwortFromOut(eAsk.out);
      const recFile = path.join(ws.workDir, `s8c-${winner}.json`);
      await writeJson(recFile, makeValidRecord());

      const newRoutes = {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
        ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
      };
      const eNew = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
      assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING);
      const id8 = (await readJson(projFile)).handoffs[0].handoffId.slice(0, 8);

      const offerPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
      const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes: baseRoutes, clock, uuidStart: 340 });
      const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 350 });
      const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
      await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes: baseRoutes, clock, uuidStart: 360 });

      const eConf = makeEnv(ws.succHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 370 });
      assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
      const okBody = eConf.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'HANDOFF_OK').body.text;
      const okFile = path.join(ws.workDir, `s8c-ok-${winner}.txt`);
      await fsp.writeFile(okFile, okBody, 'utf8');

      const inLock = makeDeferred();
      const releaseLock = makeDeferred();

      if (winner === 'abort') {
        const eAb = makeEnv(ws.mainHome, {
          routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400,
          fsOverrides: {
            rename: async (orig, src, dst) => {
              if (!inLock.hit && normPath(dst) === normPath(projFile)) {
                inLock.hit = true;
                inLock.resolve();
                await releaseLock.promise;
              }
              return orig(src, dst);
            },
          },
        });
        const pAb = runCli(['handoff', 'abort', seat.name], eAb.deps);
        await Promise.race([inLock.promise, pAb]);
        assert.equal(inLock.hit, true, 'abort must hold lock at project rename');

        let okSettled = false;
        const eOk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420, extraDeps: { lockPollMs: 15 } });
        const pOk = runCli(['receive', '--file', okFile], eOk.deps).finally(() => { okSettled = true; });
        await realSleep(80);
        assert.equal(okSettled, false, 'HANDOFF_OK must wait while abort holds OS lock');

        releaseLock.resolve();
        const [codeAb, codeOk] = await Promise.all([pAb, pOk]);
        assert.equal(codeAb, EXIT.OK);
        assert.equal(codeOk, EXIT.FAIL);
        assert.ok(eOk.posts().some((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'NACK' && c.body.text.split('\n')[2] === 'reason=HANDOFF_DISCARDED'));
        const pFinal = await readJson(projFile);
        assert.equal(pFinal.handoffs[0].state, 'DISCARDED');
        assert.equal(pFinal.slots[0].sessionId, childId);
      } else {
        const eOk = makeEnv(ws.mainHome, {
          routes: { ...baseRoutes, [`POST ${msgsPath(succId)}`]: { status: 200, json: { ok: true } } },
          env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400,
          fsOverrides: {
            rename: async (orig, src, dst) => {
              if (!inLock.hit && normPath(dst) === normPath(projFile)) {
                inLock.hit = true;
                inLock.resolve();
                await releaseLock.promise;
              }
              return orig(src, dst);
            },
          },
        });
        const pOk = runCli(['receive', '--file', okFile], eOk.deps);
        await Promise.race([inLock.promise, pOk]);
        assert.equal(inLock.hit, true, 'HANDOFF_OK must hold lock at project rename');

        let abSettled = false;
        const eAb = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420, extraDeps: { lockPollMs: 15 } });
        const pAb = runCli(['handoff', 'abort', seat.name], eAb.deps).finally(() => { abSettled = true; });
        await realSleep(80);
        assert.equal(abSettled, false, 'abort must wait while HANDOFF_OK holds OS lock');

        releaseLock.resolve();
        const [codeOk, codeAb] = await Promise.all([pOk, pAb]);
        assert.equal(codeOk, EXIT.OK);
        assert.equal(codeAb, EXIT.REJECTED);
        assert.match(eAb.err.join('\n'), /^NO_HANDOFF:/m);
        const pFinal = await readJson(projFile);
        assert.equal(pFinal.handoffs[0].state, 'SWITCHED');
        assert.equal(pFinal.slots[0].sessionId, succId);
      }
    });
  }
});

test('child handoff S8d: abort without open handoff and after SWITCHED -> NO_HANDOFF (7), 0 HTTP, byte-identical', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(43);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;

    // 1) No open handoff -> NO_HANDOFF (7), 0 HTTP, byte-identical
    const raw1 = await fsp.readFile(projFile);
    const e1 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.root, ['handoff', 'abort', seat.name], e1.deps);
    assert.equal(await runCli(['handoff', 'abort', seat.name], e1.deps), EXIT.REJECTED, JSON.stringify(e1.err));
    assert.match(e1.err.join('\n'), /^NO_HANDOFF:/m);
    assert.equal(e1.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), raw1);

    // 2) After SWITCHED -> NO_HANDOFF (7), 0 HTTP, byte-identical
    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 310 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING);
    const kw = parseKennwortFromOut(eAsk.out);
    const recFile = path.join(ws.workDir, 's8d.json');
    await writeJson(recFile, makeValidRecord());
    const newRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };
    const eNew = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING);
    const id8 = (await readJson(projFile)).handoffs[0].handoffId.slice(0, 8);
    const offerPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes: baseRoutes, clock, uuidStart: 340 });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 350 });
    const dataPost = rAck.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes: baseRoutes, clock, uuidStart: 360 });
    const eConf = makeEnv(ws.succHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 370 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts().find((c) => headerTyp(c.body.text) === 'HANDOFF_OK').body.text, { routes: baseRoutes, clock, uuidStart: 380 });

    const raw2 = await fsp.readFile(projFile);
    const e2 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 390 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], e2.deps), EXIT.REJECTED);
    assert.match(e2.err.join('\n'), /^NO_HANDOFF:/m);
    assert.equal(e2.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), raw2);
  });
});

// ============================================================================
// S10: List (L1)
// ============================================================================

test('child handoff S10a: wsr handoff (L1) preserves existing OFFER/RECORD lines byte-identically, keeps MODEL & startOpen >24h, shows DISCARDED(REPLACED) without to & DISCARDED with to for 7d only, --json matches', { timeout: CASE_MS }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

  // 1) Existing OFFER & RECORD lines stay byte-identical
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(50);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const routes = makeSessionRoutes([
      { id: mainId, title: ctx.proj.name, computerId: COMP_MAIN },
      { id: ctx.childId, title: seat.name, computerId: COMP_SEAT },
      { id: succId, title: 'HandTarget', computerId: COMP_SEAT },
    ]);

    const eAsk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING, JSON.stringify(eAsk.err));
    const kw = parseKennwortFromOut(eAsk.out);
    const recFile = path.join(ws.workDir, 's10-exist.json');
    await writeJson(recFile, makeValidRecord());

    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eStart.deps), EXIT.PENDING);
    const hAng = (await readJson(projFile)).handoffs[0];
    const id8 = hAng.handoffId.slice(0, 8);

    const eListAng = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff'], eListAng.deps), EXIT.OK);
    assert.equal(eListAng.out.includes(`handoff ${id8} OFFER to=${succId} until=${hAng.until}`), true, `existing OFFER line must stay byte-identical in:\n${eListAng.out.join('\n')}`);

    // Advance to RECORD
    const offerPost = eStart.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 340 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 350 });

    const eListDat = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['handoff'], eListDat.deps), EXIT.OK);
    assert.equal(eListDat.out.includes(`handoff ${id8} RECORD to=${succId} until=${hAng.until}`), true, `existing RECORD line must stay byte-identical in:\n${eListDat.out.join('\n')}`);
  });

  // 2) New L1 lines: MODEL & startOpen >24h; DISCARDED(REPLACED) without to (marker for 7d); DISCARDED with to hidden >7d; --json
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succ2 = uid(51), succ3 = uid(52);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, seat, mainId, childId, slot8 } = ctx;

    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING, JSON.stringify(eAsk.err));
    const askPost = eAsk.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'WORK');
    assert.ok(askPost, 'expected ask WORK POST');
    const rChildAsk = await deliverText(ws.childHome, ws.workDir, childId, askPost.body.text, { routes: baseRoutes, clock, uuidStart: 305 });
    assert.equal(rChildAsk.code, EXIT.OK, JSON.stringify(rChildAsk.err));
    const ackAskPost = rChildAsk.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK');
    assert.ok(ackAskPost, 'expected ACK for ask WORK');
    const rMainAsk = await deliverText(ws.mainHome, ws.workDir, mainId, ackAskPost.body.text, { routes: baseRoutes, clock, uuidStart: 310 });
    assert.equal(rMainAsk.code, EXIT.OK, JSON.stringify(rMainAsk.err));
    const kw = parseKennwortFromOut(eAsk.out);
    const recFile = path.join(ws.workDir, 's10-new.json');
    await writeJson(recFile, makeValidRecord());

    // /1 -> UNCLEAR (500), then empty search after 11 min -> /1 DISCARDED(REPLACED) without to, /2 -> PATCH 500 DISCARDED(MODEL) with to=succ2
    let seq1 = 320;
    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
      extraDeps: { randomUUID: () => ['11111111', '0000', '4000', '8000', String(++seq1).padStart(12, '0')].join('-') },
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    clock.t = T0 + 11 * MIN;
    let seq2 = 340;
    const e2 = makeEnv(ws.mainHome, {
      routes: {
        ...baseRoutes,
        'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succ2, computerId: COMP_SEAT } },
        [`PATCH ${sessPath(succ2)}`]: { status: 500, json: { error: 'patch fail' } },
      },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340,
      extraDeps: { randomUUID: () => ['22222222', '0000', '4000', '8000', String(++seq2).padStart(12, '0')].join('-') },
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps), EXIT.FAIL);

    // /3 -> crash in MODEL (keeps MODEL open with to=succ3)
    const crashRes = await spawnChildScript(CRASH_STATE_SCRIPT, {
      WSR_CLI_URL: cliUrl, WSR_STATE_URL: stateUrl, WSR_HOME: ws.mainHome, WSR_ROOT: ws.root,
      WSR_MAIN_ID: mainId, WSR_SUCC_ID: succ3, WSR_TARGET_STATE: 'MODEL',
      WSR_ARGV: JSON.stringify(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw]),
    });
    assert.equal(crashRes.code, 9);

    const p = await readJson(projFile);
    const [h1, h2, h3] = p.handoffs;
    const id1 = h1.handoffId.slice(0, 8), id2 = h2.handoffId.slice(0, 8), id3 = h3.handoffId.slice(0, 8);

    // At +48h (> 24h, < 7d): MODEL (/3), DISCARDED(REPLACED) without to (/1), and DISCARDED(MODEL) with to (/2) all shown!
    clock.t = T0 + 48 * HOUR;
    const eList48 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    assert.equal(await runCli(['handoff'], eList48.deps), EXIT.OK);
    const out48 = eList48.out.join('\n');
    assert.ok(out48.includes(`handoff ${id1} DISCARDED reason=REPLACED seat=${slot8} to=- marker=[wsr:${slot8}/1]`), `missing /1 DISCARDED(REPLACED) to=- in:\n${out48}`);
    assert.ok(out48.includes(`handoff ${id2} DISCARDED reason=MODEL seat=${slot8} to=${succ2} marker=[wsr:${slot8}/2]`), `missing /2 DISCARDED(MODEL) in:\n${out48}`);
    assert.ok(out48.includes(`handoff ${id3} MODEL seat=${slot8} to=${succ3} marker=[wsr:${slot8}/3]`), `missing /3 MODEL (>24h) in:\n${out48}`);

    const eJson48 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 410 });
    assert.equal(await runCli(['handoff', '--json'], eJson48.deps), EXIT.OK);
    const parsed48 = JSON.parse(eJson48.out.join('\n'));
    assert.equal(parsed48.handoffs.length, 3, `--json must include same 3 entries, got ${JSON.stringify(parsed48)}`);
    assert.equal(parsed48.handoffs.find((x) => x.handoffId === h1.handoffId)?.marker, `[wsr:${slot8}/1]`);
    assert.equal(parsed48.handoffs.find((x) => x.handoffId === h2.handoffId)?.marker, `[wsr:${slot8}/2]`);
    assert.equal(parsed48.handoffs.find((x) => x.handoffId === h3.handoffId)?.marker, `[wsr:${slot8}/3]`);

    // At +8 days (> 7d): /1 and /2 (DISCARDED) disappear; /3 (MODEL) still shown without time limit!
    clock.t = T0 + 8 * DAY;
    const eList8d = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['handoff'], eList8d.deps), EXIT.OK);
    const out8d = eList8d.out.join('\n');
    assert.equal(out8d.includes(id1), false, '/1 DISCARDED(REPLACED) must disappear after 7 days');
    assert.equal(out8d.includes(id2), false, '/2 DISCARDED(MODEL) with to must disappear after 7 days');
    assert.ok(out8d.includes(`handoff ${id3} MODEL seat=${slot8} to=${succ3} marker=[wsr:${slot8}/3]`), '/3 MODEL must stay visible without time limit');

    // Also verify startOpen stays visible >24h and >7d (abort /3? No: fresh startOpen check with UNCLEAR)
    const eAb3 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 430 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb3.deps), EXIT.OK);
    const e4 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 440,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e4.deps), EXIT.PENDING);
    const h4 = (await readJson(projFile)).handoffs.at(-1);
    const id4 = h4.handoffId.slice(0, 8);
    clock.t = T0 + 18 * DAY;
    const eList18d = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['handoff'], eList18d.deps), EXIT.OK);
    const out18d = eList18d.out.join('\n');
    assert.ok(out18d.includes(`handoff ${id4} UNCLEAR seat=${slot8} to=- marker=[wsr:${slot8}/${h4.seq}] start=open`), `startOpen entry must remain visible after >24h / >7d in:\n${out18d}`);
  });
});
