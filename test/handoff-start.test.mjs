import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { reuseSetup } from './helpers/reuse-setup.mjs';
import { assertStateInTemp, normPath } from '../test-helpers/state-paths.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid, makeFakeFetch, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import { extractBodyText } from '../test-helpers/message-text.mjs';
import { makeRenameRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { hashStateDir, readSingleProject } from '../test-helpers/state-snapshots.mjs';

// Seam tests for role handoff — main start, rejections, and double start (S2, S3, S8).
// Structured so Part B can append S11 and S16 using the same self-contained helpers.

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_SUCC = 'comp-succ';
const COMP_SUCC2 = 'comp-succ-2';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hstart-'));
  const mainHome = path.join(root, 'home-main');
  const succHome = path.join(root, 'home-succ');
  const succ2Home = path.join(root, 'home-succ2');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(succHome, { recursive: true }),
    fsp.mkdir(succ2Home, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, succHome, succ2Home, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100, fsOverrides = {}, extraDeps = {},
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFs = makeRecordingFs(stateDir, fsOverrides);
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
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
  };
}

function makeSessionRoutes(sessions) {
  const computers = [...new Set(sessions.map((s) => s.computerId).filter(Boolean))];
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: computers.map((id) => ({ computerId: id })) } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: sessions.map((s) => ({
          sessionId: s.id, title: s.title ?? s.id, access: 'owner', status: 'idle',
        })),
        pagination: { hasMore: false, nextCursor: null },
      },
    },
  };
  for (const s of sessions) {
    routes[`GET ${sessPath(s.id)}`] = s.missingHost
      ? { status: 200, json: { sessionId: s.id, title: s.title ?? s.id } }
      : { status: 200, json: { sessionId: s.id, title: s.title ?? s.id, computerId: s.computerId } };
    routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
    routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [] } };
  }
  return routes;
}

function makeValidRecord(overrides = {}) {
  return {
    task: 'Finish module refactor',
    status: 'Step 1 done.\nStep 2 in progress.',
    work_state_ref: 'branch:feat/handoff',
    evidence_ref: 'ci-run:42',
    next_step: 'Run unit tests',
    ...overrides,
  };
}

async function writeRecordFile(workDir, name, dataOrBuf) {
  const file = path.join(workDir, name);
  if (Buffer.isBuffer(dataOrBuf)) await fsp.writeFile(file, dataOrBuf);
  else if (typeof dataOrBuf === 'string') await fsp.writeFile(file, dataOrBuf, 'utf8');
  else await fsp.writeFile(file, JSON.stringify(dataOrBuf, null, 2), 'utf8');
  return file;
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, text, { routes, clock, uuidStart = 500, fsOverrides, extraDeps } = {}) {
  const msgFile = path.join(workDir, `msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, text, 'utf8');
  const e = makeEnv(homeDir, {
    routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart, fsOverrides, extraDeps,
  });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

function assertStartOk(code, err) {
  assert.equal(
    code === EXIT.OK || code === EXIT.PENDING,
    true,
    `expected handoff start exit 0 or 3, got ${code}: ${JSON.stringify(err)}`,
  );
}

const reuse = reuseSetup();
// Sets up an active project on mainHome with an ACTIVE seat held by childId (via real start + team add + ASSIGN/ACK).
// Optionally confirms the initial WORK event via childId.
async function setupActiveProject(ws, {
  mainId = uid(1), childId = uid(2), toId = uid(3), to2Id = uid(4),
  seatTitle = 'Worker', confirmWork = true, clock = { t: T0 }, extraSessions = [],
} = {}) {
  const sessions = [
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: seatTitle, computerId: COMP_MAIN },
    { id: toId, title: 'Successor1', computerId: COMP_SUCC },
    { id: to2Id, title: 'Successor2', computerId: COMP_SUCC2 },
    ...extraSessions,
  ];
  const routes = makeSessionRoutes(sessions);
  const childHome = path.join(ws.root, 'home-child');
  await fsp.mkdir(childHome, { recursive: true });

  await reuse({
    key: { mainId, childId, toId, to2Id, seatTitle, confirmWork, extraSessions },
    root: ws.root,
    routes,
    clock,
  }, async (routes) => {
    // 1) wsr start on main
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.mainHome, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

    // 2) wsr team add --existing childId --model unchanged --text-file
    const taskFile = path.join(ws.workDir, 'task.txt');
    await fsp.writeFile(taskFile, 'Initial seat work', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    assertStateInTemp(ws.mainHome, ['team', 'add'], eAdd.deps);
    assert.equal(
      await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], eAdd.deps),
      EXIT.OK,
      JSON.stringify(eAdd.err),
    );
    const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(assignPost, 'expected ASSIGN POST to child');

    // 3) child receives ASSIGN -> sends ACK -> main receives ACK (seat becomes ACTIVE, queues WORK)
    const rAssign = await deliverText(childHome, ws.workDir, childId, assignPost.body.text, { routes, clock, uuidStart: 140 });
    assert.equal(rAssign.code, EXIT.OK, JSON.stringify(rAssign.err));
    const ackAssign = rAssign.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(ackAssign, 'expected ACK on ASSIGN from child');

    const rMainAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackAssign.body.text, { routes, clock, uuidStart: 160 });
    assert.equal(rMainAck.code, EXIT.OK, JSON.stringify(rMainAck.err));

    // 4) main sends queued WORK via wsr status
    const eSendWork = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 });
    assertStateInTemp(ws.mainHome, ['status'], eSendWork.deps);
    await runCli(['status'], eSendWork.deps);
    const workPost = eSendWork.posts().find((p) => p.path === msgsPath(childId));
    assert.ok(workPost, 'expected initial WORK POST to child');

    if (confirmWork) {
      const rWork = await deliverText(childHome, ws.workDir, childId, workPost.body.text, { routes, clock, uuidStart: 200 });
      assert.equal(rWork.code, EXIT.OK, JSON.stringify(rWork.err));
      const ackWork = rWork.posts().find((p) => p.path === msgsPath(mainId));
      assert.ok(ackWork, 'expected ACK on WORK from child');
      const rMainWorkAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackWork.body.text, { routes, clock, uuidStart: 220 });
      assert.equal(rMainWorkAck.code, EXIT.OK, JSON.stringify(rMainWorkAck.err));
    }
  });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];
  assert.equal(seat.state, 'ACTIVE');
  return { routes, childHome, mainStateDir, projFile, proj, seat, mainId, childId, toId, to2Id, clock };
}

// ===========================================================================
// S2: Start (H1, H2, D1, D2)
// ===========================================================================

test('handoff S2a: start sends 1 GET and 1 POST HANDOFF without record content, stores OFFER with openAtStart and beforeStart, leaves slot.sessionId unchanged', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, childHome, mainStateDir, projFile, proj, seat, mainId, childId, toId, clock } = ctx;

    // Create an open ANSWER on the seat via real question + answer flow
    const eQ = makeEnv(childHome, { routes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 300 });
    assertStateInTemp(childHome, ['question', 'Need a ruling'], eQ.deps);
    await runCli(['question', 'Need a ruling'], eQ.deps);
    const qPost = eQ.posts().find((p) => p.path === msgsPath(mainId));
    assert.ok(qPost, 'expected QUESTION POST');
    const rMainQ = await deliverText(ws.mainHome, ws.workDir, mainId, qPost.body.text, { routes, clock, uuidStart: 310 });
    assert.equal(rMainQ.code, EXIT.OK, JSON.stringify(rMainQ.err));

    const projWithQ = await readJson(projFile);
    const qid = projWithQ.questions[0].questionId;
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assertStateInTemp(ws.mainHome, ['answer', qid, '--source', 'user', 'Proceed'], eAns.deps);
    await runCli(['answer', qid, '--source', 'user', 'Proceed'], eAns.deps);

    // Add a second open WORK event on the seat (v2.2.0 only auto-queues one WORK on ASSIGN ACK)
    const projPre = await readJson(projFile);
    const openWorkId = uid(333);
    const workMsg = buildMessage({
      typ: 'WORK', eventId: openWorkId, projectId: proj.projectId, from: mainId,
      target: childId, roleId: seat.roleId, name: proj.name, text: 'Follow-up work',
    });
    projPre.slots[0].events.push({
      eventId: openWorkId, typ: 'WORK', kind: 'slot',
      target: { sessionId: childId, name: seat.name },
      header: workMsg.header, body: workMsg.body,
      createdAt: new Date(clock.t).toISOString(),
      firstAttemptAt: new Date(clock.t).toISOString(),
      deadlineAt: new Date(clock.t + 60 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(clock.t).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'OPEN', endState: null, log: [],
    });
    await writeJson(projFile, projPre);

    const preEvents = projPre.slots[0].events;
    const expectedBeforeStart = preEvents.map((e) => e.eventId).sort();
    const expectedOpenAtStart = preEvents
      .filter((e) => (e.typ === 'WORK' || e.typ === 'ANSWER') && !e.endState)
      .map((e) => e.eventId)
      .sort();
    assert.equal(expectedOpenAtStart.length, 2, 'must have open WORK and open ANSWER');
    assert.equal(expectedBeforeStart.length, 4, 'must have confirmed ASSIGN, confirmed WORK, open ANSWER, open WORK');

    const rec = makeValidRecord({
      task: 'SENTINEL_TASK_ALPHA',
      status: 'SENTINEL_STATUS_BETA\nLINE_TWO',
      work_state_ref: 'SENTINEL_WORKREF_GAMMA',
      evidence_ref: 'SENTINEL_PROOF_DELTA',
      next_step: 'SENTINEL_NEXT_EPSILON',
    });
    const recFile = await writeRecordFile(ws.workDir, 'handoff.json', rec);

    const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
    const eH = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 400 });
    const argv = ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw];
    assertStateInTemp(ws.mainHome, argv, eH.deps);
    const code = await runCli(argv, eH.deps);
    assertStartOk(code, eH.err);

    // Exactly 1 GET and 1 POST, both for `to`
    assert.equal(eH.gets().length, 1, `expected 1 GET, got ${JSON.stringify(eH.gets())}`);
    assert.equal(eH.gets()[0].path, sessPath(toId));
    assert.equal(eH.posts().length, 1, `expected 1 POST, got ${JSON.stringify(eH.posts())}`);
    assert.equal(eH.posts()[0].path, msgsPath(toId));

    const postText = eH.posts()[0].body.text;
    const { hdr, text } = extractBodyText(postText);
    assert.equal(hdr.version, 1);
    assert.equal(hdr.kind, 'msg');
    assert.equal(hdr.typ, 'HANDOFF');
    assert.equal(hdr.projectId, proj.projectId);
    assert.equal(hdr.from, mainId);
    assert.equal(hdr.target, toId);
    assert.equal(hdr.roleId, seat.roleId);

    // Text is exactly one line with project, mainHost, until, handoff, seq — and zero record content (M-record-in-offer)
    assert.equal(text.includes('\n'), false, `HANDOFF text must be one line, got: ${JSON.stringify(text)}`);
    const lineMatch = /^project=(.+?)\s+mainHost=(\S+)\s+until=(\S+)\s+handoff=(\S+)\s+seq=(\d+)$/.exec(text);
    assert.ok(lineMatch, `HANDOFF text did not match expected format: ${text}`);
    const [, pName, mHost, untilStr, handoffId, seqStr] = lineMatch;
    assert.equal(pName, proj.name);
    assert.equal(mHost, COMP_MAIN);
    assert.equal(Date.parse(untilStr), clock.t + 50 * MIN, `until must be now + 50 min, got ${untilStr}`);
    assert.equal(seqStr, '1');
    for (const sentinel of Object.values(rec)) {
      for (const piece of sentinel.split('\n')) {
        assert.equal(postText.includes(piece), false, `HANDOFF must not contain record content "${piece}"`);
      }
    }
    for (const k of ['task', 'work_state_ref', 'evidence_ref', 'next_step']) {
      assert.equal(postText.includes(k), false, `HANDOFF must not leak record key "${k}"`);
    }

    // Stored project state
    const after = await readJson(projFile);
    const afterSlot = after.slots[0];
    assert.equal(afterSlot.sessionId, childId, 'slot.sessionId must remain unchanged');
    assert.equal(afterSlot.handoffSeq, 1);
    assert.equal(Array.isArray(after.handoffs), true);
    assert.equal(after.handoffs.length, 1);
    const h = after.handoffs[0];
    assert.equal(h.handoffId, handoffId);
    assert.equal(h.seq, 1);
    assert.equal(h.roleId, seat.roleId);
    assert.equal(h.from, childId);
    assert.equal(h.to, toId);
    assert.equal(h.toHost, COMP_SUCC);
    assert.equal(h.until, untilStr);
    assert.equal(h.state, 'OFFER');
    assert.equal(h.reason ?? null, null);
    assert.equal(h.switchedAt ?? null, null);
    assert.equal(typeof h.createdAt, 'string');
    assert.deepEqual([...h.openAtStart].sort(), expectedOpenAtStart);
    assert.deepEqual([...h.beforeStart].sort(), expectedBeforeStart);
    assert.equal(h.record.handoff_id, handoffId);
    assert.equal(h.record.seq, 1);
    assert.equal(h.record.project, proj.projectId);
    assert.equal(h.record.role, seat.roleId);
    assert.equal(h.record.predecessor, childId);
    assert.equal(h.record.successor, toId);

    // Output has event line and handoff=<id8>
    const outAll = eH.out.join('\n');
    assert.equal(outAll.includes(hdr.eventId), true, `stdout must include HANDOFF event line: ${outAll}`);
    assert.equal(outAll.includes(`handoff=${handoffId.slice(0, 8)}`), true, `stdout must include handoff=<id8>: ${outAll}`);
  });
});

test('handoff S2b: max-size D1 record with JSON escapes and 55 long multibyte questions driven through H3 ACK enforces 48000-byte, 50-question, and 300-byte character-boundary limits', { timeout: CASE_MS }, async () => {
  const max1000 = '"\\'.repeat(500);
  const max8000 = '"\\\n'.repeat(2666) + 'ab';
  assert.equal(Buffer.byteLength(max1000, 'utf8'), 1000);
  assert.equal(Buffer.byteLength(max8000, 'utf8'), 8000);
  const maxRec = {
    task: max1000,
    status: max8000,
    work_state_ref: max1000,
    evidence_ref: max1000,
    next_step: max1000,
  };

  async function runScenario(ws, makeBody, { expectEllipsis = true } = {}) {
    const ctx = await setupActiveProject(ws, { confirmWork: true });
    const { routes, projFile, seat, mainId, childId, toId, clock } = ctx;

    // Seed 55 unanswered questions on this role, 1 answered on this role, 1 unanswered on another role
    const pData = await readJson(projFile);
    const openQuestionEventIds = [];
    for (let i = 1; i <= 55; i += 1) {
      const qEvId = uid(600 + i);
      openQuestionEventIds.push(qEvId);
      const tag = `Q${String(i).padStart(2, '0')}:`;
      pData.questions.push({
        questionId: uid(700 + i),
        eventId: qEvId,
        roleId: seat.roleId,
        childName: seat.name,
        sessionId: childId,
        text: makeBody(tag, i),
        receivedAt: new Date(clock.t - (60 - i) * 1000).toISOString(),
        ack: buildReply({ typ: 'ACK', ref: qEvId, from: mainId, target: childId }),
        answer: null,
      });
    }
    // Answered question on this role (must be excluded)
    pData.questions.push({
      questionId: uid(790), eventId: uid(690), roleId: seat.roleId, childName: seat.name,
      sessionId: childId, text: 'Already answered', receivedAt: new Date(clock.t - 1000).toISOString(),
      ack: buildReply({ typ: 'ACK', ref: uid(690), from: mainId, target: childId }),
      answer: { source: 'user', answeredAt: new Date(clock.t).toISOString(), eventId: uid(691) },
    });
    // Unanswered question on another role (must be excluded)
    pData.questions.push({
      questionId: uid(791), eventId: uid(692), roleId: uid(999), childName: 'Other',
      sessionId: uid(998), text: 'Other role question', receivedAt: new Date(clock.t - 1000).toISOString(),
      ack: buildReply({ typ: 'ACK', ref: uid(692), from: mainId, target: uid(998) }),
      answer: null,
    });
    await writeJson(projFile, pData);

    const maxRecFile = await writeRecordFile(ws.workDir, 'max-rec.json', maxRec);
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 800 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', maxRecFile, '--passcode', kw], eStart.deps);
    const startCode = await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', maxRecFile, '--passcode', kw], eStart.deps);
    assertStartOk(startCode, eStart.err);
    const offerPost = eStart.posts().find((p) => p.path === msgsPath(toId));
    assert.ok(offerPost, 'expected HANDOFF POST');
    const offerParsed = extractBodyText(offerPost.body.text);

    // Drive H3: deliver ACK from successor to main -> main sends HANDOFF_DATA
    const ackOffer = buildReply({ typ: 'ACK', ref: offerParsed.hdr.eventId, from: toId, target: mainId });
    const rAck = await deliverText(ws.mainHome, ws.workDir, mainId, ackOffer, { routes, clock, uuidStart: 820 });
    assert.equal(rAck.code, EXIT.OK, JSON.stringify(rAck.err));
    const dataPost = rAck.posts().find((p) => p.path === msgsPath(toId));
    assert.ok(dataPost, 'expected HANDOFF_DATA POST after ACK on HANDOFF');

    const { hdr: dHdr, text: dText } = extractBodyText(dataPost.body.text);
    assert.equal(dHdr.typ, 'HANDOFF_DATA');
    const dTextBytes = Buffer.byteLength(dText, 'utf8');
    assert.equal(
      dTextBytes <= 48000,
      true,
      `HANDOFF_DATA text must be <= 48000 UTF-8 bytes, got ${dTextBytes}`,
    );
    const dLines = dText.split('\n');
    assert.equal(dLines.length, 3, 'HANDOFF_DATA text must be header line, empty line, single-line JSON');
    assert.equal(dLines[1], '');
    const sentRec = JSON.parse(dLines[2]);
    assert.equal(Array.isArray(sentRec.open_questions), true);
    for (const q of sentRec.open_questions) {
      assert.equal(Buffer.byteLength(q.excerpt, 'utf8') <= 300, true, `excerpt exceeded 300 bytes: ${Buffer.byteLength(q.excerpt, 'utf8')}`);
      if (expectEllipsis) assert.equal(q.excerpt.endsWith('…'), true, `truncated question must end with ellipsis: ${q.excerpt}`);
      assert.equal(q.excerpt.includes('\ufffd'), false, 'excerpt must not contain replacement char U+FFFD');
      assert.equal(/\p{Cs}/u.test(q.excerpt), false, 'excerpt must not split surrogate pair');
    }
    assert.equal(sentRec.open_questions.some((q) => q.question === uid(690) || q.question === uid(692)), false);
    return { dText, dTextBytes, sentRec, openQuestionEventIds };
  }

  // a) 50-question cap: 55 multibyte 'ä🚀'-style questions with max D1 record stay under 48000 bytes for 50 entries
  await withTempWorkspace(async (ws) => {
    const { sentRec, openQuestionEventIds } = await runScenario(ws, (tag) => `${tag}` + '"ä🚀\\'.repeat(80));
    assert.equal(sentRec.open_questions.length, 50, `50-question cap must keep 50 entries, got ${sentRec.open_questions.length}`);
    assert.equal(sentRec.more_questions, 5, 'remaining 5 questions must be counted in more_questions');
    assert.deepEqual(
      sentRec.open_questions.map((q) => q.question),
      openQuestionEventIds.slice(0, 50),
      'questions must keep arrival order (first 50 ids)',
    );
  });

  // b) 48000-byte cap: JSON-escape-heavy bodies with emoji run at the 300-byte boundary exceed 48000 bytes with 50 entries
  await withTempWorkspace(async (ws) => {
    // 4B tag + 280B ('"\\' * 140) + 12B (3 * '🚀') + 3B ('…') = 299B; cut falls inside the emoji run
    const sampleExcerpt = `Q01:${'"\\'.repeat(140)}${'🚀'.repeat(3)}…`;
    assert.equal(Buffer.byteLength(sampleExcerpt, 'utf8'), 299);
    const d1JsonBytes = Buffer.byteLength(JSON.stringify(maxRec), 'utf8');
    const oneEntryBytes = Buffer.byteLength(JSON.stringify({ question: uid(601), excerpt: sampleExcerpt }), 'utf8');
    const projected50Bytes = d1JsonBytes + 50 * (oneEntryBytes + 1);
    assert.equal(
      projected50Bytes > 48000,
      true,
      `fixture must exceed 48000B with 50 entries (d1=${d1JsonBytes}B, entry=${oneEntryBytes}B, projected=${projected50Bytes}B)`,
    );

    const { dTextBytes, sentRec, openQuestionEventIds } = await runScenario(
      ws,
      (tag) => `${tag}` + '"\\'.repeat(140) + '🚀'.repeat(10),
    );
    const kept = sentRec.open_questions.length;
    assert.equal(kept > 0 && kept < 50, true, `byte cap must drop questions from back below 50, got ${kept}`);
    assert.equal(
      kept + sentRec.more_questions,
      55,
      'kept + more_questions must equal total unanswered questions of this role (55)',
    );
    assert.deepEqual(
      sentRec.open_questions.map((q) => q.question),
      openQuestionEventIds.slice(0, kept),
      'questions must keep arrival order and drop from the back',
    );
    for (const q of sentRec.open_questions) {
      assert.equal(q.excerpt.includes('🚀'), true, 'cut must fall inside the emoji run');
    }
    const maxKeptEntryBytes = Math.max(...sentRec.open_questions.map((q) => Buffer.byteLength(JSON.stringify(q), 'utf8')));
    assert.equal(
      48000 - dTextBytes < maxKeptEntryBytes + 8,
      true,
      `must not over-drop: 48000 - ${dTextBytes} = ${48000 - dTextBytes} >= ${maxKeptEntryBytes} + 8`,
    );
  });

  // c) Grapheme-cluster boundaries across the 297-byte cut and exact 300-byte boundary
  await withTempWorkspace(async (ws) => {
    const fill = (n) => 'a'.repeat(n);
    const tail = 'z'.repeat(20);
    const family = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}';
    const eAcute = 'e\u{0301}';
    const flag = '\u{1F1E9}\u{1F1EA}';
    const chars = [
      [family, 25],
      [eAcute, 3],
      [flag, 8],
    ];
    for (const [ch, bytes] of chars) assert.equal(Buffer.byteLength(ch, 'utf8'), bytes);
    const variants = [];
    for (const [ch, bytes] of chars) {
      variants.push(
        {
          body: (tag) => `${tag}${fill(293 - bytes)}${ch}${tail}`,
          expected: (tag) => `${tag}${fill(293 - bytes)}${ch}…`,
        },
        {
          body: (tag) => `${tag}${fill(294 - bytes)}${ch}${tail}`,
          expected: (tag) => `${tag}${fill(294 - bytes)}…`,
        },
      );
    }
    variants.push({
      body: (tag) => `${tag}${fill(296 - 25)}${family}`,
      expected: (tag) => `${tag}${fill(296 - 25)}${family}`,
    });
    assert.equal(Buffer.byteLength(variants.at(-1).body('Q07:'), 'utf8'), 300);

    const { sentRec, openQuestionEventIds } = await runScenario(
      ws,
      (tag, i) => variants[(i - 1) % variants.length].body(tag),
      { expectEllipsis: false },
    );
    const seen = new Set();
    for (const q of sentRec.open_questions) {
      const i = openQuestionEventIds.indexOf(q.question) + 1;
      assert.ok(i >= 1, `unexpected question id ${q.question}`);
      const tag = `Q${String(i).padStart(2, '0')}:`;
      const idx = (i - 1) % variants.length;
      assert.equal(q.excerpt, variants[idx].expected(tag));
      seen.add(idx);
    }
    assert.equal(seen.size, variants.length, 'every grapheme boundary variant must occur among kept questions');
  });
});

// ===========================================================================
// S3: Start rejected (H1, D1, R3-01)
// ===========================================================================

test('handoff S3a: D1 invalid files and keys exit 2 with invalid handoff record, zero writes, zero HTTP', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const { routes, mainStateDir, projFile, seat, mainId, toId, clock } = await setupActiveProject(ws);
    const baseRaw = await fsp.readFile(projFile);
    const baseHash = await hashStateDir(mainStateDir);

    const cases = [
      ['non-object array', JSON.stringify(['a']), null],
      ['non-object null', 'null', null],
      ['malformed JSON', '{bad', null],
      ['invalid UTF-8 bytes (M-utf8-lenient)', Buffer.concat([
        Buffer.from('{"task":"ok', 'utf8'), Buffer.from([0xff, 0xfe]),
        Buffer.from('","status":"s","work_state_ref":"a","evidence_ref":"n","next_step":"x"}', 'utf8'),
      ]), null],
      ['missing task', (() => { const r = makeValidRecord(); delete r.task; return r; })(), 'task'],
      ['unknown extra key', makeValidRecord({ extra_field: 'nope' }), 'extra_field'],
      ['non-string status', makeValidRecord({ status: 42 }), 'status'],
      ['empty after trim task', makeValidRecord({ task: '   ' }), 'task'],
      ['empty after trim status', makeValidRecord({ status: ' \n ' }), 'status'],
      ['task > 1000 ASCII bytes', makeValidRecord({ task: 'a'.repeat(1001) }), 'task'],
      ['status > 8000 ASCII bytes', makeValidRecord({ status: 's'.repeat(8001) }), 'status'],
      ['task > 1000 UTF-8 bytes multibyte (M-size-chars)', makeValidRecord({ task: 'ä'.repeat(501) }), 'task'],
      ['status > 8000 UTF-8 bytes multibyte (M-size-chars)', makeValidRecord({ status: 'ä'.repeat(4001) }), 'status'],
      ['NUL control char in task', makeValidRecord({ task: 'bad\u0000val' }), 'task'],
      ['newline forbidden in task', makeValidRecord({ task: 'line1\nline2' }), 'task'],
      ['tab forbidden in status', makeValidRecord({ status: 'bad\tval' }), 'status'],
      ['CR forbidden in status', makeValidRecord({ status: 'bad\rval' }), 'status'],
      ['DEL U+007F in evidence_ref', makeValidRecord({ evidence_ref: 'bad\u007fval' }), 'evidence_ref'],
      ['C1 control U+0085 in work_state_ref', makeValidRecord({ work_state_ref: 'bad\u0085val' }), 'work_state_ref'],
      ['U+2028 in next_step', makeValidRecord({ next_step: 'bad\u2028val' }), 'next_step'],
      ['U+2029 in status', makeValidRecord({ status: 'bad\u2029val' }), 'status'],
      ['lone surrogate in task', '{"task":"bad\\ud800val","status":"ok","work_state_ref":"a","evidence_ref":"n","next_step":"x"}', 'task'],
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const [label, payload, badKey] = cases[i];
      const recFile = await writeRecordFile(ws.workDir, `bad-${i}.json`, payload);
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 + i });
      const argv = ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', `handoff-${seat.roleId.slice(0, 8).toLowerCase()}-0000beef`];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.USAGE, `${label}: expected exit 2, got ${code}: ${JSON.stringify(e.err)}`);
      const errText = e.err.join('\n');
      const expected = badKey ? `invalid handoff record: ${badKey}` : 'invalid handoff record';
      assert.equal(errText.includes(expected), true, `${label}: stderr must include "${expected}", got: ${errText}`);
      assert.equal(errText.includes('\ufffd'), false, `${label}: stderr must not contain U+FFFD`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 HTTP calls, got ${JSON.stringify(e.calls)}`);
      assert.deepEqual(await fsp.readFile(projFile), baseRaw, `${label}: project file must be byte-identical`);
      assert.deepEqual(await hashStateDir(mainStateDir), baseHash, `${label}: state dir must be unchanged`);
    }
  });
});

test('handoff S3b: D1 exact UTF-8 multibyte limits and newline in status are accepted', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const { routes, seat, mainId, toId, clock } = await setupActiveProject(ws);
    const exact1000 = 'ä'.repeat(500);
    const exact1000b = '€'.repeat(333) + 'a';
    const exact8000 = 'ä'.repeat(3999) + '\n' + 'a';
    assert.equal(Buffer.byteLength(exact1000, 'utf8'), 1000);
    assert.equal(Buffer.byteLength(exact1000b, 'utf8'), 1000);
    assert.equal(Buffer.byteLength(exact8000, 'utf8'), 8000);
    const recFile = await writeRecordFile(ws.workDir, 'exact.json', {
      task: exact1000,
      status: exact8000,
      work_state_ref: exact1000b,
      evidence_ref: exact1000,
      next_step: exact1000b,
    });
    const kw = await writeHandoffRequest({ stateDir: pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME), seat: seat.roleId });
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    const code = await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    assertStartOk(code, e.err);
    assert.equal(e.gets().length, 1);
    assert.equal(e.posts().length, 1);
  });
});

test('handoff S3c: H1 precondition rejections before lock (NO_PROJECT, CLOSING, INVALID_STATE, HANDOFF_OPEN, --replace open, OCCUPIED incl. predecessors, UNKNOWN_HOST)', { timeout: CASE_MS }, async () => {
  const rec = makeValidRecord();

  // 1) NO_PROJECT (not main)
  await withTempWorkspace(async (ws) => {
    const { routes, mainStateDir, projFile, seat, toId, clock } = await setupActiveProject(ws);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', rec);
    const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);
    const hashBefore = await hashStateDir(mainStateDir);
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: uid(99) }, clock });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    const code = await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    assert.equal(code, EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^NO_PROJECT:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
    assert.deepEqual(await hashStateDir(mainStateDir), hashBefore);
  });

  // 2) CLOSING
  await withTempWorkspace(async (ws) => {
    const { routes, projFile, seat, mainId, toId, clock } = await setupActiveProject(ws);
    const p = await readJson(projFile);
    p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
    await writeJson(projFile, p);
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', rec);
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    const code = await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    assert.equal(code, EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^CLOSING:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 3) Seat not ACTIVE (RELEASING via team release)
  await withTempWorkspace(async (ws) => {
    const { routes, projFile, seat, mainId, toId, clock } = await setupActiveProject(ws);
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assert.equal(await runCli(['team', 'release', seat.name], eRel.deps), EXIT.OK, JSON.stringify(eRel.err));
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', rec);
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    const code = await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    assert.equal(code, EXIT.REJECTED);
    assert.match(e.err.join('\n'), /^INVALID_STATE:/m);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 4) HANDOFF_OPEN & --replace blocked while HANDOFF or HANDOFF_DATA is open (M-replace-open)
  await withTempWorkspace(async (ws) => {
    const { routes, projFile, seat, mainId, toId, to2Id, clock } = await setupActiveProject(ws);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', rec);
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e1.deps);
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e1.deps), e1.err);
    const offer1 = extractBodyText(e1.posts()[0].body.text);
    const rawOffer = await fsp.readFile(projFile);

    // Without --replace -> HANDOFF_OPEN
    const e2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', to2Id, '--file', recFile, '--passcode', kw], e2.deps), EXIT.REJECTED);
    assert.match(e2.err.join('\n'), /^HANDOFF_OPEN:/m);
    assert.equal(e2.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawOffer);

    // With --replace while HANDOFF still open -> HANDOFF_OPEN
    const e3 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', to2Id, '--file', recFile, '--replace', '--passcode', kw], e3.deps), EXIT.REJECTED);
    assert.match(e3.err.join('\n'), /^HANDOFF_OPEN:/m);
    assert.equal(e3.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawOffer);

    // Move to RECORD with open HANDOFF_DATA -> --replace still blocked
    await deliverText(
      ws.mainHome, ws.workDir, mainId,
      buildReply({ typ: 'ACK', ref: offer1.hdr.eventId, from: toId, target: mainId }),
      { routes, clock, uuidStart: 520 },
    );
    const rawRecord = await fsp.readFile(projFile);
    const e4 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', to2Id, '--file', recFile, '--replace', '--passcode', kw], e4.deps), EXIT.REJECTED);
    assert.match(e4.err.join('\n'), /^HANDOFF_OPEN:/m);
    assert.equal(e4.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawRecord);
  });

  // 5) OCCUPIED: main, current holder, occupied in another project; and UNKNOWN_HOST (M-get-early)
  await withTempWorkspace(async (ws) => {
    const occupiedId = uid(50);
    const noHostId = uid(51);
    const { routes, mainStateDir, projFile, seat, mainId, childId, clock } = await setupActiveProject(ws, {
      extraSessions: [
        { id: occupiedId, title: 'BusyPeer', computerId: COMP_SUCC },
        { id: noHostId, title: 'NoHost', missingHost: true },
      ],
    });
    // Add another active project whose main is occupiedId
    const rivalPid = uid(555);
    await writeJson(path.join(mainStateDir, 'projects', `${rivalPid}.json`), {
      formatVersion: FORMAT_VERSION, projectId: rivalPid, name: 'Rival', status: 'ACTIVE',
      stateHost: COMP_MAIN, stateDirId: (await readJson(path.join(mainStateDir, 'format.json'))).stateDirId,
      main: { roleId: uid(556), sessionId: occupiedId }, slots: [], questions: [], ledger: {},
    });
    const kw = await writeHandoffRequest({ stateDir: mainStateDir, projectId: path.basename(projFile, '.json'), seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', rec);

    for (const [label, target] of [['main', mainId], ['current holder', childId], ['occupied', occupiedId]]) {
      const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
      assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', target, '--file', recFile, '--passcode', kw], e.deps);
      const code = await runCli(['handoff', 'start', seat.name, '--to', target, '--file', recFile, '--passcode', kw], e.deps);
      assert.equal(code, EXIT.REJECTED, `${label}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^OCCUPIED:/m, `${label}: expected OCCUPIED`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 GET and 0 POST (M-get-early)`);
      assert.deepEqual(await fsp.readFile(projFile), rawBefore, `${label}: project file must be byte-identical`);
    }

    // UNKNOWN_HOST: exactly 1 GET, 0 POST
    const eHost = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    const codeHost = await runCli(['handoff', 'start', seat.name, '--to', noHostId, '--file', recFile, '--passcode', kw], eHost.deps);
    assert.equal(codeHost, EXIT.REJECTED);
    assert.match(eHost.err.join('\n'), /^UNKNOWN_HOST:/m);
    assert.equal(eHost.gets().length, 1);
    assert.equal(eHost.gets()[0].path, sessPath(noHostId));
    assert.equal(eHost.posts().length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });

  // 6) OCCUPIED: --to is in slot.predecessors (reached via real switch from childId -> toId, then try back to childId)
  await withTempWorkspace(async (ws) => {
    const { routes, projFile, seat, mainId, childId, toId, clock } = await setupActiveProject(ws);
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', rec);
    const kw1 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw1], eStart.deps), eStart.err);
    const offerPost = eStart.posts()[0].body.text;
    const rOffer = await deliverText(ws.succHome, ws.workDir, toId, offerPost, { routes, clock, uuidStart: 610 });
    assert.equal(rOffer.code, EXIT.OK, JSON.stringify(rOffer.err));
    const rAck1 = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, { routes, clock, uuidStart: 620 });
    assert.equal(rAck1.code, EXIT.OK, JSON.stringify(rAck1.err));
    const dataPost = rAck1.posts().find((p) => p.path === msgsPath(toId)).body.text;
    const rData = await deliverText(ws.succHome, ws.workDir, toId, dataPost, { routes, clock, uuidStart: 630 });
    assert.equal(rData.code, EXIT.OK, JSON.stringify(rData.err));
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, { routes, clock, uuidStart: 640 });
    const hId = (await readJson(projFile)).handoffs[0].handoffId;

    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: toId }, clock, uuidStart: 650 });
    assertStartOk(await runCli(['handoff', 'confirm', hId.slice(0, 8)], eConf.deps), eConf.err);
    const okPost = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;
    const rSwitch = await deliverText(ws.mainHome, ws.workDir, mainId, okPost, { routes, clock, uuidStart: 660 });
    assert.equal(rSwitch.code, EXIT.OK, JSON.stringify(rSwitch.err));

    const switchedProj = await readJson(projFile);
    assert.equal(switchedProj.slots[0].sessionId, toId);
    assert.deepEqual(switchedProj.slots[0].predecessors, [childId]);
    const kw2 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const rawBefore = await fsp.readFile(projFile);

    // Attempt handoff back to predecessor childId -> OCCUPIED, 0 GET, 0 POST
    const eBack = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 670 });
    const codeBack = await runCli(['handoff', 'start', seat.name, '--to', childId, '--file', recFile, '--passcode', kw2], eBack.deps);
    assert.equal(codeBack, EXIT.REJECTED);
    assert.match(eBack.err.join('\n'), /^OCCUPIED:/m);
    assert.equal(eBack.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});

test('handoff S3d: H1 re-checks under the project lock via breakpoint reject stale pre-checks with 0 POST and byte-identical project (M-nolock-recheck)', { skip: !OS_LOCK && 'needs an OS lock', timeout: CASE_MS }, async () => {
  const scenarios = [
    {
      label: 'project becomes closing between pre-check and lock',
      code: 'CLOSING',
      mutate: async ({ projFile, mainId, clock }) => {
        const p = await readJson(projFile);
        p.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(clock.t).toISOString() };
        await writeJson(projFile, p);
      },
    },
    {
      label: 'seat leaves ACTIVE between pre-check and lock',
      code: 'INVALID_STATE',
      mutate: async ({ projFile }) => {
        const p = await readJson(projFile);
        p.slots[0].state = 'RELEASING';
        await writeJson(projFile, p);
      },
    },
    {
      label: 'concurrent OFFER handoff appears between pre-check and lock',
      code: 'HANDOFF_OPEN',
      mutate: async ({ projFile, seat, childId, to2Id, clock }) => {
        const p = await readJson(projFile);
        p.handoffs = [{
          handoffId: uid(777), seq: 1, roleId: seat.roleId, from: childId, to: to2Id, toHost: COMP_SUCC2,
          until: new Date(clock.t + 50 * MIN).toISOString(), record: makeValidRecord(),
          openAtStart: [], beforeStart: [], state: 'OFFER', reason: null,
          createdAt: new Date(clock.t).toISOString(), switchedAt: null,
        }];
        await writeJson(projFile, p);
      },
    },
    {
      label: 'target becomes occupied in rival project between pre-check and lock',
      code: 'OCCUPIED',
      mutate: async ({ mainStateDir, toId }) => {
        const fmt = await readJson(path.join(mainStateDir, 'format.json'));
        const rivalPid = uid(778);
        await writeJson(path.join(mainStateDir, 'projects', `${rivalPid}.json`), {
          formatVersion: FORMAT_VERSION, projectId: rivalPid, name: 'RivalRace', status: 'ACTIVE',
          stateHost: COMP_MAIN, stateDirId: fmt.stateDirId,
          main: { roleId: uid(779), sessionId: toId }, slots: [], questions: [], ledger: {},
        });
      },
    },
  ];

  for (const sc of scenarios) {
    await withTempWorkspace(async (ws) => {
      const ctx = await setupActiveProject(ws);
      const { routes, mainStateDir, projFile, seat, mainId, toId, clock } = ctx;
      const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
      const locksPath = path.join(mainStateDir, 'locks');
      let fired = false;
      let rawAfterMutate = null;

      const kw = await writeHandoffRequest({ stateDir: mainStateDir, seat: seat.roleId });
      const e = makeEnv(ws.mainHome, {
        routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 700,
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
      const argv = ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw];
      assertStateInTemp(ws.mainHome, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(fired, true, `${sc.label}: lock breakpoint did not fire (handoff start must acquire OS lock)`);
      assert.equal(code, EXIT.REJECTED, `${sc.label}: expected exit 7, got ${code}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), new RegExp(`^${sc.code}:`, 'm'), `${sc.label}: expected ${sc.code}`);
      assert.equal(e.posts().length, 0, `${sc.label}: must send 0 POST`);
      assert.deepEqual(await fsp.readFile(projFile), rawAfterMutate, `${sc.label}: project file must stay byte-identical after lock mutation`);
    });
  }
});

test('handoff S3e: R3-01(k) due handoff exists and D1 is invalid -> exit 2, project file byte-identical, zero HTTP (M-deadline-first)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, toId, to2Id } = await setupActiveProject(ws, { clock });
    const validRec = await writeRecordFile(ws.workDir, 'valid.json', makeValidRecord());
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', validRec, '--passcode', kw], e1.deps), e1.err);

    // Advance past until (50 min) while HANDOFF is still open
    clock.t = T0 + 55 * MIN;
    const rawBefore = await fsp.readFile(projFile);
    const badRec = await writeRecordFile(ws.workDir, 'bad.json', makeValidRecord({ task: '   ' }));

    const e2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    const argv = ['handoff', 'start', seat.name, '--to', to2Id, '--file', badRec, '--passcode', kw];
    assertStateInTemp(ws.mainHome, argv, e2.deps);
    const code = await runCli(argv, e2.deps);
    assert.equal(code, EXIT.USAGE, `expected exit 2, got ${code}: ${JSON.stringify(e2.err)}`);
    assert.equal(e2.err.join('\n').includes('invalid handoff record: task'), true, `unexpected stderr: ${e2.err.join('\n')}`);
    assert.equal(e2.calls.length, 0, 'invalid D1 must perform 0 HTTP');
    assert.deepEqual(await fsp.readFile(projFile), rawBefore, 'due handoff must NOT be touched when D1 is invalid (R3-01)');
  });
});

test('handoff S3f: R3-01(l) due handoff exists, D1 valid, rejected later (OCCUPIED) -> due handoff ends DISCARDED(DEADLINE)/FAILED(DEADLINE), no new handoff, handoffSeq unchanged, zero HTTP (M-reject-writes)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const validRec = await writeRecordFile(ws.workDir, 'valid.json', makeValidRecord());
    const kw1 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', validRec, '--passcode', kw1], e1.deps), e1.err);
    const offerEvId = extractBodyText(e1.posts()[0].body.text).hdr.eventId;

    // Advance past until (50 min) while HANDOFF is still open
    clock.t = T0 + 55 * MIN;
    const kw2 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
    const argv = ['handoff', 'start', seat.name, '--to', mainId, '--file', validRec, '--passcode', kw2];
    assertStateInTemp(ws.mainHome, argv, e2.deps);
    const code = await runCli(argv, e2.deps);
    assert.equal(code, EXIT.REJECTED, `expected exit 7, got ${code}: ${JSON.stringify(e2.err)}`);
    assert.match(e2.err.join('\n'), /^OCCUPIED:/m);
    assert.equal(e2.calls.length, 0, 'must send 0 GET and 0 POST');

    const after = await readJson(projFile);
    assert.equal(after.handoffs.length, 1, 'must not create a new handoff entry');
    assert.equal(after.handoffs[0].state, 'DISCARDED');
    assert.equal(after.handoffs[0].reason, 'DEADLINE');
    assert.equal(after.slots[0].handoffSeq, 1, 'slot.handoffSeq must remain unchanged');
    const offerEv = after.slots[0].events.find((ev) => ev.eventId === offerEvId);
    assert.equal(offerEv.endState, 'FAILED(DEADLINE)');
  });
});

// ===========================================================================
// S8: Double start (H1, H2, N1)
// ===========================================================================

test('handoff S8a: second start -> HANDOFF_OPEN; --replace after handoff events end sets first DISCARDED(REPLACED) with seq 2 despite open WORK; late HANDOFF_OK of first -> NACK HANDOFF_DISCARDED without switch', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    // Keep initial WORK open (confirmWork: false) to prove other open seat events do not block --replace
    const { routes, projFile, seat, mainId, childId, toId, to2Id } = await setupActiveProject(ws, { confirmWork: false, clock });
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());

    // Start handoff #1 to toId
    const kw1 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw1], e1.deps), e1.err);
    const offer1Post = e1.posts()[0].body.text;

    // Second start without --replace -> HANDOFF_OPEN
    const kw2 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eDup = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock });
    assert.equal(await runCli(['handoff', 'start', seat.name, '--to', to2Id, '--file', recFile, '--passcode', kw2], eDup.deps), EXIT.REJECTED);
    assert.match(eDup.err.join('\n'), /^HANDOFF_OPEN:/m);
    assert.equal(eDup.calls.length, 0);

    // Complete HANDOFF and HANDOFF_DATA delivery for handoff #1 so both events have end states
    const rS1Offer = await deliverText(ws.succHome, ws.workDir, toId, offer1Post, { routes, clock, uuidStart: 510 });
    assert.equal(rS1Offer.code, EXIT.OK, JSON.stringify(rS1Offer.err));
    const rMainAck1 = await deliverText(ws.mainHome, ws.workDir, mainId, rS1Offer.posts()[0].body.text, { routes, clock, uuidStart: 520 });
    assert.equal(rMainAck1.code, EXIT.OK, JSON.stringify(rMainAck1.err));
    const data1Post = rMainAck1.posts().find((p) => p.path === msgsPath(toId)).body.text;
    const rS1Data = await deliverText(ws.succHome, ws.workDir, toId, data1Post, { routes, clock, uuidStart: 530 });
    assert.equal(rS1Data.code, EXIT.OK, JSON.stringify(rS1Data.err));
    const rMainDataAck = await deliverText(ws.mainHome, ws.workDir, mainId, rS1Data.posts()[0].body.text, { routes, clock, uuidStart: 540 });
    assert.equal(rMainDataAck.code, EXIT.OK, JSON.stringify(rMainDataAck.err));

    const h1Id = (await readJson(projFile)).handoffs[0].handoffId;

    // Now --replace succeeds even though the seat still has an open WORK event
    const pBeforeReplace = await readJson(projFile);
    assert.equal(pBeforeReplace.slots[0].events.some((ev) => ev.typ === 'WORK' && !ev.endState), true);
    const kw3 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 560 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', to2Id, '--file', recFile, '--replace', '--passcode', kw3], e2.deps);
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', to2Id, '--file', recFile, '--replace', '--passcode', kw3], e2.deps), e2.err);

    const pAfterReplace = await readJson(projFile);
    assert.equal(pAfterReplace.slots[0].handoffSeq, 2);
    assert.equal(pAfterReplace.handoffs.length, 2);
    const h1 = pAfterReplace.handoffs.find((x) => x.handoffId === h1Id);
    const h2 = pAfterReplace.handoffs.find((x) => x.handoffId !== h1Id);
    assert.equal(h1.state, 'DISCARDED');
    assert.equal(h1.reason, 'REPLACED');
    assert.equal(h2.state, 'OFFER');
    assert.equal(h2.seq, 2);
    assert.equal(h2.to, to2Id);

    // Late confirm + HANDOFF_OK from toId for h1 -> NACK HANDOFF_DISCARDED, no switch
    const eLateConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: toId }, clock, uuidStart: 580 });
    assertStartOk(await runCli(['handoff', 'confirm', h1Id.slice(0, 8)], eLateConf.deps), eLateConf.err);
    const lateOkPost = eLateConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;
    const lateOkHdr = extractBodyText(lateOkPost).hdr;

    const rLate = await deliverText(ws.mainHome, ws.workDir, mainId, lateOkPost, { routes, clock, uuidStart: 590 });
    const nackPost = rLate.posts().find((p) => p.path === msgsPath(toId));
    assert.ok(nackPost, 'expected NACK reply to late HANDOFF_OK');
    const nack = extractBodyText(nackPost.body.text);
    assert.equal(nack.hdr.typ, 'NACK');
    assert.equal(nack.hdr.ref, lateOkHdr.eventId);
    assert.equal(nack.text.trim(), 'reason=HANDOFF_DISCARDED');

    const pFinal = await readJson(projFile);
    assert.equal(pFinal.slots[0].sessionId, childId, 'late HANDOFF_OK of replaced handoff must not switch');
  });
});

test('handoff S8b: same target session — late offer seq 1 after seq 2 gets NACK STALE, seq 2 stays confirmable and switches', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, proj, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());

    // 1) Handoff #1 (seq 1) to toId -> drive to RECORD ACK so both events end
    const kw1 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw1], e1.deps), e1.err);
    const offer1Post = e1.posts()[0].body.text;
    const rS1 = await deliverText(ws.succHome, ws.workDir, toId, offer1Post, { routes, clock, uuidStart: 510 });
    assert.equal(rS1.code, EXIT.OK);
    const rM1 = await deliverText(ws.mainHome, ws.workDir, mainId, rS1.posts()[0].body.text, { routes, clock, uuidStart: 520 });
    const data1Post = rM1.posts().find((p) => p.path === msgsPath(toId)).body.text;
    const rS2 = await deliverText(ws.succHome, ws.workDir, toId, data1Post, { routes, clock, uuidStart: 530 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rS2.posts()[0].body.text, { routes, clock, uuidStart: 540 });
    const h1 = (await readJson(projFile)).handoffs[0];

    // 2) Replace with handoff #2 (seq 2) to the SAME target toId
    const kw2 = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const e2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 560 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--replace', '--passcode', kw2], e2.deps), e2.err);
    const offer2Post = e2.posts()[0].body.text;
    const rS3 = await deliverText(ws.succHome, ws.workDir, toId, offer2Post, { routes, clock, uuidStart: 570 });
    assert.equal(rS3.code, EXIT.OK);
    const rM2 = await deliverText(ws.mainHome, ws.workDir, mainId, rS3.posts()[0].body.text, { routes, clock, uuidStart: 580 });
    const data2Post = rM2.posts().find((p) => p.path === msgsPath(toId)).body.text;
    const rS4 = await deliverText(ws.succHome, ws.workDir, toId, data2Post, { routes, clock, uuidStart: 590 });
    assert.equal(rS4.code, EXIT.OK);
    await deliverText(ws.mainHome, ws.workDir, mainId, rS4.posts()[0].body.text, { routes, clock, uuidStart: 600 });
    const h2 = (await readJson(projFile)).handoffs[1];
    assert.equal(h2.seq, 2);

    // 3) Late offer with seq=1 (unseen eventId) arrives at toId -> NACK STALE
    const lateOffer = buildMessage({
      typ: 'HANDOFF', eventId: uid(901), projectId: proj.projectId, from: mainId,
      target: toId, roleId: seat.roleId, name: proj.name,
      text: `project=${proj.name} mainHost=${COMP_MAIN} until=${h1.until} handoff=${h1.handoffId} seq=1`,
    });
    const rLateOffer = await deliverText(ws.succHome, ws.workDir, toId, lateOffer.body, { routes, clock, uuidStart: 610 });
    const lateReply = extractBodyText(rLateOffer.posts().find((p) => p.path === msgsPath(mainId)).body.text);
    assert.equal(lateReply.hdr.typ, 'NACK');
    assert.equal(lateReply.text.trim(), 'reason=STALE');

    // 4) seq=2 stays confirmable and completes the switch
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_SESSION_ID: toId }, clock, uuidStart: 620 });
    assertStartOk(await runCli(['handoff', 'confirm', h2.handoffId.slice(0, 8)], eConf.deps), eConf.err);
    const okPost = eConf.posts().find((p) => p.path === msgsPath(mainId)).body.text;
    const rSwitch = await deliverText(ws.mainHome, ws.workDir, mainId, okPost, { routes, clock, uuidStart: 630 });
    assert.equal(rSwitch.code, EXIT.OK, JSON.stringify(rSwitch.err));
    const ackSwitch = rSwitch.posts().find((p) => p.path === msgsPath(toId)).body.text;
    const rMember = await deliverText(ws.succHome, ws.workDir, toId, ackSwitch, { routes, clock, uuidStart: 640 });
    assert.equal(rMember.code, EXIT.OK, JSON.stringify(rMember.err));

    const pFinal = await readJson(projFile);
    assert.equal(pFinal.slots[0].sessionId, toId);
    assert.equal(pFinal.handoffs[1].state, 'SWITCHED');
    const succSess = await readJson(path.join(ws.succHome, STATE_DIR_NAME, 'sessions', `${toId}.json`));
    assert.equal(succSess.membership?.handoffId, h2.handoffId);
  });
});

// ===========================================================================
// S11: Rejection on main (H3)
// ===========================================================================

test('handoff S11a: NACK UNKNOWN_TYPE sets DISCARDED(UNKNOWN_TYPE) with exact hint line, NACK OCCUPIED and NACK on HANDOFF_DATA set DISCARDED(<reason>), 0 new POST after DISCARDED (M-unknown-hint)', { timeout: CASE_MS }, async () => {
  // 1) NACK UNKNOWN_TYPE on HANDOFF -> DISCARDED(UNKNOWN_TYPE) + exact hint line; late ACK afterwards -> 0 POST
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err);
    const offerEvId = extractBodyText(eStart.posts()[0].body.text).hdr.eventId;

    const nackUnknown = buildReply({ typ: 'NACK', ref: offerEvId, from: toId, target: mainId, reason: 'UNKNOWN_TYPE' });
    const r = await deliverText(ws.mainHome, ws.workDir, mainId, nackUnknown, { routes, clock, uuidStart: 510 });
    assert.equal(r.posts().length, 0);
    const outAll = r.out.join('\n');
    const expectedHint = "The successor's router does not know HANDOFF; run `droid plugin update` on its machine and start again.";
    assert.equal(outAll.includes(expectedHint), true, `missing exact UNKNOWN_TYPE hint line (M-unknown-hint):\n${outAll}`);
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'UNKNOWN_TYPE');

    // Late ACK after DISCARDED -> 0 new POST, stays DISCARDED(UNKNOWN_TYPE)
    const lateAck = buildReply({ typ: 'ACK', ref: offerEvId, from: toId, target: mainId });
    const rLate = await deliverText(ws.mainHome, ws.workDir, mainId, lateAck, { routes, clock, uuidStart: 520 });
    assert.equal(rLate.posts().length, 0, 'no new POST allowed after DISCARDED');
    const pLate = await readJson(projFile);
    assert.equal(pLate.handoffs[0].state, 'DISCARDED');
    assert.equal(pLate.handoffs[0].reason, 'UNKNOWN_TYPE');
  });

  // 2) NACK OCCUPIED on HANDOFF -> DISCARDED(OCCUPIED), 0 POST
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err);
    const offerEvId = extractBodyText(eStart.posts()[0].body.text).hdr.eventId;

    const nackBusy = buildReply({ typ: 'NACK', ref: offerEvId, from: toId, target: mainId, reason: 'OCCUPIED', projectName: 'Other' });
    const r = await deliverText(ws.mainHome, ws.workDir, mainId, nackBusy, { routes, clock, uuidStart: 510 });
    assert.equal(r.posts().length, 0);
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'OCCUPIED');
  });

  // 3) NACK on HANDOFF_DATA -> DISCARDED(<reason>), 0 POST afterwards
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err);
    const offerEvId = extractBodyText(eStart.posts()[0].body.text).hdr.eventId;

    const rAck = await deliverText(
      ws.mainHome, ws.workDir, mainId,
      buildReply({ typ: 'ACK', ref: offerEvId, from: toId, target: mainId }),
      { routes, clock, uuidStart: 510 },
    );
    const dataEvId = extractBodyText(rAck.posts().find((p) => p.path === msgsPath(toId)).body.text).hdr.eventId;

    const nackData = buildReply({ typ: 'NACK', ref: dataEvId, from: toId, target: mainId, reason: 'UNASSIGNED' });
    const rNack = await deliverText(ws.mainHome, ws.workDir, mainId, nackData, { routes, clock, uuidStart: 520 });
    assert.equal(rNack.posts().length, 0);
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'UNASSIGNED');

    // Late ACK on HANDOFF_DATA -> 0 POST
    const rLate = await deliverText(
      ws.mainHome, ws.workDir, mainId,
      buildReply({ typ: 'ACK', ref: dataEvId, from: toId, target: mainId }),
      { routes, clock, uuidStart: 530 },
    );
    assert.equal(rLate.posts().length, 0);
  });
});

test('handoff S11b: FAILED(TARGET_GONE) sets DISCARDED(DELIVERY) with 0 new POST; PROVEN_IN_HISTORY and UNVERIFIABLE keep phase and late ACK before until sends HANDOFF_DATA (M-delivery-any)', { timeout: CASE_MS }, async () => {
  // 1) 3x HTTP 404 on HANDOFF -> FAILED(TARGET_GONE) -> DISCARDED(DELIVERY), 0 POST on late ACK
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, projFile, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
    const routes404 = {
      ...routes,
      [`POST ${msgsPath(toId)}`]: { status: 404, json: { error: 'gone' } },
      'POST /api/v0/droid/execute': { status: 404, json: { error: 'gone' } },
    };
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes: routes404, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err);
    const offerEvId = (await readJson(projFile)).slots[0].events.find((ev) => ev.typ === 'HANDOFF').eventId;

    // Retries 2 and 3 before until (T0 + 50 min)
    clock.t = T0 + 11 * MIN;
    await runCli(['tick'], makeEnv(ws.mainHome, { routes: routes404, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 510 }).deps);
    clock.t = T0 + 22 * MIN;
    await runCli(['tick'], makeEnv(ws.mainHome, { routes: routes404, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 }).deps);

    const pAfter = await readJson(projFile);
    const offerEv = pAfter.slots[0].events.find((ev) => ev.eventId === offerEvId);
    assert.equal(offerEv.endState, 'FAILED(TARGET_GONE)');
    assert.equal(pAfter.handoffs[0].state, 'DISCARDED');
    assert.equal(pAfter.handoffs[0].reason, 'DELIVERY');

    // Late ACK before until -> 0 new POST, stays DISCARDED(DELIVERY)
    const rLate = await deliverText(
      ws.mainHome, ws.workDir, mainId,
      buildReply({ typ: 'ACK', ref: offerEvId, from: toId, target: mainId }),
      { routes, clock, uuidStart: 530 },
    );
    assert.equal(rLate.posts().length, 0);
    assert.equal((await readJson(projFile)).handoffs[0].state, 'DISCARDED');
  });

  // 2) PROVEN_IN_HISTORY and UNVERIFIABLE keep OFFER, late ACK before until sends HANDOFF_DATA (M-delivery-any)
  for (const historyFound of [true, false]) {
    await withTempWorkspace(async (ws) => {
      const clock = { t: T0 };
      const { routes, projFile, seat, mainId, toId } = await setupActiveProject(ws, { clock });
      const recFile = await writeRecordFile(ws.workDir, 'rec.json', makeValidRecord());
      const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
      const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
      assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err);
      const offerPost = eStart.posts()[0].body.text;
      const offerHdr = extractBodyText(offerPost).hdr;

      // Shorten event deadlineAt before until so history check triggers at T0 + 25 min (still < until = T0 + 50 min)
      const pMod = await readJson(projFile);
      const offerEv = pMod.slots[0].events.find((ev) => ev.eventId === offerHdr.eventId);
      offerEv.deadlineAt = new Date(T0 + 20 * MIN).toISOString();
      await writeJson(projFile, pMod);

      const routesHist = {
        ...routes,
        [`GET ${msgsPath(toId)}`]: {
          status: 200,
          json: { messages: historyFound ? [{ role: 'user', text: offerPost }] : [] },
        },
      };
      clock.t = T0 + 25 * MIN;
      const eTick = makeEnv(ws.mainHome, { routes: routesHist, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 520 });
      assertStateInTemp(ws.mainHome, ['tick'], eTick.deps);
      await runCli(['tick'], eTick.deps);

      const pMid = await readJson(projFile);
      const midEv = pMid.slots[0].events.find((ev) => ev.eventId === offerHdr.eventId);
      assert.equal(midEv.endState, historyFound ? 'PROVEN_IN_HISTORY' : 'UNVERIFIABLE');
      assert.equal(
        pMid.handoffs[0].state,
        'OFFER',
        `historyFound=${historyFound}: ${midEv.endState} must NOT discard handoff as DELIVERY (M-delivery-any)`,
      );

      // Late ACK before until (T0 + 30 min < T0 + 50 min) -> transitions to RECORD and sends HANDOFF_DATA
      clock.t = T0 + 30 * MIN;
      const rLateAck = await deliverText(
        ws.mainHome, ws.workDir, mainId,
        buildReply({ typ: 'ACK', ref: offerHdr.eventId, from: toId, target: mainId }),
        { routes, clock, uuidStart: 530 },
      );
      const dataPosts = rLateAck.posts().filter((p) => p.path === msgsPath(toId));
      assert.equal(dataPosts.length, 1, `historyFound=${historyFound}: late ACK before until must send HANDOFF_DATA`);
      assert.equal(extractBodyText(dataPosts[0].body.text).hdr.typ, 'HANDOFF_DATA');
      assert.equal((await readJson(projFile)).handoffs[0].state, 'RECORD');
    });
  }
});

// ===========================================================================
// S16: Redaction of FACTORY_API_KEY and fk-... tokens (D1, D2, U4)
// ===========================================================================

test('handoff S16a: FACTORY_API_KEY and fk-token in record and question text are redacted in HANDOFF_DATA and U4 ANSWER with len/sha over redacted text and raw secrets in 0 POSTs (M-redact-late)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const apiKey = ['test-api-secret', 'alpha', '998877'].join('-');
    const fkTok = ['f', 'k', '-', 'live', 'token', 'abc1234567890'].join('');
    const { routes, childHome, projFile, seat, mainId, childId, toId } = await setupActiveProject(ws, { clock });

    // Seed an open question from predecessor containing BOTH apiKey and fkTok
    const qText = `Question holding key=${apiKey} and token=${fkTok} end`;
    const pWithQ = await readJson(projFile);
    const qEvId = uid(950);
    const qId = uid(951);
    pWithQ.questions.push({
      questionId: qId, eventId: qEvId, roleId: seat.roleId, childName: seat.name,
      sessionId: childId, text: qText, receivedAt: new Date(clock.t).toISOString(),
      ack: buildReply({ typ: 'ACK', ref: qEvId, from: mainId, target: childId }),
      answer: null,
    });
    await writeJson(projFile, pWithQ);

    const rec = makeValidRecord({
      task: `Do task with ${apiKey}`,
      status: `Current ${fkTok}\nLine2 ${apiKey}`,
      work_state_ref: `ref/${fkTok}`,
      evidence_ref: `proof/${apiKey}`,
      next_step: `next/${fkTok}`,
    });
    const recFile = await writeRecordFile(ws.workDir, 'secret-rec.json', rec);

    const allPosts = [];
    const envWithKey = { FACTORY_API_KEY: apiKey, FACTORY_SESSION_ID: mainId };
    const kw = await writeHandoffRequest({ stateDir: path.dirname(path.dirname(projFile)), seat: seat.roleId });
    const eStart = makeEnv(ws.mainHome, { routes, env: envWithKey, clock, uuidStart: 600 });
    assertStartOk(await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], eStart.deps), eStart.err);
    allPosts.push(...eStart.posts());
    const offerBody = eStart.posts()[0].body.text;

    const rOffer = await deliverText(ws.succHome, ws.workDir, toId, offerBody, { routes, clock, uuidStart: 610 });
    assert.equal(rOffer.code, EXIT.OK);
    const rAckOffer = await deliverText(ws.mainHome, ws.workDir, mainId, rOffer.posts()[0].body.text, {
      routes, clock, uuidStart: 620,
      extraDeps: { env: { FACTORY_API_KEY: apiKey, FACTORY_SESSION_ID: mainId } },
    });
    allPosts.push(...rAckOffer.posts());
    const dataPostBody = rAckOffer.posts().find((p) => p.path === msgsPath(toId)).body.text;
    const { hdr: dHdr, text: dText } = extractBodyText(dataPostBody);
    assert.equal(dHdr.typ, 'HANDOFF_DATA');

    // Verify len and sha match the REDACTED text
    assert.equal(dHdr.len, Buffer.byteLength(dText, 'utf8'), 'HANDOFF_DATA header len must match redacted UTF-8 bytes');
    assert.equal(
      dHdr.sha,
      createHash('sha256').update(dText, 'utf8').digest('hex').slice(0, 16),
      'HANDOFF_DATA header sha must match redacted text',
    );
    const sentRec = JSON.parse(dText.split('\n')[2]);
    assert.equal(sentRec.task.includes('[REDACTED]'), true);
    assert.equal(sentRec.status.includes('[REDACTED]'), true);
    assert.equal(sentRec.work_state_ref.includes('[REDACTED]'), true);
    assert.equal(sentRec.evidence_ref.includes('[REDACTED]'), true);
    assert.equal(sentRec.next_step.includes('[REDACTED]'), true);
    assert.equal(sentRec.open_questions[0].excerpt.includes('[REDACTED]'), true);
    assert.equal(Buffer.byteLength(sentRec.open_questions[0].excerpt, 'utf8') <= 300, true);

    // Complete switch so we also verify U4 redaction in ANSWER
    const rData = await deliverText(ws.succHome, ws.workDir, toId, dataPostBody, { routes, clock, uuidStart: 630 });
    await deliverText(ws.mainHome, ws.workDir, mainId, rData.posts()[0].body.text, {
      routes, clock, uuidStart: 640,
      extraDeps: { env: { FACTORY_API_KEY: apiKey, FACTORY_SESSION_ID: mainId } },
    });
    const hId = (await readJson(projFile)).handoffs[0].handoffId;
    const eConf = makeEnv(ws.succHome, { routes, env: { FACTORY_API_KEY: apiKey, FACTORY_SESSION_ID: toId }, clock, uuidStart: 650 });
    assertStartOk(await runCli(['handoff', 'confirm', hId.slice(0, 8)], eConf.deps), eConf.err);
    const rSw = await deliverText(ws.mainHome, ws.workDir, mainId, eConf.posts()[0].body.text, {
      routes, clock, uuidStart: 660,
      extraDeps: { env: { FACTORY_API_KEY: apiKey, FACTORY_SESSION_ID: mainId } },
    });
    allPosts.push(...rSw.posts());

    // Answer the predecessor's question -> goes to successor toId with redacted U4 question block
    const eAns = makeEnv(ws.mainHome, { routes, env: envWithKey, clock, uuidStart: 670 });
    await runCli(['answer', qId, '--source', 'user', `Reply ${apiKey} ${fkTok}`], eAns.deps);
    allPosts.push(...eAns.posts());
    const ansPost = eAns.posts().find((p) => p.path === msgsPath(toId));
    assert.ok(ansPost, 'expected ANSWER POST to successor');
    const { hdr: aHdr, text: aText } = extractBodyText(ansPost.body.text);
    assert.equal(aHdr.typ, 'ANSWER');
    assert.equal(aHdr.len, Buffer.byteLength(aText, 'utf8'));
    assert.equal(aHdr.sha, createHash('sha256').update(aText, 'utf8').digest('hex').slice(0, 16));
    assert.equal(aText.includes(`--- question from ${childId.slice(0, 8)} ---`), true);
    assert.equal(aText.includes('[REDACTED]'), true);

    // Raw secrets must NEVER appear in ANY POST body
    for (const p of allPosts) {
      const raw = JSON.stringify(p.body);
      assert.equal(raw.includes(apiKey), false, `raw FACTORY_API_KEY leaked in POST to ${p.path}`);
      assert.equal(raw.includes(fkTok), false, `raw fk-token leaked in POST to ${p.path}`);
    }
  });
});

test('handoff S16b: D1 size check runs AFTER redaction in both directions (long secret shrinking under 1000B accepted; short key expanding over 1000B rejected) (M-redact-late)', { timeout: CASE_MS }, async () => {
  // 1) Long secret (>1000B raw, <=1000B after redacting to [REDACTED]) -> ACCEPTED
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const longKey = ['longkey', 'x'.repeat(120)].join('-'); // 128 bytes -> [REDACTED] (10 bytes)
    const { routes, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const rawVal = `${'a'.repeat(950)} ${longKey}`;
    assert.equal(Buffer.byteLength(rawVal, 'utf8') > 1000, true);
    assert.equal(Buffer.byteLength(`${'a'.repeat(950)} [REDACTED]`, 'utf8') <= 1000, true);
    const recFile = await writeRecordFile(ws.workDir, 'shrink.json', makeValidRecord({ task: rawVal }));

    const kw = await writeHandoffRequest({ stateDir: pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME), seat: seat.roleId });
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_API_KEY: longKey, FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    const code = await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', kw], e.deps);
    assertStartOk(code, e.err);
  });

  // 2) Short key (<=1000B raw, >1000B after redacting to [REDACTED]) -> REJECTED exit 2 (M-redact-late)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const shortKey = 'z1z'; // 3 bytes -> [REDACTED] (10 bytes)
    const { routes, projFile, seat, mainId, toId } = await setupActiveProject(ws, { clock });
    const rawVal = `${'a'.repeat(995)} ${shortKey}`; // 999B raw, 1006B redacted
    assert.equal(Buffer.byteLength(rawVal, 'utf8') <= 1000, true);
    assert.equal(Buffer.byteLength(`${'a'.repeat(995)} [REDACTED]`, 'utf8') > 1000, true);
    const recFile = await writeRecordFile(ws.workDir, 'expand.json', makeValidRecord({ task: rawVal }));
    const rawBefore = await fsp.readFile(projFile);

    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_API_KEY: shortKey, FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600 });
    assertStateInTemp(ws.mainHome, ['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', `handoff-${seat.roleId.slice(0, 8).toLowerCase()}-0000beef`], e.deps);
    const code = await runCli(['handoff', 'start', seat.name, '--to', toId, '--file', recFile, '--passcode', `handoff-${seat.roleId.slice(0, 8).toLowerCase()}-0000beef`], e.deps);
    assert.equal(code, EXIT.USAGE, `expanded redacted value > 1000B must exit 2 (M-redact-late), got ${code}: ${JSON.stringify(e.err)}`);
    assert.equal(e.err.join('\n').includes('invalid handoff record: task'), true);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), rawBefore);
  });
});
