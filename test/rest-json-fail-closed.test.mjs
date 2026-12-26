import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RestError, createRest } from '../workstream-router/bin/rest.mjs';
import { checkHistory, runAttempt } from '../workstream-router/bin/delivery.mjs';
import { readCheckAnswer, verifyModel } from '../workstream-router/bin/models.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION } from '../workstream-router/bin/state.mjs';

const ID1 = '11111111-1111-1111-1111-111111111111';
const ID2 = '22222222-2222-2222-2222-222222222222';
const COMP1 = 'comp-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FAKE_KEY = 'test-key-not-real';
const FAKE_FK = 'fk-test-not-real';

function makeFakeFetch(routes = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const rec = {
      method,
      url,
      path: u.pathname,
      query: u.search,
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: init.body !== undefined ? JSON.parse(init.body) : undefined,
    };
    calls.push(rec);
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
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-json-'));
  try {
    return await fn(tmp);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

function makeCliDeps(tmp, routes) {
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const fakeOs = {
    userInfo: () => ({ homedir: tmp, username: 'test' }),
    homedir: () => tmp,
    tmpdir: os.tmpdir,
  };
  const deps = {
    os: fakeOs,
    fs: fsp,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY },
    fetch: recFetch.fetch,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    listDue: async () => [],
    processDue: async () => {},
  };
  return { deps, out, err, calls: recFetch.calls };
}

test('rest.send rejects HTTP 200 HTML and truncated JSON with INVALID_JSON without fallback', async () => {
  for (const rawBody of ['<!doctype html><html><body>SSO Login</body></html>', '{"ok":tru']) {
    const { fetch, calls } = makeFakeFetch({
      [`POST /api/v0/sessions/${ID1}/messages`]: { status: 200, text: rawBody },
      'POST /api/v0/droid/execute': { status: 200, json: { ok: true } },
    });
    const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
    await assert.rejects(
      () => rest.send(ID1, 'hello'),
      (e) => e instanceof RestError
        && e.code === 'INVALID_JSON'
        && e.status === 200
        && e.exitCode === 1
        && e.endpoint === `/api/v0/sessions/${ID1}/messages`,
    );
    assert.equal(calls.length, 1, 'INVALID_JSON must not trigger fallback to /api/v0/droid/execute');
  }
});

test('GET 200 with empty or whitespace-only body throws INVALID_JSON; 204 and write methods allow empty bodies', async () => {
  for (const emptyBody of ['', '   \r\n\t  ']) {
    const { fetch } = makeFakeFetch({
      'GET /api/v0/sessions/workstreams/home': { status: 200, text: emptyBody },
      [`GET /api/v0/sessions/${ID1}/messages`]: { status: 200, text: emptyBody },
      [`DELETE /api/v0/sessions/${ID1}`]: { status: 204, text: emptyBody },
      [`POST /api/v0/sessions/${ID1}/messages`]: { status: 200, text: emptyBody },
      [`PATCH /api/v0/sessions/${ID1}`]: { status: 200, text: emptyBody },
      'GET /api/v0/computers': { status: 204, text: emptyBody },
    });
    const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });

    await assert.rejects(
      () => rest.getHome(),
      (e) => e instanceof RestError && e.code === 'INVALID_JSON' && e.status === 200 && e.exitCode === 1,
    );
    await assert.rejects(
      () => rest.getMessages(ID1),
      (e) => e instanceof RestError && e.code === 'INVALID_JSON' && e.status === 200 && e.exitCode === 1,
    );

    assert.deepEqual(await rest.deleteSession(ID1, COMP1), { status: 204, data: null });
    assert.deepEqual(await rest.postMessage(ID1, 'ping'), { status: 200, data: null });
    assert.deepEqual(await rest.setModel(ID1, 'model-a'), { status: 200, data: null });
    assert.deepEqual(await rest.getComputers(), { status: 204, data: null });
  }

  // Non-empty malformed body on 204 or write methods must still fail closed.
  const { fetch: badWriteFetch } = makeFakeFetch({
    [`DELETE /api/v0/sessions/${ID1}`]: { status: 204, text: '<html>bad</html>' },
    [`PATCH /api/v0/sessions/${ID1}`]: { status: 200, text: '{broken' },
  });
  const badWriteRest = createRest({ fetch: badWriteFetch, env: { FACTORY_API_KEY: FAKE_KEY } });
  await assert.rejects(
    () => badWriteRest.deleteSession(ID1, COMP1),
    (e) => e instanceof RestError && e.code === 'INVALID_JSON' && e.status === 204,
  );
  await assert.rejects(
    () => badWriteRest.setModel(ID1, 'model-a'),
    (e) => e instanceof RestError && e.code === 'INVALID_JSON' && e.status === 200,
  );
});

test('non-2xx responses retain best-effort JSON and plain-text error extraction', async () => {
  const { fetch } = makeFakeFetch({
    'GET /api/v0/sessions/workstreams/home': { status: 502, text: '<html>Bad Gateway</html>' },
    'GET /api/v0/computers': { status: 500, json: { error: { message: 'upstream exploded' } } },
  });
  const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });

  await assert.rejects(
    () => rest.getHome(),
    (e) => e instanceof RestError && e.code === 'HTTP' && e.status === 502 && e.message.includes('Bad Gateway'),
  );
  await assert.rejects(
    () => rest.getComputers(),
    (e) => e instanceof RestError && e.code === 'HTTP' && e.status === 500 && e.message.includes('upstream exploded'),
  );
});

test('F29: INVALID_JSON error messages redact API keys, Bearer tokens, fk- tokens, and control chars', async () => {
  const secretHtml = `<html>\x1b[31mLogin\r\n${FAKE_KEY}\u202e Bearer ${FAKE_KEY} ${FAKE_FK}</html>`;
  const { fetch } = makeFakeFetch({
    'GET /api/v0/sessions/workstreams/home': { status: 200, text: secretHtml },
  });
  const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
  await assert.rejects(
    () => rest.getHome(),
    (e) => {
      assert.ok(e instanceof RestError);
      assert.equal(e.code, 'INVALID_JSON');
      assert.equal(e.status, 200);
      assert.equal(e.message.includes(FAKE_KEY), false);
      assert.equal(e.message.includes(FAKE_FK), false);
      assert.equal(e.message.includes('Bearer'), false);
      assert.equal(e.message.includes('\x1b'), false);
      assert.equal(e.message.includes('\u202e'), false);
      assert.equal(/[\r\n]/.test(e.message), false);
      assert.match(e.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test('delivery runAttempt classifies malformed 200 as unbekannt (not angenommen) and checkHistory returns UNVERIFIABLE', async () => {
  const { fetch, calls } = makeFakeFetch({
    [`POST /api/v0/sessions/${ID1}/messages`]: { status: 200, text: '<html>Proxy Login</html>' },
    'POST /api/v0/droid/execute': { status: 200, json: { ok: true } },
    [`GET /api/v0/sessions/${ID1}/messages`]: { status: 200, text: '{"messages":[' },
  });
  const rest = createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } });
  const t0 = new Date('2026-01-01T00:00:00.000Z');
  const saved = [];
  const event = {
    formatVersion: FORMAT_VERSION,
    eventId: ID2,
    typ: 'MSG',
    kind: 'free',
    target: { sessionId: ID1, name: 'Target' },
    header: `[wsr/1 MSG e=${ID2} p=- f=- t=${ID1} r=- len=2 sha=aaaaaaaaaaaaaaaa]`,
    body: 'hello',
    createdAt: t0.toISOString(),
    firstAttemptAt: null,
    deadlineAt: null,
    attempts: [],
    state: 'PLANNED',
    endState: null,
    log: [],
  };
  const next = await runAttempt('/tmp/unused', event, rest, { now: () => t0, platform: process.platform }, {
    save: async (ev) => { saved.push(ev); },
  });
  assert.equal(next.state, 'OPEN');
  assert.equal(next.endState, null);
  assert.equal(next.attempts.length, 1);
  assert.deepEqual(next.attempts[0], {
    k: 1,
    at: t0.toISOString(),
    endpoint: 'messages',
    class: 'unknown',
    status: 200,
    errno: null,
  });
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);

  const hist = await checkHistory(rest, next);
  assert.equal(hist, 'UNVERIFIABLE');
  assert.equal(calls.filter((c) => c.method === 'GET').length, 1);
});

test('models readCheckAnswer and verifyModel fail fast with *_INVALID_JSON instead of polling 300000ms', async () => {
  const hdr = `[wsr/1 CHECK e=${ID2} p=- f=- t=${ID1} r=- len=5 sha=aaaaaaaaaaaaaaaa]`;

  // 1. readCheckAnswer returns HISTORY_INVALID_JSON immediately on malformed 200 messages body.
  const { fetch: histFetch } = makeFakeFetch({
    [`GET /api/v0/sessions/${ID1}/messages`]: { status: 200, text: '{"messages":[' },
  });
  const histRest = createRest({ fetch: histFetch, env: { FACTORY_API_KEY: FAKE_KEY } });
  assert.deepEqual(
    await readCheckAnswer(histRest, ID1, hdr, 'model-a'),
    { ok: false, cause: 'HISTORY_INVALID_JSON' },
  );

  // 2. verifyModel fails immediately with PATCH_INVALID_JSON, CHECK_INVALID_JSON, and HISTORY_INVALID_JSON.
  const makeModelDeps = () => {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const sleeps = [];
    return {
      sleeps,
      deps: {
        now: () => new Date(nowMs),
        sleep: async (ms) => { sleeps.push(ms); nowMs += ms; },
        randomUUID: () => ID2,
        pollScheduleMs: [1000, 2000, 5000],
      },
    };
  };

  {
    const { fetch } = makeFakeFetch({
      [`PATCH /api/v0/sessions/${ID1}`]: { status: 200, text: '<html>bad patch</html>' },
    });
    const { deps, sleeps } = makeModelDeps();
    const res = await verifyModel({ rest: createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } }), sessionId: ID1, model: 'model-a' }, deps);
    assert.deepEqual(res, { ok: false, cause: 'PATCH_INVALID_JSON' });
    assert.equal(sleeps.length, 0);
  }

  {
    const { fetch } = makeFakeFetch({
      [`PATCH /api/v0/sessions/${ID1}`]: { status: 200, json: { ok: true } },
      [`POST /api/v0/sessions/${ID1}/messages`]: { status: 200, text: '<html>bad check</html>' },
    });
    const { deps, sleeps } = makeModelDeps();
    const res = await verifyModel({ rest: createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } }), sessionId: ID1, model: 'model-a' }, deps);
    assert.deepEqual(res, { ok: false, cause: 'CHECK_INVALID_JSON' });
    assert.equal(sleeps.length, 0);
  }

  {
    const { fetch } = makeFakeFetch({
      [`PATCH /api/v0/sessions/${ID1}`]: { status: 200, json: { ok: true } },
      [`POST /api/v0/sessions/${ID1}/messages`]: { status: 200, json: { ok: true } },
      [`GET /api/v0/sessions/${ID1}/messages`]: { status: 200, text: '{"messages":[' },
    });
    const { deps, sleeps } = makeModelDeps();
    const res = await verifyModel({ rest: createRest({ fetch, env: { FACTORY_API_KEY: FAKE_KEY } }), sessionId: ID1, model: 'model-a' }, deps);
    assert.deepEqual(res, { ok: false, cause: 'HISTORY_INVALID_JSON' });
    assert.equal(sleeps.length, 1, 'verifyModel must stop on the very first poll instead of polling until 300000ms');
  }
});

test('CLI list, status <target>, and replies <target> exit 1 with redacted INVALID_JSON on stderr', async () => {
  const badPayloads = [
    `<html>SSO ${FAKE_KEY} Bearer ${FAKE_KEY} ${FAKE_FK}</html>`,
    `{"items":[{"secret":"${FAKE_KEY}"`,
    '',
  ];

  await withTempHome(async (tmp) => {
    for (const bad of badPayloads) {
      // wsr list (must not fall back to /api/v0/sessions/workstreams)
      const listEnv = makeCliDeps(tmp, {
        'GET /api/v0/sessions/workstreams/home': { status: 200, text: bad },
        'GET /api/v0/sessions/workstreams': { status: 200, json: { items: [] } },
      });
      assert.equal(await runCli(['list'], listEnv.deps), EXIT.FAIL);
      assert.equal(listEnv.calls.length, 1, 'list must not fall back on INVALID_JSON');
      assert.equal(listEnv.out.length, 0);
      assert.ok(listEnv.err.length > 0 && listEnv.err[0].startsWith('INVALID_JSON: '));
      assert.equal(listEnv.err.join('\n').includes(FAKE_KEY), false);
      assert.equal(listEnv.err.join('\n').includes(FAKE_FK), false);

      // wsr status <target>
      const statusEnv = makeCliDeps(tmp, {
        [`GET /api/v0/sessions/${ID1}`]: { status: 200, text: bad },
      });
      assert.equal(await runCli(['status', ID1], statusEnv.deps), EXIT.FAIL);
      assert.equal(statusEnv.out.length, 0);
      assert.ok(statusEnv.err.length > 0 && statusEnv.err[0].startsWith('INVALID_JSON: '));
      assert.equal(statusEnv.err.join('\n').includes(FAKE_KEY), false);
      assert.equal(statusEnv.err.join('\n').includes(FAKE_FK), false);

      // wsr replies <target>
      const repliesEnv = makeCliDeps(tmp, {
        [`GET /api/v0/sessions/${ID1}/messages`]: { status: 200, text: bad },
      });
      assert.equal(await runCli(['replies', ID1], repliesEnv.deps), EXIT.FAIL);
      assert.equal(repliesEnv.out.length, 0);
      assert.ok(repliesEnv.err.length > 0 && repliesEnv.err[0].startsWith('INVALID_JSON: '));
      assert.equal(repliesEnv.err.join('\n').includes(FAKE_KEY), false);
      assert.equal(repliesEnv.err.join('\n').includes(FAKE_FK), false);
    }
  });
});
