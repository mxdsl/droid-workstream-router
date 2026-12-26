import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { switchByHand } from './helpers/main-handoff.mjs';
import { readJson } from '../test-helpers/json-files.mjs';
import { msgsPath, sessPath, uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 20000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const COMP_MAIN = 'comp-main-ms-r2';
const MODEL_HELP_OUT = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n  model-alt    Alternate model\n';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-ms-r2-'));
  const mainHome = path.join(root, 'main-home');
  const childHome = path.join(root, 'child-home');
  const workDir = path.join(root, 'work');
  await fsp.mkdir(mainHome, { recursive: true });
  await fsp.mkdir(childHome, { recursive: true });
  await fsp.mkdir(workDir, { recursive: true });
  try {
    return await fn({ root, mainHome, childHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
}

function headerOf(rawBody) {
  const first = String(rawBody ?? '').replace(/\r\n/g, '\n').split('\n')[0];
  return parseHeader(first);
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

async function setupProjectWithChild(ws, clock) {
  const mainId = uid(1);
  const succId = uid(2);
  const childId = uid(3);
  const baseRoutes = {
    'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP_MAIN }] } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: mainId, title: 'MsProj', access: 'owner', computerId: COMP_MAIN, status: 'idle' },
          { sessionId: succId, title: 'MsProj main', access: 'owner', computerId: COMP_MAIN, status: 'idle' },
          { sessionId: childId, title: 'SeatA', access: 'owner', computerId: COMP_MAIN, status: 'idle' },
        ],
        pagination: { hasMore: false, nextCursor: null },
      },
    },
    [`GET ${sessPath(mainId)}`]: { status: 200, json: { sessionId: mainId, title: 'MsProj', computerId: COMP_MAIN, status: 'idle' } },
    [`GET ${sessPath(succId)}`]: { status: 200, json: { sessionId: succId, title: 'MsProj main', computerId: COMP_MAIN, status: 'idle' } },
    [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title: 'SeatA', computerId: COMP_MAIN, status: 'idle' } },
    [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(succId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(childId)}`]: { status: 200, json: { ok: true } },
    [`GET ${msgsPath(mainId)}`]: { status: 200, json: { messages: [] } },
    [`GET ${msgsPath(childId)}`]: { status: 200, json: { messages: [] } },
  };

  const eStart = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
  assert.ok(path.resolve(resolveStateDir(['start'], eStart.deps)).toLowerCase().startsWith(path.resolve(ws.root).toLowerCase()));
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, JSON.stringify(eStart.err));

  const tf = path.join(ws.workDir, 'work.txt');
  await fsp.writeFile(tf, 'SeatA work', 'utf8');
  const eAdd = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', tf], eAdd.deps), EXIT.OK);
  const assignPost = eAdd.posts().find((p) => p.path === msgsPath(childId) && headerOf(p.body.text)?.typ === 'ASSIGN');
  const assignFile = path.join(ws.workDir, 'assign.txt');
  await fsp.writeFile(assignFile, assignPost.body.text, 'utf8');
  const eChildAssign = makeEnv(ws.childHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 140 });
  assert.equal(await runCli(['receive', '--file', assignFile], eChildAssign.deps), EXIT.OK);
  const ackFile = path.join(ws.workDir, 'assign-ack.txt');
  await fsp.writeFile(ackFile, eChildAssign.posts()[0].body.text, 'utf8');
  const eMainAck = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 160 });
  assert.equal(await runCli(['receive', '--file', ackFile], eMainAck.deps), EXIT.OK);

  const stateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const pDir = path.join(stateDir, 'projects');
  const names = (await fsp.readdir(pDir)).filter((n) => n.endsWith('.json'));
  const projFile = path.join(pDir, names[0]);
  const proj = await readJson(projFile);
  proj.slots[0].models = { orchestrator: 'model-orch', agent: null };
  await fsp.writeFile(projFile, `${JSON.stringify(proj, null, 2)}\n`, 'utf8');

  return { baseRoutes, stateDir, projFile, proj, mainId, succId, childId };
}

test('AR-04: W1 switching main during model set PATCH for a child makes old main exit NO_PROJECT (7) without updating seat model', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { baseRoutes, stateDir, projFile, proj, mainId, succId, childId } = await setupProjectWithChild(ws, clock);

    let switched = false;
    let rawAfterSwitch = null;
    let checkSeq = 0;
    const msgs = [];
    const routes = {
      ...baseRoutes,
      [`PATCH ${sessPath(childId)}`]: async () => {
        if (!switched) {
          switched = true;
          await switchByHand({
            stateDir,
            projectId: proj.projectId,
            successorId: succId,
            handoffId: uid(900),
            at: new Date(clock.t).toISOString(),
            status: 'CONFIRMED',
          });
          rawAfterSwitch = await fsp.readFile(projFile);
        }
        return { status: 200, json: { ok: true } };
      },
      [`POST ${msgsPath(childId)}`]: (rec) => {
        const hdr = headerOf(rec.body?.text);
        if (hdr?.typ === 'CHECK') {
          checkSeq += 10;
          msgs.push({ seq: checkSeq, role: 'user', text: rec.body.text });
          msgs.push({ seq: checkSeq + 1, role: 'assistant', modelId: 'model-alt', text: 'ok' });
        }
        return { status: 200, json: { ok: true } };
      },
      [`GET ${msgsPath(childId)}`]: () => ({ status: 200, json: { messages: msgs } }),
    };

    const argv = ['model', 'set', childId, 'model-alt', '--force'];
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assert.ok(path.resolve(resolveStateDir(argv, e.deps)).toLowerCase().startsWith(path.resolve(ws.root).toLowerCase()));
    const code = await runCli(argv, e.deps);

    assert.equal(switched, true, 'W1 switch during PATCH must have fired');
    assert.equal(code, EXIT.REJECTED, `expected exit 7 NO_PROJECT after W1 during model set, got ${code}: out=${JSON.stringify(e.out)} err=${JSON.stringify(e.err)}`);
    assert.match(e.err.join('\n'), /^NO_PROJECT: Current session is not the main of an active project/m);
    assert.deepEqual(await fsp.readFile(projFile), rawAfterSwitch, 'project file must stay unchanged after W1');
    assert.equal((await readJson(projFile)).slots[0].models.orchestrator, 'model-orch');
  });
});

test('AR-04 control: model set for a child succeeds with exit 0 and updates seat model when M1 stays main', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const { baseRoutes, projFile, mainId, childId } = await setupProjectWithChild(ws, clock);

    let checkSeq = 0;
    const msgs = [];
    const routes = {
      ...baseRoutes,
      [`PATCH ${sessPath(childId)}`]: { status: 200, json: { ok: true } },
      [`POST ${msgsPath(childId)}`]: (rec) => {
        const hdr = headerOf(rec.body?.text);
        if (hdr?.typ === 'CHECK') {
          checkSeq += 10;
          msgs.push({ seq: checkSeq, role: 'user', text: rec.body.text });
          msgs.push({ seq: checkSeq + 1, role: 'assistant', modelId: 'model-alt', text: 'ok' });
        }
        return { status: 200, json: { ok: true } };
      },
      [`GET ${msgsPath(childId)}`]: () => ({ status: 200, json: { messages: msgs } }),
    };

    const argv = ['model', 'set', childId, 'model-alt', '--force'];
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 350 });
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal((await readJson(projFile)).slots[0].models.orchestrator, 'model-alt');
  });
});
