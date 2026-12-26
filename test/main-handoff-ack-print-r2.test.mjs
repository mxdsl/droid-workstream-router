import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { DEFAULT_MAIN_RECORD } from './helpers/main-handoff.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 20000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const MIN = 60 * 1000;
const COMP_MAIN = 'comp-main-ack-r2';
const MODEL_HELP_OUT = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n';

const headerOf = (raw) => parseHeader(String(raw ?? '').replace(/\r\n/g, '\n').split('\n')[0]);

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-ack-r2-'));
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

let msgSeq = 0;
async function deliverText(ws, ownId, text, { routes, clock, uuidStart }) {
  const file = path.join(ws.workDir, `msg-${++msgSeq}.txt`);
  await fsp.writeFile(file, text, 'utf8');
  const argv = ['receive', '--file', file];
  const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart });
  assert.ok(path.resolve(resolveStateDir(argv, e.deps)).toLowerCase().startsWith(path.resolve(ws.root).toLowerCase()));
  const code = await runCli(argv, e.deps);
  return { code, ...e };
}

async function runSharedHomeThroughSwitch(ws, clock, { projectName = 'SharedAckProj' } = {}) {
  const mainId = uid(1);
  const succId = uid(2);
  let checkSeq = 0;
  const succMsgs = [];
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP_MAIN }] } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: mainId, title: projectName, access: 'owner', computerId: COMP_MAIN, status: 'idle' },
          { sessionId: succId, title: `${projectName} main`, access: 'owner', computerId: COMP_MAIN, status: 'idle' },
        ],
        pagination: { hasMore: false, nextCursor: null },
      },
    },
    [`GET ${sessPath(mainId)}`]: { status: 200, json: { sessionId: mainId, title: projectName, computerId: COMP_MAIN, status: 'idle' } },
    [`GET ${sessPath(succId)}`]: { status: 200, json: { sessionId: succId, title: `${projectName} main`, computerId: COMP_MAIN, status: 'idle' } },
    [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } },
    [`GET ${msgsPath(mainId)}`]: { status: 200, json: { messages: [] } },
    'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_MAIN } },
    [`PATCH ${sessPath(succId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(succId)}`]: (rec) => {
      const hdr = headerOf(rec.body?.text);
      if (hdr?.typ === 'CHECK') {
        checkSeq += 10;
        succMsgs.push({ seq: checkSeq, role: 'user', text: rec.body.text });
        succMsgs.push({ seq: checkSeq + 1, role: 'assistant', modelId: 'model-orch', text: 'ok' });
      }
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(succId)}`]: () => ({ status: 200, json: { messages: succMsgs } }),
  };

  // M1 starts project
  const eStart = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  // M1 starts main handoff
  const recFile = path.join(ws.workDir, 'main-rec.json');
  await fsp.writeFile(recFile, `${JSON.stringify(DEFAULT_MAIN_RECORD, null, 2)}\n`, 'utf8');
  const eNew = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 200 });
  assert.equal(await runCli(['handoff', 'new', '--main', '--file', recFile, '--model', 'model-orch'], eNew.deps), EXIT.PENDING, JSON.stringify(eNew.err));
  const offerPost = eNew.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF');
  assert.ok(offerPost);

  // S receives HANDOFF -> ACKs M1 -> M1 sends HANDOFF_DATA -> S receives HANDOFF_DATA
  const rSuccOffer = await deliverText(ws, succId, offerPost.body.text, { routes, clock, uuidStart: 220 });
  assert.equal(rSuccOffer.code, EXIT.OK, JSON.stringify(rSuccOffer.err));
  const offerAck = rSuccOffer.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');
  assert.ok(offerAck);

  const rMainOfferAck = await deliverText(ws, mainId, offerAck.body.text, { routes, clock, uuidStart: 240 });
  assert.equal(rMainOfferAck.code, EXIT.OK, JSON.stringify(rMainOfferAck.err));
  const dataPost = rMainOfferAck.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'HANDOFF_DATA');
  assert.ok(dataPost);

  const rSuccData = await deliverText(ws, succId, dataPost.body.text, { routes, clock, uuidStart: 260 });
  assert.equal(rSuccData.code, EXIT.OK, JSON.stringify(rSuccData.err));
  const dataAck = rSuccData.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'ACK');
  assert.ok(dataAck);
  assert.equal((await deliverText(ws, mainId, dataAck.body.text, { routes, clock, uuidStart: 270 })).code, EXIT.OK);

  // Extract handoffId from S session file and confirm
  const stateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const succSessFile = path.join(stateDir, 'sessions', `${succId}.json`);
  const handoffId = JSON.parse(await fsp.readFile(succSessFile, 'utf8')).handoff.handoffId;

  const eConfirm = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 280 });
  assert.equal(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConfirm.deps), EXIT.PENDING, JSON.stringify(eConfirm.err));
  const okPost = eConfirm.posts().find((p) => p.path === msgsPath(mainId) && headerOf(p.body.text)?.typ === 'HANDOFF_OK');
  assert.ok(okPost);

  // M1 receives HANDOFF_OK in the SAME shared home -> W1 switches p.main to S and sends ACK to S
  const rMainOk = await deliverText(ws, mainId, okPost.body.text, { routes, clock, uuidStart: 300 });
  assert.equal(rMainOk.code, EXIT.OK, JSON.stringify(rMainOk.err));
  const okAck = rMainOk.posts().find((p) => p.path === msgsPath(succId) && headerOf(p.body.text)?.typ === 'ACK');
  assert.ok(okAck, 'M1 must send ACK for HANDOFF_OK to S');

  return { routes, stateDir, succSessFile, mainId, succId, projectName, okAck };
}

test('AR-03 shared-home flow: S receiving ACK for main HANDOFF_OK prints Z0 confirmation line once and deletes reservation without membership', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, succSessFile, succId, projectName, okAck } = await runSharedHomeThroughSwitch(ws, clock);

    // S receives M1's ACK for HANDOFF_OK in the shared home where p.main is already S
    const rSuccAck = await deliverText(ws, succId, okAck.body.text, { routes, clock, uuidStart: 320 });
    assert.equal(rSuccAck.code, EXIT.OK, JSON.stringify(rSuccAck.err));
    const expectedLine = `handoff: this session is now the main of project "${projectName}"`;
    const matches = rSuccAck.out.filter((l) => l === expectedLine);
    assert.equal(matches.length, 1, `expected Z0 line once in stdout, got:\n${rSuccAck.out.join('\n')}`);

    const sessAfter = JSON.parse(await fsp.readFile(succSessFile, 'utf8'));
    assert.equal('handoff' in sessAfter, false, 'reservation must be deleted');
    assert.equal(sessAfter.membership, null, 'main successor must not gain child membership');

    // Duplicate ACK does not print the Z0 line a second time
    const rDupAck = await deliverText(ws, succId, okAck.body.text, { routes, clock, uuidStart: 330 });
    assert.equal(rDupAck.code, EXIT.OK, JSON.stringify(rDupAck.err));
    assert.equal(rDupAck.out.includes(expectedLine), false, 'duplicate ACK must not re-print Z0 line');
  });
});

test('AR-03 Z0 completed reservation guard: if HANDOFF_OK ACK is lost in shared home, next S command deletes reservation silently and never prints "no answer from the main"', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { routes, succSessFile, succId } = await runSharedHomeThroughSwitch(ws, clock, { projectName: 'LostAckSharedProj' });

    // ACK is NOT delivered to S; S runs status -> completed reservation cleared silently
    const eStatus = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 340 });
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK, JSON.stringify(eStatus.err));
    assert.equal('handoff' in JSON.parse(await fsp.readFile(succSessFile, 'utf8')), false, 'completed reservation must be cleared silently');
    assert.equal([...eStatus.out, ...eStatus.err].join('\n').includes('no answer from the main'), false);

    // Advance past HANDOFF_OK deadline -> still no "no answer from the main"
    clock.t = T0 + 70 * MIN;
    const eTick = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 350 });
    await runCli(['tick'], eTick.deps);
    const eStatusLate = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: succId }, clock, uuidStart: 360 });
    await runCli(['status'], eStatusLate.deps);
    assert.equal([...eStatusLate.out, ...eStatusLate.err].join('\n').includes('no answer from the main'), false);
  });
});
