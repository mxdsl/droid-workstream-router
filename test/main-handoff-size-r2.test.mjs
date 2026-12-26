import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { HANDOFF_DATA_MAX_BYTES } from '../workstream-router/bin/receive.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { DEFAULT_MAIN_RECORD } from './helpers/main-handoff.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 20000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const COMP_MAIN = 'comp-main-size-r2';
const PROBE_UUID = ['00000000', '0000', '4000', '8000', '000000000000'].join('-');
const MODEL_HELP_OUT = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n  model-alt    Alternate model\n';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-size-r2-'));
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

function headerOf(rawBody) {
  const first = String(rawBody ?? '').replace(/\r\n/g, '\n').split('\n')[0];
  return parseHeader(first);
}

function extractBodyText(rawBody) {
  const lines = String(rawBody ?? '').replace(/\r\n/g, '\n').split('\n');
  return lines.slice(4).join('\n');
}

function makeModelCheckRoutes(sessionId, { answerModelId = 'model-orch' } = {}) {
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
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(sessionId)}`]: () => ({ status: 200, json: { messages: msgs } }),
  };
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
    const hit = routes[`${method} ${u.pathname}`] ?? routes['*'];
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

async function setupLargeProject(ws, { clock, seatCount = 150, withOpenQuestion = false } = {}) {
  const mainId = uid(1);
  const succId = uid(2);
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP_MAIN }] } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: mainId, title: 'SizeProj', access: 'owner', computerId: COMP_MAIN, status: 'idle' },
          { sessionId: succId, title: 'SizeProj main', access: 'owner', computerId: COMP_MAIN, status: 'idle' },
        ],
        pagination: { hasMore: false, nextCursor: null },
      },
    },
    [`GET ${sessPath(mainId)}`]: { status: 200, json: { sessionId: mainId, title: 'SizeProj', computerId: COMP_MAIN, status: 'idle' } },
    [`GET ${sessPath(succId)}`]: { status: 200, json: { sessionId: succId, title: 'SizeProj main', computerId: COMP_MAIN, status: 'idle' } },
    [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(succId)}`]: { status: 200, json: { ok: true } },
    [`GET ${msgsPath(mainId)}`]: { status: 200, json: { messages: [] } },
    'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_MAIN } },
    ...makeModelCheckRoutes(succId, { answerModelId: 'model-orch' }),
  };

  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  const resolved = path.resolve(resolveStateDir(['start'], eStart.deps));
  assert.ok(resolved.toLowerCase().startsWith(path.resolve(ws.root).toLowerCase()));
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
      name: `S${String(i).padStart(3, '0')}-${'x'.repeat(75)}`,
      source: { kind: 'existing', id: sid },
      sessionId: sid,
      hostComputerId: COMP_MAIN,
      models: { orchestrator: 'model-orch', agent: null },
      state: 'ACTIVE',
      workText: 'Work',
      events: [],
    });
  }
  proj.slots = slots;
  proj.main.models = { orchestrator: 'model-orch' };
  if (withOpenQuestion) {
    proj.questions = [{
      questionId: uid(3001),
      eventId: uid(3002),
      roleId: slots[0].roleId,
      sessionId: slots[0].sessionId,
      childName: slots[0].name,
      text: 'Open child question text',
      receivedAt: new Date(clock.t).toISOString(),
      answer: null,
    }];
  }
  await writeJson(projFile, proj);
  return { routes, stateDir, projFile, proj, mainId, succId };
}

function buildSizedMainRecord(proj, { targetBytes, withWeitereFragen = false, withKeptQuestion = null }) {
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
      seq: 1,
      project: proj.projectId,
      role: proj.main.roleId,
      predecessor: proj.main.sessionId,
      successor: PROBE_UUID,
      open_questions: withKeptQuestion ? [withKeptQuestion] : [],
      ...(withWeitereFragen ? { more_questions: 1 } : {}),
      seats,
    };
    return Buffer.byteLength(`handoff=${PROBE_UUID} seq=1\n\n${JSON.stringify(rec)}`, 'utf8');
  };
  const len1 = probeOf(1);
  const needed = targetBytes - len1 + 1;
  assert.ok(needed >= 1 && needed <= 4000, `user_questions length ${needed} out of range (base=${len1}, target=${targetBytes})`);
  assert.equal(probeOf(needed), targetBytes);
  return { ...baseRec, user_questions: 'n'.repeat(needed) };
}

async function deliverOfferAndReceiveData(ws, ctx, recFile, clock) {
  const { routes, mainId, succId } = ctx;
  const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 500 });
  const code = await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps);
  if (code !== EXIT.PENDING) return { code, eNew };

  const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
  assert.ok(offerPost, 'expected HANDOFF offer to successor');
  const offerFile = path.join(ws.workDir, 'offer.txt');
  await fsp.writeFile(offerFile, offerPost.body.text, 'utf8');
  const eSuccOffer = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 520 });
  assert.equal(await runCli(['receive', '--file', offerFile], eSuccOffer.deps), EXIT.OK, JSON.stringify(eSuccOffer.err));

  const ackOffer = eSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');
  assert.ok(ackOffer, 'expected ACK on HANDOFF');
  const ackFile = path.join(ws.workDir, 'ack-offer.txt');
  await fsp.writeFile(ackFile, ackOffer.body.text, 'utf8');
  const eMainAck = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 540 });
  assert.equal(await runCli(['receive', '--file', ackFile], eMainAck.deps), EXIT.OK, JSON.stringify(eMainAck.err));

  const dataPost = eMainAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
  assert.ok(dataPost, 'expected HANDOFF_DATA to successor');
  const dataText = extractBodyText(dataPost.body.text);
  const dataBytes = Buffer.byteLength(dataText, 'utf8');

  const dataFile = path.join(ws.workDir, 'data.txt');
  await fsp.writeFile(dataFile, dataPost.body.text, 'utf8');
  const eSuccData = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 560 });
  const recvCode = await runCli(['receive', '--file', dataFile], eSuccData.deps);
  const parsedRec = JSON.parse(dataText.split('\n')[2]);
  return { code, eNew, dataBytes, recvCode, eSuccData, parsedRec };
}

test('AR-01 boundary without open child question: 48,000 B accepted and 48,001 B rejected', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupLargeProject(ws, { clock, seatCount: 150, withOpenQuestion: false });
    const recFile = path.join(ws.workDir, 'exact-48000-noq.json');
    await writeJson(recFile, buildSizedMainRecord(ctx.proj, { targetBytes: HANDOFF_DATA_MAX_BYTES }));

    const r = await deliverOfferAndReceiveData(ws, ctx, recFile, clock);
    assert.equal(r.code, EXIT.PENDING, `48,000 B without open question must be accepted: ${JSON.stringify(r.eNew.err)}`);
    assert.equal(r.dataBytes, HANDOFF_DATA_MAX_BYTES, 'final HANDOFF_DATA text must be exactly 48,000 B');
    assert.equal(r.recvCode, EXIT.OK, `receiver must accept 48,000 B HANDOFF_DATA: ${JSON.stringify(r.eSuccData.err)}`);
    assert.equal(r.parsedRec.more_questions, undefined);
  });

  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupLargeProject(ws, { clock, seatCount: 150, withOpenQuestion: false });
    const recFile = path.join(ws.workDir, 'over-48001-noq.json');
    await writeJson(recFile, buildSizedMainRecord(ctx.proj, { targetBytes: HANDOFF_DATA_MAX_BYTES + 1 }));
    const rawBefore = await fsp.readFile(ctx.projFile);

    const e = makeEnv(ws.mainHome, { routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 500 });
    const code = await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], e.deps);
    assert.equal(code, EXIT.USAGE, `48,001 B without open question must exit 2: ${JSON.stringify(e.err)}`);
    assert.match(e.err.join('\n'), /too large with 150 seats/);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(ctx.projFile), rawBefore);
  });
});

test('AR-01 boundary with 1 open child question: 48,000 B (with more_questions) accepted and 48,001 B rejected before start', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupLargeProject(ws, { clock, seatCount: 150, withOpenQuestion: true });
    const recFile = path.join(ws.workDir, 'exact-48000-withq-trimmed.json');
    await writeJson(recFile, buildSizedMainRecord(ctx.proj, { targetBytes: HANDOFF_DATA_MAX_BYTES, withWeitereFragen: true }));

    const r = await deliverOfferAndReceiveData(ws, ctx, recFile, clock);
    assert.equal(r.code, EXIT.PENDING, `48,000 B with more_questions:1 must be accepted: ${JSON.stringify(r.eNew.err)}`);
    assert.equal(r.dataBytes, HANDOFF_DATA_MAX_BYTES, 'final HANDOFF_DATA text with more_questions:1 must be exactly 48,000 B');
    assert.equal(r.recvCode, EXIT.OK, `receiver must accept 48,000 B HANDOFF_DATA: ${JSON.stringify(r.eSuccData.err)}`);
    assert.deepEqual(r.parsedRec.open_questions, []);
    assert.equal(r.parsedRec.more_questions, 1);
  });

  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupLargeProject(ws, { clock, seatCount: 150, withOpenQuestion: true });
    const recFile = path.join(ws.workDir, 'over-48001-withq-trimmed.json');
    await writeJson(recFile, buildSizedMainRecord(ctx.proj, { targetBytes: HANDOFF_DATA_MAX_BYTES + 1, withWeitereFragen: true }));
    const rawBefore = await fsp.readFile(ctx.projFile);

    const e = makeEnv(ws.mainHome, { routes: ctx.routes, env: { FACTORY_SESSION_ID: ctx.mainId }, clock, uuidStart: 500 });
    const code = await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], e.deps);
    assert.equal(code, EXIT.USAGE, `48,001 B final text with more_questions:1 must exit 2 (not slip past E2 and fail on receiver): ${JSON.stringify(e.err)}`);
    assert.match(e.err.join('\n'), /too large with 150 seats/);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await fsp.readFile(ctx.projFile), rawBefore);
  });
});

test('AR-01 trimming boundary with 1 open child question: 48,000 B keeps question, 48,001 B trims to more_questions:1 <= 48,000 B', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupLargeProject(ws, { clock, seatCount: 150, withOpenQuestion: true });
    const keptQ = { question: ctx.proj.questions[0].eventId, excerpt: ctx.proj.questions[0].text };
    const recFile = path.join(ws.workDir, 'exact-48000-keptq.json');
    await writeJson(recFile, buildSizedMainRecord(ctx.proj, { targetBytes: HANDOFF_DATA_MAX_BYTES, withKeptQuestion: keptQ }));

    const r = await deliverOfferAndReceiveData(ws, ctx, recFile, clock);
    assert.equal(r.code, EXIT.PENDING, JSON.stringify(r.eNew.err));
    assert.equal(r.dataBytes, HANDOFF_DATA_MAX_BYTES);
    assert.equal(r.recvCode, EXIT.OK, JSON.stringify(r.eSuccData.err));
    assert.equal(r.parsedRec.open_questions.length, 1);
    assert.equal(r.parsedRec.more_questions, undefined);
  });

  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const ctx = await setupLargeProject(ws, { clock, seatCount: 150, withOpenQuestion: true });
    const keptQ = { question: ctx.proj.questions[0].eventId, excerpt: ctx.proj.questions[0].text };
    const recFile = path.join(ws.workDir, 'over-48001-keptq.json');
    await writeJson(recFile, buildSizedMainRecord(ctx.proj, { targetBytes: HANDOFF_DATA_MAX_BYTES + 1, withKeptQuestion: keptQ }));

    const r = await deliverOfferAndReceiveData(ws, ctx, recFile, clock);
    assert.equal(r.code, EXIT.PENDING, JSON.stringify(r.eNew.err));
    assert.ok(r.dataBytes <= HANDOFF_DATA_MAX_BYTES, `trimmed HANDOFF_DATA must be <= 48000 B, got ${r.dataBytes}`);
    assert.equal(r.recvCode, EXIT.OK, JSON.stringify(r.eSuccData.err));
    assert.deepEqual(r.parsedRec.open_questions, []);
    assert.equal(r.parsedRec.more_questions, 1);
  });
});
