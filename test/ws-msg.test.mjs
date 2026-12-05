import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AmbiguousTargetError,
  AuthError,
  TargetNotFoundError,
  formatMessage,
  loadApiKey,
  parseEnvContent,
  runCli,
} from '../workstream-router/bin/lib.mjs';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_C = '33333333-3333-4333-8333-333333333333';
const FAKE_KEY = 'fk-test-secret-do-not-leak-999';

function mockResponse(status, body) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : `Status ${status}`,
    async text() {
      return raw;
    },
  };
}

function createFetchMock(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const parsedUrl = new URL(url);
    const key = `${method} ${parsedUrl.pathname}${parsedUrl.search}`;
    const pathOnlyKey = `${method} ${parsedUrl.pathname}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, path: parsedUrl.pathname + parsedUrl.search, headers: init.headers, body });

    const handler = routes[key] ?? routes[pathOnlyKey];
    if (!handler) {
      return mockResponse(404, { error: `No mock route for ${key}` });
    }
    return typeof handler === 'function' ? handler({ url, parsedUrl, method, body, headers: init.headers }) : handler;
  };
  return { fetch, calls };
}

async function execCli(argv, opts = {}) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    env: opts.env ?? { FACTORY_API_KEY: FAKE_KEY },
    fetch: opts.fetch,
    execFileSync: opts.execFileSync,
    readFileSync: opts.readFileSync,
    readStdin: opts.readStdin,
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return { exitCode, stdout, stderr };
}

test('list: uses /api/v0/sessions/workstreams/home, deduplicates grouped items, supports --search and --limit', async () => {
  const { fetch, calls } = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(200, {
      active: [
        { sessionId: UUID_A, title: 'Billing API', status: 'running', waitingOn: null, updatedAt: '2026-12-05T10:00:00Z' },
      ],
      idle: [
        { sessionId: UUID_A, title: 'Billing API', status: 'running' }, // duplicate
        { sessionId: UUID_B, title: 'Billing Frontend', status: 'idle', waitingOn: 'user', updatedAt: '2026-12-05T09:00:00Z' },
        { sessionId: UUID_C, title: 'Infra Cleanup', status: 'idle', updatedAt: '2026-12-05T08:00:00Z' },
      ],
    }),
  });

  const res = await execCli(['list', '--search', 'billing', '--limit', '1', '--json'], { fetch });
  assert.equal(res.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/v0/sessions/workstreams/home');
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.source, 'api:home');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].sessionId, UUID_A);
});

test('list: falls back to /api/v0/sessions/workstreams when /home returns 404', async () => {
  const { fetch, calls } = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(404, { error: 'Not found' }),
    'GET /api/v0/sessions/workstreams': mockResponse(200, {
      workstreams: [{ id: UUID_B, name: 'Release Desk', state: 'idle' }],
    }),
  });

  const res = await execCli(['list', '--json'], { fetch });
  assert.equal(res.exitCode, 0);
  assert.deepEqual(
    calls.map((c) => c.path),
    ['/api/v0/sessions/workstreams/home', '/api/v0/sessions/workstreams'],
  );
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.source, 'api:workstreams');
  assert.equal(parsed.items[0].sessionId, UUID_B);
  assert.equal(parsed.items[0].title, 'Release Desk');
});

test('list: falls back to droid space CLI when both REST list endpoints return 403', async () => {
  const { fetch } = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(403, { error: 'Forbidden' }),
    'GET /api/v0/sessions/workstreams': mockResponse(403, { error: 'Forbidden' }),
  });

  const execFileSync = (cmd, args) => {
    assert.equal(cmd, 'droid');
    if (args[1] === 'list') {
      return JSON.stringify({
        items: [{ id: 'space-1', name: 'Workstream: Space Alpha', updatedAt: '2026-12-05T11:00:00Z' }],
      });
    }
    if (args[1] === 'session' && args[2] === 'list') {
      return JSON.stringify({
        items: [{ sessionId: UUID_C, parentSessionId: null, updatedAt: '2026-12-05T11:05:00Z' }],
      });
    }
    throw new Error(`Unexpected args: ${args.join(' ')}`);
  };

  const res = await execCli(['list', '--json'], { fetch, execFileSync });
  assert.equal(res.exitCode, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.source, 'space');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].sessionId, UUID_C);
  assert.equal(parsed.items[0].title, 'Space Alpha');
  assert.equal(parsed.items[0].spaceId, 'space-1');
});

test('target resolution: exact UUID skips list; unique title matches; ambiguous title errors with candidates; missing title errors', async () => {
  const { fetch, calls } = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(200, {
      items: [
        { sessionId: UUID_A, title: 'Payments Core', status: 'idle' },
        { sessionId: UUID_B, title: 'Payments UI', status: 'idle' },
      ],
    }),
  });

  // Exact UUID with --dry makes zero HTTP calls at all
  const uuidDry = await execCli(['send', UUID_C, '--dry', 'hello'], { fetch });
  assert.equal(uuidDry.exitCode, 0);
  assert.equal(calls.length, 0);

  // Unique title match (case-insensitive)
  const uniqueDry = await execCli(['send', 'payments core', '--dry', '--json', 'ping'], { fetch });
  assert.equal(uniqueDry.exitCode, 0);
  assert.equal(JSON.parse(uniqueDry.stdout).target.sessionId, UUID_A);

  // Ambiguous title match -> error listing both candidates
  const ambig = await execCli(['send', 'payments', '--dry', 'ping'], { fetch });
  assert.equal(ambig.exitCode, 1);
  assert.match(ambig.stderr, new RegExp(UUID_A));
  assert.match(ambig.stderr, new RegExp(UUID_B));

  // Not found
  const missing = await execCli(['send', 'nonexistent', '--dry', 'ping'], { fetch });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /No workstream matched/);
});

test('send: --dry makes ZERO POST calls even when resolving by title', async () => {
  const { fetch, calls } = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(200, {
      items: [{ sessionId: UUID_A, title: 'QA Suite', status: 'idle' }],
    }),
    'POST /api/v0/droid/execute': () => {
      throw new Error('POST must never be called during --dry!');
    },
  });

  const res = await execCli(
    ['send', 'QA Suite', '--from', 'Router', '--from-id', UUID_B, '--kind', 'DELEGATE', '--dry', '--json', 'Run smoke tests'],
    { fetch },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.sent, false);
  assert.equal(parsed.target.sessionId, UUID_A);
  assert.equal(parsed.endpoint, `/api/v0/sessions/${UUID_A}/messages`);
  assert.equal(parsed.message, `[From workstream "Router" (${UUID_B}) | DELEGATE]\n\nRun smoke tests`);
});

test('send: primary /messages endpoint and fallback to /droid/execute on 403/404 in auto mode, plus explicit --endpoint execute', async () => {
  // Primary /messages succeeds immediately (even when target is busy/running)
  const primary = createFetchMock({
    [`POST /api/v0/sessions/${UUID_A}/messages`]: mockResponse(200, {
      messageId: 'msg-1',
      status: 'pending',
      recipientDroidStatus: 'running',
    }),
  });
  const res1 = await execCli(['send', UUID_A, '--kind', 'QUESTION', '--json', 'Ready to deploy?'], {
    fetch: primary.fetch,
  });
  assert.equal(res1.exitCode, 0);
  assert.equal(primary.calls.length, 1);
  assert.equal(primary.calls[0].method, 'POST');
  assert.equal(primary.calls[0].path, `/api/v0/sessions/${UUID_A}/messages`);
  assert.deepEqual(primary.calls[0].body, { text: '[QUESTION]\n\nReady to deploy?' });

  // Fallback to /droid/execute when /messages returns 403
  const fallback = createFetchMock({
    [`POST /api/v0/sessions/${UUID_A}/messages`]: mockResponse(403, { error: 'Forbidden' }),
    'POST /api/v0/droid/execute': mockResponse(202, { sessionId: UUID_A, messageId: 'msg-2' }),
  });
  const res2 = await execCli(['send', UUID_A, '--json', 'Fallback test'], { fetch: fallback.fetch });
  assert.equal(res2.exitCode, 0);
  assert.deepEqual(
    fallback.calls.map((c) => `${c.method} ${c.path}`),
    [`POST /api/v0/sessions/${UUID_A}/messages`, 'POST /api/v0/droid/execute'],
  );
  assert.deepEqual(fallback.calls[1].body, {
    prompt: 'Fallback test',
    target: { kind: 'session', sessionId: UUID_A },
  });

  // Explicit --endpoint execute calls /droid/execute directly
  const execOnly = createFetchMock({
    'POST /api/v0/droid/execute': mockResponse(202, { sessionId: UUID_A, messageId: 'msg-3' }),
  });
  const res3 = await execCli(['send', UUID_A, '--endpoint', 'execute', '--json', 'Direct execute'], {
    fetch: execOnly.fetch,
  });
  assert.equal(res3.exitCode, 0);
  assert.equal(execOnly.calls.length, 1);
  assert.equal(execOnly.calls[0].path, '/api/v0/droid/execute');
});

test('send: supports multiline UTF-8 & umlauts via --file and stdin (-)', async () => {
  const tmpFile = path.join(os.tmpdir(), `ws-msg-test-${Date.now()}.txt`);
  const utf8Text = 'Prüfung abgeschlossen:\n- Größe & Umlaute: äöüß\n- Status: grün';
  fs.writeFileSync(tmpFile, utf8Text, 'utf8');

  try {
    const mock1 = createFetchMock({
      [`POST /api/v0/sessions/${UUID_A}/messages`]: mockResponse(200, { messageId: 'm1' }),
    });
    const resFile = await execCli(['send', UUID_A, '--file', tmpFile, '--json'], { fetch: mock1.fetch });
    assert.equal(resFile.exitCode, 0);
    assert.equal(mock1.calls[0].body.text, utf8Text);

    const mock2 = createFetchMock({
      [`POST /api/v0/sessions/${UUID_A}/messages`]: mockResponse(200, { messageId: 'm2' }),
    });
    const resStdin = await execCli(['send', UUID_A, '--from', 'Überblick', '--kind', 'FYI', '-', '--json'], {
      fetch: mock2.fetch,
      readStdin: async () => utf8Text,
    });
    assert.equal(resStdin.exitCode, 0);
    assert.equal(mock2.calls[0].body.text, `[From workstream "Überblick" | FYI]\n\n${utf8Text}`);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('status: returns session state + latest assistant reply, and handles 403 on /messages gracefully', async () => {
  // Normal status with assistant message content blocks
  const okMock = createFetchMock({
    [`GET /api/v0/sessions/${UUID_A}`]: mockResponse(200, {
      id: UUID_A,
      title: 'Backend API',
      status: 'idle',
      waitingOn: 'user',
      updatedAt: '2026-12-05T12:00:00Z',
    }),
    [`GET /api/v0/sessions/${UUID_A}/messages?role=assistant&limit=5`]: mockResponse(200, {
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'All tests passed.' }] },
      ],
    }),
  });

  const okRes = await execCli(['status', UUID_A, '--json'], { fetch: okMock.fetch });
  assert.equal(okRes.exitCode, 0);
  const okData = JSON.parse(okRes.stdout);
  assert.equal(okData.status, 'idle');
  assert.equal(okData.waitingOn, 'user');
  assert.equal(okData.latestAssistant.text, 'All tests passed.');
  assert.equal(okData.messagesNote, null);

  // Newest-first ordering with epoch-ms timestamps picks the newest assistant reply
  const descMock = createFetchMock({
    [`GET /api/v0/sessions/${UUID_A}`]: mockResponse(200, { id: UUID_A, title: 'Desc API', status: 'idle' }),
    [`GET /api/v0/sessions/${UUID_A}/messages?role=assistant&limit=5`]: mockResponse(200, {
      messages: [
        { role: 'assistant', createdAt: 2000, text: 'Newest reply' },
        { role: 'assistant', createdAt: 1000, text: 'Older reply' },
      ],
    }),
  });
  const descRes = await execCli(['status', UUID_A, '--json'], { fetch: descMock.fetch });
  assert.equal(descRes.exitCode, 0);
  assert.equal(JSON.parse(descRes.stdout).latestAssistant.text, 'Newest reply');

  // 403 on /messages still exits 0 with helpful droid space hint
  const gatedMock = createFetchMock({
    [`GET /api/v0/sessions/${UUID_A}`]: mockResponse(200, {
      id: UUID_A,
      title: 'Backend API',
      status: 'running',
      spaceId: 'space-xyz',
    }),
    [`GET /api/v0/sessions/${UUID_A}/messages?role=assistant&limit=5`]: mockResponse(403, { error: 'Forbidden' }),
  });

  const gatedRes = await execCli(['status', UUID_A, '--json'], { fetch: gatedMock.fetch });
  assert.equal(gatedRes.exitCode, 0);
  const gatedData = JSON.parse(gatedRes.stdout);
  assert.equal(gatedData.status, 'running');
  assert.equal(gatedData.latestAssistant, null);
  assert.match(gatedData.messagesNote, /droid space session read space-xyz/);
});

test('replies: returns messages and gives space-read hint on 403', async () => {
  const okMock = createFetchMock({
    [`GET /api/v0/sessions/${UUID_A}/messages?limit=3`]: mockResponse(200, {
      messages: [
        { role: 'user', text: 'Check logs' },
        { role: 'assistant', text: 'Logs look clean.' },
      ],
    }),
  });
  const okRes = await execCli(['replies', UUID_A, '--limit', '3', '--json'], { fetch: okMock.fetch });
  assert.equal(okRes.exitCode, 0);
  const okData = JSON.parse(okRes.stdout);
  assert.equal(okData.messages.length, 2);
  assert.equal(okData.messages[1].text, 'Logs look clean.');

  const gatedMock = createFetchMock({
    [`GET /api/v0/sessions/${UUID_A}/messages?limit=10`]: mockResponse(403, { error: 'Forbidden' }),
  });
  const gatedRes = await execCli(['replies', UUID_A], { fetch: gatedMock.fetch });
  assert.equal(gatedRes.exitCode, 1);
  assert.match(gatedRes.stderr, /droid space session read/);
});

test('broadcast: requires --match or --all; --dry makes ZERO POST calls; partial failure exits 1', async () => {
  const { fetch: noCallFetch, calls: noCalls } = createFetchMock({});
  const refused = await execCli(['broadcast', 'Hello everyone'], { fetch: noCallFetch });
  assert.equal(refused.exitCode, 2);
  assert.equal(noCalls.length, 0);
  assert.match(refused.stderr, /--match.*--all/);

  // --dry makes zero POST calls
  const dryMock = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(200, {
      items: [
        { sessionId: UUID_A, title: 'Release API', status: 'idle' },
        { sessionId: UUID_B, title: 'Release Web', status: 'idle' },
        { sessionId: UUID_C, title: 'Internal Docs', status: 'idle' },
      ],
    }),
    'POST /api/v0/droid/execute': () => {
      throw new Error('POST must never be called during broadcast --dry!');
    },
  });
  const dryRes = await execCli(['broadcast', '--match', 'release', '--kind', 'FYI', '--dry', '--json', 'Freeze now'], {
    fetch: dryMock.fetch,
  });
  assert.equal(dryRes.exitCode, 0);
  assert.equal(dryMock.calls.filter((c) => c.method === 'POST').length, 0);
  const dryData = JSON.parse(dryRes.stdout);
  assert.equal(dryData.dryRun, true);
  assert.equal(dryData.targets.length, 2);

  // Anchored regex --match "^Release API$" matches strictly 1 workstream
  const regexRes = await execCli(['broadcast', '--match', '^Release API$', '--kind', 'FYI', '--dry', '--json', 'Anchored'], {
    fetch: dryMock.fetch,
  });
  assert.equal(regexRes.exitCode, 0);
  const regexData = JSON.parse(regexRes.stdout);
  assert.equal(regexData.targets.length, 1);
  assert.equal(regexData.targets[0].sessionId, UUID_A);

  // Partial failure exits 1
  const partialMock = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(200, {
      items: [
        { sessionId: UUID_A, title: 'Release API', status: 'idle' },
        { sessionId: UUID_B, title: 'Release Web', status: 'idle' },
      ],
    }),
    [`POST /api/v0/sessions/${UUID_A}/messages`]: mockResponse(200, { messageId: 'ok-1' }),
    [`POST /api/v0/sessions/${UUID_B}/messages`]: mockResponse(500, { error: 'Internal server error' }),
  });
  const partialRes = await execCli(['broadcast', '--all', '--json', 'Sync up'], { fetch: partialMock.fetch });
  assert.equal(partialRes.exitCode, 1);
  const partialData = JSON.parse(partialRes.stdout);
  assert.equal(partialData.sentCount, 1);
  assert.equal(partialData.failedCount, 1);
});

test('auth: missing key, WS_ROUTER_ENV_FILE parsing, and 401 never leaks secret', async () => {
  const { fetch } = createFetchMock({
    'GET /api/v0/sessions/workstreams/home': mockResponse(401, { error: `Invalid token ${FAKE_KEY}` }),
  });

  // Missing key
  const noKey = await execCli(['list'], { env: {}, fetch });
  assert.equal(noKey.exitCode, 1);
  assert.match(noKey.stderr, /Missing FACTORY_API_KEY/);

  // 401 never leaks FAKE_KEY
  const unauth = await execCli(['list'], { env: { FACTORY_API_KEY: FAKE_KEY }, fetch });
  assert.equal(unauth.exitCode, 1);
  assert.match(unauth.stderr, /HTTP 401/);
  assert.ok(!unauth.stderr.includes(FAKE_KEY), 'API key must never appear in stderr');

  // parseEnvContent + loadApiKey via WS_ROUTER_ENV_FILE
  const envParsed = parseEnvContent('# comment\nexport FACTORY_API_KEY="fk-from-env-file"\nOTHER=1\n');
  assert.equal(envParsed.FACTORY_API_KEY, 'fk-from-env-file');
  const loaded = loadApiKey({
    env: { WS_ROUTER_ENV_FILE: '/fake/.env' },
    readFileSync: () => "FACTORY_API_KEY='fk-single-quoted'\n",
  });
  assert.equal(loaded, 'fk-single-quoted');

  // formatMessage validation
  assert.throws(() => formatMessage({ text: 'hi', kind: 'INVALID' }));
  assert.ok(new AuthError('x') instanceof Error);
  assert.ok(new TargetNotFoundError('x') instanceof Error);
  assert.ok(new AmbiguousTargetError('x', []) instanceof Error);
});
