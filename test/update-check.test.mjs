import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME, UNINSTALL_MARK, UPDATE_NOTICE,
} from '../workstream-router/bin/state.mjs';
import { buildMessage, pathMod } from '../workstream-router/bin/delivery.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import { fixedPrefixUid as uid, makeSessionRoutes } from '../test-helpers/session-api.mjs';

// Seam tests for the router update notice (U1-U16).
// All state stays inside fresh temp directories; no real network or real git is used.

const IS_WIN = process.platform === 'win32';
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN_SRC_DIR = path.join(REPO_ROOT, 'workstream-router');
const README_PATH = path.join(REPO_ROOT, 'README.md');
const SKILL_PATH = path.join(PLUGIN_SRC_DIR, 'skills', 'workstream-router', 'SKILL.md');

const DROID_DIR = '.' + 'factory';
const MARKETPLACE = 'example-router@release';
const REPO = 'example-owner/example-router';
const REF = 'release';
const REPO_URL = `https://github.com/${REPO}.git`;
const HEX12 = '0123456789ab';
const FAKE_KEY = 'test-key-not-real';
const COMP_MAIN = 'comp-main';

const T0 = Date.parse('2026-07-01T12:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const CASE_MS = 25000;

const SHA_TIP = 'a'.repeat(40);
const SHA_TAG_1 = 'b'.repeat(40);
const SHA_TAG_2 = 'c'.repeat(40);
const SHA_OTHER = 'd'.repeat(40);
const SHA_DIFF = 'f'.repeat(40);

assert.ok(CODE_VERSION, 'CODE_VERSION must be readable from plugin.json');
const [VER_MAJ, VER_MIN] = CODE_VERSION.split('.').map(Number);
const EQUAL_VER = CODE_VERSION;
const NEWER_VER = `${VER_MAJ + 1}.0.0`;
const HIGHER_NEWER_VER = `${VER_MAJ + 1}.1.0`;
const EVEN_NEWER_VER = `${VER_MAJ + 2}.0.0`;
const OLDER_VER = VER_MAJ > 0 ? `${VER_MAJ - 1}.0.0` : (VER_MIN > 0 ? `0.${VER_MIN - 1}.0` : '0.0.0');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errnoError = (code, msg = code) => Object.assign(new Error(msg), { code });

function expectedNotice(latestNoV, version = CODE_VERSION, marketplace = MARKETPLACE) {
  return `update available: workstream-router ${latestNoV} (installed ${version}). `
    + `Run "droid plugin marketplace update ${marketplace}", `
    + `then "droid plugin update workstream-router@${marketplace}", then restart active sessions.`;
}

async function withTempRoot(fn) {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-uc-'));
  const root = await fsp.realpath(raw);
  try {
    return await fn(root);
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function makeHome(root, name) {
  const home = path.join(root, name);
  await fsp.mkdir(home, { recursive: true });
  return home;
}

function pluginRootFor(home, {
  marketplaceFolder = `${MARKETPLACE}-${HEX12}`,
  pluginFolder = `workstream-router-${HEX12}`,
  commitFolder = HEX12,
} = {}) {
  return path.join(home, DROID_DIR, 'plugins', 'cache', marketplaceFolder, pluginFolder, commitFolder);
}

const stateDirOf = (home, platform = process.platform) => pathMod(platform).join(home, STATE_DIR_NAME);
const updateFileOf = (stateDir, marketplace = MARKETPLACE) => path.join(stateDir, `update-check.${marketplace}.json`);
const lockFileOf = (stateDir, marketplace = MARKETPLACE) => path.join(stateDir, `update-check.${marketplace}.lock`);

async function writeValidState(home, {
  formatVersion = FORMAT_VERSION,
  codeVersion = CODE_VERSION,
  switchNotice,
  stateDirId = uid(901),
  hostComputerId = COMP_MAIN,
} = {}) {
  const stateDir = stateDirOf(home);
  const fmt = {
    formatVersion,
    stateDirId,
    ...(codeVersion ? { codeVersion } : {}),
    ...(switchNotice !== undefined ? { switchNotice } : {}),
  };
  await writeJson(path.join(stateDir, 'format.json'), fmt);
  await writeJson(path.join(stateDir, 'config.json'), { formatVersion, hostComputerId });
  return stateDir;
}

async function writeFullVersionedState(stateDir, version, {
  stateDirId = uid(901), hostComputerId = COMP_MAIN,
} = {}) {
  const mainId = uid(1), childId = uid(2), projId = uid(10), evId = uid(20);
  const { header, body } = buildMessage({ typ: 'MSG', eventId: evId, target: childId, text: 'archived msg' });
  const files = {
    'format.json': {
      formatVersion: version, stateDirId,
      ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
    },
    'config.json': { formatVersion: version, hostComputerId },
    [`projects/${projId}.json`]: {
      formatVersion: version, projectId: projId, name: 'DemoProj', status: 'ACTIVE',
      stateHost: hostComputerId, stateDirId,
      main: { roleId: uid(11), sessionId: mainId },
      slots: [], questions: [], ledger: {},
    },
    [`outbox/${evId}.json`]: {
      formatVersion: version, eventId: evId, typ: 'MSG', kind: 'free',
      target: { sessionId: childId, name: 'Child' }, header, body,
      createdAt: new Date(T0 - 30 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 30 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 30 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 30 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'DONE', endState: 'CONFIRMED', log: [],
    },
    [`sessions/${childId}.json`]: {
      formatVersion: version, membership: null, ledger: {},
    },
  };
  for (const [rel, data] of Object.entries(files)) {
    await writeJson(path.join(stateDir, ...rel.split('/')), data);
  }
  return files;
}

async function writeMarketplace(home, {
  filename = 'example.json',
  name = MARKETPLACE,
  source = 'github',
  repo = REPO,
  ref = REF,
  includeRef = true,
  rawText = null,
} = {}) {
  const file = path.join(home, DROID_DIR, 'plugins', 'known_marketplaces', filename);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  if (rawText !== null) {
    await fsp.writeFile(file, rawText, 'utf8');
    return file;
  }
  const srcObj = { source, repo, ...(includeRef ? { ref } : {}) };
  await writeJson(file, { name, entry: { source: srcObj } });
  return file;
}

function makeUpdateRecord(overrides = {}) {
  return {
    v: 1,
    marketplace: MARKETPLACE,
    repo: REPO,
    ref: REF,
    claimedAt: null,
    checkedAt: null,
    latest: null,
    latestVersion: null,
    shownAt: null,
    ...overrides,
  };
}

function makeFakeFetch(routes = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url: String(url), host: u.host, path: u.pathname, query: u.search, body };
    calls.push(rec);
    const key = `${method} ${u.pathname}`;
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*'];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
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

function makeFakeSpawn({ onSpawn, throwError, emitError } = {}) {
  const calls = [];
  const spawnFn = (execPath, args, opts) => {
    const rec = {
      execPath,
      args: Array.isArray(args) ? [...args] : args,
      opts: opts ? { ...opts, env: opts.env ? { ...opts.env } : opts.env } : opts,
      events: [],
      unrefCalls: 0,
    };
    calls.push(rec);
    if (onSpawn) onSpawn(rec);
    if (throwError) throw throwError;
    const listeners = new Map();
    const child = {
      on(ev, fn) {
        rec.events.push(ev);
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
        if (emitError && ev === 'error') {
          queueMicrotask(() => fn(emitError));
        }
        return child;
      },
      once(ev, fn) {
        return child.on(ev, fn);
      },
      unref() {
        rec.unrefCalls += 1;
        return child;
      },
    };
    return child;
  };
  return { spawn: spawnFn, calls };
}

function makeFakeExecFile(handler) {
  const calls = [];
  const execFile = async (cmd, args, opts) => {
    const rec = {
      cmd,
      args: Array.isArray(args) ? [...args] : args,
      opts: opts ? { ...opts, env: opts.env ? { ...opts.env } : opts.env } : opts,
    };
    calls.push(rec);
    if (handler) return handler(rec);
    return { stdout: '', stderr: '' };
  };
  return { execFile, calls };
}

function makeRecordingFs(overrides = {}, onOp = null) {
  const ops = [];
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = async (...args) => {
      const entry = { op: name, args };
      ops.push(entry);
      if (onOp) onOp(entry);
      if (overrides[name]) return overrides[name]((...a) => fsp[name](...a), ...args);
      return fsp[name](...args);
    };
  }
  return { fs: wrapped, ops };
}

const isLockCreateOp = (entry, lockBasename) => {
  const target = entry.args?.[0] ? path.basename(String(entry.args[0])) : '';
  if (target !== lockBasename) return false;
  if (entry.op === 'open') {
    const fl = entry.args[1];
    if (typeof fl === 'string') return fl.includes('x');
    if (typeof fl === 'number') return Boolean(fl & fs.constants.O_EXCL);
    return true;
  }
  if (entry.op === 'writeFile') return true;
  return false;
};

const isLockRemoveOp = (entry, lockBasename) => {
  const target = entry.args?.[0] ? path.basename(String(entry.args[0])) : '';
  return target === lockBasename && (entry.op === 'unlink' || entry.op === 'rm');
};

function makeEnv(homeDir, {
  routes = {},
  env = {},
  replaceEnv = false,
  platform = process.platform,
  clock = { t: T0 },
  uuidStart = 100,
  fsOverrides = {},
  onFsOp = null,
  withUpdateCheck = true,
  pluginRoot = pluginRootFor(homeDir),
  wsrPath = path.join(pluginRootFor(homeDir), 'bin', 'wsr.mjs'),
  version = CODE_VERSION,
  spawnOpts = {},
  execFileHandler = null,
  onErr = null,
} = {}) {
  const stateDir = stateDirOf(homeDir, platform);
  const recFs = makeRecordingFs(fsOverrides, onFsOp);
  const recFetch = makeFakeFetch(routes);
  const recSpawn = makeFakeSpawn(spawnOpts);
  const recExec = makeFakeExecFile(execFileHandler);
  const out = [];
  const err = [];
  const sleeps = [];
  let seq = uuidStart;
  const resolvedWsrPath = wsrPath ?? path.join(pluginRoot, 'bin', 'wsr.mjs');
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    pid: 4242,
    env: replaceEnv ? { ...env } : { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
    execFile: recExec.execFile,
    sleep: async (ms) => { sleeps.push(ms); clock.t += ms; },
    now: () => new Date(clock.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => {
      if (onErr) onErr(l);
      err.push(l);
    },
    ...(withUpdateCheck ? {
      updateCheck: {
        spawn: recSpawn.spawn,
        wsrPath: resolvedWsrPath,
        pluginRoot,
        version,
      },
    } : {}),
  };
  return {
    deps,
    stateDir,
    out,
    err,
    sleeps,
    fetchCalls: recFetch.calls,
    spawns: recSpawn.calls,
    execCalls: recExec.calls,
    fsOps: recFs.ops,
  };
}

const fetchTrace = (calls) => calls.map((c) => ({ method: c.method, url: c.url, body: c.body ?? null }));

async function runInTemp(homeDir, argv, envObj, cliFn = runCli) {
  assertStateInTemp(homeDir, argv, envObj.deps);
  const code = await cliFn(argv, envObj.deps);
  return { code, ...envObj };
}

// Records every wait of a run: the injected sleep and real timers, which the Windows rename retry uses.
async function runRecordingWaits(homeDir, argv, envObj) {
  const realSetTimeout = globalThis.setTimeout;
  const timers = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    timers.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  };
  try {
    const res = await runInTemp(homeDir, argv, envObj);
    return { ...res, waits: [...res.sleeps, ...timers] };
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

function lsRemoteAnnotated(refName, tipSha, tags) {
  const lines = [`${tipSha}\t${refName}`];
  for (const t of tags) {
    if (t.lightweight) {
      lines.push(`${t.targetSha}\trefs/tags/${t.name}`);
    } else {
      lines.push(`${t.tagObjSha}\trefs/tags/${t.name}`);
      lines.push(`${t.targetSha}\trefs/tags/${t.name}^{}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// ---------- U1 ----------

test('update check U1a: status without target when due -> claims before spawn, releases lock, spawns detached child, preserves stdout/stderr/exit', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    const testHome = await makeHome(root, 'test');
    await writeValidState(baseHome);
    await writeValidState(testHome);
    await writeMarketplace(baseHome);
    await writeMarketplace(testHome);

    const baseEnv = makeEnv(baseHome, { withUpdateCheck: false });
    const base = await runInTemp(baseHome, ['status'], baseEnv);
    assert.equal(base.code, EXIT.OK);
    assert.equal(base.fetchCalls.length, 0);

    const stateDir = stateDirOf(testHome);
    const updateFile = updateFileOf(stateDir);
    const lockFile = lockFileOf(stateDir);
    const lockBase = path.basename(lockFile);
    const updateBase = path.basename(updateFile);
    const timeline = [];
    let fileDuringSpawn = null;
    let lockDuringSpawn = null;

    const pRoot = pluginRootFor(testHome);
    const wsrPath = path.join(pRoot, 'bin', 'wsr.mjs');
    const testEnv = makeEnv(testHome, {
      pluginRoot: pRoot,
      wsrPath,
      onFsOp: (entry) => {
        if (isLockCreateOp(entry, lockBase)) timeline.push('lock-create');
        else if (isLockRemoveOp(entry, lockBase)) timeline.push('lock-remove');
        else if (entry.op === 'rename' && path.basename(String(entry.args[1])) === updateBase) timeline.push('file-rename');
      },
      spawnOpts: {
        onSpawn: () => {
          timeline.push('spawn');
          lockDuringSpawn = fs.existsSync(lockFile);
          if (fs.existsSync(updateFile)) {
            fileDuringSpawn = JSON.parse(fs.readFileSync(updateFile, 'utf8'));
          }
        },
      },
    });
    const res = await runInTemp(testHome, ['status'], testEnv);

    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out);
    assert.deepEqual(res.err, base.err);

    assert.equal(res.spawns.length, 1, 'expected exactly one detached spawn');
    const [sp] = res.spawns;
    assert.equal(sp.execPath, process.execPath);
    assert.deepEqual(sp.args, [wsrPath, 'update-check']);
    assert.equal(sp.opts.detached, true);
    assert.equal(sp.opts.stdio, 'ignore');
    assert.equal(sp.opts.windowsHide, true);
    assert.notEqual(sp.opts.shell, true);
    assert.ok(sp.events.includes('error'), 'spawned child must register an error listener');
    assert.equal(sp.unrefCalls, 1, 'spawned child must call unref()');

    assert.ok(fileDuringSpawn, 'update-check file must be written before spawn');
    assert.deepEqual(fileDuringSpawn, makeUpdateRecord({ claimedAt: new Date(T0).toISOString() }));
    assert.equal(lockDuringSpawn, false, 'lock must be released before spawn');
    assert.equal(fs.existsSync(lockFile), false, 'lock file must not remain after status');

    const iLockCreate = timeline.indexOf('lock-create');
    const iRename = timeline.indexOf('file-rename');
    const iLockRemove = timeline.indexOf('lock-remove');
    const iSpawn = timeline.indexOf('spawn');
    assert.ok(iLockCreate >= 0, `expected lock creation before claim, got timeline=${JSON.stringify(timeline)}`);
    assert.ok(iLockCreate < iRename && iRename < iLockRemove && iLockRemove < iSpawn,
      `expected lock-create -> file-rename -> lock-remove -> spawn, got ${JSON.stringify(timeline)}`);
  });
});

test('update check U1b: start when due -> claims before spawn, releases lock, spawns detached child, preserves stdout/stderr/exit', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const mainId = uid(1);
    const routes = makeSessionRoutes([{ id: mainId, title: 'DemoMain', computerId: COMP_MAIN }]);
    const baseHome = await makeHome(root, 'base');
    const testHome = await makeHome(root, 'test');
    await writeValidState(baseHome);
    await writeValidState(testHome);
    await writeMarketplace(baseHome);
    await writeMarketplace(testHome);

    const baseEnv = makeEnv(baseHome, {
      routes, env: { FACTORY_SESSION_ID: mainId }, withUpdateCheck: false,
    });
    const base = await runInTemp(baseHome, ['start'], baseEnv);
    assert.equal(base.code, EXIT.OK, JSON.stringify(base.err));

    const stateDir = stateDirOf(testHome);
    const updateFile = updateFileOf(stateDir);
    const lockFile = lockFileOf(stateDir);
    let fileDuringSpawn = null;
    let lockDuringSpawn = null;
    const pRoot = pluginRootFor(testHome);
    const wsrPath = path.join(pRoot, 'bin', 'wsr.mjs');

    const testEnv = makeEnv(testHome, {
      routes,
      env: { FACTORY_SESSION_ID: mainId },
      pluginRoot: pRoot,
      wsrPath,
      spawnOpts: {
        onSpawn: () => {
          lockDuringSpawn = fs.existsSync(lockFile);
          if (fs.existsSync(updateFile)) {
            fileDuringSpawn = JSON.parse(fs.readFileSync(updateFile, 'utf8'));
          }
        },
      },
    });
    const res = await runInTemp(testHome, ['start'], testEnv);

    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out);
    assert.deepEqual(res.err, base.err);
    assert.deepStrictEqual(
      fetchTrace(res.fetchCalls),
      fetchTrace(base.fetchCalls),
      'update check must not alter start fetch trace',
    );
    assert.equal(res.spawns.length, 1, 'expected exactly one detached spawn on start');
    const [sp] = res.spawns;
    assert.equal(sp.execPath, process.execPath);
    assert.deepEqual(sp.args, [wsrPath, 'update-check']);
    assert.equal(sp.opts.detached, true);
    assert.equal(sp.opts.stdio, 'ignore');
    assert.equal(sp.opts.windowsHide, true);
    assert.notEqual(sp.opts.shell, true);
    assert.ok(sp.events.includes('error'));
    assert.equal(sp.unrefCalls, 1);

    assert.ok(fileDuringSpawn, 'claimedAt must be written before spawn');
    assert.equal(fileDuringSpawn.claimedAt, new Date(T0).toISOString());
    assert.equal(lockDuringSpawn, false);
    assert.equal(fs.existsSync(lockFile), false);
  });
});

test('update check U1c: runCli without deps.updateCheck does nothing even from an installed plugin root (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home1 = await makeHome(root, 'home1');
    const home2 = await makeHome(root, 'home2');
    const installedRoot = pluginRootFor(home1);
    fs.cpSync(PLUGIN_SRC_DIR, installedRoot, { recursive: true });
    const copiedWsrUrl = pathToFileURL(path.join(installedRoot, 'bin', 'wsr.mjs')).href;
    const { runCli: copiedRunCli } = await import(copiedWsrUrl);

    const sd1 = await writeValidState(home1);
    await writeMarketplace(home1);
    const e1 = makeEnv(home1, { withUpdateCheck: false });
    const r1 = await runInTemp(home1, ['status'], e1, copiedRunCli);
    assert.equal(r1.code, EXIT.OK);
    assert.equal(r1.fetchCalls.length, 0);
    assert.deepEqual(r1.err, []);
    assert.equal(fs.existsSync(updateFileOf(sd1)), false, 'runCli without updateCheck must not create update-check file');
    assert.equal(fs.existsSync(lockFileOf(sd1)), false, 'runCli without updateCheck must not create lock file');

    const sd2 = await writeValidState(home2);
    await writeMarketplace(home2);
    const uFile2 = updateFileOf(sd2);
    await writeJson(uFile2, makeUpdateRecord({
      claimedAt: new Date(T0).toISOString(),
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));
    const e2 = makeEnv(home2, { withUpdateCheck: false });
    const r2 = await runInTemp(home2, ['status'], e2, copiedRunCli);
    assert.equal(r2.code, EXIT.OK);
    assert.equal(r2.fetchCalls.length, 0);
    assert.deepEqual(r2.err, [], 'runCli without updateCheck must not emit an update notice');
    assert.equal((await readJson(uFile2)).shownAt, null);
  });
});

// ---------- U2 ----------

test('update check U2a: 24 h cadence -> spawns initially, skips within 24 h, spawns again at 24 h + 1 ms', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'home');
    const stateDir = await writeValidState(home);
    await writeMarketplace(home);
    const clk = { t: T0 };

    const e1 = makeEnv(home, { clock: clk });
    const r1 = await runInTemp(home, ['status'], e1);
    assert.equal(r1.code, EXIT.OK);
    assert.equal(r1.fetchCalls.length, 0);
    assert.equal(r1.spawns.length, 1, 'initial due status must spawn once');
    assert.equal((await readJson(updateFileOf(stateDir))).claimedAt, new Date(T0).toISOString());

    clk.t = T0 + DAY - 1;
    const e2 = makeEnv(home, { clock: clk });
    const r2 = await runInTemp(home, ['status'], e2);
    assert.equal(r2.code, EXIT.OK);
    assert.equal(r2.fetchCalls.length, 0);
    assert.equal(r2.spawns.length, 0, 'within 24 h (24 h - 1 ms) must not spawn');
    assert.equal((await readJson(updateFileOf(stateDir))).claimedAt, new Date(T0).toISOString());

    clk.t = T0 + DAY + 1;
    const e3 = makeEnv(home, { clock: clk });
    const r3 = await runInTemp(home, ['status'], e3);
    assert.equal(r3.code, EXIT.OK);
    assert.equal(r3.fetchCalls.length, 0);
    assert.equal(r3.spawns.length, 1, 'after 24 h + 1 ms must spawn again');
    assert.equal((await readJson(updateFileOf(stateDir))).claimedAt, new Date(T0 + DAY + 1).toISOString());
  });
});

test('update check U2b: claimedAt 6 min and 23 h in the future -> no spawn (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    for (const [label, offset] of [['6min', 6 * MIN], ['23h', 23 * HOUR]]) {
      const home = await makeHome(root, `future-${label}`);
      const stateDir = await writeValidState(home);
      await writeMarketplace(home);
      const futureIso = new Date(T0 + offset).toISOString();
      await writeJson(updateFileOf(stateDir), makeUpdateRecord({ claimedAt: futureIso }));

      const envObj = makeEnv(home, { clock: { t: T0 } });
      const res = await runInTemp(home, ['status'], envObj);
      assert.equal(res.code, EXIT.OK);
      assert.equal(res.fetchCalls.length, 0);
      assert.equal(res.spawns.length, 0, `claimedAt ${label} in future must not spawn`);
      assert.equal((await readJson(updateFileOf(stateDir))).claimedAt, futureIso);
    }
  });
});

test('update check U2c: claimedAt 24 h + 1 ms in the future -> spawns and updates claimedAt', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'future-over');
    const stateDir = await writeValidState(home);
    await writeMarketplace(home);
    await writeJson(updateFileOf(stateDir), makeUpdateRecord({
      claimedAt: new Date(T0 + DAY + 1).toISOString(),
    }));

    const envObj = makeEnv(home, { clock: { t: T0 } });
    const res = await runInTemp(home, ['status'], envObj);
    assert.equal(res.code, EXIT.OK);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 1, 'claimedAt > 24 h in future must trigger spawn');
    assert.equal((await readJson(updateFileOf(stateDir))).claimedAt, new Date(T0).toISOString());
  });
});

test('update check U2d: different repo or ref in state file -> silent within 24 h (byte-identical), resets stale fields and keeps shownAt once due after 24 h', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const D1_KEYS = Object.keys(makeUpdateRecord()).sort();
    const shownIso = new Date(T0 - 2 * HOUR).toISOString();
    const cases = [
      ['other-repo', { repo: 'other-owner/other-router', ref: REF }],
      ['other-ref', { repo: REPO, ref: 'main' }],
    ];
    for (const [label, override] of cases) {
      const home = await makeHome(root, label);
      const stateDir = await writeValidState(home);
      await writeMarketplace(home);
      const uFile = updateFileOf(stateDir);
      await writeJson(uFile, makeUpdateRecord({
        ...override,
        claimedAt: new Date(T0).toISOString(),
        checkedAt: new Date(T0 - MIN).toISOString(),
        latest: SHA_TIP,
        latestVersion: `v${NEWER_VER}`,
        shownAt: shownIso,
      }));
      const beforeRaw = await fsp.readFile(uFile, 'utf8');

      // Within 24 h: source switch does not make check due; notice stays silent; file byte-identical.
      const t1 = T0 + MIN;
      const res1 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: t1 } }));
      assert.equal(res1.code, EXIT.OK);
      assert.equal(res1.fetchCalls.length, 0);
      assert.deepEqual(res1.err, [], `${label}: mismatch within 24 h must not emit notice`);
      assert.equal(res1.spawns.length, 0, `${label}: source switch within 24 h must not spawn`);
      assert.equal(await fsp.readFile(uFile, 'utf8'), beforeRaw, `${label}: file must stay byte-identical within 24 h`);

      // Once due (> 24 h): full D1 claim for current source, check fields nulled, shownAt kept.
      const t2 = T0 + DAY + 1;
      const res2 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: t2 } }));
      assert.equal(res2.code, EXIT.OK);
      assert.equal(res2.fetchCalls.length, 0);
      assert.deepEqual(res2.err, [], `${label}: due mismatch claim must not emit notice`);
      assert.equal(res2.spawns.length, 1, `${label}: due call after 24 h must spawn`);
      const saved = await readJson(uFile);
      assert.deepEqual(Object.keys(saved).sort(), D1_KEYS, `${label}: must write exact 9 D1 keys`);
      assert.deepEqual(saved, makeUpdateRecord({
        claimedAt: new Date(t2).toISOString(),
        checkedAt: null,
        latest: null,
        latestVersion: null,
        shownAt: shownIso,
      }), `${label}: must update repo/ref, null check fields, and keep shownAt`);

      const res3 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: t2 } }));
      assert.equal(res3.code, EXIT.OK);
      assert.equal(res3.fetchCalls.length, 0);
      assert.equal(res3.spawns.length, 0, `${label}: second call at same time must not spawn`);
      assert.deepEqual(res3.err, [], `${label}: second call at same time must not emit notice`);
    }
  });
});

test('update check U2e: invalid JSON, wrong v, bad claimedAt, or fresh checkedAt with expired claimedAt -> full D1 claim, spawns once, second call skips', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const D1_KEYS = Object.keys(makeUpdateRecord()).sort();
    const prevChecked = new Date(T0 - MIN).toISOString();
    const prevShown = new Date(T0 - 2 * HOUR).toISOString();
    const variants = [
      {
        label: 'corrupt-json',
        raw: '{ broken',
        expected: makeUpdateRecord({ claimedAt: new Date(T0).toISOString() }),
      },
      {
        label: 'wrong-v',
        raw: JSON.stringify(makeUpdateRecord({
          v: 2,
          repo: 'other-owner/other-router',
          ref: 'other',
          claimedAt: new Date(T0).toISOString(),
          checkedAt: prevChecked,
          latest: SHA_TIP,
          latestVersion: `v${NEWER_VER}`,
          shownAt: prevShown,
        })),
        expected: makeUpdateRecord({ claimedAt: new Date(T0).toISOString() }),
      },
      {
        label: 'bad-claimed',
        raw: JSON.stringify(makeUpdateRecord({ claimedAt: 'not-a-timestamp' })),
        expected: makeUpdateRecord({ claimedAt: new Date(T0).toISOString() }),
      },
      {
        label: 'fresh-checked-expired-claimed',
        raw: JSON.stringify(makeUpdateRecord({
          claimedAt: new Date(T0 - 25 * HOUR).toISOString(),
          checkedAt: prevChecked,
          latest: SHA_TIP,
          latestVersion: `v${EQUAL_VER}`,
          shownAt: prevShown,
        })),
        expected: makeUpdateRecord({
          claimedAt: new Date(T0).toISOString(),
          checkedAt: prevChecked,
          latest: SHA_TIP,
          latestVersion: `v${EQUAL_VER}`,
          shownAt: prevShown,
        }),
      },
    ];
    for (const v of variants) {
      const home = await makeHome(root, v.label);
      const stateDir = await writeValidState(home);
      await writeMarketplace(home);
      await fsp.writeFile(updateFileOf(stateDir), v.raw, 'utf8');

      const res1 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 } }));
      assert.equal(res1.code, EXIT.OK);
      assert.equal(res1.fetchCalls.length, 0);
      assert.equal(res1.spawns.length, 1, `${v.label} must trigger spawn`);
      const saved = await readJson(updateFileOf(stateDir));
      assert.deepEqual(Object.keys(saved).sort(), D1_KEYS, `${v.label}: must write exact 9 D1 keys`);
      assert.deepEqual(saved, v.expected, `${v.label}: unexpected D1 record after claim`);

      const res2 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 } }));
      assert.equal(res2.code, EXIT.OK);
      assert.equal(res2.fetchCalls.length, 0);
      assert.equal(res2.spawns.length, 0, `${v.label}: second call at same time must not spawn`);
    }
  });
});

test('update check U2f: source switch while child A is in flight -> silent until 24 h, claim B supersedes late child A', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const D1_KEYS = Object.keys(makeUpdateRecord()).sort();
    const repoA = 'example-owner/source-a';
    const repoB = 'example-owner/source-b';
    const home = await makeHome(root, 'switch-inflight');
    const sd = await writeValidState(home);
    const uFile = updateFileOf(sd);

    // 1. Source A at T0 -> spawns and claims A
    await writeMarketplace(home, { repo: repoA, ref: REF });
    const s1 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 } }));
    assert.equal(s1.code, EXIT.OK);
    assert.equal(s1.fetchCalls.length, 0);
    assert.equal(s1.spawns.length, 1, 'initial status with source A must spawn');

    // 2. Start child A and hold it inside git ls-remote
    let markChildAInGit;
    let releaseChildA;
    const childAInGit = new Promise((r) => { markChildAInGit = r; });
    const childAGate = new Promise((r) => { releaseChildA = r; });
    const lsOutA = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: `v${NEWER_VER}`, tagObjSha: SHA_TAG_1, targetSha: SHA_TIP },
    ]);
    const childAEnv = makeEnv(home, {
      clock: { t: T0 + 1000 },
      execFileHandler: async () => {
        markChildAInGit();
        await childAGate;
        return { stdout: lsOutA, stderr: '' };
      },
    });
    const childAPromise = runInTemp(home, ['update-check'], childAEnv);
    try {
      await childAInGit;

      // 3. Switch marketplace to source B
      await writeMarketplace(home, { repo: repoB, ref: REF });
      const beforeT1 = await fsp.readFile(uFile, 'utf8');

      // 4. Status at T0 + 1 min -> 0 spawns, no notice, file byte-identical
      const s2 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 + MIN } }));
      assert.equal(s2.code, EXIT.OK);
      assert.equal(s2.fetchCalls.length, 0);
      assert.equal(s2.spawns.length, 0, 'status within 24 h after source switch must not spawn');
      assert.deepEqual(s2.err, [], 'status within 24 h after source switch must not emit notice');
      assert.equal(await fsp.readFile(uFile, 'utf8'), beforeT1, 'file must stay byte-identical before 24 h');

      // 5. Status at T0 + 24 h + 1 min -> full D1 claim for B, 1 spawn
      const tDue = T0 + DAY + MIN;
      const s3 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: tDue } }));
      assert.equal(s3.code, EXIT.OK);
      assert.equal(s3.fetchCalls.length, 0);
      assert.equal(s3.spawns.length, 1, 'status at 24 h + 1 min must spawn for source B');
      assert.deepEqual(s3.err, []);
      const claimB = await readJson(uFile);
      assert.deepEqual(Object.keys(claimB).sort(), D1_KEYS);
      assert.deepEqual(claimB, makeUpdateRecord({
        repo: repoB,
        ref: REF,
        claimedAt: new Date(tDue).toISOString(),
      }));

      // 6. Child B completes and writes result for B
      const tDoneB = tDue + MIN;
      const lsOutB = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_OTHER, [
        { name: `v${HIGHER_NEWER_VER}`, tagObjSha: SHA_TAG_2, targetSha: SHA_OTHER },
      ]);
      const childB = await runInTemp(home, ['update-check'], makeEnv(home, {
        clock: { t: tDoneB },
        execFileHandler: async () => ({ stdout: lsOutB, stderr: '' }),
      }));
      assert.equal(childB.code, EXIT.OK);
      assert.deepEqual(childB.out, []);
      assert.deepEqual(childB.err, []);
      const afterB = await fsp.readFile(uFile, 'utf8');
      const savedB = JSON.parse(afterB);
      assert.equal(savedB.repo, repoB);
      assert.equal(savedB.latest, SHA_OTHER);
      assert.equal(savedB.latestVersion, `v${HIGHER_NEWER_VER}`);

      // 7. Release child A -> superseded claim, writes nothing, file byte-identical to after B
      releaseChildA();
      const resA = await childAPromise;
      assert.equal(resA.code, EXIT.OK);
      assert.deepEqual(resA.out, []);
      assert.deepEqual(resA.err, []);
      assert.equal(await fsp.readFile(uFile, 'utf8'), afterB, 'late child A must not overwrite superseded claim B');

      // 8. Status right after -> 0 spawns
      const s4 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: tDoneB } }));
      assert.equal(s4.code, EXIT.OK);
      assert.equal(s4.fetchCalls.length, 0);
      assert.equal(s4.spawns.length, 0, 'status right after B completed must not spawn');
    } finally {
      releaseChildA();
      await childAPromise.catch(() => {});
    }
  });
});

// ---------- U3 ----------

test('update check U3: non-trigger commands and flags (--json, --dry, status <target>, tick, send, receive, failing start) -> no spawn, no notice, no file (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const mainId = uid(1);
    const targetId = uid(2);
    const routes = makeSessionRoutes([
      { id: mainId, title: 'MainWs', computerId: COMP_MAIN },
      { id: targetId, title: 'TargetWs', computerId: COMP_MAIN },
    ]);
    const msgFile = path.join(root, 'incoming.txt');
    const sendFile = path.join(root, 'send.txt');
    const built = buildMessage({
      typ: 'MSG', eventId: uid(50), from: '-', target: mainId, name: 'Peer', text: 'hello peer',
    });
    await fsp.writeFile(msgFile, built.body, 'utf8');
    await fsp.writeFile(sendFile, 'hello\n', 'utf8');

    const commands = [
      { label: 'status-json', argv: ['status', '--json'], expectZeroFetch: true },
      { label: 'status-dry', argv: ['status', '--dry'], expectZeroFetch: true },
      { label: 'start-json', argv: ['start', '--json'], env: { FACTORY_SESSION_ID: mainId }, routes, expectZeroFetch: false },
      { label: 'start-dry', argv: ['start', '--dry'], env: { FACTORY_SESSION_ID: mainId }, routes, expectZeroFetch: false },
      { label: 'start-fail', argv: ['start'], env: {}, expectCode: EXIT.REJECTED, expectZeroFetch: true },
      { label: 'status-target', argv: ['status', targetId], routes, expectZeroFetch: false },
      { label: 'tick', argv: ['tick'], expectZeroFetch: true },
      { label: 'send', argv: ['send', targetId, '--file', sendFile], routes, expectCode: EXIT.PENDING, expectZeroFetch: false },
      { label: 'receive', argv: ['receive', '--file', msgFile], env: { FACTORY_SESSION_ID: mainId }, expectZeroFetch: true },
    ];

    for (const c of commands) {
      let baseFetch = null;
      if (!c.expectZeroFetch) {
        const hb = await makeHome(root, `u3-base-${c.label}`);
        await writeValidState(hb);
        await writeMarketplace(hb);
        const eb = makeEnv(hb, { routes: c.routes ?? {}, env: c.env ?? {}, withUpdateCheck: false });
        const rb = await runInTemp(hb, c.argv, eb);
        if (c.expectCode !== undefined) assert.equal(rb.code, c.expectCode, `${c.label} base exit`);
        else assert.equal(rb.code, EXIT.OK, `${c.label} base exit: ${JSON.stringify(rb.err)}`);
        baseFetch = fetchTrace(rb.fetchCalls);
      }

      // Phase 1: missing update-check file (would trigger check on eligible commands)
      const h1 = await makeHome(root, `u3-due-${c.label}`);
      const sd1 = await writeValidState(h1);
      await writeMarketplace(h1);
      const e1 = makeEnv(h1, { routes: c.routes ?? {}, env: c.env ?? {} });
      const r1 = await runInTemp(h1, c.argv, e1);
      if (c.expectCode !== undefined) assert.equal(r1.code, c.expectCode, `${c.label} phase 1 exit`);
      else assert.equal(r1.code, EXIT.OK, `${c.label} phase 1 exit: ${JSON.stringify(r1.err)}`);
      if (c.expectZeroFetch) assert.equal(r1.fetchCalls.length, 0, `${c.label} phase 1 unexpected fetch`);
      else assert.deepStrictEqual(fetchTrace(r1.fetchCalls), baseFetch, `${c.label} phase 1 fetch trace mismatch`);
      assert.equal(r1.spawns.length, 0, `${c.label} must not spawn`);
      assert.equal(fs.existsSync(updateFileOf(sd1)), false, `${c.label} must not create update-check file`);
      assert.equal(fs.existsSync(lockFileOf(sd1)), false, `${c.label} must not create lock file`);
      assert.equal([...r1.out, ...r1.err].some((l) => l.includes('update available:')), false, `${c.label} emitted notice`);

      // Phase 2: pre-seeded newer version (would emit notice on eligible commands)
      const h2 = await makeHome(root, `u3-notice-${c.label}`);
      const sd2 = await writeValidState(h2);
      await writeMarketplace(h2);
      const seeded = makeUpdateRecord({
        claimedAt: new Date(T0).toISOString(),
        checkedAt: new Date(T0).toISOString(),
        latest: SHA_TIP,
        latestVersion: `v${NEWER_VER}`,
        shownAt: null,
      });
      await writeJson(updateFileOf(sd2), seeded);
      const e2 = makeEnv(h2, { routes: c.routes ?? {}, env: c.env ?? {} });
      const r2 = await runInTemp(h2, c.argv, e2);
      if (c.expectCode !== undefined) assert.equal(r2.code, c.expectCode, `${c.label} phase 2 exit`);
      else assert.equal(r2.code, EXIT.OK, `${c.label} phase 2 exit: ${JSON.stringify(r2.err)}`);
      if (c.expectZeroFetch) assert.equal(r2.fetchCalls.length, 0, `${c.label} phase 2 unexpected fetch`);
      else assert.deepStrictEqual(fetchTrace(r2.fetchCalls), baseFetch, `${c.label} phase 2 fetch trace mismatch`);
      assert.equal(r2.spawns.length, 0, `${c.label} phase 2 must not spawn`);
      assert.equal([...r2.out, ...r2.err].some((l) => l.includes('update available:')), false, `${c.label} must not show notice`);
      assert.deepEqual(await readJson(updateFileOf(sd2)), seeded, `${c.label} must not modify update-check file`);
    }
  });
});

// ---------- U4 ----------

test('update check U4a: WSR_UPDATE_CHECK=off/0/FALSE/No -> no lock, no read, no file, no spawn, no notice (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    for (const val of ['off', '0', 'FALSE', 'No']) {
      // Missing file case
      const h1 = await makeHome(root, `u4a-due-${val}`);
      const sd1 = await writeValidState(h1);
      await writeMarketplace(h1);
      let lockTouched = 0;
      const lockBase = path.basename(lockFileOf(sd1));
      const e1 = makeEnv(h1, {
        env: { WSR_UPDATE_CHECK: val },
        onFsOp: (entry) => { if (isLockCreateOp(entry, lockBase)) lockTouched += 1; },
      });
      const r1 = await runInTemp(h1, ['status'], e1);
      assert.equal(r1.code, EXIT.OK);
      assert.equal(r1.fetchCalls.length, 0);
      assert.equal(r1.spawns.length, 0, `WSR_UPDATE_CHECK=${val} must not spawn`);
      assert.equal(lockTouched, 0, `WSR_UPDATE_CHECK=${val} must not take lock`);
      assert.equal(fs.existsSync(updateFileOf(sd1)), false);
      assert.deepEqual(r1.err, []);

      // Seeded newer version case
      const h2 = await makeHome(root, `u4a-notice-${val}`);
      const sd2 = await writeValidState(h2);
      await writeMarketplace(h2);
      const uFile = updateFileOf(sd2);
      const uBase = path.basename(uFile);
      const seeded = makeUpdateRecord({
        claimedAt: new Date(T0).toISOString(),
        checkedAt: new Date(T0).toISOString(),
        latest: SHA_TIP,
        latestVersion: `v${NEWER_VER}`,
        shownAt: null,
      });
      await writeJson(uFile, seeded);
      let readUpdateFile = 0;
      let lockTouched2 = 0;
      const e2 = makeEnv(h2, {
        env: { WSR_UPDATE_CHECK: val },
        onFsOp: (entry) => {
          if (isLockCreateOp(entry, lockBase)) lockTouched2 += 1;
          if (entry.op === 'readFile' && path.basename(String(entry.args[0])) === uBase) readUpdateFile += 1;
        },
      });
      const r2 = await runInTemp(h2, ['status'], e2);
      assert.equal(r2.code, EXIT.OK);
      assert.equal(r2.fetchCalls.length, 0);
      assert.equal(r2.spawns.length, 0);
      assert.equal(lockTouched2, 0, `WSR_UPDATE_CHECK=${val} must not touch lock`);
      assert.equal(readUpdateFile, 0, `WSR_UPDATE_CHECK=${val} must not read update-check file`);
      assert.deepEqual(r2.err, []);
      assert.deepEqual(await readJson(uFile), seeded);
    }
  });
});

test('update check U4b: wsr_update_check=off (lowercase env name on win32) -> disabled (control)', {
  timeout: CASE_MS,
  skip: !IS_WIN && 'lowercase env var name check is win32-specific (R5)',
}, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'u4b');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    const seeded = makeUpdateRecord({
      claimedAt: null,
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    });
    await writeJson(uFile, seeded);
    const lockBase = path.basename(lockFileOf(sd));
    let lockTouched = 0;
    const envObj = makeEnv(home, {
      env: { wsr_update_check: 'off' },
      onFsOp: (entry) => { if (isLockCreateOp(entry, lockBase)) lockTouched += 1; },
    });
    const res = await runInTemp(home, ['status'], envObj);
    assert.equal(res.code, EXIT.OK);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 0);
    assert.equal(lockTouched, 0);
    assert.deepEqual(res.err, []);
    assert.deepEqual(await readJson(uFile), seeded);
  });
});

test('update check U4c: uninstalled.json in state dir does not suppress check or notice', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const h1 = await makeHome(root, 'u4c-check');
    const sd1 = await writeValidState(h1);
    await writeMarketplace(h1);
    await writeJson(path.join(sd1, UNINSTALL_MARK), { mark: 'test-mark-1' });
    const e1 = makeEnv(h1);
    const r1 = await runInTemp(h1, ['status'], e1);
    assert.equal(r1.code, EXIT.OK);
    assert.equal(r1.fetchCalls.length, 0);
    assert.equal(r1.spawns.length, 1, 'uninstalled.json must not suppress update check spawn');
    assert.equal((await readJson(updateFileOf(sd1))).claimedAt, new Date(T0).toISOString());

    const h2 = await makeHome(root, 'u4c-notice');
    const sd2 = await writeValidState(h2);
    await writeMarketplace(h2);
    await writeJson(path.join(sd2, UNINSTALL_MARK), { mark: 'test-mark-2' });
    await writeJson(updateFileOf(sd2), makeUpdateRecord({
      claimedAt: new Date(T0).toISOString(),
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));
    const e2 = makeEnv(h2);
    const r2 = await runInTemp(h2, ['status'], e2);
    assert.equal(r2.code, EXIT.OK);
    assert.equal(r2.fetchCalls.length, 0);
    assert.deepEqual(r2.err, [expectedNotice(NEWER_VER)], 'uninstalled.json must not suppress update notice');
  });
});

// ---------- U5 ----------

test('update check U5a: spawn throws synchronously or emits error -> stdout, stderr and exit unchanged', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    await writeValidState(baseHome);
    await writeMarketplace(baseHome);
    const base = await runInTemp(baseHome, ['status'], makeEnv(baseHome, { withUpdateCheck: false }));

    const hThrow = await makeHome(root, 'throw');
    await writeValidState(hThrow);
    await writeMarketplace(hThrow);
    const eThrow = makeEnv(hThrow, { spawnOpts: { throwError: errnoError('EACCES', 'spawn failed') } });
    const rThrow = await runInTemp(hThrow, ['status'], eThrow);
    assert.equal(rThrow.fetchCalls.length, 0);
    assert.equal(rThrow.spawns.length, 1, 'spawn must have been attempted');
    assert.equal(rThrow.code, base.code);
    assert.deepEqual(rThrow.out, base.out);
    assert.deepEqual(rThrow.err, base.err);

    const hEmit = await makeHome(root, 'emit');
    await writeValidState(hEmit);
    await writeMarketplace(hEmit);
    const eEmit = makeEnv(hEmit, { spawnOpts: { emitError: errnoError('ENOENT', 'no node') } });
    const rEmit = await runInTemp(hEmit, ['status'], eEmit);
    await sleep(20);
    assert.equal(rEmit.fetchCalls.length, 0);
    assert.equal(rEmit.spawns.length, 1, 'spawn must have been attempted');
    assert.equal(rEmit.code, base.code);
    assert.deepEqual(rEmit.out, base.out);
    assert.deepEqual(rEmit.err, base.err);
  });
});

test('update check U5b: spawn env equals input env minus FACTORY_API_KEY case variants', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'env-strip');
    await writeValidState(home);
    await writeMarketplace(home);
    const syntheticInput = {
      PATH: '/synthetic/bin',
      Path: '/synthetic/alt-bin',
      NODE_OPTIONS: '--max-old-space-size=256',
      WSR_TEST_KEEP: 'ok',
      FACTORY_API_KEY: FAKE_KEY,
      factory_api_key: 'lower-fake-key',
      Factory_Api_Key: 'mixed-fake-key',
    };
    const expectedEnv = {
      PATH: '/synthetic/bin',
      Path: '/synthetic/alt-bin',
      NODE_OPTIONS: '--max-old-space-size=256',
      WSR_TEST_KEEP: 'ok',
    };
    const envObj = makeEnv(home, { replaceEnv: true, env: syntheticInput });
    const res = await runInTemp(home, ['status'], envObj);
    assert.equal(res.code, EXIT.OK);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 1);
    assert.deepStrictEqual(res.spawns[0].opts?.env, expectedEnv, 'spawn env must equal input minus FACTORY_API_KEY variants');
  });
});

// ---------- U6 ----------

test('update check U6a: fresh lock present -> foreground does not wait, no spawn, no notice, file unchanged', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    await writeValidState(baseHome);
    await writeMarketplace(baseHome);
    const base = await runInTemp(baseHome, ['status'], makeEnv(baseHome, { withUpdateCheck: false }));

    const home = await makeHome(root, 'locked');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    const lockFile = lockFileOf(sd);
    const seeded = makeUpdateRecord({
      claimedAt: null,
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    });
    await writeJson(uFile, seeded);
    const beforeRaw = await fsp.readFile(uFile, 'utf8');
    await fsp.writeFile(lockFile, 'held\n', 'utf8');
    await fsp.utimes(lockFile, new Date(T0), new Date(T0));

    const lockBase = path.basename(lockFile);
    let lockAttempts = 0;
    const envObj = makeEnv(home, {
      clock: { t: T0 },
      onFsOp: (entry) => { if (isLockCreateOp(entry, lockBase)) lockAttempts += 1; },
    });

    const res = await runRecordingWaits(home, ['status'], envObj);

    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out);
    assert.deepEqual(res.err, base.err);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 0, 'fresh lock must prevent spawn');
    assert.equal(lockAttempts, 1, 'foreground must attempt lock exactly once without waiting');
    assert.deepEqual(res.waits, [], 'foreground must not wait on lock');
    assert.equal(fs.existsSync(lockFile), true, 'fresh lock must remain untouched');
    assert.equal(await fsp.readFile(uFile, 'utf8'), beforeRaw, 'update-check file must remain unchanged');
  });
});

test('update check U6b: two parallel runCli calls on real temp FS -> exactly one spawn in total', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'parallel');
    const sd = await writeValidState(home);
    await writeMarketplace(home);

    const e1 = makeEnv(home, { clock: { t: T0 } });
    const e2 = makeEnv(home, { clock: { t: T0 } });
    const [r1, r2] = await Promise.all([
      runInTemp(home, ['status'], e1),
      runInTemp(home, ['status'], e2),
    ]);

    assert.equal(r1.code, EXIT.OK);
    assert.equal(r2.code, EXIT.OK);
    assert.equal(r1.fetchCalls.length, 0);
    assert.equal(r2.fetchCalls.length, 0);
    assert.deepEqual(r1.err, []);
    assert.deepEqual(r2.err, []);
    assert.equal(r1.spawns.length + r2.spawns.length, 1, 'two parallel status calls must spawn exactly once in total');
    assert.equal(fs.existsSync(lockFileOf(sd)), false, 'lock must be removed after parallel calls');
    assert.equal((await readJson(updateFileOf(sd))).claimedAt, new Date(T0).toISOString());
  });
});

test('update check U6c: stale lock (mtime 11 min ago) -> removed without spawning, next call spawns once', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'stale');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const lockFile = lockFileOf(sd);
    await fsp.writeFile(lockFile, 'stale\n', 'utf8');
    const staleDate = new Date(T0 - 11 * MIN);
    await fsp.utimes(lockFile, staleDate, staleDate);

    const e1 = makeEnv(home, { clock: { t: T0 } });
    const r1 = await runInTemp(home, ['status'], e1);
    assert.equal(r1.code, EXIT.OK);
    assert.equal(r1.fetchCalls.length, 0);
    assert.deepEqual(r1.err, []);
    assert.equal(r1.spawns.length, 0, 'stale-lock cleanup call must not spawn');
    assert.equal(fs.existsSync(lockFile), false, 'stale lock must be deleted on first call');

    const e2 = makeEnv(home, { clock: { t: T0 } });
    const r2 = await runInTemp(home, ['status'], e2);
    assert.equal(r2.code, EXIT.OK);
    assert.equal(r2.fetchCalls.length, 0);
    assert.equal(r2.spawns.length, 1, 'next call after stale lock removal must spawn once');
    assert.equal((await readJson(updateFileOf(sd))).claimedAt, new Date(T0).toISOString());
    assert.equal(fs.existsSync(lockFile), false);
  });
});

test('update check U6d: lock unlink EBUSY in foreground with notice and check due -> silent, no notice, no spawn, stdout/exit unchanged', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    await writeValidState(baseHome);
    await writeMarketplace(baseHome);
    const base = await runInTemp(baseHome, ['status'], makeEnv(baseHome, { withUpdateCheck: false }));

    const home = await makeHome(root, 'unlink-ebusy');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    const lockBase = path.basename(lockFileOf(sd));
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: null,
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));

    let unlinkAttempts = 0;
    const blockLockRemove = (real, p, ...rest) => {
      if (path.basename(String(p)) === lockBase) {
        unlinkAttempts += 1;
        return Promise.reject(errnoError('EBUSY', 'lock unlink busy'));
      }
      return real(p, ...rest);
    };
    const envObj = makeEnv(home, {
      clock: { t: T0 },
      fsOverrides: { unlink: blockLockRemove, rm: blockLockRemove },
    });
    const res = await runInTemp(home, ['status'], envObj);

    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out);
    assert.deepEqual(res.err, base.err, 'lock release error must suppress notice');
    assert.equal(res.spawns.length, 0, 'lock release error must suppress spawn');
    assert.equal(res.fetchCalls.length, 0);
    assert.ok(unlinkAttempts >= 1, 'foreground must have attempted to remove the lock');

    // Child lock unlink EBUSY still exits 0 silently
    const childHome = await makeHome(root, 'child-unlink-ebusy');
    const childSd = await writeValidState(childHome);
    await writeMarketplace(childHome);
    const childLockBase = path.basename(lockFileOf(childSd));
    let childUnlinkAttempts = 0;
    const blockChildRemove = (real, p, ...rest) => {
      if (path.basename(String(p)) === childLockBase) {
        childUnlinkAttempts += 1;
        return Promise.reject(errnoError('EBUSY', 'child lock unlink busy'));
      }
      return real(p, ...rest);
    };
    const lsOut = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: `v${NEWER_VER}`, targetSha: SHA_TIP, lightweight: true },
    ]);
    const cRes = await runInTemp(childHome, ['update-check'], makeEnv(childHome, {
      clock: { t: T0 },
      fsOverrides: { unlink: blockChildRemove, rm: blockChildRemove },
      execFileHandler: async () => ({ stdout: lsOut, stderr: '' }),
    }));
    assert.equal(cRes.code, EXIT.OK);
    assert.deepEqual(cRes.out, []);
    assert.deepEqual(cRes.err, []);
    assert.ok(childUnlinkAttempts >= 1, 'child must have attempted to remove the lock');
  });
});

// ---------- U7 ----------

test('update check U7a: rename EBUSY when check is due -> single rename attempt, no wait, silent, no spawn (win32 retry check active on Windows)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    await writeValidState(baseHome);
    await writeMarketplace(baseHome);
    const base = await runInTemp(baseHome, ['status'], makeEnv(baseHome, { withUpdateCheck: false }));

    const home = await makeHome(root, 'ebusy-rename');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uBase = path.basename(updateFileOf(sd));
    let renameAttempts = 0;

    const envObj = makeEnv(home, {
      fsOverrides: {
        rename: async (real, src, dst) => {
          if (path.basename(String(dst)) === uBase) {
            renameAttempts += 1;
            throw errnoError('EBUSY', 'file busy');
          }
          return real(src, dst);
        },
      },
    });

    const res = await runRecordingWaits(home, ['status'], envObj);

    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out);
    assert.deepEqual(res.err, base.err);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 0, 'failed claim write must not spawn');
    assert.equal(renameAttempts, 1, 'must try rename exactly once without retrying');
    assert.deepEqual(res.waits, [], 'rename EBUSY must not wait');
    assert.equal(fs.existsSync(lockFileOf(sd)), false, 'lock must be released after write error');
    const leftover = (await fsp.readdir(sd)).filter((n) => n.includes('update-check') && n.endsWith('.tmp'));
    assert.deepEqual(leftover, [], `temp file left behind: ${JSON.stringify(leftover)}`);
  });
});

test('update check U7b: readFile EBUSY on update-check file -> silent, no spawn, no notice, no wait', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    await writeValidState(baseHome);
    await writeMarketplace(baseHome);
    const base = await runInTemp(baseHome, ['status'], makeEnv(baseHome, { withUpdateCheck: false }));

    const home = await makeHome(root, 'ebusy-read');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    const uBase = path.basename(uFile);
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: null,
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));

    let readAttempts = 0;
    const envObj = makeEnv(home, {
      fsOverrides: {
        readFile: async (real, p, ...rest) => {
          if (path.basename(String(p)) === uBase) {
            readAttempts += 1;
            throw errnoError('EBUSY', 'read busy');
          }
          return real(p, ...rest);
        },
      },
    });

    const res = await runRecordingWaits(home, ['status'], envObj);

    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out);
    assert.deepEqual(res.err, base.err);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 0);
    assert.ok(readAttempts >= 1, 'expected readFile attempt on update-check file');
    assert.deepEqual(res.waits, [], 'readFile EBUSY must not wait');
    assert.equal(fs.existsSync(lockFileOf(sd)), false, 'lock must be released after read error');
  });
});

test('update check U7c: notice due and rename EBUSY -> single rename attempt, no notice emitted, no wait (win32 retry check active on Windows)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    await writeValidState(baseHome);
    await writeMarketplace(baseHome);
    const base = await runInTemp(baseHome, ['status'], makeEnv(baseHome, { withUpdateCheck: false }));

    const home = await makeHome(root, 'ebusy-notice');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    const uBase = path.basename(uFile);
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: new Date(T0).toISOString(),
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));

    let renameAttempts = 0;
    const envObj = makeEnv(home, {
      fsOverrides: {
        rename: async (real, src, dst) => {
          if (path.basename(String(dst)) === uBase) {
            renameAttempts += 1;
            throw errnoError('EBUSY', 'notice rename busy');
          }
          return real(src, dst);
        },
      },
    });

    const res = await runRecordingWaits(home, ['status'], envObj);

    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out);
    assert.deepEqual(res.err, base.err, 'notice must not appear when writing shownAt fails');
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 0);
    assert.equal(renameAttempts, 1, 'must try rename exactly once without retrying');
    assert.deepEqual(res.waits, [], 'notice rename EBUSY must not wait');
    assert.equal(fs.existsSync(lockFileOf(sd)), false);
  });
});

// ---------- U8 ----------

test('update check U8a: update-check with annotated tag -> exact git ls-remote args/opts/env, writes D1 result, preserves claimedAt/shownAt, silent exit 0', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'u8a');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const claimedIso = new Date(T0 - 5 * MIN).toISOString();
    const shownIso = new Date(T0 - 2 * HOUR).toISOString();
    const uFile = updateFileOf(sd);
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: claimedIso,
      shownAt: shownIso,
    }));

    const lsOut = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: `v${NEWER_VER}`, tagObjSha: SHA_TAG_1, targetSha: SHA_TIP },
    ]);
    const syntheticInput = {
      PATH: '/synthetic/bin',
      Path: '/synthetic/alt-bin',
      NODE_OPTIONS: '--max-old-space-size=256',
      WSR_KEEP: '1',
      FACTORY_API_KEY: FAKE_KEY,
      factory_api_key: 'lower-secret',
    };
    const expectedGitEnv = {
      PATH: '/synthetic/bin',
      Path: '/synthetic/alt-bin',
      NODE_OPTIONS: '--max-old-space-size=256',
      WSR_KEEP: '1',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
    };
    const envObj = makeEnv(home, {
      clock: { t: T0 },
      replaceEnv: true,
      env: syntheticInput,
      execFileHandler: async () => ({ stdout: lsOut, stderr: '' }),
    });

    const res = await runInTemp(home, ['update-check'], envObj);
    assert.equal(res.code, EXIT.OK);
    assert.deepEqual(res.out, []);
    assert.deepEqual(res.err, []);
    assert.equal(res.fetchCalls.length, 0);

    assert.equal(res.execCalls.length, 1);
    const [call] = res.execCalls;
    assert.equal(call.cmd, 'git');
    assert.deepEqual(call.args, [
      '-c', 'credential.interactive=false', 'ls-remote', '--',
      REPO_URL, `refs/heads/${REF}`, 'refs/tags/v*',
    ]);
    assert.equal(call.opts.timeout, 10000);
    assert.equal(call.opts.maxBuffer, 1024 * 1024);
    assert.equal(call.opts.windowsHide, true);
    assert.notEqual(call.opts.shell, true);
    assert.deepStrictEqual(
      call.opts.env,
      expectedGitEnv,
      'execFile env must equal input minus FACTORY_API_KEY variants plus GIT_TERMINAL_PROMPT=0 and GCM_INTERACTIVE=never',
    );

    const saved = await readJson(uFile);
    assert.deepEqual(saved, {
      v: 1,
      marketplace: MARKETPLACE,
      repo: REPO,
      ref: REF,
      claimedAt: claimedIso,
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: shownIso,
    });
    assert.equal(fs.existsSync(lockFileOf(sd)), false);
  });
});

test('update check U8b: update-check handles lightweight tags, highest matching SemVer tag, omitted ref (HEAD), and untagged tip', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    // 1. Lightweight tag
    const h1 = await makeHome(root, 'lightweight');
    const sd1 = await writeValidState(h1);
    await writeMarketplace(h1);
    const r1 = await runInTemp(h1, ['update-check'], makeEnv(h1, {
      execFileHandler: async () => ({
        stdout: lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
          { name: `v${NEWER_VER}`, targetSha: SHA_TIP, lightweight: true },
        ]),
        stderr: '',
      }),
    }));
    assert.equal(r1.code, EXIT.OK);
    assert.deepEqual(r1.out, []);
    assert.deepEqual(r1.err, []);
    assert.equal(r1.fetchCalls.length, 0);
    assert.equal((await readJson(updateFileOf(sd1))).latestVersion, `v${NEWER_VER}`);

    // 2. Two matching tags -> highest wins; suffixed tag and tag on other commit ignored
    const h2 = await makeHome(root, 'multi-tag');
    const sd2 = await writeValidState(h2);
    await writeMarketplace(h2);
    const r2 = await runInTemp(h2, ['update-check'], makeEnv(h2, {
      execFileHandler: async () => ({
        stdout: lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
          { name: `v${NEWER_VER}`, tagObjSha: SHA_TAG_1, targetSha: SHA_TIP },
          { name: `v${HIGHER_NEWER_VER}`, tagObjSha: SHA_TAG_2, targetSha: SHA_TIP },
          { name: 'v99.0.0-rc1', targetSha: SHA_TIP, lightweight: true },
          { name: 'v99.0.0', targetSha: SHA_OTHER, lightweight: true },
        ]),
        stderr: '',
      }),
    }));
    assert.equal(r2.code, EXIT.OK);
    assert.equal((await readJson(updateFileOf(sd2))).latestVersion, `v${HIGHER_NEWER_VER}`);

    // 3. Omitted ref -> HEAD
    const h3 = await makeHome(root, 'head-ref');
    const sd3 = await writeValidState(h3);
    await writeMarketplace(h3, { includeRef: false });
    const r3 = await runInTemp(h3, ['update-check'], makeEnv(h3, {
      execFileHandler: async () => ({
        stdout: lsRemoteAnnotated('HEAD', SHA_TIP, [
          { name: `v${NEWER_VER}`, targetSha: SHA_TIP, lightweight: true },
        ]),
        stderr: '',
      }),
    }));
    assert.equal(r3.code, EXIT.OK);
    assert.equal(r3.execCalls.length, 1);
    assert.equal(r3.execCalls[0].args[5], 'HEAD');
    const saved3 = await readJson(updateFileOf(sd3));
    assert.equal(saved3.ref, null);
    assert.equal(saved3.latest, SHA_TIP);
    assert.equal(saved3.latestVersion, `v${NEWER_VER}`);

    // 4. Tip without matching version tag -> latest set, latestVersion null
    const h4 = await makeHome(root, 'untagged');
    const sd4 = await writeValidState(h4);
    await writeMarketplace(h4);
    const r4 = await runInTemp(h4, ['update-check'], makeEnv(h4, {
      execFileHandler: async () => ({
        stdout: lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
          { name: `v${NEWER_VER}`, targetSha: SHA_OTHER, lightweight: true },
        ]),
        stderr: '',
      }),
    }));
    assert.equal(r4.code, EXIT.OK);
    const saved4 = await readJson(updateFileOf(sd4));
    assert.equal(saved4.latest, SHA_TIP);
    assert.equal(saved4.latestVersion, null);
  });
});

test('update check U8c: child lock retry -> retries after 100 ms, re-reads updated shownAt on second attempt with one rename; gives up after 2 s EEXIST', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const lsOut = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: `v${NEWER_VER}`, tagObjSha: SHA_TAG_1, targetSha: SHA_TIP },
    ]);

    // Case 1: first open('wx') fails EEXIST, shownAt changes before second attempt, second succeeds after 100 ms
    const h1 = await makeHome(root, 'retry-succeed');
    const sd1 = await writeValidState(h1);
    await writeMarketplace(h1);
    const uFile1 = updateFileOf(sd1);
    const uBase1 = path.basename(uFile1);
    const lockBase1 = path.basename(lockFileOf(sd1));
    const claimedIso = new Date(T0 - 5 * MIN).toISOString();
    const updatedShownIso = new Date(T0 + 50).toISOString();
    await writeJson(uFile1, makeUpdateRecord({ claimedAt: claimedIso, shownAt: null }));

    const clk1 = { t: T0 };
    let lockOpens1 = 0;
    let renameCount1 = 0;
    const e1 = makeEnv(h1, {
      clock: clk1,
      execFileHandler: async () => ({ stdout: lsOut, stderr: '' }),
      fsOverrides: {
        open: async (real, p, ...rest) => {
          if (path.basename(String(p)) === lockBase1) {
            lockOpens1 += 1;
            if (lockOpens1 === 1) {
              await writeJson(uFile1, makeUpdateRecord({ claimedAt: claimedIso, shownAt: updatedShownIso }));
              throw errnoError('EEXIST', 'lock held');
            }
          }
          return real(p, ...rest);
        },
        rename: async (real, src, dst) => {
          if (path.basename(String(dst)) === uBase1) renameCount1 += 1;
          return real(src, dst);
        },
      },
    });
    const r1 = await runInTemp(h1, ['update-check'], e1);
    assert.equal(r1.code, EXIT.OK);
    assert.deepEqual(r1.out, []);
    assert.deepEqual(r1.err, []);
    assert.equal(r1.fetchCalls.length, 0);
    assert.equal(lockOpens1, 2, 'expected two lock attempts');
    assert.deepEqual(r1.sleeps, [100], 'expected one 100 ms wait between lock attempts');
    assert.equal(clk1.t - T0, 100, 'fake clock must advance by 100 ms');
    assert.equal(renameCount1, 1, 'expected exactly one rename');
    const saved1 = await readJson(uFile1);
    assert.equal(saved1.shownAt, updatedShownIso, 'record must use shownAt from re-read on second attempt');
    assert.equal(saved1.claimedAt, claimedIso);
    assert.equal(saved1.latest, SHA_TIP);
    assert.equal(saved1.latestVersion, `v${NEWER_VER}`);
    assert.equal(fs.existsSync(lockFileOf(sd1)), false);

    // Case 2: EEXIST for the whole 2 s -> gives up silently, file byte-identical
    const h2 = await makeHome(root, 'retry-giveup');
    const sd2 = await writeValidState(h2);
    await writeMarketplace(h2);
    const uFile2 = updateFileOf(sd2);
    const uBase2 = path.basename(uFile2);
    const lockBase2 = path.basename(lockFileOf(sd2));
    await writeJson(uFile2, makeUpdateRecord({ claimedAt: claimedIso, shownAt: null }));
    const beforeRaw2 = await fsp.readFile(uFile2, 'utf8');

    const clk2 = { t: T0 };
    let renameCount2 = 0;
    const e2 = makeEnv(h2, {
      clock: clk2,
      execFileHandler: async () => ({ stdout: lsOut, stderr: '' }),
      fsOverrides: {
        open: async (real, p, ...rest) => {
          if (path.basename(String(p)) === lockBase2) throw errnoError('EEXIST', 'lock held');
          return real(p, ...rest);
        },
        rename: async (real, src, dst) => {
          if (path.basename(String(dst)) === uBase2) renameCount2 += 1;
          return real(src, dst);
        },
      },
    });
    const r2 = await runInTemp(h2, ['update-check'], e2);
    assert.equal(r2.code, EXIT.OK);
    assert.deepEqual(r2.out, []);
    assert.deepEqual(r2.err, []);
    assert.equal(r2.fetchCalls.length, 0);
    assert.ok(r2.sleeps.length > 0 && r2.sleeps.every((ms) => ms === 100), `expected 100 ms sleep steps, got ${JSON.stringify(r2.sleeps)}`);
    const waited = r2.sleeps.reduce((a, b) => a + b, 0);
    assert.equal(waited, 2000, `expected 2000 ms total wait before giving up, got ${waited}`);
    assert.equal(renameCount2, 0, 'must not write when lock was never acquired');
    assert.equal(await fsp.readFile(uFile2, 'utf8'), beforeRaw2, 'file must stay byte-identical when child gives up');
  });
});

// ---------- U9 ----------

test('update check U9a: update-check with invalid root, marketplace name, or marketplace source -> silent exit 0, no execFile, existing file byte-identical', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const cases = [
      { label: 'root-non-hex', pluginRootOpts: { commitFolder: 'workstream-router' }, mp: {}, isRootOrName: true },
      { label: 'root-too-short', pluginRootOpts: { commitFolder: 'abcdef' }, mp: {}, isRootOrName: true },
      { label: 'root-too-long', pluginRootOpts: { commitFolder: 'a'.repeat(41) }, mp: {}, isRootOrName: true },
      { label: 'mp-no-hex-suffix', pluginRootOpts: { marketplaceFolder: MARKETPLACE }, mp: {}, isRootOrName: true },
      { label: 'mp-bad-chars', pluginRootOpts: { marketplaceFolder: `bad$name-${HEX12}` }, mp: {}, isRootOrName: true },
      { label: 'mp-none', mp: null },
      { label: 'mp-two-matches', twoMatches: true },
      { label: 'mp-broken-json', mp: { rawText: '{ broken json' } },
      { label: 'source-not-github', mp: { source: 'local' } },
      { label: 'repo-semicolon', mp: { repo: 'example-owner/bad;id' } },
      { label: 'repo-space', mp: { repo: 'example-owner/bad repo' } },
      { label: 'ref-dotdot', mp: { ref: 'a/../b' } },
      { label: 'ref-leading-dash', mp: { ref: '-release' } },
    ];

    for (const c of cases) {
      const home = await makeHome(root, c.label);
      const sd = await writeValidState(home);
      if (c.twoMatches) {
        await writeMarketplace(home, { filename: 'one.json' });
        await writeMarketplace(home, { filename: 'two.json' });
      } else if (c.mp !== null) {
        await writeMarketplace(home, c.mp);
      }

      let beforeRaw = null;
      const uFile = updateFileOf(sd);
      if (!c.isRootOrName) {
        await writeJson(uFile, makeUpdateRecord({
          claimedAt: new Date(T0 - MIN).toISOString(),
          checkedAt: new Date(T0 - 2 * MIN).toISOString(),
          latest: SHA_TIP,
          latestVersion: `v${NEWER_VER}`,
          shownAt: null,
        }));
        beforeRaw = await fsp.readFile(uFile, 'utf8');
      }

      const pRoot = pluginRootFor(home, c.pluginRootOpts ?? {});
      const envObj = makeEnv(home, {
        pluginRoot: pRoot,
        wsrPath: path.join(pRoot, 'bin', 'wsr.mjs'),
        execFileHandler: async () => { throw new Error(`${c.label} must not invoke execFile`); },
      });
      const res = await runInTemp(home, ['update-check'], envObj);
      assert.equal(res.code, EXIT.OK, `${c.label}: expected exit 0`);
      assert.deepEqual(res.out, [], `${c.label}: expected no stdout`);
      assert.deepEqual(res.err, [], `${c.label}: expected no stderr`);
      assert.equal(res.fetchCalls.length, 0);
      assert.equal(res.execCalls.length, 0, `${c.label}: must not call execFile`);

      if (c.isRootOrName) {
        const ucFiles = (await fsp.readdir(sd)).filter((n) => n.startsWith('update-check.'));
        assert.deepEqual(ucFiles, [], `${c.label}: must not write any update-check file`);
      } else {
        assert.equal(await fsp.readFile(uFile, 'utf8'), beforeRaw, `${c.label}: existing file must stay byte-identical`);
        assert.equal(fs.existsSync(lockFileOf(sd)), false, `${c.label}: must not leave lock file`);
      }
    }
  });
});

test('update check U9b: update-check with execFile errors (ENOENT, timeout, exit 128, garbage stdout) -> silent exit 0, latest: null', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const cases = [
      ['enoent', async () => { throw errnoError('ENOENT', 'spawn git ENOENT'); }],
      ['timeout', async () => {
        const e = new Error('timed out');
        e.killed = true;
        e.signal = 'SIGTERM';
        throw e;
      }],
      ['exit128', async () => {
        const e = new Error('git failed');
        e.code = 128;
        e.stdout = '';
        e.stderr = 'fatal: could not read Username';
        throw e;
      }],
      ['garbage', async () => ({ stdout: 'totally invalid output\n12345\n', stderr: '' })],
    ];

    for (const [label, handler] of cases) {
      const home = await makeHome(root, label);
      const sd = await writeValidState(home);
      await writeMarketplace(home);
      const envObj = makeEnv(home, { clock: { t: T0 }, execFileHandler: handler });
      const res = await runInTemp(home, ['update-check'], envObj);

      assert.equal(res.code, EXIT.OK, `${label}: expected exit 0`);
      assert.deepEqual(res.out, [], `${label}: expected no stdout`);
      assert.deepEqual(res.err, [], `${label}: expected no stderr`);
      assert.equal(res.fetchCalls.length, 0);
      assert.equal(res.execCalls.length, 1, `${label}: expected one execFile call`);

      const uFile = updateFileOf(sd);
      assert.equal(fs.existsSync(uFile), true, `${label}: expected state file with checkedAt and latest: null`);
      const saved = await readJson(uFile);
      assert.equal(saved.v, 1);
      assert.equal(saved.checkedAt, new Date(T0).toISOString());
      assert.equal(saved.latest, null);
      assert.equal(saved.latestVersion, null);
      assert.equal(fs.existsSync(lockFileOf(sd)), false);
    }
  });
});

test('update check U9c: update-check without state directory -> silent exit 0, no execFile, creates no state dir or file', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'no-state');
    await writeMarketplace(home);
    const sd = stateDirOf(home);
    assert.equal(fs.existsSync(sd), false);

    const lsOut = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: `v${NEWER_VER}`, targetSha: SHA_TIP, lightweight: true },
    ]);
    const envObj = makeEnv(home, { execFileHandler: async () => ({ stdout: lsOut, stderr: '' }) });
    const res = await runInTemp(home, ['update-check'], envObj);

    assert.equal(res.code, EXIT.OK);
    assert.deepEqual(res.out, []);
    assert.deepEqual(res.err, []);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.execCalls.length, 0, 'missing state dir must fail V1 gate before calling execFile');
    assert.equal(fs.existsSync(sd), false, 'update-check must not create missing state directory');
  });
});

test('update check U9d: update-check with WSR_UPDATE_CHECK=off -> silent exit 0, no execFile, existing file byte-identical', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'child-off');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: new Date(T0 - MIN).toISOString(),
      checkedAt: new Date(T0 - 2 * MIN).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));
    const beforeRaw = await fsp.readFile(uFile, 'utf8');

    const lsOut = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_OTHER, [
      { name: `v${EVEN_NEWER_VER}`, targetSha: SHA_OTHER, lightweight: true },
    ]);
    const envObj = makeEnv(home, {
      env: { WSR_UPDATE_CHECK: 'off' },
      execFileHandler: async () => ({ stdout: lsOut, stderr: '' }),
    });
    const res = await runInTemp(home, ['update-check'], envObj);

    assert.equal(res.code, EXIT.OK);
    assert.deepEqual(res.out, []);
    assert.deepEqual(res.err, []);
    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.execCalls.length, 0, 'WSR_UPDATE_CHECK=off must prevent execFile in child');
    assert.equal(await fsp.readFile(uFile, 'utf8'), beforeRaw, 'existing file must stay byte-identical');
    assert.equal(fs.existsSync(lockFileOf(sd)), false);
  });
});

test('update check U9e: update-check --dry and update-check --json -> exit 2, no execFile, existing file byte-identical (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    for (const flag of ['--dry', '--json']) {
      const home = await makeHome(root, `child-${flag.slice(2)}`);
      const sd = await writeValidState(home);
      await writeMarketplace(home);
      const uFile = updateFileOf(sd);
      await writeJson(uFile, makeUpdateRecord({
        claimedAt: new Date(T0 - MIN).toISOString(),
        checkedAt: new Date(T0 - 2 * MIN).toISOString(),
        latest: SHA_TIP,
        latestVersion: `v${NEWER_VER}`,
        shownAt: null,
      }));
      const beforeRaw = await fsp.readFile(uFile, 'utf8');

      const lsOut = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_OTHER, [
        { name: `v${EVEN_NEWER_VER}`, targetSha: SHA_OTHER, lightweight: true },
      ]);
      const envObj = makeEnv(home, {
        execFileHandler: async () => ({ stdout: lsOut, stderr: '' }),
      });
      const res = await runInTemp(home, ['update-check', flag], envObj);

      assert.equal(res.code, EXIT.USAGE, `update-check ${flag} must exit 2`);
      assert.equal(res.fetchCalls.length, 0);
      assert.equal(res.execCalls.length, 0, `update-check ${flag} must not call execFile`);
      assert.equal(await fsp.readFile(uFile, 'utf8'), beforeRaw, `update-check ${flag} must leave file byte-identical`);
    }
  });
});

// ---------- U10 ----------

test('update check U10: notice on stderr (exact H1b text, last line), stdout/exit unchanged, shownAt written before emitting', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const baseHome = await makeHome(root, 'base');
    const testHome = await makeHome(root, 'test');
    await writeValidState(baseHome);
    const sd = await writeValidState(testHome);
    await writeMarketplace(baseHome);
    await writeMarketplace(testHome);

    const base = await runInTemp(baseHome, ['status'], makeEnv(baseHome, { withUpdateCheck: false }));

    const uFile = updateFileOf(sd);
    const lockFile = lockFileOf(sd);
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: new Date(T0).toISOString(),
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));

    let shownAtDuringErr = null;
    let lockDuringErr = null;
    const envObj = makeEnv(testHome, {
      clock: { t: T0 },
      onErr: (line) => {
        if (line.startsWith('update available:')) {
          lockDuringErr = fs.existsSync(lockFile);
          shownAtDuringErr = JSON.parse(fs.readFileSync(uFile, 'utf8')).shownAt;
        }
      },
    });
    const res = await runInTemp(testHome, ['status'], envObj);

    assert.equal(res.fetchCalls.length, 0);
    assert.equal(res.spawns.length, 0);
    assert.equal(res.code, base.code);
    assert.deepEqual(res.out, base.out, 'notice must not be written to stdout');
    const wantNotice = expectedNotice(NEWER_VER, CODE_VERSION, MARKETPLACE);
    assert.deepEqual(res.err, [...base.err, wantNotice], 'notice must be the single last stderr line');
    assert.equal(shownAtDuringErr, new Date(T0).toISOString(), 'shownAt must be written before emitting the notice');
    assert.equal(lockDuringErr, false, 'lock must be released before emitting the notice');
    assert.equal(fs.existsSync(lockFile), false);
  });
});

// ---------- U11 ----------

test('update check U11a: notice throttle -> suppressed within 24 h, shown again after 24 h + 1 ms', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'throttle');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: new Date(T0).toISOString(),
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));

    const wantNotice = expectedNotice(NEWER_VER);
    const r1 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 } }));
    assert.equal(r1.code, EXIT.OK);
    assert.equal(r1.fetchCalls.length, 0);
    assert.deepEqual(r1.err, [wantNotice], 'first call must show notice');
    assert.equal((await readJson(uFile)).shownAt, new Date(T0).toISOString());

    const r2 = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 + DAY - 1 } }));
    assert.equal(r2.code, EXIT.OK);
    assert.equal(r2.fetchCalls.length, 0);
    assert.deepEqual(r2.err, [], 'second call within 24 h must not show notice');
    assert.equal((await readJson(uFile)).shownAt, new Date(T0).toISOString());

    const t3 = T0 + DAY + 1;
    const uBase = path.basename(uFile);
    const writtenAtRename = [];
    const e3 = makeEnv(home, {
      clock: { t: t3 },
      fsOverrides: {
        rename: async (real, src, dst) => {
          if (path.basename(String(dst)) === uBase) {
            writtenAtRename.push(JSON.parse(await fsp.readFile(src, 'utf8')));
          }
          return real(src, dst);
        },
      },
    });
    const r3 = await runInTemp(home, ['status'], e3);
    assert.equal(r3.code, EXIT.OK);
    assert.equal(r3.fetchCalls.length, 0);
    assert.deepEqual(r3.err, [wantNotice], 'call after 24 h + 1 ms must show notice again');
    assert.equal(r3.spawns.length, 1, 'call after 24 h + 1 ms must spawn once');
    assert.equal(writtenAtRename.length, 1, 'must replace D1 file in exactly one rename');
    assert.equal(writtenAtRename[0].claimedAt, new Date(t3).toISOString(), 'single write must set claimedAt = now');
    assert.equal(writtenAtRename[0].shownAt, new Date(t3).toISOString(), 'single write must set shownAt = now');
    const saved3 = await readJson(uFile);
    assert.equal(saved3.claimedAt, new Date(t3).toISOString());
    assert.equal(saved3.shownAt, new Date(t3).toISOString());
  });
});

test('update check U11b: shownAt 6 min and 23 h in the future -> no notice (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    for (const [label, offset] of [['6min', 6 * MIN], ['23h', 23 * HOUR]]) {
      const home = await makeHome(root, `shown-future-${label}`);
      const sd = await writeValidState(home);
      await writeMarketplace(home);
      const futureIso = new Date(T0 + offset).toISOString();
      await writeJson(updateFileOf(sd), makeUpdateRecord({
        claimedAt: new Date(T0).toISOString(),
        checkedAt: new Date(T0).toISOString(),
        latest: SHA_TIP,
        latestVersion: `v${NEWER_VER}`,
        shownAt: futureIso,
      }));

      const res = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 } }));
      assert.equal(res.code, EXIT.OK);
      assert.equal(res.fetchCalls.length, 0);
      assert.equal(res.spawns.length, 0);
      assert.deepEqual(res.err, [], `shownAt ${label} in future must suppress notice`);
    }
  });
});

// ---------- U12 ----------

test('update check U12a: no notice when latestVersion is null, equal, or older even with a different SHA (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const cases = [
      ['null', null],
      ['equal', `v${EQUAL_VER}`],
      ['older', `v${OLDER_VER}`],
    ];
    for (const [label, lv] of cases) {
      const home = await makeHome(root, `ver-${label}`);
      const sd = await writeValidState(home);
      await writeMarketplace(home);
      await writeJson(updateFileOf(sd), makeUpdateRecord({
        claimedAt: new Date(T0).toISOString(),
        checkedAt: new Date(T0).toISOString(),
        latest: SHA_DIFF,
        latestVersion: lv,
        shownAt: null,
      }));

      const res = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 } }));
      assert.equal(res.code, EXIT.OK);
      assert.equal(res.fetchCalls.length, 0);
      assert.equal(res.spawns.length, 0);
      assert.deepEqual(res.err, [], `${label} latestVersion must not show notice`);
    }
  });
});

test('update check U12b: repo or ref mismatch within 24 h -> no notice, no spawn, file byte-identical (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const cases = [
      ['repo-mismatch', { repo: 'other-owner/other-router', ref: REF }],
      ['ref-mismatch', { repo: REPO, ref: 'main' }],
    ];
    for (const [label, override] of cases) {
      const home = await makeHome(root, label);
      const sd = await writeValidState(home);
      await writeMarketplace(home);
      const uFile = updateFileOf(sd);
      await writeJson(uFile, makeUpdateRecord({
        ...override,
        claimedAt: new Date(T0).toISOString(),
        checkedAt: new Date(T0).toISOString(),
        latest: SHA_TIP,
        latestVersion: `v${NEWER_VER}`,
        shownAt: null,
      }));
      const beforeRaw = await fsp.readFile(uFile, 'utf8');

      const t1 = T0 + MIN;
      const res = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: t1 } }));
      assert.equal(res.code, EXIT.OK);
      assert.equal(res.fetchCalls.length, 0);
      assert.deepEqual(res.err, [], `${label}: must not emit notice when source does not match`);
      assert.equal(res.spawns.length, 0, `${label}: mismatch within 24 h must not spawn`);
      assert.equal(await fsp.readFile(uFile, 'utf8'), beforeRaw, `${label}: file must stay byte-identical`);
    }
  });
});

test('update check U12c: two installations sharing one state file -> equal and newer stay silent, older shows notice', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'shared-file');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    await writeJson(uFile, makeUpdateRecord({
      claimedAt: new Date(T0).toISOString(),
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_DIFF,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    }));

    const rEq = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 }, version: NEWER_VER }));
    assert.equal(rEq.code, EXIT.OK);
    assert.equal(rEq.fetchCalls.length, 0);
    assert.deepEqual(rEq.err, [], 'installation at latestVersion must stay silent');
    assert.equal((await readJson(uFile)).shownAt, null);

    const rNewer = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 }, version: EVEN_NEWER_VER }));
    assert.equal(rNewer.code, EXIT.OK);
    assert.equal(rNewer.fetchCalls.length, 0);
    assert.deepEqual(rNewer.err, [], 'installation ahead of latestVersion must stay silent');
    assert.equal((await readJson(uFile)).shownAt, null);

    const rOlder = await runInTemp(home, ['status'], makeEnv(home, { clock: { t: T0 }, version: CODE_VERSION }));
    assert.equal(rOlder.code, EXIT.OK);
    assert.equal(rOlder.fetchCalls.length, 0);
    assert.deepEqual(rOlder.err, [expectedNotice(NEWER_VER, CODE_VERSION)]);
    assert.equal((await readJson(uFile)).shownAt, new Date(T0).toISOString());
  });
});

test('update check U12d: numeric SemVer -> v10.0.0 beats v9.0.0, v9.9.9 does not beat 10.0.0, v2.10.0 beats 2.9.0', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    // 1. Installed 9.0.0, tags v9.0.0 and v10.0.0 both at tip -> latestVersion v10.0.0 and notice 10.0.0 (installed 9.0.0)
    const h1 = await makeHome(root, 'semver-9-10');
    const sd1 = await writeValidState(h1);
    await writeMarketplace(h1);
    await writeJson(updateFileOf(sd1), makeUpdateRecord({ claimedAt: new Date(T0).toISOString() }));
    const ls1 = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: 'v9.0.0', tagObjSha: SHA_TAG_1, targetSha: SHA_TIP },
      { name: 'v10.0.0', tagObjSha: SHA_TAG_2, targetSha: SHA_TIP },
    ]);
    const c1 = await runInTemp(h1, ['update-check'], makeEnv(h1, {
      clock: { t: T0 },
      version: '9.0.0',
      execFileHandler: async () => ({ stdout: ls1, stderr: '' }),
    }));
    assert.equal(c1.code, EXIT.OK);
    assert.equal((await readJson(updateFileOf(sd1))).latestVersion, 'v10.0.0');
    const s1 = await runInTemp(h1, ['status'], makeEnv(h1, { clock: { t: T0 }, version: '9.0.0' }));
    assert.equal(s1.code, EXIT.OK);
    assert.deepEqual(s1.err, [expectedNotice('10.0.0', '9.0.0')]);

    // 2. Installed 10.0.0, only v9.9.9 at tip -> no notice
    const h2 = await makeHome(root, 'semver-10-999');
    const sd2 = await writeValidState(h2);
    await writeMarketplace(h2);
    await writeJson(updateFileOf(sd2), makeUpdateRecord({ claimedAt: new Date(T0).toISOString() }));
    const ls2 = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: 'v9.9.9', targetSha: SHA_TIP, lightweight: true },
    ]);
    const c2 = await runInTemp(h2, ['update-check'], makeEnv(h2, {
      clock: { t: T0 },
      version: '10.0.0',
      execFileHandler: async () => ({ stdout: ls2, stderr: '' }),
    }));
    assert.equal(c2.code, EXIT.OK);
    assert.equal((await readJson(updateFileOf(sd2))).latestVersion, 'v9.9.9');
    const s2 = await runInTemp(h2, ['status'], makeEnv(h2, { clock: { t: T0 }, version: '10.0.0' }));
    assert.equal(s2.code, EXIT.OK);
    assert.deepEqual(s2.err, [], 'v9.9.9 must not trigger notice for installed 10.0.0');

    // 3. Installed 2.9.0, v2.10.0 at tip -> notice 2.10.0 (installed 2.9.0)
    const h3 = await makeHome(root, 'semver-29-210');
    const sd3 = await writeValidState(h3);
    await writeMarketplace(h3);
    await writeJson(updateFileOf(sd3), makeUpdateRecord({ claimedAt: new Date(T0).toISOString() }));
    const ls3 = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: 'v2.10.0', targetSha: SHA_TIP, lightweight: true },
    ]);
    const c3 = await runInTemp(h3, ['update-check'], makeEnv(h3, {
      clock: { t: T0 },
      version: '2.9.0',
      execFileHandler: async () => ({ stdout: ls3, stderr: '' }),
    }));
    assert.equal(c3.code, EXIT.OK);
    assert.equal((await readJson(updateFileOf(sd3))).latestVersion, 'v2.10.0');
    const s3 = await runInTemp(h3, ['status'], makeEnv(h3, { clock: { t: T0 }, version: '2.9.0' }));
    assert.equal(s3.code, EXIT.OK);
    assert.deepEqual(s3.err, [expectedNotice('2.10.0', '2.9.0')]);
  });
});

// ---------- U13 ----------

test('update check U13: UPDATE_NOTICE in the same call -> no update-available notice, no lock, no spawn (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    const home = await makeHome(root, 'u13');
    const sd = await writeValidState(home, { codeVersion: OLDER_VER });
    await writeMarketplace(home);
    const uFile = updateFileOf(sd);
    const seeded = makeUpdateRecord({
      claimedAt: null,
      checkedAt: new Date(T0).toISOString(),
      latest: SHA_TIP,
      latestVersion: `v${NEWER_VER}`,
      shownAt: null,
    });
    await writeJson(uFile, seeded);
    const lockBase = path.basename(lockFileOf(sd));
    let lockAttempts = 0;

    const envObj = makeEnv(home, {
      clock: { t: T0 },
      onFsOp: (entry) => { if (isLockCreateOp(entry, lockBase)) lockAttempts += 1; },
    });
    const res = await runInTemp(home, ['status'], envObj);

    assert.equal(res.code, EXIT.OK);
    assert.equal(res.fetchCalls.length, 0);
    assert.deepEqual(res.err, [UPDATE_NOTICE], 'only UPDATE_NOTICE may appear on stderr');
    assert.equal(res.spawns.length, 0, 'must not spawn when UPDATE_NOTICE was emitted');
    assert.equal(lockAttempts, 0, 'must not touch update-check lock when UPDATE_NOTICE was emitted');
    assert.deepEqual(await readJson(uFile), seeded);
  });
});

// ---------- U14 ----------

const U14_PRELOAD = `
import fs from 'node:fs';
import os from 'node:os';
import cp from 'node:child_process';
import util from 'node:util';
import { syncBuiltinESMExports } from 'node:module';

const env = process.env;
if (!env.WSR_HOME || !env.WSR_EXEC_LOG || !env.WSR_PROC_LOG || !env.WSR_EXIT_LOG || !env.WSR_FETCH_LOG) {
  process.exit(97);
}
const hasApiKey = (e) => Object.keys(e ?? {}).some((k) => /^FACTORY_API_KEY$/i.test(k));
const readPathVal = (e) => {
  if (!e) return null;
  if (Object.prototype.hasOwnProperty.call(e, 'PATH')) return e.PATH;
  const k = Object.keys(e).find((x) => x.toUpperCase() === 'PATH');
  return k ? e[k] : null;
};

os.userInfo = () => ({ homedir: env.WSR_HOME, username: 'test', uid: -1, gid: -1, shell: null });
os.homedir = () => env.WSR_HOME;

const recordExec = (file, args, opts) => {
  const envObj = opts?.env ?? process.env;
  fs.appendFileSync(env.WSR_EXEC_LOG, JSON.stringify({
    pid: process.pid,
    file,
    args: Array.isArray(args) ? args : [],
    shell: Boolean(opts?.shell),
    hasKey: hasApiKey(envObj),
    prompt: envObj.GIT_TERMINAL_PROMPT ?? null,
    pathMatch: readPathVal(envObj) === env.WSR_EXPECT_PATH,
  }) + '\\n');
};

const waitBarrier = () => new Promise((resolve, reject) => {
  const barrier = env.WSR_BARRIER;
  if (!barrier || fs.existsSync(barrier)) { resolve(); return; }
  const deadline = Date.now() + 15000;
  const poll = () => {
    if (fs.existsSync(barrier)) { resolve(); return; }
    if (Date.now() > deadline) { reject(new Error('barrier timeout')); return; }
    setTimeout(poll, 25);
  };
  poll();
});

const fakeExecFile = function fakeExecFile(file, args, optsOrCb, maybeCb) {
  let opts = {};
  let cb = null;
  if (typeof optsOrCb === 'function') {
    cb = optsOrCb;
  } else {
    opts = optsOrCb ?? {};
    cb = maybeCb;
  }
  recordExec(file, args, opts);
  const stdout = env.WSR_LS_REMOTE_OUT ?? '';
  if (typeof cb === 'function') {
    waitBarrier().then(() => cb(null, stdout, ''), (err) => cb(err, '', ''));
  }
  return { stdin: { on() {}, end() {} }, kill() {} };
};
fakeExecFile[util.promisify.custom] = async (file, args, opts = {}) => {
  recordExec(file, args, opts);
  await waitBarrier();
  return { stdout: env.WSR_LS_REMOTE_OUT ?? '', stderr: '' };
};
cp.execFile = fakeExecFile;
syncBuiltinESMExports();

fs.appendFileSync(env.WSR_PROC_LOG, JSON.stringify({
  pid: process.pid,
  argv: process.argv.slice(1),
  hasKey: hasApiKey(process.env),
  pathMatch: readPathVal(process.env) === env.WSR_EXPECT_PATH,
}) + '\\n');
process.on('exit', (code) => {
  fs.appendFileSync(env.WSR_EXIT_LOG, JSON.stringify({ pid: process.pid, code }) + '\\n');
});

globalThis.fetch = async (url, init = {}) => {
  fs.appendFileSync(env.WSR_FETCH_LOG, JSON.stringify({
    pid: process.pid, url: String(url), method: init.method ?? 'GET',
  }) + '\\n');
  throw new Error('fetch forbidden in U14');
};
`;

function childEnvClean(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(FACTORY_|WSR_|DROID_|CLAUDE_|NODE_OPTIONS$|PATH$)/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

const readJsonl = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function waitFor(check, what, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}

test('update check U14: real CLI entry from installed plugin root spawns detached update-check child (non-blocking barrier) and writes result', { timeout: CASE_MS }, async () => {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-uc-u14-'));
  const root = await fsp.realpath(raw);
  const procLog = path.join(root, 'procs.jsonl');
  const exitLog = path.join(root, 'exits.jsonl');
  const execLog = path.join(root, 'exec.jsonl');
  const fetchLog = path.join(root, 'fetch.jsonl');
  const barrierPath = path.join(root, 'git-go.barrier');
  let parentChild = null;
  let testError = null;
  try {
    const home = await makeHome(root, 'home');
    const sd = await writeValidState(home);
    await writeMarketplace(home);
    const installedRoot = pluginRootFor(home);
    fs.cpSync(PLUGIN_SRC_DIR, installedRoot, { recursive: true });
    const wsrEntry = path.join(installedRoot, 'bin', 'wsr.mjs');

    const preloadPath = path.join(root, 'preload.mjs');
    await fsp.writeFile(preloadPath, U14_PRELOAD, 'utf8');
    const lsOut = lsRemoteAnnotated(`refs/heads/${REF}`, SHA_TIP, [
      { name: `v${NEWER_VER}`, tagObjSha: SHA_TAG_1, targetSha: SHA_TIP },
    ]);
    const syntheticPath = path.join(root, 'synthetic-path');

    const env = childEnvClean({
      PATH: syntheticPath,
      HOME: home,
      USERPROFILE: home,
      NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
      WSR_HOME: home,
      WSR_PROC_LOG: procLog,
      WSR_EXIT_LOG: exitLog,
      WSR_EXEC_LOG: execLog,
      WSR_FETCH_LOG: fetchLog,
      WSR_BARRIER: barrierPath,
      WSR_EXPECT_PATH: syntheticPath,
      WSR_LS_REMOTE_OUT: lsOut,
      FACTORY_API_KEY: FAKE_KEY,
    });

    const tStart = performance.now();
    const parentResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [wsrEntry, 'status'], {
        env,
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 15000,
        killSignal: 'SIGKILL',
      });
      parentChild = child;
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (code) => {
        parentChild = null;
        resolve({ code, pid: child.pid, stdout, stderr, elapsed: performance.now() - tStart });
      });
    });

    assert.equal(parentResult.code, EXIT.OK, `parent status failed: ${parentResult.stderr}`);
    assert.equal(parentResult.stdout.trim(), 'no open events');
    assert.equal(parentResult.stderr, '');
    assert.ok(parentResult.elapsed < 5000, `foreground status waited on blocked child (${Math.round(parentResult.elapsed)} ms)`);

    // Child must enter git stub and remain blocked while barrier is absent; result file still unchecked.
    await waitFor(() => readJsonl(execLog).length >= 1, 'detached child to reach blocked git stub', 10000);
    const execRecs = readJsonl(execLog);
    assert.equal(execRecs.length, 1, `expected 1 execFile record, got ${JSON.stringify(execRecs)}`);
    const [rec] = execRecs;
    assert.notEqual(rec.pid, parentResult.pid, 'execFile must run in detached child pid, not parent status pid');
    assert.equal(readJsonl(exitLog).some((e) => e.pid === rec.pid), false, 'child must still be blocked on barrier');
    const uFile = updateFileOf(sd);
    assert.equal(fs.existsSync(uFile), true, 'foreground must have written claimed file');
    const claimedBeforeBarrier = await readJson(uFile);
    assert.equal(claimedBeforeBarrier.checkedAt, null, 'result must not be written while git stub is blocked');
    assert.equal(claimedBeforeBarrier.latestVersion, null, 'latestVersion must stay null while git stub is blocked');

    // Release barrier and wait for child result and exit.
    await fsp.writeFile(barrierPath, 'go\n', 'utf8');
    await waitFor(() => {
      try {
        const d = JSON.parse(fs.readFileSync(uFile, 'utf8'));
        return Boolean(d.checkedAt && d.latestVersion === `v${NEWER_VER}`);
      } catch {
        return false;
      }
    }, `update-check file with checkedAt and latestVersion v${NEWER_VER}`, 10000);

    assert.equal(rec.file, 'git');
    assert.equal(rec.hasKey, false, 'execFile env must not contain FACTORY_API_KEY');
    assert.equal(rec.prompt, '0', 'execFile env must set GIT_TERMINAL_PROMPT=0');
    assert.notEqual(rec.shell, true, 'execFile must not use shell');
    assert.equal(rec.pathMatch, true, 'execFile env must preserve synthetic PATH');

    await waitFor(() => readJsonl(exitLog).some((e) => e.pid === rec.pid), 'detached child exit record', 5000);
    const childExit = readJsonl(exitLog).find((e) => e.pid === rec.pid);
    assert.equal(childExit.code, EXIT.OK);
    const childStart = readJsonl(procLog).find((p) => p.pid === rec.pid);
    assert.ok(childStart, 'child process start must be recorded');
    assert.equal(childStart.hasKey, false, 'detached child env must not contain FACTORY_API_KEY');
    assert.equal(childStart.pathMatch, true, 'detached child env must preserve synthetic PATH');
    assert.deepEqual(readJsonl(fetchLog), [], 'no fetch calls allowed in U14');

    const saved = await readJson(uFile);
    assert.equal(saved.v, 1);
    assert.equal(saved.marketplace, MARKETPLACE);
    assert.equal(saved.repo, REPO);
    assert.equal(saved.ref, REF);
    assert.equal(saved.latest, SHA_TIP);
    assert.equal(saved.latestVersion, `v${NEWER_VER}`);
    assert.ok(Number.isFinite(Date.parse(saved.checkedAt)));
  } catch (err) {
    testError = err;
    throw err;
  } finally {
    try { fs.writeFileSync(barrierPath, 'cleanup\n', 'utf8'); } catch {}
    if (parentChild) { try { parentChild.kill('SIGKILL'); } catch {} }
    for (const p of readJsonl(procLog)) {
      if (!isPidAlive(p.pid)) continue;
      if (IS_WIN) spawnSync('taskkill', ['/F', '/PID', String(p.pid)], { windowsHide: true, timeout: 10000 });
      else { try { process.kill(p.pid, 'SIGKILL'); } catch {} }
    }
    for (const p of readJsonl(procLog)) {
      const until = Date.now() + 5000;
      while (isPidAlive(p.pid) && Date.now() < until) await sleep(25);
    }
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch((err) => {
      if (!testError) throw err;
    });
  }
});

// ---------- U15 ----------

test('update check U15: format check and format upgrade ignore update-check.*.json (even corrupt) and .lock (control)', { timeout: CASE_MS }, async () => {
  await withTempRoot(async (root) => {
    // 1. Current format (6)
    const hClean6 = await makeHome(root, 'clean6');
    const hDirty6 = await makeHome(root, 'dirty6');
    await writeValidState(hClean6);
    const sd6 = await writeValidState(hDirty6);
    await fsp.writeFile(updateFileOf(sd6), '{ corrupt json', 'utf8');
    await writeJson(updateFileOf(sd6, 'other-mp'), makeUpdateRecord({ marketplace: 'other-mp' }));
    await fsp.writeFile(lockFileOf(sd6), 'locked', 'utf8');

    const dryClean6 = await runInTemp(hClean6, ['status', '--dry', '--json'], makeEnv(hClean6, { withUpdateCheck: false }));
    const dryDirty6 = await runInTemp(hDirty6, ['status', '--dry', '--json'], makeEnv(hDirty6, { withUpdateCheck: false }));
    assert.equal(dryDirty6.code, EXIT.OK);
    assert.deepEqual(dryDirty6.out, dryClean6.out);
    assert.deepEqual(dryDirty6.err, dryClean6.err);
    assert.equal(dryDirty6.fetchCalls.length, 0);

    const stDirty6 = await runInTemp(hDirty6, ['status'], makeEnv(hDirty6, { withUpdateCheck: false }));
    assert.equal(stDirty6.code, EXIT.OK);
    assert.equal(stDirty6.fetchCalls.length, 0);

    // 2. Old format (FORMAT_VERSION - 1) exits 8 regardless of corrupt update-check files
    const hClean5 = await makeHome(root, 'clean5');
    const hDirty5 = await makeHome(root, 'dirty5');
    const sdClean5 = stateDirOf(hClean5);
    const sdDirty5 = stateDirOf(hDirty5);
    await writeFullVersionedState(sdClean5, FORMAT_VERSION - 1);
    await writeFullVersionedState(sdDirty5, FORMAT_VERSION - 1);
    await fsp.writeFile(updateFileOf(sdDirty5), '{ corrupt json', 'utf8');
    await fsp.writeFile(lockFileOf(sdDirty5), 'locked', 'utf8');

    const dryClean5 = await runInTemp(hClean5, ['status', '--dry', '--json'], makeEnv(hClean5, { withUpdateCheck: false }));
    const dryDirty5 = await runInTemp(hDirty5, ['status', '--dry', '--json'], makeEnv(hDirty5, { withUpdateCheck: false }));
    assert.equal(dryDirty5.code, EXIT.OLD_FORMAT);
    assert.equal(dryClean5.code, EXIT.OLD_FORMAT);
    assert.deepEqual(dryDirty5.out, []);
    assert.equal(dryDirty5.fetchCalls.length, 0);

    const upDirty5 = await runInTemp(hDirty5, ['status'], makeEnv(hDirty5, { withUpdateCheck: false }));
    assert.equal(upDirty5.code, EXIT.OLD_FORMAT, JSON.stringify(upDirty5.err));
    assert.equal(upDirty5.fetchCalls.length, 0);
    assert.equal((await readJson(path.join(sdDirty5, 'format.json'))).formatVersion, FORMAT_VERSION - 1);
  });
});

// ---------- U16 ----------

test('update check U16: README and SKILL document WSR_UPDATE_CHECK=off, both droid update commands, and update available:', async () => {
  const readme = await fsp.readFile(README_PATH, 'utf8');
  const skill = await fsp.readFile(SKILL_PATH, 'utf8');

  assert.ok(readme.includes('WSR_UPDATE_CHECK=off'), 'README.md must mention WSR_UPDATE_CHECK=off');
  assert.ok(readme.includes('droid plugin marketplace update'), 'README.md must mention droid plugin marketplace update');
  assert.ok(readme.includes('droid plugin update'), 'README.md must mention droid plugin update');
  assert.ok(skill.includes('update available:'), 'SKILL.md must mention update available:');
});
