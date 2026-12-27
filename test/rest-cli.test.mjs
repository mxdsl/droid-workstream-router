import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_API_BASE,
  DEFAULT_TIMEOUT_MS,
  FALLBACK_STATUSES,
  RestError,
  createRest,
  redact,
} from '../workstream-router/bin/rest.mjs';
import { EXIT, UsageError, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME, acquireLock } from '../workstream-router/bin/state.mjs';
import { makeMutationRecordingFs } from '../test-helpers/recording-fs.mjs';

const ID1 = '11111111-1111-1111-1111-111111111111';
const ID2 = '22222222-2222-2222-2222-222222222222';
const ID3 = '33333333-3333-3333-3333-333333333333';
const COMP1 = 'comp-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const COMP2 = 'comp-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FAKE_KEY = 'test-key-not-real';
const FAKE_FK = 'fk-test-not-real';

function makeFakeFetch(routes = {}, onCall) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, headers, body, signal: init.signal };
    calls.push(rec);
    if (onCall) onCall(rec);

    const key = `${method} ${u.pathname}`;
    const handler = typeof routes === 'function'
      ? routes
      : (routes[key] ?? routes[`${method} ${u.pathname}${u.search}`] ?? routes['*']);
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    if (spec instanceof Error) throw spec;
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

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-rest-'));
  try {
    return await fn(tmp);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

function makeEnv(tmp, { routes = {}, env = {}, listDue, processDue, onFetch, restOptions } = {}) {
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  const recFs = makeMutationRecordingFs({}, { stateDir });
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [];
  let processDueCount = 0;
  const fakeOs = {
    userInfo: () => ({ homedir: tmp, username: 'test' }),
    homedir: () => tmp,
    tmpdir: os.tmpdir,
  };
  const deps = {
    os: fakeOs,
    fs: recFs.fs,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    listDue: listDue ?? (async () => []),
    processDue: processDue ?? (async () => { processDueCount += 1; }),
    ...(restOptions ? { restOptions } : {}),
  };
  return {
    deps,
    out,
    err,
    fsAll: recFs.all,
    fsMutating: recFs.mutating,
    calls: recFetch.calls,
    getProcessDueCount: () => processDueCount,
  };
}

test('rest endpoints', async () => {
  assert.equal(DEFAULT_API_BASE, 'https://api.factory.ai');
  assert.equal(DEFAULT_TIMEOUT_MS, 30000);
  assert.deepEqual(FALLBACK_STATUSES, [400, 403, 404, 405, 501]);

  const { fetch, calls } = makeFakeFetch(() => ({ status: 200, json: { ok: true } }));
  const rest = createRest({ fetch, env: { FACTORY_API_KEY: `  ${FAKE_KEY}  ` } });

  await rest.getHome();
  await rest.listWorkstreams({ limit: 5, skip: undefined });
  await rest.getSession(ID1);
  await rest.getSession(ID1, { computerId: COMP1 });
  await rest.getMessages(ID1);
  await rest.getMessages(ID1, { role: 'assistant', limit: 3 });
  await rest.getComputers();
  await rest.createWorkstream({ title: 'Demo' });
  await rest.postMessage(ID1, 'hello');
  await rest.execute(ID1, 'run it');
  await rest.setModel(ID1, 'opus');
  await rest.deleteSession(ID1, COMP1);

  assert.equal(calls.length, 12);
  for (const c of calls) {
    assert.equal(c.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(c.headers.accept, 'application/json');
  }
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].path, '/api/v0/sessions/workstreams/home');
  assert.equal(calls[0].headers['content-type'], undefined);

  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].path, '/api/v0/sessions/workstreams');
  assert.equal(calls[1].query, '?limit=5');

  assert.equal(calls[2].path, `/api/v0/sessions/${ID1}`);
  assert.equal(calls[2].query, '');
  assert.equal(calls[3].path, `/api/v0/sessions/${ID1}`);
  assert.equal(calls[3].query, `?computerId=${encodeURIComponent(COMP1)}`);

  assert.equal(calls[4].path, `/api/v0/sessions/${ID1}/messages`);
  assert.equal(calls[4].query, '?limit=50');
  assert.equal(calls[5].query, '?role=assistant&limit=3');

  assert.equal(calls[6].path, '/api/v0/computers');

  assert.equal(calls[7].method, 'POST');
  assert.equal(calls[7].path, '/api/v0/sessions/workstreams');
  assert.equal(calls[7].headers['content-type'], 'application/json');
  assert.deepEqual(calls[7].body, { title: 'Demo' });

  assert.equal(calls[8].method, 'POST');
  assert.equal(calls[8].path, `/api/v0/sessions/${ID1}/messages`);
  assert.deepEqual(calls[8].body, { text: 'hello' });

  assert.equal(calls[9].method, 'POST');
  assert.equal(calls[9].path, '/api/v0/droid/execute');
  assert.deepEqual(calls[9].body, { prompt: 'run it', target: { kind: 'session', sessionId: ID1 } });

  assert.equal(calls[10].method, 'PATCH');
  assert.equal(calls[10].path, `/api/v0/sessions/${ID1}`);
  assert.deepEqual(calls[10].body, { sessionSettings: { model: 'opus' } });

  assert.equal(calls[11].method, 'DELETE');
  assert.equal(calls[11].path, `/api/v0/sessions/${ID1}`);
  assert.equal(calls[11].query, `?computerId=${encodeURIComponent(COMP1)}`);

  const before = calls.length;
  assert.throws(() => rest.deleteSession(ID1), TypeError);
  assert.throws(() => rest.deleteSession(ID1, '   '), TypeError);
  assert.throws(() => rest.setModel(ID1, ''), TypeError);
  assert.equal(calls.length, before);

  const noKey = createRest({ fetch, env: {} });
  await assert.rejects(() => noKey.getHome(), (e) => e instanceof RestError && e.code === 'NO_KEY' && e.exitCode === 1);
  assert.throws(
    () => createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_API_BASE_URL: DEFAULT_API_BASE.replace('https:', 'http:') } }),
    (e) => e instanceof RestError && e.code === 'BAD_BASE' && e.exitCode === 2,
  );
});

test('base URL: path prefixes work; a query, a fragment or credentials end with BAD_BASE and never show the address', async () => {
  await withTempHome(async (tmp) => {
    for (const [base, prefix] of [
      ['https://proxy.example.invalid', ''],
      ['https://proxy.example.invalid:8443/team/factory/', '/team/factory'],
    ]) {
      const { fetch, calls } = makeFakeFetch(() => ({ status: 200, json: {} }));
      await createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_API_BASE_URL: base } }).getComputers();
      assert.equal(calls[0].path, `${prefix}/api/v0/computers`, base);
    }
    for (const bad of [
      'https://proxy.example.invalid/base?tenant=marker',
      'https://proxy.example.invalid/base?',
      'https://proxy.example.invalid/base#marker',
      'https://proxy.example.invalid/base#',
      'https://marker:marker@proxy.example.invalid/base',
      'https://marker@proxy.example.invalid',
      'https://:marker@proxy.example.invalid',
    ]) {
      const e = makeEnv(tmp, { env: { FACTORY_API_BASE_URL: bad } });
      assert.equal(await runCli(['list'], e.deps), EXIT.USAGE, bad);
      assert.equal(e.calls.length, 0, bad);
      assert.match(e.err.join('\n'), /^BAD_BASE: /, bad);
      assert.doesNotMatch([...e.out, ...e.err].join('\n'), /marker|proxy\.example/, bad);
    }
  });
});

test('F26 fallback', async () => {
  for (const status of [400, 403, 404, 405, 501]) {
    const { fetch, calls } = makeFakeFetch({
      [`POST /api/v0/sessions/${ID1}/messages`]: { status, json: { error: 'unsupported' } },
      'POST /api/v0/droid/execute': { status: 202, json: { ok: true } },
    });
    const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
    const res = await rest.send(ID1, 'ping');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].path, `/api/v0/sessions/${ID1}/messages`);
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].path, '/api/v0/droid/execute');
    assert.deepEqual(calls[1].body, { prompt: 'ping', target: { kind: 'session', sessionId: ID1 } });
    assert.deepEqual(res, { endpoint: 'execute', status: 202, fallbackFrom: status });
  }
});

test('F26 no fallback', async () => {
  const okMock = makeFakeFetch({ [`POST /api/v0/sessions/${ID1}/messages`]: { status: 201, json: {} } });
  const okRes = await createRest({ fetch: okMock.fetch, env: { FACTORY_API_KEY: FAKE_KEY } }).send(ID1, 'hi');
  assert.equal(okMock.calls.length, 1);
  assert.deepEqual(okRes, { endpoint: 'messages', status: 201 });

  for (const [status, expectedCode] of [[401, 'AUTH'], [429, 'HTTP'], [500, 'HTTP'], [502, 'HTTP'], [503, 'HTTP']]) {
    const { fetch, calls } = makeFakeFetch({
      [`POST /api/v0/sessions/${ID1}/messages`]: { status, json: { message: 'nope' } },
      'POST /api/v0/droid/execute': { status: 200, json: {} },
    });
    const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
    await assert.rejects(
      () => rest.send(ID1, 'hi'),
      (e) => e instanceof RestError && e.code === expectedCode && e.status === status,
    );
    assert.equal(calls.length, 1);
  }

  const netErr = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('conn'), { code: 'ECONNREFUSED' }) });
  const netMock = makeFakeFetch({ [`POST /api/v0/sessions/${ID1}/messages`]: netErr });
  await assert.rejects(
    () => createRest({ fetch: netMock.fetch, env: { FACTORY_API_KEY: FAKE_KEY } }).send(ID1, 'hi'),
    (e) => e instanceof RestError && e.code === 'NETWORK' && e.status === 0 && e.errno === 'ECONNREFUSED',
  );
  assert.equal(netMock.calls.length, 1);

  let cb;
  const toMock = makeFakeFetch({
    [`POST /api/v0/sessions/${ID1}/messages`]: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      cb();
    }),
  });
  const restTo = createRest({
    fetch: toMock.fetch,
    env: { FACTORY_API_KEY: FAKE_KEY },
    setTimeout: (fn) => { cb = fn; return 1; },
    clearTimeout: () => {},
  });
  await assert.rejects(
    () => restTo.send(ID1, 'hi'),
    (e) => e instanceof RestError && e.code === 'TIMEOUT' && e.status === 0,
  );
  assert.equal(toMock.calls.length, 1);
});

test('timeout', async () => {
  const scheduled = [], cleared = [];
  let capturedSignal = null, fire = null;
  const fetchHang = async (_url, init) => {
    capturedSignal = init.signal;
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
  };
  const rest = createRest({
    fetch: fetchHang,
    env: { FACTORY_API_KEY: FAKE_KEY },
    setTimeout: (fn, ms) => { scheduled.push(ms); fire = fn; return 77; },
    clearTimeout: (id) => cleared.push(id),
  });
  const pending = rest.getHome();
  assert.deepEqual(scheduled, [30000]);
  assert.equal(capturedSignal.aborted, false);
  fire();
  assert.equal(capturedSignal.aborted, true);
  await assert.rejects(
    () => pending,
    (e) => e instanceof RestError && e.code === 'TIMEOUT' && e.status === 0 && e.endpoint === '/api/v0/sessions/workstreams/home',
  );
  assert.deepEqual(cleared, [77]);

  const okCleared = [];
  const { fetch: okFetch } = makeFakeFetch({ 'GET /api/v0/computers': { status: 200, json: [] } });
  const restOk = createRest({
    fetch: okFetch,
    env: { FACTORY_API_KEY: FAKE_KEY },
    setTimeout: () => 88,
    clearTimeout: (id) => okCleared.push(id),
  });
  await restOk.getComputers();
  assert.deepEqual(okCleared, [88]);
});

test('F29', async () => {
  const leakBody = `rejected ${FAKE_KEY} and Bearer ${FAKE_KEY} and ${FAKE_FK}`;
  const { fetch } = makeFakeFetch({
    'GET /api/v0/sessions/workstreams/home': { status: 401, json: { error: { message: leakBody } } },
    'GET /api/v0/computers': { status: 500, json: { message: leakBody } },
  });
  const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
  await assert.rejects(
    () => rest.getHome(),
    (e) => {
      assert.ok(e instanceof RestError);
      assert.equal(e.code, 'AUTH');
      assert.equal(e.status, 401);
      assert.equal(e.message.includes(FAKE_KEY), false);
      assert.equal(e.message.includes(FAKE_FK), false);
      assert.equal(e.message.includes('Bearer'), false);
      return true;
    },
  );
  await assert.rejects(
    () => rest.getComputers(),
    (e) => {
      assert.ok(e instanceof RestError);
      assert.equal(e.code, 'HTTP');
      assert.equal(e.status, 500);
      assert.equal(e.message.includes(FAKE_KEY), false);
      assert.equal(e.message.includes(FAKE_FK), false);
      assert.match(e.message, /\[REDACTED\]/);
      return true;
    },
  );

  await withTempHome(async (tmp) => {
    const env = makeEnv(tmp, {
      routes: { 'GET /api/v0/sessions/workstreams/home': { status: 401, text: leakBody } },
    });
    const code = await runCli(['list'], env.deps);
    assert.equal(code, 1);
    assert.ok(env.err.length > 0 && env.err[0].startsWith('AUTH'));
    const allOut = [...env.out, ...env.err].join('\n');
    assert.equal(allOut.includes(FAKE_KEY), false);
    assert.equal(allOut.includes(FAKE_FK), false);
  });
});

test('A13', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(Object.keys(pkg[field] ?? {}).length, 0, `${field} must be empty`);
  }
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const rel of ['workstream-router/bin/rest.mjs', 'workstream-router/bin/wsr.mjs', 'workstream-router/bin/delivery.mjs', 'workstream-router/bin/receive.mjs', 'workstream-router/bin/models.mjs', 'workstream-router/bin/project.mjs', 'workstream-router/bin/questions.mjs', 'workstream-router/bin/handoff.mjs', 'workstream-router/bin/team.mjs', 'workstream-router/bin/maintenance.mjs', 'workstream-router/bin/update-check.mjs']) {
    const src = await fsp.readFile(path.join(root, rel), 'utf8');
    if (rel === 'workstream-router/bin/wsr.mjs') {
      // The CLI entry starts exactly one fixed local command; nothing but that one execFile import may name the module.
      assert.equal(src.split('child_process').length - 1, 1, `${rel} must mention child_process exactly once`);
      assert.ok(src.includes("import { execFile as nodeExecFile } from 'node:child_process';"), `${rel} may import execFile only`);
      assert.equal(src.split('nodeExecFile').length - 1, 2, `${rel} must use the imported execFile exactly once`);
    } else if (rel === 'workstream-router/bin/update-check.mjs') {
      // The update check starts exactly one detached child process; git runs via the single execFile at the CLI entry.
      assert.equal(src.split('child_process').length - 1, 1, `${rel} must mention child_process exactly once`);
      assert.ok(src.includes("import { spawn as nodeSpawn } from 'node:child_process';"), `${rel} may import spawn only`);
      assert.equal(src.split('nodeSpawn').length - 1, 2, `${rel} must use the imported spawn exactly once`);
    } else {
      assert.equal(src.includes('child_process'), false, `${rel} must not mention child_process`);
    }
    const allowedRel = rel === 'workstream-router/bin/update-check.mjs'
      ? ['./state.mjs']
      : rel === 'workstream-router/bin/wsr.mjs'
        ? ['./state.mjs', './rest.mjs', './delivery.mjs', './receive.mjs', './models.mjs', './project.mjs', './questions.mjs', './handoff.mjs', './team.mjs', './maintenance.mjs', './update-check.mjs']
        : ['./state.mjs', './rest.mjs', './delivery.mjs', './receive.mjs', './models.mjs', './project.mjs', './questions.mjs', './handoff.mjs', './team.mjs'];
    for (const m of src.matchAll(importRe)) {
      const spec = m[1] || m[2];
      assert.ok(
        spec.startsWith('node:') || allowedRel.includes(spec),
        `disallowed import "${spec}" in ${rel}`,
      );
    }
  }
});

test('F68 entry order', async () => {
  const assertNoSideEffects = (e) => {
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.calls.filter((c) => c.method !== 'GET').length, 0);
    assert.equal(e.getProcessDueCount(), 0);
  };

  await withTempHome(async (tmp) => {
    const e1 = makeEnv(tmp);
    assert.equal(await runCli(['nope'], e1.deps), EXIT.USAGE);
    assert.equal(e1.fsAll.length, 0);
    assert.equal(e1.calls.length, 0);
    assertNoSideEffects(e1);

    const eBadLimit = makeEnv(tmp);
    assert.equal(await runCli(['list', '--limit', '0'], eBadLimit.deps), EXIT.USAGE);
    assert.equal(eBadLimit.fsAll.length, 0);
    assert.equal(eBadLimit.calls.length, 0);
    assertNoSideEffects(eBadLimit);
  });

  await withTempHome(async (tmp) => {
    const lockDir = path.join(tmp, STATE_DIR_NAME, 'locks', 'state');
    await fsp.mkdir(lockDir, { recursive: true });
    await fsp.writeFile(path.join(lockDir, 'lock.json'), JSON.stringify({ pid: 99999, startedAt: '2026-01-01T00:00:00.000Z' }));

    const eLock = makeEnv(tmp, { routes: { 'GET /api/v0/sessions/workstreams/home': { status: 200, json: [] } } });
    assert.equal(await runCli(['list'], eLock.deps), EXIT.OK);
    assert.doesNotMatch(eLock.err.join('\n'), /LOCK_BUSY/);
    assert.equal(eLock.fsMutating.length, 0);
    assert.equal(eLock.calls.filter((c) => c.method !== 'GET').length, 0);
  });

  await withTempHome(async (tmp) => {
    const eFlag = makeEnv(tmp);
    assert.equal(await runCli(['list', '--state-dir', 'x'], eFlag.deps), EXIT.REJECTED);
    assert.match(eFlag.err.join('\n'), /WRONG_DIRECTORY/);
    assertNoSideEffects(eFlag);

    const eEnv = makeEnv(tmp, { env: { WSR_STATE_DIR: path.join(tmp, 'other') } });
    assert.equal(await runCli(['list'], eEnv.deps), EXIT.REJECTED);
    assert.match(eEnv.err.join('\n'), /WRONG_DIRECTORY/);
    assertNoSideEffects(eEnv);
  });

  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(stateDir, { recursive: true });
    const fmtPath = path.join(stateDir, 'format.json');
    const raw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION + 1, stateDirId: ID1 }), 'utf8');
    await fsp.writeFile(fmtPath, raw);

    const eVer = makeEnv(tmp);
    assert.equal(await runCli(['list'], eVer.deps), EXIT.VERSION);
    assert.deepEqual(await fsp.readFile(fmtPath), raw);
    assertNoSideEffects(eVer);
  });

  await withTempHome(async (tmp) => {
    const eZero = makeEnv(tmp, { routes: { 'GET /api/v0/computers': { status: 200, json: { computers: [] } } } });
    assert.equal(await runCli(['host', 'set', COMP1], eZero.deps), EXIT.REJECTED);
    assert.match(eZero.err.join('\n'), /UNKNOWN_HOST/);
    assert.equal(eZero.calls.length, 1);
    assert.equal(eZero.calls[0].method, 'GET');
    assertNoSideEffects(eZero);

    const eTwo = makeEnv(tmp, {
      routes: { 'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP1 }, { id: COMP1 }] } } },
    });
    assert.equal(await runCli(['host', 'set', COMP1], eTwo.deps), EXIT.REJECTED);
    assert.match(eTwo.err.join('\n'), /UNKNOWN_HOST/);
    assert.equal(eTwo.calls.length, 1);
    assertNoSideEffects(eTwo);
  });

  await withTempHome(async (tmp) => {
    const eDry = makeEnv(tmp, {
      listDue: async () => ['event-alpha'],
      routes: { 'GET /api/v0/sessions/workstreams/home': { status: 200, json: [] } },
    });
    assert.equal(await runCli(['list', '--dry'], eDry.deps), EXIT.OK);
    assert.match(eDry.out.join('\n'), /dry: due events: 1/);
    assert.match(eDry.out.join('\n'), /event-alpha/);
    assert.match(eDry.out.join('\n'), /dry: would run list/);
    assert.equal(eDry.calls.length, 0);
    assertNoSideEffects(eDry);
  });
});

test('F68 valid call', async () => {
  await withTempHome(async (tmp) => {
    const log = [];
    const e = makeEnv(tmp, {
      processDue: async () => { log.push('processDue'); },
      onFetch: (c) => { log.push(`fetch:${c.method} ${c.path}`); },
      routes: { 'GET /api/v0/sessions/workstreams/home': { status: 200, json: [] } },
    });
    assert.equal(await runCli(['list'], e.deps), EXIT.OK);
    assert.equal(log.filter((x) => x === 'processDue').length, 1);
    assert.equal(log[0], 'processDue');
    assert.equal(log[1], 'fetch:GET /api/v0/sessions/workstreams/home');
  });
});

test('F46 --dry', async () => {
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, {
      routes: { 'GET /api/v0/computers': { status: 200, json: [{ computerId: COMP1 }] } },
    });
    assert.equal(await runCli(['host', 'set', COMP1, '--dry'], e.deps), EXIT.OK);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.calls.filter((c) => c.method !== 'GET').length, 0);
    assert.equal(e.getProcessDueCount(), 0);
    await assert.rejects(() => fsp.stat(path.join(tmp, STATE_DIR_NAME, 'config.json')));
  });
});

test('host set', async () => {
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, {
      routes: { 'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP1 }, { computerId: COMP2 }] } } },
    });
    assert.equal(await runCli(['host', 'set', COMP1], e.deps), EXIT.OK);
    assert.deepEqual(e.out, ['host set: ok']);
    assert.equal(e.out.join('\n').includes(COMP1), false);

    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const cfg = JSON.parse(await fsp.readFile(path.join(stateDir, 'config.json'), 'utf8'));
    assert.equal(cfg.hostComputerId, COMP1);
    assert.equal(cfg.formatVersion, FORMAT_VERSION);
    const fmt = JSON.parse(await fsp.readFile(path.join(stateDir, 'format.json'), 'utf8'));
    assert.equal(fmt.formatVersion, FORMAT_VERSION);
    await assert.rejects(() => fsp.lstat(path.join(stateDir, 'locks', 'state')));
  });
});

test('list', async () => {
  await withTempHome(async (tmp) => {
    const grouped = {
      pinned: [{ sessionId: ID1, title: 'Alpha Build', status: 'running', updatedAt: '2026-01-01T00:00:00Z' }],
      active: [
        { id: ID1, title: 'Alpha Dup', status: 'running' },
        { session_id: ID2, name: 'Beta Release', state: 'idle' },
      ],
      sections: [{ items: [{ orchestratorSessionId: ID3, title: 'Gamma Ops', status: 'waiting' }, { title: 'No Id' }] }],
    };
    const e1 = makeEnv(tmp, { routes: { 'GET /api/v0/sessions/workstreams/home': { status: 200, json: grouped } } });
    assert.equal(await runCli(['list'], e1.deps), EXIT.OK);
    assert.deepEqual(e1.out, [
      `${ID1}  running  Alpha Build`,
      `${ID2}  idle  Beta Release`,
      `${ID3}  waiting  Gamma Ops`,
    ]);

    const eSearch = makeEnv(tmp, { routes: { 'GET /api/v0/sessions/workstreams/home': { status: 200, json: grouped } } });
    assert.equal(await runCli(['list', '--search', 'beta'], eSearch.deps), EXIT.OK);
    assert.deepEqual(eSearch.out, [`${ID2}  idle  Beta Release`]);

    const eLimit = makeEnv(tmp, { routes: { 'GET /api/v0/sessions/workstreams/home': { status: 200, json: grouped } } });
    assert.equal(await runCli(['list', '--limit', '2', '--json'], eLimit.deps), EXIT.OK);
    const parsed = JSON.parse(eLimit.out[0]);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].sessionId, ID1);
    assert.equal(parsed.items[1].sessionId, ID2);

    const eFallback = makeEnv(tmp, {
      routes: {
        'GET /api/v0/sessions/workstreams/home': { status: 404, json: { error: 'not found' } },
        'GET /api/v0/sessions/workstreams': { status: 200, json: { workstreams: [{ sessionId: ID2, title: 'Fallback Item', status: 'active' }] } },
      },
    });
    assert.equal(await runCli(['list'], eFallback.deps), EXIT.OK);
    assert.deepEqual(eFallback.out, [`${ID2}  active  Fallback Item`]);
    assert.equal(eFallback.calls[0].path, '/api/v0/sessions/workstreams/home');
    assert.equal(eFallback.calls[1].path, '/api/v0/sessions/workstreams');
  });
});

test('status/replies', async () => {
  await withTempHome(async (tmp) => {
    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: ID1, title: 'Shared Workstream One', status: 'active' },
            { sessionId: ID2, title: 'Shared Workstream Two', status: 'idle' },
          ],
        },
      },
      [`GET /api/v0/sessions/${ID1}`]: {
        status: 200,
        json: { title: 'Shared Workstream One', status: 'active', updatedAt: '2026-01-03T10:00:00Z' },
      },
      [`GET /api/v0/sessions/${ID1}/messages`]: {
        status: 200,
        json: {
          messages: [
            { role: 'user', text: 'question' },
            { role: 'assistant', content: [{ text: 'part one' }, { text: 'part two' }] },
          ],
        },
      },
      [`GET /api/v0/sessions/${ID2}`]: {
        status: 200,
        json: { title: 'Shared Workstream Two', status: 'idle', updatedAt: '2026-01-03T11:00:00Z' },
      },
      [`GET /api/v0/sessions/${ID2}/messages`]: { status: 403, json: { error: 'forbidden' } },
    };

    const eUuid = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1], eUuid.deps), EXIT.OK);
    assert.equal(eUuid.calls[0].path, `/api/v0/sessions/${ID1}`);
    assert.match(eUuid.out.join('\n'), /title: Shared Workstream One/);
    assert.match(eUuid.out.join('\n'), /latest: part one\n  part two/);

    const eAmb = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'Shared Workstream'], eAmb.deps), EXIT.USAGE);
    const ambErr = eAmb.err.join('\n');
    assert.match(ambErr, new RegExp(`  - ${ID1}  Shared Workstream One`));
    assert.match(ambErr, new RegExp(`  - ${ID2}  Shared Workstream Two`));

    const eMiss = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'nonexistent'], eMiss.deps), EXIT.FAIL);
    assert.match(eMiss.err.join('\n'), /no workstream matched "nonexistent"/);

    const e403 = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID2], e403.deps), EXIT.OK);
    assert.match(e403.out.join('\n'), /note:/);

    const e401 = makeEnv(tmp, {
      routes: {
        ...routes,
        [`GET /api/v0/sessions/${ID2}/messages`]: { status: 401, json: { error: 'unauth' } },
      },
    });
    assert.equal(await runCli(['status', ID2], e401.deps), EXIT.FAIL);
    assert.ok(e401.err[0].startsWith('AUTH'));

    const eExact = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'shared workstream one', '--json'], eExact.deps), EXIT.OK);
    const stJson = JSON.parse(eExact.out[0]);
    assert.equal(stJson.sessionId, ID1);
    assert.equal(stJson.latestAssistant, 'part one\npart two');
    assert.equal(stJson.note, null);

    const eOrder = makeEnv(tmp, {
      routes: {
        ...routes,
        [`GET /api/v0/sessions/${ID1}/messages`]: {
          status: 200,
          json: [
            { role: 'assistant', text: 'newest', createdAt: '2026-01-03T10:05:00Z' },
            { role: 'assistant', text: '   ', createdAt: '2026-01-03T10:06:00Z' },
            { role: 'assistant', text: 'older', createdAt: '2026-01-03T10:00:00Z' },
          ],
        },
      },
    });
    assert.equal(await runCli(['status', ID1, '--json'], eOrder.deps), EXIT.OK);
    assert.equal(JSON.parse(eOrder.out[0]).latestAssistant, 'newest');

    const eRep = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1, '--limit', '5'], eRep.deps), EXIT.OK);
    assert.equal(eRep.calls[0].query, '?limit=5');
    assert.deepEqual(eRep.out, ['[user] question', '[assistant] part one\n  part two']);

    const eRepJson = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1, '--json'], eRepJson.deps), EXIT.OK);
    assert.equal(eRepJson.calls[0].query, '?limit=10');
    assert.deepEqual(JSON.parse(eRepJson.out[0]), {
      sessionId: ID1,
      messages: [
        { role: 'user', text: 'question' },
        { role: 'assistant', text: 'part one\npart two' },
      ],
    });
  });
});

test('V1 host set rejects bad config.json before dry and processDue', async () => {
  const routes = { 'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP1 }] } } };
  const assertReadOnly = (e) => {
    assert.equal(e.getProcessDueCount(), 0);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.calls.filter((c) => c.method !== 'GET').length, 0);
  };

  for (const raw of [JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }), '{invalid', '[]']) {
    await withTempHome(async (tmp) => {
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      await fsp.mkdir(stateDir, { recursive: true });
      const cfgPath = path.join(stateDir, 'config.json');
      await fsp.writeFile(cfgPath, raw, 'utf8');

      const e = makeEnv(tmp, { routes });
      assert.equal(await runCli(['host', 'set', COMP1], e.deps), EXIT.VERSION);
      assert.match(e.err.join('\n'), /FORMATVERSION/);
      assertReadOnly(e);
      assert.equal(await fsp.readFile(cfgPath, 'utf8'), raw);

      const eDry = makeEnv(tmp, { routes });
      assert.equal(await runCli(['host', 'set', COMP1, '--dry'], eDry.deps), EXIT.VERSION);
      assert.match(eDry.err.join('\n'), /FORMATVERSION/);
      assertReadOnly(eDry);
    });
  }

  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { routes });
    const origRead = e.deps.fs.readFile;
    e.deps.fs.readFile = async (p, ...rest) => {
      if (String(p).endsWith('config.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return origRead(p, ...rest);
    };
    assert.equal(await runCli(['host', 'set', COMP1], e.deps), EXIT.NOT_WRITABLE);
    assert.match(e.err.join('\n'), /NOT_WRITABLE/);
    assertReadOnly(e);
  });
});

test('V2 status/replies resolve target in step 4 before dry and processDue', async () => {
  await withTempHome(async (tmp) => {
    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: ID1, title: 'Demo One', status: 'active' },
            { sessionId: ID2, title: 'Demo Two', status: 'idle' },
          ],
        },
      },
      [`GET /api/v0/sessions/${ID1}`]: { status: 200, json: { title: 'Demo One', status: 'active' } },
      [`GET /api/v0/sessions/${ID1}/messages`]: { status: 200, json: { messages: [{ role: 'assistant', text: 'ok' }] } },
    };
    const assertReadOnly = (e) => {
      assert.equal(e.getProcessDueCount(), 0);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.calls.filter((c) => c.method !== 'GET').length, 0);
    };

    for (const cmd of ['status', 'replies']) {
      const eAmb = makeEnv(tmp, { routes });
      assert.equal(await runCli([cmd, 'Demo'], eAmb.deps), EXIT.USAGE);
      assert.match(eAmb.err.join('\n'), new RegExp(`${ID1}  Demo One`));
      assert.match(eAmb.err.join('\n'), new RegExp(`${ID2}  Demo Two`));
      assertReadOnly(eAmb);

      const eMiss = makeEnv(tmp, { routes });
      assert.equal(await runCli([cmd, 'Missing'], eMiss.deps), EXIT.FAIL);
      assert.match(eMiss.err.join('\n'), /no workstream matched "Missing"/);
      assertReadOnly(eMiss);

      const eDry = makeEnv(tmp, { routes });
      assert.equal(await runCli([cmd, 'Demo One', '--dry'], eDry.deps), EXIT.OK);
      assert.match(eDry.out.join('\n'), new RegExp(`dry: would run ${cmd}`));
      assert.equal(eDry.calls.length, 1);
      assertReadOnly(eDry);
    }

    const log = [];
    const eOk = makeEnv(tmp, {
      routes,
      processDue: async () => { log.push('processDue'); },
      onFetch: (c) => { log.push(`${c.method} ${c.path}`); },
    });
    assert.equal(await runCli(['status', 'Demo One'], eOk.deps), EXIT.OK);
    assert.equal(log.filter((x) => x === 'processDue').length, 1);
    assert.equal(log.filter((x) => x === 'GET /api/v0/sessions/workstreams/home').length, 1);
    assert.ok(log.indexOf('processDue') < log.indexOf(`GET /api/v0/sessions/${ID1}`));
  });
});

test('V3 --search and --limit reject option-like separate values', async () => {
  await withTempHome(async (tmp) => {
    for (const argv of [
      ['list', '--search', '--dry'],
      ['list', '--search', '--json'],
      ['list', '--limit', '--dry'],
      ['replies', 'X', '--limit', '--json'],
    ]) {
      const e = makeEnv(tmp);
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE);
      assert.equal(e.calls.length, 0);
      assert.equal(e.getProcessDueCount(), 0);
      assert.equal(e.fsAll.length, 0);
    }

    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: ID1, title: 'flag --dry test', status: 'active' },
            { sessionId: ID2, title: 'other', status: 'idle' },
          ],
        },
      },
    };
    const eEq = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--search=--dry'], eEq.deps), EXIT.OK);
    assert.deepEqual(eEq.out, [`${ID1}  active  flag --dry test`]);

    const eEmpty = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--search='], eEmpty.deps), EXIT.OK);
    assert.equal(eEmpty.out.length, 2);
  });
});

test('N1 sanitizes control characters and newlines in human output and errors', async () => {
  const CTRL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
  const badTitle = 't\u001b[2K\u001b[1Afake';
  const badStatus = 'active\u0007';
  const badText = 'done\u001b]52;c;ZWNobw==\u0007\n[user] spoofed';
  const badErr = 'boom\u001b]0;title\u0007';

  await withTempHome(async (tmp) => {
    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: ID1, title: badTitle, status: badStatus },
            { sessionId: ID2, title: `${badTitle} 2`, status: badStatus },
          ],
        },
      },
      [`GET /api/v0/sessions/${ID1}`]: { status: 200, json: { title: badTitle, status: badStatus, updatedAt: '2026-01-03\nfake' } },
      [`GET /api/v0/sessions/${ID1}/messages`]: {
        status: 200,
        json: { messages: [{ role: 'assistant', text: badText }] },
      },
    };

    const eList = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list'], eList.deps), EXIT.OK);
    for (const line of eList.out.join('\n').split('\n')) assert.equal(CTRL_RE.test(line), false);

    const eListJson = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--json'], eListJson.deps), EXIT.OK);
    assert.equal(JSON.parse(eListJson.out[0]).items[0].title, badTitle);
    assert.equal(JSON.parse(eListJson.out[0]).items[0].status, badStatus);

    const eStatus = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1], eStatus.deps), EXIT.OK);
    const statusLines = eStatus.out.join('\n').split('\n');
    for (const line of statusLines) assert.equal(CTRL_RE.test(line), false);
    assert.equal(statusLines.some((l) => l.startsWith('[user]')), false);
    assert.ok(statusLines.includes('  [user] spoofed'));

    const eStatusJson = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1, '--json'], eStatusJson.deps), EXIT.OK);
    const sj = JSON.parse(eStatusJson.out[0]);
    assert.equal(sj.title, badTitle);
    assert.equal(sj.status, badStatus);
    assert.equal(sj.latestAssistant, badText);

    const eRep = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1], eRep.deps), EXIT.OK);
    const repLines = eRep.out.join('\n').split('\n');
    for (const line of repLines) assert.equal(CTRL_RE.test(line), false);
    assert.equal(repLines.some((l) => l.startsWith('[user]')), false);
    assert.ok(repLines.includes('  [user] spoofed'));

    const eRepJson = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1, '--json'], eRepJson.deps), EXIT.OK);
    assert.equal(JSON.parse(eRepJson.out[0]).messages[0].text, badText);

    const eAmb = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'fake'], eAmb.deps), EXIT.USAGE);
    for (const line of eAmb.err.join('\n').split('\n')) assert.equal(CTRL_RE.test(line), false);

    const eDry = makeEnv(tmp, { listDue: async () => ['evt\u001b[31m\nspoof'] });
    assert.equal(await runCli(['list', '--dry'], eDry.deps), EXIT.OK);
    for (const line of eDry.out.join('\n').split('\n')) assert.equal(CTRL_RE.test(line), false);
    assert.equal(eDry.out[1].includes('\n'), false);

    const e500 = makeEnv(tmp, { routes: { 'GET /api/v0/sessions/workstreams/home': { status: 500, text: badErr } } });
    assert.equal(await runCli(['list'], e500.deps), EXIT.FAIL);
    for (const line of e500.err.join('\n').split('\n')) assert.equal(CTRL_RE.test(line), false);
    assert.match(e500.err.join('\n'), /boom/);
  });
});

test('V4 --search allows single-dash literal values and still rejects -- options', async () => {
  await withTempHome(async (tmp) => {
    for (const argv of [
      ['list', '--search', '--dry'],
      ['list', '--search', '--json'],
      ['list', '--limit', '--dry'],
      ['replies', 'X', '--limit', '--json'],
    ]) {
      const e = makeEnv(tmp);
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE);
      assert.equal(e.calls.length, 0);
      assert.equal(e.getProcessDueCount(), 0);
    }

    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: 'ws1', title: 'Release - smoke', status: 'active' },
            { sessionId: 'ws2', title: 'Hotfix -x item', status: 'idle' },
            { sessionId: 'ws3', title: 'Plain item', status: 'idle' },
          ],
        },
      },
    };

    const eDash = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--search', '-'], eDash.deps), EXIT.OK);
    assert.deepEqual(eDash.out, ['ws1  active  Release - smoke', 'ws2  idle  Hotfix -x item']);

    const eDashX = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--search', '-x'], eDashX.deps), EXIT.OK);
    assert.deepEqual(eDashX.out, ['ws2  idle  Hotfix -x item']);
  });
});

test('N2 sanitizes Unicode line separators and bidi controls in human output and errors', async () => {
  const UNI_RE = /[\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
  const badTitle = 'abc\u202egnp.exe\u2066x\u2069';
  const badStatus = 'active\u200e\u200f';
  const badText = 'done\u2028[user] spoofed\u2029[user] again';
  const badErr = 'boom\u2028line\u202erev\u200e\u2066x\u2069';

  await withTempHome(async (tmp) => {
    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: ID1, title: badTitle, status: badStatus },
            { sessionId: ID2, title: `${badTitle} 2`, status: badStatus },
          ],
        },
      },
      [`GET /api/v0/sessions/${ID1}`]: { status: 200, json: { title: badTitle, status: badStatus, updatedAt: '2026-01-03' } },
      [`GET /api/v0/sessions/${ID1}/messages`]: {
        status: 200,
        json: { messages: [{ role: 'assistant', text: badText }] },
      },
    };
    const checkClean = (e) => {
      for (const line of [...e.out, ...e.err].join('\n').split('\n')) assert.equal(UNI_RE.test(line), false);
    };

    const eList = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list'], eList.deps), EXIT.OK);
    checkClean(eList);
    assert.ok(eList.out[0].includes('\ufffd'));

    const eStatus = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1], eStatus.deps), EXIT.OK);
    checkClean(eStatus);
    assert.ok(eStatus.out.join('\n').includes('\ufffd'));

    const eRep = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1], eRep.deps), EXIT.OK);
    checkClean(eRep);
    assert.ok(eRep.out.join('\n').includes('\ufffd'));

    const eAmb = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'abc'], eAmb.deps), EXIT.USAGE);
    checkClean(eAmb);

    const e500 = makeEnv(tmp, { routes: { 'GET /api/v0/sessions/workstreams/home': { status: 500, text: badErr } } });
    assert.equal(await runCli(['list'], e500.deps), EXIT.FAIL);
    checkClean(e500);
    assert.match(e500.err.join('\n'), /boomlinerevx/);
  });
});

test('N3 escapes C1, line separators, and bidi controls in --json output without altering parsed values', async () => {
  const RAW_UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
  const badTitle = 't\u009b2J\u2028\u202e\u007f\u200e\u2066x\u2069';
  const badText = 'm\u009b2J\u2028line\u2029\u202e\u001b[0m\nend';

  await withTempHome(async (tmp) => {
    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: ID1, title: badTitle, status: 'active' }] },
      },
      [`GET /api/v0/sessions/${ID1}`]: { status: 200, json: { title: badTitle, status: 'active', updatedAt: '2026-01-03' } },
      [`GET /api/v0/sessions/${ID1}/messages`]: {
        status: 200,
        json: { messages: [{ role: 'assistant', text: badText }] },
      },
    };

    const eList = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--json'], eList.deps), EXIT.OK);
    assert.equal(RAW_UNSAFE_RE.test(eList.out[0]), false);
    assert.ok(eList.out[0].includes('\\u009b') && eList.out[0].includes('\\u2028') && eList.out[0].includes('\\u202e'));
    assert.equal(JSON.parse(eList.out[0]).items[0].title, badTitle);

    const eStatus = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1, '--json'], eStatus.deps), EXIT.OK);
    assert.equal(RAW_UNSAFE_RE.test(eStatus.out[0]), false);
    assert.ok(eStatus.out[0].includes('\\u009b') && eStatus.out[0].includes('\\u2028') && eStatus.out[0].includes('\\u202e'));
    const sj = JSON.parse(eStatus.out[0]);
    assert.equal(sj.title, badTitle);
    assert.equal(sj.latestAssistant, badText);

    const eRep = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1, '--json'], eRep.deps), EXIT.OK);
    assert.equal(RAW_UNSAFE_RE.test(eRep.out[0]), false);
    assert.ok(eRep.out[0].includes('\\u009b') && eRep.out[0].includes('\\u2028') && eRep.out[0].includes('\\u202e'));
    assert.equal(JSON.parse(eRep.out[0]).messages[0].text, badText);
  });
});

test('V5 filters Cc/Cf/Zl/Zp by Unicode category while keeping ZWJ/ZWNJ intact', async () => {
  const CAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  const isCleanLine = (line) => !CAT_RE.test(line.replace(/[\u200c\u200d]/g, ''));
  const ZWJ_EMOJI = '\u{1F469}\u200D\u{1F4BB}';
  const badTitle = `a\u061cb\u200bc\ufeffd\u00ade\u2028f\u202eg\u009bh ${ZWJ_EMOJI}`;
  const badText = `line1\u061c\u200b\ufeff\u00ad\u2028\u202e\u009b ${ZWJ_EMOJI}\nline2`;
  const badErr = `err\u061c\u200b\ufeff\u00ad\u2028\u202e\u009b ${ZWJ_EMOJI}`;

  await withTempHome(async (tmp) => {
    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: ID1, title: badTitle, status: 'active\u061c' }] },
      },
      [`GET /api/v0/sessions/${ID1}`]: { status: 200, json: { title: badTitle, status: 'active\u061c', updatedAt: '2026-01-03' } },
      [`GET /api/v0/sessions/${ID1}/messages`]: { status: 200, json: { messages: [{ role: 'assistant', text: badText }] } },
    };

    const eList = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list'], eList.deps), EXIT.OK);
    for (const line of eList.out.join('\n').split('\n')) assert.equal(isCleanLine(line), true);
    assert.ok(eList.out.join('\n').includes(ZWJ_EMOJI));

    const eListJson = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--json'], eListJson.deps), EXIT.OK);
    assert.equal(isCleanLine(eListJson.out[0]), true);
    for (const esc of ['\\u061c', '\\u200b', '\\ufeff', '\\u00ad', '\\u2028', '\\u202e', '\\u009b']) {
      assert.ok(eListJson.out[0].includes(esc));
    }
    assert.equal(JSON.parse(eListJson.out[0]).items[0].title, badTitle);

    const eStatus = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1], eStatus.deps), EXIT.OK);
    for (const line of eStatus.out.join('\n').split('\n')) assert.equal(isCleanLine(line), true);
    assert.ok(eStatus.out.join('\n').includes(ZWJ_EMOJI));

    const eStatusJson = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1, '--json'], eStatusJson.deps), EXIT.OK);
    assert.equal(isCleanLine(eStatusJson.out[0]), true);
    const sj = JSON.parse(eStatusJson.out[0]);
    assert.equal(sj.title, badTitle);
    assert.equal(sj.latestAssistant, badText);

    const eRep = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1], eRep.deps), EXIT.OK);
    for (const line of eRep.out.join('\n').split('\n')) assert.equal(isCleanLine(line), true);
    assert.ok(eRep.out.join('\n').includes(ZWJ_EMOJI));

    const eRepJson = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1, '--json'], eRepJson.deps), EXIT.OK);
    assert.equal(isCleanLine(eRepJson.out[0]), true);
    assert.equal(JSON.parse(eRepJson.out[0]).messages[0].text, badText);

    const e500 = makeEnv(tmp, { routes: { 'GET /api/v0/sessions/workstreams/home': { status: 500, text: badErr } } });
    assert.equal(await runCli(['list'], e500.deps), EXIT.FAIL);
    for (const line of e500.err.join('\n').split('\n')) assert.equal(isCleanLine(line), true);
  });
});

test('V6 sanitizes usage and error messages on stderr while keeping line breaks', async () => {
  const CAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  const checkStderr = (e) => {
    assert.ok(e.err.length > 0);
    for (const line of e.err.join('\n').split('\n')) {
      assert.equal(CAT_RE.test(line.replace(/[\u200c\u200d]/g, '')), false);
    }
  };

  await withTempHome(async (tmp) => {
    const eLimit = makeEnv(tmp);
    assert.equal(await runCli(['list', '--limit', '12\u2028'], eLimit.deps), EXIT.USAGE);
    checkStderr(eLimit);
    assert.ok(eLimit.err.join('\n').includes('12\ufffd'));

    const eOpt = makeEnv(tmp);
    assert.equal(await runCli(['list', '--bogus\u202e'], eOpt.deps), EXIT.USAGE);
    checkStderr(eOpt);
    assert.ok(eOpt.err.join('\n').includes('--bogus\ufffd'));

    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: ID1, title: 'x\u061c alpha', status: 'active' },
            { sessionId: ID2, title: 'x\u061c beta', status: 'idle' },
          ],
        },
      },
    };
    const eAmb = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'x\u061c'], eAmb.deps), EXIT.USAGE);
    checkStderr(eAmb);
    const lines = eAmb.err.join('\n').split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[1], new RegExp(`  - ${ID1}  x\ufffd alpha`));
    assert.match(lines[2], new RegExp(`  - ${ID2}  x\ufffd beta`));
  });
});

test('N5 redacts keys and fk- tokens split by control, format, or line-separator chars', async () => {
  const CAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  const leakBody = 'a test-ke\u200ey-not-real b test-key\u2028-not-real c test-key\n-not-real d test-k\u0007ey-not-real e fk-test\u200e-not-real';
  const assertRedacted = (msg) => {
    assert.equal(msg.includes('test-key'), false);
    assert.equal(msg.includes('not-real'), false);
    assert.equal(msg.includes('fk-test'), false);
    assert.match(msg, /\[REDACTED\]/);
    for (const line of msg.split('\n')) assert.equal(CAT_RE.test(line.replace(/[\u200c\u200d]/g, '')), false);
  };

  const { fetch } = makeFakeFetch({ 'GET /api/v0/computers': { status: 500, text: leakBody } });
  const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
  await assert.rejects(
    () => rest.getComputers(),
    (e) => {
      assert.ok(e instanceof RestError);
      assert.equal(e.code, 'HTTP');
      assert.equal(e.status, 500);
      assertRedacted(e.message);
      return true;
    },
  );

  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, {
      routes: { 'GET /api/v0/sessions/workstreams/home': { status: 500, text: leakBody } },
    });
    assert.equal(await runCli(['list'], e.deps), EXIT.FAIL);
    assertRedacted(e.err.join('\n'));
  });
});

test('V6b keeps usage and error output single-line while preserving ambiguous candidate lines', async () => {
  const CAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  const checkSingleLine = (e) => {
    assert.equal(e.err.length, 1);
    assert.equal(e.err[0].includes('\n'), false);
    assert.equal(CAT_RE.test(e.err[0].replace(/[\u200c\u200d]/g, '')), false);
  };

  await withTempHome(async (tmp) => {
    const eLimit = makeEnv(tmp);
    assert.equal(await runCli(['list', '--limit', '12\n'], eLimit.deps), EXIT.USAGE);
    checkSingleLine(eLimit);
    assert.ok(eLimit.err[0].includes('12\ufffd'));

    const eOpt = makeEnv(tmp);
    assert.equal(await runCli(['list', '--bogus\nX'], eOpt.deps), EXIT.USAGE);
    checkSingleLine(eOpt);
    assert.ok(eOpt.err[0].includes('--bogus\ufffdX'));

    const eSearch = makeEnv(tmp);
    assert.equal(await runCli(['list', '--search'], eSearch.deps), EXIT.USAGE);
    checkSingleLine(eSearch);

    for (const argv of [['list', '--state-dir', 'dir\nspoof'], ['list', '--state-dir=dir\nspoof']]) {
      const eDir = makeEnv(tmp);
      assert.equal(await runCli(argv, eDir.deps), EXIT.REJECTED);
      checkSingleLine(eDir);
    }

    const routes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: ID1, title: 'a\nb one', status: 'active' },
            { sessionId: ID2, title: 'a\nb two', status: 'idle' },
          ],
        },
      },
    };
    const eMiss = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'miss\nspoof'], eMiss.deps), EXIT.FAIL);
    checkSingleLine(eMiss);
    assert.ok(eMiss.err[0].includes('miss\ufffdspoof'));

    const eAmb = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'a\nb'], eAmb.deps), EXIT.USAGE);
    const lines = eAmb.err.join('\n').split('\n');
    assert.equal(lines.length, 3);
    for (const line of lines) assert.equal(CAT_RE.test(line.replace(/[\u200c\u200d]/g, '')), false);
    assert.match(lines[0], /ambiguous target "a\ufffdb":/);
    assert.match(lines[1], new RegExp(`  - ${ID1}  a\ufffdb one`));
    assert.match(lines[2], new RegExp(`  - ${ID2}  a\ufffdb two`));
  });
});

test('N5b redacts keys split by JSON escape sequences in raw and message HTTP error bodies', async () => {
  const CAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  const bodies = [
    '{"detail":"bad test-key\\n-not-real"}',
    '{"detail":"bad test-ke\\u200ey-not-real"}',
    '{"message":"bad test-key\\n-not-real"}',
    '{"message":"bad test-ke\\u200ey-not-real"}',
  ];
  const assertRedacted = (msg) => {
    assert.equal(msg.includes('test-key'), false);
    assert.equal(msg.includes('not-real'), false);
    assert.equal(msg.includes('test-ke'), false);
    assert.match(msg, /\[REDACTED\]/);
    for (const line of msg.split('\n')) assert.equal(CAT_RE.test(line.replace(/[\u200c\u200d]/g, '')), false);
  };

  for (const rawBody of bodies) {
    const { fetch } = makeFakeFetch({ 'GET /api/v0/computers': { status: 500, text: rawBody } });
    const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
    await assert.rejects(
      () => rest.getComputers(),
      (e) => {
        assert.ok(e instanceof RestError);
        assert.equal(e.code, 'HTTP');
        assert.equal(e.status, 500);
        assertRedacted(e.message);
        return true;
      },
    );

    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, {
        routes: { 'GET /api/v0/sessions/workstreams/home': { status: 500, text: rawBody } },
      });
      assert.equal(await runCli(['list'], e.deps), EXIT.FAIL);
      assertRedacted(e.err.join('\n'));
    });
  }
});

test('N7 redacts API keys and fk- tokens in human, --json, and --dry stdout', async () => {
  const secretText = `leak ${FAKE_KEY} and test-ke\u200ey-not-real and ${FAKE_FK}`;
  const routes = {
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: { workstreams: [{ sessionId: ID1, title: secretText, status: `active ${FAKE_KEY}` }] },
    },
    [`GET /api/v0/sessions/${ID1}`]: {
      status: 200,
      json: { title: secretText, status: `active ${FAKE_KEY}`, updatedAt: '2026-01-03T10:00:00Z' },
    },
    [`GET /api/v0/sessions/${ID1}/messages`]: {
      status: 200,
      json: {
        messages: [
          { role: 'user', text: `reply ${secretText}` },
          { role: 'assistant', text: `latest ${secretText}` },
        ],
      },
    },
  };
  const assertClean = (out, isJson = false) => {
    const text = out.join('\n');
    assert.equal(text.includes('test-key'), false);
    assert.equal(text.includes('not-real'), false);
    assert.equal(text.includes('test-ke'), false);
    assert.equal(text.includes('fk-test'), false);
    assert.match(text, /\[REDACTED\]/);
    if (isJson) {
      assert.ok(out.length > 0);
      for (const line of out) assert.ok(JSON.parse(line));
    }
  };

  await withTempHome(async (tmp) => {
    for (const [argv, isJson] of [
      [['list'], false],
      [['list', '--json'], true],
      [['status', ID1], false],
      [['status', ID1, '--json'], true],
      [['replies', ID1], false],
      [['replies', ID1, '--json'], true],
    ]) {
      const e = makeEnv(tmp, { routes });
      assert.equal(await runCli(argv, e.deps), EXIT.OK);
      assertClean(e.out, isJson);
    }

    const eDry = makeEnv(tmp, { routes, listDue: async () => [secretText] });
    assert.equal(await runCli(['list', '--dry'], eDry.deps), EXIT.OK);
    assertClean(eDry.out, false);
  });
});

test('V7 redacts --json string values before serialization without breaking JSON escapes', async () => {
  const tokenText = `${FAKE_FK}"quoted ${FAKE_FK}\nnext ${FAKE_FK}\\path`;
  const formFeedTitle = 'a\u000ck-abc';
  const routes = {
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: ID1, title: tokenText, status: 'active' },
          { sessionId: ID2, title: formFeedTitle, status: 'idle' },
        ],
      },
    },
    [`GET /api/v0/sessions/${ID1}`]: {
      status: 200,
      json: { title: tokenText, status: 'active', updatedAt: '2026-01-03T10:00:00Z' },
    },
    [`GET /api/v0/sessions/${ID2}`]: {
      status: 200,
      json: { title: formFeedTitle, status: 'idle', updatedAt: '2026-01-03T10:00:00Z' },
    },
    [`GET /api/v0/sessions/${ID1}/messages`]: {
      status: 200,
      json: {
        messages: [
          { role: 'user', text: `reply ${tokenText}` },
          { role: 'assistant', text: `latest ${tokenText}` },
        ],
      },
    },
    [`GET /api/v0/sessions/${ID2}/messages`]: {
      status: 200,
      json: { messages: [] },
    },
  };
  const parseAll = (out) => {
    assert.ok(out.length > 0);
    return out.map((line) => {
      assert.equal(line.includes('fk-test'), false);
      return JSON.parse(line);
    });
  };
  const assertTokenRedacted = (val) => {
    assert.equal(val.includes('fk-test'), false);
    assert.ok(val.includes('[REDACTED]"quoted'));
    assert.ok(val.includes('[REDACTED]\nnext'));
    assert.ok(val.includes('[REDACTED]'));
    assert.equal(val.split('[REDACTED]').length - 1, 3);
  };

  await withTempHome(async (tmp) => {
    const eList = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--json'], eList.deps), EXIT.OK);
    const [listData] = parseAll(eList.out);
    assertTokenRedacted(listData.items[0].title);
    assert.equal(listData.items[1].title, formFeedTitle);

    const eStatus1 = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID1, '--json'], eStatus1.deps), EXIT.OK);
    const [st1] = parseAll(eStatus1.out);
    assertTokenRedacted(st1.title);
    assertTokenRedacted(st1.latestAssistant);

    const eStatus2 = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', ID2, '--json'], eStatus2.deps), EXIT.OK);
    const [st2] = parseAll(eStatus2.out);
    assert.equal(st2.title, formFeedTitle);

    const eRep = makeEnv(tmp, { routes });
    assert.equal(await runCli(['replies', ID1, '--json'], eRep.deps), EXIT.OK);
    const [rep] = parseAll(eRep.out);
    assertTokenRedacted(rep.messages[0].text);
    assertTokenRedacted(rep.messages[1].text);
  });
});

test('C1 redacts API keys and fk- tokens in stderr candidate lines and error messages', async () => {
  const routes = {
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: ID1, title: `shared ${FAKE_KEY}`, status: 'active' },
          { sessionId: ID2, title: `shared ${FAKE_FK}`, status: 'idle' },
        ],
      },
    },
  };
  const assertStderrRedacted = (err) => {
    const text = err.join('\n');
    assert.equal(text.includes('test-key'), false);
    assert.equal(text.includes('not-real'), false);
    assert.equal(text.includes('fk-test'), false);
    assert.ok(text.includes('[REDACTED]'));
    return text;
  };

  await withTempHome(async (tmp) => {
    const eAmb = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', 'shared'], eAmb.deps), EXIT.USAGE);
    const text = assertStderrRedacted(eAmb.err);
    const lines = text.split('\n');
    assert.equal(lines.length, 3);
    assert.match(lines[1], new RegExp(`  - ${ID1}  shared \\[REDACTED\\]`));
    assert.match(lines[2], new RegExp(`  - ${ID2}  shared \\[REDACTED\\]`));

    const eMiss = makeEnv(tmp, { routes });
    assert.equal(await runCli(['status', `missing-${FAKE_KEY}`], eMiss.deps), EXIT.FAIL);
    assertStderrRedacted(eMiss.err);

    const eUsage = makeEnv(tmp, { routes });
    assert.equal(await runCli(['list', '--limit', FAKE_FK], eUsage.deps), EXIT.USAGE);
    assertStderrRedacted(eUsage.err);
  });
});

test('R5-N1 redacts object property names in --json output', async () => {
  const routes = {
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: ID1, title: 'Workstream', status: 'active', updatedAt: { [FAKE_KEY]: 1, [FAKE_FK]: 2 } },
        ],
      },
    },
    [`GET /api/v0/sessions/${ID1}`]: {
      status: 200,
      json: { title: { [FAKE_KEY]: 'x' }, status: 'active', updatedAt: '2026-01-03T10:00:00Z' },
    },
    [`GET /api/v0/sessions/${ID1}/messages`]: {
      status: 200,
      json: { messages: [{ role: { [FAKE_KEY]: 1 }, text: 'ok' }] },
    },
  };

  await withTempHome(async (tmp) => {
    for (const argv of [['list', '--json'], ['status', ID1, '--json'], ['replies', ID1, '--json']]) {
      const e = makeEnv(tmp, { routes });
      assert.equal(await runCli(argv, e.deps), EXIT.OK);
      assert.ok(e.out.length > 0);
      for (const line of e.out) assert.ok(JSON.parse(line));
      const text = e.out.join('\n');
      assert.equal(text.includes('test-key'), false);
      assert.equal(text.includes('not-real'), false);
      assert.equal(text.includes('fk-test'), false);
      assert.ok(text.includes('[REDACTED]'));
    }
  });
});

test('R5-N2 redacts keys split by lone surrogates in stdout, --json, and HTTP errors', async () => {
  const routes = {
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      text: `{"workstreams":[{"sessionId":"${ID1}","title":"test-key\\ud800-not-real","status":"active"}]}`,
    },
    [`GET /api/v0/sessions/${ID1}/messages`]: {
      status: 200,
      text: '{"messages":[{"role":"assistant","text":"test-key\\udfff-not-real"}]}',
    },
  };

  await withTempHome(async (tmp) => {
    for (const [argv, isJson] of [
      [['list'], false],
      [['list', '--json'], true],
      [['replies', ID1], false],
      [['replies', ID1, '--json'], true],
    ]) {
      const e = makeEnv(tmp, { routes });
      assert.equal(await runCli(argv, e.deps), EXIT.OK);
      const text = e.out.join('\n');
      assert.equal(text.includes('test-key'), false);
      assert.equal(text.includes('not-real'), false);
      assert.ok(text.includes('[REDACTED]'));
      if (isJson) {
        assert.ok(e.out.length > 0);
        for (const line of e.out) assert.ok(JSON.parse(line));
      }
    }
  });

  for (const rawBody of [
    '{"detail":"bad test-key\\ud800-not-real"}',
    '{"message":"bad test-key\\ud800-not-real"}',
  ]) {
    const { fetch } = makeFakeFetch({ 'GET /api/v0/computers': { status: 500, text: rawBody } });
    const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
    await assert.rejects(
      () => rest.getComputers(),
      (e) => {
        assert.ok(e instanceof RestError);
        assert.equal(e.code, 'HTTP');
        assert.equal(e.status, 500);
        assert.equal(e.message.includes('test-key'), false);
        assert.equal(e.message.includes('not-real'), false);
        assert.ok(e.message.includes('[REDACTED]'));
        return true;
      },
    );
  }
});

test('redact memoizes key RegExp cleanly across repeated calls and fast paths', () => {
  const key = 'test-key-repeated-not-real';
  for (let i = 0; i < 5; i += 1) {
    assert.equal(redact(`a ${key} b ${key} c`, key), 'a [REDACTED] b [REDACTED] c');
    assert.equal(redact(`  ${key}  `, `  ${key}  `), '  [REDACTED]  ');
  }
  assert.equal(redact('plain text without first char', 'Z-unique-secret-key'), 'plain text without first char');
  assert.equal(redact('short', key), 'short');
  assert.equal(redact('', key), '');
  assert.equal(redact(`raw ${key}`, ''), `raw ${key}`);
  assert.equal(redact(`raw ${key}`, '   '), `raw ${key}`);
  assert.equal(redact(`raw ${key}`, null), `raw ${key}`);
  assert.equal(redact(null, key), '');
  assert.equal(redact(undefined, key), '');
  // Fast paths (s.length < k.length and !s.includes(first)) must still redact Bearer and fk- tokens.
  const longKey = `Z-${'x'.repeat(65)}`;
  assert.equal(redact('Bearer short-tok', longKey), '[REDACTED]');
  assert.equal(redact(FAKE_FK, longKey), '[REDACTED]');
  assert.equal(redact(`prefix ${FAKE_FK} suffix ${'a'.repeat(80)}`, longKey), `prefix [REDACTED] suffix ${'a'.repeat(80)}`);
});

test('redact handles LRU key rotation across more than 8 keys without stale or missed redactions', () => {
  const keys = Array.from({ length: 12 }, (_, i) => `rot-key-${String(i).padStart(2, '0')}-not-real`);
  // Fill beyond the 8-entry cache cap so earlier entries are evicted.
  for (const k of keys) {
    assert.equal(redact(`val=${k}`, k), 'val=[REDACTED]');
  }
  // Re-use evicted keys and active keys interleaved, including split forms and non-matching keys.
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const other = keys[(i + 1) % keys.length];
      assert.equal(redact(`hit=${k} other=${other}`, k), `hit=[REDACTED] other=${other}`);
      const split = `${k.slice(0, 4)}\u200e${k.slice(4, 9)}\\n${k.slice(9)}`;
      assert.equal(redact(`split=${split}`, k), 'split=[REDACTED]');
    }
  }
});

test('redact preserves split-key, regex-metachar, lone-surrogate, and non-BMP edge cases with cache', () => {
  const key = FAKE_KEY;
  const splitCases = [
    'a test-ke\u200ey-not-real b',
    'a test-key\u2028-not-real b',
    'a test-key\n-not-real b',
    'a test-k\u0007ey-not-real b',
    'a test-key\\n-not-real b',
    'a test-ke\\u200ey-not-real b',
    'a test-key\ud800-not-real b',
    'a test-key\udfff-not-real b',
  ];
  for (let pass = 0; pass < 2; pass += 1) {
    for (const sample of splitCases) {
      assert.equal(redact(sample, key), 'a [REDACTED] b');
    }
  }

  // Regex metacharacters in key (including first character).
  const metaKey = '.+?$^()[]{}|\\*key';
  assert.equal(redact(`x ${metaKey} y`, metaKey), 'x [REDACTED] y');
  assert.equal(redact('x .+?$^()[]\u200e{}|\\*key y', metaKey), 'x [REDACTED] y');
  assert.equal(redact('x no-dot-here y', metaKey), 'x no-dot-here y');

  // Non-BMP surrogate-pair first code point.
  const astralKey = '🔑test-astral-key';
  assert.equal(redact(`secret ${astralKey}!`, astralKey), 'secret [REDACTED]!');
  assert.equal(redact('secret 🔑\u200etest-\ud800astral-key!', astralKey), 'secret [REDACTED]!');
  assert.equal(redact('only high \ud83d surrogate test-astral-key', astralKey), 'only high \ud83d surrogate test-astral-key');

  // Single-character key.
  assert.equal(redact('abc', 'b'), 'a[REDACTED]c');
  assert.equal(redact('ac', 'b'), 'ac');
});

test('redact verifies RegExp cache reuse, 8-entry LRU eviction, and fast-path skips', () => {
  const OrigRegExp = globalThis.RegExp;
  const origSymbolReplace = RegExp.prototype[Symbol.replace];
  const constructed = new WeakSet();
  let constructCount = 0;
  let keyReplaceCount = 0;

  globalThis.RegExp = new Proxy(OrigRegExp, {
    construct(target, args) {
      constructCount += 1;
      const re = Reflect.construct(target, args, target);
      constructed.add(re);
      return re;
    },
  });
  RegExp.prototype[Symbol.replace] = function trackedReplace(str, replacement) {
    if (constructed.has(this)) keyReplaceCount += 1;
    return origSymbolReplace.call(this, str, replacement);
  };

  try {
    // Fast path 1: s.length < k.length returns before compiling or running the key RegExp.
    const shortKey = 'short-fastpath-key-not-real';
    assert.equal(redact('tiny', shortKey), 'tiny');
    assert.equal(redact('', shortKey), '');
    assert.equal(constructCount, 0);
    assert.equal(keyReplaceCount, 0);

    // Fast path 2: !s.includes(first) compiles once (cached) and skips s.replace(re, ...).
    const firstKey = 'Z-first-fastpath-key-not-real';
    const noFirst = 'a'.repeat(firstKey.length + 10);
    assert.equal(redact(noFirst, firstKey), noFirst);
    assert.equal(constructCount, 1);
    assert.equal(keyReplaceCount, 0);
    assert.equal(redact(noFirst, firstKey), noFirst);
    assert.equal(constructCount, 1);
    assert.equal(keyReplaceCount, 0);

    // Matching input and whitespace-padded key reuse the cached RegExp.
    assert.equal(redact(`hit ${firstKey}`, firstKey), 'hit [REDACTED]');
    assert.equal(constructCount, 1);
    assert.equal(keyReplaceCount, 1);
    assert.equal(redact(`padded ${firstKey}`, `  ${firstKey}  `), 'padded [REDACTED]');
    assert.equal(constructCount, 1);
    assert.equal(keyReplaceCount, 2);

    // 8-entry LRU cache: fill 8 distinct keys, refresh key 0, insert key 8 -> evicts key 1.
    constructCount = 0;
    keyReplaceCount = 0;
    const lruKeys = Array.from({ length: 9 }, (_, i) => `lru-cap-key-${i}-not-real`);
    for (let i = 0; i < 8; i += 1) {
      assert.equal(redact(`v=${lruKeys[i]}`, lruKeys[i]), 'v=[REDACTED]');
    }
    assert.equal(constructCount, 8);

    // Touch lruKeys[0] to refresh its recency so lruKeys[1] becomes the oldest entry.
    assert.equal(redact(`v=${lruKeys[0]}`, lruKeys[0]), 'v=[REDACTED]');
    assert.equal(constructCount, 8);

    // Inserting a 9th key compiles once and evicts lruKeys[1] (the LRU entry).
    assert.equal(redact(`v=${lruKeys[8]}`, lruKeys[8]), 'v=[REDACTED]');
    assert.equal(constructCount, 9);

    // Refreshed lruKeys[0] and lruKeys[2..8] must all remain cache hits.
    for (const idx of [0, 2, 3, 4, 5, 6, 7, 8]) {
      assert.equal(redact(`v=${lruKeys[idx]}`, lruKeys[idx]), 'v=[REDACTED]');
    }
    assert.equal(constructCount, 9);

    // Evicted lruKeys[1] must recompile on next use.
    assert.equal(redact(`v=${lruKeys[1]}`, lruKeys[1]), 'v=[REDACTED]');
    assert.equal(constructCount, 10);
  } finally {
    globalThis.RegExp = OrigRegExp;
    RegExp.prototype[Symbol.replace] = origSymbolReplace;
  }
});
