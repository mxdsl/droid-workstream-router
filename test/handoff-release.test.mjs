import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { switchByHand } from './helpers/main-handoff.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for child handoff — S5 (release: V1, V2, A4, copy cut), S6 (predecessor side: V3), S9 (full run: done_when).

const IS_WIN = process.platform === 'win32';
const FAKE_KEY = 'test-key-not-real';
const DOT_FACTORY = '.' + 'factory';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 60000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT = 'comp-seat';

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-alt    Alternate model',
  '',
].join('\n');

const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const sessPath = (id) => `/api/v0/sessions/${id}`;
const msgsPath = (id) => `/api/v0/sessions/${id}/messages`;
const headerTyp = (text) => parseHeader(String(text ?? '').split('\n')[0])?.typ ?? null;

const expectedA4 = (projName, handoffId, toId) => [
  `project=${projName}`,
  `handoff=${handoffId} successor=${toId}`,
  '',
  'This role moved to the successor session. Do not continue work for it. Run `wsr archive-self`; if it cannot archive this session, show its output to the user.',
].join('\n');

function normPath(p) {
  const r = path.resolve(String(p));
  return IS_WIN ? r.toLowerCase() : r;
}

function isInsideDir(target, dir) {
  const t = normPath(target);
  const d = normPath(dir);
  return t === d || t.startsWith(d + path.sep);
}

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
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hrel-'));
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

function makeRecordingFs(stateDir, overrides = {}, timeline = null) {
  const renames = [];
  const projWrites = [];
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = async (...args) => {
      if (name === 'rename' && args.length >= 2 && isInsideDir(args[1], stateDir)) {
        const rel = path.relative(stateDir, String(args[1])).replace(/\\/g, '/');
        renames.push(rel);
        if (rel.startsWith('projects/') && rel.endsWith('.json')) {
          try {
            const snap = JSON.parse(await fsp.readFile(String(args[0]), 'utf8'));
            projWrites.push({ rel, snap });
            if (timeline) timeline.push({ kind: 'projWrite', rel, snap });
          } catch {}
        }
      }
      if (overrides[name]) return overrides[name]((...a) => fsp[name](...a), ...args);
      return fsp[name](...args);
    };
  }
  return { fs: wrapped, renames, projWrites };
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
    renames: recFs.renames, projWrites: recFs.projWrites,
    calls: recFetch.calls,
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    deletes: () => recFetch.calls.filter((c) => c.method === 'DELETE'),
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

function extractBodyText(postBodyText) {
  const lines = String(postBodyText ?? '').replace(/\r\n/g, '\n').split('\n');
  const hdr = parseHeader(lines[0]);
  assert.ok(hdr, `expected valid [wsr/1 ...] header, got: ${lines[0]}`);
  if (hdr.kind === 'reply') return { hdr, text: lines.slice(2).join('\n') };
  assert.equal(lines[1], '');
  assert.match(lines[2], /^From ".+" \(Workstream-Router\)$/);
  assert.equal(lines[3], '');
  return { hdr, text: lines.slice(4).join('\n') };
}

async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

async function writeJson(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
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

async function deliverText(homeDir, workDir, targetSessionId, text, {
  routes, clock, uuidStart = 900, cliFn = runCli, timeline = null, extraDeps = {},
} = {}) {
  const msgFile = path.join(workDir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: targetSessionId }, clock, uuidStart, timeline, extraDeps });
  assertStateInTemp(path.dirname(homeDir), ['receive', '--file', msgFile], e.deps);
  const code = await cliFn(['receive', '--file', msgFile], e.deps);
  return { code, msgFile, ...e };
}

function makeValidRecord(overrides = {}) {
  return {
    task: 'Complete seat handoff work',
    status: 'Core checks done',
    work_state_ref: 'branch feat/release commit dead123',
    evidence_ref: 'node --test green (50 pass)',
    next_step: 'Finalize release test',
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
  seatName = 'Worker', projectName = 'RelProj',
  clock = { t: T0 }, seatHost = COMP_SEAT, orchestratorModel = 'model-orch',
} = {}) {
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

    const assignPost = eAdd.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'ASSIGN');
    assert.ok(assignPost, 'expected ASSIGN POST');
    const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 140 });
    assert.equal(rAssign.code, EXIT.OK, JSON.stringify(rAssign.err));
    const ackAssign = rAssign.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK');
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

async function askAndAnswer(ws, {
  routes, projFile, mainId, askerHome, askerId, qText, ansText, clock, uuidBase = 240, confirmAnswer = false,
}) {
  const eQ = makeEnv(askerHome, { routes, env: { FACTORY_SESSION_ID: askerId }, clock, uuidStart: uuidBase });
  assertStateInTemp(ws.root, ['question', qText], eQ.deps);
  const codeQ = await runCli(['question', qText], eQ.deps);
  assert.ok(codeQ === EXIT.OK || codeQ === EXIT.PENDING, `question failed (${codeQ}): ${JSON.stringify(eQ.err)}`);
  const qPost = eQ.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'QUESTION');
  assert.ok(qPost, 'expected QUESTION POST to main');
  const rMainQ = await deliverText(ws.mainHome, ws.workDir, mainId, qPost.body.text, { routes, clock, uuidStart: uuidBase + 5 });
  assert.equal(rMainQ.code, EXIT.OK, JSON.stringify(rMainQ.err));
  const pAfterQ = await readJson(projFile);
  const qEntry = pAfterQ.questions.at(-1);
  assert.ok(qEntry, 'expected stored question');

  const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase + 10 });
  assertStateInTemp(ws.root, ['answer', qEntry.questionId], eAns.deps);
  const codeAns = await runCli(['answer', qEntry.questionId, '--source', 'user', ansText], eAns.deps);
  assert.ok(codeAns === EXIT.OK || codeAns === EXIT.PENDING, `answer failed (${codeAns}): ${JSON.stringify(eAns.err)}`);
  const ansPost = eAns.posts().find((c) => c.path === msgsPath(askerId) && headerTyp(c.body.text) === 'ANSWER');
  assert.ok(ansPost, 'expected ANSWER POST');
  const ansEvId = extractBodyText(ansPost.body.text).hdr.eventId;

  if (confirmAnswer) {
    const rChildAns = await deliverText(askerHome, ws.workDir, askerId, ansPost.body.text, { routes, clock, uuidStart: uuidBase + 15 });
    assert.equal(rChildAns.code, EXIT.OK, JSON.stringify(rChildAns.err));
    const ackAns = rChildAns.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK');
    assert.ok(ackAns, 'expected ACK for ANSWER');
    await deliverText(ws.mainHome, ws.workDir, mainId, ackAns.body.text, { routes, clock, uuidStart: uuidBase + 20 });
  }
  return { questionId: qEntry.questionId, ansEvId, ansPost };
}

// Drives a real handoff new -> HANDOFF -> ACK -> HANDOFF_DATA -> confirm -> returns HANDOFF_OK body ready for main.
async function driveNewToConfirm(ws, ctx, {
  succId = uid(3), succHost = COMP_SEAT, model = 'model-orch', extraModelArg = null,
  record = makeValidRecord(), clock = ctx.clock, uuidBase = 400, alreadyAskedKw = null,
} = {}) {
  const { routes: baseRoutes, projFile, seat, mainId } = ctx;
  let kw = alreadyAskedKw;
  if (!kw) {
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: uuidBase });
    assert.equal(rAsk.code, EXIT.PENDING, `handoff ask failed (${rAsk.code}): ${JSON.stringify(rAsk.err)}`);
    kw = parsePasscodeFromOut(rAsk.out);
  }
  const recFile = await writeRecordFile(ws.workDir, `rec-${uuidBase}.json`, record);
  const newRoutes = {
    ...baseRoutes,
    'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: succHost } },
    ...makeModelCheckRoutes(succId, { answerModelId: model }),
  };
  const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, ...(extraModelArg ? ['--model', extraModelArg] : [])];
  const eNew = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: uuidBase + 20 });
  assertStateInTemp(ws.root, argv, eNew.deps);
  const codeNew = await runCli(argv, eNew.deps);
  assert.equal(codeNew, EXIT.PENDING, `handoff new failed (${codeNew}): ${JSON.stringify(eNew.err)}`);
  const handoffPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
  assert.ok(handoffPost, 'expected HANDOFF POST to successor');

  const pOffer = await readJson(projFile);
  const handoff = pOffer.handoffs.at(-1);
  const id8 = handoff.handoffId.slice(0, 8);

  const succRoutes = makeSessionRoutes([
    { id: mainId, title: pOffer.name, computerId: COMP_MAIN },
    { id: ctx.childId, title: seat.name, computerId: COMP_SEAT },
    { id: succId, title: `${seat.name} [wsr:${ctx.slot8}/${handoff.seq}]`, computerId: succHost },
  ]);

  const rOffer = await deliverText(ws.succHome, ws.workDir, succId, handoffPost.body.text, { routes: succRoutes, clock, uuidStart: uuidBase + 40 });
  assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
  const ackOffer = rOffer.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK');
  assert.ok(ackOffer, 'expected ACK for HANDOFF');

  const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer.body.text, { routes: succRoutes, clock, uuidStart: uuidBase + 50 });
  assert.equal(rMainAck.code, EXIT.OK, JSON.stringify(rMainAck.err));
  const dataPost = rMainAck.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
  assert.ok(dataPost, 'expected HANDOFF_DATA POST to successor');

  const rData = await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes: succRoutes, clock, uuidStart: uuidBase + 60 });
  assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
  const ackData = rData.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK');
  if (ackData) await deliverText(ws.mainHome, ws.workDir, mainId, ackData.body.text, { routes: succRoutes, clock, uuidStart: uuidBase + 70 });

  const eConf = makeEnv(ws.succHome, { routes: succRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: uuidBase + 80 });
  assertStateInTemp(ws.root, ['handoff', 'confirm', id8], eConf.deps);
  const codeConf = await runCli(['handoff', 'confirm', id8], eConf.deps);
  assert.equal(codeConf, EXIT.PENDING, `handoff confirm failed (${codeConf}): ${JSON.stringify(eConf.err)}`);
  const okPost = eConf.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'HANDOFF_OK');
  assert.ok(okPost, 'expected HANDOFF_OK POST to main');

  return { kw, recFile, handoff, id8, succId, succRoutes, okBody: okPost.body.text, dataPost };
}

// ============================================================================
// S5: Release (V1, V2, A4)
// ============================================================================

test('child handoff S5a: HANDOFF_OK switch stores fromHost, orchestrator model, and 1 PREDECESSOR_RELEASE (RELEASE header, A4 text); POST order copies->release->ACK; repeat HANDOFF_OK makes no 2nd release; ACK/NACK keeps seat ACTIVE (catches M12)', { timeout: CASE_MS }, async () => {
  // 1) Full switch + POST order + repeat HANDOFF_OK + predecessor ACK
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(3);
    const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_SEAT, orchestratorModel: 'model-orch' });
    const { projFile, mainId, childId, seat } = ctx;

    const rAsk = await runAsk(ws, { routes: ctx.routes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    // Send a post-ask ANSWER so the switch produces at least one copy before PREDECESSOR_RELEASE
    await askAndAnswer(ws, {
      routes: ctx.routes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Need detail?', ansText: 'Use spec rule A4', clock, uuidBase: 320, confirmAnswer: false,
    });

    const flow = await driveNewToConfirm(ws, ctx, {
      succId, model: 'model-alt', extraModelArg: 'model-alt', clock, uuidBase: 400, alreadyAskedKw: kw,
    });

    // Before HANDOFF_OK (in RECORD): zero PREDECESSOR_RELEASE events exist (catches M12)
    const pBefore = await readJson(projFile);
    assert.equal(pBefore.slots[0].events.filter((e) => e.typ === 'PREDECESSOR_RELEASE').length, 0, '0 PREDECESSOR_RELEASE before switch (M12)');

    const timeline = [];
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, flow.okBody, {
      routes: flow.succRoutes, clock, uuidStart: 500, timeline,
    });
    assert.equal(rSw.code, EXIT.OK, JSON.stringify(rSw.err));

    // Switch project write must contain fromHost, orchestrator model, slot.request=null, and exactly 1 PREDECESSOR_RELEASE
    const swWrite = rSw.projWrites.find((w) => w.snap.handoffs?.some((h) => h.handoffId === flow.handoff.handoffId && h.state === 'SWITCHED'));
    assert.ok(swWrite, 'expected project write transitioning handoff to SWITCHED');
    // PREDECESSOR_RELEASE is first written in the switch write itself, never in an earlier write (S5; catches M12)
    const firstReleaseWrite = rSw.projWrites.findIndex((w) => w.snap.slots?.some((s) => s.events?.some((e) => e.typ === 'PREDECESSOR_RELEASE')));
    assert.equal(firstReleaseWrite, rSw.projWrites.indexOf(swWrite), 'PREDECESSOR_RELEASE must first be written in the switch write, not before it (M12)');
    const hSw = swWrite.snap.handoffs.find((h) => h.handoffId === flow.handoff.handoffId);
    const slotSw = swWrite.snap.slots[0];
    assert.equal(hSw.fromHost, COMP_SEAT, 'switch write must store fromHost');
    assert.equal(slotSw.models?.orchestrator, 'model-alt', 'switch write must adopt entry.model as slot.models.orchestrator');
    assert.equal(slotSw.request, null, 'switch write must clear slot.request');

    const releaseEvents = slotSw.events.filter((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.equal(releaseEvents.length, 1, 'switch write must store exactly 1 PREDECESSOR_RELEASE event');
    const relEv = releaseEvents[0];
    assert.equal(hSw.predecessorRelease, relEv.eventId, 'handoff.predecessorRelease must equal PREDECESSOR_RELEASE eventId');
    assert.equal(relEv.handoffId, flow.handoff.handoffId);
    assert.equal(relEv.target.sessionId, childId);
    const relParsed = extractBodyText(relEv.body);
    assert.equal(relParsed.hdr.typ, 'RELEASE', 'wire header of PREDECESSOR_RELEASE must be RELEASE');
    assert.equal(relParsed.text, expectedA4(pBefore.name, flow.handoff.handoffId, succId), 'PREDECESSOR_RELEASE text must equal exact A4');

    // POST order: copies -> release -> ACK
    const posts = timeline.filter((t) => t.kind === 'fetch' && t.method === 'POST');
    const idxCopy = posts.findIndex((p) => p.path === msgsPath(succId) && headerTyp(p.body?.text) === 'ANSWER');
    const idxRel = posts.findIndex((p) => p.path === msgsPath(childId) && headerTyp(p.body?.text) === 'RELEASE');
    const idxAck = posts.findIndex((p) => p.path === msgsPath(succId) && headerTyp(p.body?.text) === 'ACK');
    assert.ok(idxCopy >= 0 && idxRel >= 0 && idxAck >= 0, `expected copy, release, ACK POSTs, got copy=${idxCopy} rel=${idxRel} ack=${idxAck}`);
    assert.ok(idxCopy < idxRel && idxRel < idxAck, `expected POST order copies -> release -> ACK, got copy=${idxCopy} rel=${idxRel} ack=${idxAck}`);

    // Repeated HANDOFF_OK (same eventId and fresh eventId) -> 0 second PREDECESSOR_RELEASE, 0 POST to predecessor (catches M12)
    const rRep1 = await deliverText(ws.mainHome, ws.workDir, mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 520 });
    assert.equal(rRep1.code, EXIT.OK);
    assert.equal(rRep1.posts().filter((c) => c.path === msgsPath(childId)).length, 0, 'repeat HANDOFF_OK (same id) must make 0 POST to predecessor (M12)');

    const ok2 = buildMessage({
      typ: 'HANDOFF_OK', eventId: uid(525), projectId: pBefore.projectId, from: succId, target: mainId,
      roleId: seat.roleId, name: 'Succ', text: `handoff=${flow.handoff.handoffId} seq=${flow.handoff.seq}`,
    }).body;
    const rRep2 = await deliverText(ws.mainHome, ws.workDir, mainId, ok2, { routes: flow.succRoutes, clock, uuidStart: 530 });
    assert.equal(rRep2.code, EXIT.OK);
    assert.equal(rRep2.posts().filter((c) => c.path === msgsPath(childId)).length, 0, 'repeat HANDOFF_OK (new id) must make 0 POST to predecessor (M12)');
    assert.equal((await readJson(projFile)).slots[0].events.filter((e) => e.typ === 'PREDECESSOR_RELEASE').length, 1, 'still exactly 1 PREDECESSOR_RELEASE (M12)');

    // Predecessor ACK ends PREDECESSOR_RELEASE; seat stays ACTIVE with successor and NEVER becomes RELEASED
    const ackFromPred = buildReply({ typ: 'ACK', ref: relEv.eventId, from: childId, target: mainId });
    const rAckPred = await deliverText(ws.mainHome, ws.workDir, mainId, ackFromPred, { routes: flow.succRoutes, clock, uuidStart: 540 });
    assert.equal(rAckPred.code, EXIT.OK);
    const pAfterAck = await readJson(projFile);
    assert.equal(pAfterAck.slots[0].state, 'ACTIVE', 'predecessor ACK must keep seat ACTIVE');
    assert.equal(pAfterAck.slots[0].sessionId, succId);
    assert.equal(pAfterAck.slots[0].events.find((e) => e.eventId === relEv.eventId).endState, 'CONFIRMED');
  });

  // 2) Predecessor NACK ends PREDECESSOR_RELEASE; seat STILL stays ACTIVE with successor and NEVER becomes RELEASED
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(4);
    const ctx = await setupActiveProject(ws, { clock });
    const flow = await driveNewToConfirm(ws, ctx, { succId, clock, uuidBase: 400 });
    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const relEv = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.ok(relEv);

    const nackFromPred = buildReply({ typ: 'NACK', ref: relEv.eventId, from: ctx.childId, target: ctx.mainId, reason: 'UNASSIGNED' });
    const rNack = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, nackFromPred, { routes: flow.succRoutes, clock, uuidStart: 520 });
    assert.equal(rNack.code, EXIT.FAIL);
    const pAfter = await readJson(ctx.projFile);
    assert.equal(pAfter.slots[0].state, 'ACTIVE', 'predecessor NACK must keep seat ACTIVE, never RELEASED');
    assert.equal(pAfter.slots[0].sessionId, succId);
    assert.match(pAfter.slots[0].events.find((e) => e.eventId === relEv.eventId).endState ?? '', /^FAILED/);
  });
});

const CRASH_SWITCH_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const { resolveStateDir } = await import(process.env.WSR_STATE_URL);

const home = process.env.WSR_HOME;
const tmpRoot = process.env.WSR_ROOT;
const mainId = process.env.WSR_MAIN_ID;
const childId = process.env.WSR_CHILD_ID;
const mode = process.env.WSR_MODE;
const markerFile = process.env.WSR_MARKER_FILE;
const argv = JSON.parse(process.env.WSR_ARGV);
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const bin = process.platform === 'win32' ? 'C:\\\\fake-bin' : '/fake-bin';
const prog = path.join(bin, process.platform === 'win32' ? 'droid.exe' : 'droid');
let seq = 600;
let releasePostCount = 0;
let releaseBody = null;
const saveMarker = async () => {
  await fsp.writeFile(markerFile, JSON.stringify({ releasePostCount, releaseBody }), 'utf8');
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
    if (mode === 'after-switch-before-post' && snap?.handoffs?.some((h) => h.state === 'SWITCHED')) {
      await saveMarker();
      process.exit(9);
    }
    return res;
  },
};

const fetch = async (url, init = {}) => {
  const u = new URL(url);
  const m = (init.method || 'GET').toUpperCase();
  const body = init.body ? JSON.parse(init.body) : null;
  if (m === 'POST' && u.pathname === '/api/v0/sessions/' + childId + '/messages' && String(body?.text ?? '').startsWith('[wsr/1 RELEASE ')) {
    releasePostCount += 1;
    releaseBody = body.text;
    await saveMarker();
    if (mode === 'after-release-post-before-save') process.exit(9);
  }
  const raw = JSON.stringify({ ok: true });
  return { ok: true, status: 200, text: async () => raw, json: async () => ({ ok: true }) };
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

test('child handoff S5a2: seat handoff while the predecessor has not confirmed a main change: the release comes from the main it knows, its MAIN_SWITCH ends, the main change completes, late replies are harmless', { timeout: CASE_MS }, async () => {
  for (const received of [false, true]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 }, label = received ? 'MAIN_SWITCH received, ACK late' : 'MAIN_SWITCH not received';
      const ctx = await setupActiveProject(ws, { clock });
      const { projFile, mainId: oldMain, childId, seat, mainStateDir } = ctx;
      const newMain = uid(4);
      const rAsk = await runAsk(ws, { routes: ctx.routes, mainId: oldMain, seatName: seat.name, clock, uuidStart: 300 });
      const kw = parsePasscodeFromOut(rAsk.out);

      const { mainSwitchEventIds: [mwId], takeoverEventId } = await switchByHand({
        stateDir: mainStateDir, successorId: newMain, at: new Date(clock.t).toISOString(),
      });
      const oldMainRoute = { [`POST ${msgsPath(oldMain)}`]: { status: 200, json: { ok: true } } };
      const newMainRoute = { [`POST ${msgsPath(newMain)}`]: { status: 200, json: { ok: true } } };
      const routes = { ...ctx.routes, ...newMainRoute };
      const slotEvent = async (match) => (await readJson(projFile)).slots[0].events.find(match);

      let lateAck = null;
      if (received) {
        const rMw = await deliverText(ws.childHome, ws.workDir, childId, (await slotEvent((e) => e.eventId === mwId)).body, { routes, clock, uuidStart: 330 });
        assert.equal(rMw.code, EXIT.OK, JSON.stringify(rMw.err));
        lateAck = rMw.posts().find((c) => c.path === msgsPath(newMain) && headerTyp(c.body.text) === 'ACK').body.text;
      }

      const flow = await driveNewToConfirm(ws, { ...ctx, routes, mainId: newMain }, { clock, uuidBase: 400, alreadyAskedKw: kw });
      const swRoutes = { ...flow.succRoutes, ...oldMainRoute };
      const rSw = await deliverText(ws.mainHome, ws.workDir, newMain, flow.okBody, { routes: swRoutes, clock, uuidStart: 600 });
      assert.equal(rSw.code, EXIT.OK, `${label}: ${JSON.stringify(rSw.err)}`);
      const mwEnded = await slotEvent((e) => e.eventId === mwId);
      assert.equal(mwEnded.state, 'DONE', label);
      assert.equal(mwEnded.endState, 'FAILED(SWITCHED)', label);
      assert.equal((await readJson(projFile)).slots[0].mainSwitch ?? null, null, label);

      const relEv = await slotEvent((e) => e.typ === 'PREDECESSOR_RELEASE');
      assert.equal(parseHeader(relEv.header).from, oldMain, label);
      const rRel = await deliverText(ws.childHome, ws.workDir, childId, relEv.body, { routes: swRoutes, clock, uuidStart: 620 });
      assert.equal(rRel.code, EXIT.OK, `${label}: ${JSON.stringify(rRel.err)}`);
      assert.equal((await readJson(path.join(ws.childHome, STATE_DIR_NAME, 'sessions', `${childId}.json`))).membership ?? null, null, label);
      const relAck = rRel.posts().find((c) => c.path === msgsPath(oldMain) && headerTyp(c.body.text) === 'ACK');
      const rRelAck = await deliverText(ws.mainHome, ws.workDir, oldMain, relAck.body.text, { routes: swRoutes, clock, uuidStart: 640 });
      assert.equal(rRelAck.code, EXIT.OK, `${label}: ${JSON.stringify(rRelAck.err)}`);
      assert.equal((await slotEvent((e) => e.typ === 'PREDECESSOR_RELEASE')).endState, 'CONFIRMED', label);

      if (lateAck) {
        const rLate = await deliverText(ws.mainHome, ws.workDir, newMain, lateAck, { routes: swRoutes, clock, uuidStart: 660 });
        assert.equal(rLate.code, EXIT.OK, `${label}: ${JSON.stringify(rLate.out)}`);
        assert.equal((await slotEvent((e) => e.eventId === mwId)).endState, 'CONFIRMED', label);
      }

      const takeAck = buildReply({ typ: 'ACK', ref: takeoverEventId, from: newMain, target: oldMain });
      await deliverText(ws.mainHome, ws.workDir, oldMain, takeAck, { routes: swRoutes, clock, uuidStart: 680 });
      const p = await readJson(projFile);
      assert.equal(typeof p.handoffs.find((h) => h.kind === 'main').completedAt, 'string', `${label}: main change must complete`);
      assert.equal(p.slots[0].state, 'ACTIVE', label);
      assert.equal(p.slots[0].sessionId, flow.succId, label);
    });
  }
});

test('child handoff S5b: child process exit after switch write before release POST -> next tick sends PREDECESSOR_RELEASE once; retries continue while project is closing and with released seat', { timeout: CASE_MS }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

  // 1) Process end after switch write and before release POST -> next tick sends once
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(3);
    const ctx = await setupActiveProject(ws, { clock });
    const flow = await driveNewToConfirm(ws, ctx, { succId, clock, uuidBase: 400 });
    const okFile = path.join(ws.workDir, 's5b-ok.txt');
    await fsp.writeFile(okFile, flow.okBody, 'utf8');
    const markerFile = path.join(ws.workDir, 's5b-marker.json');

    const res = await spawnChildScript(CRASH_SWITCH_SCRIPT, {
      WSR_CLI_URL: cliUrl, WSR_STATE_URL: stateUrl, WSR_HOME: ws.mainHome, WSR_ROOT: ws.root,
      WSR_MAIN_ID: ctx.mainId, WSR_CHILD_ID: ctx.childId, WSR_MODE: 'after-switch-before-post',
      WSR_MARKER_FILE: markerFile, WSR_ARGV: JSON.stringify(['receive', '--file', okFile]),
    });
    assert.equal(res.code, 9, `expected child exit 9, got ${res.code}; stderr=${res.stderr}`);
    assert.equal((await readJson(markerFile)).releasePostCount, 0);
    const pCrash = await readJson(ctx.projFile);
    const relEv = pCrash.slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.ok(relEv, 'PREDECESSOR_RELEASE must be stored after switch write');
    assert.equal(relEv.attempts.length, 0);

    const eTick1 = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 620 });
    assert.equal(await runCli(['tick'], eTick1.deps), EXIT.OK);
    const relPosts1 = eTick1.posts().filter((c) => c.path === msgsPath(ctx.childId) && headerTyp(c.body?.text) === 'RELEASE');
    assert.equal(relPosts1.length, 1, 'next tick must send PREDECESSOR_RELEASE once');
    assert.equal(extractBodyText(relPosts1[0].body.text).hdr.eventId, relEv.eventId);

    // 5 min later (before retry interval) -> 0 POST
    clock.t = T0 + 5 * MIN;
    const eTick2 = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 640 });
    assert.equal(await runCli(['tick'], eTick2.deps), EXIT.OK);
    assert.equal(eTick2.posts().filter((c) => c.path === msgsPath(ctx.childId)).length, 0);
  });

  // 2) Retries continue with a released seat (RELEASED) and while project is closing
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(5);
    const ctx = await setupActiveProject(ws, { clock });
    const flow = await driveNewToConfirm(ws, ctx, { succId, clock, uuidBase: 400 });
    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const ackSw = rSw.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'ACK');
    await deliverText(ws.succHome, ws.workDir, succId, ackSw.body.text, { routes: flow.succRoutes, clock, uuidStart: 510 });

    // Release successor seat -> seat becomes RELEASED while predecessor PREDECESSOR_RELEASE is still open
    const eRel = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['team', 'release', ctx.seat.name], eRel.deps), EXIT.OK);
    const succRelPost = eRel.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'RELEASE');
    assert.ok(succRelPost);
    const rSuccRel = await deliverText(ws.succHome, ws.workDir, succId, succRelPost.body.text, { routes: flow.succRoutes, clock, uuidStart: 530 });
    await deliverText(ws.mainHome, ws.workDir, ctx.mainId, rSuccRel.posts()[0].body.text, { routes: flow.succRoutes, clock, uuidStart: 540 });
    assert.equal((await readJson(ctx.projFile)).slots[0].state, 'RELEASED');

    // +12 min: tick retries PREDECESSOR_RELEASE even though seat is RELEASED
    clock.t = T0 + 12 * MIN;
    const eTickRel = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 550 });
    assert.equal(await runCli(['tick'], eTickRel.deps), EXIT.OK);
    assert.equal(eTickRel.posts().filter((c) => c.path === msgsPath(ctx.childId) && headerTyp(c.body?.text) === 'RELEASE').length, 1, 'PREDECESSOR_RELEASE must retry with RELEASED seat');

    // Trigger real closing via archived main evidence + home list without main
    await writeLocalArchiveEvidence(ws.mainHome, ctx.mainId, new Date(clock.t).toISOString());
    const closingRoutes = {
      ...flow.succRoutes,
      'GET /api/v0/sessions/workstreams/home': { status: 200, json: { workstreams: [], pagination: { hasMore: false, nextCursor: null } } },
    };
    clock.t = T0 + 25 * MIN;
    const eTickClose = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 560 });
    assert.equal(await runCli(['tick'], eTickClose.deps), EXIT.OK);
    assert.ok((await readJson(ctx.projFile)).closing, 'project must enter closing state');
    assert.equal(eTickClose.posts().filter((c) => c.path === msgsPath(ctx.childId) && headerTyp(c.body?.text) === 'RELEASE').length, 1, 'PREDECESSOR_RELEASE must retry while project is closing');
  });
});

test('child handoff S5c: closing waits for open PREDECESSOR_RELEASE (auto-close after deadline -> unconfirmed (UNVERIFIABLE) + did not confirm; wsr project close -> closed:false + V2 line, then closes with final archive) (catches M13)', { timeout: CASE_MS }, async () => {
  // 1) Auto-close via closing project waits until PREDECESSOR_RELEASE deadline -> unconfirmed (UNVERIFIABLE) -> closes -> V5 did not confirm
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(6);
    const ctx = await setupActiveProject(ws, { clock });
    const flow = await driveNewToConfirm(ws, ctx, { succId, clock, uuidBase: 400 });
    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const ackSw = rSw.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'ACK');
    await deliverText(ws.succHome, ws.workDir, succId, ackSw.body.text, { routes: flow.succRoutes, clock, uuidStart: 510 });

    // Release successor seat so only PREDECESSOR_RELEASE keeps the project open
    const eRel = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 520 });
    await runCli(['team', 'release', ctx.seat.name], eRel.deps);
    const rSuccRel = await deliverText(ws.succHome, ws.workDir, succId, eRel.posts().find((c) => c.path === msgsPath(succId)).body.text, { routes: flow.succRoutes, clock, uuidStart: 530 });
    await deliverText(ws.mainHome, ws.workDir, ctx.mainId, rSuccRel.posts()[0].body.text, { routes: flow.succRoutes, clock, uuidStart: 540 });

    // Main archived -> tick starts closing, must NOT close while PREDECESSOR_RELEASE is open (catches M13)
    await writeLocalArchiveEvidence(ws.mainHome, ctx.mainId, new Date(T0 + 15 * MIN).toISOString());
    const closingRoutes = {
      ...flow.succRoutes,
      [`GET ${msgsPath(ctx.childId)}`]: { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } },
      'GET /api/v0/sessions/workstreams/home': { status: 200, json: { workstreams: [], pagination: { hasMore: false, nextCursor: null } } },
    };
    clock.t = T0 + 20 * MIN;
    const eT1 = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 550 });
    assert.equal(await runCli(['tick'], eT1.deps), EXIT.OK);
    const pOpen = await readJson(ctx.projFile);
    assert.ok(pOpen.closing, 'project should be closing');
    assert.notEqual(pOpen.status, 'CLOSED', 'project must stay open while PREDECESSOR_RELEASE is open (M13)');

    // After 60-min deadline -> PREDECESSOR_RELEASE ends unconfirmed (UNVERIFIABLE), project closes, V5 reports did not confirm
    clock.t = T0 + 65 * MIN;
    const eT2 = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 560 });
    assert.equal(await runCli(['tick'], eT2.deps), EXIT.UNPROVEN);
    const pClosed = await readJson(ctx.projFile);
    assert.equal(pClosed.status, 'CLOSED', 'project must close once PREDECESSOR_RELEASE ends');
    const relEv = pClosed.slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.equal(relEv.endState, 'UNVERIFIABLE');
    assert.equal(pClosed.handoffs[0].archive?.status, 'NOT_RELEASED');

    const eSt = makeEnv(ws.mainHome, { routes: closingRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 570 });
    await runCli(['status'], eSt.deps);
    assert.ok(
      eSt.out.join('\n').includes(`handoff ${flow.id8}: predecessor ${ctx.childId} did not confirm the release; ask the user to archive it in the Factory app`),
      `expected V5 did not confirm line in:\n${eSt.out.join('\n')}`,
    );
  });

  // 2) wsr project close with released seat and open PREDECESSOR_RELEASE (R2-06) -> closed:false + V2 line, then closes with final archive
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(7);
    const ctx = await setupActiveProject(ws, { clock });
    const flow = await driveNewToConfirm(ws, ctx, { succId, clock, uuidBase: 400 });
    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const ackSw = rSw.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'ACK');
    await deliverText(ws.succHome, ws.workDir, succId, ackSw.body.text, { routes: flow.succRoutes, clock, uuidStart: 510 });

    const eRel = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 520 });
    await runCli(['team', 'release', ctx.seat.name], eRel.deps);
    const rSuccRel = await deliverText(ws.succHome, ws.workDir, succId, eRel.posts().find((c) => c.path === msgsPath(succId)).body.text, { routes: flow.succRoutes, clock, uuidStart: 530 });
    await deliverText(ws.mainHome, ws.workDir, ctx.mainId, rSuccRel.posts()[0].body.text, { routes: flow.succRoutes, clock, uuidStart: 540 });

    const relEv = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    const ev8 = relEv.eventId.slice(0, 8);
    const from8 = ctx.childId.slice(0, 8);

    const eCl = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 550 });
    const codeCl = await runCli(['project', 'close'], eCl.deps);
    assert.equal(codeCl, EXIT.REJECTED, `project close with open PREDECESSOR_RELEASE must exit 7 (M13), got ${codeCl}`);
    assert.notEqual((await readJson(ctx.projFile)).status, 'CLOSED');
    const clCombined = [...eCl.out, ...eCl.err].join('\n');
    assert.ok(
      clCombined.includes(`release ${ev8} to predecessor ${from8} is still open; run wsr project close again after it ends (at most 60 minutes)`),
      `expected V2 close blocker line in:\n${clCombined}`,
    );

    const eClJson = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 560 });
    const codeClJson = await runCli(['project', 'close', '--json'], eClJson.deps);
    assert.equal(codeClJson, EXIT.REJECTED);
    assert.equal(JSON.parse(eClJson.out.join('\n')).closed, false);

    // End PREDECESSOR_RELEASE via predecessor ACK -> now project close succeeds and sets final archive
    const ackPred = buildReply({ typ: 'ACK', ref: relEv.eventId, from: ctx.childId, target: ctx.mainId });
    await deliverText(ws.mainHome, ws.workDir, ctx.mainId, ackPred, { routes: flow.succRoutes, clock, uuidStart: 570 });

    const eClOk = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 580 });
    assert.equal(await runCli(['project', 'close'], eClOk.deps), EXIT.OK, JSON.stringify(eClOk.err));
    const pDone = await readJson(ctx.projFile);
    assert.equal(pDone.status, 'CLOSED');
    assert.equal(pDone.handoffs[0].archive?.status, 'UNCHECKABLE');
  });
});

test('child handoff S5d: handoff via handoff start (--passcode) is released the same way (PREDECESSOR_RELEASE, A4, fromHost)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(8);
    const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_SEAT });
    const { projFile, mainId, childId, seat } = ctx;

    const rAsk = await runAsk(ws, { routes: ctx.routes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's5d.json', makeValidRecord());

    const routes = makeSessionRoutes([
      { id: mainId, title: ctx.proj.name, computerId: COMP_MAIN },
      { id: childId, title: seat.name, computerId: COMP_SEAT },
      { id: succId, title: 'HandSucc', computerId: COMP_SEAT },
    ]);
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eStart.deps), EXIT.PENDING, JSON.stringify(eStart.err));
    const offerPost = eStart.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const h = (await readJson(projFile)).handoffs[0];
    const id8 = h.handoffId.slice(0, 8);

    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 340 });
    const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 350 });
    const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 360 });

    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 370 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    const okPost = eConf.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'HANDOFF_OK');

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okPost.body.text, { routes, clock, uuidStart: 380 });
    assert.equal(rSw.code, EXIT.OK);

    const pAfter = await readJson(projFile);
    const hAfter = pAfter.handoffs[0];
    const relEv = pAfter.slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.ok(relEv, 'handoff start switch must create PREDECESSOR_RELEASE');
    assert.equal(hAfter.predecessorRelease, relEv.eventId);
    assert.equal(hAfter.fromHost, COMP_SEAT);
    assert.equal(pAfter.slots[0].request, null);
    assert.equal(extractBodyText(relEv.body).hdr.typ, 'RELEASE');
    assert.equal(extractBodyText(relEv.body).text, expectedA4(ctx.proj.name, h.handoffId, succId));
    assert.equal(rSw.posts().filter((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'RELEASE').length, 1);
  });
});

test('child handoff S5e: child process exit after accepted PREDECESSOR_RELEASE POST before result write -> retry carries same eventId, predecessor takes it over once (R2-11)', { timeout: CASE_MS }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;

  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(9);
    const ctx = await setupActiveProject(ws, { clock });
    const flow = await driveNewToConfirm(ws, ctx, { succId, clock, uuidBase: 400 });
    const okFile = path.join(ws.workDir, 's5e-ok.txt');
    await fsp.writeFile(okFile, flow.okBody, 'utf8');
    const markerFile = path.join(ws.workDir, 's5e-marker.json');

    const res = await spawnChildScript(CRASH_SWITCH_SCRIPT, {
      WSR_CLI_URL: cliUrl, WSR_STATE_URL: stateUrl, WSR_HOME: ws.mainHome, WSR_ROOT: ws.root,
      WSR_MAIN_ID: ctx.mainId, WSR_CHILD_ID: ctx.childId, WSR_MODE: 'after-release-post-before-save',
      WSR_MARKER_FILE: markerFile, WSR_ARGV: JSON.stringify(['receive', '--file', okFile]),
    });
    assert.equal(res.code, 9, `expected child exit 9 after accepted POST, got ${res.code}; stderr=${res.stderr}`);
    const marker = await readJson(markerFile);
    assert.equal(marker.releasePostCount, 1);
    const evId1 = extractBodyText(marker.releaseBody).hdr.eventId;

    // Predecessor receives POST #1 -> lifts membership and prints A4
    const rPred1 = await deliverText(ws.childHome, ws.workDir, ctx.childId, marker.releaseBody, { routes: flow.succRoutes, clock, uuidStart: 620 });
    assert.equal(rPred1.code, EXIT.OK);
    assert.ok(rPred1.out.join('\n').includes('This role moved to the successor session'));

    // Main tick retries PREDECESSOR_RELEASE -> must carry the EXACT same eventId
    clock.t = T0 + 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 640 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    const retryPost = eTick.posts().find((c) => c.path === msgsPath(ctx.childId) && headerTyp(c.body.text) === 'RELEASE');
    assert.ok(retryPost, 'tick must retry PREDECESSOR_RELEASE after crash before result write');
    assert.equal(extractBodyText(retryPost.body.text).hdr.eventId, evId1, 'retry must carry the exact same eventId');

    // Predecessor receives retry -> takes it over only once (already accepted) and re-sends stored ACK
    const rPred2 = await deliverText(ws.childHome, ws.workDir, ctx.childId, retryPost.body.text, { routes: flow.succRoutes, clock, uuidStart: 660 });
    assert.equal(rPred2.code, EXIT.OK);
    assert.match(rPred2.out.join('\n'), /already accepted/);
    const ackRetry = rPred2.posts().find((c) => c.path === msgsPath(ctx.mainId) && headerTyp(c.body.text) === 'ACK');
    assert.ok(ackRetry);
    await deliverText(ws.mainHome, ws.workDir, ctx.mainId, ackRetry.body.text, { routes: flow.succRoutes, clock, uuidStart: 680 });
    assert.equal((await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === evId1).endState, 'CONFIRMED');
  });
});

test('child handoff S5f: PREDECESSOR_RELEASE deadline ends PROVEN_IN_HISTORY -> archive check runs; unconfirmed (UNVERIFIABLE) and NACK FAILED -> NOT_RELEASED and did not confirm the release', { timeout: CASE_MS }, async () => {
  // 1) PROVEN_IN_HISTORY -> archive check runs and reports archived
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(10);
    const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
    const flow = await driveNewToConfirm(ws, ctx, { succId, succHost: COMP_MAIN, clock, uuidBase: 400 });

    let capturedRel = null;
    const routesHist = {
      ...flow.succRoutes,
      [`POST ${msgsPath(ctx.childId)}`]: (rec) => {
        if (headerTyp(rec.body?.text) === 'RELEASE') capturedRel = rec.body.text;
        return { status: 200, json: { ok: true } };
      },
      [`GET ${msgsPath(ctx.childId)}`]: () => ({
        status: 200,
        json: { messages: capturedRel ? [{ role: 'user', seq: 1, text: capturedRel }] : [], pagination: { hasMore: false, nextCursor: null } },
      }),
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: ctx.mainId, title: ctx.proj.name, access: 'owner', status: 'idle', computerId: COMP_MAIN }], pagination: { hasMore: false, nextCursor: null } },
      },
    };
    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: routesHist, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    assert.ok(capturedRel, 'expected RELEASE POST');

    // Past 60-min deadline -> PROVEN_IN_HISTORY
    clock.t = T0 + 65 * MIN;
    const eT1 = makeEnv(ws.mainHome, { routes: routesHist, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['tick'], eT1.deps), EXIT.UNPROVEN);
    const pMid = await readJson(ctx.projFile);
    assert.equal(pMid.slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE').endState, 'PROVEN_IN_HISTORY');

    // +11 min after release end with local archivedAt + absent from home list -> archive check runs and reaches ARCHIVED
    await writeLocalArchiveEvidence(ws.mainHome, ctx.childId, new Date(T0 + 70 * MIN).toISOString());
    clock.t = T0 + 76 * MIN;
    const eT2 = makeEnv(ws.mainHome, { routes: routesHist, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 540 });
    assert.equal(await runCli(['tick'], eT2.deps), EXIT.OK);
    assert.ok(eT2.gets().some((c) => c.path === '/api/v0/sessions/workstreams/home'), 'archive check must query home list after PROVEN_IN_HISTORY');
    assert.equal((await readJson(ctx.projFile)).handoffs[0].archive?.status, 'ARCHIVED');
  });

  // 2) Deadline unconfirmed (UNVERIFIABLE) -> NOT_RELEASED (0 home list GET) and did not confirm the release
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(11);
    const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
    const flow = await driveNewToConfirm(ws, ctx, { succId, succHost: COMP_MAIN, clock, uuidBase: 400 });
    const emptyHistRoutes = {
      ...flow.succRoutes,
      [`GET ${msgsPath(ctx.childId)}`]: { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } },
    };

    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: emptyHistRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);

    clock.t = T0 + 65 * MIN;
    const eT1 = makeEnv(ws.mainHome, { routes: emptyHistRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['tick'], eT1.deps), EXIT.UNPROVEN);
    assert.equal((await readJson(ctx.projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE').endState, 'UNVERIFIABLE');

    clock.t = T0 + 76 * MIN;
    const eT2 = makeEnv(ws.mainHome, { routes: emptyHistRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 540 });
    assert.equal(await runCli(['tick'], eT2.deps), EXIT.OK);
    assert.equal(eT2.gets().filter((c) => c.path === '/api/v0/sessions/workstreams/home').length, 0, 'UNVERIFIABLE must not run home list HTTP check');
    assert.equal((await readJson(ctx.projFile)).handoffs[0].archive?.status, 'NOT_RELEASED');

    const eSt = makeEnv(ws.mainHome, { routes: emptyHistRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 560 });
    await runCli(['status'], eSt.deps);
    assert.ok(
      eSt.out.join('\n').includes(`handoff ${flow.id8}: predecessor ${ctx.childId} did not confirm the release; ask the user to archive it in the Factory app`),
      `expected V5 did not confirm line in:\n${eSt.out.join('\n')}`,
    );
  });

  // 3) Literal FAILED via NACK UNASSIGNED -> tick >=10 min later sets NOT_RELEASED with 0 home/childId HTTP; V5 reported exactly once
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(111);
    const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
    const flow = await driveNewToConfirm(ws, ctx, { succId, succHost: COMP_MAIN, clock, uuidBase: 400 });

    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const relEv = (await readJson(ctx.projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE');
    assert.ok(relEv, 'expected stored PREDECESSOR_RELEASE');

    // Predecessor sends NACK UNASSIGNED at T0 + 1 min -> literal FAILED
    clock.t = T0 + 1 * MIN;
    const nackFromPred = buildReply({ typ: 'NACK', ref: relEv.eventId, from: ctx.childId, target: ctx.mainId, reason: 'UNASSIGNED' });
    const rNack = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, nackFromPred, { routes: flow.succRoutes, clock, uuidStart: 510 });
    assert.equal(rNack.code, EXIT.FAIL);
    assert.match(
      (await readJson(ctx.projFile)).slots[0].events.find((e) => e.eventId === relEv.eventId).endState ?? '',
      /^FAILED/,
      'NACK UNASSIGNED must end PREDECESSOR_RELEASE with FAILED',
    );

    // Tick at T0 + 12 min (>=10 min after NACK) -> NOT_RELEASED with 0 home-list and 0 childId HTTP
    clock.t = T0 + 12 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal((await readJson(ctx.projFile)).handoffs[0].archive?.status, 'NOT_RELEASED');
    assert.equal(eTick.calls.filter((c) => c.path === '/api/v0/sessions/workstreams/home').length, 0, 'NACK FAILED tick must make 0 home list fetches');
    assert.equal(
      eTick.calls.filter((c) => c.path.toLowerCase().includes(ctx.childId.toLowerCase())).length,
      0,
      'NACK FAILED tick must make 0 fetches referencing childId',
    );

    // First wsr status reports V5 did not confirm exactly once; second wsr status reports nothing
    const expectedNotice = `handoff ${flow.id8}: predecessor ${ctx.childId} did not confirm the release; ask the user to archive it in the Factory app`;
    const eSt1 = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 540 });
    assert.equal(await runCli(['status'], eSt1.deps), EXIT.OK);
    assert.equal(eSt1.out.filter((l) => l.includes(expectedNotice)).length, 1, `expected exact V5 line once in:\n${eSt1.out.join('\n')}`);

    const eSt2 = makeEnv(ws.mainHome, { routes: flow.succRoutes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 560 });
    assert.equal(await runCli(['status'], eSt2.deps), EXIT.OK);
    assert.equal(eSt2.out.filter((l) => l.includes('did not confirm the release')).length, 0, 'second status must not repeat V5 notice');
  });
});

test('child handoff S5g: copy cut (a)(b)(c)(e)(f) — pre-ask open ANSWER confirmed before STARTING (E12, M16), post-ask & mid-G4 ANSWER copied, pre-ask ended ANSWER & ask not copied, handoff start uses request lists, request cleared', { timeout: CASE_MS }, async () => {
  // 1) S5g (a), (b), (c), (f) via handoff new
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(12);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, mainId, childId, seat } = ctx;

    // (c) Q0 answered AND confirmed BEFORE handoff ask -> must NOT be copied
    const q0 = await askAndAnswer(ws, {
      routes: baseRoutes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Q0 ended before ask', ansText: 'A0_ENDED_BEFORE_ASK', clock, uuidBase: 240, confirmAnswer: true,
    });

    // (a) Q1 answered BEFORE handoff ask, POST accepted, STILL OPEN at handoff ask!
    const q1 = await askAndAnswer(ws, {
      routes: baseRoutes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Q1 open at ask', ansText: 'A1_E12_MUST_COPY', clock, uuidBase: 270, confirmAnswer: false,
    });

    // Run wsr handoff ask -> captures A1 in request.openAtStart
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const askEvId = (await readJson(projFile)).slots[0].request.eventId;

    // (a) Counterexample E12 (catches M16): predecessor confirms A1 AFTER handoff ask and BEFORE STARTING!
    const rChildA1 = await deliverText(ws.childHome, ws.workDir, childId, q1.ansPost.body.text, { routes: baseRoutes, clock, uuidStart: 310 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rChildA1.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 315 });

    // (b1) Q2 answered AFTER handoff ask and before handoff new -> must be copied
    const q2 = await askAndAnswer(ws, {
      routes: baseRoutes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Q2 after ask', ansText: 'A2_AFTER_ASK', clock, uuidBase: 320, confirmAnswer: false,
    });

    // (b2) Q3 asked before handoff new, answered DURING G4 CHECK wait -> must be copied
    const eQ3 = makeEnv(ws.childHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 350 });
    await runCli(['question', 'Q3 answered during G4'], eQ3.deps);
    await deliverText(ws.mainHome, ws.workDir, mainId, eQ3.posts().find((c) => headerTyp(c.body.text) === 'QUESTION').body.text, { routes: baseRoutes, clock, uuidStart: 355 });
    const q3Id = (await readJson(projFile)).questions.at(-1).questionId;
    let a3EvId = null;

    const recFile = await writeRecordFile(ws.workDir, 's5g.json', makeValidRecord());
    const newRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, {
        getSpec: async (_rec, { checkText }) => {
          if (!a3EvId) {
            const eA3 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 365 });
            assert.equal(await runCli(['answer', q3Id, '--source', 'user', 'A3_DURING_G4'], eA3.deps), EXIT.PENDING);
            a3EvId = extractBodyText(eA3.posts().find((c) => headerTyp(c.body.text) === 'ANSWER').body.text).hdr.eventId;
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
    const eNew = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    const h = (await readJson(projFile)).handoffs[0];
    const id8 = h.handoffId.slice(0, 8);
    const succRoutes = makeSessionRoutes([
      { id: mainId, title: ctx.proj.name, computerId: COMP_MAIN },
      { id: childId, title: seat.name, computerId: COMP_SEAT },
      { id: succId, title: 'Succ', computerId: COMP_SEAT },
    ]);

    const offerPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes: succRoutes, clock, uuidStart: 420 });
    const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: succRoutes, clock, uuidStart: 430 });
    const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes: succRoutes, clock, uuidStart: 440 });
    const eConf = makeEnv(ws.succHome, { routes: succRoutes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    const okPost = eConf.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'HANDOFF_OK');

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okPost.body.text, { routes: succRoutes, clock, uuidStart: 460 });
    assert.equal(rSw.code, EXIT.OK);

    const pAfter = await readJson(projFile);
    const copiedIds = pAfter.slots[0].events.filter((e) => e.copyOf).map((e) => e.copyOf);
    assert.equal(copiedIds.filter((x) => x === q1.ansEvId).length, 1, 'E12 pre-ask open ANSWER confirmed before STARTING must be copied once (M16)');
    assert.equal(copiedIds.filter((x) => x === q2.ansEvId).length, 1, 'post-ask ANSWER must be copied once');
    assert.equal(copiedIds.filter((x) => x === a3EvId).length, 1, 'mid-G4 ANSWER must be copied once');
    assert.equal(copiedIds.includes(q0.ansEvId), false, 'ANSWER ended before ask must NOT be copied');
    assert.equal(copiedIds.includes(askEvId), false, 'ask WORK itself must NOT be copied');
    assert.equal(pAfter.slots[0].request, null, 'slot.request must be null after switch (f)');
  });

  // 2) S5g (e): handoff start takes beforeStart and openAtStart from slot.request (E12 order works in hand path too)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(13);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, mainId, childId, seat } = ctx;

    const q1 = await askAndAnswer(ws, {
      routes: baseRoutes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Hand path E12', ansText: 'HAND_PATH_E12_ANSWER', clock, uuidBase: 260, confirmAnswer: false,
    });
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    // Predecessor confirms A1 BEFORE handoff start
    const rChildA1 = await deliverText(ws.childHome, ws.workDir, childId, q1.ansPost.body.text, { routes: baseRoutes, clock, uuidStart: 310 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rChildA1.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 315 });

    const recFile = await writeRecordFile(ws.workDir, 's5g-hand.json', makeValidRecord());
    const routes = makeSessionRoutes([
      { id: mainId, title: ctx.proj.name, computerId: COMP_MAIN },
      { id: childId, title: seat.name, computerId: COMP_SEAT },
      { id: succId, title: 'HandTarget', computerId: COMP_SEAT },
    ]);
    const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eSt.deps), EXIT.PENDING);
    const h = (await readJson(projFile)).handoffs[0];
    const id8 = h.handoffId.slice(0, 8);
    const offerPost = eSt.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 340 });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 350 });
    const dataPost = rAck.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 360 });
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 370 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts().find((c) => headerTyp(c.body.text) === 'HANDOFF_OK').body.text, { routes, clock, uuidStart: 380 });

    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].events.filter((e) => e.copyOf === q1.ansEvId).length, 1, 'handoff start must use request lists (S5g e)');
    assert.equal(pAfter.slots[0].request, null);
  });
});

test('child handoff S5h: copy cut (d) — G3 takeover & G4 resume preserve lists, ask after STARTING -> HANDOFF_OPEN (M5), old open ask A not copied & FAILED(SWITCHED), hand-built request:true outside beforeStart excluded by U2 (M1)', { timeout: CASE_MS }, async () => {
  // 1) Open ask A -> ask B -> normal role message after B -> UNCLEAR (ask -> HANDOFF_OPEN M5) -> G3 takeover -> G4 resume -> switch
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const hitId = uid(14);
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, projFile, mainId, childId, seat, slot8 } = ctx;

    // Ask A (stays open, no ACK)
    const rAskA = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAskA.code, EXIT.PENDING, JSON.stringify(rAskA.err));
    const askAEvId = (await readJson(projFile)).slots[0].request.eventId;

    // Ask B (replaces request while A is still open; A must NOT be in B's openAtStart)
    const rAskB = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 310 });
    assert.equal(rAskB.code, EXIT.PENDING, JSON.stringify(rAskB.err));
    const kwB = parsePasscodeFromOut(rAskB.out);
    const requestB = (await readJson(projFile)).slots[0].request;
    const askBEvId = requestB.eventId;
    assert.equal(requestB.openAtStart.includes(askAEvId), false, 'open ask A must not be in ask B openAtStart');
    assert.equal(requestB.openAtStart.includes(askBEvId), false, 'ask B must not be in its own openAtStart');

    // Normal role message after ask B (via question + answer)
    const qAfterB = await askAndAnswer(ws, {
      routes: baseRoutes, projFile, mainId, askerHome: ws.childHome, askerId: childId,
      qText: 'Normal question after B', ansText: 'NORMAL_ROLE_MSG_AFTER_B', clock, uuidBase: 320, confirmAnswer: false,
    });

    // Start -> 500 UNCLEAR -> handoff ask must reject with HANDOFF_OPEN (M5)
    const recFile = await writeRecordFile(ws.workDir, 's5h.json', makeValidRecord());
    const e1 = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350,
    });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kwB], e1.deps), EXIT.PENDING);

    const eAskBlocked = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAskBlocked.deps), EXIT.REJECTED, 'handoff ask after STARTING/UNCLEAR must exit 7 (M5)');
    assert.match(eAskBlocked.err.join('\n'), /^HANDOFF_OPEN:/m);
    assert.equal(eAskBlocked.calls.length, 0);

    // G3 takeover -> triggers G4 resume mid-poll -> verify beforeStart & openAtStart never change
    let resumed = false;
    const succRoutes = makeSessionRoutes([
      { id: mainId, title: ctx.proj.name, computerId: COMP_MAIN },
      { id: childId, title: seat.name, computerId: COMP_SEAT },
      { id: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT },
    ]);
    let handoffPostBody = null;
    const takeRoutes = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: { sessions: [{ sessionId: hitId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_SEAT }], pagination: { hasMore: false, nextCursor: null } },
      },
      ...makeModelCheckRoutes(hitId, {
        getSpec: async (_rec, { checkText }) => {
          if (!resumed) {
            resumed = true;
            const pTake = await readJson(projFile);
            assert.deepEqual(pTake.handoffs[0].beforeStart, requestB.beforeStart, 'G3 takeover must preserve beforeStart');
            assert.deepEqual(pTake.handoffs[0].openAtStart, requestB.openAtStart, 'G3 takeover must preserve openAtStart');

            const resRoutes = { ...baseRoutes, ...makeModelCheckRoutes(hitId, { answerModelId: 'model-orch' }) };
            const eRes = makeEnv(ws.mainHome, { routes: resRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
            assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kwB, '--replace'], eRes.deps), EXIT.PENDING, JSON.stringify(eRes.err));
            handoffPostBody = eRes.posts().find((c) => c.path === msgsPath(hitId) && headerTyp(c.body.text) === 'HANDOFF').body.text;
          }
          return {
            status: 200,
            json: { messages: [{ role: 'user', seq: 1, text: checkText }, { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' }], pagination: { hasMore: false, nextCursor: null } },
          };
        },
      }),
    };
    const eTake = makeEnv(ws.mainHome, { routes: takeRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 380 });
    await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kwB, '--replace'], eTake.deps);
    assert.ok(handoffPostBody, 'expected HANDOFF from resumed G4 call');

    const pRes = await readJson(projFile);
    assert.deepEqual(pRes.handoffs[0].beforeStart, requestB.beforeStart, 'G4 resume must preserve beforeStart');
    assert.deepEqual(pRes.handoffs[0].openAtStart, requestB.openAtStart, 'G4 resume must preserve openAtStart');
    const id8 = pRes.handoffs[0].handoffId.slice(0, 8);

    // Complete switch
    const rOff = await deliverText(ws.succHome, ws.workDir, hitId, handoffPostBody, { routes: succRoutes, clock, uuidStart: 450 });
    const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: succRoutes, clock, uuidStart: 460 });
    const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(hitId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    await deliverText(ws.succHome, ws.workDir, hitId, dataPost.body.text, { routes: succRoutes, clock, uuidStart: 470 });
    const eConf = makeEnv(ws.succHome, { routes: succRoutes, env: { FACTORY_SESSION_ID: hitId }, clock, uuidStart: 480 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts().find((c) => headerTyp(c.body.text) === 'HANDOFF_OK').body.text, { routes: succRoutes, clock, uuidStart: 490 });
    assert.equal(rSw.code, EXIT.OK);

    const pFinal = await readJson(projFile);
    const copied = pFinal.slots[0].events.filter((e) => e.copyOf);
    assert.equal(copied.some((e) => e.copyOf === askAEvId), false, '0 copies of open ask A');
    assert.equal(copied.some((e) => e.copyOf === askBEvId), false, '0 copies of open ask B');
    assert.equal(copied.filter((e) => e.copyOf === qAfterB.ansEvId).length, 1, 'normal role message after B must arrive once as copy');

    const evA = pFinal.slots[0].events.find((e) => e.eventId === askAEvId);
    const evB = pFinal.slots[0].events.find((e) => e.eventId === askBEvId);
    assert.equal(evA.endState, 'FAILED(SWITCHED)', 'open ask A must end FAILED(SWITCHED)');
    assert.equal(evB.endState, 'FAILED(SWITCHED)', 'open ask B must end FAILED(SWITCHED)');

    // Later tick (+15 min) must NEVER retry ask A or ask B (only PREDECESSOR_RELEASE may retry)
    clock.t = T0 + 15 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes: succRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    const workRetriesToPred = eTick.posts().filter((c) => c.path === msgsPath(childId) && headerTyp(c.body?.text) === 'WORK');
    assert.equal(workRetriesToPred.length, 0, 'open ask A/B must never be retried after switch');
  });

  // 2) Hand-built RECORD state with request:true event OUTSIDE beforeStart -> U2 exclusion (catches M1)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(15);
    const ctx = await setupActiveProject(ws, { clock });
    const flow = await driveNewToConfirm(ws, ctx, { succId, clock, uuidBase: 400 });

    // Hand-patch: append an event with request:true whose eventId is NOT in beforeStart or openAtStart
    const pHand = await readJson(ctx.projFile);
    const rogueAskId = uid(777);
    const rogueMsg = buildMessage({
      typ: 'WORK', eventId: rogueAskId, projectId: pHand.projectId, from: ctx.mainId,
      target: ctx.childId, roleId: ctx.seat.roleId, name: pHand.name, text: 'rogue request outside beforeStart',
    });
    pHand.slots[0].events.push({
      eventId: rogueAskId, typ: 'WORK', kind: 'slot', request: true,
      target: { sessionId: ctx.childId, name: ctx.seat.name },
      header: rogueMsg.header, body: rogueMsg.body,
      createdAt: new Date(clock.t).toISOString(), firstAttemptAt: new Date(clock.t).toISOString(),
      deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });
    assert.equal(pHand.handoffs[0].beforeStart.includes(rogueAskId), false);
    await writeJson(ctx.projFile, pHand);

    const rSw = await deliverText(ws.mainHome, ws.workDir, ctx.mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.OK);
    const pAfter = await readJson(ctx.projFile);
    assert.equal(pAfter.slots[0].events.some((e) => e.copyOf === rogueAskId), false, 'U2 must NEVER copy an event with request:true even outside beforeStart (M1)');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === rogueAskId).endState, 'FAILED(SWITCHED)');
  });
});

// ============================================================================
// S6: Predecessor side (V3)
// ============================================================================

const CRASH_PRED_RECV_SCRIPT = `
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const { resolveStateDir } = await import(process.env.WSR_STATE_URL);

const home = process.env.WSR_HOME;
const tmpRoot = process.env.WSR_ROOT;
const childId = process.env.WSR_CHILD_ID;
const argv = JSON.parse(process.env.WSR_ARGV);
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const bin = process.platform === 'win32' ? 'C:\\\\fake-bin' : '/fake-bin';
const prog = path.join(bin, process.platform === 'win32' ? 'droid.exe' : 'droid');
let seq = 800;

const fs = {
  ...fsp,
  stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
  access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
  rename: async (src, dst) => {
    const res = await fsp.rename(src, dst);
    if (String(dst).includes(path.sep + 'sessions' + path.sep) && String(dst).endsWith(childId + '.json')) {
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
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: childId, PATH: bin },
  fetch, execFile: async () => ({ stdout: '', stderr: '' }),
  sleep: async () => {},
  now: () => new Date(Date.parse('2026-06-01T12:00:00.000Z')),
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
process.exit(code);
`;

test('child handoff S6a: CONTROL — predecessor accepts RELEASE, lifts membership, prints A4 lines, archive-self -> archived (ACTIVE_ROLE before); crash before output -> retry prints already accepted', { timeout: CASE_MS }, async (t) => {
  await withTempWorkspace(async (ws) => {
    const projId = uid(20), roleId = uid(21), handoffId = uid(22), mainId = uid(1), childId = uid(2), succId = uid(3);
    const projName = 'RelCtrlProj';

    for (const [label, cliFn] of [['current', runCli]]) {
      await withTempWorkspace(async (ws2) => {
        const clock = { t: T0 };
        let childArchived = false;
        const routes = {
          ...makeSessionRoutes([
            { id: mainId, title: projName, computerId: COMP_MAIN },
            { id: childId, title: 'Worker', computerId: COMP_MAIN },
          ]),
          [`GET ${sessPath(childId)}`]: () => (childArchived
            ? { status: 404, json: { error: 'not found' } }
            : { status: 200, json: { sessionId: childId, title: 'Worker', computerId: COMP_MAIN, status: 'idle' } }),
          [`DELETE ${sessPath(childId)}`]: () => {
            childArchived = true;
            return { status: 200, json: { ok: true } };
          },
        };

        // Real ASSIGN establishes predecessor membership
        const assignBody = buildMessage({
          typ: 'ASSIGN', eventId: uid(201), projectId: projId, from: mainId, target: childId, roleId, name: projName,
          text: `project=${projName} mainHost=${COMP_MAIN} until=${new Date(T0 + 50 * MIN).toISOString()}`,
        }).body;
        const rAs = await deliverText(ws2.childHome, ws2.workDir, childId, assignBody, { routes, clock, uuidStart: 100, cliFn });
        assert.equal(rAs.code, EXIT.OK, `${label} ASSIGN: ${JSON.stringify(rAs.err)}`);

        // Before release: archive-self -> ACTIVE_ROLE (7), 0 DELETE
        const eArchBefore = makeEnv(ws2.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 120 });
        assertStateInTemp(ws2.root, ['archive-self'], eArchBefore.deps);
        assert.equal(await cliFn(['archive-self'], eArchBefore.deps), EXIT.REJECTED, `${label}: archive-self before release must exit 7`);
        assert.match(eArchBefore.err.join('\n'), /^ACTIVE_ROLE:/m, `${label}: expected ACTIVE_ROLE`);
        assert.equal(eArchBefore.deletes().length, 0);

        // Hand-built RELEASE wire message with exact A4 text (matches makeSlotEv('RELEASE', ...) + A4)
        const relEvId = uid(202);
        const a4 = expectedA4(projName, handoffId, succId);
        const relBody = buildMessage({
          typ: 'RELEASE', eventId: relEvId, projectId: projId, from: mainId, target: childId, roleId, name: projName, text: a4,
        }).body;
        const rRel = await deliverText(ws2.childHome, ws2.workDir, childId, relBody, { routes, clock, uuidStart: 140, cliFn });
        assert.equal(rRel.code, EXIT.OK, `${label} RELEASE: ${JSON.stringify(rRel.err)}`);
        const outStr = rRel.out.join('\n');
        assert.ok(outStr.includes(`receive: RELEASE e=${relEvId}`), `${label}: missing RELEASE receive line`);
        for (const line of a4.split('\n').filter(Boolean)) {
          assert.ok(outStr.includes(line), `${label}: missing A4 line "${line}" in:\n${outStr}`);
        }
        assert.ok(rRel.posts().some((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK'), `${label}: must ACK RELEASE`);

        const sessAfter = await readJson(path.join(ws2.childHome, STATE_DIR_NAME, 'sessions', `${childId}.json`));
        assert.equal(sessAfter.membership, null, `${label}: membership must be lifted`);

        // After release: archive-self -> archived (0)
        const eArchAfter = makeEnv(ws2.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 160 });
        assert.equal(await cliFn(['archive-self'], eArchAfter.deps), EXIT.OK, `${label} archive-self: ${JSON.stringify(eArchAfter.err)}`);
        assert.match(eArchAfter.out.join('\n'), /\barchived\b/i, `${label}: expected archived output`);
      });
    }

    // Crash after saving session and before printing output -> retry prints ONLY already accepted (holds limit 10)
    await withTempWorkspace(async (ws3) => {
      const clock = { t: T0 };
      const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
      const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;
      const routes = makeSessionRoutes([
        { id: mainId, title: projName, computerId: COMP_MAIN },
        { id: childId, title: 'Worker', computerId: COMP_MAIN },
      ]);
      const assignBody = buildMessage({
        typ: 'ASSIGN', eventId: uid(210), projectId: projId, from: mainId, target: childId, roleId, name: projName,
        text: `project=${projName} mainHost=${COMP_MAIN} until=${new Date(T0 + 50 * MIN).toISOString()}`,
      }).body;
      assert.equal((await deliverText(ws3.childHome, ws3.workDir, childId, assignBody, { routes, clock, uuidStart: 100 })).code, EXIT.OK);

      const relEvId = uid(211);
      const a4 = expectedA4(projName, handoffId, succId);
      const relBody = buildMessage({
        typ: 'RELEASE', eventId: relEvId, projectId: projId, from: mainId, target: childId, roleId, name: projName, text: a4,
      }).body;
      const relFile = path.join(ws3.workDir, 's6a-rel.txt');
      await fsp.writeFile(relFile, relBody, 'utf8');

      const childRes = await spawnChildScript(CRASH_PRED_RECV_SCRIPT, {
        WSR_CLI_URL: cliUrl, WSR_STATE_URL: stateUrl, WSR_HOME: ws3.childHome, WSR_ROOT: ws3.root,
        WSR_CHILD_ID: childId, WSR_ARGV: JSON.stringify(['receive', '--file', relFile]),
      });
      assert.equal(childRes.code, 9, `expected child exit 9 after session save, got ${childRes.code}; stderr=${childRes.stderr}`);
      assert.equal(childRes.stdout.trim(), '', 'child crashed before printing output');

      const rRetry = await deliverText(ws3.childHome, ws3.workDir, childId, relBody, { routes, clock, uuidStart: 200 });
      assert.equal(rRetry.code, EXIT.OK);
      const lines = rRetry.out.filter(Boolean);
      assert.equal(lines.length, 1, `retry must print only already accepted line, got ${JSON.stringify(lines)}`);
      assert.match(lines[0], /already accepted/);
      assert.equal(rRetry.out.join('\n').includes('This role moved'), false);
    });
  });
});

test('child handoff S6b: restart (R2-05) — predecessor accepts a retried RELEASE before the deadline, and detaches + archives after the deadline', { timeout: CASE_MS }, async (t) => {
  await withTempWorkspace(async (wsRoot) => {
    // Subcase 1: before the deadline the predecessor accepts the retried RELEASE and archives itself
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(30);
      const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
      const { mainId, childId } = ctx;

      // Drive handoff on current main -> switch produces real RELEASE POST
      const flow = await driveNewToConfirm(ws, ctx, { succId, succHost: COMP_MAIN, clock, uuidBase: 400 });
      const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
      assert.equal(rSw.code, EXIT.OK);
      const relPost = rSw.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'RELEASE');
      assert.ok(relPost, 'expected RELEASE POST from switch');

      // The first RELEASE never arrives, so the predecessor is still a member
      const childStateDir = path.join(ws.childHome, STATE_DIR_NAME);
      assert.ok((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership, 'membership unchanged');

      let childArchived = false;
      const archRoutes = {
        ...flow.succRoutes,
        [`GET ${sessPath(childId)}`]: () => (childArchived
          ? { status: 404, json: { error: 'not found' } }
          : { status: 200, json: { sessionId: childId, title: 'Worker', computerId: COMP_MAIN, status: 'idle' } }),
        [`DELETE ${sessPath(childId)}`]: () => { childArchived = true; return { status: 200, json: { ok: true } }; },
      };
      clock.t = T0 + 15 * MIN;
      const eTick = makeEnv(ws.mainHome, { routes: archRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540 });
      assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
      const retryRel = eTick.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'RELEASE');
      assert.ok(retryRel, 'main tick must retry RELEASE before deadline');

      const rRestartRel = await deliverText(ws.childHome, ws.workDir, childId, retryRel.body.text, { routes: archRoutes, clock, uuidStart: 550 });
      assert.equal(rRestartRel.code, EXIT.OK);
      assert.equal((await readJson(path.join(childStateDir, 'sessions', `${childId}.json`))).membership, null);

      const eArch = makeEnv(ws.childHome, { routes: archRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 560 });
      assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK, JSON.stringify(eArch.err));
      assert.match(eArch.out.join('\n'), /\barchived\b/i);
    });

    // Subcase 2: After deadline — main reports did not confirm -> restart predecessor -> detach + archive-self
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(31);
      const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
      const { mainId, childId } = ctx;

      const flow = await driveNewToConfirm(ws, ctx, { succId, succHost: COMP_MAIN, clock, uuidBase: 400 });
      const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, flow.okBody, { routes: flow.succRoutes, clock, uuidStart: 500 });
      assert.equal(rSw.code, EXIT.OK);

      // Past deadline without ACK -> PREDECESSOR_RELEASE ends unconfirmed (UNVERIFIABLE) and main reports did not confirm
      const emptyHistRoutes = {
        ...flow.succRoutes,
        [`GET ${msgsPath(childId)}`]: { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } },
      };
      clock.t = T0 + 65 * MIN;
      const eTick = makeEnv(ws.mainHome, { routes: emptyHistRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
      assert.equal(await runCli(['tick'], eTick.deps), EXIT.UNPROVEN);
      clock.t = T0 + 76 * MIN;
      const eTick2 = makeEnv(ws.mainHome, { routes: emptyHistRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 530 });
      assert.equal(await runCli(['tick'], eTick2.deps), EXIT.OK);

      const eMainSt = makeEnv(ws.mainHome, { routes: emptyHistRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540 });
      await runCli(['status'], eMainSt.deps);
      assert.ok(eMainSt.out.join('\n').includes(`handoff ${flow.id8}: predecessor ${childId} did not confirm the release`), `expected did not confirm in:\n${eMainSt.out.join('\n')}`);

      // Restart predecessor (current code) -> detach lifts membership -> archive-self -> archived
      let childArchived = false;
      const archRoutes = {
        ...flow.succRoutes,
        [`GET ${sessPath(childId)}`]: () => (childArchived
          ? { status: 404, json: { error: 'not found' } }
          : { status: 200, json: { sessionId: childId, title: 'Worker', computerId: COMP_MAIN, status: 'idle' } }),
        [`DELETE ${sessPath(childId)}`]: () => { childArchived = true; return { status: 200, json: { ok: true } }; },
      };
      const eDet = makeEnv(ws.childHome, { routes: archRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 550 });
      assert.equal(await runCli(['detach'], eDet.deps), EXIT.OK, JSON.stringify(eDet.err));
      assert.equal((await readJson(path.join(ws.childHome, STATE_DIR_NAME, 'sessions', `${childId}.json`))).membership, null);

      const eArch = makeEnv(ws.childHome, { routes: archRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 560 });
      assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK, JSON.stringify(eArch.err));
      assert.match(eArch.out.join('\n'), /\barchived\b/i);
    });
  });
});

test('child handoff S6c: restart after history evidence (R2-05) — RELEASE only in predecessor history -> PROVEN_IN_HISTORY, archive check reports is not archived or could not be checked -> restart, detach, archive-self', { timeout: CASE_MS }, async (t) => {
  await withTempWorkspace(async (wsRoot) => {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const succId = uid(32);
      const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
      const { mainId, childId } = ctx;

      const flow = await driveNewToConfirm(ws, ctx, { succId, succHost: COMP_MAIN, clock, uuidBase: 400 });
      let capturedRel = null;
      let childArchived = false;
      const histRoutes = {
        ...flow.succRoutes,
        [`POST ${msgsPath(childId)}`]: (rec) => {
          if (headerTyp(rec.body?.text) === 'RELEASE') capturedRel = rec.body.text;
          return { status: 200, json: { ok: true } };
        },
        [`GET ${msgsPath(childId)}`]: () => ({
          status: 200,
          json: { messages: capturedRel ? [{ role: 'user', seq: 1, text: capturedRel }] : [], pagination: { hasMore: false, nextCursor: null } },
        }),
        [`GET ${sessPath(childId)}`]: () => (childArchived
          ? { status: 404, json: { error: 'not found' } }
          : { status: 200, json: { sessionId: childId, title: 'Worker', computerId: COMP_MAIN, status: 'idle' } }),
        [`DELETE ${sessPath(childId)}`]: () => { childArchived = true; return { status: 200, json: { ok: true } }; },
      };

      const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, flow.okBody, { routes: histRoutes, clock, uuidStart: 500 });
      assert.equal(rSw.code, EXIT.OK);
      assert.ok(capturedRel);

      // Past deadline -> PROVEN_IN_HISTORY
      clock.t = T0 + 65 * MIN;
      const eT1 = makeEnv(ws.mainHome, { routes: histRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
      assert.equal(await runCli(['tick'], eT1.deps), EXIT.UNPROVEN);
      assert.equal((await readJson(ctx.projFile)).slots[0].events.find((e) => e.typ === 'PREDECESSOR_RELEASE').endState, 'PROVEN_IN_HISTORY');

      // First archive check at +76 min -> OPEN (child still in home list)
      clock.t = T0 + 76 * MIN;
      const eT2 = makeEnv(ws.mainHome, { routes: histRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 530 });
      assert.equal(await runCli(['tick'], eT2.deps), EXIT.OK);
      assert.equal((await readJson(ctx.projFile)).handoffs[0].archive?.status, 'OPEN');

      // 60+ min after archive.since -> NOT_ARCHIVED (or UNCHECKABLE)
      clock.t = T0 + 137 * MIN;
      const eT3 = makeEnv(ws.mainHome, { routes: histRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540 });
      assert.equal(await runCli(['tick'], eT3.deps), EXIT.OK);
      const status = (await readJson(ctx.projFile)).handoffs[0].archive?.status;
      assert.ok(status === 'NOT_ARCHIVED' || status === 'UNCHECKABLE', `expected NOT_ARCHIVED or UNCHECKABLE, got ${status}`);

      const eSt = makeEnv(ws.mainHome, { routes: histRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 550 });
      await runCli(['status'], eSt.deps);
      assert.match(eSt.out.join('\n'), /predecessor .+(?:is not archived|could not be checked)/);

      // Restart predecessor (current code) -> detach lifts membership -> archive-self -> archived
      const eDet = makeEnv(ws.childHome, { routes: histRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 560 });
      assert.equal(await runCli(['detach'], eDet.deps), EXIT.OK, JSON.stringify(eDet.err));
      assert.equal((await readJson(path.join(ws.childHome, STATE_DIR_NAME, 'sessions', `${childId}.json`))).membership, null);

      const eArch = makeEnv(ws.childHome, { routes: histRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 570 });
      assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK, JSON.stringify(eArch.err));
      assert.match(eArch.out.join('\n'), /\barchived\b/i);
    });
  });
});

// ============================================================================
// S9: Full run (done_when)
// ============================================================================

test('child handoff S9a: full 3-home end-to-end run (ask -> send/receive record -> handoff new -> HANDOFF/ACK/DATA/confirm -> switch -> release -> archive-self -> tick reports archived -> post-switch WORK & question/answer on successor, predecessor question rejected)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(40);
    const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
    const { mainId, childId, projFile, proj, seat, slot8 } = ctx;

    let childArchived = false;
    const liveHome = () => [
      { sessionId: mainId, title: proj.name, access: 'owner', status: 'idle', computerId: COMP_MAIN },
      ...(!childArchived ? [{ sessionId: childId, title: seat.name, access: 'owner', status: 'idle', computerId: COMP_MAIN }] : []),
      { sessionId: succId, title: `${seat.name} [wsr:${slot8}/1]`, access: 'owner', status: 'idle', computerId: COMP_MAIN },
    ];
    const routes = {
      ...makeSessionRoutes([
        { id: mainId, title: proj.name, computerId: COMP_MAIN },
        { id: childId, title: seat.name, computerId: COMP_MAIN },
        { id: succId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_MAIN },
      ]),
      'GET /api/v0/sessions/workstreams/home': () => ({
        status: 200, json: { workstreams: liveHome(), pagination: { hasMore: false, nextCursor: null } },
      }),
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_MAIN } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
      [`GET ${sessPath(childId)}`]: () => (childArchived
        ? { status: 404, json: { error: 'not found' } }
        : { status: 200, json: { sessionId: childId, title: seat.name, computerId: COMP_MAIN, status: 'idle' } }),
      [`DELETE ${sessPath(childId)}`]: async () => {
        childArchived = true;
        await writeLocalArchiveEvidence(ws.mainHome, childId, new Date(clock.t).toISOString());
        return { status: 200, json: { ok: true } };
      },
    };

    // 1) wsr handoff ask -> deliver WORK (A6) to predecessor
    const rAsk = await runAsk(ws, { routes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const askPost = rAsk.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'WORK');
    assert.ok(askPost);
    const rPredAsk = await deliverText(ws.childHome, ws.workDir, childId, askPost.body.text, { routes, clock, uuidStart: 310 });
    assert.equal(rPredAsk.code, EXIT.OK);
    assert.ok(rPredAsk.out.join('\n').includes(`passcode=${kw}`));

    // 2) Predecessor sends passcode + JSON via wsr send -> main receives via wsr receive --file
    const origRec = makeValidRecord();
    const sendFile = path.join(ws.workDir, 's9-reply.txt');
    await fsp.writeFile(sendFile, `passcode=${kw}\n${JSON.stringify(origRec, null, 2)}\n`, 'utf8');
    const eSend = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['send', mainId, '--file', sendFile], eSend.deps), EXIT.PENDING);
    const msgPost = eSend.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'MSG');
    const rMainMsg = await deliverText(ws.mainHome, ws.workDir, mainId, msgPost.body.text, { routes, clock, uuidStart: 330 });
    assert.equal(rMainMsg.code, EXIT.OK);
    const kwIdx = rMainMsg.out.findIndex((l) => l === `passcode=${kw}`);
    assert.ok(kwIdx >= 0, 'main receive must show passcode line');
    const recFile = await writeRecordFile(ws.workDir, 's9-rec.json', rMainMsg.out.slice(kwIdx + 1).join('\n'));

    // 3) wsr handoff new --passcode -> HANDOFF -> ACK -> HANDOFF_DATA -> confirm -> HANDOFF_OK -> switch
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    const h = (await readJson(projFile)).handoffs[0];
    const id8 = h.handoffId.slice(0, 8);
    const offerPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 360 });
    const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 370 });
    const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    const rData = await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 380 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 385 });

    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 390 });
    assert.equal(await runCli(['handoff', 'confirm', id8], eConf.deps), EXIT.PENDING);
    const okPost = eConf.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'HANDOFF_OK');

    // Switch
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okPost.body.text, { routes, clock, uuidStart: 400 });
    assert.equal(rSw.code, EXIT.OK);
    const ackSw = rSw.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'ACK');
    const relPost = rSw.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'RELEASE');
    assert.ok(ackSw && relPost, 'switch must POST RELEASE to predecessor and ACK to successor');

    // Deliver ACK to successor (gains membership) and RELEASE to predecessor (clears membership + ACKs main)
    assert.equal((await deliverText(ws.succHome, ws.workDir, succId, ackSw.body.text, { routes, clock, uuidStart: 410 })).code, EXIT.OK);
    const rPredRel = await deliverText(ws.childHome, ws.workDir, childId, relPost.body.text, { routes, clock, uuidStart: 420 });
    assert.equal(rPredRel.code, EXIT.OK);
    assert.ok(rPredRel.out.join('\n').includes('wsr archive-self'));
    const ackRel = rPredRel.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK');
    assert.equal((await deliverText(ws.mainHome, ws.workDir, mainId, ackRel.body.text, { routes, clock, uuidStart: 430 })).code, EXIT.OK);

    // 4) Predecessor archives itself -> local archivedAt written -> tick at +11 min -> main reports archived
    const eArch = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 440 });
    assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.OK, JSON.stringify(eArch.err));
    assert.match(eArch.out.join('\n'), /\barchived\b/i);

    clock.t = T0 + 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal((await readJson(projFile)).handoffs[0].archive?.status, 'ARCHIVED');

    const eSt = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 460 });
    assert.equal(await runCli(['status'], eSt.deps), EXIT.OK);
    assert.ok(
      eSt.out.join('\n').includes(`handoff ${id8}: predecessor ${childId.slice(0, 8)} archived`),
      `expected archived notice in:\n${eSt.out.join('\n')}`,
    );

    // 5) Post-switch: new WORK accepted by successor, successor question answered to successor, predecessor question rejected
    const newWork = buildMessage({
      typ: 'WORK', eventId: uid(470), projectId: proj.projectId, from: mainId, target: succId,
      roleId: seat.roleId, name: proj.name, text: 'Post-handoff follow-up work',
    }).body;
    const rSuccWork = await deliverText(ws.succHome, ws.workDir, succId, newWork, { routes, clock, uuidStart: 475 });
    assert.equal(rSuccWork.code, EXIT.OK);
    assert.ok(rSuccWork.out.join('\n').includes('Post-handoff follow-up work'));
    assert.ok(rSuccWork.posts().some((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'ACK'));

    const succQa = await askAndAnswer(ws, {
      routes, projFile, mainId, askerHome: ws.succHome, askerId: succId,
      qText: 'Successor follow-up question?', ansText: 'Yes, proceed with phase 2', clock, uuidBase: 480, confirmAnswer: true,
    });
    assert.equal(succQa.ansPost.path, msgsPath(succId));

    const ePredQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 510 });
    const codePredQ = await runCli(['question', 'Predecessor should be rejected'], ePredQ.deps);
    assert.equal(codePredQ, EXIT.REJECTED, `predecessor question after release must exit 7, got ${codePredQ}`);
    assert.equal(ePredQ.posts().length, 0);
  });
});

test('child handoff S9b: counter-test without confirm — until deadline + 10 min no seat change, 0 POST to predecessor, predecessor stays member and its question is accepted', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(41);
    const ctx = await setupActiveProject(ws, { clock, seatHost: COMP_MAIN });
    const { mainId, childId, projFile, proj, seat, slot8 } = ctx;

    const routes = {
      ...makeSessionRoutes([
        { id: mainId, title: proj.name, computerId: COMP_MAIN },
        { id: childId, title: seat.name, computerId: COMP_MAIN },
        { id: succId, title: `${seat.name} [wsr:${slot8}/1]`, computerId: COMP_MAIN },
      ]),
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_MAIN } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };

    const rAsk = await runAsk(ws, { routes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const askPost = rAsk.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'WORK');
    const rPredAsk = await deliverText(ws.childHome, ws.workDir, childId, askPost.body.text, { routes, clock, uuidStart: 310 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rPredAsk.posts()[0].body.text, { routes, clock, uuidStart: 315 });

    // Drive up to HANDOFF_DATA, stop BEFORE confirm
    const recFile = await writeRecordFile(ws.workDir, 's9b.json', makeValidRecord());
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 330 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING);
    assert.equal(eNew.posts().filter((c) => c.path === msgsPath(childId)).length, 0);

    const offerPost = eNew.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF');
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost.body.text, { routes, clock, uuidStart: 350 });
    const rAckOff = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 360 });
    assert.equal(rAckOff.posts().filter((c) => c.path === msgsPath(childId)).length, 0);
    const dataPost = rAckOff.posts().find((c) => c.path === msgsPath(succId) && headerTyp(c.body.text) === 'HANDOFF_DATA');
    const rData = await deliverText(ws.succHome, ws.workDir, succId, dataPost.body.text, { routes, clock, uuidStart: 370 });
    const rAckData = await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 375 });
    assert.equal(rAckData.posts().filter((c) => c.path === msgsPath(childId)).length, 0);

    // Advance clock to until + 10 min (50 + 10 = 60 min) -> run tick in main and successor
    const untilMs = Date.parse((await readJson(projFile)).handoffs[0].until);
    clock.t = untilMs + 10 * MIN;
    const eMainTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    assert.equal(await runCli(['tick'], eMainTick.deps), EXIT.OK);
    assert.equal(eMainTick.posts().filter((c) => c.path === msgsPath(childId)).length, 0, '0 POST to predecessor without confirm');

    const eSuccTick = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 410 });
    assert.equal(await runCli(['tick'], eSuccTick.deps), EXIT.OK);

    // Seat unchanged, 0 PREDECESSOR_RELEASE, predecessor stays member and its question is accepted
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.slots[0].sessionId, childId);
    assert.equal(pAfter.slots[0].state, 'ACTIVE');
    assert.equal(pAfter.slots[0].events.filter((e) => e.typ === 'PREDECESSOR_RELEASE').length, 0);

    const predSess = await readJson(path.join(ws.childHome, STATE_DIR_NAME, 'sessions', `${childId}.json`));
    assert.ok(predSess.membership, 'predecessor must remain a member without confirm');

    const ePredQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 420 });
    const codePredQ = await runCli(['question', 'Still responsible without confirm?'], ePredQ.deps);
    assert.equal(codePredQ, EXIT.PENDING, `predecessor question must be accepted, got ${codePredQ}: ${JSON.stringify(ePredQ.err)}`);
    const qPost = ePredQ.posts().find((c) => c.path === msgsPath(mainId) && headerTyp(c.body.text) === 'QUESTION');
    assert.ok(qPost);
    const rMainQ = await deliverText(ws.mainHome, ws.workDir, mainId, qPost.body.text, { routes, clock, uuidStart: 430 });
    assert.equal(rMainQ.code, EXIT.OK);
    assert.ok(rMainQ.posts().some((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'ACK'));
  });
});
