import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { buildReply } from '../workstream-router/bin/delivery.mjs';
import { MAY_WRITE_FS_METHODS, isFsWrite } from '../test-helpers/fs-writes.mjs';
import { fixedPrefixUid as uid, msgsPath } from '../test-helpers/session-api.mjs';

const IS_WIN = process.platform === 'win32';
const CLI_URL = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;
const T0 = Date.parse('2026-05-01T12:00:00.000Z');
const ARCHIVED_AT = '2026-05-01T12:03:00.000Z';
const CASE_MS = 60000;
const HOME_PATH = '/api/v0/sessions/workstreams/home';
const MAIN = uid(1);
const CHILD = uid(11);
const FREE_TARGET = uid(88);
const detailPath = (id) => `/api/v0/sessions/${id}`;

const TICK_SCRIPT = `
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
const env = process.env;
const { runCli } = await import(env.WSR_CLI_URL);
const home = env.WSR_HOME;
const routes = JSON.parse(env.WSR_ROUTES || '{}');
const fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = String(init.method ?? 'GET').toUpperCase();
  const spec = routes[method + ' ' + u.pathname + u.search]
    ?? routes[method + ' ' + u.pathname]
    ?? routes['*'];
  if (!spec) {
    return { ok: false, status: 404, text: async () => '{"error":"unhandled"}' };
  }
  const status = spec.status ?? 200;
  const raw = JSON.stringify(spec.json ?? {});
  return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
};
let seq = Number(env.WSR_UUID_START || 900);
const deps = {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: () => home },
  fs: fsp,
  platform: process.platform,
  env: { FACTORY_API_KEY: '${FAKE_KEY}' },
  fetch,
  now: () => new Date(Number(env.WSR_NOW)),
  randomUUID: () => ['00000000', '0000', '4000', '8000', String(++seq).padStart(12, '0')].join('-'),
};
process.exitCode = await runCli(['tick'], deps);
`;

const live = new Set();

function childEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(FACTORY_|WSR_)/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

function runTickProc(home, { now, routes = {}, uuidStart = 900 } = {}) {
  const env = childEnv({
    HOME: home,
    USERPROFILE: home,
    WSR_CLI_URL: CLI_URL,
    WSR_HOME: home,
    WSR_NOW: String(now),
    WSR_ROUTES: JSON.stringify(routes),
    WSR_UUID_START: String(uuidStart),
  });
  const child = spawn(process.execPath, ['--input-type=module', '-e', TICK_SCRIPT], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 45000,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  live.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      live.delete(child);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-a1-'));
  try {
    return await fn(root);
  } finally {
    for (const c of live) { try { c.kill('SIGKILL'); } catch {} }
    await new Promise((r) => setTimeout(r, 50));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const stateDirOf = (home) => path.join(home, STATE_DIR_NAME);

function archiveMain(home, mainId) {
  const dir = path.join(home, '.' + 'factory', 'sessions', '-tmp-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${mainId}.settings.json`);
  fs.writeFileSync(file, JSON.stringify({
    model: 'm',
    tags: [{ name: 'root' }],
    archivedAt: ARCHIVED_AT,
  }, null, 2));
  return file;
}

function fakeFetch(routes, calls, onFetch) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, path: u.pathname, query: u.search, body };
    calls.push(rec);
    await onFetch?.(rec);
    const handler = routes[`${method} ${u.pathname}${u.search}`]
      ?? routes[`${method} ${u.pathname}`]
      ?? routes['*'];
    if (!handler) {
      return { ok: false, status: 404, text: async () => '{"error":"unhandled"}' };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200;
    const raw = JSON.stringify(spec.json ?? {});
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
}

async function cli(home, argv, { now = T0, routes = {}, ownId, uuidStart = 100, onFetch, extraFs } = {}) {
  const calls = [];
  const out = [];
  const err = [];
  let seq = uuidStart;
  const bin = IS_WIN ? 'C:\\fake-bin' : '/fake-bin';
  const prog = path.join(bin, IS_WIN ? 'droid.exe' : 'droid');
  const baseFs = {
    ...fsp,
    stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
    access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
  };
  const fsDeps = extraFs ? { ...baseFs, ...extraFs } : baseFs;
  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
    fs: fsDeps,
    platform: process.platform,
    env: {
      FACTORY_API_KEY: FAKE_KEY,
      PATH: bin,
      ...(ownId ? { FACTORY_SESSION_ID: ownId } : {}),
    },
    fetch: fakeFetch(routes, calls, onFetch),
    execFile: async () => ({
      stdout: 'Usage: droid exec [options]\n\nAvailable Models:\n  model-a   Model A\n  model-b   Model B\n',
      stderr: '',
    }),
    sleep: async () => {},
    now: () => new Date(now),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  const code = await runCli(argv, deps);
  return { code, out, err, calls };
}

function modelCheckRoutes(sessionId, model) {
  let checkBody = null;
  return {
    [`PATCH ${detailPath(sessionId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(sessionId)}`]: (rec) => {
      if (/^\[wsr\/1 CHECK /.test(rec.body?.text ?? '')) checkBody = rec.body.text;
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(sessionId)}`]: () => ({
      status: 200,
      json: {
        messages: checkBody
          ? [{ role: 'user', seq: 1, text: checkBody }, { role: 'assistant', seq: 2, modelId: model, text: 'ok' }]
          : [],
        pagination: { hasMore: false, nextCursor: null },
      },
    }),
  };
}

const homeList = (...ids) => ({
  status: 200,
  json: {
    workstreams: ids.map((id) => ({
      sessionId: id,
      title: 'Workstream',
      status: 'running',
      access: 'owner',
    })),
    pagination: { hasMore: false, nextCursor: null },
  },
});

const writeCallsOf = (r) => r.calls
  .filter((c) => c.method !== 'GET')
  .map((c) => `${c.method} ${c.path}${c.method === 'POST' ? ` ${/^\[wsr\/1 (\w+) /.exec(c.body?.text ?? c.body?.prompt ?? '')?.[1] ?? '-'}` : ''}`);

test('model set checks state dir immediately before CHECK and stops with CLOSING when state dir and closing project appear after early read', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = path.join(root, 'fresh-race');
    fs.mkdirSync(home, { recursive: true });
    const stateDir = stateDirOf(home);
    assert.equal(fs.existsSync(stateDir), false, 'fresh host must start without state directory');

    const workFile = path.join(root, 'work.txt');
    fs.writeFileSync(workFile, 'Task text\n', 'utf8');

    let between = null;
    let projFile = null;

    const r = await cli(home, ['model', 'set', CHILD, 'model-a', '--force'], {
      ownId: MAIN,
      now: T0,
      routes: modelCheckRoutes(CHILD, 'model-a'),
      onFetch: async (rec) => {
        if (rec.method !== 'PATCH') return;
        assert.equal(fs.existsSync(stateDir), false, 'state directory must still be absent when PATCH runs');

        const startRes = await cli(home, ['start'], {
          ownId: MAIN,
          now: T0 + MIN,
          uuidStart: 200,
          routes: {
            [`GET ${HOME_PATH}`]: homeList(MAIN),
            [`GET ${detailPath(MAIN)}`]: { status: 200, json: { sessionId: MAIN, title: 'MainProj', computerId: 'comp-a' } },
            'GET /api/v0/computers': { status: 200, json: { computers: [{ id: 'comp-a', name: 'Host A' }] } },
          },
        });
        const pDir = path.join(stateDir, 'projects');
        const pName = fs.readdirSync(pDir).find((f) => f.endsWith('.json'));
        projFile = path.join(pDir, pName);

        let assignText = null;
        const addRes = await cli(home, ['team', 'add', '--existing', CHILD, '--model', 'unchanged', '--text-file', workFile], {
          ownId: MAIN,
          now: T0 + MIN,
          uuidStart: 300,
          routes: {
            [`GET ${HOME_PATH}`]: homeList(CHILD),
            [`GET ${detailPath(CHILD)}`]: { status: 200, json: { sessionId: CHILD, title: 'Child', computerId: 'comp-a' } },
            [`POST ${msgsPath(CHILD)}`]: ({ body }) => { assignText = body.text; return { status: 200, json: { ok: true } }; },
          },
        });
        const acceptRes = await cli(home, ['receive', assignText], {
          ownId: CHILD,
          now: T0 + MIN,
          uuidStart: 400,
          routes: { [`POST ${msgsPath(MAIN)}`]: { status: 200, json: { ok: true } } },
        });
        const assignEv = JSON.parse(fs.readFileSync(projFile, 'utf8')).slots[0].events[0];
        const ackRes = await cli(home, ['receive', buildReply({ typ: 'ACK', ref: assignEv.eventId, from: CHILD, target: MAIN })], {
          ownId: MAIN,
          now: T0 + MIN,
          uuidStart: 450,
          routes: { [`POST ${msgsPath(CHILD)}`]: { status: 200, json: { ok: true } } },
        });
        const active = JSON.parse(fs.readFileSync(projFile, 'utf8')).slots[0].state;
        archiveMain(home, MAIN);
        const tickRes = await runTickProc(home, {
          now: T0 + 2 * MIN,
          routes: {
            [`GET ${HOME_PATH}`]: homeList(uid(99)),
            [`POST ${msgsPath(CHILD)}`]: { status: 429, json: {} },
          },
        });
        const afterTick = JSON.parse(fs.readFileSync(projFile, 'utf8'));
        between = {
          start: startRes.code,
          add: addRes.code,
          accept: acceptRes.code,
          ack: ackRes.code,
          active,
          tick: tickRes.code,
          reason: afterTick.closing?.reason,
          seat: afterTick.slots[0].state,
        };
      },
    });

    assert.deepEqual(between, {
      start: EXIT.OK,
      add: EXIT.OK,
      accept: EXIT.OK,
      ack: EXIT.OK,
      active: 'ACTIVE',
      tick: EXIT.OK,
      reason: 'MAIN_ARCHIVED',
      seat: 'RELEASING',
    });
    assert.deepEqual(
      { exit: r.code, writes: writeCallsOf(r) },
      { exit: EXIT.REJECTED, writes: [`PATCH ${detailPath(CHILD)}`] },
    );
    assert.match(r.err.join('\n'), /CLOSING/);
    const finalProj = JSON.parse(fs.readFileSync(projFile, 'utf8'));
    assert.equal(finalProj.slots[0].models.orchestrator, null, 'seat model must remain unrecorded after CLOSING');
  });
});

test('model set on a host with no state directory sends PATCH and CHECK without creating a state directory', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = path.join(root, 'fresh-control');
    fs.mkdirSync(home, { recursive: true });
    const stateDir = stateDirOf(home);
    assert.equal(fs.existsSync(stateDir), false);

    const mutating = [];
    const extraFs = Object.fromEntries(MAY_WRITE_FS_METHODS.map((name) => [name, async (p, ...args) => {
      if (isFsWrite(name, [p, ...args])) mutating.push(`${name}:${p}`);
      return fsp[name](p, ...args);
    }]));

    const r = await cli(home, ['model', 'set', FREE_TARGET, 'model-a', '--force'], {
      ownId: MAIN,
      now: T0,
      routes: modelCheckRoutes(FREE_TARGET, 'model-a'),
      extraFs,
    });

    assert.equal(r.code, EXIT.OK, JSON.stringify(r));
    assert.deepEqual(r.out, ['model set: ok modelId=model-a']);
    assert.deepEqual(writeCallsOf(r), [
      `PATCH ${detailPath(FREE_TARGET)}`,
      `POST ${msgsPath(FREE_TARGET)} CHECK`,
    ]);
    assert.equal(fs.existsSync(stateDir), false, 'model set must not create a state directory when none exists');
    assert.deepEqual(mutating, [], `model set must perform 0 mutating fs calls: ${JSON.stringify(mutating)}`);
  });
});
