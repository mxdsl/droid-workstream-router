import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME, withState } from '../workstream-router/bin/state.mjs';
import { pathMod } from '../workstream-router/bin/delivery.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp, normPath } from '../test-helpers/state-paths.mjs';
import { fixedPrefixUid as uid, msgsPath, sessPath } from '../test-helpers/session-api.mjs';

// Round 2 regression tests for Review Round 1 findings A1-01 and H1-03.
// Every test uses injected temp home via deps.os and never touches the real router state directory.

const FAKE_KEY = 'test-key-not-real';
const COMP_A = 'comp-a';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const RESTART_AGE_MS = 450 * 1000;

const hexUid = (head8, tailHex) => [head8, 'abcd', '4ef0', '89ab', String(tailHex).padStart(12, '0')].join('-');

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '',
].join('\n');

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-r1-'));
  try {
    return await fn(tmp);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(tmp, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100,
  fsOverrides = {}, execFile, tickBudgetMs, perfNow,
} = {}) {
  const stateDir = pathMod(platform).join(tmp, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const wrappedFs = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrappedFs[name] = (...args) => (
      mergedOverrides[name]
        ? mergedOverrides[name]((...a) => fsp[name](...a), ...args)
        : fsp[name](...args)
    );
  }
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, body };
    calls.push(rec);
    const key = `${method} ${u.pathname}`;
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*'];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: wrappedFs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, PATH: defaultBin, ...env },
    fetch,
    execFile: execFile ?? (async () => ({ stdout: HELP_MODELS, stderr: '' })),
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(tickBudgetMs !== undefined ? { tickBudgetMs } : {}),
    ...(perfNow !== undefined ? { perfNow } : {}),
  };
  return {
    deps, out, err, stateDir, calls,
    patches: () => calls.filter((c) => c.method === 'PATCH'),
    posts: () => calls.filter((c) => c.method === 'POST'),
  };
}

async function readMainOutboxEntries(stateDir, mainId) {
  const oDir = path.join(stateDir, 'outbox');
  let names;
  try { names = await fsp.readdir(oDir); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
  const out = [];
  for (const n of names.filter((x) => x.endsWith('.json')).sort()) {
    const data = JSON.parse(await fsp.readFile(path.join(oDir, n), 'utf8'));
    if (data?.target?.sessionId?.toLowerCase() === mainId.toLowerCase()) out.push(data);
  }
  return out;
}

// ===========================================================================
// H1-03: Tick budget expires right after persisting noticeEventId
// ===========================================================================

test('R1 H1-03: tick budget expiring after persisting noticeEventId skips POST and leaves noticeAt unset; next tick delivers once', { skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), projId = uid(500);
    const rid = hexUid('bb03cc03', 1);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const stateDirId = uid(900);
    await writeJson(path.join(stateDir, 'format.json'), {
      formatVersion: FORMAT_VERSION, stateDirId, ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
    });
    await writeJson(path.join(stateDir, 'config.json'), { formatVersion: FORMAT_VERSION, hostComputerId: COMP_A });
    const projFile = path.join(stateDir, 'projects', `${projId}.json`);
    await writeJson(projFile, {
      formatVersion: FORMAT_VERSION, projectId: projId, name: 'DemoProj', status: 'ACTIVE',
      stateHost: COMP_A, stateDirId,
      main: { roleId: uid(501), sessionId: mainId },
      slots: [{
        roleId: rid, name: 'BudgetNoticeSeat', sessionId: childId, hostComputerId: COMP_A,
        models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE',
        restart: { phase: 'DONE', at: new Date(T0).toISOString() },
        workText: 'Do the work', events: [],
      }],
      questions: [], ledger: {},
    });

    const mainRoutes = { [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } } };
    let delayedOnNoticeEventId = false;
    let perfMs = 0;

    const e1 = makeEnv(tmp, {
      clock: { t: T0 + RESTART_AGE_MS },
      routes: mainRoutes,
      tickBudgetMs: 120,
      perfNow: () => perfMs,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          let isNoticeEventIdSave = false;
          if (!delayedOnNoticeEventId && normPath(dst) === normPath(projFile)) {
            const raw = await fsp.readFile(src, 'utf8');
            if (raw.includes('"noticeEventId"') && !raw.includes('"noticeAt"')) {
              isNoticeEventIdSave = true;
            }
          }
          const res = await orig(src, dst);
          if (isNoticeEventIdSave) {
            delayedOnNoticeEventId = true;
            perfMs += 180;
          }
          return res;
        },
      },
    });
    assertStateInTemp(tmp, ['tick'], e1.deps);
    assert.equal(await runCli(['tick'], e1.deps), EXIT.OK);
    assert.equal(delayedOnNoticeEventId, true, 'delay hook on noticeEventId persistence did not fire');
    assert.equal(e1.posts().length, 0, 'tick must make 0 POSTs once budget expired after persisting noticeEventId');
    const midSeat = (await readJson(projFile)).slots[0];
    assert.equal(midSeat.noticeAt, undefined, 'noticeAt must remain unset when budget expired before send');
    assert.equal(typeof midSeat.noticeEventId, 'string', 'noticeEventId should be persisted');
    assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 0);

    // Next tick with sufficient budget delivers the single notice using the persisted noticeEventId and sets noticeAt
    const e2 = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + MIN }, routes: mainRoutes, uuidStart: 200 });
    assert.equal(await runCli(['tick'], e2.deps), EXIT.OK);
    assert.equal(e2.posts().filter((c) => c.path === msgsPath(mainId)).length, 1);
    const entries = await readMainOutboxEntries(stateDir, mainId);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].eventId, midSeat.noticeEventId, 'second tick must reuse persisted noticeEventId');
    const finalSeat = (await readJson(projFile)).slots[0];
    assert.ok(finalSeat.noticeAt, 'second tick must set noticeAt');
    assert.equal(finalSeat.noticeEventId, undefined);
  });
});

// ===========================================================================
test('R7: withState (ifExists: true, no format.json) moved aside after checkStateDir re-check and before format.json write takes onAbsent and recreates nothing', { skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const movedDir = path.join(tmp, 'moved');
    const fmtPath = path.join(stateDir, 'format.json');
    await fsp.mkdir(stateDir, { recursive: true });

    let fmtReads = 0;
    let moved = false;
    const e = makeEnv(tmp, {
      fsOverrides: {
        readFile: async (orig, p, ...rest) => {
          if (normPath(p) === normPath(fmtPath)) fmtReads += 1;
          return orig(p, ...rest);
        },
        lstat: async (orig, p, ...rest) => {
          const st = await orig(p, ...rest);
          // After readFormat #2 (in-lock, returns null), the next lstat(stateDir) is checkStateDir right before writeJsonAtomic(fmtPath).
          if (fmtReads >= 2 && !moved && normPath(p) === normPath(stateDir)) {
            moved = true;
            await fsp.rename(stateDir, movedDir);
          }
          return st;
        },
      },
    });
    assertStateInTemp(tmp, [], e.deps);

    let fnCalled = false;
    let absentCalled = false;
    const ret = await withState([], e.deps, () => {
      fnCalled = true;
      return 'ran';
    }, {
      ifExists: true,
      onAbsent: () => {
        absentCalled = true;
        return 'absent';
      },
    });
    assert.equal(moved, true, 'move-aside after checkStateDir re-check did not fire');
    assert.equal(ret, 'absent', `expected onAbsent return value, got ${ret}`);
    assert.equal(absentCalled, true, 'onAbsent must be called');
    assert.equal(fnCalled, false, 'callback must not run when state dir vanished');
    assert.equal(fs.existsSync(stateDir), false, 'state dir must remain absent (no recreation)');
  });
});

// ===========================================================================
// R9 A7-01: macOS lock path with missing locks/ must fail NOT_WRITABLE
// ===========================================================================

test('R9 A7-01: darwin ifExists lock path with closing project fails NOT_WRITABLE (exit 6, 0 PATCH, 0 POST) when only locks/ is moved aside before state.lck open', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = hexUid('a701cafe', 9), projId = uid(509);
    const stateDirId = uid(869);
    const stateDir = pathMod('darwin').join(tmp, STATE_DIR_NAME);
    const fmtPath = pathMod('darwin').join(stateDir, 'format.json');
    const projPath = pathMod('darwin').join(stateDir, 'projects', `${projId}.json`);
    const locksDir = pathMod('darwin').join(stateDir, 'locks');
    const lockFile = pathMod('darwin').join(locksDir, 'state.lck');
    const movedLocksDir = path.join(tmp, 'moved-locks-a7-01');

    const baseProject = {
      formatVersion: FORMAT_VERSION,
      projectId: projId,
      name: 'DemoProj',
      status: 'ACTIVE',
      stateHost: COMP_A,
      stateDirId,
      main: { roleId: uid(501), sessionId: mainId },
      slots: [{
        roleId: hexUid('a7010001', 1),
        name: 'ChildSeat',
        sessionId: childId,
        hostComputerId: COMP_A,
        models: { orchestrator: 'model-orch', agent: 'model-agent' },
        state: 'ACTIVE',
        workText: 'Do the work',
        events: [],
      }],
      questions: [],
      ledger: {},
    };

    await writeJson(fmtPath, {
      formatVersion: FORMAT_VERSION,
      stateDirId,
      ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
    });
    await writeJson(pathMod('darwin').join(stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_A,
    });
    await writeJson(projPath, baseProject);

    let fmtReads = 0;
    let markedClosing = false;
    let movedLocks = false;
    const argv = ['model', 'set', childId, 'model-orch', '--force'];
    const e = makeEnv(tmp, {
      platform: 'darwin',
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        [`PATCH ${sessPath(childId)}`]: { status: 200, json: { ok: true } },
        [`POST ${msgsPath(childId)}`]: { status: 200, json: { ok: true } },
      },
      fsOverrides: {
        readFile: async (orig, p, ...rest) => {
          if (normPath(p) === normPath(fmtPath)) {
            fmtReads += 1;
            // Read #1: upgradeState, Read #2: checkState, Read #3: runPatch -> withState
            if (fmtReads === 3 && !markedClosing) {
              markedClosing = true;
              await writeJson(projPath, {
                ...baseProject,
                closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
              });
            }
          }
          return orig(p, ...rest);
        },
        open: async (orig, p, flags, ...rest) => {
          if (markedClosing && !movedLocks && normPath(p) === normPath(lockFile)) {
            movedLocks = true;
            await fsp.rename(locksDir, movedLocksDir);
          }
          return orig(p, flags, ...rest);
        },
      },
    });
    assertStateInTemp(tmp, argv, e.deps);

    const code = await runCli(argv, e.deps);
    assert.equal(markedClosing, true, 'closing-project race before runPatch did not fire');
    assert.equal(movedLocks, true, 'locks/ move-aside before state.lck open did not fire');
    assert.equal(code, EXIT.NOT_WRITABLE, `expected exit 6 NOT_WRITABLE, got ${code} (err=${JSON.stringify(e.err)})`);
    assert.match(e.err.join('\n'), /NOT_WRITABLE/);
    assert.equal(e.patches().length, 0, 'must send 0 PATCHes');
    assert.equal(e.posts().length, 0, 'must send 0 POSTs');
    assert.equal(fs.existsSync(stateDir), true, 'state root must still exist');
    assert.equal(fs.existsSync(projPath), true, 'closing project file must still exist');
  });
});

