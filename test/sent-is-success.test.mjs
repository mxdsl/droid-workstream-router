import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseHeader } from '../workstream-router/bin/delivery.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { switchByHand } from './helpers/main-handoff.mjs';
import { readJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid } from '../test-helpers/session-api.mjs';

const WSR_ENTRY = fileURLToPath(new URL('../workstream-router/bin/wsr.mjs', import.meta.url));
const CHECK_LINE = 'wsr-check: é€漢 \\\\';
const FAKE_KEY = 'test-key-not-real';
const HOST = 'host-1';
const MIN = 60 * 1000;
const T0 = Date.parse('2026-05-01T12:00:00.000Z');
const CASE_MS = 20000;

const MAIN = uid(1);
const KID = uid(2);
const TARGET = uid(3);
const SECOND_MAIN = uid(4);
const TITLES = { [MAIN]: 'Main', [KID]: 'Kid', [TARGET]: 'Target', [SECOND_MAIN]: 'Second' };

const piped = (text) => (process.platform === 'win32' ? `${CHECK_LINE}\n${text}` : text);
const linesOf = (raw) => {
  const s = raw.replace(/\r\n/g, '\n');
  if (!s) return [];
  return s.endsWith('\n') ? s.slice(0, -1).split('\n') : s.split('\n');
};
const writeJson = (file, value) => fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
const readJsonl = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);
const msgPosts = (calls, sid) => calls.filter((c) => c.method === 'POST' && c.path === `/api/v0/sessions/${sid}/messages`);
const allPosts = (calls) => calls.filter((c) => c.method === 'POST');
const typOf = (text) => parseHeader(String(text).split('\n')[0])?.typ;
const eventIdOf = (text) => parseHeader(String(text).split('\n')[0])?.eventId;

const PRELOAD_SRC = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const env = process.env;
const isWin = process.platform === 'win32';
const norm = (p) => (isWin ? path.resolve(p).toLowerCase() : path.resolve(p));
const isStrictSubpath = (child, parent) => {
  const c = norm(child);
  const p = norm(parent);
  const sep = p.endsWith(path.sep) ? '' : path.sep;
  return c !== p && c.startsWith(p + sep);
};

const failHard = (msg) => {
  process.stderr.write('PRELOAD_ISOLATION_ERROR: ' + msg + '\\n');
  process.exit(97);
};

if (!env.WSR_HOME || !env.WSR_FETCH_LOG || !env.WSR_FETCH_SPEC) {
  failHard('missing required WSR_HOME, WSR_FETCH_LOG, or WSR_FETCH_SPEC');
}

let realTmp;
let realHome;
let realAccountHome;
let realFetchLogDir;
try {
  realTmp = fs.realpathSync.native(os.tmpdir());
  realHome = fs.realpathSync.native(env.WSR_HOME);
  realAccountHome = fs.realpathSync.native(os.userInfo().homedir);
  realFetchLogDir = fs.realpathSync.native(path.dirname(env.WSR_FETCH_LOG));
} catch (err) {
  failHard('failed to resolve isolation paths: ' + (err?.message ?? String(err)));
}

if (!isStrictSubpath(realHome, realTmp)) {
  failHard('WSR_HOME is not inside temp dir: ' + realHome);
}
if (norm(realHome) === norm(realAccountHome)) {
  failHard('WSR_HOME matches real user home directory');
}
if (!isStrictSubpath(realFetchLogDir, realTmp)) {
  failHard('WSR_FETCH_LOG is not inside temp dir');
}

os.userInfo = () => ({ homedir: env.WSR_HOME, username: 'test', uid: -1, gid: -1, shell: null });
os.homedir = () => env.WSR_HOME;
syncBuiltinESMExports();

if (os.userInfo().homedir !== env.WSR_HOME || os.homedir() !== env.WSR_HOME) {
  failHard('failed to override os.userInfo().homedir / os.homedir()');
}

if (env.WSR_NOW) {
  const fixedMs = Number.isFinite(Number(env.WSR_NOW)) ? Number(env.WSR_NOW) : Date.parse(env.WSR_NOW);
  if (!Number.isFinite(fixedMs)) failHard('invalid WSR_NOW: ' + env.WSR_NOW);
  const RealDate = globalThis.Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? [fixedMs] : args));
    }
  }
  FakeDate.now = () => RealDate.now();
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  globalThis.Date = FakeDate;
}

const routes = JSON.parse(fs.readFileSync(env.WSR_FETCH_SPEC, 'utf8'));

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = String(init.method ?? 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
  fs.appendFileSync(env.WSR_FETCH_LOG, JSON.stringify({
    method,
    url: u.toString(),
    path: u.pathname,
    query: u.search,
    body,
  }) + '\\n');
  const keyWithQuery = method + ' ' + u.pathname + u.search;
  const key = method + ' ' + u.pathname;
  const hasSpec = Object.prototype.hasOwnProperty.call(routes, keyWithQuery)
    ? keyWithQuery
    : (Object.prototype.hasOwnProperty.call(routes, key) ? key : null);
  if (!hasSpec) {
    throw new Error('unmocked fetch forbidden: ' + keyWithQuery);
  }
  const spec = routes[hasSpec];
  if (spec && spec.abort) {
    throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
  if (spec && spec.errno) {
    const cause = Object.assign(new Error(spec.message ?? spec.errno), { code: spec.errno });
    throw new TypeError('fetch failed', { cause });
  }
  const status = spec?.status ?? 200;
  const raw = spec?.text !== undefined
    ? String(spec.text)
    : (spec?.json !== undefined ? JSON.stringify(spec.json) : '');
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => raw,
    json: async () => JSON.parse(raw),
  };
};
`;

function childEnvClean(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(FACTORY_|WSR_|DROID_|CLAUDE_|NODE_OPTIONS$|PATH$)/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

function defaultHomeRoute() {
  return {
    status: 200,
    json: {
      workstreams: Object.entries(TITLES).map(([sessionId, title]) => ({
        sessionId, title, access: 'owner', archived: false,
      })),
      pagination: { hasMore: false },
    },
  };
}

async function withEnv(fn) {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-sent-ok-'));
  const root = await fsp.realpath(raw);
  const home = path.join(root, 'home');
  const stateDir = path.join(home, STATE_DIR_NAME);
  const helperStateDir = path.join(raw, 'home', STATE_DIR_NAME);
  const preloadPath = path.join(root, 'preload.mjs');
  const syntheticPath = path.join(root, 'empty-path');
  await fsp.mkdir(home, { recursive: true });
  await fsp.writeFile(preloadPath, PRELOAD_SRC, 'utf8');

  let runSeq = 0;
  let uuidSeq = 100;
  const clock = { t: T0 };

  // In-process helper for setup steps (start, team add, receive, messages).
  async function setupCli(sid, argv) {
    const out = [];
    const err = [];
    const posts = [];
    const reply = (json) => {
      const rawJson = JSON.stringify(json);
      return { ok: true, status: 200, text: async () => rawJson, json: async () => json };
    };
    const fetch = async (url, init = {}) => {
      const u = new URL(url);
      const method = (init.method ?? 'GET').toUpperCase();
      const m = /\/sessions\/([^/]+)\/messages$/.exec(u.pathname);
      if (m && method === 'POST') {
        posts.push({ to: m[1], text: JSON.parse(init.body).text });
        return reply({ ok: true });
      }
      if (m) return reply({ messages: [], pagination: { hasMore: false } });
      if (u.pathname.endsWith('/workstreams/home')) return reply(defaultHomeRoute().json);
      if (u.pathname.endsWith('/computers')) return reply({ computers: [{ id: HOST, computerId: HOST }] });
      const s = /\/sessions\/([^/]+)$/.exec(u.pathname);
      if (s) return reply({ sessionId: s[1], title: TITLES[s[1]] ?? 'Session', computerId: HOST, status: 'idle', archived: false });
      return { ok: false, status: 404, text: async () => '{}', json: async () => ({}) };
    };
    const code = await runCli(argv, {
      os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
      platform: process.platform,
      env: { FACTORY_API_KEY: FAKE_KEY, ...(sid ? { FACTORY_SESSION_ID: sid } : {}) },
      fetch,
      now: () => new Date(clock.t),
      randomUUID: () => uid(++uuidSeq),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out, err, posts };
  }

  async function setupActiveProject() {
    const started = await setupCli(MAIN, ['start']);
    assert.equal(started.code, EXIT.OK, started.err.join('\n'));
    const workFile = path.join(root, 'task.txt');
    await fsp.writeFile(workFile, 'Implement the feature and report back.', 'utf8');
    const added = await setupCli(MAIN, ['team', 'add', '--existing', KID, '--model', 'unchanged', '--text-file', workFile]);
    assert.equal(added.code, EXIT.OK, added.err.join('\n'));
    assert.equal(added.posts.length, 1);
    const received = await setupCli(KID, ['receive', added.posts[0].text]);
    assert.equal(received.code, EXIT.OK, received.err.join('\n'));
    for (const p of received.posts) {
      if (['ACK', 'NACK'].includes(typOf(p.text))) {
        const acked = await setupCli(p.to, ['receive', p.text]);
        assert.equal(acked.code, EXIT.OK, acked.err.join('\n'));
      }
    }
    const projectsDir = path.join(stateDir, 'projects');
    const files = (await fsp.readdir(projectsDir)).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 1);
    const projectFile = path.join(projectsDir, files[0]);
    const proj = await readJson(projectFile);
    assert.equal(proj.slots.length, 1);
    assert.equal(proj.slots[0].state, 'ACTIVE');
    return {
      projectFile,
      proj,
      seat: proj.slots[0],
      slot8: proj.slots[0].roleId.slice(0, 8).toLowerCase(),
    };
  }

  async function spawnWsr(argv, {
    session = MAIN,
    routes = {},
    now = clock.t,
    stdin = undefined,
    envOverrides = {},
  } = {}) {
    runSeq += 1;
    const fetchLog = path.join(root, `fetch-${runSeq}.jsonl`);
    const fetchSpec = path.join(root, `routes-${runSeq}.json`);
    await writeJson(fetchSpec, routes);
    const env = childEnvClean({
      PATH: syntheticPath,
      HOME: home,
      USERPROFILE: home,
      NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
      WSR_HOME: home,
      WSR_FETCH_LOG: fetchLog,
      WSR_FETCH_SPEC: fetchSpec,
      WSR_NOW: String(now),
      WSR_UPDATE_CHECK: 'off',
      FACTORY_API_KEY: FAKE_KEY,
      ...(session ? { FACTORY_SESSION_ID: session } : {}),
      ...envOverrides,
    });
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [WSR_ENTRY, ...argv], {
        env,
        cwd: root,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 15000,
        killSignal: 'SIGKILL',
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      if (stdin !== undefined) child.stdin.end(stdin, 'utf8');
      else child.stdin.end();
      child.on('close', (code) => {
        resolve({
          code,
          stdout,
          stderr,
          out: linesOf(stdout),
          err: linesOf(stderr),
          calls: readJsonl(fetchLog),
        });
      });
    });
  }

  try {
    await fn({ root, home, stateDir, helperStateDir, clock, setupCli, setupActiveProject, spawnWsr });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

test('preload isolation: fails hard before running wsr.mjs if WSR_HOME is not a strict temp subdirectory', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ spawnWsr }) => {
    const tmpRoot = await fsp.realpath(os.tmpdir());
    const tmpStateDir = path.join(tmpRoot, STATE_DIR_NAME);
    const hadStateBefore = fs.existsSync(tmpStateDir);
    const r = await spawnWsr(['status'], {
      envOverrides: { WSR_HOME: tmpRoot },
    });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /PRELOAD_ISOLATION_ERROR/);
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.calls, []);
    if (!hadStateBefore) assert.equal(fs.existsSync(tmpStateDir), false);
  });
});

test('accepted: send, send --json, status afterwards, question, answer, and handoff ask exit 0 with exact lines and one POST each', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ stateDir, clock, setupCli, setupActiveProject, spawnWsr }) => {
    const { projectFile, proj, seat, slot8 } = await setupActiveProject();
    const deadlineAt = new Date(clock.t + 60 * MIN).toISOString();

    // 1. Plain send (text output)
    const sendRes = await spawnWsr(['send', TARGET, '-'], {
      session: MAIN,
      stdin: piped('Hello from main'),
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(sendRes.code, EXIT.OK, `stderr=${sendRes.stderr}\nstdout=${sendRes.stdout}`);
    assert.deepEqual(sendRes.err, []);
    const sendPosts = msgPosts(sendRes.calls, TARGET);
    assert.equal(sendPosts.length, 1);
    assert.equal(allPosts(sendRes.calls).length, 1);
    const sendEvId = eventIdOf(sendPosts[0].body.text);
    assert.deepEqual(sendRes.out, [`${sendEvId} MSG to "Target": sent. Do not send it again.`]);

    // wsr status afterwards still lists the sent message as open
    const statusRes = await spawnWsr(['status'], { session: MAIN, routes: {} });
    assert.equal(statusRes.code, EXIT.OK, statusRes.stderr);
    assert.deepEqual(statusRes.err, []);
    assert.deepEqual(statusRes.calls, []);
    assert.deepEqual(statusRes.out, [
      `open ${sendEvId} MSG to "Target": attempts 1/3, expires ${deadlineAt}`,
    ]);

    // 2. Plain send with --json (content unchanged, exit 0)
    const sendJsonRes = await spawnWsr(['send', TARGET, '-', '--json'], {
      session: MAIN,
      stdin: piped('Second message as JSON'),
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(sendJsonRes.code, EXIT.OK, `stderr=${sendJsonRes.stderr}\nstdout=${sendJsonRes.stdout}`);
    assert.deepEqual(sendJsonRes.err, []);
    const sendJsonPosts = msgPosts(sendJsonRes.calls, TARGET);
    assert.equal(sendJsonPosts.length, 1);
    assert.equal(allPosts(sendJsonRes.calls).length, 1);
    const sendJsonEvId = eventIdOf(sendJsonPosts[0].body.text);
    assert.equal(sendJsonRes.out.length, 1);
    assert.deepEqual(JSON.parse(sendJsonRes.out[0]), {
      events: [{
        eventId: sendJsonEvId,
        target: { sessionId: TARGET, name: 'Target' },
        state: 'OPEN',
        endState: null,
        deadlineAt,
        attempts: 1,
      }],
    });

    // 3. wsr question
    const qRes = await spawnWsr(['question', '-'], {
      session: KID,
      stdin: piped('Which branch should I target?'),
      routes: {
        [`GET /api/v0/sessions/${KID}`]: { status: 200, json: { sessionId: KID, title: 'Kid', computerId: HOST } },
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(qRes.code, EXIT.OK, `stderr=${qRes.stderr}\nstdout=${qRes.stdout}`);
    assert.deepEqual(qRes.err, []);
    const qPosts = msgPosts(qRes.calls, MAIN);
    assert.equal(qPosts.length, 1);
    assert.equal(allPosts(qRes.calls).length, 1);
    const qEvId = eventIdOf(qPosts[0].body.text);
    assert.deepEqual(qRes.out, [`${qEvId} QUESTION to "${proj.name}": sent. Do not send it again.`]);

    // Deliver the question to MAIN via setup so MAIN can answer it
    const recvQ = await setupCli(MAIN, ['receive', qPosts[0].body.text]);
    assert.equal(recvQ.code, EXIT.OK, recvQ.err.join('\n'));
    const projWithQ = await readJson(projectFile);
    assert.equal(projWithQ.questions.length, 1);
    const questionId = projWithQ.questions[0].questionId;

    // 4. wsr answer
    const ansRes = await spawnWsr(['answer', questionId, '--source', 'user', '-'], {
      session: MAIN,
      stdin: piped('Target the main branch.'),
      routes: {
        [`POST /api/v0/sessions/${KID}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(ansRes.code, EXIT.OK, `stderr=${ansRes.stderr}\nstdout=${ansRes.stdout}`);
    assert.deepEqual(ansRes.err, []);
    const ansPosts = msgPosts(ansRes.calls, KID);
    assert.equal(ansPosts.length, 1);
    assert.equal(allPosts(ansRes.calls).length, 1);
    const ansEvId = eventIdOf(ansPosts[0].body.text);
    assert.deepEqual(ansRes.out, [
      `answer: question=${questionId} seat=${slot8} source=user`,
      `${ansEvId} ANSWER to "${seat.name}": sent. Do not send it again.`,
    ]);

    // 5. wsr handoff ask
    const askRes = await spawnWsr(['handoff', 'ask', slot8], {
      session: MAIN,
      routes: {
        [`POST /api/v0/sessions/${KID}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(askRes.code, EXIT.OK, `stderr=${askRes.stderr}\nstdout=${askRes.stdout}`);
    assert.deepEqual(askRes.err, []);
    const askPosts = msgPosts(askRes.calls, KID);
    assert.equal(askPosts.length, 1);
    assert.equal(allPosts(askRes.calls).length, 1);
    const askEvId = eventIdOf(askPosts[0].body.text);
    const projAfterAsk = await readJson(projectFile);
    const passcode = projAfterAsk.slots[0].request.passcode;
    assert.match(passcode, new RegExp(`^handoff-${slot8}-[0-9a-f]{8}$`));
    assert.deepEqual(askRes.out, [
      `${askEvId} WORK to "${seat.name}": sent. Do not send it again.`,
      `handoff ask seat=${slot8} passcode=${passcode}`,
    ]);

    // Verify the two plain send outbox records remain open on disk
    assert.equal((await readJson(path.join(stateDir, 'outbox', `${sendEvId}.json`))).endState, null);
    assert.equal((await readJson(path.join(stateDir, 'outbox', `${sendJsonEvId}.json`))).endState, null);
  });
});

test('not sent yet: HTTP 429 exits 3 with retry text and retries once the clock reaches nextRetryAt', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ stateDir, clock, spawnWsr }) => {
    const nextRetryAt = new Date(clock.t + 10 * MIN).toISOString();

    const first = await spawnWsr(['send', TARGET, '-'], {
      session: MAIN,
      now: clock.t,
      stdin: piped('Retry me when rate limit clears'),
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 429, json: { error: 'rate limited' } },
      },
    });
    assert.equal(first.code, EXIT.PENDING, `stderr=${first.stderr}\nstdout=${first.stdout}`);
    assert.deepEqual(first.err, []);
    const firstPosts = msgPosts(first.calls, TARGET);
    assert.equal(firstPosts.length, 1);
    const evId = eventIdOf(firstPosts[0].body.text);
    assert.deepEqual(first.out, [
      `${evId} MSG to "Target": not sent yet; the router retries after ${nextRetryAt}. Do not send it again.`,
    ]);

    // Before nextRetryAt: no retry happens
    const early = await spawnWsr(['status'], {
      session: MAIN,
      now: clock.t + 9 * MIN,
      routes: {},
    });
    assert.equal(early.code, EXIT.OK, early.stderr);
    assert.deepEqual(early.calls, []);

    // Once due (at nextRetryAt): the promised retry actually happens with the same event id
    const retry = await spawnWsr(['status'], {
      session: MAIN,
      now: clock.t + 10 * MIN,
      routes: {
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(retry.code, EXIT.OK, retry.stderr);
    assert.deepEqual(retry.err, []);
    const retryPosts = msgPosts(retry.calls, TARGET);
    assert.equal(retryPosts.length, 1);
    assert.equal(retryPosts[0].body.text, firstPosts[0].body.text);

    const record = await readJson(path.join(stateDir, 'outbox', `${evId}.json`));
    assert.equal(record.attempts.length, 2);
    assert.equal(record.attempts[0].class, 'not_sent');
    assert.equal(record.attempts[1].class, 'accepted');
    assert.equal(record.endState, null);

    // HTTP 404 (messages + execute fallback) also produces not-sent-yet text and exit 3
    const r404 = await spawnWsr(['send', TARGET, '-'], {
      session: MAIN,
      now: clock.t,
      stdin: piped('Retry me after 404'),
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 404, json: { error: 'not found' } },
        'POST /api/v0/droid/execute': { status: 404, json: { error: 'not found' } },
      },
    });
    assert.equal(r404.code, EXIT.PENDING, `stderr=${r404.stderr}\nstdout=${r404.stdout}`);
    assert.deepEqual(r404.err, []);
    const evId404 = eventIdOf(msgPosts(r404.calls, TARGET)[0].body.text);
    assert.deepEqual(r404.out, [
      `${evId404} MSG to "Target": not sent yet; the router retries after ${nextRetryAt}. Do not send it again.`,
    ]);
  });
});

test('unclear: HTTP 500 and timeout exit 3 with open-until text and make no second POST later', { timeout: CASE_MS }, async () => {
  for (const [label, postSpec] of [
    ['HTTP 500', { status: 500, json: { error: 'server error' } }],
    ['timeout', { abort: true }],
  ]) {
    await withEnv(async ({ clock, spawnWsr }) => {
      const deadlineAt = new Date(clock.t + 60 * MIN).toISOString();

      const first = await spawnWsr(['send', TARGET, '-'], {
        session: MAIN,
        now: clock.t,
        stdin: piped(`Unclear delivery (${label})`),
        routes: {
          'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
          [`POST /api/v0/sessions/${TARGET}/messages`]: postSpec,
        },
      });
      assert.equal(first.code, EXIT.PENDING, `${label}: stderr=${first.stderr}\nstdout=${first.stdout}`);
      assert.deepEqual(first.err, []);
      const firstPosts = msgPosts(first.calls, TARGET);
      assert.equal(firstPosts.length, 1, label);
      const evId = eventIdOf(firstPosts[0].body.text);
      assert.deepEqual(first.out, [
        `${evId} MSG to "Target": unclear whether it arrived (open until ${deadlineAt}). Do not send it again.`,
      ]);

      // Advance clock past the 10-minute retry spacing: still no second POST
      const mid = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 20 * MIN,
        routes: {},
      });
      assert.equal(mid.code, EXIT.OK, `${label} mid: ${mid.stderr}`);
      assert.deepEqual(allPosts(mid.calls), [], `${label}: must not POST again after unknown`);

      // Advance clock past the 60-minute deadline: only history GET, never a second POST
      const end = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 61 * MIN,
        routes: {
          [`GET /api/v0/sessions/${TARGET}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
        },
      });
      assert.equal(end.code, EXIT.UNPROVEN, `${label} end: ${end.stderr}`);
      assert.deepEqual(allPosts(end.calls), [], `${label}: must not POST at deadline`);
    });
  }
});

test('real failure: HTTP 401 and 403 exit 1 with FAILED(...) output unchanged', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ spawnWsr }) => {
    const r401 = await spawnWsr(['send', TARGET, '-'], {
      session: MAIN,
      stdin: piped('Unauthorized send'),
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 401, json: { error: 'invalid key' } },
      },
    });
    assert.equal(r401.code, EXIT.FAIL, `stderr=${r401.stderr}\nstdout=${r401.stdout}`);
    assert.deepEqual(r401.err, []);
    const evId401 = eventIdOf(msgPosts(r401.calls, TARGET)[0].body.text);
    assert.deepEqual(r401.out, [`${evId401} MSG to "Target": FAILED(AUTH)`]);

    const r403 = await spawnWsr(['send', TARGET, '-'], {
      session: MAIN,
      stdin: piped('Forbidden send'),
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 403, json: { error: 'forbidden' } },
        'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
      },
    });
    assert.equal(r403.code, EXIT.FAIL, `stderr=${r403.stderr}\nstdout=${r403.stdout}`);
    assert.deepEqual(r403.err, []);
    const evId403 = eventIdOf(msgPosts(r403.calls, TARGET)[0].body.text);
    assert.deepEqual(r403.out, [`${evId403} MSG to "Target": FAILED(NO_ACCESS)`]);
  });
});

test('held answer and held handoff ask exit 3 with unchanged waiting text and zero POSTs', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ helperStateDir, clock, setupCli, setupActiveProject, spawnWsr }) => {
    const { projectFile, slot8 } = await setupActiveProject();

    // Ask a question from KID and receive it in MAIN before the main switch
    const asked = await setupCli(KID, ['question', 'Need a decision before switching']);
    assert.equal(asked.code, EXIT.PENDING, asked.err.join('\n'));
    const recvQ = await setupCli(MAIN, ['receive', asked.posts[0].text]);
    assert.equal(recvQ.code, EXIT.OK, recvQ.err.join('\n'));
    const qId = (await readJson(projectFile)).questions[0].questionId;

    // Switch main to SECOND_MAIN while KID has not yet confirmed the main change
    await switchByHand({ stateDir: helperStateDir, successorId: SECOND_MAIN, at: clock.t, status: 'OPEN' });
    // Mark pre-existing switch/takeover events as already sent/done so pre-command maintenance makes no HTTP calls
    const switchedProj = await readJson(projectFile);
    const nowIso = new Date(clock.t).toISOString();
    const dlIso = new Date(clock.t + 60 * MIN).toISOString();
    for (const s of switchedProj.slots) {
      for (const e of s.events) {
        if (!e.endState && !e.attempts.length) {
          e.firstAttemptAt = nowIso;
          e.deadlineAt = dlIso;
          e.state = 'OPEN';
          e.attempts = [{ k: 1, at: nowIso, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
        }
      }
    }
    for (const e of switchedProj.mainEvents ?? []) {
      if (!e.endState) {
        e.state = 'DONE';
        e.endState = 'CONFIRMED';
      }
    }
    await writeJson(projectFile, switchedProj);

    // Held answer
    const heldAns = await spawnWsr(['answer', qId, '--source', 'user', '-'], {
      session: SECOND_MAIN,
      stdin: piped('Answer held until seat confirms'),
      routes: {},
    });
    assert.equal(heldAns.code, EXIT.PENDING, `stderr=${heldAns.stderr}\nstdout=${heldAns.stdout}`);
    assert.deepEqual(heldAns.err, []);
    assert.deepEqual(heldAns.calls, []);
    const projAfterAns = await readJson(projectFile);
    const ansEv = projAfterAns.slots[0].events.find((e) => e.typ === 'ANSWER');
    assert.ok(ansEv);
    assert.deepEqual(heldAns.out, [
      `answer: question=${qId} seat=${slot8} source=user`,
      `event ${ansEv.eventId.slice(0, 8).toLowerCase()} waits until seat ${slot8} confirms the main change`,
    ]);

    // Held handoff ask
    const heldAsk = await spawnWsr(['handoff', 'ask', slot8], {
      session: SECOND_MAIN,
      routes: {},
    });
    assert.equal(heldAsk.code, EXIT.PENDING, `stderr=${heldAsk.stderr}\nstdout=${heldAsk.stdout}`);
    assert.deepEqual(heldAsk.err, []);
    assert.deepEqual(heldAsk.calls, []);
    const projAfterAsk = await readJson(projectFile);
    const req = projAfterAsk.slots[0].request;
    assert.ok(req);
    assert.deepEqual(heldAsk.out, [
      `event ${req.eventId.slice(0, 8).toLowerCase()} waits until seat ${slot8} confirms the main change`,
      `handoff ask seat=${slot8} passcode=${req.passcode}`,
    ]);
  });
});

test('input file in messages/: deleted after accepted and after not sent yet, kept after real failure', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ stateDir, setupCli, spawnWsr }) => {
    const mk = await setupCli(MAIN, ['messages']);
    assert.equal(mk.code, EXIT.OK, mk.err.join('\n'));
    const messagesDir = path.join(stateDir, 'messages');

    // 1. Deleted after accepted (exit 0)
    const fAccepted = path.join(messagesDir, '00000001-accepted.txt');
    await fsp.writeFile(fAccepted, 'File body for accepted send', 'utf8');
    const rOk = await spawnWsr(['send', TARGET, '--file', fAccepted], {
      session: MAIN,
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(rOk.code, EXIT.OK, `stderr=${rOk.stderr}\nstdout=${rOk.stdout}`);
    assert.equal(fs.existsSync(fAccepted), false, 'input file must be deleted after accepted send');

    // 2. Deleted after not sent yet (HTTP 429, exit 3)
    const fRetry = path.join(messagesDir, '00000001-retry.txt');
    await fsp.writeFile(fRetry, 'File body for 429 send', 'utf8');
    const rRetry = await spawnWsr(['send', TARGET, '--file', fRetry], {
      session: MAIN,
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 429, json: { error: 'rate limited' } },
      },
    });
    assert.equal(rRetry.code, EXIT.PENDING, `stderr=${rRetry.stderr}\nstdout=${rRetry.stdout}`);
    assert.equal(fs.existsSync(fRetry), false, 'input file must be deleted after not-sent-yet (429)');

    // 3. Kept after real failure (HTTP 401, exit 1)
    const fFail = path.join(messagesDir, '00000001-fail.txt');
    await fsp.writeFile(fFail, 'File body for 401 send', 'utf8');
    const rFail = await spawnWsr(['send', TARGET, '--file', fFail], {
      session: MAIN,
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 401, json: { error: 'unauthorized' } },
      },
    });
    assert.equal(rFail.code, EXIT.FAIL, `stderr=${rFail.stderr}\nstdout=${rFail.stdout}`);
    assert.equal(fs.existsSync(fFail), true, 'input file must be kept after real failure (401)');
    assert.equal(await fsp.readFile(fFail, 'utf8'), 'File body for 401 send');
  });
});

test('final exit code remains Math.max(cmdExit, reportExit) and direct runCli without setting keeps exit 3', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ stateDir, clock, setupCli, spawnWsr }) => {
    // Direct runCli call without the entrypoint setting must keep exit 3 and old text
    const direct = await setupCli(MAIN, ['send', TARGET, '--file', await (async () => {
      const f = path.join(stateDir, '..', 'direct.txt');
      await fsp.writeFile(f, 'Direct runCli message', 'utf8');
      return f;
    })()]);
    assert.equal(direct.code, EXIT.PENDING, direct.err.join('\n'));
    const oldEvId = eventIdOf(direct.posts[0].text);
    const oldDl = new Date(clock.t + 60 * MIN).toISOString();
    assert.deepEqual(direct.out, [`${oldEvId} MSG to "Target": open until ${oldDl}`]);

    // Advance past old event deadline; child send succeeds (cmdExit 0) while old report exits 4 -> final exit 4
    const child = await spawnWsr(['send', TARGET, '-'], {
      session: MAIN,
      now: clock.t + 61 * MIN,
      stdin: piped('New message after old deadline'),
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`GET /api/v0/sessions/${TARGET}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(child.code, EXIT.UNPROVEN, `stderr=${child.stderr}\nstdout=${child.stdout}`);
    const newEvId = eventIdOf(msgPosts(child.calls, TARGET)[0].body.text);
    assert.deepEqual(child.out, [
      `${oldEvId} MSG to "Target": UNVERIFIABLE`,
      `${newEvId} MSG to "Target": sent. Do not send it again.`,
    ]);
  });
});

test('refused plain MSG: HTTP 413 and TLS error exit 1, keep messages/ file, make one POST, show in status, and never re-POST', { timeout: CASE_MS }, async () => {
  for (const [label, postSpec, reason] of [
    ['HTTP 413', { status: 413, json: { error: 'payload too large' } }, 'refused by the server (HTTP 413)'],
    ['TLS error', { errno: 'CERT_HAS_EXPIRED' }, 'no connection (CERT_HAS_EXPIRED)'],
  ]) {
    await withEnv(async ({ stateDir, clock, setupCli, spawnWsr }) => {
      const mk = await setupCli(MAIN, ['messages']);
      assert.equal(mk.code, EXIT.OK, mk.err.join('\n'));
      const msgFile = path.join(stateDir, 'messages', '00000001-refused.txt');
      await fsp.writeFile(msgFile, `Refused body (${label})`, 'utf8');
      const deadlineAt = new Date(clock.t + 60 * MIN).toISOString();

      // Send: refused -> exact line, exit 1, file kept, exactly 1 POST (no /droid/execute fallback)
      const sendRes = await spawnWsr(['send', TARGET, '--file', msgFile], {
        session: MAIN,
        now: clock.t,
        routes: {
          'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
          [`POST /api/v0/sessions/${TARGET}/messages`]: postSpec,
        },
      });
      assert.equal(sendRes.code, EXIT.FAIL, `${label}: stderr=${sendRes.stderr}\nstdout=${sendRes.stdout}`);
      assert.deepEqual(sendRes.err, [], label);
      assert.equal(fs.existsSync(msgFile), true, `${label}: --file inside messages/ must be kept`);
      assert.equal(await fsp.readFile(msgFile, 'utf8'), `Refused body (${label})`, label);
      const posts = msgPosts(sendRes.calls, TARGET);
      assert.equal(posts.length, 1, label);
      assert.equal(allPosts(sendRes.calls).length, 1, `${label}: must not fall back or POST twice`);
      const evId = eventIdOf(posts[0].body.text);
      assert.deepEqual(sendRes.out, [`${evId} MSG to "Target": not sent: ${reason}.`], label);

      // wsr status shows open plain MSG with ", not sent: <reason>"
      const st = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 5 * MIN,
        routes: {},
      });
      assert.equal(st.code, EXIT.OK, `${label} status: ${st.stderr}`);
      assert.deepEqual(st.err, [], label);
      assert.deepEqual(st.calls, [], label);
      assert.deepEqual(st.out, [
        `open ${evId} MSG to "Target": attempts 1/3, expires ${deadlineAt}, not sent: ${reason}`,
      ], label);

      // Later run after retry spacing: zero POSTs
      const mid = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 20 * MIN,
        routes: {},
      });
      assert.equal(mid.code, EXIT.OK, `${label} mid: ${mid.stderr}`);
      assert.deepEqual(allPosts(mid.calls), [], `${label}: must not POST on later run`);

      // After 60 minutes: history GET only (no POST), Already reported, exit 0
      const end = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 61 * MIN,
        routes: {
          [`GET /api/v0/sessions/${TARGET}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
        },
      });
      assert.equal(end.code, EXIT.OK, `${label} end: stderr=${end.stderr}\nstdout=${end.stdout}`);
      assert.deepEqual(end.err, [], label);
      assert.deepEqual(allPosts(end.calls), [], `${label}: must not POST at deadline`);
      assert.deepEqual(end.out, [
        `${evId} MSG to "Target": not sent: ${reason}. Already reported when you sent it.`,
        'no open events',
      ], label);
    });
  }
});

test('refused QUESTION with HTTP 413 exits 3 with reason and retries at the promised time', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ stateDir, clock, setupActiveProject, spawnWsr }) => {
    const { proj } = await setupActiveProject();
    const nextRetryAt = new Date(clock.t + 10 * MIN).toISOString();

    const first = await spawnWsr(['question', '-'], {
      session: KID,
      now: clock.t,
      stdin: piped('Question refused on first try'),
      routes: {
        [`GET /api/v0/sessions/${KID}`]: { status: 200, json: { sessionId: KID, title: 'Kid', computerId: HOST } },
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 413, json: { error: 'payload too large' } },
      },
    });
    assert.equal(first.code, EXIT.PENDING, `stderr=${first.stderr}\nstdout=${first.stdout}`);
    assert.deepEqual(first.err, []);
    const firstPosts = msgPosts(first.calls, MAIN);
    assert.equal(firstPosts.length, 1);
    assert.equal(allPosts(first.calls).length, 1);
    const evId = eventIdOf(firstPosts[0].body.text);
    assert.deepEqual(first.out, [
      `${evId} QUESTION to "${proj.name}": not sent yet: refused by the server (HTTP 413); the router retries after ${nextRetryAt}. Do not send it again.`,
    ]);

    // Before nextRetryAt: no retry
    const early = await spawnWsr(['status'], {
      session: KID,
      now: clock.t + 9 * MIN,
      routes: {},
    });
    assert.equal(early.code, EXIT.OK, early.stderr);
    assert.deepEqual(early.calls, []);

    // At nextRetryAt: retry happens with the same event id and text
    const retry = await spawnWsr(['status'], {
      session: KID,
      now: clock.t + 10 * MIN,
      routes: {
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(retry.code, EXIT.OK, retry.stderr);
    assert.deepEqual(retry.err, []);
    const retryPosts = msgPosts(retry.calls, MAIN);
    assert.equal(retryPosts.length, 1);
    assert.equal(retryPosts[0].body.text, firstPosts[0].body.text);

    const record = await readJson(path.join(stateDir, 'outbox', `${evId}.json`));
    assert.equal(record.attempts.length, 2);
    assert.equal(record.attempts[0].class, 'unknown');
    assert.equal(record.attempts[0].status, 413);
    assert.equal(record.attempts[1].class, 'accepted');
  });
});

test('fallback: HTTP 400 then 422 is refused (exit 1); HTTP 400 then timeout is unclear (exit 3)', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ stateDir, clock, setupCli, spawnWsr }) => {
    const mk = await setupCli(MAIN, ['messages']);
    assert.equal(mk.code, EXIT.OK, mk.err.join('\n'));
    const deadlineAt = new Date(clock.t + 60 * MIN).toISOString();

    // 1. 400 -> 422: not sent, exit 1, file kept
    const fRefused = path.join(stateDir, 'messages', '00000001-fb-422.txt');
    await fsp.writeFile(fRefused, 'Fallback refused body', 'utf8');
    const r422 = await spawnWsr(['send', TARGET, '--file', fRefused], {
      session: MAIN,
      now: clock.t,
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 400, json: { error: 'bad request' } },
        'POST /api/v0/droid/execute': { status: 422, json: { error: 'unprocessable' } },
      },
    });
    assert.equal(r422.code, EXIT.FAIL, `stderr=${r422.stderr}\nstdout=${r422.stdout}`);
    assert.deepEqual(r422.err, []);
    assert.equal(fs.existsSync(fRefused), true);
    assert.equal(allPosts(r422.calls).length, 2);
    const evId422 = eventIdOf(msgPosts(r422.calls, TARGET)[0].body.text);
    assert.deepEqual(r422.out, [
      `${evId422} MSG to "Target": not sent: refused by the server (HTTP 422).`,
    ]);

    // 2. 400 -> timeout: unclear, exit 3, file deleted
    const fUnclear = path.join(stateDir, 'messages', '00000001-fb-timeout.txt');
    await fsp.writeFile(fUnclear, 'Fallback timeout body', 'utf8');
    const rTo = await spawnWsr(['send', TARGET, '--file', fUnclear], {
      session: MAIN,
      now: clock.t,
      routes: {
        'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
        [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 400, json: { error: 'bad request' } },
        'POST /api/v0/droid/execute': { abort: true },
      },
    });
    assert.equal(rTo.code, EXIT.PENDING, `stderr=${rTo.stderr}\nstdout=${rTo.stdout}`);
    assert.deepEqual(rTo.err, []);
    assert.equal(fs.existsSync(fUnclear), false);
    assert.equal(allPosts(rTo.calls).length, 2);
    const evIdTo = eventIdOf(msgPosts(rTo.calls, TARGET)[0].body.text);
    assert.deepEqual(rTo.out, [
      `${evIdTo} MSG to "Target": unclear whether it arrived (open until ${deadlineAt}). Do not send it again.`,
    ]);
  });
});

test('unclear stays unclear: HTTP 408 and ECONNRESET exit 3 and end as UNVERIFIABLE with exit 4', { timeout: CASE_MS }, async () => {
  for (const [label, postSpec] of [
    ['HTTP 408', { status: 408, json: { error: 'request timeout' } }],
    ['ECONNRESET', { errno: 'ECONNRESET' }],
  ]) {
    await withEnv(async ({ clock, spawnWsr }) => {
      const deadlineAt = new Date(clock.t + 60 * MIN).toISOString();

      const first = await spawnWsr(['send', TARGET, '-'], {
        session: MAIN,
        now: clock.t,
        stdin: piped(`Unclear (${label})`),
        routes: {
          'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
          [`POST /api/v0/sessions/${TARGET}/messages`]: postSpec,
        },
      });
      assert.equal(first.code, EXIT.PENDING, `${label}: stderr=${first.stderr}\nstdout=${first.stdout}`);
      assert.deepEqual(first.err, [], label);
      const evId = eventIdOf(msgPosts(first.calls, TARGET)[0].body.text);
      assert.deepEqual(first.out, [
        `${evId} MSG to "Target": unclear whether it arrived (open until ${deadlineAt}). Do not send it again.`,
      ], label);

      // status does not append ", not sent:"
      const st = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 5 * MIN,
        routes: {},
      });
      assert.equal(st.code, EXIT.OK, `${label} status: ${st.stderr}`);
      assert.deepEqual(st.out, [
        `open ${evId} MSG to "Target": attempts 1/3, expires ${deadlineAt}`,
      ], label);

      // After 60 minutes: UNVERIFIABLE with exit 4
      const end = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 61 * MIN,
        routes: {
          [`GET /api/v0/sessions/${TARGET}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
        },
      });
      assert.equal(end.code, EXIT.UNPROVEN, `${label} end: ${end.stderr}`);
      assert.deepEqual(end.out, [
        `${evId} MSG to "Target": UNVERIFIABLE`,
        'no open events',
      ], label);
    });
  }
});

for (const useTick of [false, true]) {
  const mode = useTick ? 'after tick' : 'direct';

  test(`after 60 minutes (${mode}): MSG Already reported gives exit 0 on successful command`, { timeout: CASE_MS }, async () => {
    await withEnv(async ({ clock, spawnWsr }) => {
      const first = await spawnWsr(['send', TARGET, '-'], {
        session: MAIN,
        now: clock.t,
        stdin: piped('First refused send'),
        routes: {
          'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
          [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 413, json: { error: 'too large' } },
        },
      });
      assert.equal(first.code, EXIT.FAIL, `${mode}: ${first.stderr}`);
      const oldEvId = eventIdOf(msgPosts(first.calls, TARGET)[0].body.text);

      if (useTick) {
        const t = await spawnWsr(['tick'], {
          session: MAIN,
          now: clock.t + 61 * MIN,
          routes: {
            [`GET /api/v0/sessions/${TARGET}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
          },
        });
        assert.deepEqual(t.out, [], `${mode}: tick must be silent`);
      }

      const nextSend = await spawnWsr(['send', TARGET, '-'], {
        session: MAIN,
        now: clock.t + 61 * MIN,
        stdin: piped('Corrected message'),
        routes: {
          'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
          ...(!useTick ? { [`GET /api/v0/sessions/${TARGET}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } } } : {}),
          [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 200, json: { ok: true } },
        },
      });
      assert.equal(nextSend.code, EXIT.OK, `${mode}: stderr=${nextSend.stderr}\nstdout=${nextSend.stdout}`);
      assert.deepEqual(nextSend.err, [], mode);
      const newEvId = eventIdOf(msgPosts(nextSend.calls, TARGET)[0].body.text);
      assert.deepEqual(nextSend.out, [
        `${oldEvId} MSG to "Target": not sent: refused by the server (HTTP 413). Already reported when you sent it.`,
        `${newEvId} MSG to "Target": sent. Do not send it again.`,
      ], mode);
    });
  });

  test(`after 60 minutes (${mode}): QUESTION after 3 refusals gives not sent and exit 1`, { timeout: CASE_MS }, async () => {
    await withEnv(async ({ clock, setupActiveProject, spawnWsr }) => {
      const { proj } = await setupActiveProject();
      const q1 = await spawnWsr(['question', '-'], {
        session: KID,
        now: clock.t,
        stdin: piped('Question refused thrice'),
        routes: {
          [`GET /api/v0/sessions/${KID}`]: { status: 200, json: { sessionId: KID, title: 'Kid', computerId: HOST } },
          [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 413, json: { error: 'too large' } },
        },
      });
      assert.equal(q1.code, EXIT.PENDING, `${mode}: ${q1.stderr}`);
      const qEvId = eventIdOf(msgPosts(q1.calls, MAIN)[0].body.text);

      for (const mins of [10, 20]) {
        const r = await spawnWsr(['status'], {
          session: KID,
          now: clock.t + mins * MIN,
          routes: {
            [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 413, json: { error: 'too large' } },
          },
        });
        assert.equal(r.code, EXIT.OK, `${mode} retry ${mins}: ${r.stderr}`);
        assert.equal(msgPosts(r.calls, MAIN).length, 1, `${mode} retry ${mins}`);
      }

      if (useTick) {
        const t = await spawnWsr(['tick'], {
          session: KID,
          now: clock.t + 61 * MIN,
          routes: {
            [`GET /api/v0/sessions/${MAIN}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
          },
        });
        assert.deepEqual(t.out, [], `${mode}: tick must be silent`);
      }

      const end = await spawnWsr(['status'], {
        session: KID,
        now: clock.t + 61 * MIN,
        routes: !useTick
          ? { [`GET /api/v0/sessions/${MAIN}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } } }
          : {},
      });
      assert.equal(end.code, EXIT.FAIL, `${mode} q end: stderr=${end.stderr}\nstdout=${end.stdout}`);
      assert.deepEqual(end.err, [], mode);
      assert.deepEqual(end.out, [
        `${qEvId} QUESTION to "${proj.name}": not sent: refused by the server (HTTP 413).`,
        'no open events',
      ], mode);
    });
  });

  test(`after 60 minutes (${mode}): ANSWER after 3 refusals gives not sent and exit 1`, { timeout: CASE_MS }, async () => {
    await withEnv(async ({ clock, setupCli, setupActiveProject, spawnWsr }) => {
      const { projectFile, seat } = await setupActiveProject();
      const asked = await setupCli(KID, ['question', 'Need an answer']);
      assert.equal(asked.code, EXIT.PENDING, asked.err.join('\n'));
      const recvQ = await setupCli(MAIN, ['receive', asked.posts[0].text]);
      assert.equal(recvQ.code, EXIT.OK, recvQ.err.join('\n'));
      const qId = (await readJson(projectFile)).questions[0].questionId;

      const a1 = await spawnWsr(['answer', qId, '--source', 'user', '-'], {
        session: MAIN,
        now: clock.t,
        stdin: piped('Answer refused thrice'),
        routes: {
          [`POST /api/v0/sessions/${KID}/messages`]: { status: 413, json: { error: 'too large' } },
        },
      });
      assert.equal(a1.code, EXIT.PENDING, `${mode} ans1: ${a1.stderr}`);
      const ansEvId = eventIdOf(msgPosts(a1.calls, KID)[0].body.text);

      for (const mins of [10, 20]) {
        const r = await spawnWsr(['status'], {
          session: MAIN,
          now: clock.t + mins * MIN,
          routes: {
            [`POST /api/v0/sessions/${KID}/messages`]: { status: 413, json: { error: 'too large' } },
          },
        });
        assert.equal(r.code, EXIT.OK, `${mode} ans retry ${mins}: ${r.stderr}`);
        assert.equal(msgPosts(r.calls, KID).length, 1, `${mode} ans retry ${mins}`);
      }

      if (useTick) {
        const t = await spawnWsr(['tick'], {
          session: MAIN,
          now: clock.t + 61 * MIN,
          routes: {
            [`GET /api/v0/sessions/${KID}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
          },
        });
        assert.deepEqual(t.out, [], `${mode}: tick must be silent`);
      }

      const end = await spawnWsr(['status'], {
        session: MAIN,
        now: clock.t + 61 * MIN,
        routes: !useTick
          ? { [`GET /api/v0/sessions/${KID}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } } }
          : {},
      });
      assert.equal(end.code, EXIT.FAIL, `${mode} ans end: stderr=${end.stderr}\nstdout=${end.stdout}`);
      assert.deepEqual(end.err, [], mode);
      assert.deepEqual(end.out, [
        `${ansEvId} ANSWER to "${seat.name}": not sent: refused by the server (HTTP 413).`,
        'no open events',
      ], mode);
    });
  });
}

test('mixed attempts with one unclear attempt (including redirected attempts) stay UNVERIFIABLE with exit 4', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ stateDir, clock, setupActiveProject, spawnWsr }) => {
    const { proj } = await setupActiveProject();

    // QUESTION: attempt 1 = 413, attempt 2 = 500 (unclear), attempt 3 = 413 -> UNVERIFIABLE (exit 4)
    const q1 = await spawnWsr(['question', '-'], {
      session: KID,
      now: clock.t,
      stdin: piped('Mixed attempts question'),
      routes: {
        [`GET /api/v0/sessions/${KID}`]: { status: 200, json: { sessionId: KID, title: 'Kid', computerId: HOST } },
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 413, json: { error: 'too large' } },
      },
    });
    assert.equal(q1.code, EXIT.PENDING, q1.stderr);
    const qEvId = eventIdOf(msgPosts(q1.calls, MAIN)[0].body.text);

    const q2 = await spawnWsr(['status'], {
      session: KID,
      now: clock.t + 10 * MIN,
      routes: {
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 500, json: { error: 'server error' } },
      },
    });
    assert.equal(q2.code, EXIT.OK, q2.stderr);

    const q3 = await spawnWsr(['status'], {
      session: KID,
      now: clock.t + 20 * MIN,
      routes: {
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 413, json: { error: 'too large' } },
      },
    });
    assert.equal(q3.code, EXIT.OK, q3.stderr);

    const end = await spawnWsr(['status'], {
      session: KID,
      now: clock.t + 61 * MIN,
      routes: {
        [`GET /api/v0/sessions/${MAIN}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      },
    });
    assert.equal(end.code, EXIT.UNPROVEN, `stderr=${end.stderr}\nstdout=${end.stdout}`);
    assert.deepEqual(end.out, [
      `${qEvId} QUESTION to "${proj.name}": UNVERIFIABLE`,
      'no open events',
    ]);

    // Redirected QUESTION: current attempts all 413, but redirects[0].attempts has an unclear 500 -> UNVERIFIABLE (exit 4)
    const qRedir = await spawnWsr(['question', '-'], {
      session: KID,
      now: clock.t + 70 * MIN,
      stdin: piped('Redirected question with unclear prior attempt'),
      routes: {
        [`GET /api/v0/sessions/${KID}`]: { status: 200, json: { sessionId: KID, title: 'Kid', computerId: HOST } },
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 413, json: { error: 'too large' } },
      },
    });
    assert.equal(qRedir.code, EXIT.PENDING, qRedir.stderr);
    const rEvId = eventIdOf(msgPosts(qRedir.calls, MAIN)[0].body.text);
    const rPath = path.join(stateDir, 'outbox', `${rEvId}.json`);
    const rRec = await readJson(rPath);
    rRec.redirects = [{
      at: new Date(clock.t + 69 * MIN).toISOString(),
      from: SECOND_MAIN,
      to: MAIN,
      attempts: [{ k: 1, at: new Date(clock.t + 68 * MIN).toISOString(), endpoint: 'messages', class: 'unknown', status: 500, errno: null }],
    }];
    await writeJson(rPath, rRec);

    const endRedir = await spawnWsr(['status'], {
      session: KID,
      now: clock.t + 131 * MIN,
      routes: {
        [`GET /api/v0/sessions/${MAIN}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      },
    });
    assert.equal(endRedir.code, EXIT.UNPROVEN, `stderr=${endRedir.stderr}\nstdout=${endRedir.stdout}`);
    assert.deepEqual(endRedir.out, [
      `${rEvId} QUESTION to "${proj.name}": UNVERIFIABLE`,
      'no open events',
    ]);
  });
});

test('router notice refused once ends with not sent and exit 1 (not Already reported)', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ clock, setupActiveProject, spawnWsr }) => {
    const { projectFile, proj } = await setupActiveProject();
    // Add an UNCLEAR seat without noticeAt so tick sends a router notice (projectId: proj.projectId) to main
    proj.slots.push({
      roleId: uid(99),
      name: 'Stuck Seat',
      source: { kind: 'template', id: 'custom' },
      sessionId: null,
      hostComputerId: null,
      models: { orchestrator: 'model-orch', agent: 'model-agent' },
      state: 'UNCLEAR',
      workText: 'Work',
      events: [],
    });
    await writeJson(projectFile, proj);

    const tickRes = await spawnWsr(['tick'], {
      session: MAIN,
      now: clock.t,
      routes: {
        [`POST /api/v0/sessions/${MAIN}/messages`]: { status: 413, json: { error: 'too large' } },
      },
    });
    assert.deepEqual(tickRes.out, []);
    const noticePosts = msgPosts(tickRes.calls, MAIN);
    assert.equal(noticePosts.length, 1);
    const noticeEvId = eventIdOf(noticePosts[0].body.text);

    // After 60 minutes: normal "not sent:" with exit 1 (NOT "Already reported")
    const end = await spawnWsr(['status'], {
      session: MAIN,
      now: clock.t + 61 * MIN,
      routes: {
        [`GET /api/v0/sessions/${MAIN}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
      },
    });
    assert.equal(end.code, EXIT.FAIL, `stderr=${end.stderr}\nstdout=${end.stdout}`);
    assert.deepEqual(end.err, []);
    assert.deepEqual(end.out, [
      `${noticeEvId} MSG to "main": not sent: refused by the server (HTTP 413).`,
      'no open events',
    ]);
  });
});

test('direct runCli without sentIsSuccess: refused MSG keeps legacy text, status, and UNVERIFIABLE exit 4', { timeout: CASE_MS }, async () => {
  await withEnv(async ({ root, home, clock }) => {
    const deadlineAt = new Date(clock.t + 60 * MIN).toISOString();
    const f = path.join(root, 'direct-413.txt');
    await fsp.writeFile(f, 'Direct refused MSG', 'utf8');
    let uuidSeq = 500;
    const runDirect = async (argv, routes) => {
      const out = [], err = [], posts = [];
      const code = await runCli(argv, {
        os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
        platform: process.platform,
        env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_SESSION_ID: MAIN },
        fetch: async (url, init = {}) => {
          const u = new URL(url);
          const method = (init.method ?? 'GET').toUpperCase();
          if (method === 'POST') posts.push({ path: u.pathname, text: JSON.parse(init.body).text });
          const spec = routes[`${method} ${u.pathname}${u.search}`] ?? routes[`${method} ${u.pathname}`];
          assert.ok(spec, `unexpected fetch ${method} ${u.pathname}${u.search}`);
          const status = spec.status ?? 200;
          const raw = JSON.stringify(spec.json ?? {});
          return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
        },
        now: () => new Date(clock.t),
        randomUUID: () => uid(++uuidSeq),
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      });
      return { code, out, err, posts };
    };

    const sent = await runDirect(['send', TARGET, '--file', f], {
      'GET /api/v0/sessions/workstreams/home': defaultHomeRoute(),
      [`POST /api/v0/sessions/${TARGET}/messages`]: { status: 413, json: { error: 'too large' } },
    });
    assert.equal(sent.code, EXIT.PENDING, sent.err.join('\n'));
    const evId = eventIdOf(sent.posts[0].text);
    assert.deepEqual(sent.out, [`${evId} MSG to "Target": open until ${deadlineAt}`]);

    const st = await runDirect(['status'], {});
    assert.equal(st.code, EXIT.OK, st.err.join('\n'));
    assert.deepEqual(st.out, [`open ${evId} MSG to "Target": attempts 1/3, expires ${deadlineAt}`]);

    clock.t += 61 * MIN;
    const end = await runDirect(['status'], {
      [`GET /api/v0/sessions/${TARGET}/messages?role=user&limit=50`]: { status: 200, json: { messages: [] } },
    });
    assert.equal(end.code, EXIT.UNPROVEN, end.err.join('\n'));
    assert.deepEqual(end.out, [`${evId} MSG to "Target": UNVERIFIABLE`, 'no open events']);
  });
});
