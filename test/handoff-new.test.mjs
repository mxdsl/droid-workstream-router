import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import * as projectMod from '../workstream-router/bin/handoff.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { assertStateInTemp, isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import { extractBodyText } from '../test-helpers/message-text.mjs';
import { makeProjectWriteRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { hashStateDir, readSingleProject } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Seam tests for child handoff — S1 (start: G0, G1, G2, G5, A3, A6) and S2 (rejected before start: G1).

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

const A3_EXTRA_LINE = 'If the router shows a handoff record, check that you can reach work_state_ref, name the next step and open questions in your chat, then run the confirm command it shows.';

const expectedA6 = (kw, mainId) => [
  `passcode=${kw}`,
  '',
  `The main asks you to hand this role to a new session. Save your work where a new session can reach it. Then send one message with \`wsr send ${mainId} -\`, as the workstream-router skill shows: first line \`passcode=${kw}\`, then exactly one JSON object with exactly task, status, work_state_ref, evidence_ref, next_step, without invisible characters or key-like parts. Do not start new work for this role afterwards.`,
].join('\n');

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hnew-'));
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

function makeFakeFetch(routes = {}, timeline = null) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, body };
    calls.push(rec);
    if (timeline) timeline.push({ kind: 'fetch', method, path: u.pathname, query: u.search, body });
    const key = `${method} ${u.pathname}`;
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*'];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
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
  };
}

function makeModelCheckRoutes(targetId, { answerModelId = 'model-orch', patchSpec, postSpec } = {}) {
  let checkText = null;
  return {
    [`PATCH ${sessPath(targetId)}`]: patchSpec ?? { status: 200, json: { ok: true } },
    [`POST ${msgsPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) {
        checkText = rec.body.text;
        return { status: 200, json: { ok: true } };
      }
      if (typeof postSpec === 'function') return postSpec(rec);
      return postSpec ?? { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(targetId)}`]: () => {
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
    if (!s.omitTitle) sessionJson.title = s.title !== undefined ? s.title : s.id;
    if (!s.missingHost && s.computerId) sessionJson.computerId = s.computerId;
    routes[`GET ${sessPath(s.id)}`] = { status: 200, json: sessionJson };
    if (s.modelAnswer) {
      Object.assign(routes, makeModelCheckRoutes(s.id, { answerModelId: s.modelAnswer }));
    } else {
      routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
      routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [] } };
    }
  }
  return { ...routes, ...extraRoutes };
}

function makeValidRecord(overrides = {}) {
  return {
    task: 'Implement child handoff slice',
    status: 'Step 1 done.\nStep 2 in progress.',
    work_state_ref: 'branch:work/handoff-slice',
    evidence_ref: 'ci-run:42',
    next_step: 'Run verification tests',
    ...overrides,
  };
}

let fileSeq = 0;
async function writeRecordFile(workDir, name, data) {
  const file = path.join(workDir, `${++fileSeq}-${name}`);
  if (typeof data === 'string') await fsp.writeFile(file, data, 'utf8');
  else await fsp.writeFile(file, JSON.stringify(data, null, 2), 'utf8');
  return file;
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

// Hand-written G2 handoff entry helper for STARTING / MODEL states (which only persist on disk after a process end).
function makeG2HandoffEntry({
  handoffId = uid(701), nr = 1, roleId, from, to = null, toHost = null,
  startHost = COMP_SEAT, startOpen = false, attempt = 1, model = 'model-orch',
  d1 = makeValidRecord(), beforeStart = [], openAtStart = [],
  state = 'STARTING', reason = null, createdAt = new Date(T0).toISOString(),
}) {
  return {
    handoffId, nr, roleId, from, to, toHost, startHost,
    started: true, startOpen, attempt, model, d1,
    beforeStart, openAtStart, state, reason, createdAt,
  };
}

const reuse = reuseSetup();
// Sets up an active project with an ACTIVE seat via real commands (start + team add + ASSIGN/ACK + WORK).
async function setupActiveProject(ws, {
  mainId = uid(1), childId = uid(2), seatTitle = 'Worker',
  seatHost = COMP_SEAT, orchestratorModel = 'model-orch', agentModel = null,
  confirmWork = true, clock = { t: T0 }, extraSessions = [], extraRoutes = {},
  viaTemplateWithoutHost = false,
} = {}) {
  const sessions = [
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: seatTitle, computerId: viaTemplateWithoutHost ? undefined : seatHost, modelAnswer: orchestratorModel ?? undefined },
    ...extraSessions,
  ];
  const baseRoutes = makeSessionRoutes(sessions, extraRoutes);
  const routes = viaTemplateWithoutHost
    ? {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId } },
      ...makeModelCheckRoutes(childId, { answerModelId: orchestratorModel }),
    }
    : baseRoutes;

  await reuse({
    key: { mainId, childId, seatTitle, seatHost, orchestratorModel, agentModel, confirmWork, extraSessions, extraRoutes, viaTemplateWithoutHost },
    root: ws.root,
    routes,
    clock,
  }, async (routes) => {
    // 1) wsr start
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    // 2) wsr team add
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    let addArgv;
    if (viaTemplateWithoutHost) {
      const taskFile = path.join(ws.workDir, `tpl-task-${++fileSeq}.txt`);
      await fsp.writeFile(taskFile, 'Template seat work', 'utf8');
      addArgv = ['team', 'add', '--template', 'custom', '--model', orchestratorModel, '--agent-model', agentModel ?? 'model-agent', '--text-file', taskFile];
    } else {
      const taskFile = path.join(ws.workDir, `task-${++fileSeq}.txt`);
      await fsp.writeFile(taskFile, 'Initial seat work', 'utf8');
      addArgv = orchestratorModel
        ? ['team', 'add', '--existing', childId, '--model', orchestratorModel, '--text-file', taskFile, '--force']
        : ['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile];
    }
    assertStateInTemp(ws.mainHome, addArgv, eAdd.deps);
    assert.equal(await runCli(addArgv, eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));
    const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'ASSIGN');
    assert.ok(assignPost, 'expected ASSIGN POST to child');

    // 3) child ACKs ASSIGN -> main receives ACK
    const rAssign = await deliverText(ws.childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 140 });
    assert.equal(rAssign.code, EXIT.OK, JSON.stringify(rAssign.err));
    await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: 160 });

    // 4) main sends initial WORK via status
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
    await runCli(['status'], eStatus.deps);
    const workPost = eStatus.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(workPost, 'expected initial WORK POST');
    if (confirmWork) {
      const rWork = await deliverText(ws.childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: 200 });
      assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
      await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: 220 });
    }
  });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];
  assert.equal(seat.state, 'ACTIVE');
  return { routes: baseRoutes, mainStateDir, projFile, proj, seat, mainId, childId, clock };
}

// Helper: drives real handoff ask and returns the passcode and request eventId.
async function runAsk(ws, { routes, mainId, seatName, clock, uuidStart = 300, json = false }) {
  const argv = ['handoff', 'ask', seatName, ...(json ? ['--json'] : [])];
  const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart });
  assertStateInTemp(ws.mainHome, argv, e.deps);
  const code = await runCli(argv, e.deps);
  return { code, ...e };
}

function parsePasscodeFromOut(lines) {
  for (const l of lines) {
    const m = /passcode=(handoff-[0-9a-f]{8}-[0-9a-f]{8})\b/.exec(l);
    if (m) return m[1];
  }
  return null;
}

// ===========================================================================
// S1: Start (G0, G1, G2, G5, A3, A6)
// ===========================================================================

test('child handoff S1a: wsr handoff ask sends 1 WORK with exact A6 text, atomically stores request:true and slot.request matching handoffCopyLists (excluding request from openAtStart), supports --json', { timeout: CASE_MS }, async () => {
  // 1) Normal output + FS recorder + handoffCopyLists check (leave initial WORK open so openAtStart is non-empty)
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: false });
    const { routes, projFile, seat, mainId, childId, clock } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();
    const openWorkId = seat.events.find((e) => e.typ === 'WORK' && !e.endState).eventId;

    const eAsk = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    const argv = ['handoff', 'ask', seat.name];
    assertStateInTemp(ws.mainHome, argv, eAsk.deps);
    const code = await runCli(argv, eAsk.deps);

    assert.equal(code, EXIT.PENDING, `handoff ask must exit 3 while WORK is open, got ${code}: ${JSON.stringify(eAsk.err)}`);
    assert.equal(eAsk.posts().length, 1, `expected 1 WORK POST, got ${JSON.stringify(eAsk.posts())}`);
    assert.equal(eAsk.posts()[0].path, msgsPath(childId));
    assert.equal(eAsk.gets().length, 0);

    const kw = parsePasscodeFromOut(eAsk.out);
    assert.ok(kw, `stdout must contain passcode=, got:\n${eAsk.out.join('\n')}`);
    assert.match(kw, new RegExp(`^handoff-${slot8}-[0-9a-f]{8}$`));
    assert.equal(
      eAsk.out.some((l) => l.includes(`handoff ask seat=${slot8} passcode=${kw}`)),
      true,
      `stdout missing exact handoff ask line:\n${eAsk.out.join('\n')}`,
    );

    const { hdr, text } = extractBodyText(eAsk.posts()[0].body.text);
    assert.equal(hdr.typ, 'WORK');
    assert.equal(text, expectedA6(kw, mainId), `WORK text must match A6 exactly:\n${text}`);
    assert.equal(eAsk.posts()[0].body.text.includes('request'), false, 'request field must stay in state only, never on the wire');

    // Atomic write check: first write containing the request event also carries slot.request with passcode and both lists
    const askWrite = eAsk.projWrites.find((w) => w.snap.slots[0].events.some((ev) => ev.eventId === hdr.eventId));
    assert.ok(askWrite, 'FS recorder must capture the project write creating the request event');
    const writtenSlot = askWrite.snap.slots[0];
    const reqEv = writtenSlot.events.find((ev) => ev.eventId === hdr.eventId);
    assert.equal(reqEv.request, true, 'stored request event must carry request: true');
    assert.ok(writtenSlot.request, 'same atomic write must store slot.request');
    assert.equal(writtenSlot.request.passcode, kw);
    assert.equal(writtenSlot.request.from, childId);
    assert.equal(writtenSlot.request.eventId, hdr.eventId);
    assert.equal(typeof writtenSlot.request.at, 'string');
    assert.equal(writtenSlot.request.beforeStart.includes(hdr.eventId), true, 'beforeStart must include the request event');
    assert.equal(writtenSlot.request.openAtStart.includes(hdr.eventId), false, 'openAtStart must never include the request event');
    assert.equal(writtenSlot.request.openAtStart.includes(openWorkId), true, 'openAtStart must keep existing open WORK');

    // Namespace import check for exported handoffCopyLists(seat)
    assert.equal(typeof projectMod.handoffCopyLists, 'function', 'project.mjs must export handoffCopyLists(seat)');
    const lists = projectMod.handoffCopyLists(writtenSlot);
    assert.deepEqual(writtenSlot.request.beforeStart, lists.beforeStart);
    assert.deepEqual(writtenSlot.request.openAtStart, lists.openAtStart);

    // Event line present in stdout
    assert.equal(eAsk.out.some((l) => l.includes(hdr.eventId)), true, `stdout must contain event line:\n${eAsk.out.join('\n')}`);
    assert.equal((await readJson(projFile)).slots[0].request.passcode, kw);
  });

  // 2) --json output
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, seat, mainId, clock } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();
    const rJson = await runAsk(ws, { routes, mainId, seatName: seat.name, clock, uuidStart: 320, json: true });
    assert.equal(rJson.code, EXIT.PENDING, JSON.stringify(rJson.err));
    const parsed = JSON.parse(rJson.out[0]);
    assert.match(parsed.passcode, new RegExp(`^handoff-${slot8}-[0-9a-f]{8}$`));
    assert.equal(typeof parsed.event?.eventId, 'string');
  });
});

test('child handoff S1b: handoff new starts on slot.hostComputerId with STARTING+startOpen before createWorkstream, strict order createWorkstream->PATCH->CHECK->HANDOFF, MODEL->OFFER, lists from request, state=OFFER last line and --json (M11)', { timeout: CASE_MS }, async () => {
  // 1) Text output + FS/fetch timeline order
  await withTempWorkspace(async (ws) => {
    const newSuccId = uid(30);
    const ctx = await setupActiveProject(ws, { confirmWork: false, seatHost: COMP_SEAT, orchestratorModel: 'model-orch' });
    const { routes: baseRoutes, projFile, seat, mainId, childId, clock } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    assert.ok(kw);
    const requestBefore = (await readJson(projFile)).slots[0].request;

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSuccId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(newSuccId, { answerModelId: 'model-orch' }),
    };

    const rec = makeValidRecord();
    const recFile = await writeRecordFile(ws.workDir, 's1b.json', rec);
    const timeline = [];
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400, timeline });
    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
    assertStateInTemp(ws.mainHome, argv, eNew.deps);
    const code = await runCli(argv, eNew.deps);

    assert.equal(code, EXIT.PENDING, `handoff new must exit 3 while HANDOFF is open, got ${code}: ${JSON.stringify(eNew.err)}`);

    // Exactly 1 createWorkstream on COMP_SEAT with expected title and A3 brief (no agent model line since slot.models.agent is null)
    const createCalls = eNew.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
    assert.equal(createCalls.length, 1, `expected 1 createWorkstream, got ${createCalls.length}`);
    assert.deepEqual(createCalls[0].body.target, { kind: 'computer', computerId: COMP_SEAT });
    assert.equal(createCalls[0].body.title, `${seat.name} [wsr:${slot8}/1]`);
    assert.equal(createCalls[0].body.brief.includes(A3_EXTRA_LINE), true, `brief missing A3 line:\n${createCalls[0].body.brief}`);
    assert.equal(createCalls[0].body.brief.includes('wsr receive --file <path>'), true);
    assert.equal(createCalls[0].body.brief.includes('Agent model:'), false, 'agent model line must be omitted when slot.models.agent is null');

    // Timeline order: STARTING write -> createWorkstream -> MODEL write -> PATCH -> CHECK -> GET messages -> HANDOFF (M11)
    const idxStarting = timeline.findIndex((t) => t.kind === 'projWrite' && t.snap.handoffs?.some((h) => h.state === 'STARTING' && h.startOpen === true));
    const idxCreate = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === '/api/v0/sessions/workstreams');
    const idxModel = timeline.findIndex((t) => t.kind === 'projWrite' && t.snap.handoffs?.some((h) => h.state === 'MODEL' && h.to === newSuccId));
    const idxPatch = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'PATCH' && t.path === sessPath(newSuccId));
    const idxCheck = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(newSuccId) && String(t.body?.text ?? '').startsWith('[wsr/1 CHECK '));
    const idxHandoff = timeline.findIndex((t) => t.kind === 'fetch' && t.method === 'POST' && t.path === msgsPath(newSuccId) && parseHeader(String(t.body?.text ?? '').split('\n')[0])?.typ === 'HANDOFF');

    assert.equal(idxStarting >= 0, true, 'must write STARTING with startOpen before createWorkstream');
    assert.equal(idxCreate > idxStarting, true, 'STARTING write must precede createWorkstream POST');
    assert.equal(idxModel > idxCreate, true, 'MODEL write must follow createWorkstream POST');
    assert.equal(idxPatch > idxModel, true, 'PATCH must follow MODEL write');
    assert.equal(idxCheck > idxPatch, true, 'CHECK must follow PATCH');
    assert.equal(idxHandoff > idxCheck, true, 'HANDOFF must follow CHECK (M11)');

    // Check STARTING write carries request lists
    const startingH = timeline[idxStarting].snap.handoffs.find((h) => h.state === 'STARTING');
    assert.deepEqual(startingH.beforeStart, requestBefore.beforeStart, 'STARTING beforeStart must match request.beforeStart');
    assert.deepEqual(startingH.openAtStart, requestBefore.openAtStart, 'STARTING openAtStart must match request.openAtStart');
    assert.equal(startingH.started, true);
    assert.equal(startingH.seq, 1);

    // Check MODEL write has to, toHost, startOpen === false
    const modelH = timeline[idxModel].snap.handoffs.find((h) => h.handoffId === startingH.handoffId);
    assert.equal(modelH.to, newSuccId);
    assert.equal(modelH.toHost, COMP_SEAT);
    assert.equal(modelH.startOpen, false);

    // Check final HANDOFF POST & stored OFFER state
    const handoffPosts = eNew.posts().filter((p) => p.path === msgsPath(newSuccId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'HANDOFF');
    assert.equal(handoffPosts.length, 1, 'expected exactly 1 HANDOFF POST to successor');
    const hBody = extractBodyText(handoffPosts[0].body.text);
    assert.equal(hBody.text.includes(`handoff=${startingH.handoffId} seq=1`), true);

    const pFinal = await readJson(projFile);
    assert.equal(pFinal.slots[0].sessionId, childId, 'slot.sessionId must stay unchanged');
    const hFinal = pFinal.handoffs.find((h) => h.handoffId === startingH.handoffId);
    assert.equal(hFinal.state, 'OFFER');
    assert.equal(hFinal.record.successor, newSuccId);

    const id8 = startingH.handoffId.slice(0, 8);
    assert.equal(eNew.out.some((l) => l.includes(`handoff=${id8} successor=${newSuccId}`)), true, `missing handoff=<id8> successor=<to>:\n${eNew.out.join('\n')}`);
    assert.equal(eNew.out.at(-1), `handoff ${id8} state=OFFER`, `last stdout line mismatch:\n${eNew.out.join('\n')}`);
  });

  // 2) --json output
  await withTempWorkspace(async (ws) => {
    const newSuccId = uid(31);
    const ctx = await setupActiveProject(ws, { confirmWork: true, seatHost: COMP_SEAT, orchestratorModel: 'model-orch' });
    const { routes: baseRoutes, seat, mainId, clock } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSuccId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(newSuccId, { answerModelId: 'model-orch' }),
    };
    const recFile = await writeRecordFile(ws.workDir, 's1b-json.json', makeValidRecord());
    const eJson = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--json'];
    assertStateInTemp(ws.mainHome, argv, eJson.deps);
    const code = await runCli(argv, eJson.deps);
    assert.equal(code, EXIT.PENDING, JSON.stringify(eJson.err));
    const parsed = JSON.parse(eJson.out[0]);
    assert.equal(parsed.state, 'OFFER');
    assert.equal(parsed.to, newSuccId);
  });
});

test('child handoff S1c: seat without hostComputerId starts on stateHost with fallback line and includes agent-model line in brief when slot.models.agent is set', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const newSuccId = uid(32);
    const ctx = await setupActiveProject(ws, {
      viaTemplateWithoutHost: true, orchestratorModel: 'model-orch', agentModel: 'model-agent', confirmWork: true,
    });
    const { routes: baseRoutes, projFile, seat, mainId, clock } = ctx;
    assert.equal(seat.hostComputerId, null, 'fixture precondition: seat hostComputerId must be null');
    assert.equal(seat.models.agent, 'model-agent');

    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSuccId } },
      ...makeModelCheckRoutes(newSuccId, { answerModelId: 'model-orch' }),
    };
    const recFile = await writeRecordFile(ws.workDir, 's1c.json', makeValidRecord());
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
    assertStateInTemp(ws.mainHome, argv, eNew.deps);
    const code = await runCli(argv, eNew.deps);
    assert.equal(code, EXIT.PENDING, JSON.stringify(eNew.err));

    const createCalls = eNew.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
    assert.equal(createCalls.length, 1);
    assert.deepEqual(createCalls[0].body.target, { kind: 'computer', computerId: COMP_MAIN });
    assert.equal(createCalls[0].body.brief.includes(A3_EXTRA_LINE), true);
    assert.equal(createCalls[0].body.brief.includes('model-agent'), true, 'brief must include agent model line when slot.models.agent is set');

    const h = (await readJson(projFile)).handoffs[0];
    const id8 = h.handoffId.slice(0, 8);
    assert.equal(h.toHost, COMP_MAIN, 'toHost must fall back to startHost (stateHost) when response omits computerId');
    const allLines = [...eNew.out, ...eNew.err];
    assert.equal(
      allLines.some((l) => l.includes(`handoff ${id8}: seat computer unknown; starting on the project computer`)),
      true,
      `missing fallback host line:\n${allLines.join('\n')}`,
    );
    assert.equal(eNew.out.at(-1), `handoff ${id8} state=OFFER`);
  });
});

test('child handoff S1d: documented multi-home path (ask -> predecessor receive -> send passcode+JSON -> main receive -> handoff new) preserves d1 including ZWNJ', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const newSuccId = uid(33);
    const zwnj = String.fromCharCode(0x200c);
    const origRec = makeValidRecord({ status: `Line with ZWNJ${zwnj}preserved\nSecond line` });
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes: baseRoutes, projFile, seat, mainId, childId, clock } = ctx;

    // 1) Main runs handoff ask
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const askPost = rAsk.posts().find((p) => p.path === msgsPath(childId)).body.text;

    // 2) Predecessor receives WORK request via wsr receive --file
    const rChildRecv = await deliverText(ws.childHome, ws.workDir, childId, askPost, { routes: baseRoutes, clock, uuidStart: 320 });
    assert.equal(rChildRecv.code, EXIT.OK, JSON.stringify(rChildRecv.err));
    assert.equal(rChildRecv.out.some((l) => l === `passcode=${kw}`), true, `predecessor receive missing passcode line:\n${rChildRecv.out.join('\n')}`);

    // 3) Predecessor sends passcode line + JSON via wsr send <main> --file
    const replyFile = path.join(ws.workDir, 'pred-reply.txt');
    await fsp.writeFile(replyFile, `passcode=${kw}\n${JSON.stringify(origRec, null, 2)}`, 'utf8');
    const eSend = makeEnv(ws.childHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 340 });
    assertStateInTemp(ws.childHome, ['send', mainId, '--file', replyFile], eSend.deps);
    const sendCode = await runCli(['send', mainId, '--file', replyFile], eSend.deps);
    assert.equal(sendCode === EXIT.OK || sendCode === EXIT.PENDING, true, JSON.stringify(eSend.err));
    const msgToMain = eSend.posts().find((p) => p.path === msgsPath(mainId)).body.text;

    // 4) Main receives MSG via wsr receive --file, writes lines after passcode= unchanged into file
    const rMainRecv = await deliverText(ws.mainHome, ws.workDir, mainId, msgToMain, { routes: baseRoutes, clock, uuidStart: 360 });
    assert.equal(rMainRecv.code, EXIT.OK, JSON.stringify(rMainRecv.err));
    const kwIdx = rMainRecv.out.findIndex((l) => l === `passcode=${kw}`);
    assert.equal(kwIdx >= 0, true, `main receive missing passcode line:\n${rMainRecv.out.join('\n')}`);
    const extractedFile = path.join(ws.workDir, 'extracted-rec.json');
    await fsp.writeFile(extractedFile, rMainRecv.out.slice(kwIdx + 1).join('\n'), 'utf8');

    // 5) Main runs handoff new with extracted file -> stored d1 equals original record with ZWNJ preserved
    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSuccId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(newSuccId, { answerModelId: 'model-orch' }),
    };
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const argv = ['handoff', 'new', seat.name, '--file', extractedFile, '--passcode', kw];
    assertStateInTemp(ws.mainHome, argv, eNew.deps);
    const code = await runCli(argv, eNew.deps);
    assert.equal(code, EXIT.PENDING, JSON.stringify(eNew.err));

    const h = (await readJson(projFile)).handoffs[0];
    assert.deepEqual(h.d1, origRec, 'stored d1 must equal original record with ZWNJ intact');
    assert.equal(h.d1.status.includes(zwnj), true, 'ZWNJ must survive the documented path');
  });
});

test('child handoff S1e: first HANDOFF rejected (403 -> DISCARDED reason=DELIVERY, --json, G6, exit 1) and deadline passed before first attempt (reason=DEADLINE) never print state=OFFER (R3-01, M20)', { timeout: CASE_MS }, async () => {
  // 1) HTTP 403 on HANDOFF (text and --json)
  for (const useJson of [false, true]) {
    await withTempWorkspace(async (ws) => {
      const newSuccId = uid(34);
      const ctx = await setupActiveProject(ws, { confirmWork: true });
      const { routes: baseRoutes, projFile, seat, mainId, clock } = ctx;
      const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
      assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
      const kw = parsePasscodeFromOut(rAsk.out);

      const routes = {
        ...baseRoutes,
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSuccId, computerId: COMP_SEAT } },
        ...makeModelCheckRoutes(newSuccId, {
          answerModelId: 'model-orch',
          postSpec: { status: 403, json: { error: 'forbidden' } },
        }),
        'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
      };
      const recFile = await writeRecordFile(ws.workDir, 's1e-403.json', makeValidRecord());
      const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
      const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, ...(useJson ? ['--json'] : [])];
      assertStateInTemp(ws.mainHome, argv, eNew.deps);
      const code = await runCli(argv, eNew.deps);

      assert.equal(code, EXIT.FAIL, `403 HANDOFF must exit 1, got ${code}: ${JSON.stringify(eNew.err)}`);
      const h = (await readJson(projFile)).handoffs[0];
      const id8 = h.handoffId.slice(0, 8);
      assert.equal(h.state, 'DISCARDED');
      assert.equal(h.reason, 'DELIVERY');
      const combined = [...eNew.out, ...eNew.err].join('\n');
      assert.equal(combined.includes('state=OFFER'), false, `must never print state=OFFER on failed HANDOFF (M20):\n${combined}`);

      if (useJson) {
        const parsed = JSON.parse(eNew.out[0]);
        assert.equal(parsed.state, 'DISCARDED');
        assert.equal(parsed.reason, 'DELIVERY');
      } else {
        assert.equal(eNew.out.at(-1), `handoff ${id8} state=DISCARDED reason=DELIVERY`, `last stdout line mismatch (M20):\n${eNew.out.join('\n')}`);
        assert.equal(
          combined.includes(`successor ${newSuccId} has no role in projects on this computer; ask the user to check in the Factory app whether it has other work before archiving it`),
          true,
          `missing G6 line:\n${combined}`,
        );
      }
    });
  }

  // 2) Offer deadline (until) crossed before first HANDOFF send attempt -> DISCARDED reason=DEADLINE, 0 HANDOFF POSTs
  await withTempWorkspace(async (ws) => {
    const newSuccId = uid(35);
    const clock = { t: T0 };
    const ctx = await setupActiveProject(ws, { confirmWork: true, clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: newSuccId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(newSuccId, { answerModelId: 'model-orch' }),
    };
    const recFile = await writeRecordFile(ws.workDir, 's1e-deadline.json', makeValidRecord());
    let jumped = false;
    const eNew = makeEnv(ws.mainHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          const snap = normPath(dst) === normPath(projFile) ? JSON.parse(await fsp.readFile(src, 'utf8')) : null;
          const res = await orig(src, dst);
          if (!jumped && snap?.slots?.[0]?.events?.some((ev) => ev.typ === 'HANDOFF' && ev.state === 'ATTEMPT')) {
            jumped = true;
            clock.t += 55 * MIN;
          }
          return res;
        },
      },
    });
    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
    assertStateInTemp(ws.mainHome, argv, eNew.deps);
    const code = await runCli(argv, eNew.deps);

    assert.equal(jumped, true, 'ATTEMPT rename hook must fire before HANDOFF POST');
    assert.equal(code, EXIT.FAIL, `DEADLINE HANDOFF must exit 1, got ${code}: ${JSON.stringify(eNew.err)}`);
    const handoffPosts = eNew.posts().filter((p) => p.path === msgsPath(newSuccId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'HANDOFF');
    assert.equal(handoffPosts.length, 0, 'must send 0 HANDOFF POSTs after crossing until');
    const h = (await readJson(projFile)).handoffs[0];
    const id8 = h.handoffId.slice(0, 8);
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'DEADLINE');
    assert.equal(eNew.out.at(-1), `handoff ${id8} state=DISCARDED reason=DEADLINE`, `last stdout line mismatch (M20):\n${eNew.out.join('\n')}`);
    const deadlineCombined = [...eNew.out, ...eNew.err].join('\n');
    assert.equal(deadlineCombined.includes('state=OFFER'), false);
    assert.equal(
      deadlineCombined.includes(`successor ${newSuccId} has no role in projects on this computer; ask the user to check in the Factory app whether it has other work before archiving it`),
      true,
      `missing G6 line on DEADLINE:\n${deadlineCombined}`,
    );
  });
});

// ===========================================================================
// S2: Rejected before the start (G1)
// ===========================================================================

test('child handoff S2a: handoff new rejects missing --file, invalid D1, INVALID_STATE, CLOSING, MODEL_MISSING, and all 5 open handoff states without --replace — before and under lock, 0 HTTP, byte-identical', { timeout: CASE_MS }, async () => {
  // 1) Pre-check rejections: missing --file, invalid D1, INVALID_STATE, CLOSING, MODEL_MISSING
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true, orchestratorModel: 'model-orch' });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const validFile = await writeRecordFile(ws.workDir, 'valid.json', makeValidRecord());
    const badFile = await writeRecordFile(ws.workDir, 'bad.json', makeValidRecord({ task: '   ' }));
    const rawBase = await fsp.readFile(projFile);

    // Missing --file -> exit 2 usage:
    const eMiss = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assertStateInTemp(ws.mainHome, ['handoff', 'new', seat.name, '--passcode', kw], eMiss.deps);
    assert.equal(await runCli(['handoff', 'new', seat.name, '--passcode', kw], eMiss.deps), EXIT.USAGE);
    assert.match(eMiss.err.join('\n'), /^usage:/m);
    assert.equal(eMiss.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBase);

    // Invalid D1 record -> exit 2 invalid handoff record
    const eBad = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', badFile, '--passcode', kw], eBad.deps), EXIT.USAGE);
    assert.equal(eBad.err.join('\n').includes('invalid handoff record: task'), true, `stderr: ${eBad.err.join('\n')}`);
    assert.equal(eBad.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBase);

    // Not main -> NO_PROJECT (7)
    const eNoProj = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: uid(99) }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', validFile, '--passcode', kw], eNoProj.deps), EXIT.REJECTED);
    assert.match(eNoProj.err.join('\n'), /^NO_PROJECT:/m);
    assert.equal(eNoProj.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBase);
  });

  // INVALID_STATE (seat RELEASING)
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['team', 'release', seat.name], eRel.deps), EXIT.OK);
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^INVALID_STATE:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // CLOSING
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const p = await readJson(projFile);
    p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
    await writeJson(projFile, p);
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^CLOSING:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // MODEL_MISSING (S2.7: seat added with --model unchanged has models.orchestrator = null, no --model)
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true, orchestratorModel: null });
    const { routes, projFile, seat, mainId, clock } = ctx;
    assert.equal(seat.models.orchestrator, null);
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^MODEL_MISSING:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 2) Open handoff in each of the 5 open states without --replace -> HANDOFF_OPEN
  for (const openState of ['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']) {
    await withTempWorkspace(async (ws) => {
      const succId = uid(40);
      const ctx = await setupActiveProject(ws, { confirmWork: true });
      const { routes: baseRoutes, projFile, seat, mainId, childId, clock } = ctx;
      const recFile = await writeRecordFile(ws.workDir, `open-${openState}.json`, makeValidRecord());
      let kw;
      if (openState === 'STARTING' || openState === 'MODEL') {
        kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
        const p = await readJson(projFile);
        p.slots[0].handoffSeq = 1;
        p.handoffs = [makeG2HandoffEntry({
          roleId: seat.roleId, from: childId,
          to: openState === 'MODEL' ? succId : null,
          toHost: openState === 'MODEL' ? COMP_SEAT : null,
          startOpen: openState === 'STARTING',
          state: openState,
        })];
        await writeJson(projFile, p);
      } else {
        const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
        assert.equal(rAsk.code, EXIT.PENDING, `${openState} ask: ${JSON.stringify(rAsk.err)}`);
        kw = parsePasscodeFromOut(rAsk.out);
        const startRoutes = openState === 'UNCLEAR'
          ? { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } }
          : {
            ...baseRoutes,
            'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
            ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
          };
        const e1 = makeEnv(ws.mainHome, { routes: startRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
        assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
        if (openState === 'RECORD') {
          const offerPost = e1.posts().find((p) => p.path === msgsPath(succId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'HANDOFF').body.text;
          const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerPost, { routes: startRoutes, clock, uuidStart: 370 });
          await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: startRoutes, clock, uuidStart: 380 });
        }
      }
      assert.equal((await readJson(projFile)).handoffs[0].state, openState);
      const rawBefore = await fsp.readFile(projFile);

      const eDup = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
      const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eDup.deps);
      assert.equal(code, EXIT.REJECTED, `${openState}: expected exit 7, got ${code}: ${JSON.stringify(eDup.err)}`);
      assert.match(eDup.err.join('\n'), /^HANDOFF_OPEN:/m, `${openState}: expected HANDOFF_OPEN`);
      assert.equal(eDup.calls.length, 0, `${openState}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${openState}: project file must stay byte-identical`);
    });
  }

  // 3) Under-lock breakpoint re-checks (pattern handoff S3d)
  if (OS_LOCK) {
    const lockScenarios = [
      {
        label: 'closing under lock', code: 'CLOSING',
        mutate: async ({ projFile, mainId, clock }) => {
          const p = await readJson(projFile);
          p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
          await writeJson(projFile, p);
        },
      },
      {
        label: 'seat leaves ACTIVE under lock', code: 'INVALID_STATE',
        mutate: async ({ projFile }) => {
          const p = await readJson(projFile);
          p.slots[0].state = 'RELEASING';
          await writeJson(projFile, p);
        },
      },
      {
        label: 'orchestrator model cleared under lock', code: 'MODEL_MISSING',
        mutate: async ({ projFile }) => {
          const p = await readJson(projFile);
          p.slots[0].models.orchestrator = null;
          await writeJson(projFile, p);
        },
      },
      ...['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD'].map((st) => ({
        label: `open ${st} appears under lock`, code: 'HANDOFF_OPEN',
        mutate: async ({ projFile, seat, childId }) => {
          const p = await readJson(projFile);
          p.handoffs = [makeG2HandoffEntry({
            roleId: seat.roleId, from: childId,
            to: st === 'STARTING' || st === 'UNCLEAR' ? null : uid(49),
            toHost: st === 'STARTING' || st === 'UNCLEAR' ? null : COMP_SEAT,
            startOpen: st === 'STARTING' || st === 'UNCLEAR',
            state: st,
          })];
          await writeJson(projFile, p);
        },
      })),
    ];

    for (const sc of lockScenarios) {
      await withTempWorkspace(async (ws) => {
        const ctx = await setupActiveProject(ws, { confirmWork: true });
        const { routes, mainStateDir, projFile, seat, mainId, clock } = ctx;
        const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
        const recFile = await writeRecordFile(ws.workDir, 'lock.json', makeValidRecord());
        const locksPath = path.join(mainStateDir, 'locks');
        let fired = false;
        let rawAfterMutate = null;
        const e = makeEnv(ws.mainHome, {
          routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600,
          fsOverrides: {
            lstat: async (orig, p, ...rest) => {
              if (!fired && normPath(p) === normPath(locksPath)) {
                fired = true;
                await sc.mutate(ctx);
                rawAfterMutate = await fsp.readFile(projFile);
              }
              return orig(p, ...rest);
            },
          },
        });
        const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
        assertStateInTemp(ws.mainHome, argv, e.deps);
        const code = await runCli(argv, e.deps);
        assert.equal(fired, true, `${sc.label}: lock breakpoint did not fire`);
        assert.equal(code, EXIT.REJECTED, `${sc.label}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
        assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'), `${sc.label}: expected ${sc.code}`);
        assert.equal(e.calls.length, 0, `${sc.label}: expected 0 HTTP`);
        assert.deepEqual(await fsp.readFile(projFile), rawAfterMutate, `${sc.label}: project file must stay byte-identical`);
      });
    }
  }
});

test('child handoff S2b: character rule rejects raw U+200B via S1 path (becomes U+FFFD) and direct U+FFFD with exit 2 naming field and 0 HTTP', { timeout: CASE_MS }, async () => {
  const zwsp = String.fromCharCode(0x200b);
  const fffd = String.fromCharCode(0xfffd);

  // 1) Raw U+200B sent via S1 path -> arrives as U+FFFD in main receive -> handoff new rejects exit 2 naming field
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, childId, clock } = ctx;
    const rAsk = await runAsk(ws, { routes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const badRec = makeValidRecord({ work_state_ref: `branch/with${zwsp}zwsp` });
    const replyFile = path.join(ws.workDir, 'reply-zwsp.txt');
    await fsp.writeFile(replyFile, `passcode=${kw}\n${JSON.stringify(badRec)}`, 'utf8');
    const eSend = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 320 });
    await runCli(['send', mainId, '--file', replyFile], eSend.deps);
    const msgToMain = eSend.posts().find((p) => p.path === msgsPath(mainId)).body.text;

    const rMainRecv = await deliverText(ws.mainHome, ws.workDir, mainId, msgToMain, { routes, clock, uuidStart: 340 });
    assert.equal(rMainRecv.code, EXIT.OK);
    const kwIdx = rMainRecv.out.findIndex((l) => l === `passcode=${kw}`);
    assert.equal(kwIdx >= 0, true);
    const extracted = rMainRecv.out.slice(kwIdx + 1).join('\n');
    assert.equal(extracted.includes(fffd), true, 'safeText in receive must have replaced U+200B with U+FFFD');
    const recFile = await writeRecordFile(ws.workDir, 'extracted-zwsp.json', extracted);

    const rawBefore = await fsp.readFile(projFile);
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps);
    assert.equal(code, EXIT.USAGE, `expected exit 2, got ${code}: ${JSON.stringify(eNew.err)}`);
    assert.equal(eNew.err.join('\n').includes('invalid handoff record: work_state_ref'), true, `stderr: ${eNew.err.join('\n')}`);
    assert.match(eNew.err.join('\n'), /U\+FFFD/i);
    assert.equal(eNew.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 2) Direct U+FFFD in record file -> exit 2 naming field, 0 HTTP
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const recFile = await writeRecordFile(ws.workDir, 'direct-fffd.json', makeValidRecord({ evidence_ref: `proof-${fffd}-bad` }));
    const rawBefore = await fsp.readFile(projFile);

    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps);
    assert.equal(code, EXIT.USAGE, `expected exit 2, got ${code}: ${JSON.stringify(eNew.err)}`);
    assert.equal(eNew.err.join('\n').includes('invalid handoff record: evidence_ref'), true, `stderr: ${eNew.err.join('\n')}`);
    assert.match(eNew.err.join('\n'), /U\+FFFD/i);
    assert.equal(eNew.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});

test('child handoff S2c: wsr handoff start rejects STARTING, UNCLEAR, and MODEL with and without --replace as HANDOFF_OPEN with G1 hint and 0 HTTP', { timeout: CASE_MS }, async () => {
  const freeTarget = uid(41);
  for (const state of ['STARTING', 'UNCLEAR', 'MODEL']) {
    for (const replace of [false, true]) {
      await withTempWorkspace(async (ws) => {
        const ctx = await setupActiveProject(ws, {
          confirmWork: true,
          extraSessions: [{ id: freeTarget, title: 'ManualTarget', computerId: COMP_OTHER }],
        });
        const { routes: baseRoutes, projFile, seat, mainId, childId, clock } = ctx;
        const recFile = await writeRecordFile(ws.workDir, `s2c-${state}.json`, makeValidRecord());
        let kw;
        if (state === 'UNCLEAR') {
          const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
          assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
          kw = parsePasscodeFromOut(rAsk.out);
          const failRoutes = { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } };
          const eUnk = makeEnv(ws.mainHome, { routes: failRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
          assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eUnk.deps), EXIT.PENDING);
        } else {
          kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
          const p = await readJson(projFile);
          p.slots[0].handoffSeq = 1;
          p.handoffs = [makeG2HandoffEntry({
            roleId: seat.roleId, from: childId,
            to: state === 'MODEL' ? uid(42) : null,
            toHost: state === 'MODEL' ? COMP_SEAT : null,
            startOpen: state === 'STARTING',
            state,
          })];
          await writeJson(projFile, p);
        }
        assert.equal((await readJson(projFile)).handoffs[0].state, state);
        const rawBefore = await fsp.readFile(projFile);

        const eStart = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
        const argv = ['handoff', 'start', seat.name, '--to', freeTarget, '--file', recFile, '--passcode', kw, ...(replace ? ['--replace'] : [])];
        assertStateInTemp(ws.mainHome, argv, eStart.deps);
        const code = await runCli(argv, eStart.deps);
        const tag = `${state}/replace=${replace}`;
        assert.equal(code, EXIT.REJECTED, `${tag}: expected exit 7, got ${code}: ${JSON.stringify(eStart.err)}`);
        assert.match(eStart.err.join('\n'), /^HANDOFF_OPEN:/m, `${tag}: expected HANDOFF_OPEN`);
        const allOut = [...eStart.out, ...eStart.err].join('\n');
        assert.equal(
          allOut.includes('use `wsr handoff new') && allOut.includes('--replace` or `wsr handoff abort'),
          true,
          `${tag}: missing G1 hint line:\n${allOut}`,
        );
        assert.equal(eStart.calls.length, 0, `${tag}: expected 0 HTTP`);
        assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${tag}: project file must stay byte-identical`);
      });
    }
  }
});

test('child handoff S2d: redaction rule rejects fk-prefixed branch ref after S1 path and direct [REDACTED] with exit 2 naming field and 0 HTTP (R2-13, M17)', { timeout: CASE_MS }, async () => {
  const fkBranch = ['refs/heads/', 'f', 'k', '-installer'].join('');

  // 1) Through the S1 path: wsr send redacts fk-installer -> [REDACTED] -> handoff new rejects
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, childId, clock } = ctx;
    const rAsk = await runAsk(ws, { routes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const rec = makeValidRecord({ work_state_ref: fkBranch });
    const replyFile = path.join(ws.workDir, 'reply-fk.txt');
    await fsp.writeFile(replyFile, `passcode=${kw}\n${JSON.stringify(rec)}`, 'utf8');
    const eSend = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 320 });
    await runCli(['send', mainId, '--file', replyFile], eSend.deps);
    const msgToMain = eSend.posts().find((p) => p.path === msgsPath(mainId)).body.text;

    const rMainRecv = await deliverText(ws.mainHome, ws.workDir, mainId, msgToMain, { routes, clock, uuidStart: 340 });
    assert.equal(rMainRecv.code, EXIT.OK);
    const kwIdx = rMainRecv.out.findIndex((l) => l === `passcode=${kw}`);
    assert.equal(kwIdx >= 0, true);
    const extracted = rMainRecv.out.slice(kwIdx + 1).join('\n');
    assert.equal(extracted.includes('[REDACTED]'), true, 'wsr send must have redacted the fk- prefix');
    const recFile = await writeRecordFile(ws.workDir, 'extracted-fk.json', extracted);

    const rawBefore = await fsp.readFile(projFile);
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps);
    assert.equal(code, EXIT.USAGE, `expected exit 2 (M17), got ${code}: ${JSON.stringify(eNew.err)}`);
    assert.equal(eNew.err.join('\n').includes('invalid handoff record: work_state_ref'), true, `stderr: ${eNew.err.join('\n')}`);
    assert.equal(eNew.err.join('\n').includes('[REDACTED]'), true, `stderr must mention [REDACTED]: ${eNew.err.join('\n')}`);
    assert.equal(eNew.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 2) Direct [REDACTED] value in record file -> exit 2 naming field, 0 HTTP (M17)
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const recFile = await writeRecordFile(ws.workDir, 'direct-redacted.json', makeValidRecord({ evidence_ref: 'commit/[REDACTED]' }));
    const rawBefore = await fsp.readFile(projFile);

    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps);
    assert.equal(code, EXIT.USAGE, `expected exit 2 (M17), got ${code}: ${JSON.stringify(eNew.err)}`);
    assert.equal(eNew.err.join('\n').includes('invalid handoff record: evidence_ref'), true);
    assert.equal(eNew.err.join('\n').includes('[REDACTED]'), true);
    assert.equal(eNew.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});

test('child handoff S2e: handoff new --replace in OFFER and RECORD (incl. confirmed HANDOFF and HANDOFF_DATA) rejects with HANDOFF_OPEN, 0 HTTP, byte-identical (R2-01, M18)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const succId = uid(43);
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes: baseRoutes, projFile, seat, mainId, clock } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };
    const recFile = await writeRecordFile(ws.workDir, 's2e.json', makeValidRecord());
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    const assertBlocked = async (label) => {
      const rawBefore = await fsp.readFile(projFile);
      const eRep = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
      const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eRep.deps);
      assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7 (M18), got ${code}: ${JSON.stringify(eRep.err)}`);
      assert.match(eRep.err.join('\n'), /^HANDOFF_OPEN:/m, `${label}: expected HANDOFF_OPEN`);
      const allOut = [...eRep.out, ...eRep.err].join('\n');
      assert.equal(
        allOut.includes('the offer for this seat is running; wait for its result or run') && allOut.includes('wsr handoff abort'),
        true,
        `${label}: missing G1 hint line:\n${allOut}`,
      );
      assert.equal(eRep.calls.length, 0, `${label}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must stay byte-identical`);
    };

    // 1) OFFER
    assert.equal((await readJson(projFile)).handoffs[0].state, 'OFFER');
    await assertBlocked('OFFER');

    // 2) RECORD (open HANDOFF_DATA)
    const offerBody = e1.posts().find((p) => p.path === msgsPath(succId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'HANDOFF').body.text;
    const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 340 });
    const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 360 });
    assert.equal((await readJson(projFile)).handoffs[0].state, 'RECORD');
    await assertBlocked('RECORD open');

    // 3) RECORD with BOTH HANDOFF and HANDOFF_DATA confirmed (CONFIRMED)
    const dataBody = rMainAck.posts().find((p) => p.path === msgsPath(succId)).body.text;
    const rData = await deliverText(ws.succHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 380 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 390 });
    const pConf = await readJson(projFile);
    assert.equal(pConf.slots[0].events.filter((e) => e.typ === 'HANDOFF' || e.typ === 'HANDOFF_DATA').every((e) => e.endState === 'CONFIRMED'), true);
    await assertBlocked('RECORD confirmed');
  });
});

test('child handoff S2f: handoff start --to <to> of a router-started entry (after abort in MODEL, DISCARDED(MODEL), and DISCARDED(REPLACED)) rejects with STARTED_SUCCESSOR and 0 HTTP (R2-03)', { timeout: CASE_MS }, async () => {
  // 1) After abort in MODEL
  await withTempWorkspace(async (ws) => {
    const startedTo = uid(44);
    const ctx = await setupActiveProject(ws, {
      confirmWork: true,
      extraSessions: [{ id: startedTo, title: 'RenamedSession', computerId: COMP_SEAT }],
    });
    const { routes, projFile, seat, mainId, childId, clock } = ctx;
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const hId = uid(744);
    const p = await readJson(projFile);
    p.slots[0].handoffSeq = 1;
    p.handoffs = [makeG2HandoffEntry({ handoffId: hId, roleId: seat.roleId, from: childId, to: startedTo, toHost: COMP_SEAT, state: 'MODEL' })];
    await writeJson(projFile, p);

    const eAbort = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 310 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAbort.deps), EXIT.OK, JSON.stringify(eAbort.err));
    assert.equal((await readJson(projFile)).handoffs[0].reason, 'ABORTED');

    const rawBefore = await fsp.readFile(projFile);
    const recFile = await writeRecordFile(ws.workDir, 's2f-abort.json', makeValidRecord());
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    const code = await runCli(['handoff', 'start', seat.name, '--to', startedTo, '--file', recFile, '--passcode', kw], eStart.deps);
    assert.equal(code, EXIT.REJECTED, `after abort in MODEL: got ${code}: ${JSON.stringify(eStart.err)}`);
    assert.match(eStart.err.join('\n'), /^STARTED_SUCCESSOR:/m);
    assert.equal([...eStart.out, ...eStart.err].join('\n').includes(`session ${startedTo} was started for handoff ${hId.slice(0, 8)}; it gets no offer by hand`), true);
    assert.equal(eStart.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 2) After DISCARDED(MODEL) (real flow: PATCH 500)
  await withTempWorkspace(async (ws) => {
    const startedTo = uid(45);
    const ctx = await setupActiveProject(ws, {
      confirmWork: true,
      extraSessions: [{ id: startedTo, title: 'RenamedModelFail', computerId: COMP_SEAT }],
    });
    const { routes: baseRoutes, projFile, seat, mainId, clock } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const failModelRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: startedTo, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(startedTo, { patchSpec: { status: 500, json: { error: 'patch failed' } } }),
    };
    const recFile = await writeRecordFile(ws.workDir, 's2f-model.json', makeValidRecord());
    const eNew = makeEnv(ws.mainHome, { routes: failModelRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.FAIL);
    const h = (await readJson(projFile)).handoffs[0];
    assert.equal(h.state, 'DISCARDED');
    assert.equal(h.reason, 'MODEL');

    const rawBefore = await fsp.readFile(projFile);
    const eStart = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    const code = await runCli(['handoff', 'start', seat.name, '--to', startedTo, '--file', recFile, '--passcode', kw], eStart.deps);
    assert.equal(code, EXIT.REJECTED);
    assert.match(eStart.err.join('\n'), /^STARTED_SUCCESSOR:/m);
    assert.equal(eStart.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 3) After DISCARDED(REPLACED) (real flow: handoff new -> confirmed RECORD -> handoff start --replace -> abort #2 -> handoff start --to startedTo)
  await withTempWorkspace(async (ws) => {
    const startedTo = uid(46), otherTo = uid(47);
    const ctx = await setupActiveProject(ws, {
      confirmWork: true,
      extraSessions: [
        { id: startedTo, title: 'RenamedReplaced', computerId: COMP_SEAT },
        { id: otherTo, title: 'OtherFree', computerId: COMP_OTHER },
      ],
    });
    const { routes: baseRoutes, projFile, seat, mainId, clock } = ctx;
    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);

    const routes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: startedTo, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(startedTo, { answerModelId: 'model-orch' }),
    };
    const recFile = await writeRecordFile(ws.workDir, 's2f-rep.json', makeValidRecord());
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING);

    // Confirm HANDOFF and HANDOFF_DATA so handoff start --replace can replace it with DISCARDED(REPLACED)
    const offerBody = eNew.posts().find((p) => p.path === msgsPath(startedTo) && parseHeader(p.body.text.split('\n')[0])?.typ === 'HANDOFF').body.text;
    const rOff = await deliverText(ws.succHome, ws.workDir, startedTo, offerBody, { routes, clock, uuidStart: 340 });
    const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes, clock, uuidStart: 360 });
    const dataBody = rMainAck.posts().find((p) => p.path === msgsPath(startedTo)).body.text;
    const rData = await deliverText(ws.succHome, ws.workDir, startedTo, dataBody, { routes, clock, uuidStart: 380 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 390 });

    const eRep = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 410 });
    const repCode = await runCli(['handoff', 'start', seat.name, '--to', otherTo, '--file', recFile, '--passcode', kw, '--replace'], eRep.deps);
    assert.equal(repCode === EXIT.OK || repCode === EXIT.PENDING, true, JSON.stringify(eRep.err));
    const h1 = (await readJson(projFile)).handoffs[0];
    assert.equal(h1.state, 'DISCARDED');
    assert.equal(h1.reason, 'REPLACED');

    // Abort handoff #2 so no open handoff masks STARTED_SUCCESSOR
    const eAb = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['handoff', 'abort', seat.name], eAb.deps), EXIT.OK);

    const rawBefore = await fsp.readFile(projFile);
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 430 });
    const code = await runCli(['handoff', 'start', seat.name, '--to', startedTo, '--file', recFile, '--passcode', kw], eStart.deps);
    assert.equal(code, EXIT.REJECTED);
    assert.match(eStart.err.join('\n'), /^STARTED_SUCCESSOR:/m);
    assert.equal(eStart.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});

test('child handoff S2g: handoff new rejects missing/empty --passcode (exit 2), missing or stale-holder request (REQUEST_MISSING), and wrong passcode (WRONG_PASSCODE), 0 HTTP, byte-identical (R2-04)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const recFile = await writeRecordFile(ws.workDir, 's2g.json', makeValidRecord());
    const rawNoReq = await fsp.readFile(projFile);

    // 1) Missing --passcode & empty --passcode -> exit 2 usage:
    for (const argv of [
      ['handoff', 'new', seat.name, '--file', recFile],
      ['handoff', 'new', seat.name, '--file', recFile, '--passcode', ''],
    ]) {
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
      assertStateInTemp(ws.mainHome, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE);
      assert.match(e.err.join('\n'), /^usage:/m);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawNoReq);
    }

    // 2) Without request -> REQUEST_MISSING (7)
    const fakeKw = `handoff-${seat.roleId.slice(0, 8).toLowerCase()}-11223344`;
    const eNoReq = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', fakeKw], eNoReq.deps), EXIT.REJECTED);
    assert.match(eNoReq.err.join('\n'), /^REQUEST_MISSING:/m);
    assert.equal([...eNoReq.out, ...eNoReq.err].join('\n').includes('wsr handoff ask'), true);
    assert.equal(eNoReq.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawNoReq);

    // 3) Request belonging to an earlier seat holder (from !== slot.sessionId) -> REQUEST_MISSING (7)
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const pStale = await readJson(projFile);
    pStale.slots[0].request.from = uid(999);
    await writeJson(projFile, pStale);
    const rawStale = await fsp.readFile(projFile);
    const eStale = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eStale.deps), EXIT.REJECTED);
    assert.match(eStale.err.join('\n'), /^REQUEST_MISSING:/m);
    assert.equal(eStale.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawStale);

    // 4) Wrong passcode -> WRONG_PASSCODE (7)
    const kwValid = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const rawValid = await fsp.readFile(projFile);
    const eWrong = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', `${kwValid.slice(0, -4)}dead`], eWrong.deps), EXIT.REJECTED);
    assert.match(eWrong.err.join('\n'), /^WRONG_PASSCODE:/m);
    assert.equal(
      [...eWrong.out, ...eWrong.err].join('\n').includes('this record answers another request; use the reply to the latest wsr handoff ask or ask again'),
      true,
    );
    assert.equal(eWrong.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawValid);
  });
});

test('child handoff S2h: wsr handoff ask rejects not-main (NO_PROJECT), seat not ACTIVE (INVALID_STATE), and closing project (CLOSING) with 0 HTTP and byte-identical project', { timeout: CASE_MS }, async () => {
  // 1) NO_PROJECT
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, clock } = ctx;
    const rawBefore = await fsp.readFile(projFile);
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: uid(99) }, clock });
    assertStateInTemp(ws.mainHome, ['handoff', 'ask', seat.name], e.deps);
    assert.equal(await runCli(['handoff', 'ask', seat.name], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^NO_PROJECT:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 2) Seat not ACTIVE (RELEASING)
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['team', 'release', seat.name], eRel.deps), EXIT.OK);
    const rawBefore = await fsp.readFile(projFile);
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'ask', seat.name], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^INVALID_STATE:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 3) CLOSING
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const p = await readJson(projFile);
    p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
    await writeJson(projFile, p);
    const rawBefore = await fsp.readFile(projFile);
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'ask', seat.name], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^CLOSING:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 4) Under-lock re-checks for handoff ask (INVALID_STATE and CLOSING)
  if (OS_LOCK) {
    const lockCases = [
      {
        label: 'seat leaves ACTIVE under lock', code: 'INVALID_STATE',
        mutate: async ({ projFile }) => { const p = await readJson(projFile); p.slots[0].state = 'RELEASING'; await writeJson(projFile, p); },
      },
      {
        label: 'project becomes closing under lock', code: 'CLOSING',
        mutate: async ({ projFile, mainId, clock }) => {
          const p = await readJson(projFile);
          p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
          await writeJson(projFile, p);
        },
      },
    ];
    for (const sc of lockCases) {
      await withTempWorkspace(async (ws) => {
        const ctx = await setupActiveProject(ws, { confirmWork: true });
        const { routes, mainStateDir, projFile, seat, mainId, clock } = ctx;
        const locksPath = path.join(mainStateDir, 'locks');
        let fired = false;
        let rawAfterMutate = null;
        const e = makeEnv(ws.mainHome, {
          routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400,
          fsOverrides: {
            lstat: async (orig, p, ...rest) => {
              if (!fired && normPath(p) === normPath(locksPath)) {
                fired = true;
                await sc.mutate(ctx);
                rawAfterMutate = await fsp.readFile(projFile);
              }
              return orig(p, ...rest);
            },
          },
        });
        assertStateInTemp(ws.mainHome, ['handoff', 'ask', seat.name], e.deps);
        const code = await runCli(['handoff', 'ask', seat.name], e.deps);
        assert.equal(fired, true, `${sc.label}: lock breakpoint did not fire`);
        assert.equal(code, EXIT.REJECTED, `${sc.label}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
        assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'));
        assert.equal(e.calls.length, 0);
        assert.deepEqual(await fsp.readFile(projFile), rawAfterMutate);
      });
    }
  }
});

test('child handoff S2i: handoff start title check rejects own/uppercase/other-seat/unknown-seat markers with STARTED_SUCCESSOR (1 GET, 0 POST), allows team-add and non-marker titles, rejects missing title with UNKNOWN_TITLE (R2-03, M3)', { timeout: CASE_MS }, async () => {
  // 1) Full R2-03 flow: /1 unclear -> empty search after 10 min -> DISCARDED(REPLACED) without to -> /2 rejected with 400 -> handoff start rejects late /1 (lower & upper)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const lateLower = uid(50), lateUpper = uid(51);
    const ctx = await setupActiveProject(ws, { confirmWork: true, clock });
    const { routes: baseRoutes, projFile, seat, mainId } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's2i.json', makeValidRecord());

    // /1 -> 500 (UNCLEAR)
    const routes500 = { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'err' } } };
    const e1 = makeEnv(ws.mainHome, { routes: routes500, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);

    // Wait 11 min, empty search -> /1 DISCARDED(REPLACED) without to, /2 -> 400 START_REFUSED
    clock.t = T0 + 11 * MIN;
    const routes400 = {
      ...baseRoutes,
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
      'POST /api/v0/sessions/workstreams': { status: 400, json: { error: 'refused' } },
    };
    const e2 = makeEnv(ws.mainHome, { routes: routes400, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], e2.deps), EXIT.FAIL);
    const pMid = await readJson(projFile);
    assert.equal(pMid.handoffs[0].reason, 'REPLACED');
    assert.equal(pMid.handoffs[0].to, null);
    assert.equal(pMid.handoffs[1].reason, 'START_REFUSED');

    const markerRoutes = makeSessionRoutes([
      { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
      { id: lateLower, title: `Worker [wsr:${slot8}/1]`, computerId: COMP_SEAT },
      { id: lateUpper, title: `Worker [WSR:${slot8.toUpperCase()}/1]`, computerId: COMP_SEAT },
    ]);
    const rawBefore = await fsp.readFile(projFile);

    for (const [label, targetId] of [['lowercase marker', lateLower], ['uppercase marker', lateUpper]]) {
      const eSt = makeEnv(ws.mainHome, { routes: markerRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 360 });
      const code = await runCli(['handoff', 'start', seat.name, '--to', targetId, '--file', recFile, '--passcode', kw], eSt.deps);
      assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7, got ${code}: ${JSON.stringify(eSt.err)}`);
      assert.match(eSt.err.join('\n'), /^STARTED_SUCCESSOR:/m, `${label}: expected STARTED_SUCCESSOR`);
      assert.equal(eSt.gets().length, 1, `${label}: expected exactly 1 GET`);
      assert.equal(eSt.patches().length, 0, `${label}: expected 0 PATCH`);
      assert.equal(eSt.posts().length, 0, `${label}: expected 0 POST`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must stay byte-identical`);
    }
  });

  // 2) Marker of another seat in this project (catches M3), unknown seat marker, allowed titles, and missing/non-string title
  await withTempWorkspace(async (ws) => {
    const child2Id = uid(52), otherSeatMarkerId = uid(53), unknownSeatMarkerId = uid(54);
    const teamAddMarkerId = uid(55), nonHexMarkerId = uid(56), missingTitleId = uid(57), nonStringTitleId = uid(58);
    const ctx = await setupActiveProject(ws, {
      confirmWork: true,
      extraSessions: [{ id: child2Id, title: 'SecondWorker', computerId: COMP_SEAT }],
    });
    const { routes: baseRoutes, projFile, seat, mainId, clock } = ctx;
    const slot8 = seat.roleId.slice(0, 8).toLowerCase();

    // Add a second seat to this project so we have a real other-seat slot8 for M3
    const t2File = path.join(ws.workDir, 'task2.txt');
    await fsp.writeFile(t2File, 'Second seat task', 'utf8');
    let seq2 = 250;
    const eAdd2 = makeEnv(ws.mainHome, {
      routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 250,
      extraDeps: { randomUUID: () => ['11111111', '0000', '4000', '8000', String(++seq2).padStart(12, '0')].join('-') },
    });
    assert.equal(await runCli(['team', 'add', '--existing', child2Id, '--model', 'unchanged', '--text-file', t2File], eAdd2.deps), EXIT.OK);
    const seat2 = (await readJson(projFile)).slots[1];
    const seat2Slot8 = seat2.roleId.slice(0, 8).toLowerCase();
    assert.notEqual(seat2Slot8, slot8);

    const routes = makeSessionRoutes([
      { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
      { id: otherSeatMarkerId, title: `SecondWorker [wsr:${seat2Slot8}/1]`, computerId: COMP_SEAT },
      { id: unknownSeatMarkerId, title: 'Ghost [wsr:deadbeef/1]', computerId: COMP_SEAT },
      { id: teamAddMarkerId, title: `Worker [wsr:${slot8}]`, computerId: COMP_SEAT },
      { id: nonHexMarkerId, title: 'Worker [wsr:not8hex/1]', computerId: COMP_SEAT },
      { id: missingTitleId, omitTitle: true, computerId: COMP_SEAT },
      { id: nonStringTitleId, title: 12345, computerId: COMP_SEAT },
    ]);

    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const recFile = await writeRecordFile(ws.workDir, 's2i-2.json', makeValidRecord());
    const rawBefore = await fsp.readFile(projFile);

    // Other seat marker (M3) & unknown seat marker -> STARTED_SUCCESSOR, 1 GET, 0 POST
    for (const [label, targetId] of [['other seat marker (M3)', otherSeatMarkerId], ['unknown seat marker', unknownSeatMarkerId]]) {
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
      const code = await runCli(['handoff', 'start', seat.name, '--to', targetId, '--file', recFile, '--passcode', kw], e.deps);
      assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^STARTED_SUCCESSOR:/m, `${label}: expected STARTED_SUCCESSOR`);
      assert.equal(e.gets().length, 1, `${label}: expected 1 GET`);
      assert.equal(e.posts().length, 0, `${label}: expected 0 POST`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    }

    // Missing title & non-string title -> UNKNOWN_TITLE, 1 GET, 0 POST
    for (const [label, targetId] of [['missing title', missingTitleId], ['non-string title', nonStringTitleId]]) {
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
      const code = await runCli(['handoff', 'start', seat.name, '--to', targetId, '--file', recFile, '--passcode', kw], e.deps);
      assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^UNKNOWN_TITLE:/m, `${label}: expected UNKNOWN_TITLE`);
      assert.equal(e.gets().length, 1);
      assert.equal(e.posts().length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    }

    // Allowed titles: team add marker `[wsr:<slot8>]` and non-matching `[wsr:not8hex/1]` -> offer proceeds
    for (const [label, targetId] of [['team-add marker without slash', teamAddMarkerId], ['non-hex wsr tag', nonHexMarkerId]]) {
      await withTempWorkspace(async (wsOk) => {
        const cOk = await setupActiveProject(wsOk, {
          confirmWork: true,
          extraSessions: [{
            id: targetId,
            title: targetId === teamAddMarkerId ? `Worker [wsr:${slot8}]` : 'Worker [wsr:not8hex/1]',
            computerId: COMP_SEAT,
          }],
        });
        const kwOk = await writeHandoffRequest({ stateDir: cOk.mainStateDir, seat: cOk.seat.roleId });
        const rfOk = await writeRecordFile(wsOk.workDir, 'ok.json', makeValidRecord());
        const eOk = makeEnv(wsOk.mainHome, { routes: cOk.routes, env: { FACTORY_SESSION_ID: cOk.mainId }, clock, uuidStart: 440 });
        const code = await runCli(['handoff', 'start', cOk.seat.name, '--to', targetId, '--file', rfOk, '--passcode', kwOk], eOk.deps);
        assert.equal(code === EXIT.OK || code === EXIT.PENDING, true, `${label}: expected offer to proceed, got ${code}: ${JSON.stringify(eOk.err)}`);
        assert.equal(eOk.posts().length, 1, `${label}: expected 1 HANDOFF POST`);
      });
    }
  });
});

test('child handoff S2j: handoff start requires --passcode (exit 2) and checks request / passcode before and under lock with 0 HTTP and byte-identical project (R2-05, M4)', { timeout: CASE_MS }, async () => {
  const freeTarget = uid(60);

  // 1) Missing --passcode, empty --passcode, missing request, stale-holder request, wrong passcode (all 0 HTTP incl. 0 GET)
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, {
      confirmWork: true,
      extraSessions: [{ id: freeTarget, title: 'ManualFree', computerId: COMP_OTHER }],
    });
    const { routes, projFile, seat, mainId, clock } = ctx;
    const recFile = await writeRecordFile(ws.workDir, 's2j.json', makeValidRecord());
    const rawNoReq = await fsp.readFile(projFile);

    // Missing --passcode -> exit 2 usage:, 0 HTTP (catches M4 and an earlier version accepted it)
    for (const argv of [
      ['handoff', 'start', seat.name, '--to', freeTarget, '--file', recFile],
      ['handoff', 'start', seat.name, '--to', freeTarget, '--file', recFile, '--passcode', ''],
    ]) {
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.USAGE, `missing/empty --passcode must exit 2 (M4), got ${code}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^usage:/m);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawNoReq);
    }

    // Without request -> REQUEST_MISSING, 0 HTTP (no GET either)
    const fakeKw = `handoff-${seat.roleId.slice(0, 8).toLowerCase()}-12345678`;
    const eNoReq = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', freeTarget, '--file', recFile, '--passcode', fakeKw], eNoReq.deps), EXIT.REJECTED);
    assert.match(eNoReq.err.join('\n'), /^REQUEST_MISSING:/m);
    assert.equal(eNoReq.calls.length, 0, 'REQUEST_MISSING must make 0 HTTP (no GET)');
    assert.deepEqual(await fsp.readFile(projFile), rawNoReq);

    // Earlier seat holder request -> REQUEST_MISSING, 0 HTTP
    const kw = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const pStale = await readJson(projFile);
    pStale.slots[0].request.from = uid(998);
    await writeJson(projFile, pStale);
    const rawStale = await fsp.readFile(projFile);
    const eStale = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', freeTarget, '--file', recFile, '--passcode', kw], eStale.deps), EXIT.REJECTED);
    assert.match(eStale.err.join('\n'), /^REQUEST_MISSING:/m);
    assert.equal(eStale.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawStale);

    // Wrong passcode -> WRONG_PASSCODE, 0 HTTP (no GET either)
    const kwValid = await writeHandoffRequest({ stateDir: ctx.mainStateDir, seat: seat.roleId });
    const rawValid = await fsp.readFile(projFile);
    const eWrong = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', freeTarget, '--file', recFile, '--passcode', `${kwValid.slice(0, -4)}cafe`], eWrong.deps), EXIT.REJECTED);
    assert.match(eWrong.err.join('\n'), /^WRONG_PASSCODE:/m);
    assert.equal(eWrong.calls.length, 0, 'WRONG_PASSCODE must make 0 HTTP (no GET)');
    assert.deepEqual(await fsp.readFile(projFile), rawValid);
  });

  // 2) Under-lock re-check: request cleared / holder changed / passcode rotated at lstat(locks) -> rejected, 0 POST, byte-identical
  if (OS_LOCK) {
    const lockCases = [
      {
        label: 'request removed under lock', code: 'REQUEST_MISSING',
        mutate: async (projFile) => { const p = await readJson(projFile); p.slots[0].request = null; await writeJson(projFile, p); },
      },
      {
        label: 'request.from changed under lock', code: 'REQUEST_MISSING',
        mutate: async (projFile) => { const p = await readJson(projFile); p.slots[0].request.from = uid(997); await writeJson(projFile, p); },
      },
      {
        label: 'request.passcode rotated under lock', code: 'WRONG_PASSCODE',
        mutate: async (projFile) => { const p = await readJson(projFile); p.slots[0].request.passcode = 'handoff-00000000-ffffffff'; await writeJson(projFile, p); },
      },
    ];
    for (const sc of lockCases) {
      await withTempWorkspace(async (ws) => {
        const ctx = await setupActiveProject(ws, {
          confirmWork: true,
          extraSessions: [{ id: freeTarget, title: 'ManualFree', computerId: COMP_OTHER }],
        });
        const { routes, mainStateDir, projFile, seat, mainId, clock } = ctx;
        const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
        const recFile = await writeRecordFile(ws.workDir, 's2j-lock.json', makeValidRecord());
        const locksPath = path.join(mainStateDir, 'locks');
        let fired = false;
        let rawAfterMutate = null;
        const e = makeEnv(ws.mainHome, {
          routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500,
          fsOverrides: {
            lstat: async (orig, p, ...rest) => {
              if (!fired && normPath(p) === normPath(locksPath)) {
                fired = true;
                await sc.mutate(projFile);
                rawAfterMutate = await fsp.readFile(projFile);
              }
              return orig(p, ...rest);
            },
          },
        });
        const code = await runCli(['handoff', 'start', seat.name, '--to', freeTarget, '--file', recFile, '--passcode', kw], e.deps);
        assert.equal(fired, true, `${sc.label}: lock breakpoint did not fire`);
        assert.equal(code, EXIT.REJECTED, `${sc.label}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
        assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'));
        assert.equal(e.posts().length, 0, `${sc.label}: expected 0 POST`);
        assert.deepEqual(await fsp.readFile(projFile), rawAfterMutate);
      });
    }
  }
});

test('child handoff S2k: wsr handoff ask rejects with HANDOFF_OPEN in all 5 open handoff states and under lock, 0 HTTP, byte-identical (R4-01, M5)', { timeout: CASE_MS }, async () => {
  // 1) Pre-check for all 5 open states
  for (const openState of ['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']) {
    await withTempWorkspace(async (ws) => {
      const succId = uid(61);
      const ctx = await setupActiveProject(ws, { confirmWork: true });
      const { routes: baseRoutes, projFile, seat, mainId, childId, clock } = ctx;
      const recFile = await writeRecordFile(ws.workDir, `s2k-${openState}.json`, makeValidRecord());

      if (openState === 'STARTING' || openState === 'MODEL') {
        const p = await readJson(projFile);
        p.slots[0].handoffSeq = 1;
        p.handoffs = [makeG2HandoffEntry({
          roleId: seat.roleId, from: childId,
          to: openState === 'MODEL' ? succId : null,
          toHost: openState === 'MODEL' ? COMP_SEAT : null,
          startOpen: openState === 'STARTING',
          state: openState,
        })];
        await writeJson(projFile, p);
      } else {
        const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
        assert.equal(rAsk.code, EXIT.PENDING, `${openState} initial ask: ${JSON.stringify(rAsk.err)}`);
        const kw = parsePasscodeFromOut(rAsk.out);
        const startRoutes = openState === 'UNCLEAR'
          ? { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } }
          : {
            ...baseRoutes,
            'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
            ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
          };
        const e1 = makeEnv(ws.mainHome, { routes: startRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
        assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], e1.deps), EXIT.PENDING);
        if (openState === 'RECORD') {
          const offerBody = e1.posts().find((p) => p.path === msgsPath(succId) && parseHeader(p.body.text.split('\n')[0])?.typ === 'HANDOFF').body.text;
          const rOff = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes: startRoutes, clock, uuidStart: 360 });
          await deliverText(ws.mainHome, ws.workDir, mainId, rOff.posts()[0].body.text, { routes: startRoutes, clock, uuidStart: 380 });
        }
      }
      assert.equal((await readJson(projFile)).handoffs[0].state, openState);
      const rawBefore = await fsp.readFile(projFile);

      const eAsk2 = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
      assertStateInTemp(ws.mainHome, ['handoff', 'ask', seat.name], eAsk2.deps);
      const code = await runCli(['handoff', 'ask', seat.name], eAsk2.deps);
      assert.equal(code, EXIT.REJECTED, `${openState}: handoff ask must exit 7 (M5), got ${code}: ${JSON.stringify(eAsk2.err)}`);
      assert.match(eAsk2.err.join('\n'), /^HANDOFF_OPEN:/m, `${openState}: expected HANDOFF_OPEN`);
      const allOut = [...eAsk2.out, ...eAsk2.err].join('\n');
      assert.equal(
        allOut.includes('a handoff for this seat is open; wait for its result or run') && allOut.includes('wsr handoff abort'),
        true,
        `${openState}: missing G0 hint line:\n${allOut}`,
      );
      assert.equal(eAsk2.calls.length, 0, `${openState}: expected 0 HTTP`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${openState}: project file must stay byte-identical`);
    });
  }

  // 2) Under-lock re-check: open handoff appears between pre-check and lock -> HANDOFF_OPEN, 0 HTTP, byte-identical
  if (OS_LOCK) {
    await withTempWorkspace(async (ws) => {
      const ctx = await setupActiveProject(ws, { confirmWork: true });
      const { routes, mainStateDir, projFile, seat, mainId, childId, clock } = ctx;
      const locksPath = path.join(mainStateDir, 'locks');
      let fired = false;
      let rawAfterMutate = null;
      const eAsk = makeEnv(ws.mainHome, {
        routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450,
        fsOverrides: {
          lstat: async (orig, p, ...rest) => {
            if (!fired && normPath(p) === normPath(locksPath)) {
              fired = true;
              const proj = await readJson(projFile);
              proj.handoffs = [makeG2HandoffEntry({ roleId: seat.roleId, from: childId, startOpen: true, state: 'STARTING' })];
              await writeJson(projFile, proj);
              rawAfterMutate = await fsp.readFile(projFile);
            }
            return orig(p, ...rest);
          },
        },
      });
      assertStateInTemp(ws.mainHome, ['handoff', 'ask', seat.name], eAsk.deps);
      const code = await runCli(['handoff', 'ask', seat.name], eAsk.deps);
      assert.equal(fired, true, 'lock breakpoint did not fire');
      assert.equal(code, EXIT.REJECTED);
      assert.match(eAsk.err.join('\n'), /^HANDOFF_OPEN:/m);
      assert.equal(eAsk.calls.length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawAfterMutate);
    });
  }
});

test('child handoff S2l: handoff new preflight rejects missing/malformed FACTORY_API_KEY (NO_KEY, exit 1) and invalid FACTORY_API_BASE_URL (BAD_BASE, exit 2) incl. --dry with 0 writes and 0 HTTP, while local validation runs before preflight', { timeout: CASE_MS }, async () => {
  // 1) Missing/malformed FACTORY_API_KEY (NO_KEY, exit 1) and invalid FACTORY_API_BASE_URL (BAD_BASE, exit 2) on normal & --dry
  const preflightCases = [
    { label: 'missing FACTORY_API_KEY (empty)', env: { FACTORY_API_KEY: '' }, code: 'NO_KEY', exit: EXIT.FAIL },
    { label: 'missing FACTORY_API_KEY (unset)', env: { FACTORY_API_KEY: undefined }, code: 'NO_KEY', exit: EXIT.FAIL },
    { label: 'malformed FACTORY_API_KEY (newline)', env: { FACTORY_API_KEY: 'bad\nkey' }, code: 'NO_KEY', exit: EXIT.FAIL },
    { label: 'invalid FACTORY_API_BASE_URL (http)', env: { FACTORY_API_BASE_URL: 'http://insecure.example.invalid' }, code: 'BAD_BASE', exit: EXIT.USAGE },
    { label: 'invalid FACTORY_API_BASE_URL (malformed)', env: { FACTORY_API_BASE_URL: 'not a url' }, code: 'BAD_BASE', exit: EXIT.USAGE },
  ];
  for (const sc of preflightCases) {
    for (const dry of [false, true]) {
      await withTempWorkspace(async (ws) => {
        const ctx = await setupActiveProject(ws, { confirmWork: true });
        const { routes, mainStateDir, projFile, seat, mainId, clock } = ctx;
        const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
        const recFile = await writeRecordFile(ws.workDir, 's2l-preflight.json', makeValidRecord());
        const snapBefore = await hashStateDir(mainStateDir);
        const rawBefore = await fsp.readFile(projFile);

        const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, ...(dry ? ['--dry'] : [])];
        const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, ...sc.env }, clock, uuidStart: 400 });
        assertStateInTemp(ws.mainHome, argv, e.deps);
        const code = await runCli(argv, e.deps);

        const tag = `${sc.label} (dry=${dry})`;
        assert.equal(code, sc.exit, `${tag}: expected exit ${sc.exit}, got ${code}: ${JSON.stringify(e.err)}`);
        assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'), `${tag}: expected ${sc.code}`);
        assert.equal(e.calls.length, 0, `${tag}: expected 0 HTTP calls`);
        assert.equal(e.renames.length, 0, `${tag}: expected 0 state writes`);
        assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${tag}: project file must stay byte-identical`);
        assert.deepEqual(await hashStateDir(mainStateDir), snapBefore, `${tag}: state dir must stay untouched`);
      });
    }
  }

  // 2) Local validation errors (CLOSING, MODEL_MISSING, HANDOFF_OPEN) still run before preflight even when FACTORY_API_KEY is missing/malformed
  // 2a) CLOSING (normal and --dry)
  for (const dry of [false, true]) {
    await withTempWorkspace(async (ws) => {
      const ctx = await setupActiveProject(ws, { confirmWork: true });
      const { routes, mainStateDir, projFile, seat, mainId, clock } = ctx;
      const p = await readJson(projFile);
      p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
      await writeJson(projFile, p);
      const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
      const recFile = await writeRecordFile(ws.workDir, 's2l-closing.json', makeValidRecord());
      const rawBefore = await fsp.readFile(projFile);

      const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, ...(dry ? ['--dry'] : [])];
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' }, clock, uuidStart: 410 });
      assertStateInTemp(ws.mainHome, argv, e.deps);
      assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, `CLOSING (dry=${dry}): ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^CLOSING:/m);
      assert.equal(e.calls.length, 0);
      assert.equal(e.renames.length, 0);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    });
  }

  // 2b) MODEL_MISSING
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true, orchestratorModel: null });
    const { routes, mainStateDir, projFile, seat, mainId, clock } = ctx;
    const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
    const recFile = await writeRecordFile(ws.workDir, 's2l-model.json', makeValidRecord());
    const rawBefore = await fsp.readFile(projFile);

    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' }, clock, uuidStart: 420 });
    assertStateInTemp(ws.mainHome, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /^MODEL_MISSING:/m);
    assert.equal(e.calls.length, 0);
    assert.equal(e.renames.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 2c) HANDOFF_OPEN
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, mainStateDir, projFile, seat, mainId, childId, clock } = ctx;
    const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
    const p = await readJson(projFile);
    p.slots[0].handoffSeq = 1;
    p.handoffs = [makeG2HandoffEntry({ roleId: seat.roleId, from: childId, startOpen: true, state: 'UNCLEAR' })];
    await writeJson(projFile, p);
    const recFile = await writeRecordFile(ws.workDir, 's2l-open.json', makeValidRecord());
    const rawBefore = await fsp.readFile(projFile);

    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: 'bad\nkey' }, clock, uuidStart: 430 });
    assertStateInTemp(ws.mainHome, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /^HANDOFF_OPEN:/m);
    assert.equal(e.calls.length, 0);
    assert.equal(e.renames.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});

test('child handoff S2m: due handoff offer with missing FACTORY_API_KEY exits 1 (NO_KEY) without acquiring state lock, writing due expirations, or making HTTP calls', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(62);
    const ctx = await setupActiveProject(ws, { confirmWork: true, clock });
    const { routes: baseRoutes, mainStateDir, projFile, seat, mainId } = ctx;

    const rAsk = await runAsk(ws, { routes: baseRoutes, mainId, seatName: seat.name, clock, uuidStart: 300 });
    assert.equal(rAsk.code, EXIT.PENDING, JSON.stringify(rAsk.err));
    const kw = parsePasscodeFromOut(rAsk.out);
    const recFile = await writeRecordFile(ws.workDir, 's2m-due.json', makeValidRecord());

    const startRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
    };
    const eOffer = makeEnv(ws.mainHome, { routes: startRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
    assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eOffer.deps), EXIT.PENDING, JSON.stringify(eOffer.err));

    const pOffer = await readJson(projFile);
    assert.equal(pOffer.handoffs.length, 1);
    assert.equal(pOffer.handoffs[0].state, 'OFFER');
    const untilMs = Date.parse(pOffer.handoffs[0].until);
    assert.equal(Number.isFinite(untilMs), true, 'expected finite handoff offer deadline (until)');

    // Advance clock past the handoff offer deadline so maintainDueHandoffs would expire it if reached
    clock.t = untilMs + MIN;
    const rawBefore = await fsp.readFile(projFile);
    const snapBefore = await hashStateDir(mainStateDir);
    const locksDir = path.join(mainStateDir, 'locks');
    const lockOps = [];

    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw];
    const eNoKey = makeEnv(ws.mainHome, {
      routes: startRoutes,
      env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' },
      clock,
      uuidStart: 400,
      fsOverrides: {
        mkdir: async (orig, p, ...rest) => {
          if (isInsideDir(p, locksDir)) lockOps.push(`mkdir:${p}`);
          return orig(p, ...rest);
        },
        open: async (orig, p, ...rest) => {
          if (isInsideDir(p, locksDir)) lockOps.push(`open:${p}`);
          return orig(p, ...rest);
        },
      },
    });
    assertStateInTemp(ws.mainHome, argv, eNoKey.deps);
    const code = await runCli(argv, eNoKey.deps);

    assert.equal(code, EXIT.FAIL, `expected exit 1 (NO_KEY), got ${code}: ${JSON.stringify(eNoKey.err)}`);
    assert.match(eNoKey.err.join('\n'), /^NO_KEY:/m);
    assert.equal(eNoKey.calls.length, 0, 'expected 0 HTTP calls');
    assert.equal(eNoKey.renames.length, 0, 'expected 0 state writes');
    assert.deepEqual(lockOps, [], `expected 0 state lock acquisitions, got ${JSON.stringify(lockOps)}`);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore, 'project file must stay byte-identical (due offer must not be expired)');
    assert.deepEqual(await hashStateDir(mainStateDir), snapBefore, 'state dir must stay untouched');
  });
});

test('child handoff S2n: handoff new --dry with missing FACTORY_API_KEY / invalid FACTORY_API_BASE_URL fails preflight, and old format exits 8', { timeout: CASE_MS }, async () => {
  const cases = [
    { label: 'missing FACTORY_API_KEY', env: { FACTORY_API_KEY: '' }, code: 'NO_KEY', exit: EXIT.FAIL },
    { label: 'invalid FACTORY_API_BASE_URL', env: { FACTORY_API_BASE_URL: 'http://insecure.example.invalid' }, code: 'BAD_BASE', exit: EXIT.USAGE },
  ];
  for (const sc of cases) {
    await withTempWorkspace(async (ws) => {
      const ctx = await setupActiveProject(ws, { confirmWork: true });
      const { routes, mainStateDir, seat, mainId, clock } = ctx;
      const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
      const recFile = await writeRecordFile(ws.workDir, 's2n-dry-creds.json', makeValidRecord());
      const snapBefore = await hashStateDir(mainStateDir);

      const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--dry'];
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId, ...sc.env }, clock, uuidStart: 440 });
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, sc.exit, `${sc.label}: expected exit ${sc.exit}, got ${code}: out=${JSON.stringify(e.out)} err=${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'), `${sc.label}: expected ${sc.code}`);
      assert.equal(e.calls.length, 0, `${sc.label}: expected 0 HTTP calls`);
      assert.equal(e.renames.length, 0, `${sc.label}: expected 0 writes`);
      assert.deepEqual(await hashStateDir(mainStateDir), snapBefore, `${sc.label}: state dir must stay untouched`);
    });
  }

  // Old format (FORMAT_VERSION - 1) exits 8 OUTDATED_FORMAT on --dry without writing
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, mainStateDir, seat, mainId, clock } = ctx;
    const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
    const recFile = await writeRecordFile(ws.workDir, 's2n-old-fmt.json', makeValidRecord());

    const fmtFile = path.join(mainStateDir, 'format.json');
    const fmt = await readJson(fmtFile);
    await writeJson(fmtFile, { ...fmt, formatVersion: FORMAT_VERSION - 1 });
    const snapBefore = await hashStateDir(mainStateDir);

    const argv = ['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--dry'];
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assertStateInTemp(ws.mainHome, argv, e.deps);
    const code = await runCli(argv, e.deps);

    assert.equal(code, EXIT.OLD_FORMAT, `old format --dry must exit 8, got ${code}: ${JSON.stringify(e.err)}`);
    assert.match(e.err.join('\n'), /^OUTDATED_FORMAT:/m);
    assert.equal(e.calls.length, 0);
    assert.equal(e.renames.length, 0);
    assert.deepEqual(await hashStateDir(mainStateDir), snapBefore);
  });
});
