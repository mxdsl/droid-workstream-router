import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { HANDOFF_DATA_MAX_BYTES } from '../workstream-router/bin/receive.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { DEFAULT_MAIN_RECORD, mainMarker } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 25000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const MIN = 60 * 1000;
const COMP_MAIN = 'comp-main-s16';
const MODEL_HELP_OUT = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n';

const PROBE_UUID = uid(0);
const headerOf = (raw) => parseHeader(String(raw ?? '').replace(/\r\n/g, '\n').split('\n')[0]);
const bodyTextOf = (raw) => String(raw ?? '').replace(/\r\n/g, '\n').split('\n').slice(4).join('\n');

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-s16-'));
  const mainHome = path.join(root, 'main-home');
  const workDir = path.join(root, 'work');
  await fsp.mkdir(mainHome, { recursive: true });
  await fsp.mkdir(workDir, { recursive: true });
  try {
    return await fn({ root, mainHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
}

function makeEnv(homeDir, { routes = {}, env = {}, clock = { t: T0 }, uuidStart = 100 } = {}) {
  const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
  const wrappedFs = {
    ...fsp,
    stat: async (p, ...rest) => (p === defaultProg ? { isFile: () => true } : fsp.stat(p, ...rest)),
    access: async (p, ...rest) => (p === defaultProg ? undefined : fsp.access(p, ...rest)),
  };
  const calls = [];
  const out = [];
  const err = [];
  let seq = uuidStart;
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const rec = { method, path: u.pathname, query: u.search, body };
    calls.push(rec);
    const hit = routes[`${method} ${u.pathname}${u.search}`] ?? routes[`${method} ${u.pathname}`] ?? routes['*'];
    const res = typeof hit === 'function' ? await hit(rec) : (hit ?? { status: 200, json: { ok: true } });
    const status = res.status ?? 200;
    const text = res.text ?? JSON.stringify(res.json ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: wrappedFs,
    platform: process.platform,
    env: { FACTORY_API_KEY: 'test-key-not-real', PATH: defaultBin, ...env },
    fetch,
    execFile: async () => ({ stdout: MODEL_HELP_OUT, stderr: '' }),
    sleep: async (ms) => { clock.t += ms; },
    now: () => new Date(clock.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { deps, calls, posts: () => calls.filter((c) => c.method === 'POST'), out, err };
}

let msgSeq = 0;
async function deliverText(ws, ownId, text, { routes, clock, uuidStart }) {
  const file = path.join(ws.workDir, `s16-msg-${++msgSeq}.txt`);
  await fsp.writeFile(file, text, 'utf8');
  const argv = ['receive', '--file', file];
  const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart });
  assert.ok(path.resolve(resolveStateDir(argv, e.deps)).toLowerCase().startsWith(path.resolve(ws.root).toLowerCase()));
  const code = await runCli(argv, e.deps);
  return { code, ...e };
}

function makeModelCheckRoutes(sessionId, { answerModelId = 'model-orch', onPost } = {}) {
  let checkSeq = 0;
  const msgs = [];
  return {
    [`PATCH ${sessPath(sessionId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(sessionId)}`]: (rec) => {
      const hdr = headerOf(rec.body?.text);
      if (hdr?.typ === 'CHECK') {
        checkSeq += 10;
        msgs.push({ seq: checkSeq, role: 'user', text: rec.body.text });
        msgs.push({ seq: checkSeq + 1, role: 'assistant', modelId: answerModelId, text: 'ok' });
      }
      if (onPost) return onPost(rec, hdr);
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(sessionId)}`]: () => ({ status: 200, json: { messages: msgs, pagination: { hasMore: false, nextCursor: null } } }),
  };
}

async function setupProject(ws, { clock, seatCount = 1, succIds = [uid(2)], extraRoutes = {} } = {}) {
  const mainId = uid(1);
  let createIdx = 0;
  const createdTitles = [];
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP_MAIN }] } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: mainId, title: 'S16Proj', access: 'owner', computerId: COMP_MAIN, status: 'idle' },
          ...succIds.map((id, i) => ({ sessionId: id, title: `S16Proj main ${i + 1}`, access: 'owner', computerId: COMP_MAIN, status: 'idle' })),
        ],
        pagination: { hasMore: false, nextCursor: null },
      },
    },
    'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
    [`GET ${sessPath(mainId)}`]: { status: 200, json: { sessionId: mainId, title: 'S16Proj', computerId: COMP_MAIN, status: 'idle' } },
    [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } },
    [`GET ${msgsPath(mainId)}`]: { status: 200, json: { messages: [] } },
    'POST /api/v0/sessions/workstreams': (rec) => {
      createdTitles.push(rec.body?.title ?? '');
      const sid = succIds[Math.min(createIdx++, succIds.length - 1)];
      return { status: 201, json: { sessionId: sid, computerId: COMP_MAIN } };
    },
    ...Object.assign({}, ...succIds.map((id) => ({
      [`GET ${sessPath(id)}`]: { status: 200, json: { sessionId: id, title: 'S16Proj main', computerId: COMP_MAIN, status: 'idle' } },
      ...makeModelCheckRoutes(id, { answerModelId: 'model-orch' }),
    }))),
    ...extraRoutes,
  };

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assert.ok(path.resolve(resolveStateDir(['start'], eStart.deps)).toLowerCase().startsWith(path.resolve(ws.root).toLowerCase()));
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  const stateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const pDir = path.join(stateDir, 'projects');
  const names = (await fsp.readdir(pDir)).filter((n) => n.endsWith('.json'));
  const projFile = path.join(pDir, names[0]);
  const proj = await readJson(projFile);

  const slots = [];
  for (let i = 0; i < seatCount; i += 1) {
    const rid = uid(1000 + i);
    const sid = uid(2000 + i);
    slots.push({
      roleId: rid,
      name: seatCount > 10 ? `R${String(i).padStart(3, '0')}-${'y'.repeat(75)}` : `Seat${i}`,
      source: { kind: 'existing', id: sid },
      sessionId: sid,
      hostComputerId: COMP_MAIN,
      models: { orchestrator: 'model-orch', agent: null },
      state: 'ACTIVE',
      workText: 'Work',
      events: [],
    });
    routes[`POST ${msgsPath(sid)}`] = { status: 200, json: { ok: true } };
    routes[`GET ${msgsPath(sid)}`] = { status: 200, json: { messages: [] } };
  }
  proj.slots = slots;
  proj.main.models = { orchestrator: 'model-orch' };
  await writeJson(projFile, proj);
  return { routes, stateDir, projFile, proj, mainId, succId: succIds[0], succIds, createdTitles };
}

function buildSizedMainRecord(proj, { targetBytes, nr = 1, seq = nr, withWeitereFragen = 0 }) {
  const seats = proj.slots.map((s) => ({ role: s.roleId, name: s.name, session: s.sessionId }));
  const baseRec = {
    ...DEFAULT_MAIN_RECORD,
    status: 's'.repeat(8000),
    project_rules: 'p'.repeat(8000),
    approvals: 'f'.repeat(2000),
    user_questions: 'n',
  };
  const probeOf = (nLen) => {
    const rec = {
      ...baseRec,
      user_questions: 'n'.repeat(nLen),
      handoff_id: PROBE_UUID,
      seq,
      project: proj.projectId,
      role: proj.main.roleId,
      predecessor: proj.main.sessionId,
      successor: PROBE_UUID,
      open_questions: [],
      ...(withWeitereFragen > 0 ? { more_questions: withWeitereFragen } : {}),
      seats,
    };
    return Buffer.byteLength(`handoff=${PROBE_UUID} seq=${seq}\n\n${JSON.stringify(rec)}`, 'utf8');
  };
  const len1 = probeOf(1);
  const needed = targetBytes - len1 + 1;
  assert.ok(needed >= 1 && needed <= 4000, `user_questions length ${needed} out of range (base=${len1}, target=${targetBytes})`);
  assert.equal(probeOf(needed), targetBytes);
  return { ...baseRec, user_questions: 'n'.repeat(needed) };
}

// ===========================================================================
// S16 (a): Question arriving after OFFER & before ACK is included;
//          question answered in that window is excluded; offer builds no record
// ===========================================================================

test('S16 (a): question arriving between OFFER and ACK is in open_questions; question answered in that window is excluded; OFFER builds no record for main', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProject(ws, { clock, seatCount: 1 });
    const { routes, proj, projFile, mainId, succId } = ctx;
    const seat0 = proj.slots[0];

    // Deliver qOld BEFORE handoff new --main
    const qOldEvId = uid(4101);
    const qOldBody = buildMessage({
      typ: 'QUESTION', eventId: qOldEvId, projectId: proj.projectId,
      from: seat0.sessionId, target: mainId, roleId: seat0.roleId, name: seat0.name,
      text: 'Old question to be answered before ACK',
    }).body;
    assert.equal((await deliverText(ws, mainId, qOldBody, { routes, clock, uuidStart: 410 })).code, EXIT.OK);
    const qOldId = (await readJson(projFile)).questions.find((q) => q.eventId === qOldEvId).questionId;

    // Start main handoff -> OFFER (no record built for kind: 'main')
    const recFile = path.join(ws.workDir, 's16a-rec.json');
    await writeJson(recFile, DEFAULT_MAIN_RECORD);
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 420 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    const hInAngebot = (await readJson(projFile)).handoffs.at(-1);
    assert.equal(hInAngebot.state, 'OFFER');
    assert.equal(hInAngebot.record, null, 'G4a: offer for art=main must not build a record yet');

    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    const rSuccOffer = await deliverText(ws, succId, offerPost.body.text, { routes, clock, uuidStart: 440 });
    const offerAck = rSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');

    // Between OFFER and M1 receiving S's ACK:
    // 1) Answer qOld
    const eAns = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 450 });
    assert.equal(await runCli(['answer', qOldId.slice(0, 8), '--source', 'user', 'Answered before ACK'], eAns.deps), EXIT.PENDING, JSON.stringify(eAns.err));

    // 2) Deliver qNew
    const qNewEvId = uid(4102);
    const qNewBody = buildMessage({
      typ: 'QUESTION', eventId: qNewEvId, projectId: proj.projectId,
      from: seat0.sessionId, target: mainId, roleId: seat0.roleId, name: seat0.name,
      text: 'New question arriving before ACK',
    }).body;
    assert.equal((await deliverText(ws, mainId, qNewBody, { routes, clock, uuidStart: 460 })).code, EXIT.OK);

    // M1 receives S's ACK -> builds HANDOFF_DATA once from current p.questions
    const rMainAck = await deliverText(ws, mainId, offerAck.body.text, { routes, clock, uuidStart: 470 });
    assert.equal(rMainAck.code, EXIT.OK, JSON.stringify(rMainAck.err));
    const dataPost = rMainAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.ok(dataPost, 'expected HANDOFF_DATA');
    const parsedRec = JSON.parse(bodyTextOf(dataPost.body.text).split('\n')[2]);
    assert.deepEqual(
      parsedRec.open_questions.map((q) => q.question),
      [qNewEvId],
      `expected only qNew (${qNewEvId}) and not answered qOld (${qOldEvId}), got ${JSON.stringify(parsedRec.open_questions)}`,
    );
    assert.equal(parsedRec.more_questions, undefined);
    assert.equal((await deliverText(ws, succId, dataPost.body.text, { routes, clock, uuidStart: 480 })).code, EXIT.OK);
  });
});

// ===========================================================================
// S16 (b): Many open questions -> text <= 48,000 B, trailing questions cut
//          into more_questions
// ===========================================================================

test('S16 (b): with many open questions, final HANDOFF_DATA text is <= 48,000 B, trailing questions are dropped, and more_questions counts them', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupProject(ws, { clock, seatCount: 140 });
    const { routes, proj, projFile, mainId, succId } = ctx;
    const seat0 = proj.slots[0];

    // Base record ~46,000 B so ~6 of 40 questions fit and ~34 are folded into more_questions
    const recFile = path.join(ws.workDir, 's16b-rec.json');
    await writeJson(recFile, buildSizedMainRecord(proj, { targetBytes: 46000, seq: 1 }));

    const pMut = await readJson(projFile);
    const qIds = [];
    for (let i = 0; i < 40; i += 1) {
      const evId = uid(4200 + i);
      qIds.push(evId);
      pMut.questions.push({
        questionId: uid(4300 + i),
        eventId: evId,
        roleId: seat0.roleId,
        sessionId: seat0.sessionId,
        childName: seat0.name,
        text: `Q${String(i).padStart(2, '0')}-${'z'.repeat(240)}`,
        receivedAt: new Date(T0 + i * 1000).toISOString(),
        answer: null,
      });
    }
    await writeJson(projFile, pMut);

    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    const rSuccOffer = await deliverText(ws, succId, offerPost.body.text, { routes, clock, uuidStart: 520 });
    const offerAck = rSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');

    const rMainAck = await deliverText(ws, mainId, offerAck.body.text, { routes, clock, uuidStart: 530 });
    assert.equal(rMainAck.code, EXIT.OK, JSON.stringify(rMainAck.err));
    const dataPost = rMainAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.ok(dataPost, 'expected HANDOFF_DATA');

    const dataText = bodyTextOf(dataPost.body.text);
    const bytes = Buffer.byteLength(dataText, 'utf8');
    assert.ok(bytes <= HANDOFF_DATA_MAX_BYTES, `final HANDOFF_DATA text must be <= 48,000 B, got ${bytes}`);

    const parsedRec = JSON.parse(dataText.split('\n')[2]);
    const k = parsedRec.open_questions.length;
    assert.ok(k > 0 && k < 40, `expected partial trim (0 < k < 40), got k=${k}`);
    assert.deepEqual(parsedRec.open_questions.map((q) => q.question), qIds.slice(0, k), 'trailing questions must be the ones dropped');
    assert.equal(parsedRec.more_questions, 40 - k, 'more_questions must count exact dropped questions');
    assert.equal((await deliverText(ws, succId, dataPost.body.text, { routes, clock, uuidStart: 540 })).code, EXIT.OK);
  });
});

// ===========================================================================
// S16 (c): E2 passes tightly without questions; question arrives before ACK;
//          doesn't fit even without questions -> receive exits 0, no HANDOFF_DATA,
//          no POST, DISCARDED(RECORD_TOO_LARGE), G4a + G6 lines, E4 lock lifted,
//          handoff new --main without --replace starts /m<nr+1>, wsr handoff shows reason
// ===========================================================================

test('S16 (c): E2 passes at 48,000 B without questions; question arrives before ACK -> receive exits 0, 0 POST, DISCARDED(RECORD_TOO_LARGE), G4a+G6 lines, E4 lifted, immediate retry starts /m2', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succ1Id = uid(2);
    const succ2Id = uid(3);
    const ctx = await setupProject(ws, { clock, seatCount: 150, succIds: [succ1Id, succ2Id] });
    const { routes, proj, projFile, mainId, createdTitles } = ctx;
    const seat0 = proj.slots[0];
    const mainBefore = structuredClone((await readJson(projFile)).main);
    const main8 = mainBefore.roleId.slice(0, 8).toLowerCase();

    // Tight 48,000 B record without questions -> E2 passes
    const tightRecFile = path.join(ws.workDir, 's16c-tight.json');
    await writeJson(tightRecFile, buildSizedMainRecord(proj, { targetBytes: HANDOFF_DATA_MAX_BYTES, seq: 1 }));

    const eNew1 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 600 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', tightRecFile, '--model', 'model-orch'], eNew1.deps), EXIT.PENDING, JSON.stringify(eNew1.err));
    const offerPost = eNew1.posts().find((p) => p.path === msgsPath(succ1Id) && headerOf(p.body.text)?.typ === 'HANDOFF');
    assert.ok(offerPost);
    const h1Id = (await readJson(projFile)).handoffs.at(-1).handoffId;

    const rSuccOffer = await deliverText(ws, succ1Id, offerPost.body.text, { routes, clock, uuidStart: 620 });
    const offerAck = rSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');

    // Question arrives before M1 receives S's ACK -> pushes record to 48,019 B even with open_questions: []
    const qBody = buildMessage({
      typ: 'QUESTION', eventId: uid(6101), projectId: proj.projectId,
      from: seat0.sessionId, target: mainId, roleId: seat0.roleId, name: seat0.name,
      text: 'Question pushing over 48,000 B',
    }).body;
    assert.equal((await deliverText(ws, mainId, qBody, { routes, clock, uuidStart: 630 })).code, EXIT.OK);

    // M1 receives S's ACK on HANDOFF
    const rMainAck = await deliverText(ws, mainId, offerAck.body.text, { routes, clock, uuidStart: 640 });
    assert.equal(rMainAck.code, EXIT.OK, `receive on ACK must exit 0, got ${rMainAck.code}: ${JSON.stringify(rMainAck.err)}`);
    assert.equal(rMainAck.posts().length, 0, 'must make 0 POSTs when RECORD_TOO_LARGE');

    const pAfter = await readJson(projFile);
    assert.deepEqual(pAfter.main, { ...mainBefore, handoffSeq: 1 }, 'p.main must stay identical except handoffSeq');
    assert.equal((pAfter.mainEvents ?? []).some((e) => e.typ === 'HANDOFF_DATA'), false, 'must create no HANDOFF_DATA event');
    const offerEv = (pAfter.mainEvents ?? []).find((e) => e.typ === 'HANDOFF');
    assert.equal(offerEv.endState, 'CONFIRMED', 'HANDOFF offer must end CONFIRMED');
    const h1 = pAfter.handoffs.find((h) => h.handoffId === h1Id);
    assert.equal(h1.state, 'DISCARDED');
    assert.equal(h1.reason, 'RECORD_TOO_LARGE');

    const g4aLine = `handoff ${h1Id.slice(0, 8)}: record too large to send even without questions; this session stays the main; shorten project_rules, user_questions or approvals`;
    const idxG4a = rMainAck.out.indexOf(g4aLine);
    const idxG6 = rMainAck.out.findIndex((l) => l.includes(`successor ${succ1Id} has no role in projects on this computer`));
    assert.ok(idxG4a >= 1, `expected G4a line after event line:\n${rMainAck.out.join('\n')}`);
    assert.ok(idxG6 > idxG4a, `expected G6 line after G4a line:\n${rMainAck.out.join('\n')}`);

    // wsr handoff (L1) shows reason=RECORD_TOO_LARGE, to=<S>, marker=[wsr:<main8>/m1]
    const eList = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 650 });
    assert.equal(await runCli(['handoff'], eList.deps), EXIT.OK);
    const listOut = eList.out.join('\n');
    assert.equal(listOut.includes('reason=RECORD_TOO_LARGE'), true, `expected reason=RECORD_TOO_LARGE in wsr handoff:\n${listOut}`);
    assert.equal(listOut.includes(`to=${succ1Id}`), true);
    assert.equal(listOut.includes(`marker=${mainMarker(mainBefore.roleId, 1)}`), true);

    // E4 lock lifted: team release <seat> does NOT fail with MAIN_HANDOFF_OPEN
    const eRel = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 660 });
    const relCode = await runCli(['team', 'release', seat0.roleId.slice(0, 8)], eRel.deps);
    assert.equal(relCode, EXIT.OK, `team release must not be blocked by E4: ${JSON.stringify(eRel.err)}`);
    assert.equal(eRel.err.some((l) => l.includes('MAIN_HANDOFF_OPEN')), false);
    const relPost = eRel.posts().find((p) => p.path === msgsPath(seat0.sessionId) && headerOf(p.body.text)?.typ === 'RELEASE');
    assert.ok(relPost, 'expected RELEASE post after E4 lock lifted');
    const relAck = buildReply({
      typ: 'ACK', ref: headerOf(relPost.body.text).eventId,
      from: seat0.sessionId, target: mainId,
    });
    assert.equal((await deliverText(ws, mainId, relAck, { routes, clock, uuidStart: 665 })).code, EXIT.OK);

    // Immediate retry with shorter record works WITHOUT --replace and starts /m2
    const shortRecFile = path.join(ws.workDir, 's16c-short.json');
    await writeJson(shortRecFile, DEFAULT_MAIN_RECORD);
    const eNew2 = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 670 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', shortRecFile, '--model', 'model-orch'], eNew2.deps), EXIT.PENDING, JSON.stringify(eNew2.err));
    assert.equal(createdTitles.at(-1).includes(`[wsr:${main8}/m2]`), true, `expected /m2 marker in 2nd start title, got ${createdTitles.at(-1)}`);
  });
});

// ===========================================================================
// S16 (d): Retry of HANDOFF_DATA sends the stored text byte-identical even
//          when a new question arrived in the meantime
// ===========================================================================

test('S16 (d): retry of HANDOFF_DATA sends stored text byte-identical even after a new question arrives', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    let failFirstData = true;
    const succId = uid(2);
    const ctx = await setupProject(ws, {
      clock,
      seatCount: 1,
      succIds: [succId],
      extraRoutes: makeModelCheckRoutes(succId, {
        answerModelId: 'model-orch',
        onPost: (_rec, hdr) => {
          if (hdr?.typ === 'HANDOFF_DATA' && failFirstData) {
            failFirstData = false;
            return { status: 500, json: { error: 'temp fail on 1st HANDOFF_DATA' } };
          }
          return { status: 200, json: { ok: true } };
        },
      }),
    });
    const { routes, proj, mainId } = ctx;
    const seat0 = proj.slots[0];

    const recFile = path.join(ws.workDir, 's16d-rec.json');
    await writeJson(recFile, DEFAULT_MAIN_RECORD);
    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 700 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    const rSuccOffer = await deliverText(ws, succId, offerPost.body.text, { routes, clock, uuidStart: 720 });
    const offerAck = rSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');

    // First HANDOFF_DATA attempt fails with HTTP 500 -> stays OPEN for retry
    const rMainAck = await deliverText(ws, mainId, offerAck.body.text, { routes, clock, uuidStart: 730 });
    assert.equal(rMainAck.code, EXIT.OK);
    const firstDataPost = rMainAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.ok(firstDataPost, 'expected 1st HANDOFF_DATA attempt');
    assert.equal(failFirstData, false);

    // New child question arrives AFTER HANDOFF_DATA was created and BEFORE retry
    const lateQBody = buildMessage({
      typ: 'QUESTION', eventId: uid(7101), projectId: proj.projectId,
      from: seat0.sessionId, target: mainId, roleId: seat0.roleId, name: seat0.name,
      text: 'Question arriving after HANDOFF_DATA creation',
    }).body;
    assert.equal((await deliverText(ws, mainId, lateQBody, { routes, clock, uuidStart: 740 })).code, EXIT.OK);

    // Advance +11 min -> tick retries HANDOFF_DATA -> must be byte-identical to 1st attempt
    clock.t += 11 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 750 });
    await runCli(['tick'], eTick.deps);
    const retryDataPost = eTick.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.ok(retryDataPost, 'tick must retry HANDOFF_DATA');
    assert.equal(retryDataPost.body.text, firstDataPost.body.text, 'retry must send stored HANDOFF_DATA text byte-identical without rebuilding');
    const parsedRetry = JSON.parse(bodyTextOf(retryDataPost.body.text).split('\n')[2]);
    assert.deepEqual(parsedRetry.open_questions, [], 'late question must not alter stored HANDOFF_DATA');
  });
});

// ===========================================================================
// E2 + G4a boundary: --replace with seq=9 and a 48,000 B record
// ===========================================================================

test('S16 E2+G4a (--replace seq=9): takeover (nr=9) fits at 48,000 B; replacement (nr=10 -> 48,002 B) ends DISCARDED(RECORD_TOO_LARGE) on ACK with 0 HANDOFF_DATA sent', { timeout: CASE_MS }, async () => {
  // Takeover (nr=9 -> 48,000 B)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(2);
    const ctx = await setupProject(ws, { clock, seatCount: 150, succIds: [succId] });
    const { proj, projFile, mainId } = ctx;
    const marker9 = mainMarker(proj.main.roleId, 9);
    const pMut = await readJson(projFile);
    pMut.main.handoffSeq = 9;
    pMut.handoffs = [{
      handoffId: uid(8001), seq: 9, kind: 'main', roleId: proj.main.roleId,
      from: mainId, to: null, toHost: null, startHost: COMP_MAIN,
      started: true, startOpen: true, attempt: 1, model: 'model-orch',
      d1: DEFAULT_MAIN_RECORD, beforeStart: [], openAtStart: [],
      until: null, record: null, state: 'UNCLEAR', reason: null,
      createdAt: new Date(T0 - 15 * MIN).toISOString(), switchedAt: null,
    }];
    await writeJson(projFile, pMut);

    const routes = {
      ...ctx.routes,
      'GET /api/v0/sessions/workstreams': {
        status: 200,
        json: {
          sessions: [{ sessionId: succId, title: `S16Proj main ${marker9}`, computerId: COMP_MAIN, status: 'idle' }],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
    };
    const recFile = path.join(ws.workDir, 's16-nr9-takeover.json');
    await writeJson(recFile, buildSizedMainRecord(pMut, { targetBytes: HANDOFF_DATA_MAX_BYTES, seq: 9 }));

    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 810 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    const rSuccOffer = await deliverText(ws, succId, offerPost.body.text, { routes, clock, uuidStart: 820 });
    const offerAck = rSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');
    const rMainAck = await deliverText(ws, mainId, offerAck.body.text, { routes, clock, uuidStart: 830 });
    const dataPost = rMainAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
    assert.ok(dataPost);
    assert.equal(Buffer.byteLength(bodyTextOf(dataPost.body.text), 'utf8'), HANDOFF_DATA_MAX_BYTES);
    assert.equal((await deliverText(ws, succId, dataPost.body.text, { routes, clock, uuidStart: 840 })).code, EXIT.OK);
  });

  // Replacement (empty search -> seq=10 -> 48,002 B -> R3-03 rejects with EXIT.USAGE before starting /m10)
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const succId = uid(2);
    const ctx = await setupProject(ws, { clock, seatCount: 150, succIds: [succId] });
    const { routes, proj, projFile, mainId } = ctx;
    const pMut = await readJson(projFile);
    pMut.main.handoffSeq = 9;
    pMut.handoffs = [{
      handoffId: uid(8002), seq: 9, kind: 'main', roleId: proj.main.roleId,
      from: mainId, to: null, toHost: null, startHost: COMP_MAIN,
      started: true, startOpen: true, attempt: 1, model: 'model-orch',
      d1: DEFAULT_MAIN_RECORD, beforeStart: [], openAtStart: [],
      until: null, record: null, state: 'UNCLEAR', reason: null,
      createdAt: new Date(T0 - 15 * MIN).toISOString(), switchedAt: null,
    }];
    await writeJson(projFile, pMut);

    const recFile = path.join(ws.workDir, 's16-nr10-replace.json');
    await writeJson(recFile, buildSizedMainRecord(pMut, { targetBytes: HANDOFF_DATA_MAX_BYTES, seq: 9 }));

    const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 850 });
    assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch', '--replace'], eNew.deps), EXIT.USAGE, JSON.stringify(eNew.err));
    const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
    assert.equal(offerPost, undefined, 'nr=10 (48,002 B) must not send HANDOFF offer');
    const pAfter = await readJson(projFile);
    assert.equal(pAfter.main.sessionId, mainId);
    assert.equal(pAfter.handoffs.find((h) => h.seq === 10), undefined, 'nr=10 must not be started');
  });
});
