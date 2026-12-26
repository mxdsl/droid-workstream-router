import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { normPath } from '../test-helpers/state-paths.mjs';
import { fixedPrefixUid as uid, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';

// Round 2 regression tests for V2-S9 Role Handoff (A1 + team release, A2, A3, plus A4/A6/A7/A8).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_SUCC = 'comp-succ';

function assertStateInTemp(tmp, argv, deps) {
  const r = normPath(resolveStateDir(argv, deps)), d = normPath(tmp);
  assert.equal(r === d || r.startsWith(d + path.sep), true, `state dir ${r} outside temp ${d}`);
}

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hr2-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const succHome = path.join(root, 'home-succ');
  const workDir = path.join(root, 'work');
  await Promise.all([mainHome, childHome, succHome, workDir].map((d) => fsp.mkdir(d, { recursive: true })));
  try {
    return await fn({ root, mainHome, childHome, succHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeFakeFetch(routes = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url), method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, body };
    calls.push(rec);
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[`${method} ${u.pathname}`] ?? routes['*'];
    if (!handler) return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${method} ${u.pathname}` }) };
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
  return { fetch, calls };
}

function makeEnv(homeDir, { routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100, fsOverrides = {} } = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = (...args) => (fsOverrides[name] ? fsOverrides[name]((...a) => fsp[name](...a), ...args) : fsp[name](...args));
  }
  const recFetch = makeFakeFetch(routes), out = [], err = [], clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: wrapped, platform, env: { FACTORY_API_KEY: FAKE_KEY, ...env }, fetch: recFetch.fetch,
    sleep: async (ms) => { clk.t += ms; }, now: () => new Date(clk.t), randomUUID: () => uid(++seq),
    out: (l) => out.push(l), err: (l) => err.push(l),
  };
  return { deps, out, err, stateDir, clk, calls: recFetch.calls, posts: () => recFetch.calls.filter((c) => c.method === 'POST') };
}

function makeSessionRoutes(sessions) {
  const computers = [...new Set(sessions.map((s) => s.computerId).filter(Boolean))];
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: computers.map((id) => ({ computerId: id })) } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: sessions.map((s) => ({ sessionId: s.id, title: s.title ?? s.id, access: 'owner', status: 'idle' })),
        pagination: { hasMore: false, nextCursor: null },
      },
    },
  };
  for (const s of sessions) {
    routes[`GET ${sessPath(s.id)}`] = { status: 200, json: { sessionId: s.id, title: s.title ?? s.id, computerId: s.computerId } };
    routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
    routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [] } };
  }
  return routes;
}

const readJson = async (p) => JSON.parse(await fsp.readFile(p, 'utf8'));

function makeValidRecord(overrides = {}) {
  return {
    task: 'R2 handoff task',
    status: 'Ready for R2 checks.',
    work_state_ref: 'branch:feat/r2',
    evidence_ref: 'ci:r2',
    next_step: 'Verify R2 fixes',
    ...overrides,
  };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, env = {}, clock, uuidStart = 500, fsOverrides } = {}) {
  const msgFile = path.join(workDir, `r2-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId, ...env }, clock, uuidStart, fsOverrides });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

async function driveToPhase(ws, { phase = 'CONFIRMED', confirmWork = true, clock = { t: T0 }, preStartQuestions = 0 } = {}) {
  const mainId = uid(1), childId = uid(2), succId = uid(3), succ2Id = uid(4);
  const routes = makeSessionRoutes([
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_MAIN },
    { id: succId, title: 'Successor', computerId: COMP_SUCC },
    { id: succ2Id, title: 'Successor2', computerId: COMP_SUCC },
  ]);

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);

  const taskFile = path.join(ws.workDir, `task-${++msgSeq}.txt`);
  await fsp.writeFile(taskFile, 'Seat task text', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps), EXIT.OK);
  const rAssign = await deliverText(ws.childHome, ws.workDir, childId, eAdd.posts()[0].body.text, { routes, clock, uuidStart: 140 });
  await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: 160 });

  const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
  await runCli(['status'], eStatus.deps);
  if (confirmWork) {
    const rWork = await deliverText(ws.childHome, ws.workDir, childId, eStatus.posts()[0].body.text, { routes, clock, uuidStart: 200 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: 220 });
  }

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];

  for (let i = 1; i <= preStartQuestions; i += 1) {
    const eQ = makeEnv(ws.childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 240 + i });
    await runCli(['question', `Open question #${i}`], eQ.deps);
    await deliverText(ws.mainHome, ws.workDir, mainId, eQ.posts()[0].body.text, { routes, clock, uuidStart: 260 + i });
  }

  const recFile = path.join(ws.workDir, `rec-${++msgSeq}.json`);
  await fsp.writeFile(recFile, JSON.stringify(makeValidRecord(), null, 2), 'utf8');
  if (phase === 'ACTIVE') {
    return { routes, mainStateDir, projFile, proj, seat, mainId, childId, succId, succ2Id, clock, recFile };
  }
  const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
  const eH = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
  const sc = await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eH.deps);
  assert.equal(sc === EXIT.OK || sc === EXIT.PENDING, true, JSON.stringify(eH.err));
  const offerBody = eH.posts()[0].body.text;
  const offerEvId = parseHeader(offerBody.split('\n')[0]).eventId;
  const handoffId = (await readJson(projFile)).handoffs[0].handoffId;

  const res = { routes, mainStateDir, projFile, proj: await readJson(projFile), seat, mainId, childId, succId, succ2Id, clock, recFile, handoffId, offerBody, offerEvId };
  if (phase === 'START') return res;

  const rOffer = await deliverText(ws.succHome, ws.workDir, succId, offerBody, { routes, clock, uuidStart: 320 });
  const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: 340 });
  const dataBody = rMainAck.posts().find((p) => p.path === msgsPath(succId)).body.text;
  const rData = await deliverText(ws.succHome, ws.workDir, succId, dataBody, { routes, clock, uuidStart: 360 });
  res.rData = rData;
  await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 380 });
  if (phase === 'RECORD') return res;

  const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 400 });
  const cc = await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps);
  assert.equal(cc === EXIT.OK || cc === EXIT.PENDING, true, JSON.stringify(eConf.err));
  res.okBody = eConf.posts()[0].body.text;
  res.okEvId = parseHeader(res.okBody.split('\n')[0]).eventId;
  return res;
}

// ===========================================================================
// A1 (+ team release & A8): Failed copy POST during handleHandoffOk
// ===========================================================================

test('handoff R2 A1: failed copy POST (HTTP 401) during HANDOFF_OK exits 1, persists FAILED(AUTH) without reportPending, blocks team release until --discard-copies, and does not duplicate in status', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', confirmWork: false });
    const { routes, projFile, seat, mainId, succId, okBody, clock } = ctx;

    // Return 401 on copied WORK POST and 200 on ACK POST
    const failCopyRoutes = {
      ...routes,
      [`POST ${msgsPath(succId)}`]: (rec) => {
        const hdr = parseHeader(String(rec.body?.text ?? '').split('\n')[0]);
        if (hdr?.typ === 'WORK') return { status: 401, json: { error: 'unauthorized' } };
        return { status: 200, json: { ok: true } };
      },
    };

    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, okBody, { routes: failCopyRoutes, clock, uuidStart: 500 });
    assert.equal(rSw.code, EXIT.FAIL, `wsr receive must exit 1 on failed copy POST, got ${rSw.code}`);
    assert.equal(rSw.out.join('\n').includes('FAILED(AUTH)'), true, `stdout must print failed copy line:\n${rSw.out.join('\n')}`);

    const copyEv = (await readJson(projFile)).slots[0].events.find((e) => e.copyOf);
    assert.ok(copyEv, 'copy event must be persisted');
    assert.equal(copyEv.endState, 'FAILED(AUTH)');
    assert.equal(Object.hasOwn(copyEv, 'reportPending'), false, 'immediately printed failed copy must not set reportPending');

    // team release BEFORE status must NOT pass silently (blocks with OPEN_COPIES, 0 POSTs)
    const eRelBefore = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['team', 'release', seat.name], eRelBefore.deps);
    assert.equal(await runCli(['team', 'release', seat.name], eRelBefore.deps), EXIT.REJECTED);
    assert.match(eRelBefore.err.join('\n'), /^OPEN_COPIES:/m);
    assert.equal(eRelBefore.err.join('\n').includes(copyEv.eventId.slice(0, 8)), true);
    assert.equal(eRelBefore.posts().length, 0);

    // wsr status does NOT re-emit the already-reported failure and exits 0
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 530 });
    assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK, `status must exit 0 without held failure: ${eStatus.out.join('\n')}`);
    assert.equal(eStatus.out.join('\n').includes(copyEv.eventId), false, `status must not duplicate failed copy:\n${eStatus.out.join('\n')}`);
    assert.equal(eStatus.out.join('\n').includes('FAILED(AUTH)'), false, `status must not re-emit FAILED(AUTH):\n${eStatus.out.join('\n')}`);

    // team release AFTER status still blocks because copy is unresolved
    const eRelAfter = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540 });
    assert.equal(await runCli(['team', 'release', seat.name], eRelAfter.deps), EXIT.REJECTED);
    assert.match(eRelAfter.err.join('\n'), /^OPEN_COPIES:/m);
    assert.equal(eRelAfter.posts().length, 0);

    // team release --discard-copies --json visibly discards the failed copy and exposes discardedCopies (A8)
    const eForce = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 550 });
    assertStateInTemp(ws.mainHome, ['team', 'release', seat.name, '--discard-copies', '--json'], eForce.deps);
    assert.equal(await runCli(['team', 'release', seat.name, '--discard-copies', '--json'], eForce.deps), EXIT.OK, JSON.stringify(eForce.err));
    const jsonOut = JSON.parse(eForce.out[0]);
    assert.deepEqual(jsonOut.discardedCopies, [copyEv.eventId]);
    assert.equal((await readJson(projFile)).slots[0].events.find((e) => e.eventId === copyEv.eventId).endState, 'FAILED(RELEASED)');
    assert.equal(eForce.posts().length, 1);
  });
});

// ===========================================================================
// A2: Re-check until deadline inside runAttempt right before HANDOFF_DATA POST
// ===========================================================================

test('handoff R2 A2: clock crossing until inside runAttempt ATTEMPT save on HANDOFF ACK sends 0 HANDOFF_DATA POSTs and marks event FAILED(DEADLINE) + handoff DISCARDED(DEADLINE)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'START', clock });
    const { routes, projFile, mainId, succId, offerEvId } = ctx;

    // Set clock at T0 + 5m (before retry at +10m and before until at +50m);
    // jump past until on the 2nd projFile rename (the ATTEMPT write of HANDOFF_DATA inside runAttempt)
    clock.t = T0 + 5 * MIN;
    let projRenames = 0;
    let jumpedOnAttempt = false;
    const ackOffer = buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, {
      routes, clock, uuidStart: 500,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          const snap = normPath(dst) === normPath(projFile) ? JSON.parse(await fsp.readFile(src, 'utf8')) : null;
          const res = await orig(src, dst);
          if (snap) {
            projRenames += 1;
            if (projRenames === 2) {
              const dEv = snap.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA');
              assert.equal(dEv?.state, 'ATTEMPT', '2nd rename must be runAttempt ATTEMPT write for HANDOFF_DATA');
              jumpedOnAttempt = true;
              clock.t = T0 + 50 * MIN + 1000; // crossed until right before rest.send
            }
          }
          return res;
        },
      },
    });

    assert.equal(jumpedOnAttempt, true, 'ATTEMPT rename hook must have fired');
    assert.equal(rAck.posts().length, 0, 'must send 0 HANDOFF_DATA POSTs after crossing until');
    const pAfter = await readJson(projFile);
    const dataEv = pAfter.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA');
    assert.ok(dataEv, 'HANDOFF_DATA event must exist');
    assert.equal(dataEv.endState, 'FAILED(DEADLINE)');
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'DEADLINE');
  });
});

// ===========================================================================
// A3: Only the successor session consumes takeSuccessorHandoffHints
// ===========================================================================

test('handoff R2 A3: unrelated session running wsr status does not consume successor noAnswerReportedFor hint; successor still sees it once', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'CONFIRMED', clock });
    const { routes, succId, handoffId } = ctx;
    const otherSessionId = uid(888);

    // Advance past 60 min deadline and tick so HANDOFF_OK ends UNVERIFIABLE
    clock.t = T0 + 65 * MIN;
    const eTick = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 500 });
    await runCli(['tick'], eTick.deps);

    const succSessFile = path.join(ws.succHome, STATE_DIR_NAME, 'sessions', `${succId}.json`);
    const expectedHint = `handoff ${handoffId.slice(0, 8)}: no answer from the main; run \`wsr handoff confirm ${handoffId.slice(0, 8)}\``;

    // 1) Different session runs status on the same host -> must NOT print hint or set noAnswerReportedFor
    const eOther = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: otherSessionId }, clock, uuidStart: 510 });
    assertStateInTemp(ws.succHome, ['status'], eOther.deps);
    await runCli(['status'], eOther.deps);
    assert.equal(eOther.out.join('\n').includes('no answer from the main'), false, 'other session must not receive successor hint');
    assert.equal((await readJson(succSessFile)).handoff.noAnswerReportedFor ?? null, null, 'other session must not consume noAnswerReportedFor');

    // 2) Successor runs status -> receives exact hint once and marks noAnswerReportedFor
    const eSucc1 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.succHome, ['status'], eSucc1.deps);
    await runCli(['status'], eSucc1.deps);
    assert.equal(eSucc1.out.join('\n').includes(expectedHint), true, `successor must see hint:\n${eSucc1.out.join('\n')}`);
    assert.ok((await readJson(succSessFile)).handoff.noAnswerReportedFor);

    // 3) Second status by successor does not repeat hint
    const eSucc2 = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 530 });
    await runCli(['status'], eSucc2.deps);
    assert.equal(eSucc2.out.join('\n').includes(expectedHint), false, 'hint must only print once');
  });
});

// ===========================================================================
// P2 checks: A4 (--dry zero writes), A6 (open_questions printed), A7 (prose quote in answer)
// ===========================================================================

test('handoff R2 P2 (A4, A6, A7): handoff start --dry writes nothing on due handoff; HANDOFF_DATA displays open_questions; answer quoting U4 marker still appends block', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'RECORD', clock, preStartQuestions: 1 });
    const { routes, projFile, seat, mainId, childId, succId, succ2Id, recFile, rData, handoffId } = ctx;

    // A6: HANDOFF_DATA stdout showed the open question
    assert.equal(rData.out.join('\n').includes('Open question #1'), true, `HANDOFF_DATA stdout must show open questions:\n${rData.out.join('\n')}`);

    // A7: complete switch, then answer predecessor question with prose quoting `--- question from <id8> ---`
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 500 });
    await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps);
    await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts()[0].body.text, { routes, clock, uuidStart: 510 });
    const qId = (await readJson(projFile)).questions[0].questionId;
    const quoteMarker = `--- question from ${childId.slice(0, 8)} ---`;
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    await runCli(['answer', qId, '--source', 'user', `Note quoting ${quoteMarker} in prose`], eAns.deps);
    const ansBody = eAns.posts().find((p) => p.path === msgsPath(succId)).body.text;
    assert.equal(ansBody.endsWith(`\n\n${quoteMarker}\nOpen question #1`), true, `U4 block must still be appended:\n${ansBody}`);

    // A4: start a due handoff, advance past until, run handoff start --dry -> 0 writes (project byte-identical)
    const kw2 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540 });
    await runCli(['handoff', 'start', seat.name, '--to', succ2Id, '--file', recFile, '--passcode', kw2], eStart2.deps);
    clock.t += 55 * MIN;
    const kwDry = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const rawBeforeDry = await fsp.readFile(projFile);
    const eDry = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 560 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', succ2Id, '--file', recFile, '--dry', '--passcode', kwDry], eDry.deps);
    await runCli(['handoff', 'start', seat.name, '--to', succ2Id, '--file', recFile, '--dry', '--passcode', kwDry], eDry.deps);
    assert.deepEqual(await fsp.readFile(projFile), rawBeforeDry, 'handoff start --dry must perform zero writes');
  });
});

// ===========================================================================
// A9: Lookup by ev.handoffId only (no body fallback)
// ===========================================================================

test('handoff R2 A9: HANDOFF event without ev.handoffId (handoff=<id> only in body) does not match handoff on ACK', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'START', clock });
    const { routes, projFile, mainId, succId, offerEvId, handoffId } = ctx;

    // Strip ev.handoffId from the persisted HANDOFF event while keeping handoff=<id> in ev.body
    const p = await readJson(projFile);
    const offerEv = p.slots[0].events.find((e) => e.eventId === offerEvId);
    assert.ok(offerEv && offerEv.body.includes(`handoff=${handoffId}`), 'event body must contain handoff=<id>');
    delete offerEv.handoffId;
    await fsp.writeFile(projFile, `${JSON.stringify(p, null, 2)}\n`, 'utf8');

    const ackOffer = buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, { routes, clock, uuidStart: 500 });
    assert.equal(rAck.code, EXIT.OK, JSON.stringify(rAck.err));
    const dataPosts = rAck.posts().filter((x) => parseHeader(x.body.text.split('\n')[0])?.typ === 'HANDOFF_DATA');
    assert.equal(dataPosts.length, 0, 'must send 0 HANDOFF_DATA POSTs without ev.handoffId');
    assert.equal((await readJson(projFile)).handoffs[0].state, 'OFFER');
  });
});

// ===========================================================================
// A2 (runHandoffStart): Pre-POST until deadline guard inside runAttempt
// ===========================================================================

test('handoff R3 A2 (runHandoffStart): clock crossing until inside runAttempt ATTEMPT save sends 0 HANDOFF POSTs, marks FAILED(DEADLINE) + DISCARDED(DEADLINE), and exits 1', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, succId, recFile } = await driveToPhase(ws, { phase: 'ACTIVE', clock });

    let jumpedOnAttempt = false;
    const eStart = makeEnv(ws.mainHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          const snap = normPath(dst) === normPath(projFile) ? JSON.parse(await fsp.readFile(src, 'utf8')) : null;
          const res = await orig(src, dst);
          if (!jumpedOnAttempt && snap) {
            const hEv = snap.slots[0].events.find((e) => e.typ === 'HANDOFF');
            if (hEv?.state === 'ATTEMPT') {
              jumpedOnAttempt = true;
              clock.t = T0 + 50 * MIN + 1000; // crossed until inside runAttempt's ATTEMPT save before rest.send
            }
          }
          return res;
        },
      },
    });
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const argv = ['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw];
    assertStateInTemp(ws.mainHome, argv, eStart.deps);
    const code = await runCli(argv, eStart.deps);

    assert.equal(jumpedOnAttempt, true, 'ATTEMPT rename hook must have fired');
    assert.equal(code, EXIT.FAIL, `handoff start must exit 1 via exitOf(ev), got ${code}`);
    assert.equal(eStart.posts().length, 0, 'must send 0 HANDOFF POSTs after crossing until');
    const pAfter = await readJson(projFile);
    const offerEv = pAfter.slots[0].events.find((e) => e.typ === 'HANDOFF');
    assert.ok(offerEv, 'HANDOFF event must exist');
    assert.equal(offerEv.endState, 'FAILED(DEADLINE)');
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'DEADLINE');
  });
});

// ===========================================================================
// Inline HANDOFF_DATA failure propagation & ACK credential preflight
// ===========================================================================

test('handoff ACK inline HANDOFF_DATA HTTP 403 exits 1, prints failure, persists DISCARDED(DELIVERY) + reportPending, and surfaces once in wsr status', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'START', clock });
    const { routes, projFile, mainId, succId, offerEvId } = ctx;

    const fail403Routes = {
      ...routes,
      [`POST ${msgsPath(succId)}`]: { status: 403, json: { error: 'forbidden' } },
      'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
    };

    const ackOffer = buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, { routes: fail403Routes, clock, uuidStart: 500 });

    assert.equal(rAck.code, EXIT.FAIL, `wsr receive must exit 1 on HTTP 403 HANDOFF_DATA, got ${rAck.code}`);
    const pAfter = await readJson(projFile);
    const dataEv = pAfter.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA');
    assert.ok(dataEv, 'HANDOFF_DATA event must be persisted');
    assert.equal(dataEv.endState, 'FAILED(NO_ACCESS)');
    assert.equal(dataEv.reportPending, true, 'terminal inline HANDOFF_DATA failure must persist reportPending: true');
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'DELIVERY');

    const ackOut = rAck.out.join('\n');
    assert.equal(ackOut.includes(offerEvId) && ackOut.includes('CONFIRMED'), true, `stdout must print HANDOFF CONFIRMED:\n${ackOut}`);
    assert.equal(ackOut.includes(dataEv.eventId) && ackOut.includes('FAILED(NO_ACCESS)'), true, `stdout must print HANDOFF_DATA failure:\n${ackOut}`);

    const eStatus1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['status'], eStatus1.deps);
    assert.equal(await runCli(['status'], eStatus1.deps), EXIT.FAIL, `status must exit 1 for held failure:\n${eStatus1.out.join('\n')}`);
    const statusOut1 = eStatus1.out.join('\n');
    assert.equal(statusOut1.includes(dataEv.eventId) && statusOut1.includes('FAILED(NO_ACCESS)'), true, `status must surface held HANDOFF_DATA failure:\n${statusOut1}`);
    const pStatus1 = await readJson(projFile);
    assert.equal(Object.hasOwn(pStatus1.slots[0].events.find((e) => e.eventId === dataEv.eventId), 'reportPending'), false, 'status must clear reportPending');

    const eStatus2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 530 });
    assert.equal(await runCli(['status'], eStatus2.deps), EXIT.OK);
    assert.equal(eStatus2.out.join('\n').includes(dataEv.eventId), false, 'second status must not repeat held failure');
  });
});

test('handoff ACK post-write deadline expiry exits 1, prints FAILED(DEADLINE), persists DISCARDED(DEADLINE) + reportPending, and surfaces once in wsr status', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'START', clock });
    const { routes, projFile, mainId, succId, offerEvId } = ctx;

    clock.t = T0 + 5 * MIN;
    let jumpedAfterFirstWrite = false;
    const ackOffer = buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, {
      routes, clock, uuidStart: 500,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          const snap = normPath(dst) === normPath(projFile) ? JSON.parse(await fsp.readFile(src, 'utf8')) : null;
          const res = await orig(src, dst);
          if (!jumpedAfterFirstWrite && snap) {
            const dEv = snap.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA');
            if (dEv?.state === 'PLANNED') {
              jumpedAfterFirstWrite = true;
              clock.t = T0 + 50 * MIN + 1000; // crossed until right after writeProj, before runAttempt
            }
          }
          return res;
        },
      },
    });

    assert.equal(jumpedAfterFirstWrite, true, 'PLANNED rename hook must have fired');
    assert.equal(rAck.code, EXIT.FAIL, `wsr receive must exit 1 on post-write deadline expiry, got ${rAck.code}`);
    assert.equal(rAck.posts().length, 0, 'must send 0 HANDOFF_DATA POSTs after crossing until');

    const pAfter = await readJson(projFile);
    const dataEv = pAfter.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA');
    assert.ok(dataEv, 'HANDOFF_DATA event must exist');
    assert.equal(dataEv.endState, 'FAILED(DEADLINE)');
    assert.equal(dataEv.reportPending, true, 'post-write deadline expiry must persist reportPending: true');
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'DEADLINE');

    const ackOut = rAck.out.join('\n');
    assert.equal(ackOut.includes(offerEvId) && ackOut.includes('CONFIRMED'), true, `stdout must print HANDOFF CONFIRMED:\n${ackOut}`);
    assert.equal(ackOut.includes(dataEv.eventId) && ackOut.includes('FAILED(DEADLINE)'), true, `stdout must print HANDOFF_DATA DEADLINE failure:\n${ackOut}`);

    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.FAIL);
    assert.equal(eStatus.out.join('\n').includes(dataEv.eventId) && eStatus.out.join('\n').includes('FAILED(DEADLINE)'), true, `status must surface held DEADLINE failure:\n${eStatus.out.join('\n')}`);
    assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events.find((e) => e.eventId === dataEv.eventId), 'reportPending'), false);
  });
});

test('handoff ACK beforeSend deadline abort exits 1, prints FAILED(DEADLINE), persists reportPending, and surfaces once in wsr status', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'START', clock });
    const { routes, projFile, mainId, succId, offerEvId } = ctx;

    clock.t = T0 + 5 * MIN;
    let projRenames = 0;
    let jumpedOnAttempt = false;
    const ackOffer = buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, {
      routes, clock, uuidStart: 500,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          const snap = normPath(dst) === normPath(projFile) ? JSON.parse(await fsp.readFile(src, 'utf8')) : null;
          const res = await orig(src, dst);
          if (snap) {
            projRenames += 1;
            if (projRenames === 2) {
              const dEv = snap.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA');
              assert.equal(dEv?.state, 'ATTEMPT');
              jumpedOnAttempt = true;
              clock.t = T0 + 50 * MIN + 1000;
            }
          }
          return res;
        },
      },
    });

    assert.equal(jumpedOnAttempt, true, 'ATTEMPT rename hook must have fired');
    assert.equal(rAck.code, EXIT.FAIL, `wsr receive must exit 1 on beforeSend deadline abort, got ${rAck.code}`);
    assert.equal(rAck.posts().length, 0);

    const pAfter = await readJson(projFile);
    const dataEv = pAfter.slots[0].events.find((e) => e.typ === 'HANDOFF_DATA');
    assert.ok(dataEv);
    assert.equal(dataEv.endState, 'FAILED(DEADLINE)');
    assert.equal(dataEv.reportPending, true, 'beforeSend deadline abort must persist reportPending: true');
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'DEADLINE');

    const ackOut = rAck.out.join('\n');
    assert.equal(ackOut.includes(offerEvId) && ackOut.includes('CONFIRMED'), true, `stdout must print HANDOFF CONFIRMED:\n${ackOut}`);
    assert.equal(ackOut.includes(dataEv.eventId) && ackOut.includes('FAILED(DEADLINE)'), true, `stdout must print HANDOFF_DATA DEADLINE failure:\n${ackOut}`);

    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    assertStateInTemp(ws.mainHome, ['status'], eStatus.deps);
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.FAIL);
    assert.equal(eStatus.out.join('\n').includes(dataEv.eventId) && eStatus.out.join('\n').includes('FAILED(DEADLINE)'), true, `status must surface held beforeSend DEADLINE failure:\n${eStatus.out.join('\n')}`);
    assert.equal(Object.hasOwn((await readJson(projFile)).slots[0].events.find((e) => e.eventId === dataEv.eventId), 'reportPending'), false);
  });
});

test('handoff ACK with missing FACTORY_API_KEY fails closed before writing state, while HANDOFF NACK stays local without key', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await driveToPhase(ws, { phase: 'START', clock });
    const { routes, projFile, mainId, succId, offerEvId } = ctx;

    const rawBefore = await fsp.readFile(projFile);
    const ackOffer = buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, {
      routes, env: { FACTORY_API_KEY: '' }, clock, uuidStart: 500,
    });

    assert.equal(rAck.code, EXIT.FAIL, `missing FACTORY_API_KEY must exit 1, got ${rAck.code}`);
    assert.match(rAck.err.join('\n'), /^NO_KEY:/m, `stderr must report NO_KEY:\n${rAck.err.join('\n')}`);
    assert.equal(rAck.out.length, 0, `stdout must stay empty on preflight failure:\n${rAck.out.join('\n')}`);
    assert.equal(rAck.posts().length, 0, 'must send 0 POSTs on preflight failure');

    assert.deepEqual(await fsp.readFile(projFile), rawBefore, 'project state file must remain byte-identical on preflight failure');
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.handoffs[0].state, 'OFFER');
    assert.equal(pAfter.slots[0].events.find((e) => e.eventId === offerEvId).endState, null);
    assert.equal(pAfter.slots[0].events.some((e) => e.typ === 'HANDOFF_DATA'), false);

    // Non-sending reply (HANDOFF NACK) must not require FACTORY_API_KEY
    const nackOffer = buildReply({ typ: 'NACK', ref: offerEvId, from: succId, target: mainId, reason: 'REJECTED' });
    const rNack = await deliverText(ws.mainHome, ws.workDir, mainId, nackOffer, {
      routes, env: { FACTORY_API_KEY: '' }, clock, uuidStart: 510,
    });
    assert.equal(rNack.code, EXIT.FAIL, 'NACK ends HANDOFF as FAILED(REJECTED:...)');
    assert.equal(rNack.err.length, 0, `offline NACK must not fail preflight:\n${rNack.err.join('\n')}`);
    assert.equal((await readJson(projFile)).handoffs[0].state, 'DISCARDED');
  });
});
