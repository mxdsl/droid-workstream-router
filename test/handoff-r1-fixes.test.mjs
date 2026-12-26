import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { ATTEMPT_SPACING_MS, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import { fixedPrefixUid as uid, makeFakeFetch, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Regression tests for PR review fixes:
// - A1: Partition free vs occupied hits before counting candidates (full 3x3 matrix).
// - A2: Platform-aware literal quoting for --file paths in recovery hints.
// - A3: Plain-path test does not assume os.tmpdir() is space-free.

const FAKE_KEY = 'test-key-not-real';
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
  '',
].join('\n');

const hexUid = (prefix, n) => [prefix, '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const headerTyp = (text) => parseHeader(String(text ?? '').split('\n')[0])?.typ ?? null;

function expectedQuote(file, platform = process.platform) {
  const safe = platform === 'win32' ? /^[A-Za-z0-9_./:\\-]+$/ : /^[A-Za-z0-9_./:-]+$/;
  if (safe.test(file)) return file;
  return platform === 'win32' ? `'${file.replace(/'/g, "''")}'` : `'${file.replace(/'/g, "'\\''")}'`;
}

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hr1fix-'));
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

function makeEnv(homeDir, { routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100, fsOverrides = {} } = {}) {
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const wrappedFs = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrappedFs[name] = async (...args) => {
      if (fsOverrides[name]) return fsOverrides[name]((...a) => fsp[name](...a), ...args);
      if (name === 'stat' && args[0] === defaultProg) return { isFile: () => true };
      if (name === 'access' && args[0] === defaultProg) return undefined;
      return fsp[name](...args);
    };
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
    execFile: async () => ({ stdout: HELP_MODELS, stderr: '' }),
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return {
    deps, out, err, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function makeModelCheckRoutes(targetId, modelId = 'model-orch') {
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
          ? [{ role: 'user', seq: 1, text: checkText }, { role: 'assistant', seq: 2, modelId, text: 'ok' }]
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
    if (s.modelAnswer) Object.assign(routes, makeModelCheckRoutes(s.id, s.modelAnswer));
    else {
      routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
      routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [], pagination: { hasMore: false, nextCursor: null } } };
    }
  }
  return { ...routes, ...extraRoutes };
}

function makeValidRecord() {
  return {
    task: 'Verify review fixes',
    status: 'Ready',
    work_state_ref: 'branch feat/review-fix commit abc1234',
    evidence_ref: 'node --test green',
    next_step: 'Continue',
  };
}

function parsePasscode(outLines) {
  const m = outLines.join('\n').match(/\bpasscode=(handoff-[0-9a-f]{8}-[0-9a-f]{8})\b/i);
  assert.ok(m, `expected passcode= in stdout, got: ${JSON.stringify(outLines)}`);
  return m[1];
}

function expectedOpenEventLine(ev, seatName) {
  const retryAt = new Date(Date.parse(ev.attempts[0].at) + ATTEMPT_SPACING_MS).toISOString();
  return `${ev.eventId} ${ev.typ} to "${seatName}": open until ${ev.deadlineAt}, retry after ${retryAt}`;
}

async function deliverText(homeDir, workDir, targetId, text, { routes, clock, uuidStart = 500 }) {
  const file = path.join(workDir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  await fsp.writeFile(file, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: targetId }, clock, uuidStart });
  assertStateInTemp(path.dirname(homeDir), ['receive', '--file', file], e.deps);
  const code = await runCli(['receive', '--file', file], e.deps);
  return { code, ...e };
}

async function setupActiveProject(ws, { mainId = uid(1), childId = uid(2), seatName = 'Worker', projectName = 'MainProj', clock = { t: T0 } } = {}) {
  const routes = makeSessionRoutes([
    { id: mainId, title: projectName, computerId: COMP_MAIN },
    { id: childId, title: seatName, computerId: COMP_SEAT, modelAnswer: 'model-orch' },
  ]);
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

  const stateDir = path.join(ws.mainHome, STATE_DIR_NAME);
  const pDir = path.join(stateDir, 'projects');
  const names = (await fsp.readdir(pDir)).filter((n) => n.endsWith('.json')).sort();
  assert.equal(names.length, 1);
  const projFile = path.join(pDir, names[0]);
  const proj = JSON.parse(await fsp.readFile(projFile, 'utf8'));
  const seat = proj.slots[0];
  return { mainId, childId, stateDir, projFile, proj, seat, slot8: seat.roleId.slice(0, 8).toLowerCase(), routes, clock };
}

async function addRivalProject(ws, { rivalMainId, targetId, rivalName, clock, uuidStart }) {
  const rivalRoutes = makeSessionRoutes([
    { id: rivalMainId, title: rivalName, computerId: COMP_MAIN },
    { id: targetId, title: `Seat-${rivalName}`, computerId: COMP_SEAT },
  ]);
  const eStart = makeEnv(ws.mainHome, { routes: rivalRoutes, env: { FACTORY_SESSION_ID: rivalMainId }, clock, uuidStart });
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));
  const taskFile = path.join(ws.workDir, `rival-${rivalName}.txt`);
  await fsp.writeFile(taskFile, `Task for ${rivalName}`, 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes: rivalRoutes, env: { FACTORY_SESSION_ID: rivalMainId }, clock, uuidStart: uuidStart + 20 });
  assert.equal(await runCli(['team', 'add', '--existing', targetId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps), EXIT.OK, JSON.stringify(eAdd.err));
}

// ============================================================================
// A1: Full 3x3 matrix ({0, 1, 2} free x {0, 1, 2} occupied)
// ============================================================================

test('A1 matrix: all 9 combinations of {0, 1, 2} free x {0, 1, 2} occupied hits produce exact state, exit code, and out/err lines', { timeout: CASE_MS * 2 }, async () => {
  const freeIds = [hexUid('aaaa1111', 41), hexUid('aaaa2222', 42)];
  const occSpecs = [
    { id: hexUid('bbbb1111', 51), rivalMainId: hexUid('cccc1111', 61), rivalName: 'RivalOne', uuidStart: 600 },
    { id: hexUid('bbbb2222', 52), rivalMainId: hexUid('cccc2222', 62), rivalName: 'RivalTwo', uuidStart: 650 },
  ];
  const freshStartId = hexUid('dddd1111', 71);

  for (const nFree of [0, 1, 2]) {
    for (const nOcc of [0, 1, 2]) {
      const label = `${nFree} free x ${nOcc} occ`;
      await withTempWorkspace(async (ws) => {
        const clock = { t: T0 };
        const ctx = await setupActiveProject(ws, { clock });
        const { routes: baseRoutes, projFile, seat, mainId, childId, slot8 } = ctx;

        // Register nOcc rival projects occupying occSpecs[0..nOcc-1]
        for (let i = 0; i < nOcc; i += 1) {
          await addRivalProject(ws, {
            rivalMainId: occSpecs[i].rivalMainId,
            targetId: occSpecs[i].id,
            rivalName: occSpecs[i].rivalName,
            clock,
            uuidStart: occSpecs[i].uuidStart,
          });
        }

        // Ask and confirm ask WORK so +11 min jump for 0x0 does not retry ask WORK
        const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
        assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING, `${label} ask: ${JSON.stringify(eAsk.err)}`);
        const askPost = eAsk.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'WORK');
        const rChildAsk = await deliverText(ws.childHome, ws.workDir, childId, askPost.body.text, { routes: baseRoutes, clock, uuidStart: 305 });
        await deliverText(ws.mainHome, ws.workDir, mainId, rChildAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 310 });
        const kw = parsePasscode(eAsk.out);

        const recFile = path.join(ws.workDir, `matrix-${nFree}-${nOcc}.json`);
        await fsp.writeFile(recFile, JSON.stringify(makeValidRecord()), 'utf8');

        // Create UNCLEAR handoff /1 at current clock
        const eUnc = makeEnv(ws.mainHome, {
          routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
          env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
        });
        assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eUnc.deps), EXIT.PENDING);
        const h1Before = JSON.parse(await fsp.readFile(projFile, 'utf8')).handoffs[0];
        const id8 = h1Before.handoffId.slice(0, 8);
        const rawBefore = await fsp.readFile(projFile);

        // Advance past 10-min wait only for 0x0 so it starts seq 2 (also test 0x0 SEARCH_TOO_EARLY first)
        if (nFree === 0 && nOcc === 0) {
          const earlyRoutes = {
            ...baseRoutes,
            'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
          };
          const eEarly = makeEnv(ws.mainHome, { routes: earlyRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 340 });
          const earlyCode = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eEarly.deps);
          const untilIso = new Date(Date.parse(h1Before.createdAt) + 10 * MIN).toISOString();
          assert.equal(earlyCode, EXIT.PENDING, `${label} early: expected exit 3`);
          assert.deepEqual(eEarly.out, [], `${label} early out`);
          assert.deepEqual(eEarly.err, [
            `SEARCH_TOO_EARLY: handoff ${id8}: the earlier start may still appear; run this command again after ${untilIso}`,
          ], `${label} early err`);
          assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label} early byte-identical`);
          clock.t += 11 * MIN;
        }

        const freeHits = freeIds.slice(0, nFree).map((id, i) => ({
          sessionId: id, title: `${seat.name} free${i + 1} [wsr:${slot8}/1]`, computerId: COMP_SEAT,
        }));
        const occHits = occSpecs.slice(0, nOcc).map((o, i) => ({
          sessionId: o.id, title: `${seat.name} occ${i + 1} [wsr:${slot8}/1]`, computerId: COMP_SEAT,
        }));
        const occLines = occSpecs.slice(0, nOcc).map((o) => `do not archive ${o.id.slice(0, 8)}: it is already a seat in project ${o.rivalName}`);

        const searchRoutes = {
          ...baseRoutes,
          'GET /api/v0/sessions/workstreams': {
            status: 200,
            json: { sessions: [...freeHits, ...occHits], pagination: { hasMore: false, nextCursor: null } },
          },
          ...(nFree === 0 && nOcc === 0 ? {
            'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: freshStartId, computerId: COMP_SEAT } },
            ...makeModelCheckRoutes(freshStartId, 'model-orch'),
          } : {}),
          ...(nFree === 1 ? makeModelCheckRoutes(freeIds[0], 'model-orch') : {}),
        };

        const eRun = makeEnv(ws.mainHome, { routes: searchRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
        const code = await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eRun.deps);
        const pAfter = JSON.parse(await fsp.readFile(projFile, 'utf8'));

        if (nFree >= 2) {
          assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7`);
          assert.equal(eRun.posts().length, 0, `${label}: 0 POST`);
          assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project must stay byte-identical`);
          assert.deepEqual(eRun.out, [], `${label}: exact out`);
          assert.deepEqual(eRun.err, [
            'AMBIGUOUS_START: Multiple started sessions match the handoff marker',
            ...freeHits.map((x) => `session=${x.sessionId} title="${x.title}"`),
            'ask the user to archive all but one of these sessions, then run this command again',
            ...occLines,
          ], `${label}: exact err`);
        } else if (nFree === 1) {
          assert.equal(code, EXIT.PENDING, `${label}: expected exit 3, got ${code}: ${JSON.stringify(eRun.err)}`);
          assert.equal(pAfter.handoffs.length, 1, `${label}: reused handoff /1`);
          assert.equal(pAfter.handoffs[0].state, 'OFFER', `${label}: state OFFER`);
          assert.equal(pAfter.handoffs[0].to, freeIds[0], `${label}: to free hit`);
          assert.equal(pAfter.handoffs[0].startOpen, false, `${label}: startOpen cleared`);
          const handoffEv = pAfter.slots[0].events.find((e) => e.typ === 'HANDOFF' && e.handoffId === h1Before.handoffId);
          assert.ok(handoffEv, `${label}: expected HANDOFF event`);
          assert.deepEqual(eRun.err, [], `${label}: exact err`);
          assert.deepEqual(eRun.out, [
            expectedOpenEventLine(handoffEv, seat.name),
            `handoff=${id8} successor=${freeIds[0]}`,
            ...occLines,
            `handoff ${id8}: found started session ${freeIds[0]}; checking its model`,
            `handoff ${id8} state=OFFER`,
          ], `${label}: exact out`);
        } else if (nOcc >= 1) {
          assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7`);
          assert.equal(eRun.posts().length, 0, `${label}: 0 POST`);
          assert.equal(pAfter.handoffs.length, 1, `${label}: 1 handoff entry`);
          assert.equal(pAfter.handoffs[0].state, 'DISCARDED', `${label}: state DISCARDED`);
          assert.equal(pAfter.handoffs[0].reason, 'INELIGIBLE', `${label}: reason INELIGIBLE`);
          assert.equal(pAfter.handoffs[0].to, occSpecs[0].id, `${label}: to first occupied hit`);
          assert.equal(pAfter.handoffs[0].startOpen, false, `${label}: startOpen cleared`);
          assert.deepEqual(eRun.out, [], `${label}: exact out`);
          assert.deepEqual(eRun.err, [
            `OCCUPIED: session=${occSpecs[0].id} project="${occSpecs[0].rivalName}"`,
            ...occLines,
          ], `${label}: exact err`);
        } else {
          // 0 free x 0 occ after 10-min wait -> starts seq 2
          assert.equal(code, EXIT.PENDING, `${label}: expected exit 3, got ${code}: ${JSON.stringify(eRun.err)}`);
          assert.equal(pAfter.handoffs.length, 2, `${label}: started seq 2`);
          assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
          assert.equal(pAfter.handoffs[0].reason, 'REPLACED');
          assert.equal(pAfter.handoffs[0].startOpen, false);
          const h2 = pAfter.handoffs[1];
          const id2 = h2.handoffId.slice(0, 8);
          assert.equal(h2.seq, 2);
          assert.equal(h2.state, 'OFFER');
          assert.equal(h2.to, freshStartId);
          const handoffEv = pAfter.slots[0].events.find((e) => e.typ === 'HANDOFF' && e.handoffId === h2.handoffId);
          assert.ok(handoffEv);
          assert.deepEqual(eRun.err, [], `${label}: exact err`);
          assert.deepEqual(eRun.out, [
            expectedOpenEventLine(handoffEv, seat.name),
            `handoff=${id2} successor=${freshStartId}`,
            `handoff ${id2} state=OFFER`,
          ], `${label}: exact out`);
        }
      });
    }
  }
});

// ============================================================================
// A2 & A3: Platform-aware literal quoting for --file paths (spaces, ', $, plain)
// ============================================================================

test('A2 & A3 regression: recovery hints use platform-aware literal single quotes for spaces, apostrophes, and $ and keep space-free relative paths unquoted', { timeout: CASE_MS }, async () => {
  const specialCases = [
    { label: 'spaces', rel: 'handoff record.json' },
    { label: 'apostrophe', rel: "O'Neil.json" },
    { label: 'dollar and space', rel: path.join('Quarter $2', 'record.json') },
  ];

  // 1) Special paths in both start unclear (500) and START_REFUSED (400)
  for (const sc of specialCases) {
    for (const [mode, status, exitCode] of [['unclear', 500, EXIT.PENDING], ['refused', 400, EXIT.FAIL]]) {
      await withTempWorkspace(async (ws) => {
        const clock = { t: T0 };
        const ctx = await setupActiveProject(ws, { clock });
        const { routes: baseRoutes, seat, mainId } = ctx;

        const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
        assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING);
        const kw = parsePasscode(eAsk.out);

        const recFile = path.join(ws.workDir, sc.rel);
        await fsp.mkdir(path.dirname(recFile), { recursive: true });
        await fsp.writeFile(recFile, JSON.stringify(makeValidRecord()), 'utf8');

        const eRun = makeEnv(ws.mainHome, {
          routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status, json: { error: mode } } },
          env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
        });
        assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw], eRun.deps), exitCode);

        const quoted = expectedQuote(recFile, process.platform);
        assert.notEqual(quoted, recFile, `${sc.label} (${mode}): must be quoted`);
        const outText = eRun.out.join('\n');
        const expectedCmd = mode === 'unclear'
          ? `wsr handoff new ${seat.name} --file ${quoted} --passcode ${kw} --replace`
          : `wsr handoff start ${seat.name} --to <id> --file ${quoted} --passcode ${kw}`;
        assert.equal(outText.includes(expectedCmd), true, `${sc.label} (${mode}) hint mismatch:\n${outText}`);
      });
    }
  }

  // 2) A3: Unquoted plain path via space-free relative path (independent of os.tmpdir() containing spaces)
  for (const [mode, status, exitCode] of [['unclear', 500, EXIT.PENDING], ['refused', 400, EXIT.FAIL]]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const ctx = await setupActiveProject(ws, { clock });
      const { routes: baseRoutes, seat, mainId } = ctx;

      const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
      assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING);
      const kw = parsePasscode(eAsk.out);

      const plainRel = 'plain-rec.json';
      const backingFile = path.join(ws.workDir, plainRel);
      await fsp.writeFile(backingFile, JSON.stringify(makeValidRecord()), 'utf8');

      const eRun = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status, json: { error: mode } } },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
        fsOverrides: {
          readFile: (orig, p, ...rest) => orig(p === plainRel ? backingFile : p, ...rest),
        },
      });
      assert.equal(await runCli(['handoff', 'new', seat.name, '--file', plainRel, '--passcode', kw], eRun.deps), exitCode);

      const outText = eRun.out.join('\n');
      const expectedCmd = mode === 'unclear'
        ? `wsr handoff new ${seat.name} --file ${plainRel} --passcode ${kw} --replace`
        : `wsr handoff start ${seat.name} --to <id> --file ${plainRel} --passcode ${kw}`;
      assert.equal(outText.includes(expectedCmd), true, `plain (${mode}) hint mismatch:\n${outText}`);
      assert.equal(outText.includes(`'${plainRel}'`), false, 'plain relative path must stay unquoted');
      assert.equal(outText.includes(`"${plainRel}"`), false, 'plain relative path must stay unquoted');
    });
  }
});

// ============================================================================
// PowerShell single-quote doubling (ASCII ' and U+2018..U+201B) + seat quoting
// ============================================================================

const IS_WIN = process.platform === 'win32';
const PS_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
const PS_SINGLE_QUOTES = [
  { label: 'ASCII apostrophe U+0027', ch: "'" },
  { label: 'left single quotation mark U+2018', ch: '\u2018' },
  { label: 'right single quotation mark U+2019', ch: '\u2019' },
  { label: 'single low-9 quotation mark U+201A', ch: '\u201a' },
  { label: 'single high-reversed-9 quotation mark U+201B', ch: '\u201b' },
];

function mapWinFs(baseFs, homeDir, fileMap) {
  const winHome = homeDir.replaceAll('/', '\\');
  const mapArg = (x) => {
    if (typeof x !== 'string') return x;
    if (fileMap.has(x)) return fileMap.get(x);
    if (!IS_WIN && x.startsWith(winHome)) return x.replaceAll('\\', '/');
    return x;
  };
  return Object.fromEntries(Object.entries(baseFs).map(([k, fn]) => [k, (...args) => fn(...args.map(mapArg))]));
}

function makeValidMainRecord() {
  return {
    ...makeValidRecord(),
    project_rules: 'Follow existing conventions',
    user_questions: 'None',
    approvals: 'None',
  };
}

test('win32 recovery commands double all five PowerShell single-quote characters in --file and seat args', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId } = ctx;

    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING);
    const kw = parsePasscode(eAsk.out);
    const rAsk = await deliverText(ws.childHome, ws.workDir, ctx.childId, eAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 305 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 310 });

    const backingFile = path.join(ws.workDir, 'record.json');
    await fsp.writeFile(backingFile, JSON.stringify(makeValidRecord()), 'utf8');
    const mainBackingFile = path.join(ws.workDir, 'main-record.json');
    await fsp.writeFile(mainBackingFile, JSON.stringify(makeValidMainRecord()), 'utf8');

    let seq = 320;
    for (const { label, ch } of PS_SINGLE_QUOTES) {
      const winPath = `C:\\Users\\Alice\\note ${ch}part.json`;
      const doubled = `'C:\\Users\\Alice\\note ${ch}${ch}part.json'`;

      for (const [mode, status, exitCode] of [
        ['unclear', 500, EXIT.PENDING],
        ['refused', 400, EXIT.FAIL],
      ]) {
        clock.t += 11 * MIN;
        const eRun = makeEnv(ws.mainHome, {
          routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status, json: { error: mode } } },
          env: { FACTORY_SESSION_ID: mainId }, platform: 'win32', clock, uuidStart: (seq += 10),
        });
        eRun.deps.fs = mapWinFs(eRun.deps.fs, ws.mainHome, new Map([[winPath, backingFile]]));
        assert.equal(
          await runCli(['handoff', 'new', seat.name, '--file', winPath, '--passcode', kw, '--replace'], eRun.deps),
          exitCode,
          `${label} (${mode}): ${JSON.stringify(eRun.err)}`,
        );

        const outText = eRun.out.join('\n');
        const expectedCmd = mode === 'unclear'
          ? `wsr handoff new ${seat.name} --file ${doubled} --passcode ${kw} --replace`
          : `wsr handoff start ${seat.name} --to <id> --file ${doubled} --passcode ${kw}`;
        assert.equal(outText.includes(expectedCmd), true, `${label} (${mode}) win32 hint mismatch:\n${outText}`);
      }

      // Main handoff unclear recovery command also doubles each quote character on win32
      clock.t += 11 * MIN;
      const eMain = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'unclear' } } },
        env: { FACTORY_SESSION_ID: mainId }, platform: 'win32', clock, uuidStart: (seq += 10),
      });
      eMain.deps.fs = mapWinFs(eMain.deps.fs, ws.mainHome, new Map([[winPath, mainBackingFile]]));
      assert.equal(
        await runCli(['handoff', 'new', '--main', '--model', 'model-orch', '--file', winPath, '--replace'], eMain.deps),
        EXIT.PENDING,
        `${label} (main unclear): ${JSON.stringify(eMain.err)}`,
      );
      assert.equal(
        eMain.out.join('\n').includes(`wsr handoff new --main --file ${doubled} --replace`),
        true,
        `${label} (main unclear) win32 hint mismatch:\n${eMain.out.join('\n')}`,
      );
      const eMainAbort = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: (seq += 10) });
      assert.equal(await runCli(['handoff', 'abort', '--main'], eMainAbort.deps), EXIT.OK);
    }
  });

  // Seat name with spaces and PowerShell single quotes must be quoted in recovery commands on win32
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const seatTitle = "O'Neil\u2019s Worker";
    const ctx = await setupActiveProject(ws, { seatName: seatTitle, clock });
    const { routes: baseRoutes, mainId } = ctx;

    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'ask', seatTitle], eAsk.deps), EXIT.PENDING);
    const kw = parsePasscode(eAsk.out);
    const rAsk = await deliverText(ws.childHome, ws.workDir, ctx.childId, eAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 305 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 310 });

    const backingFile = path.join(ws.workDir, 'seat-record.json');
    await fsp.writeFile(backingFile, JSON.stringify(makeValidRecord()), 'utf8');

    let seq = 320;
    for (const [mode, status, exitCode] of [['unclear', 500, EXIT.PENDING], ['refused', 400, EXIT.FAIL]]) {
      clock.t += 11 * MIN;
      const eWin = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status, json: { error: mode } } },
        env: { FACTORY_SESSION_ID: mainId }, platform: 'win32', clock, uuidStart: (seq += 10),
      });
      eWin.deps.fs = mapWinFs(eWin.deps.fs, ws.mainHome, new Map([['plain.json', backingFile]]));
      assert.equal(
        await runCli(['handoff', 'new', seatTitle, '--file', 'plain.json', '--passcode', kw, '--replace'], eWin.deps),
        exitCode,
        `seat quoting win32 (${mode}): ${JSON.stringify(eWin.err)}`,
      );

      const quotedSeatWin = "'O''Neil\u2019\u2019s Worker'";
      const expectedCmd = mode === 'unclear'
        ? `wsr handoff new ${quotedSeatWin} --file plain.json --passcode ${kw} --replace`
        : `wsr handoff start ${quotedSeatWin} --to <id> --file plain.json --passcode ${kw}`;
      assert.equal(eWin.out.join('\n').includes(expectedCmd), true, `seat quoting win32 (${mode}):\n${eWin.out.join('\n')}`);
    }
  });
});

test('POSIX recovery commands quote seat args and leave U+2018..U+201B undoubled', { timeout: CASE_MS, skip: IS_WIN && 'POSIX shell' }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const seatTitle = "O'Neil\u2019s Worker";
    const ctx = await setupActiveProject(ws, { seatName: seatTitle, clock });
    const { routes: baseRoutes, mainId } = ctx;

    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'ask', seatTitle], eAsk.deps), EXIT.PENDING);
    const kw = parsePasscode(eAsk.out);
    const rAsk = await deliverText(ws.childHome, ws.workDir, ctx.childId, eAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 305 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 310 });

    const posixPath = path.join(ws.workDir, 'note \u2019part.json');
    await fsp.writeFile(posixPath, JSON.stringify(makeValidRecord()), 'utf8');

    const eRef = makeEnv(ws.mainHome, {
      routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 400, json: { error: 'refused' } } },
      env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320,
    });
    assert.equal(
      await runCli(['handoff', 'new', seatTitle, '--file', posixPath, '--passcode', kw], eRef.deps),
      EXIT.FAIL,
      JSON.stringify(eRef.err),
    );
    const quotedPosixPath = `'${posixPath.replace(/'/g, "'\\''")}'`;
    assert.equal(
      eRef.out.join('\n').includes(`wsr handoff start 'O'\\''Neil\u2019s Worker' --to <id> --file ${quotedPosixPath} --passcode ${kw}`),
      true,
      `POSIX hint must keep U+2019 undoubled and quote seat:\n${eRef.out.join('\n')}`,
    );
  });
});

// Runs a tiny Node helper behind powershell.exe and reads back the exact argv PowerShell passed.
async function runArgInPowerShell(workDir, quotedArg) {
  const dumpScript = path.join(workDir, 'dump-argv.mjs');
  const argsFile = path.join(workDir, 'argv.json');
  await fsp.writeFile(
    dumpScript,
    `import * as fsp from 'node:fs/promises';\nawait fsp.writeFile(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');\n`,
    'utf8',
  );
  const escPs = (s) => `'${s.replace(/['\u2018-\u201b]/g, '$&$&')}'`;
  const script = `& ${escPs(process.execPath)} ${escPs(dumpScript)} ${quotedArg}\nexit $LASTEXITCODE\n`;
  const child = spawn('powershell.exe', [...PS_ARGS, script], { stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stdout.resume();
  child.stderr.on('data', (c) => { err += c; });
  child.stdin.end();
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  let argv = null;
  try { argv = JSON.parse(await fsp.readFile(argsFile, 'utf8')); } catch {}
  return { code, err, argv };
}

test('powershell.exe receives the quoted --file path back unchanged as one argument for all five quote characters', { timeout: CASE_MS, skip: !IS_WIN && 'Windows shell' }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupActiveProject(ws, { clock });
    const { routes: baseRoutes, seat, mainId } = ctx;

    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.equal(await runCli(['handoff', 'ask', seat.name], eAsk.deps), EXIT.PENDING);
    const kw = parsePasscode(eAsk.out);
    const rAsk = await deliverText(ws.childHome, ws.workDir, ctx.childId, eAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 305 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rAsk.posts()[0].body.text, { routes: baseRoutes, clock, uuidStart: 310 });

    const fileNames = [
      ...PS_SINGLE_QUOTES.map(({ ch }, idx) => `case-${idx} ${ch}part.json`),
      `all-quotes 'a' \u2018b\u2019 \u201ac\u201b.json`,
    ];

    let seq = 320;
    for (const name of fileNames) {
      clock.t += 11 * MIN;
      const recFile = path.join(ws.workDir, name);
      await fsp.writeFile(recFile, JSON.stringify(makeValidRecord()), 'utf8');

      const eRun = makeEnv(ws.mainHome, {
        routes: { ...baseRoutes, 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'unclear' } } },
        env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: (seq += 10),
      });
      assert.equal(await runCli(['handoff', 'new', seat.name, '--file', recFile, '--passcode', kw, '--replace'], eRun.deps), EXIT.PENDING);

      const m = eRun.out.join('\n').match(new RegExp(`wsr handoff new ${seat.name} --file (.+) --passcode ${kw} --replace`));
      assert.ok(m, `expected recovery command in stdout:\n${eRun.out.join('\n')}`);
      const r = await runArgInPowerShell(ws.workDir, m[1]);
      assert.equal(r.code, 0, `${name}: powershell.exe stderr=${r.err}`);
      assert.deepEqual(r.argv, [recFile], `${name}: expected exact original path as one argument`);
    }
  });
});
