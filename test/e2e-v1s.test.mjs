import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as nodeOs from 'node:os';
import path from 'node:path';
import { isFsWrite } from '../test-helpers/fs-writes.mjs';
import { fixedPrefixUid as uid } from '../test-helpers/session-api.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';
import '../test-helpers/skip-disk-sync.mjs';

// Lazy loaders: no top-level static import of any product module.
const loadCli = () => import('../workstream-router/bin/wsr.mjs');
const loadState = () => import('../workstream-router/bin/state.mjs');

const STATE_DIR_NAME = '.droid-workstream-router';
const FAKE_KEY = 'test-key-not-real';
const PROC_FAKE_KEY = 'proc-env-key-not-real';
const COMP_A = 'comp-host-alpha';
const COMP_B = 'comp-host-beta';
const MIN = 60 * 1000;
const BASE_TIME = Date.parse('2026-06-01T10:00:00.000Z');
const DROID_HELP_STDOUT = [
  'Usage: droid exec [options] [prompt]',
  '',
  'Available Models:',
  '  model-orch         Orchestrator Model',
  '  model-orch2        Second Orchestrator Model',
  '  model-agent        Agent Model',
  '  model-wrong        Mismatched Model',
  '',
].join('\n');

const sha16 = (s) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16);
const isWriteMethod = (m) => m === 'POST' || m === 'PATCH' || m === 'DELETE' || m === 'PUT';
const FS_WRITES_URL = new URL('../test-helpers/fs-writes.mjs', import.meta.url).href;

const RACE_CHILD_SCRIPT = `
import { isFsWrite } from ${JSON.stringify(FS_WRITES_URL)};
import * as fsp from 'node:fs/promises';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const home = process.env.WSR_HOME;
const mainId = process.env.WSR_MAIN_ID;
const childId = process.env.WSR_CHILD_ID;
const childTitle = process.env.WSR_CHILD_TITLE;
const childComp = process.env.WSR_CHILD_COMP;
const homeEntries = JSON.parse(process.env.WSR_HOME_ENTRIES);
const workFile = process.env.WSR_WORK_FILE;
const nowIso = process.env.WSR_NOW;
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
let seq = Number(process.env.WSR_UUID_START);
let posts = 0;
let calls = 0;
const fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = (init.method || 'GET').toUpperCase();
  calls += 1;
  if (method === 'POST') posts += 1;
  let json;
  if (method === 'GET' && u.pathname === '/api/v0/sessions/workstreams/home') {
    json = {
      workstreams: homeEntries.map((e) => ({
        sessionId: e.sessionId, title: e.title ?? 'Workstream', status: e.status ?? 'running',
        access: e.access ?? 'owner', needsActionCount: 0, preview: '',
        createdAt: '2026-06-01T09:00:00.000Z', updatedAt: '2026-06-01T09:30:00.000Z',
      })),
      pagination: { hasMore: false, nextCursor: null },
    };
  } else if (method === 'GET' && u.pathname === '/api/v0/sessions/' + childId) {
    json = { sessionId: childId, title: childTitle, status: 'running', computerId: childComp };
  } else if (method === 'POST' && u.pathname === '/api/v0/sessions/' + childId + '/messages') {
    json = { ok: true };
  } else {
    throw new Error('unexpected fetch: ' + method + ' ' + u.pathname + u.search);
  }
  const raw = JSON.stringify(json);
  return { ok: true, status: 200, text: async () => raw, json: async () => json };
};
const err = [];
const fsMutating = [];
const darwinLocksDir = process.platform === 'darwin' ? path.posix.join(home, '.droid-workstream-router', 'locks') : null;
const darwinLockFile = darwinLocksDir !== null ? path.posix.join(darwinLocksDir, 'state.lck') : null;
const isDarwinLockStep = (prop, args) => darwinLocksDir !== null && (
  (prop === 'mkdir' && args[0] === darwinLocksDir)
  || (prop === 'open' && args[0] === darwinLockFile)
);
const fhMutOps = new Set([
  'write', 'writev', 'writeFile', 'appendFile', 'truncate', 'chmod', 'chown', 'utimes', 'createWriteStream',
]);
const wrapFh = (fh) => (fh && typeof fh === 'object' ? new Proxy(fh, {
  get(target, prop) {
    const orig = target[prop];
    if (typeof orig !== 'function') return orig;
    return (...args) => {
      if (fhMutOps.has(prop)) fsMutating.push('FileHandle.' + String(prop));
      return orig.apply(target, args);
    };
  },
}) : fh);
const fs = new Proxy(fsp, {
  get(target, prop) {
    const orig = target[prop];
    if (typeof orig !== 'function') return orig;
    return async (...args) => {
      if (isFsWrite(prop, args) && !isDarwinLockStep(prop, args)) {
        fsMutating.push(String(prop));
      }
      const res = await orig.apply(target, args);
      return prop === 'open' ? wrapFh(res) : res;
    };
  },
});
const code = await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], {
  os: { userInfo: () => ({ homedir: home, username: 'test-user' }), homedir: () => home },
  fs,
  platform: process.platform,
  pid: process.env.WSR_PID ? Number(process.env.WSR_PID) : process.pid,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId },
  fetch,
  now: () => new Date(nowIso),
  randomUUID: () => uid(++seq),
  out: () => {},
  err: (l) => err.push(l),
  ...(process.env.WSR_LOCK_WAIT_MS !== undefined ? { lockWaitMs: Number(process.env.WSR_LOCK_WAIT_MS) } : {}),
});
console.log(JSON.stringify({ code, posts, calls, err, fsMutating }));
process.exit(code);
`;

function spawnChildScript(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
      killSignal: 'SIGKILL',
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function parseChildResult(raw) {
  assert.equal(raw.signal, null, `child killed by signal ${raw.signal}: stderr=${raw.stderr}`);
  const line = raw.stdout.trim();
  assert.ok(line.length > 0, `child produced empty stdout (exit=${raw.code}): stderr=${raw.stderr}`);
  const parsed = JSON.parse(line);
  assert.equal(raw.code, parsed.code, `child process exit (${raw.code}) != runCli code (${parsed.code})`);
  return parsed;
}

async function withTempDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(nodeOs.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function withTwoHosts(fn, optsA = {}, optsB = {}) {
  return withTempDir('wsr-e2e-a-', async (homeA) =>
    withTempDir('wsr-e2e-b-', async (homeB) => {
      const hostA = await createHost(homeA, { clockStart: BASE_TIME, pid: 31001, uuidStart: 1000, ...optsA });
      const hostB = await createHost(homeB, { clockStart: BASE_TIME + 2 * MIN, pid: 32001, uuidStart: 2000, ...optsB });
      return fn(hostA, hostB);
    }));
}

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

async function snapshotTree(rootDir) {
  if (!(await exists(rootDir))) return null;
  const out = {};
  async function walk(cur, rel) {
    const entries = await fsp.readdir(cur, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { out[`${r}/`] = '<dir>'; await walk(full, r); }
      else out[r] = await fsp.readFile(full);
    }
  }
  await walk(rootDir, '');
  return out;
}

function wrapFs(mutatingLog, faults = {}, { stateDir = null, platform = process.platform } = {}) {
  const darwinLocksDir = platform === 'darwin' && stateDir !== null ? path.posix.join(stateDir, 'locks') : null;
  const darwinLockFile = darwinLocksDir !== null ? path.posix.join(darwinLocksDir, 'state.lck') : null;
  const isDarwinLockStep = (prop, args) => darwinLocksDir !== null && (
    (prop === 'mkdir' && args[0] === darwinLocksDir)
    || (prop === 'open' && args[0] === darwinLockFile)
  );
  return new Proxy(fsp, {
    get(target, prop, receiver) {
      const orig = Reflect.get(target, prop, receiver);
      if (typeof orig !== 'function') return orig;
      return async (...args) => {
        const isMut = isFsWrite(prop, args) && !isDarwinLockStep(prop, args);
        if (isMut) mutatingLog.push({ op: prop, args });
        if (typeof faults[prop] === 'function') return faults[prop]((...a) => orig.apply(target, a), ...args);
        return orig.apply(target, args);
      };
    },
  });
}

function makeFakeFetch(routes, callLog, allCallLog, onFetch) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const query = Object.fromEntries(u.searchParams.entries());
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const rec = { method, path: u.pathname, query, body, url: String(url) };
    callLog.push(rec);
    allCallLog.push(rec);
    if (onFetch) await onFetch(rec);

    const key = `${method} ${u.pathname}`;
    const handler = Object.prototype.hasOwnProperty.call(routes, key) ? routes[key]
      : Object.prototype.hasOwnProperty.call(routes, '*') ? routes['*'] : null;
    if (handler === null) throw new Error(`unexpected fetch: ${key}${u.search}`);
    const spec = typeof handler === 'function' ? await handler(rec, init) : handler;
    if (spec instanceof Error) throw spec;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => raw,
      json: async () => (raw ? JSON.parse(raw) : null),
    };
  };
}

async function createHost(home, {
  clockStart = BASE_TIME,
  pid = 31001,
  uuidStart = 1000,
  sessionId = '',
  platform = process.platform,
} = {}) {
  const binDir = path.join(home, 'bin');
  const droidBin = path.join(binDir, platform === 'win32' ? 'droid.exe' : 'droid');
  await fsp.mkdir(binDir, { recursive: true });
  await fsp.writeFile(droidBin, '', 'utf8');
  if (platform !== 'win32') await fsp.chmod(droidBin, 0o755);

  const clock = { t: clockStart };
  let uuidSeq = uuidStart;
  const allCalls = [];
  const stateDir = path.join(home, STATE_DIR_NAME);

  async function run(argv, {
    sessionId: callSession = sessionId,
    routes = {},
    onFetch = null,
    fsFaults = {},
    osOverride = null,
    envOverride = {},
    execFile = null,
    stdin = '',
    pidOverride = pid,
    restOptions = undefined,
    lockWaitMs = undefined,
  } = {}) {
    const { runCli } = await loadCli();
    const out = [], err = [], calls = [], fsMutating = [], execCalls = [], sleepCalls = [];
    const osObj = osOverride ?? {
      userInfo: () => ({ homedir: home, username: 'test-user' }),
      homedir: () => home,
    };
    const env = {
      HOME: home,
      USERPROFILE: home,
      PATH: binDir,
      FACTORY_API_KEY: FAKE_KEY,
      ...(callSession ? { FACTORY_SESSION_ID: callSession } : {}),
      ...envOverride,
    };
    const fakeExecFile = async (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      if (execFile) return execFile(cmd, args, opts);
      if (Array.isArray(args) && args[0] === 'exec' && args[1] === '--help') return { stdout: DROID_HELP_STDOUT, stderr: '' };
      if (Array.isArray(args) && args[0] === 'plugin' && args[1] === 'uninstall') return { stdout: 'uninstalled ok\n', stderr: '' };
      throw new Error(`unexpected execFile: ${cmd} ${JSON.stringify(args)}`);
    };
    const deps = {
      os: osObj,
      fs: wrapFs(fsMutating, fsFaults, { stateDir, platform }),
      env,
      platform,
      pid: pidOverride,
      now: () => new Date(clock.t),
      randomUUID: () => uid(++uuidSeq),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      fetch: makeFakeFetch(routes, calls, allCalls, onFetch),
      execFile: fakeExecFile,
      sleep: async (ms) => { sleepCalls.push(ms); clock.t += ms; },
      readStdin: async () => stdin,
      updateCheck: installedRouter(home),
      ...(restOptions ? { restOptions } : {}),
      ...(lockWaitMs !== undefined ? { lockWaitMs } : {}),
    };
    const code = await runCli(argv, deps);
    return {
      code, out, err, calls, fsMutating, execCalls, sleepCalls,
      httpWrites: calls.filter((c) => isWriteMethod(c.method)),
      posts: calls.filter((c) => c.method === 'POST'),
      patches: calls.filter((c) => c.method === 'PATCH'),
      deletes: calls.filter((c) => c.method === 'DELETE'),
    };
  }

  return {
    home, binDir, droidBin, stateDir, clock, allCalls,
    allHttpWrites: () => allCalls.filter((c) => isWriteMethod(c.method)),
    allPosts: () => allCalls.filter((c) => c.method === 'POST'),
    advance(ms) { clock.t += ms; },
    run,
  };
}

function homePage(entries) {
  return {
    status: 200,
    json: {
      workstreams: entries.map((e) => ({
        sessionId: e.sessionId, title: e.title ?? 'Workstream', status: e.status ?? 'running',
        access: e.access ?? 'owner', needsActionCount: 0, preview: '',
        createdAt: '2026-06-01T09:00:00.000Z', updatedAt: '2026-06-01T09:30:00.000Z',
      })),
      pagination: { hasMore: false, nextCursor: null },
    },
  };
}

const sessionDetail = (sessionId, { title = 'Workstream', computerId = COMP_A, status = 'running' } = {}) =>
  ({ status: 200, json: { sessionId, title, computerId, status } });

const computersRoute = (ids) =>
  ({ 'GET /api/v0/computers': { status: 200, json: { computers: ids.map((computerId) => ({ computerId, name: computerId })) } } });

const msgRoute = (targetId, onText) => ({
  [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
    if (onText) onText(rec.body.text, rec);
    return { status: 200, json: { ok: true } };
  },
});

async function startProject(host, { sessionId, title = 'Project Alpha', computerId = COMP_A }) {
  const { EXIT } = await loadCli();
  const r = await host.run(['start'], {
    sessionId,
    routes: {
      'GET /api/v0/sessions/workstreams/home': homePage([{ sessionId, title, access: 'owner' }]),
      [`GET /api/v0/sessions/${sessionId}`]: sessionDetail(sessionId, { title, computerId }),
      ...computersRoute([computerId]),
    },
  });
  assert.equal(r.code, EXIT.OK, `start failed: ${r.err.join('\n')}`);
  assert.equal(r.httpWrites.length, 0);
  const { file, data } = await readOnlyProject(host.stateDir);
  return { projectPath: file, project: data, result: r };
}

async function addExistingSeat(mainHost, mainId, childId, {
  title = 'Worker Child', computerId = COMP_B, workText = 'Task body.', model = 'unchanged', answerModelId = null,
} = {}) {
  const wf = path.join(mainHost.home, `work-${childId.slice(-4)}.txt`);
  await fsp.writeFile(wf, workText, 'utf8');
  let assignText = null;
  const routes = {
    'GET /api/v0/sessions/workstreams/home': homePage([{ sessionId: childId, title }]),
    [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title, computerId }),
    ...(model === 'unchanged'
      ? msgRoute(childId, (t) => { assignText = t; })
      : makeModelRoutes(childId, { answerModelId: answerModelId ?? model, onMessage: (t) => { assignText = t; } })),
  };
  const res = await mainHost.run(
    ['team', 'add', '--existing', childId, '--model', model, '--text-file', wf, ...(model === 'unchanged' ? [] : ['--force'])],
    { sessionId: mainId, routes },
  );
  return { res, assignText, workFile: wf };
}

async function receiveWithReply(host, sessionId, replyTargetId, text) {
  let reply = null;
  const res = await host.run(['receive', text], {
    sessionId,
    routes: msgRoute(replyTargetId, (t) => { reply = t; }),
  });
  return { res, reply };
}

async function readOnlyProject(stateDir) {
  const dir = path.join(stateDir, 'projects');
  const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 1, `expected 1 project file, got ${files.length}`);
  const file = path.join(dir, files[0]);
  return { file, data: JSON.parse(await fsp.readFile(file, 'utf8')) };
}

async function readProjectById(stateDir, projectId) {
  const file = path.join(stateDir, 'projects', `${projectId}.json`);
  return { file, data: JSON.parse(await fsp.readFile(file, 'utf8')) };
}

async function readSessionFile(stateDir, sessionId) {
  const file = path.join(stateDir, 'sessions', `${sessionId}.json`);
  if (!(await exists(file))) return null;
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

async function readOnlyOutbox(stateDir) {
  const dir = path.join(stateDir, 'outbox');
  const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 1, `expected 1 outbox file, got ${files.length}`);
  const file = path.join(dir, files[0]);
  return { file, data: JSON.parse(await fsp.readFile(file, 'utf8')) };
}

function makeModelRoutes(childId, {
  answerModelId = 'model-orch',
  patchResp = { status: 200, json: { ok: true } },
  historyResp = null,
  onCheck = null,
  onMessage = null,
  onPatch = null,
  onHistory = null,
} = {}) {
  let checkHeader = null;
  return {
    [`PATCH /api/v0/sessions/${childId}`]: (rec) => {
      if (onPatch) onPatch(rec);
      return typeof patchResp === 'function' ? patchResp(rec) : patchResp;
    },
    [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
      const txt = rec.body.text;
      if (txt.startsWith('[wsr/1 CHECK ')) {
        checkHeader = txt.split('\n')[0];
        if (onCheck) onCheck(txt, rec);
      } else if (onMessage) onMessage(txt, rec);
      return { status: 200, json: { ok: true } };
    },
    [`GET /api/v0/sessions/${childId}/messages`]: (rec) => {
      if (onHistory) onHistory(rec);
      if (historyResp) return typeof historyResp === 'function' ? historyResp(rec, checkHeader) : historyResp;
      return {
        status: 200,
        json: {
          messages: [
            { role: 'user', seq: 1, text: checkHeader },
            { role: 'assistant', seq: 2, text: 'OK', modelId: answerModelId },
          ],
          pagination: { hasMore: false },
        },
      };
    },
  };
}

function parseWsrHeader(line) {
  const m = /^\[wsr\/1 ([A-Z][A-Z0-9_-]*) (.+)\]$/.exec(line);
  if (!m) throw new Error(`not a wsr/1 header: ${line}`);
  const fields = {};
  for (const part of m[2].split(' ')) {
    const eq = part.indexOf('=');
    fields[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return { typ: m[1], fields };
}

// ===========================================================================
// G1 (F06, F60, A1): Deviating HOME/USERPROFILE (os.homedir != userInfo.homedir)
// ===========================================================================
test('e2e F06 F60 A1 G1: start, status and project close reject deviating HOME/USERPROFILE with Exit 7 WRONG_DIRECTORY and 0 writes', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g1-account-', async (accountHome) =>
    withTempDir('wsr-g1-other-', async (otherHome) => {
      const mainId = uid(1);
      const host = await createHost(accountHome, { sessionId: mainId });
      const deviatingOs = { userInfo: () => ({ homedir: accountHome, username: 'test-user' }), homedir: () => otherHome };
      const throwingOs = {
        userInfo: () => ({ homedir: accountHome, username: 'test-user' }),
        homedir: () => { throw new Error('homedir unavailable'); },
      };
      const deviatingEnv = { HOME: otherHome, USERPROFILE: otherHome };

      for (const osOverride of [deviatingOs, throwingOs]) {
        const r = await host.run(['start'], { osOverride, envOverride: deviatingEnv });
        assert.equal(r.code, EXIT.REJECTED);
        assert.match(r.err.join('\n'), /WRONG_DIRECTORY/);
        assert.equal(r.fsMutating.length, 0);
        assert.equal(r.httpWrites.length, 0);
        assert.equal(r.calls.length, 0);
        assert.equal(await exists(host.stateDir), false);
        assert.equal(await exists(path.join(otherHome, STATE_DIR_NAME)), false);
      }

      // Active project in the real account HOME (F60), then status and project close with deviating HOME
      await startProject(host, { sessionId: mainId, title: 'Home Guard Project', computerId: COMP_A });
      const snapBefore = await snapshotTree(host.stateDir);
      assert.ok(snapBefore);

      for (const argv of [['status'], ['project', 'close']]) {
        const r = await host.run(argv, { osOverride: deviatingOs, envOverride: deviatingEnv });
        assert.equal(r.code, EXIT.REJECTED, argv.join(' '));
        assert.match(r.err.join('\n'), /WRONG_DIRECTORY/);
        assert.equal(r.fsMutating.length, 0);
        assert.equal(r.httpWrites.length, 0);
        assert.equal(r.calls.length, 0);
        assert.deepEqual(await snapshotTree(host.stateDir), snapBefore);
        assert.equal(await exists(path.join(otherHome, STATE_DIR_NAME)), false);
      }
    }));
});

// ===========================================================================
// G2 (F08, A11(c)(d)): Unknown field x2 survives across real CLI commands
// ===========================================================================
test('e2e F08 A11 G2: unknown field x2 in projects/P.json, sessions/W.json and format.json survives team add, receive, status and project close', async () => {
  const { EXIT } = await loadCli();
  const { FORMAT_VERSION } = await loadState();
  await withTwoHosts(async (mainHost, childHost) => {
    const mainId = uid(10), childId = uid(11);
    const { projectPath, project } = await startProject(mainHost, { sessionId: mainId, title: 'Compat Project', computerId: COMP_A });
    const marker = { tag: 'future-v1-ext', nested: [1, 'two'] };

    const injectX2 = async (file) => {
      const obj = JSON.parse(await fsp.readFile(file, 'utf8'));
      obj.x2 = marker;
      await fsp.writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    };
    const fmtPath = path.join(mainHost.stateDir, 'format.json');
    await injectX2(fmtPath);
    await injectX2(projectPath);

    const assertMainX2 = async (stage) => {
      const p = JSON.parse(await fsp.readFile(projectPath, 'utf8'));
      const f = JSON.parse(await fsp.readFile(fmtPath, 'utf8'));
      assert.equal(p.formatVersion, FORMAT_VERSION, stage);
      assert.deepEqual(p.x2, marker, `${stage}: project x2`);
      assert.equal(f.formatVersion, FORMAT_VERSION, stage);
      assert.deepEqual(f.x2, marker, `${stage}: format x2`);
      return p;
    };

    // 1. team add -> projects/P.json keeps x2
    const { res: rAdd, assignText } = await addExistingSeat(mainHost, mainId, childId, { title: 'Compat Child', workText: 'Compat checks.' });
    assert.equal(rAdd.code, EXIT.OK);
    assert.equal(rAdd.httpWrites.length, 1);
    await assertMainX2('after team add');

    // 2. Child receives ASSIGN, then inject x2 into child's sessions/W.json and format.json
    const { res: rCa, reply: assignAck } = await receiveWithReply(childHost, childId, mainId, assignText);
    assert.equal(rCa.code, EXIT.OK);
    const childFmtPath = path.join(childHost.stateDir, 'format.json');
    const childSessPath = path.join(childHost.stateDir, 'sessions', `${childId}.json`);
    await injectX2(childFmtPath);
    await injectX2(childSessPath);

    // 3. Main receives ACK -> x2 survives
    const rMainAck = await mainHost.run(['receive', assignAck], { sessionId: mainId });
    assert.equal(rMainAck.code, EXIT.OK);
    assert.equal(rMainAck.httpWrites.length, 0);
    await assertMainX2('after receive ACK');

    // 4. Main status sends WORK -> x2 survives
    let workText = null;
    const rStatus = await mainHost.run(['status'], { sessionId: mainId, routes: msgRoute(childId, (t) => { workText = t; }) });
    assert.equal(rStatus.code, EXIT.OK);
    assert.equal(rStatus.httpWrites.length, 1);
    await assertMainX2('after status WORK');

    // 5. Child receives WORK -> x2 survives in sessions/W.json and format.json
    const { res: rCw, reply: workAck } = await receiveWithReply(childHost, childId, mainId, workText);
    assert.equal(rCw.code, EXIT.OK);
    assert.deepEqual(JSON.parse(await fsp.readFile(childSessPath, 'utf8')).x2, marker);
    assert.deepEqual(JSON.parse(await fsp.readFile(childFmtPath, 'utf8')).x2, marker);

    // 6. Complete WORK ACK -> release -> child receive RELEASE -> main ACK -> project close -> x2 survives all
    assert.equal((await mainHost.run(['receive', workAck], { sessionId: mainId })).code, EXIT.OK);
    let releaseText = null;
    assert.equal((await mainHost.run(['team', 'release', 'Compat Child'], {
      sessionId: mainId, routes: msgRoute(childId, (t) => { releaseText = t; }),
    })).code, EXIT.OK);
    const { res: rCr, reply: relAck } = await receiveWithReply(childHost, childId, mainId, releaseText);
    assert.equal(rCr.code, EXIT.OK);
    const csAfterRel = JSON.parse(await fsp.readFile(childSessPath, 'utf8'));
    assert.equal(csAfterRel.membership, null);
    assert.deepEqual(csAfterRel.x2, marker);

    assert.equal((await mainHost.run(['receive', relAck], { sessionId: mainId })).code, EXIT.OK);
    const rClose = await mainHost.run(['project', 'close'], { sessionId: mainId });
    assert.equal(rClose.code, EXIT.OK);
    assert.equal(rClose.httpWrites.length, 0);
    const closedProj = await assertMainX2('after project close');
    assert.equal(closedProj.status, 'CLOSED');
    assert.equal(closedProj.projectId, project.projectId);
  });
});

// ===========================================================================
// G3 (F12, A2): PATCH 4xx/5xx/timeout & history 403 in team add -> continue / drop
// ===========================================================================
test('e2e F12 A2 G3: team add --template with PATCH 400, PATCH 500, PATCH timeout and history 403 sets MODEL_FAILED with 0 ASSIGN/WORK and recovers via continue or drop', async () => {
  const { EXIT } = await loadCli();
  const cases = [
    { label: 'PATCH 400 -> continue', patchResp: { status: 400, json: { error: 'bad' } }, historyResp: null, expectedReason: 'PATCH_HTTP_400', expectedMsgPosts: 0, recovery: 'continue' },
    { label: 'PATCH 500 -> drop', patchResp: { status: 500, json: { error: 'err' } }, historyResp: null, expectedReason: 'PATCH_HTTP_500', expectedMsgPosts: 0, recovery: 'drop' },
    { label: 'PATCH timeout -> drop', patchResp: () => Object.assign(new Error('aborted'), { name: 'AbortError' }), historyResp: null, expectedReason: 'PATCH_TIMEOUT', expectedMsgPosts: 0, recovery: 'drop' },
    { label: 'history 403 -> continue', patchResp: { status: 200, json: { ok: true } }, historyResp: { status: 403, json: { error: 'denied' } }, expectedReason: 'HISTORY_HTTP_403', expectedMsgPosts: 1, recovery: 'continue' },
  ];

  for (const [idx, c] of cases.entries()) {
    await withTempDir(`wsr-g3-${idx}-`, async (home) => {
      const mainId = uid(20 + idx * 5), childId = uid(21 + idx * 5);
      const host = await createHost(home, { sessionId: mainId, uuidStart: 3000 + idx * 50 });
      await startProject(host, { sessionId: mainId, title: `Model Fail ${idx}`, computerId: COMP_A });

      const sentMessages = [];
      const rAdd = await host.run(
        ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
        {
          routes: {
            'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A } },
            ...makeModelRoutes(childId, {
              patchResp: c.patchResp, historyResp: c.historyResp,
              onCheck: (txt) => sentMessages.push(txt), onMessage: (txt) => sentMessages.push(txt),
            }),
          },
        },
      );
      assert.equal(rAdd.code, EXIT.FAIL, c.label);
      assert.equal(rAdd.posts.filter((x) => x.path === '/api/v0/sessions/workstreams').length, 1, c.label);
      assert.equal(rAdd.patches.length, 1, c.label);
      assert.equal(sentMessages.length, c.expectedMsgPosts, c.label);
      assert.equal(sentMessages.some((t) => t.startsWith('[wsr/1 ASSIGN ') || t.startsWith('[wsr/1 WORK ')), false, c.label);

      const seat = (await readOnlyProject(host.stateDir)).data.slots[0];
      assert.equal(seat.state, 'MODEL_FAILED', c.label);
      assert.equal(seat.reason, c.expectedReason, c.label);
      assert.equal(seat.events.length, 0, c.label);

      if (c.recovery === 'continue') {
        let assignText = null;
        const rCont = await host.run(['team', 'continue', 'Migration', '--force'], {
          routes: makeModelRoutes(childId, { answerModelId: 'model-orch', onMessage: (txt) => { assignText = txt; } }),
        });
        assert.equal(rCont.code, EXIT.OK, `${c.label}: continue`);
        assert.equal(rCont.posts.filter((x) => x.path === '/api/v0/sessions/workstreams').length, 0);
        assert.equal(rCont.patches.length, 1);
        assert.equal(rCont.posts.length, 2); // CHECK + ASSIGN
        assert.match(assignText, /^\[wsr\/1 ASSIGN /);
        const sCont = (await readOnlyProject(host.stateDir)).data.slots[0];
        assert.equal(sCont.state, 'ASSIGNING');
        assert.equal(Object.hasOwn(sCont, 'reason'), false);
      } else {
        const rDrop = await host.run(['team', 'drop', 'Migration']);
        assert.equal(rDrop.code, EXIT.OK, `${c.label}: drop`);
        assert.equal(rDrop.httpWrites.length, 0);
        assert.ok(rDrop.out.some((l) => l.includes('continues running without a project')));
        const sDrop = (await readOnlyProject(host.stateDir)).data.slots[0];
        assert.equal(sDrop.state, 'DISCARDED');
        assert.equal(Object.hasOwn(sDrop, 'reason'), false);
      }
    });
  }
});

// ===========================================================================
// G4 (F14): After DISCARDED(START_REFUSED), a second team add is accepted
// ===========================================================================
test('e2e F14 G4: after start rejected with 400 and 403 -> DISCARDED(START_REFUSED), next team add succeeds as a new seat', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g4-', async (home) => {
    const mainId = uid(40), childId = uid(41);
    const host = await createHost(home, { sessionId: mainId });
    await startProject(host, { sessionId: mainId, title: 'Retry Start Project', computerId: COMP_A });

    for (const status of [400, 403]) {
      const rRej = await host.run(
        ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
        { routes: { 'POST /api/v0/sessions/workstreams': { status, json: { error: 'rejected' } } } },
      );
      assert.equal(rRej.code, EXIT.FAIL);
      assert.equal(rRej.httpWrites.length, 1);
    }

    const pAfterRej = (await readOnlyProject(host.stateDir)).data;
    assert.deepEqual(pAfterRej.slots.map((s) => [s.state, s.reason]), [
      ['DISCARDED', 'START_REFUSED'],
      ['DISCARDED', 'START_REFUSED'],
    ]);

    let assignText = null;
    const rOk = await host.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A } },
          ...makeModelRoutes(childId, { answerModelId: 'model-orch', onMessage: (t) => { assignText = t; } }),
        },
      },
    );
    assert.equal(rOk.code, EXIT.OK);
    assert.equal(rOk.httpWrites.length, 4); // start POST + PATCH + CHECK + ASSIGN
    assert.match(assignText, /^\[wsr\/1 ASSIGN /);
    const pFinal = (await readOnlyProject(host.stateDir)).data;
    assert.deepEqual(pFinal.slots.map((s) => s.state), ['DISCARDED', 'DISCARDED', 'ASSIGNING']);
    assert.equal(pFinal.slots[2].sessionId, childId);
  });
});

// ===========================================================================
// G5 (F15): team cancel in STARTING -> Exit 7, start keeps running, unchanged
// ===========================================================================
test('e2e F15 G5: team cancel in STARTING exits 7 with 0 HTTP writes and byte-identical project file', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g5-', async (home) => {
    const mainId = uid(50);
    const host = await createHost(home, { sessionId: mainId });
    const { projectPath } = await startProject(host, { sessionId: mainId, title: 'Cancel Starting Project', computerId: COMP_A });

    let renameCount = 0;
    const rCrash = await host.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        routes: { 'POST /api/v0/sessions/workstreams': () => ({ status: 201, json: { sessionId: uid(51), computerId: COMP_A } }) },
        fsFaults: {
          rename: async (orig, src, dst) => {
            if (String(dst) === projectPath && ++renameCount === 3) {
              throw Object.assign(new Error('crash in STARTING'), { code: 'EIO' });
            }
            return orig(src, dst);
          },
        },
      },
    );
    assert.equal(rCrash.code, EXIT.NOT_WRITABLE);
    assert.equal(rCrash.httpWrites.length, 1);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'STARTING');
    const bytesBefore = await fsp.readFile(projectPath);

    const rCancel = await host.run(['team', 'cancel', 'Migration']);
    assert.equal(rCancel.code, EXIT.REJECTED);
    assert.match(rCancel.err.join('\n'), /INVALID_STATE/);
    assert.equal(rCancel.err.join('\n').toLowerCase().includes('abgebrochen'), false);
    assert.equal(rCancel.httpWrites.length, 0);
    assert.equal(rCancel.calls.length, 0);
    assert.equal(rCancel.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projectPath), bytesBefore);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'STARTING');
  });
});

// ===========================================================================
// G6 (F16, F71, A3): Crash after saving STARTING -> show/status/cancel/drop without unlock
// ===========================================================================
test('e2e F16 F71 A3 G6: crash after saving STARTING, team show UNCLEAR without unlock, 1 start POST, cancel Exit 7, drop notes never say abgebrochen or läuft for UNCLEAR', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g6-', async (home) => {
    const mainId = uid(60), childId2 = uid(62);
    const host = await createHost(home, { sessionId: mainId });
    const { projectPath } = await startProject(host, { sessionId: mainId, title: 'Crash Starting Proj', computerId: COMP_A });

    let projRenames = 0;
    const rCrash = await host.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        routes: { 'POST /api/v0/sessions/workstreams': () => ({ status: 201, json: { sessionId: uid(61), computerId: COMP_A } }) },
        fsFaults: {
          rename: async (orig, src, dst) => {
            if (String(dst) === projectPath && ++projRenames === 3) {
              throw Object.assign(new Error('crash after start POST'), { code: 'EIO' });
            }
            return orig(src, dst);
          },
        },
      },
    );
    assert.equal(rCrash.code, EXIT.NOT_WRITABLE);
    assert.equal(rCrash.httpWrites.length, 1);
    assert.equal(await exists(path.join(host.stateDir, 'locks', 'state')), false);

    const bytesBefore = await fsp.readFile(projectPath);
    const slot8 = (await readOnlyProject(host.stateDir)).data.slots[0].roleId.slice(0, 8).toLowerCase();

    // team show displays UNCLEAR (never "läuft" or "abgebrochen"), 0 writes, 0 HTTP writes
    const rShow = await host.run(['team', 'show', 'Migration'], {
      routes: { 'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } } },
    });
    assert.equal(rShow.code, EXIT.OK);
    assert.equal(rShow.httpWrites.length, 0);
    assert.equal(rShow.fsMutating.length, 0);
    assert.equal(rShow.out[0], `seat ${slot8} UNCLEAR session=- host=- name="Migration"`);
    assert.equal(rShow.out.join('\n').toLowerCase().includes('läuft'), false);
    assert.equal(rShow.out.join('\n').toLowerCase().includes('abgebrochen'), false);
    assert.deepEqual(await fsp.readFile(projectPath), bytesBefore);

    // status issues 0 start POST (total start POSTs = 1)
    const rStatus = await host.run(['status']);
    assert.equal(rStatus.code, EXIT.OK);
    assert.equal(rStatus.httpWrites.length, 0);
    assert.equal(rStatus.fsMutating.length, 0);
    assert.deepEqual(rStatus.out, ['no open events']);
    assert.equal(host.allPosts().filter((c) => c.path === '/api/v0/sessions/workstreams').length, 1);

    // team cancel exits 7, unchanged
    const rCancel = await host.run(['team', 'cancel', 'Migration']);
    assert.equal(rCancel.code, EXIT.REJECTED);
    assert.match(rCancel.err.join('\n'), /INVALID_STATE/);
    assert.equal(rCancel.httpWrites.length, 0);
    assert.deepEqual(await fsp.readFile(projectPath), bytesBefore);

    // team drop on STARTING/UNCLEAR -> DISCARDED with "start unclear", never "abgebrochen" or "läuft"
    const rDropUnclear = await host.run(['team', 'drop', 'Migration']);
    assert.equal(rDropUnclear.code, EXIT.OK);
    assert.equal(rDropUnclear.httpWrites.length, 0);
    assert.ok(rDropUnclear.out.includes('start unclear'));
    assert.equal(rDropUnclear.out.join('\n').toLowerCase().includes('abgebrochen'), false);
    assert.equal(rDropUnclear.out.join('\n').toLowerCase().includes('läuft'), false);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'DISCARDED');

    // Template seat in MODEL_FAILED -> team drop -> DISCARDED with "continues running without a project; archive if no longer needed"
    const rAdd2 = await host.run(
      ['team', 'add', '--template', 'security-partner', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId2, computerId: COMP_A } },
          ...makeModelRoutes(childId2, { answerModelId: 'model-wrong' }),
        },
      },
    );
    assert.equal(rAdd2.code, EXIT.FAIL);
    const rDropModel = await host.run(['team', 'drop', 'Security Partner']);
    assert.equal(rDropModel.code, EXIT.OK);
    assert.equal(rDropModel.httpWrites.length, 0);
    assert.ok(rDropModel.out.some((l) => l.includes('continues running without a project; archive if no longer needed')));
    assert.equal(rDropModel.out.join('\n').toLowerCase().includes('abgebrochen'), false);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[1].state, 'DISCARDED');
  });
});

// ===========================================================================
// G7 (F19, A4): Two projects on one HOME claim the same W concurrently (two processes)
// ===========================================================================
test('e2e F19 A4 G7: two processes on one host claim the same child simultaneously -> one ASSIGNING winner, one Exit 7 loser with 0 POST', { timeout: 30000 }, async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g7-', async (home) => {
    const main1 = uid(70), main2 = uid(71), childId = uid(72);
    const host1 = await createHost(home, { sessionId: main1, pid: 41001, uuidStart: 4100 });
    const host2 = await createHost(home, { sessionId: main2, pid: 41002, uuidStart: 4200 });

    const allEntries = [
      { sessionId: main1, title: 'Project One' },
      { sessionId: main2, title: 'Project Two' },
      { sessionId: childId, title: 'Shared Worker' },
    ];
    const startOne = async (host, sid, title) => {
      const r = await host.run(['start'], {
        sessionId: sid,
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage(allEntries),
          [`GET /api/v0/sessions/${sid}`]: sessionDetail(sid, { title, computerId: COMP_A }),
          ...computersRoute([COMP_A]),
        },
      });
      assert.equal(r.code, EXIT.OK);
      return /^start: project ([0-9a-f-]+) /.exec(r.out[0])[1];
    };
    const pid1 = await startOne(host1, main1, 'Project One');
    const pid2 = await startOne(host2, main2, 'Project Two');
    assert.notEqual(pid1, pid2);

    const wf = path.join(home, 'shared-task.txt');
    await fsp.writeFile(wf, 'Claim shared worker.', 'utf8');

    const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
    const baseEnv = {
      WSR_CLI_URL: cliUrl,
      WSR_HOME: home,
      WSR_CHILD_ID: childId,
      WSR_CHILD_TITLE: 'Shared Worker',
      WSR_CHILD_COMP: COMP_B,
      WSR_HOME_ENTRIES: JSON.stringify(allEntries),
      WSR_WORK_FILE: wf,
      WSR_NOW: new Date(BASE_TIME).toISOString(),
    };
    const [raw1, raw2] = await Promise.all([
      spawnChildScript(RACE_CHILD_SCRIPT, { ...baseEnv, WSR_MAIN_ID: main1, WSR_UUID_START: '4150' }),
      spawnChildScript(RACE_CHILD_SCRIPT, { ...baseEnv, WSR_MAIN_ID: main2, WSR_UUID_START: '4250' }),
    ]);
    const r1 = parseChildResult(raw1);
    const r2 = parseChildResult(raw2);

    const pairs = [{ res: r1, pid: pid1 }, { res: r2, pid: pid2 }];
    const winners = pairs.filter((x) => x.res.code === EXIT.OK);
    const losers = pairs.filter((x) => x.res.code === EXIT.REJECTED);
    assert.equal(winners.length, 1, `expected 1 winner, got codes ${r1.code} and ${r2.code}`);
    assert.equal(losers.length, 1, `expected 1 loser, got codes ${r1.code} and ${r2.code}`);

    assert.equal(winners[0].res.posts, 1);
    assert.equal(losers[0].res.posts, 0);
    assert.match(losers[0].res.err.join('\n'), /OCCUPIED|LOCK_BUSY/);

    const winProj = (await readProjectById(host1.stateDir, winners[0].pid)).data;
    const loseProj = (await readProjectById(host1.stateDir, losers[0].pid)).data;
    assert.equal(winProj.slots.length, 1);
    assert.equal(winProj.slots[0].state, 'ASSIGNING');
    assert.equal(winProj.slots[0].sessionId, childId);
    assert.equal(loseProj.slots.length, 0);
  });
});

// ===========================================================================
// G8 (F21, A5): Two HOMEs, lost ACK(ASSIGN) -> retry same eventId -> stored ACK -> ACTIVE + 1 WORK
// ===========================================================================
test('e2e F21 A5 G8: lost ACK(ASSIGN), main retries with same eventId, child replays stored ACK without re-takeover, main ACTIVE with 1 WORK', async () => {
  const { EXIT } = await loadCli();
  await withTwoHosts(async (mainHost, childHost) => {
    const mainId = uid(80), childId = uid(81);
    const { project } = await startProject(mainHost, { sessionId: mainId, title: 'Lost Ack Project', computerId: COMP_A });
    const { res: rAdd, assignText: assign1 } = await addExistingSeat(mainHost, mainId, childId, { title: 'Reliable Child', workText: 'Deliver once.' });
    assert.equal(rAdd.code, EXIT.OK);
    assert.equal(rAdd.httpWrites.length, 1);
    const assignHdr = parseWsrHeader(assign1.split('\n')[0]);

    // Child receives ASSIGN, saves membership + stored ACK, but ACK POST fails (lost ACK)
    const rChild1 = await childHost.run(['receive', assign1], {
      sessionId: childId,
      routes: { [`POST /api/v0/sessions/${mainId}/messages`]: { status: 500, json: { error: 'lost ack' } } },
    });
    assert.equal(rChild1.code, EXIT.FAIL);
    assert.equal(rChild1.httpWrites.length, 1);
    assert.ok(rChild1.out.some((l) => l.startsWith(`receive: ASSIGN e=${assignHdr.fields.e}`)));

    const childSess1 = await readSessionFile(childHost.stateDir, childId);
    assert.equal(childSess1.membership.projectId, project.projectId);
    assert.equal(childSess1.membership.mainHost, COMP_A);
    const storedAck = childSess1.ledger[assignHdr.fields.e].reply;
    assert.match(storedAck, new RegExp(`^\\[wsr/1 ACK ref=${assignHdr.fields.e} `));
    const childSnapAfter1 = await snapshotTree(childHost.stateDir);

    // Main +10 min: status retries ASSIGN with exact same eventId and body
    mainHost.advance(10 * MIN);
    let assign2 = null;
    const rRetry = await mainHost.run(['status'], { sessionId: mainId, routes: msgRoute(childId, (t) => { assign2 = t; }) });
    assert.equal(rRetry.code, EXIT.OK);
    assert.equal(rRetry.httpWrites.length, 1);
    assert.equal(assign2, assign1);

    // Child receives duplicate ASSIGN -> "already accepted", 0 writes, resends exact stored ACK
    const { res: rChild2, reply: resentAck } = await receiveWithReply(childHost, childId, mainId, assign2);
    assert.equal(rChild2.code, EXIT.OK);
    assert.equal(rChild2.httpWrites.length, 1);
    assert.equal(rChild2.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(childHost.stateDir), childSnapAfter1);
    assert.deepEqual(rChild2.out, [`receive: e=${assignHdr.fields.e} already accepted`]);
    assert.equal(resentAck, storedAck);

    // Main receives resent ACK -> ACTIVE with exactly 1 planned WORK
    const rMainAck = await mainHost.run(['receive', resentAck], { sessionId: mainId });
    assert.equal(rMainAck.code, EXIT.OK);
    assert.equal(rMainAck.httpWrites.length, 0);
    const seat = (await readOnlyProject(mainHost.stateDir)).data.slots[0];
    assert.equal(seat.state, 'ACTIVE');
    assert.equal(seat.events.find((e) => e.typ === 'ASSIGN').endState, 'CONFIRMED');
    const works = seat.events.filter((e) => e.typ === 'WORK');
    assert.equal(works.length, 1);
    assert.equal(works[0].state, 'PLANNED');
    assert.equal(works[0].attempts.length, 0);
  });
});

// ===========================================================================
// G9 (F22): Late ACK via receive after TARGET_GONE and UNVERIFIABLE
// ===========================================================================
test('e2e F22 G9: receive of late ACK after TARGET_GONE and UNVERIFIABLE (free send and seat ASSIGN) logs only and leaves endState and seat unchanged', async () => {
  const { EXIT } = await loadCli();
  await withTwoHosts(async (mainHost, childHost) => {
    const mainId = uid(90), target404 = uid(91), targetUnproven = uid(92), childSeatId = uid(93);

    // Part A: Free send -> TARGET_GONE -> late ACK through receive
    let msg404 = null;
    const routes404 = {
      [`POST /api/v0/sessions/${target404}/messages`]: (rec) => { if (!msg404) msg404 = rec.body.text; return { status: 404, json: { error: 'gone' } }; },
      'POST /api/v0/droid/execute': { status: 404, json: { error: 'gone' } },
    };
    const f404 = path.join(mainHost.home, 'msg-404.txt');
    await fsp.writeFile(f404, 'Will fail 404\n', 'utf8');
    assert.equal((await mainHost.run(['send', target404, '--file', f404], { sessionId: mainId, routes: routes404 })).code, EXIT.PENDING);
    mainHost.advance(10 * MIN);
    assert.equal((await mainHost.run(['status'], { sessionId: mainId, routes: routes404 })).code, EXIT.OK);
    mainHost.advance(10 * MIN);
    const rDead = await mainHost.run(['status'], { sessionId: mainId, routes: routes404 });
    assert.equal(rDead.code, EXIT.FAIL);
    assert.match(rDead.out.join('\n'), /FAILED\(TARGET_GONE\)/);

    const ev404Id = parseWsrHeader(msg404.split('\n')[0]).fields.e;
    const { res: rT404, reply: lateAck404 } = await receiveWithReply(childHost, target404, mainId, msg404);
    assert.equal(rT404.code, EXIT.OK);

    const rLate404 = await mainHost.run(['receive', lateAck404], { sessionId: mainId });
    assert.equal(rLate404.code, EXIT.FAIL);
    assert.equal(rLate404.httpWrites.length, 0);
    const ev404 = JSON.parse(await fsp.readFile(path.join(mainHost.stateDir, 'outbox', `${ev404Id}.json`), 'utf8'));
    assert.equal(ev404.endState, 'FAILED(TARGET_GONE)');
    assert.equal(ev404.log.length, 1);
    assert.equal(ev404.log[0].typ, 'ACK');

    // Part B: Free send -> UNVERIFIABLE -> late ACK through receive
    let msgUnp = null;
    const fUnp = path.join(mainHost.home, 'msg-unp.txt');
    await fsp.writeFile(fUnp, 'Unproven ping\n', 'utf8');
    assert.equal((await mainHost.run(['send', targetUnproven, '--file', fUnp], {
      sessionId: mainId, routes: msgRoute(targetUnproven, (t) => { msgUnp = t; }),
    })).code, EXIT.PENDING);
    mainHost.advance(60 * MIN);
    const rUnp = await mainHost.run(['status'], {
      sessionId: mainId, routes: { [`GET /api/v0/sessions/${targetUnproven}/messages`]: { status: 403, json: { error: 'denied' } } },
    });
    assert.equal(rUnp.code, EXIT.UNPROVEN);
    assert.equal(rUnp.httpWrites.length, 0);

    const evUnpId = parseWsrHeader(msgUnp.split('\n')[0]).fields.e;
    const { res: rTUnp, reply: lateAckUnp } = await receiveWithReply(childHost, targetUnproven, mainId, msgUnp);
    assert.equal(rTUnp.code, EXIT.OK);
    const rLateUnp = await mainHost.run(['receive', lateAckUnp], { sessionId: mainId });
    assert.equal(rLateUnp.code, EXIT.UNPROVEN);
    assert.equal(rLateUnp.httpWrites.length, 0);
    const evUnp = JSON.parse(await fsp.readFile(path.join(mainHost.stateDir, 'outbox', `${evUnpId}.json`), 'utf8'));
    assert.equal(evUnp.endState, 'UNVERIFIABLE');
    assert.equal(evUnp.log.length, 1);

    const rQuiet = await mainHost.run(['status'], { sessionId: mainId });
    assert.equal(rQuiet.code, EXIT.OK);
    assert.deepEqual(rQuiet.out, ['no open events']);
    assert.equal(rQuiet.fsMutating.length, 0);
    assert.equal(rQuiet.httpWrites.length, 0);

    // Part C: Seat ASSIGN -> UNVERIFIABLE (seat RELEASING) -> late ACK leaves seat state unchanged
    await startProject(mainHost, { sessionId: mainId, title: 'Late Seat Ack', computerId: COMP_A });
    const { res: rSeatAdd, assignText } = await addExistingSeat(mainHost, mainId, childSeatId, { title: 'Late Seat', workText: 'Seat task.' });
    assert.equal(rSeatAdd.code, EXIT.OK);
    const { res: rCs, reply: seatLateAck } = await receiveWithReply(childHost, childSeatId, mainId, assignText);
    assert.equal(rCs.code, EXIT.OK);

    mainHost.advance(60 * MIN);
    const rExpire = await mainHost.run(['status'], {
      sessionId: mainId,
      routes: { [`GET /api/v0/sessions/${childSeatId}/messages`]: { status: 403, json: { error: 'denied' } }, ...msgRoute(childSeatId) },
    });
    assert.equal(rExpire.code, EXIT.UNPROVEN);
    assert.equal(rExpire.httpWrites.length, 1); // RELEASE

    const rLateSeat = await mainHost.run(['receive', seatLateAck], { sessionId: mainId });
    assert.equal(rLateSeat.code, EXIT.UNPROVEN);
    assert.equal(rLateSeat.httpWrites.length, 0);
    const seat = (await readOnlyProject(mainHost.stateDir)).data.slots[0];
    assert.equal(seat.state, 'RELEASING');
    const aEv = seat.events.find((e) => e.typ === 'ASSIGN');
    assert.equal(aEv.endState, 'UNVERIFIABLE');
    assert.equal(aEv.log.length, 1);
    assert.equal(seat.events.some((e) => e.typ === 'WORK'), false);
  });
});

// ===========================================================================
// G10 (F24): Whole F24 scenario issues exactly 1 POST total
// ===========================================================================
test('e2e F24 G10: 200 without ACK to a target without router issues exactly 1 POST across the entire scenario', async () => {
  const { EXIT } = await loadCli();
  await withTwoHosts(async (senderHost, silentTargetHost) => {
    const senderId = uid(100), targetId = uid(101);
    const targetHistory = [];

    const fOne = path.join(senderHost.home, 'msg-oneshot.txt');
    await fsp.writeFile(fOne, 'One-shot delivery check\n', 'utf8');
    const rSend = await senderHost.run(['send', targetId, '--file', fOne], {
      sessionId: senderId,
      routes: msgRoute(targetId, (t) => targetHistory.push({ role: 'user', text: t })),
    });
    assert.equal(rSend.code, EXIT.PENDING);
    assert.equal(rSend.posts.length, 1);

    senderHost.advance(59 * MIN);
    const snap59 = await snapshotTree(senderHost.stateDir);
    const r59 = await senderHost.run(['status'], { sessionId: senderId });
    assert.equal(r59.code, EXIT.OK);
    assert.equal(r59.httpWrites.length, 0);
    assert.equal(r59.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(senderHost.stateDir), snap59);
    assert.match(r59.out[0], /open .* expires /);

    senderHost.advance(1 * MIN);
    const r60 = await senderHost.run(['status'], {
      sessionId: senderId,
      routes: { [`GET /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { messages: targetHistory } } },
    });
    assert.equal(r60.code, EXIT.UNPROVEN);
    assert.equal(r60.httpWrites.length, 0);
    assert.equal(r60.calls.filter((c) => c.method === 'GET').length, 1);
    assert.match(r60.out[0], /PROVEN_IN_HISTORY \(without processing confirmation\)/);

    senderHost.advance(5 * MIN);
    const snap60 = await snapshotTree(senderHost.stateDir);
    const r65 = await senderHost.run(['status'], { sessionId: senderId });
    assert.equal(r65.code, EXIT.OK);
    assert.deepEqual(r65.out, ['no open events']);
    assert.equal(r65.httpWrites.length, 0);
    assert.equal(r65.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(senderHost.stateDir), snap60);

    assert.equal(senderHost.allPosts().length, 1);
    assert.equal(senderHost.allHttpWrites().length, 1);
    assert.equal((await readOnlyOutbox(senderHost.stateDir)).data.endState, 'PROVEN_IN_HISTORY');
    assert.equal(await exists(silentTargetHost.stateDir), false);
  });
});

// ===========================================================================
// G11 (F48, A6): EACCES and ENOSPC on projects/P.json in start and team add
// ===========================================================================
test('e2e F48 A6 G11: EACCES and ENOSPC on projects/P.json in start and team add exit 6 with 0 HTTP writes, unchanged bytes, and clean retry', async () => {
  const { EXIT } = await loadCli();
  for (const faultCode of ['EACCES', 'ENOSPC']) {
    await withTempDir(`wsr-g11-${faultCode}-`, async (home) => {
      const mainId = uid(110), childId = uid(111), childTplId = uid(112);
      const host = await createHost(home, { sessionId: mainId });
      const startRoutes = {
        'GET /api/v0/sessions/workstreams/home': homePage([
          { sessionId: mainId, title: 'Fault Project' },
          { sessionId: childId, title: 'Worker' },
        ]),
        [`GET /api/v0/sessions/${mainId}`]: sessionDetail(mainId, { title: 'Fault Project', computerId: COMP_A }),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Worker', computerId: COMP_B }),
        ...computersRoute([COMP_A]),
      };
      const faultOnProjects = {
        rename: async (orig, src, dst) => {
          if (String(dst).includes(`${path.sep}projects${path.sep}`)) {
            throw Object.assign(new Error(`injected ${faultCode}`), { code: faultCode });
          }
          return orig(src, dst);
        },
      };

      // 1. start fault -> Exit 6, 0 HTTP writes, no project file, lock released -> retry succeeds
      const rStartFail = await host.run(['start'], { routes: startRoutes, fsFaults: faultOnProjects });
      assert.equal(rStartFail.code, EXIT.NOT_WRITABLE, `start ${faultCode}`);
      assert.match(rStartFail.err.join('\n'), /NOT_WRITABLE/);
      assert.equal(rStartFail.httpWrites.length, 0);
      assert.equal(await exists(path.join(host.stateDir, 'locks', 'state')), false);
      const projFiles = await fsp.readdir(path.join(host.stateDir, 'projects')).catch(() => []);
      assert.equal(projFiles.filter((f) => f.endsWith('.json')).length, 0);

      assert.equal((await host.run(['start'], { routes: startRoutes })).code, EXIT.OK);
      const { file: projectPath } = await readOnlyProject(host.stateDir);
      const projBytesBefore = await fsp.readFile(projectPath);

      // 2. team add --existing fault -> Exit 6, 0 HTTP writes, project byte-identical -> retry succeeds once
      const wf = path.join(home, 'task.txt');
      await fsp.writeFile(wf, 'Atomic task', 'utf8');
      const addRoutes = { ...startRoutes, ...msgRoute(childId) };
      const rExFail = await host.run(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], {
        routes: addRoutes, fsFaults: faultOnProjects,
      });
      assert.equal(rExFail.code, EXIT.NOT_WRITABLE, `existing ${faultCode}`);
      assert.equal(rExFail.httpWrites.length, 0);
      assert.deepEqual(await fsp.readFile(projectPath), projBytesBefore);

      const rExOk = await host.run(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], { routes: addRoutes });
      assert.equal(rExOk.code, EXIT.OK);
      assert.equal(rExOk.httpWrites.length, 1);

      // 3. team add --template step 1 fault -> Exit 6, 0 HTTP writes, project byte-identical -> retry succeeds once
      const projBytesBeforeTpl = await fsp.readFile(projectPath);
      const tplRoutes = {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childTplId, computerId: COMP_A } },
        ...makeModelRoutes(childTplId, { answerModelId: 'model-orch' }),
      };
      const rTplFail = await host.run(['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'], {
        routes: tplRoutes, fsFaults: faultOnProjects,
      });
      assert.equal(rTplFail.code, EXIT.NOT_WRITABLE, `template ${faultCode}`);
      assert.equal(rTplFail.httpWrites.length, 0);
      assert.deepEqual(await fsp.readFile(projectPath), projBytesBeforeTpl);

      const rTplOk = await host.run(['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'], { routes: tplRoutes });
      assert.equal(rTplOk.code, EXIT.OK);
      assert.equal(rTplOk.httpWrites.length, 4);
      assert.equal((await readOnlyProject(host.stateDir)).data.slots.length, 2);
    });
  }
});

// ===========================================================================
// G12 (F50): Main cannot save ACK result (ASSIGN & free send), EACCES/ENOSPC -> replay gives CONFIRMED
// ===========================================================================
test('e2e F50 G12: EACCES and ENOSPC saving ACK for ASSIGN and free send exit 6 unchanged; replaying same receive yields CONFIRMED and 1 planned WORK', async () => {
  const { EXIT } = await loadCli();
  for (const faultCode of ['EACCES', 'ENOSPC']) {
    await withTwoHosts(async (mainHost, childHost) => {
      const mainId = uid(120), childId = uid(121);
      const { projectPath } = await startProject(mainHost, { sessionId: mainId, title: `Ack Fault ${faultCode}`, computerId: COMP_A });

      // Part 1: ASSIGN ACK save fault
      const { res: rAdd, assignText } = await addExistingSeat(mainHost, mainId, childId, { title: 'Ack Child', workText: 'Task after ACK' });
      assert.equal(rAdd.code, EXIT.OK);
      const { res: rCa, reply: assignAck } = await receiveWithReply(childHost, childId, mainId, assignText);
      assert.equal(rCa.code, EXIT.OK);

      const projBefore = await fsp.readFile(projectPath);
      const rAckFail = await mainHost.run(['receive', assignAck], {
        sessionId: mainId,
        fsFaults: {
          rename: async (orig, src, dst) => {
            if (String(dst) === projectPath) throw Object.assign(new Error(faultCode), { code: faultCode });
            return orig(src, dst);
          },
        },
      });
      assert.equal(rAckFail.code, EXIT.NOT_WRITABLE);
      assert.match(rAckFail.err.join('\n'), /NOT_WRITABLE/);
      assert.equal(rAckFail.httpWrites.length, 0);
      assert.deepEqual(await fsp.readFile(projectPath), projBefore);

      const rAckOk = await mainHost.run(['receive', assignAck], { sessionId: mainId });
      assert.equal(rAckOk.code, EXIT.OK);
      assert.equal(rAckOk.httpWrites.length, 0);
      assert.match(rAckOk.out.join('\n'), /CONFIRMED/);
      const seat = (await readOnlyProject(mainHost.stateDir)).data.slots[0];
      assert.equal(seat.state, 'ACTIVE');
      assert.equal(seat.events.find((e) => e.typ === 'ASSIGN').endState, 'CONFIRMED');
      const works = seat.events.filter((e) => e.typ === 'WORK');
      assert.equal(works.length, 1);
      assert.equal(works[0].state, 'PLANNED');

      // Part 2: Free send ACK save fault
      let freeText = null;
      const fFree = path.join(mainHost.home, 'msg-free-ping.txt');
      await fsp.writeFile(fFree, 'Free message ping\n', 'utf8');
      assert.equal((await mainHost.run(['send', childId, '--file', fFree], {
        sessionId: mainId, routes: msgRoute(childId, (t) => { freeText = t; }),
      })).code, EXIT.PENDING);
      const { res: rCf, reply: freeAck } = await receiveWithReply(childHost, childId, mainId, freeText);
      assert.equal(rCf.code, EXIT.OK);

      const { file: outboxFile } = await readOnlyOutbox(mainHost.stateDir);
      const outboxBefore = await fsp.readFile(outboxFile);
      const rFreeFail = await mainHost.run(['receive', freeAck], {
        sessionId: mainId,
        fsFaults: {
          rename: async (orig, src, dst) => {
            if (String(dst) === outboxFile) throw Object.assign(new Error(faultCode), { code: faultCode });
            return orig(src, dst);
          },
        },
      });
      assert.equal(rFreeFail.code, EXIT.NOT_WRITABLE);
      assert.equal(rFreeFail.httpWrites.length, 0);
      assert.deepEqual(await fsp.readFile(outboxFile), outboxBefore);

      const rFreeOk = await mainHost.run(['receive', freeAck], { sessionId: mainId });
      assert.equal(rFreeOk.code, EXIT.OK);
      assert.equal(rFreeOk.httpWrites.length, 0);
      assert.match(rFreeOk.out.join('\n'), /CONFIRMED/);
      assert.equal(JSON.parse(await fsp.readFile(outboxFile, 'utf8')).endState, 'CONFIRMED');
    });
  }
});

// ===========================================================================
// G13 (F67): Real CHECK text from template flow fed into child receive
// ===========================================================================
test('e2e F67 G13: real CHECK text captured from template team add fed into child receive exits 0 with no NACK and 0 writes', async () => {
  const { EXIT } = await loadCli();
  await withTwoHosts(async (mainHost, childHost) => {
    const mainId = uid(130), childId = uid(131);
    await startProject(mainHost, { sessionId: mainId, title: 'Check Flow Project', computerId: COMP_A });

    let realCheck = null, realAssign = null;
    const rAdd = await mainHost.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        sessionId: mainId,
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_B } },
          ...makeModelRoutes(childId, {
            answerModelId: 'model-orch',
            onCheck: (txt) => { realCheck = txt; },
            onMessage: (txt) => { realAssign = txt; },
          }),
        },
      },
    );
    assert.equal(rAdd.code, EXIT.OK);
    assert.match(realCheck, /^\[wsr\/1 CHECK /);
    assert.match(realAssign, /^\[wsr\/1 ASSIGN /);

    // Child with fresh HOME receives real CHECK -> Exit 0, 0 writes, 0 HTTP (no NACK)
    const rChildCheck = await childHost.run(['receive', realCheck], { sessionId: childId });
    assert.equal(rChildCheck.code, EXIT.OK);
    assert.equal(rChildCheck.httpWrites.length, 0);
    assert.equal(rChildCheck.calls.length, 0);
    assert.equal(rChildCheck.fsMutating.length, 0);
    assert.equal(await exists(childHost.stateDir), false);
    assert.match(rChildCheck.out[0], /^receive: CHECK e=/);

    // Follow-up real ASSIGN is then accepted cleanly
    const { res: rCa, reply: ackText } = await receiveWithReply(childHost, childId, mainId, realAssign);
    assert.equal(rCa.code, EXIT.OK);
    assert.equal(rCa.httpWrites.length, 1);
    assert.match(ackText, /^\[wsr\/1 ACK /);
    assert.equal((await readSessionFile(childHost.stateDir, childId)).membership.mainHost, COMP_A);
  });
});

// ===========================================================================
// G14 (F68c): Foreign due retry present + team cancel in MODEL -> Exit 7, 0 writes, 0 POST
// ===========================================================================
test('e2e F68c G14: due foreign outbox retry stays untouched when team cancel in MODEL exits 7 with 0 writes and 0 POST', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g14-', async (home) => {
    const mainId = uid(140), childId = uid(141), foreignTarget = uid(142);
    const host = await createHost(home, { sessionId: mainId });
    await startProject(host, { sessionId: mainId, title: 'Order Guard Project', computerId: COMP_A });

    let started = false;
    const rCrash = await host.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        routes: { 'POST /api/v0/sessions/workstreams': () => { started = true; return { status: 201, json: { sessionId: childId, computerId: COMP_A } }; } },
        fsFaults: {
          rename: async (orig, src, dst) => {
            const res = await orig(src, dst);
            if (started) throw Object.assign(new Error('crash'), { code: 'EIO' });
            return res;
          },
        },
      },
    );
    assert.equal(rCrash.code, EXIT.NOT_WRITABLE);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'MODEL');

    const fDue = path.join(host.home, 'msg-foreign-due.txt');
    await fsp.writeFile(fDue, 'Foreign due message\n', 'utf8');
    assert.equal((await host.run(['send', foreignTarget, '--file', fDue], {
      routes: {
        [`POST /api/v0/sessions/${foreignTarget}/messages`]: { status: 404, json: { error: 'gone' } },
        'POST /api/v0/droid/execute': { status: 404, json: { error: 'gone' } },
      },
    })).code, EXIT.PENDING);
    host.advance(10 * MIN);

    const snapBefore = await snapshotTree(host.stateDir);
    const rCancel = await host.run(['team', 'cancel', 'Migration']);
    assert.equal(rCancel.code, EXIT.REJECTED);
    assert.match(rCancel.err.join('\n'), /INVALID_STATE/);
    assert.equal(rCancel.httpWrites.length, 0);
    assert.equal(rCancel.calls.length, 0);
    assert.equal(rCancel.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(host.stateDir), snapBefore);
    assert.equal((await readOnlyOutbox(host.stateDir)).data.attempts.length, 1);
  });
});

// ===========================================================================
// G15 (F69): Crash right after step 6 save -> next status sends stored WORK without unlock -> 1 presentation at child
// ===========================================================================
test('e2e F69 G15: crash right after step 6 ACK save, then plain status without unlock sends WORK with stored eventId and child presents once', async () => {
  const { EXIT } = await loadCli();
  await withTwoHosts(async (mainHost, childHost) => {
    const mainId = uid(150), childId = uid(151);
    const { projectPath } = await startProject(mainHost, { sessionId: mainId, title: 'Step6 Crash Proj', computerId: COMP_A });
    const { res: rAdd, assignText } = await addExistingSeat(mainHost, mainId, childId, { title: 'Step6 Child', workText: 'Deliver step 6 work exactly once.' });
    assert.equal(rAdd.code, EXIT.OK);
    const { res: rCa, reply: assignAck } = await receiveWithReply(childHost, childId, mainId, assignText);
    assert.equal(rCa.code, EXIT.OK);

    // Step 6 crash: project rename succeeds (ACTIVE + planned WORK), then crash immediately after
    let step6Saved = false;
    const rCrash = await mainHost.run(['receive', assignAck], {
      sessionId: mainId,
      fsFaults: {
        rename: async (orig, src, dst) => {
          if (String(dst) === projectPath) {
            await orig(src, dst);
            step6Saved = true;
            throw Object.assign(new Error('crash'), { code: 'EIO' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(rCrash.code, EXIT.NOT_WRITABLE);
    assert.equal(step6Saved, true);

    const plannedWork = (await readOnlyProject(mainHost.stateDir)).data.slots[0].events.find((e) => e.typ === 'WORK');
    assert.equal(plannedWork.state, 'PLANNED');
    const storedWorkId = plannedWork.eventId;

    // Next ordinary status sends WORK with the exact stored eventId and body
    let sentWork = null;
    const rStatus = await mainHost.run(['status'], { sessionId: mainId, routes: msgRoute(childId, (t) => { sentWork = t; }) });
    assert.equal(rStatus.code, EXIT.OK);
    assert.equal(rStatus.httpWrites.length, 1);
    assert.equal(sentWork, plannedWork.body);
    assert.equal(parseWsrHeader(sentWork.split('\n')[0]).fields.e, storedWorkId);

    // Child presents WORK once; replay gives "already accepted" and 0 writes
    const { res: rCw, reply: workAck } = await receiveWithReply(childHost, childId, mainId, sentWork);
    assert.equal(rCw.code, EXIT.OK);
    assert.equal(rCw.out.filter((l) => l === 'Deliver step 6 work exactly once.').length, 1);

    const { res: rDup } = await receiveWithReply(childHost, childId, mainId, sentWork);
    assert.equal(rDup.code, EXIT.OK);
    assert.equal(rDup.fsMutating.length, 0);
    assert.deepEqual(rDup.out, [`receive: e=${storedWorkId} already accepted`]);

    assert.equal((await mainHost.run(['receive', workAck], { sessionId: mainId })).code, EXIT.OK);
    assert.equal((await readOnlyProject(mainHost.stateDir)).data.slots[0].events.find((e) => e.eventId === storedWorkId).endState, 'CONFIRMED');
  });
});

// ===========================================================================
// G16 (F72a, A10): Crash in MODEL before CHECK result -> team continue without unlock
// ===========================================================================
test('e2e F72a A10 G16: crash in MODEL before CHECK result, team continue without unlock runs PATCH -> CHECK -> history proof -> ASSIGN with 1 start POST total', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g16-', async (home) => {
    const mainId = uid(160), childId = uid(161);
    const host = await createHost(home, { sessionId: mainId });
    await startProject(host, { sessionId: mainId, title: 'Continue Crash Proj', computerId: COMP_A });

    let started = false;
    const rCrash = await host.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        routes: { 'POST /api/v0/sessions/workstreams': () => { started = true; return { status: 201, json: { sessionId: childId, computerId: COMP_A } }; } },
        fsFaults: {
          rename: async (orig, src, dst) => {
            const res = await orig(src, dst);
            if (started) throw Object.assign(new Error('crash'), { code: 'EIO' });
            return res;
          },
        },
      },
    );
    assert.equal(rCrash.code, EXIT.NOT_WRITABLE);
    assert.equal(rCrash.httpWrites.length, 1);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'MODEL');

    // Wrong model on continue without unlock -> no ASSIGN
    const rWrong = await host.run(['team', 'continue', 'Migration', '--force'], { routes: makeModelRoutes(childId, { answerModelId: 'model-wrong' }) });
    assert.equal(rWrong.code, EXIT.FAIL);
    assert.equal(rWrong.posts.length, 1); // only CHECK
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'MODEL_FAILED');

    // Matching model on continue -> exact order PATCH -> CHECK -> HISTORY -> ASSIGN, still 1 start POST total
    const order = [];
    const rOk = await host.run(['team', 'continue', 'Migration', '--force'], {
      routes: makeModelRoutes(childId, {
        answerModelId: 'model-orch',
        onPatch: () => order.push('PATCH'),
        onCheck: () => order.push('CHECK'),
        onHistory: () => order.push('HISTORY'),
        onMessage: (txt) => order.push(txt.startsWith('[wsr/1 ASSIGN ') ? 'ASSIGN' : 'OTHER'),
      }),
    });
    assert.equal(rOk.code, EXIT.OK);
    assert.deepEqual(order, ['PATCH', 'CHECK', 'HISTORY', 'ASSIGN']);
    assert.equal(host.allPosts().filter((c) => c.path === '/api/v0/sessions/workstreams').length, 1);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'ASSIGNING');
  });
});

// ===========================================================================
// G17 (F75b/c, F44): Held OS lock blocks concurrent team add processes with Exit 7, 0 POST, 0 writes; unlock only shows
// ===========================================================================
test('e2e F75 F44 G17: held OS lock blocks two concurrent team add processes with Exit 7, 0 POST, and 0 writes; unlock only shows and --yes never frees an active holder', { timeout: 30000 }, async () => {
  const { EXIT } = await loadCli();
  const { StateError, acquireLock } = await loadState();
  await withTempDir('wsr-g17-', async (home) => {
    const mainId = uid(170), childA = uid(171), childB = uid(172);
    const host = await createHost(home, { sessionId: mainId, pid: 999999 });
    await startProject(host, { sessionId: mainId, title: 'Lock Recovery Proj', computerId: COMP_A });

    const wf = path.join(home, 'work.txt');
    await fsp.writeFile(wf, 'Locked work', 'utf8');

    // 1. Hold OS lock in test process: two concurrent team add processes -> both Exit 7 LOCK_BUSY, 0 POST, 0 writes, state unchanged
    const holder = await acquireLock(host.stateDir, {
      fs: fsp, platform: process.platform, randomUUID: () => uid(999),
    });
    const snapLocked = await snapshotTree(host.stateDir);
    try {
      const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
      const baseEnv = {
        WSR_CLI_URL: cliUrl,
        WSR_HOME: home,
        WSR_MAIN_ID: mainId,
        WSR_CHILD_ID: childB,
        WSR_CHILD_TITLE: 'Child B',
        WSR_CHILD_COMP: COMP_B,
        WSR_HOME_ENTRIES: JSON.stringify([{ sessionId: childA, title: 'Child A' }, { sessionId: childB, title: 'Child B' }]),
        WSR_WORK_FILE: wf,
        WSR_NOW: new Date(BASE_TIME).toISOString(),
        WSR_LOCK_WAIT_MS: '500',
      };
      const [raw1, raw2] = await Promise.all([
        spawnChildScript(RACE_CHILD_SCRIPT, { ...baseEnv, WSR_UUID_START: '4401' }),
        spawnChildScript(RACE_CHILD_SCRIPT, { ...baseEnv, WSR_UUID_START: '4451' }),
      ]);
      for (const r of [parseChildResult(raw1), parseChildResult(raw2)]) {
        assert.equal(r.code, EXIT.REJECTED);
        assert.match(r.err.join('\n'), /LOCK_BUSY/);
        assert.equal(r.posts, 0);
        assert.equal(r.fsMutating.length, 0, `expected 0 fs mutations, got: ${r.fsMutating.join(', ')}`);
      }
      assert.deepEqual(await snapshotTree(host.stateDir), snapLocked);
    } finally {
      await holder.release();
    }

    // 2. While another real wsr run actively holds the OS lock, concurrent lock attempt exits 7
    let signalHeld, releaseActive;
    const lockHeld = new Promise((res) => { signalHeld = res; });
    const waitRelease = new Promise((res) => { releaseActive = res; });
    const activeRun = host.run(['team', 'add', '--existing', childB, '--model', 'unchanged', '--text-file', wf], {
      pidOverride: 44099,
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([{ sessionId: childB, title: 'Child B' }]),
        [`GET /api/v0/sessions/${childB}`]: sessionDetail(childB, { title: 'Child B', computerId: COMP_B }),
        [`POST /api/v0/sessions/${childB}/messages`]: async () => { signalHeld(); await waitRelease; return { status: 200, json: { ok: true } }; },
      },
    });
    await lockHeld;

    await assert.rejects(
      () => acquireLock(host.stateDir, { fs: fsp, platform: process.platform, randomUUID: () => uid(998), lockWaitMs: 0 }),
      (err) => err instanceof StateError && err.code === 'LOCK_BUSY' && err.exitCode === 7,
    );

    releaseActive();
    assert.equal((await activeRun).code, EXIT.OK);
  });
});

// ===========================================================================
// G18 (F28): ENOTFOUND retried 3 times -> FAILED(OFFLINE)
// ===========================================================================
test('e2e F28 G18: ENOTFOUND is retried at +10 and +20 min and ends as FAILED(OFFLINE)', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g18-', async (home) => {
    const senderId = uid(180), targetId = uid(181);
    const host = await createHost(home, { sessionId: senderId });
    const enotfoundRoutes = {
      [`POST /api/v0/sessions/${targetId}/messages`]: () =>
        Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }),
    };

    const fOff = path.join(home, 'msg-offline.txt');
    await fsp.writeFile(fOff, 'Offline check\n', 'utf8');
    const r1 = await host.run(['send', targetId, '--file', fOff], { routes: enotfoundRoutes });
    assert.equal(r1.code, EXIT.PENDING);
    assert.equal(r1.httpWrites.length, 1);

    host.advance(9 * MIN);
    const r9 = await host.run(['status'], { routes: enotfoundRoutes });
    assert.equal(r9.code, EXIT.OK);
    assert.equal(r9.httpWrites.length, 0);
    assert.equal(r9.fsMutating.length, 0);

    host.advance(1 * MIN);
    const r2 = await host.run(['status'], { routes: enotfoundRoutes });
    assert.equal(r2.code, EXIT.OK);
    assert.equal(r2.httpWrites.length, 1);

    host.advance(10 * MIN);
    const r3 = await host.run(['status'], { routes: enotfoundRoutes });
    assert.equal(r3.code, EXIT.FAIL);
    assert.equal(r3.httpWrites.length, 1);
    assert.match(r3.out[0], /FAILED\(OFFLINE\)/);

    const ev = (await readOnlyOutbox(host.stateDir)).data;
    assert.equal(ev.endState, 'FAILED(OFFLINE)');
    assert.equal(ev.attempts.length, 3);
    assert.deepEqual(ev.attempts.map((a) => a.errno), ['ENOTFOUND', 'ENOTFOUND', 'ENOTFOUND']);
    assert.equal(host.allHttpWrites().length, 3);

    host.advance(10 * MIN);
    const snap = await snapshotTree(host.stateDir);
    const rDone = await host.run(['status']);
    assert.equal(rDone.code, EXIT.OK);
    assert.deepEqual(rDone.out, ['no open events']);
    assert.equal(rDone.fsMutating.length, 0);
    assert.equal(rDone.httpWrites.length, 0);
    assert.deepEqual(await snapshotTree(host.stateDir), snap);
  });
});

// ===========================================================================
// G19 (mutation probe, spec 304): Mutating e, sha, t, r, mainHost, until fails
// ===========================================================================
test('e2e mutation probe G19: mutating e, sha, t, r, mainHost or until on real team add output is refused by child receive; unchanged text succeeds', async () => {
  const { EXIT } = await loadCli();
  await withTempDir('wsr-g19-main-', async (mainHome) => {
    const mainId = uid(190), childId = uid(191);
    const mainHost = await createHost(mainHome, { sessionId: mainId });
    const { project } = await startProject(mainHost, { sessionId: mainId, title: 'Probe Project', computerId: COMP_A });
    const { res: rAdd, assignText: realAssign } = await addExistingSeat(mainHost, mainId, childId, { title: 'Probe Child', workText: 'Verify wire fields.' });
    assert.equal(rAdd.code, EXIT.OK);
    assert.equal(rAdd.httpWrites.length, 1);

    const lines = realAssign.split('\n');
    const hdrLine = lines[0];
    const hdr = parseWsrHeader(hdrLine);
    const bodyText = lines.slice(4).join('\n');

    // G19 exception: re-sign len & sha with node:crypto to probe the consumer's own field checks.
    const resignBody = (newBody) => {
      const newHdr = hdrLine
        .replace(`len=${hdr.fields.len}`, `len=${Buffer.byteLength(newBody, 'utf8')}`)
        .replace(`sha=${hdr.fields.sha}`, `sha=${sha16(newBody)}`);
      return [newHdr, lines[1], lines[2], lines[3], newBody].join('\n');
    };

    const mutations = [
      { label: 'mutated e (non-uuid)', text: realAssign.replace(`e=${hdr.fields.e}`, 'e=invalid-event-id'), expectedExit: EXIT.USAGE, expectedPosts: 0, expectedNack: null },
      { label: 'mutated sha', text: realAssign.replace(`sha=${hdr.fields.sha}`, `sha=${'f'.repeat(16)}`), expectedExit: EXIT.FAIL, expectedPosts: 1, expectedNack: 'DAMAGED' },
      { label: 'mutated t (wrong target)', text: realAssign.replace(`t=${childId}`, `t=${uid(999)}`), expectedExit: EXIT.REJECTED, expectedPosts: 0, expectedNack: null },
      { label: 'mutated mainHost (not re-signed)', text: realAssign.replace(`mainHost=${COMP_A}`, 'mainHost=evil-host'), expectedExit: EXIT.FAIL, expectedPosts: 1, expectedNack: 'DAMAGED' },
      { label: 'mutated until (not re-signed)', text: realAssign.replace(/until=\S+/, 'until=2099-01-01T00:00:00.000Z'), expectedExit: EXIT.FAIL, expectedPosts: 1, expectedNack: 'DAMAGED' },
      { label: 'mutated r (absent)', text: realAssign.replace(`r=${hdr.fields.r}`, 'r=-'), expectedExit: EXIT.FAIL, expectedPosts: 1, expectedNack: 'UNASSIGNED' },
      { label: 'mutated mainHost (missing, re-signed)', text: resignBody(bodyText.replace(`mainHost=${COMP_A}`, 'wrongHost=bad')), expectedExit: EXIT.FAIL, expectedPosts: 1, expectedNack: 'UNASSIGNED' },
      { label: 'mutated until (expired <= now, re-signed)', text: resignBody(bodyText.replace(/until=\S+/, `until=${new Date(BASE_TIME).toISOString()}`)), expectedExit: EXIT.FAIL, expectedPosts: 1, expectedNack: 'UNASSIGNED' },
    ];

    for (const mut of mutations) {
      await withTempDir('wsr-g19-child-', async (childHome) => {
        const childHost = await createHost(childHome, { sessionId: childId, clockStart: BASE_TIME });
        const { res: r, reply } = await receiveWithReply(childHost, childId, mainId, mut.text);
        assert.equal(r.code, mut.expectedExit, mut.label);
        assert.equal(r.httpWrites.length, mut.expectedPosts, mut.label);
        assert.equal(r.fsMutating.length, 0, `${mut.label}: 0 writes`);
        assert.equal(await exists(path.join(childHost.stateDir, 'sessions', `${childId}.json`)), false, mut.label);
        if (mut.expectedNack) assert.match(reply, new RegExp(`reason=${mut.expectedNack}`), mut.label);
      });
    }

    // Unchanged ASSIGN succeeds; then probe mutated r (different valid UUID) on real WORK
    await withTempDir('wsr-g19-ok-', async (childHome) => {
      const childHost = await createHost(childHome, { sessionId: childId, clockStart: BASE_TIME });
      const { res: rAccept, reply: ackText } = await receiveWithReply(childHost, childId, mainId, realAssign);
      assert.equal(rAccept.code, EXIT.OK);
      assert.equal(rAccept.httpWrites.length, 1);
      assert.match(ackText, /^\[wsr\/1 ACK /);
      const sess = await readSessionFile(childHost.stateDir, childId);
      assert.equal(sess.membership.projectId, project.projectId);
      assert.equal(sess.membership.mainHost, COMP_A);
      assert.equal(sess.membership.roleId, hdr.fields.r);

      assert.equal((await mainHost.run(['receive', ackText])).code, EXIT.OK);
      let realWork = null;
      assert.equal((await mainHost.run(['status'], { routes: msgRoute(childId, (t) => { realWork = t; }) })).code, EXIT.OK);

      const childSnap = await snapshotTree(childHost.stateDir);
      const { res: rBadRole, reply: workNack } = await receiveWithReply(
        childHost, childId, mainId, realWork.replace(`r=${hdr.fields.r}`, `r=${uid(998)}`),
      );
      assert.equal(rBadRole.code, EXIT.FAIL);
      assert.equal(rBadRole.httpWrites.length, 1);
      assert.equal(rBadRole.fsMutating.length, 0);
      assert.deepEqual(await snapshotTree(childHost.stateDir), childSnap);
      assert.match(workNack, /reason=UNASSIGNED/);
    });
  });
});

// ===========================================================================
// G20 (full chain, A1-A10): Two hosts, two children, full lifecycle end to end
// ===========================================================================
test('e2e full chain A1-A10 G20: start, template + existing team add, ASSIGN/WORK/QUESTION/ANSWER, release, archive-self, project close, uninstall', async () => {
  const { EXIT } = await loadCli();
  await withTwoHosts(async (hostA, hostB) => {
    const mainId = uid(200), child1Id = uid(201), child2Id = uid(202);

    // Step 1: Host A starts the project
    const { project } = await startProject(hostA, { sessionId: mainId, title: 'Full Chain Alpha', computerId: COMP_A });

    // Step 2: Host A adds child 1 (--template) and child 2 (--existing) with distinct models
    let check1 = null, assign1 = null;
    const rAdd1 = await hostA.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        sessionId: mainId,
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: child1Id, computerId: COMP_B } },
          ...makeModelRoutes(child1Id, { answerModelId: 'model-orch', onCheck: (t) => { check1 = t; }, onMessage: (t) => { assign1 = t; } }),
        },
      },
    );
    assert.equal(rAdd1.code, EXIT.OK);
    assert.equal(rAdd1.httpWrites.length, 4); // start POST + PATCH + CHECK + ASSIGN
    assert.match(check1, /^\[wsr\/1 CHECK /);
    assert.match(assign1, /^\[wsr\/1 ASSIGN /);

    const { res: rAdd2, assignText: assign2 } = await addExistingSeat(hostA, mainId, child2Id, {
      title: 'Telemetry Worker', computerId: COMP_B, workText: 'Implement telemetry checks.', model: 'model-orch2', answerModelId: 'model-orch2',
    });
    assert.equal(rAdd2.code, EXIT.OK);
    assert.equal(rAdd2.httpWrites.length, 3); // PATCH + CHECK + ASSIGN
    assert.match(assign2, /^\[wsr\/1 ASSIGN /);

    // Step 3: Both children on Host B receive ASSIGN and send ACK back to Host A
    const { res: rCa1, reply: assignAck1 } = await receiveWithReply(hostB, child1Id, mainId, assign1);
    const { res: rCa2, reply: assignAck2 } = await receiveWithReply(hostB, child2Id, mainId, assign2);
    assert.equal(rCa1.code, EXIT.OK);
    assert.equal(rCa2.code, EXIT.OK);
    assert.equal(rCa1.httpWrites.length, 1);
    assert.equal(rCa2.httpWrites.length, 1);

    // Step 4 & 5: Host A receives ACK 1 (0 HTTP writes -> ACTIVE + planned WORK 1), then receives ACK 2
    // (processDueSlots dispatches WORK 1 = 1 POST, then seat 2 becomes ACTIVE + planned WORK 2), then status dispatches WORK 2 (1 POST)
    const workByChild = new Map();
    const rAck1 = await hostA.run(['receive', assignAck1], { sessionId: mainId });
    assert.equal(rAck1.code, EXIT.OK);
    assert.equal(rAck1.httpWrites.length, 0);

    const rAck2 = await hostA.run(['receive', assignAck2], {
      sessionId: mainId,
      routes: msgRoute(child1Id, (t) => workByChild.set(child1Id, t)),
    });
    assert.equal(rAck2.code, EXIT.OK);
    assert.equal(rAck2.httpWrites.length, 1);

    const rSendWork = await hostA.run(['status'], {
      sessionId: mainId,
      routes: msgRoute(child2Id, (t) => workByChild.set(child2Id, t)),
    });
    assert.equal(rSendWork.code, EXIT.OK);
    assert.equal(rSendWork.httpWrites.length, 1);
    assert.equal(workByChild.size, 2);

    const pAfterAssign = (await readOnlyProject(hostA.stateDir)).data;
    assert.deepEqual(pAfterAssign.slots.map((s) => s.state), ['ACTIVE', 'ACTIVE']);
    assert.deepEqual(pAfterAssign.slots[0].models, { orchestrator: 'model-orch', agent: 'model-agent' });
    assert.deepEqual(pAfterAssign.slots[1].models, { orchestrator: 'model-orch2', agent: null });

    // Step 6: Both children receive WORK -> ACK -> Host A receives ACK -> CONFIRMED
    for (const cid of [child1Id, child2Id]) {
      const { res: rCw, reply: wAck } = await receiveWithReply(hostB, cid, mainId, workByChild.get(cid));
      assert.equal(rCw.code, EXIT.OK);
      assert.equal(rCw.httpWrites.length, 1);
      const rMw = await hostA.run(['receive', wAck], { sessionId: mainId });
      assert.equal(rMw.code, EXIT.OK);
      assert.equal(rMw.httpWrites.length, 0);
      assert.match(rMw.out.join('\n'), /CONFIRMED/);
    }
    const pWorkDone = (await readOnlyProject(hostA.stateDir)).data;
    for (const slot of pWorkDone.slots) assert.equal(slot.events.find((e) => e.typ === 'WORK').endState, 'CONFIRMED');

    // Assert mainHost and ledger at both children on Host B
    for (const [cid, assignTxt, workTxt, slot] of [
      [child1Id, assign1, workByChild.get(child1Id), pWorkDone.slots[0]],
      [child2Id, assign2, workByChild.get(child2Id), pWorkDone.slots[1]],
    ]) {
      const sess = await readSessionFile(hostB.stateDir, cid);
      assert.equal(sess.membership.mainHost, COMP_A);
      assert.equal(sess.membership.projectId, project.projectId);
      assert.equal(sess.membership.roleId, slot.roleId);
      assert.equal(sess.ledger[parseWsrHeader(assignTxt.split('\n')[0]).fields.e].typ, 'ASSIGN');
      assert.equal(sess.ledger[parseWsrHeader(workTxt.split('\n')[0]).fields.e].typ, 'WORK');
    }

    // Step 7: Both children send identical question -> Host A keeps 2 distinct ids and child names, 1 ACK each
    const qTexts = [];
    for (const cid of [child1Id, child2Id]) {
      hostB.advance(1000);
      let qBody = null;
      const rQ = await hostB.run(['question', 'Should we enable strict validation?'], {
        sessionId: cid, routes: msgRoute(mainId, (t) => { qBody = t; }),
      });
      assert.equal(rQ.code, EXIT.PENDING);
      assert.equal(rQ.httpWrites.length, 1);
      qTexts.push({ cid, body: qBody });
    }
    for (const item of qTexts) {
      hostA.advance(1000);
      const { res: rMq, reply: qAck } = await receiveWithReply(hostA, mainId, item.cid, item.body);
      assert.equal(rMq.code, EXIT.OK);
      assert.equal(rMq.httpWrites.length, 1);
      const rCqAck = await hostB.run(['receive', qAck], { sessionId: item.cid });
      assert.equal(rCqAck.code, EXIT.OK);
      assert.match(rCqAck.out.join('\n'), /CONFIRMED/);
    }
    const pWithQs = (await readOnlyProject(hostA.stateDir)).data;
    assert.equal(pWithQs.questions.length, 2);
    assert.notEqual(pWithQs.questions[0].questionId, pWithQs.questions[1].questionId);
    assert.deepEqual(pWithQs.questions.map((q) => q.childName), ['Migration', 'Telemetry Worker']);

    // Step 8: Two answers with --source user -> 1 ACK each -> CONFIRMED
    for (const [idx, q] of pWithQs.questions.entries()) {
      const targetCid = idx === 0 ? child1Id : child2Id;
      let ansBody = null;
      const rAns = await hostA.run(['answer', q.questionId, '--source', 'user', 'Yes, enable strict mode.'], {
        sessionId: mainId, routes: msgRoute(targetCid, (t) => { ansBody = t; }),
      });
      assert.equal(rAns.code, EXIT.PENDING);
      assert.equal(rAns.httpWrites.length, 1);
      const { res: rCa, reply: ansAck } = await receiveWithReply(hostB, targetCid, mainId, ansBody);
      assert.equal(rCa.code, EXIT.OK);
      assert.equal(rCa.httpWrites.length, 1);
      const rMa = await hostA.run(['receive', ansAck], { sessionId: mainId });
      assert.equal(rMa.code, EXIT.OK);
      assert.equal(rMa.httpWrites.length, 0);
      assert.match(rMa.out.join('\n'), /CONFIRMED/);
    }

    // Step 9: Release child 1 -> RELEASED
    let rel1Body = null;
    assert.equal((await hostA.run(['team', 'release', 'Migration'], { sessionId: mainId, routes: msgRoute(child1Id, (t) => { rel1Body = t; }) })).code, EXIT.OK);
    const { res: rC1Rel, reply: rel1Ack } = await receiveWithReply(hostB, child1Id, mainId, rel1Body);
    assert.equal(rC1Rel.code, EXIT.OK);
    assert.equal((await readSessionFile(hostB.stateDir, child1Id)).membership, null);
    assert.equal((await hostA.run(['receive', rel1Ack], { sessionId: mainId })).code, EXIT.OK);
    assert.equal((await readOnlyProject(hostA.stateDir)).data.slots[0].state, 'RELEASED');

    // Step 10: archive-self of released child 1 (DELETE 204, then detail GET 404)
    let archived = false;
    const rArchive = await hostB.run(['archive-self'], {
      sessionId: child1Id,
      routes: {
        [`GET /api/v0/sessions/${child1Id}`]: () =>
          archived ? { status: 404, json: { error: 'not found' } } : sessionDetail(child1Id, { title: 'Migration', computerId: COMP_B }),
        [`DELETE /api/v0/sessions/${child1Id}`]: () => { archived = true; return { status: 204, text: '' }; },
      },
    });
    assert.equal(rArchive.code, EXIT.OK);
    assert.equal(rArchive.deletes.length, 1);
    assert.equal(rArchive.httpWrites.length, 1);
    assert.equal(rArchive.calls.filter((c) => c.method === 'GET').length, 2);
    assert.equal(rArchive.out[0], `archive-self: archived ${child1Id}`);

    // Step 11: project close blocks on still-ACTIVE child 2, then releasing child 2 lets project close succeed
    const rCloseBlocked = await hostA.run(['project', 'close'], { sessionId: mainId });
    assert.equal(rCloseBlocked.code, EXIT.REJECTED);
    assert.match(rCloseBlocked.err.join('\n'), /OPEN_SEATS/);

    let rel2Body = null;
    assert.equal((await hostA.run(['team', 'release', 'Telemetry Worker'], { sessionId: mainId, routes: msgRoute(child2Id, (t) => { rel2Body = t; }) })).code, EXIT.OK);
    const { res: rC2Rel, reply: rel2Ack } = await receiveWithReply(hostB, child2Id, mainId, rel2Body);
    assert.equal(rC2Rel.code, EXIT.OK);
    assert.equal((await hostA.run(['receive', rel2Ack], { sessionId: mainId })).code, EXIT.OK);

    const rCloseOk = await hostA.run(['project', 'close'], { sessionId: mainId });
    assert.equal(rCloseOk.code, EXIT.OK);
    assert.equal(rCloseOk.httpWrites.length, 0);
    const pClosed = (await readOnlyProject(hostA.stateDir)).data;
    assert.equal(pClosed.status, 'CLOSED');
    assert.deepEqual(pClosed.slots.map((s) => s.state), ['RELEASED', 'RELEASED']);
    assert.deepEqual(pClosed.slots.map((s) => s.models), [
      { orchestrator: 'model-orch', agent: 'model-agent' },
      { orchestrator: 'model-orch2', agent: null },
    ]);

    // Step 12: uninstall on Host A records droid plugin uninstall with clean env
    const hadProcKey = Object.prototype.hasOwnProperty.call(process.env, 'FACTORY_API_KEY');
    const prevProcKey = process.env.FACTORY_API_KEY;
    process.env.FACTORY_API_KEY = PROC_FAKE_KEY;
    let rUn;
    try {
      rUn = await hostA.run(['uninstall'], { sessionId: mainId });
    } finally {
      if (hadProcKey) process.env.FACTORY_API_KEY = prevProcKey;
      else delete process.env.FACTORY_API_KEY;
    }
    assert.equal(rUn.code, EXIT.OK);
    assert.equal(rUn.httpWrites.length, 0);
    assert.equal(rUn.execCalls.length, 1);
    assert.equal(rUn.execCalls[0].cmd, hostA.droidBin);
    assert.deepEqual(rUn.execCalls[0].args, ['plugin', 'uninstall', 'workstream-router@droid-workstream-router', '--scope', 'user']);
    assert.equal(Object.values(rUn.execCalls[0].opts.env).some((v) => String(v ?? '').includes(PROC_FAKE_KEY)), false, 'PROC_FAKE_KEY leaked into uninstall env');
    assert.equal(rUn.execCalls[0].args.some((a) => String(a).includes(PROC_FAKE_KEY)), false, 'PROC_FAKE_KEY leaked into uninstall args');
    assert.equal(Object.keys(rUn.execCalls[0].opts.env).some((k) => /^FACTORY_API_KEY$/i.test(k)), false);
    assert.equal(Object.values(rUn.execCalls[0].opts.env).some((v) => String(v ?? '').includes(FAKE_KEY)), false);
    assert.equal(rUn.execCalls[0].args.some((a) => String(a).includes(FAKE_KEY)), false);
  });
});

// ===========================================================================
// G22 (F53, F13): Real start -> team add -> F53 rollback and F13 team show/resolve (no seeded files)
// ===========================================================================
test('e2e F53 F13 G22: real start and team add drive F53 rollback and F13 team show/resolve without seeded state files', async () => {
  const { EXIT } = await loadCli();

  // Part 1: F53 real start -> wrong model -> drop -> close -> uninstall
  await withTempDir('wsr-g22-f53-', async (home) => {
    const mainId = uid(220), childId = uid(221);
    const host = await createHost(home, { sessionId: mainId });
    await startProject(host, { sessionId: mainId, title: 'Real Rollback Proj', computerId: COMP_A });

    const rAdd = await host.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      {
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A } },
          ...makeModelRoutes(childId, { answerModelId: 'model-wrong' }),
        },
      },
    );
    assert.equal(rAdd.code, EXIT.FAIL);
    assert.equal(rAdd.posts.length, 2); // start + CHECK only
    const sFail = (await readOnlyProject(host.stateDir)).data.slots[0];
    assert.equal(sFail.state, 'MODEL_FAILED');
    assert.equal(sFail.reason, 'MISMATCH');

    const rDrop = await host.run(['team', 'drop', 'Migration']);
    assert.equal(rDrop.code, EXIT.OK);
    assert.equal(rDrop.httpWrites.length, 0);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'DISCARDED');

    const rClose = await host.run(['project', 'close']);
    assert.equal(rClose.code, EXIT.OK);
    assert.equal(rClose.httpWrites.length, 0);
    assert.equal((await readOnlyProject(host.stateDir)).data.status, 'CLOSED');

    const hadProcKey = Object.prototype.hasOwnProperty.call(process.env, 'FACTORY_API_KEY');
    const prevProcKey = process.env.FACTORY_API_KEY;
    process.env.FACTORY_API_KEY = PROC_FAKE_KEY;
    let rUn;
    try {
      rUn = await host.run(['uninstall']);
    } finally {
      if (hadProcKey) process.env.FACTORY_API_KEY = prevProcKey;
      else delete process.env.FACTORY_API_KEY;
    }
    assert.equal(rUn.code, EXIT.OK);
    assert.equal(rUn.execCalls.length, 1);
    assert.deepEqual(rUn.execCalls[0].args, ['plugin', 'uninstall', 'workstream-router@droid-workstream-router', '--scope', 'user']);
    assert.equal(Object.values(rUn.execCalls[0].opts.env).some((v) => String(v ?? '').includes(PROC_FAKE_KEY)), false, 'PROC_FAKE_KEY leaked into uninstall env');
    assert.equal(rUn.execCalls[0].args.some((a) => String(a).includes(PROC_FAKE_KEY)), false, 'PROC_FAKE_KEY leaked into uninstall args');
    assert.equal(Object.keys(rUn.execCalls[0].opts.env).some((k) => /^FACTORY_API_KEY$/i.test(k)), false);
    assert.equal(Object.values(rUn.execCalls[0].opts.env).some((v) => String(v ?? '').includes(FAKE_KEY)), false);
    assert.equal(rUn.execCalls[0].args.some((a) => String(a).includes(FAKE_KEY)), false);
  });

  // Part 2: F13 real start -> unclear start (500) -> team show -> team resolve -> team continue
  await withTempDir('wsr-g22-f13-', async (home) => {
    const mainId = uid(225), foundChildId = uid(226);
    const host = await createHost(home, { sessionId: mainId });
    await startProject(host, { sessionId: mainId, title: 'Real Resolve Proj', computerId: COMP_A });

    const rUnclear = await host.run(
      ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
      { routes: { 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'upstream' } } } },
    );
    assert.equal(rUnclear.code, EXIT.PENDING);
    assert.equal(rUnclear.httpWrites.length, 1);
    assert.equal(rUnclear.out.join('\n').toLowerCase().includes('läuft'), false);
    assert.equal(rUnclear.out.join('\n').toLowerCase().includes('abgebrochen'), false);

    const sUnclear = (await readOnlyProject(host.stateDir)).data.slots[0];
    assert.equal(sUnclear.state, 'UNCLEAR');
    const slot8 = sUnclear.roleId.slice(0, 8).toLowerCase();
    const candidateTitle = `Migration [wsr:${slot8}]`;

    const rShow = await host.run(['team', 'show', 'Migration'], {
      routes: {
        'GET /api/v0/sessions/workstreams': {
          status: 200, json: { sessions: [{ sessionId: foundChildId, title: candidateTitle }], pagination: { hasMore: false, nextCursor: null } },
        },
      },
    });
    assert.equal(rShow.code, EXIT.OK);
    assert.equal(rShow.httpWrites.length, 0);
    assert.equal(rShow.fsMutating.length, 0);
    assert.ok(rShow.out.includes(`seat ${slot8} UNCLEAR session=- host=- name="Migration"`));
    assert.ok(rShow.out.includes(`candidate ${foundChildId} "${candidateTitle}"`));

    const rResolve = await host.run(['team', 'resolve', 'Migration', '--session', foundChildId], {
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([{ sessionId: foundChildId, title: candidateTitle }]),
        [`GET /api/v0/sessions/${foundChildId}`]: sessionDetail(foundChildId, { title: candidateTitle, computerId: COMP_A }),
      },
    });
    assert.equal(rResolve.code, EXIT.OK);
    assert.equal(rResolve.httpWrites.length, 0);
    const sResolved = (await readOnlyProject(host.stateDir)).data.slots[0];
    assert.equal(sResolved.state, 'MODEL');
    assert.equal(sResolved.sessionId, foundChildId);
    assert.equal(sResolved.hostComputerId, COMP_A);

    let assignText = null;
    const rCont = await host.run(['team', 'continue', 'Migration', '--force'], {
      routes: makeModelRoutes(foundChildId, { answerModelId: 'model-orch', onMessage: (t) => { assignText = t; } }),
    });
    assert.equal(rCont.code, EXIT.OK);
    assert.equal(rCont.posts.filter((c) => c.path === '/api/v0/sessions/workstreams').length, 0);
    assert.match(assignText, /^\[wsr\/1 ASSIGN /);
    assert.equal((await readOnlyProject(host.stateDir)).data.slots[0].state, 'ASSIGNING');
  });
});
