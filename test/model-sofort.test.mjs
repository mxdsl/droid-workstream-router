import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME, acquireLock,
} from '../workstream-router/bin/state.mjs';
import { buildMessage, pathMod } from '../workstream-router/bin/delivery.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { writeJson } from '../test-helpers/json-files.mjs';
import { assertStateInTemp, isInsideDir, normPath } from '../test-helpers/state-paths.mjs';
import { fixedPrefixUid as uid, msgsPath } from '../test-helpers/session-api.mjs';
import { makeStateAccessRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { hashStateDir } from '../test-helpers/state-snapshots.mjs';

// Failing seam tests (S1-S11) freezing the model-switch without idle detection (S8) contract.
// All tests run in-process through runCli(argv, deps) with injected home via deps.os.

const FAKE_KEY = 'test-key-not-real';
const COMP_A = 'comp-a';
const COMP_B = 'comp-b';
const MIN = 60 * 1000;
const RESTART_AGE_MS = 450 * 1000;
const T0 = Date.parse('2026-06-01T12:00:00.000Z');

const hexUid = (head8, tailHex) => [head8, 'abcd', '4ef0', '89ab', String(tailHex).padStart(12, '0')].join('-');

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-new    Updated model',
  '',
].join('\n');

const EXPECTED_W1_LINE = (agentModel) =>
  `Agent model: right after you start an agent, run \`wsr model set <agentSession> ${agentModel} --force\` once for it.`
  + ' The user chose this model for your agents.'
  + ' If it fails or you did not run it right after the start, leave the agent\'s model unchanged.';

const sessPath = (id) => `/api/v0/sessions/${id}`;

function settingsPathOf(home, platform = process.platform) {
  return pathMod(platform).join(home, '.' + 'factory', 'settings.json');
}

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-s8-'));
  try {
    return await fn(tmp);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeFakeFetch(routes = {}, onCall) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = {
      method, url, path: u.pathname, query: u.search,
      params: Object.fromEntries(u.searchParams.entries()), body,
    };
    calls.push(rec);
    if (onCall) await onCall(rec);
    const key = `${method} ${u.pathname}`;
    const handler = typeof routes === 'function'
      ? routes
      : (routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*']);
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

function makeEnv(tmp, {
  routes = {}, env = {}, platform = process.platform, defaultPath = true,
  clock, uuidStart = 100, helpText = HELP_MODELS,
  execFile, fsOverrides = {}, onFetch, lockWaitMs, tickBudgetMs, perfNow,
} = {}) {
  const stateDir = pathMod(platform).join(tmp, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(stateDir, mergedOverrides);
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [], execCalls = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const hasPathKey = Object.keys(env).some((k) => (platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const finalEnv = {
    FACTORY_API_KEY: FAKE_KEY,
    ...(defaultPath && !hasPathKey ? { PATH: defaultBin } : {}),
    ...env,
  };
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: finalEnv,
    fetch: recFetch.fetch,
    execFile: async (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      if (execFile) return execFile(cmd, args, opts);
      if (args?.[0] === 'exec' && args?.[1] === '-m') {
        throw Object.assign(new Error('Command failed'), {
          code: 1,
          stdout: '',
          stderr: `Invalid model: ${args[2]}\n`,
        });
      }
      return { stdout: helpText, stderr: '' };
    },
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(lockWaitMs !== undefined ? { lockWaitMs } : {}),
    ...(tickBudgetMs !== undefined ? { tickBudgetMs } : {}),
    ...(perfNow !== undefined ? { perfNow } : {}),
  };
  return {
    deps, out, err, clock: clk, stateDir,
    fsAll: recFs.all, stateAccesses: recFs.stateAccesses,
    calls: recFetch.calls, execCalls,
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
  };
}

function makeModelCheckRoutes(targetId, { answerModelId = 'model-orch', patchSpec, extraMessages = [] } = {}) {
  let checkText = null;
  return {
    [`PATCH ${sessPath(targetId)}`]: patchSpec ?? { status: 200, json: { ok: true } },
    [`POST ${msgsPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) {
        checkText = rec.body.text;
      }
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(targetId)}`]: () => {
      const msgs = [...extraMessages];
      if (checkText) {
        const baseSeq = msgs.length + 1;
        msgs.push({ role: 'user', seq: baseSeq, text: checkText });
        msgs.push({ role: 'assistant', seq: baseSeq + 1, modelId: answerModelId, text: 'ok' });
      }
      return { status: 200, json: { messages: msgs, pagination: { hasMore: false, nextCursor: null } } };
    },
  };
}

function homeOf(items) {
  return {
    status: 200,
    json: {
      workstreams: items.map(({ sessionId, title, access = 'owner', status = 'running' }) => ({
        sessionId, title, access, status,
      })),
      pagination: { hasMore: false, nextCursor: null },
    },
  };
}

async function writeBaseState(stateDir, {
  formatVersion = FORMAT_VERSION, stateDirId = uid(900), codeVersion = CODE_VERSION ?? '2.1.0',
  hostComputerId = COMP_A,
} = {}) {
  await writeJson(path.join(stateDir, 'format.json'), {
    formatVersion, stateDirId, ...(codeVersion ? { codeVersion } : {}),
  });
  await writeJson(path.join(stateDir, 'config.json'), { formatVersion, hostComputerId });
  return { stateDirId };
}

async function writeProject(stateDir, proj) {
  const file = path.join(stateDir, 'projects', `${proj.projectId}.json`);
  await writeJson(file, proj);
  return file;
}

async function readProject(stateDir, projectId) {
  return JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', `${projectId}.json`), 'utf8'));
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

async function writeDueOutbox(stateDir, {
  formatVersion = FORMAT_VERSION, eventId = uid(801), targetId = uid(802),
} = {}) {
  const { header, body } = buildMessage({ typ: 'MSG', eventId, target: targetId, text: 'due outbox' });
  await writeJson(path.join(stateDir, 'outbox', `${eventId}.json`), {
    formatVersion, eventId, typ: 'MSG', kind: 'free',
    target: { sessionId: targetId, name: 'DueTarget' }, header, body,
    createdAt: new Date(T0 - 20 * MIN).toISOString(),
    firstAttemptAt: new Date(T0 - 20 * MIN).toISOString(),
    deadlineAt: new Date(T0 + 40 * MIN).toISOString(),
    attempts: [{ k: 1, at: new Date(T0 - 20 * MIN).toISOString(), endpoint: 'messages', class: '404', status: 404, errno: null }],
    state: 'OPEN', endState: null, log: [],
  });
}

function makeProjectObj({
  formatVersion = FORMAT_VERSION, projectId = uid(500), name = 'DemoProj',
  status = 'ACTIVE', mainId = uid(1), stateDirId = uid(900), slots = [], closing,
} = {}) {
  return {
    formatVersion, projectId, name, status, stateHost: COMP_A, stateDirId,
    main: { roleId: uid(501), sessionId: mainId },
    slots, questions: [], ledger: {},
    ...(closing ? { closing } : {}),
  };
}

function makeSeat({
  roleId = hexUid('aa11bb22', 1), name = 'SeatA', sessionId = uid(2),
  state = 'MODEL', model = 'model-orch', agentModel = 'model-agent',
  source = { kind: 'existing', id: sessionId }, modelAt, reason, restart, noticeAt, events = [],
} = {}) {
  const s = {
    roleId, name, sessionId, hostComputerId: COMP_A,
    models: { orchestrator: model, agent: agentModel },
    state, workText: 'Do the work', events,
  };
  if (source !== undefined) s.source = source;
  if (modelAt !== undefined) s.modelAt = modelAt;
  if (reason !== undefined) s.reason = reason;
  if (restart !== undefined) s.restart = restart;
  if (noticeAt !== undefined) s.noticeAt = noticeAt;
  return s;
}

async function writeCatalog(stateDir) {
  await writeJson(path.join(stateDir, 'catalog.json'), {
    formatVersion: 1,
    templates: [{ id: 'dev', title: 'Backend Dev', text: 'Build feature X.' }],
  });
}

const DRY_FORMAT_READ_OPS = new Set(['lstat', 'stat', 'readFile', 'realpath', 'access']);

function assertNurMitSofort(code, env, { allowTextFile = null } = {}) {
  assert.equal(code, EXIT.REJECTED, `expected exit 7 REQUIRES_FORCE, got ${code} (err=${JSON.stringify(env.err)})`);
  assert.deepEqual(env.out, [], `stdout must be empty on REQUIRES_FORCE, got ${JSON.stringify(env.out)}`);
  assert.equal(env.err.length, 1, `stderr must have exactly one line, got ${JSON.stringify(env.err)}`);
  assert.equal(env.err[0].startsWith('REQUIRES_FORCE: '), true, `stderr must start with REQUIRES_FORCE: , got ${env.err[0]}`);
  assert.equal(env.err[0].includes('--force'), true, `stderr must mention --force, got ${env.err[0]}`);
  assert.equal(env.calls.length, 0, `expected 0 HTTP calls, got ${JSON.stringify(env.calls)}`);
  for (const call of env.execCalls) {
    assert.deepEqual(call.args, ['exec', '--help'], `unexpected droid call: ${JSON.stringify(call)}`);
  }
  const allowedPaths = new Set([
    normPath(env.stateDir),
    normPath(path.join(env.stateDir, 'format.json')),
  ]);
  for (const acc of env.stateAccesses) {
    const p = normPath(acc.path);
    const isAllowedText = allowTextFile && acc.op === 'readFile' && p === normPath(allowTextFile);
    const isAllowedFormatRead = DRY_FORMAT_READ_OPS.has(acc.op) && allowedPaths.has(p);
    assert.equal(
      isAllowedFormatRead || isAllowedText,
      true,
      `unexpected state access before REQUIRES_FORCE: ${JSON.stringify(acc)} (all: ${JSON.stringify(env.stateAccesses)})`,
    );
  }
}

// ===========================================================================
// S1: Own session (M1)
// ===========================================================================

test('sofort S1a: own session PATCHes at once without CHECK or history read (text and --json)', async () => {
  await withTempHome(async (tmp) => {
    const ownId = hexUid('12ab34cd', 1);
    const routes = makeModelCheckRoutes(ownId, { answerModelId: 'model-orch' });

    const eTxt = makeEnv(tmp, { env: { FACTORY_SESSION_ID: ownId }, routes });
    assertStateInTemp(tmp, ['model', 'set', ownId, 'model-orch'], eTxt.deps);
    const codeTxt = await runCli(['model', 'set', ownId, 'model-orch'], eTxt.deps);
    assert.equal(codeTxt, EXIT.OK, JSON.stringify(eTxt.err));
    assert.deepEqual(eTxt.out, ['model set: ok modelId=model-orch']);
    assert.deepEqual(eTxt.err, []);
    assert.equal(eTxt.patches().length, 1);
    assert.equal(eTxt.patches()[0].path, sessPath(ownId));
    assert.equal(eTxt.posts().length, 0, 'own session must not send CHECK POST');
    assert.equal(eTxt.gets().length, 0, 'own session must not read history');

    const eJson = makeEnv(tmp, { env: { FACTORY_SESSION_ID: ownId }, routes });
    const codeJson = await runCli(['model', 'set', ownId, 'model-orch', '--json'], eJson.deps);
    assert.equal(codeJson, EXIT.OK, JSON.stringify(eJson.err));
    assert.deepEqual(JSON.parse(eJson.out[0]), {
      sessionId: ownId, model: 'model-orch', result: 'OK', cause: null,
    });
    assert.equal(eJson.patches().length, 1);
    assert.equal(eJson.posts().length, 0);
    assert.equal(eJson.gets().length, 0);
  });
});

test('sofort S1b: own session matches trimmed case-insensitive UUID, with and without --force', async () => {
  await withTempHome(async (tmp) => {
    const ownId = hexUid('a1b2c3d4', 'ef01');
    const paddedUpper = `  \t${ownId.toUpperCase()}\n `;
    const routes = makeModelCheckRoutes(ownId, { answerModelId: 'model-orch' });

    for (const argv of [['model', 'set', ownId, 'model-orch'], ['model', 'set', ownId, 'model-orch', '--force']]) {
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: paddedUpper }, routes });
      assertStateInTemp(tmp, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.OK, `${argv.join(' ')}: ${JSON.stringify(e.err)}`);
      assert.deepEqual(e.out, ['model set: ok modelId=model-orch']);
      assert.equal(e.patches().length, 1);
      assert.equal(e.posts().length, 0, 'own session must not send CHECK');
      assert.equal(e.gets().length, 0, 'own session must not read history');
    }
  });
});

test('sofort S1c: own session rejects old formats 3 and 2 with exit 8 OUTDATED_FORMAT and zero HTTP', async () => {
  for (const oldVer of [3, 2]) {
    await withTempHome(async (tmp) => {
      const ownId = hexUid('c0ffee11', oldVer);
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: ownId },
        routes: makeModelCheckRoutes(ownId, { answerModelId: 'model-orch' }),
      });
      const stateDir = assertStateInTemp(tmp, ['model', 'set', ownId, 'model-orch'], e.deps);
      await writeBaseState(stateDir, { formatVersion: oldVer });

      const code = await runCli(['model', 'set', ownId, 'model-orch'], e.deps);
      assert.equal(code, EXIT.OLD_FORMAT, `format ${oldVer}: ${JSON.stringify(e.err)}`);
      assert.match(e.err.join('\n'), /^OUTDATED_FORMAT:/m);
      assert.equal(e.calls.length, 0);
      const fmtAfter = JSON.parse(await fsp.readFile(path.join(stateDir, 'format.json'), 'utf8'));
      assert.equal(fmtAfter.formatVersion, oldVer);
    });
  }
});

test('sofort S1d: own session PATCH 503 fails without CHECK or success line (guard)', async () => {
  await withTempHome(async (tmp) => {
    const ownId = hexUid('5030abcd', 1);
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: ownId },
      routes: { [`PATCH ${sessPath(ownId)}`]: { status: 503, json: { error: 'unavailable' } } },
    });
    assertStateInTemp(tmp, ['model', 'set', ownId, 'model-orch'], e.deps);
    const code = await runCli(['model', 'set', ownId, 'model-orch'], e.deps);
    assert.equal(code, EXIT.FAIL);
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().length, 0);
    assert.equal(e.gets().length, 0);
    assert.equal(e.out.some((l) => l.includes('model set: ok')), false);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(PATCH_HTTP_503)']);
  });
});

test('sofort S1e: own session as child seat in a closing project ends with CLOSING without PATCH (guard)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = hexUid('deadbeef', 2);
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: childId },
      routes: { [`PATCH ${sessPath(childId)}`]: { status: 200, json: { ok: true } } },
    });
    const stateDir = assertStateInTemp(tmp, ['model', 'set', childId, 'model-orch'], e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
      slots: [makeSeat({ sessionId: childId, state: 'ACTIVE' })],
    }));

    const code = await runCli(['model', 'set', childId, 'model-orch'], e.deps);
    assert.equal(code, EXIT.REJECTED);
    assert.match(e.err.join('\n'), /CLOSING/);
    assert.equal(e.patches().length, 0);
    assert.equal(e.posts().length, 0);
  });
});

test('sofort S1f: main of a closing project reaches PATCH for its own session without CHECK', async () => {
  await withTempHome(async (tmp) => {
    const mainId = hexUid('feedface', 1), childId = uid(2);
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: makeModelCheckRoutes(mainId, { answerModelId: 'model-orch' }),
    });
    const stateDir = assertStateInTemp(tmp, ['model', 'set', mainId, 'model-orch'], e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
      slots: [makeSeat({ sessionId: childId, state: 'ACTIVE' })],
    }));

    const code = await runCli(['model', 'set', mainId, 'model-orch'], e.deps);
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.out, ['model set: ok modelId=model-orch']);
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().length, 0);
    assert.equal(e.gets().length, 0);
  });
});

// ===========================================================================
// S2: Foreign without --force (M2, M4)
// ===========================================================================

test('sofort S2a-e,g: foreign target without --force rejects with exit 7 REQUIRES_FORCE, 0 HTTP, 0 state accesses', async () => {
  const targetId = hexUid('ab12cd34', 1);
  const cases = [
    ['S2a other UUID', { FACTORY_SESSION_ID: uid(99) }, ['model', 'set', targetId, 'model-orch']],
    ['S2b missing FACTORY_SESSION_ID', {}, ['model', 'set', targetId, 'model-orch']],
    ['S2c invalid FACTORY_SESSION_ID', { FACTORY_SESSION_ID: 'not-a-valid-uuid' }, ['model', 'set', targetId, 'model-orch']],
    ['S2d whitespace FACTORY_SESSION_ID', { FACTORY_SESSION_ID: '   \t\r\n  ' }, ['model', 'set', targetId, 'model-orch']],
    ['S2e same 8-char prefix', { FACTORY_SESSION_ID: hexUid('ab12cd34', 2) }, ['model', 'set', targetId, 'model-orch']],
    ['S2g other UUID with --json', { FACTORY_SESSION_ID: uid(99) }, ['model', 'set', targetId, 'model-orch', '--json']],
  ];
  for (const [label, envOverride, argv] of cases) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, {
        env: envOverride,
        routes: makeModelCheckRoutes(targetId, { answerModelId: 'model-orch' }),
      });
      const stateDir = assertStateInTemp(tmp, argv, e.deps);
      await writeBaseState(stateDir);
      const before = await hashStateDir(stateDir);
      e.stateAccesses.length = 0;

      const code = await runCli(argv, e.deps);
      assertNurMitSofort(code, e);
      assert.deepEqual(await hashStateDir(stateDir), before, `${label}: state must be unchanged`);
    });
  }
});

test('sofort S2f: target is ACTIVE child of calling main (F52) without --force rejects with 0 state accesses', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const argv = ['model', 'set', childId, 'model-new'];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: makeModelCheckRoutes(childId, { answerModelId: 'model-new' }),
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({ sessionId: childId, state: 'ACTIVE', model: 'model-orch' })],
    }));
    const before = await hashStateDir(stateDir);
    e.stateAccesses.length = 0;

    const code = await runCli(argv, e.deps);
    assertNurMitSofort(code, e);
    assert.deepEqual(await hashStateDir(stateDir), before);
  });
});

test('sofort S2h: foreign without --force touches zero state even with due outbox, due slot event, pending format 3/2, or older codeVersion', async () => {
  const mainId = uid(1), targetId = uid(2);
  const argv = ['model', 'set', targetId, 'model-orch'];

  const scenarios = [
    ['due outbox event', async (stateDir) => {
      await writeBaseState(stateDir);
      await writeDueOutbox(stateDir);
    }],
    ['due project event', async (stateDir) => {
      const { stateDirId } = await writeBaseState(stateDir);
      const workEv = {
        eventId: uid(701), typ: 'WORK', kind: 'slot',
        target: { sessionId: targetId, name: 'SeatA' },
        header: `[wsr/1 WORK e=${uid(701)} p=${uid(500)} f=${mainId} t=${targetId} r=${hexUid('aa11bb22', 1)} len=4 sha=0000000000000000]`,
        body: 'work', createdAt: new Date(T0 - MIN).toISOString(),
        firstAttemptAt: null, deadlineAt: null, attempts: [], state: 'PLANNED', endState: null, log: [],
      };
      await writeProject(stateDir, makeProjectObj({
        mainId, stateDirId,
        slots: [makeSeat({ sessionId: targetId, state: 'ACTIVE', events: [workEv] })],
      }));
    }],
    ['older codeVersion', async (stateDir) => {
      await writeBaseState(stateDir, { codeVersion: '1.0.0' });
    }],
  ];

  for (const [label, setup] of scenarios) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(targetId, { answerModelId: 'model-orch' }),
      });
      const stateDir = assertStateInTemp(tmp, argv, e.deps);
      await setup(stateDir);
      const before = await hashStateDir(stateDir);
      e.stateAccesses.length = 0;

      const code = await runCli(argv, e.deps);
      assertNurMitSofort(code, e);
      assert.deepEqual(await hashStateDir(stateDir), before, `${label}: state must be unchanged`);
    });
  }
});

test('sofort S2i: --text-file inside state directory is allowed alongside format.json check before REQUIRES_FORCE', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), targetId = uid(2);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await writeBaseState(stateDir, { formatVersion: FORMAT_VERSION, codeVersion: '1.0.0' });
    await writeDueOutbox(stateDir, { formatVersion: FORMAT_VERSION });
    const textFile = path.join(stateDir, 'task-inside-state.txt');
    await fsp.writeFile(textFile, 'Task from inside state dir\n', 'utf8');
    const before = await hashStateDir(stateDir);

    const argv = ['team', 'add', '--existing', targetId, '--model', 'model-orch', '--text-file', textFile];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: makeModelCheckRoutes(targetId, { answerModelId: 'model-orch' }),
    });
    assertStateInTemp(tmp, argv, e.deps);

    const code = await runCli(argv, e.deps);
    assertNurMitSofort(code, e, { allowTextFile: textFile });
    assert.deepEqual(await hashStateDir(stateDir), before);
  });
});

// ===========================================================================
// S3: Foreign with --force (M3)
// ===========================================================================

test('sofort S3: foreign with --force runs PATCH, CHECK, history read and updates ACTIVE child model (F52)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), freeTarget = uid(2), childId = uid(3);

    // Free foreign session with --force
    const argvFree = ['model', 'set', freeTarget, 'model-orch', '--force'];
    const e1 = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: makeModelCheckRoutes(freeTarget, { answerModelId: 'model-orch' }),
    });
    assertStateInTemp(tmp, argvFree, e1.deps);
    const code1 = await runCli(argvFree, e1.deps);
    assert.equal(code1, EXIT.OK, JSON.stringify(e1.err));
    assert.deepEqual(e1.out, ['model set: ok modelId=model-orch']);
    assert.equal(e1.patches().length, 1);
    assert.equal(e1.patches()[0].path, sessPath(freeTarget));
    assert.equal(e1.posts().length, 1);
    assert.match(e1.posts()[0].body.text, /^\[wsr\/1 CHECK /);
    assert.equal(e1.gets().length, 1);

    // ACTIVE child of calling main (F52) with --force -> model recorded on seat
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({ sessionId: childId, state: 'ACTIVE', model: 'model-orch' })],
    });
    await writeProject(stateDir, proj);

    const argvChild = ['model', 'set', childId, 'model-new', '--force'];
    const e2 = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: makeModelCheckRoutes(childId, { answerModelId: 'model-new' }),
    });
    assertStateInTemp(tmp, argvChild, e2.deps);
    const code2 = await runCli(argvChild, e2.deps);
    assert.equal(code2, EXIT.OK, JSON.stringify(e2.err));
    assert.deepEqual(e2.out, ['model set: ok modelId=model-new']);
    const after = await readProject(stateDir, proj.projectId);
    assert.equal(after.slots[0].models.orchestrator, 'model-new');
  });
});

// ===========================================================================
// S4: Rejection order (M4)
// ===========================================================================

test('sofort S4a: without --force, closing project, missing API key and held lock give REQUIRES_FORCE with 0 state accesses', async () => {
  const mainId = uid(1), childId = uid(2);
  const argv = ['model', 'set', childId, 'model-orch'];

  // 1) Closing project
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
      slots: [makeSeat({ sessionId: childId, state: 'ACTIVE' })],
    }));
    e.stateAccesses.length = 0;
    const code = await runCli(argv, e.deps);
    assertNurMitSofort(code, e);
  });

  // 2) Missing API key
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' } });
    assertStateInTemp(tmp, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assertNurMitSofort(code, e);
  });

  // 3) Held OS lock
  if (OS_LOCK) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId }, lockWaitMs: 0 });
      const stateDir = assertStateInTemp(tmp, argv, e.deps);
      const { stateDirId } = await writeBaseState(stateDir);
      await writeProject(stateDir, makeProjectObj({
        mainId, stateDirId,
        slots: [makeSeat({ sessionId: childId, state: 'ACTIVE' })],
      }));
      const lock = await acquireLock(stateDir, { fs: fsp, platform: process.platform, randomUUID: () => uid(999), lockWaitMs: 0 });
      try {
        e.stateAccesses.length = 0;
        const code = await runCli(argv, e.deps);
        assertNurMitSofort(code, e);
      } finally {
        await lock.release();
      }
    });
  }
});

test('sofort S4b: model resolution errors run before REQUIRES_FORCE (controls)', async () => {
  const mainId = uid(1), targetId = uid(2);
  const onlyFormatReads = (env) => env.stateAccesses.every(
    (a) => DRY_FORMAT_READ_OPS.has(a.op) && (normPath(a.path) === normPath(env.stateDir) || normPath(a.path) === normPath(path.join(env.stateDir, 'format.json'))),
  );

  // Unknown model -> UNKNOWN_MODEL exit 2
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', targetId, 'no-such-model'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.USAGE);
    assert.match(e.err.join('\n'), /UNKNOWN_MODEL/);
    assert.equal(e.err.join('\n').includes('REQUIRES_FORCE'), false);
    assert.equal(onlyFormatReads(e), true);
  });

  // Unreadable model list -> MODELS_UNREADABLE exit 1
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', targetId, 'model-orch'];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      execFile: async () => { throw new Error('droid help failed'); },
    });
    assertStateInTemp(tmp, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.FAIL);
    assert.match(e.err.join('\n'), /MODELS_UNREADABLE/);
    assert.equal(e.err.join('\n').includes('REQUIRES_FORCE'), false);
    assert.equal(onlyFormatReads(e), true);
  });

  // Unreadable settings -> SETTINGS_UNREADABLE exit 1
  await withTempHome(async (tmp) => {
    const settingsFile = settingsPathOf(tmp);
    await fsp.mkdir(path.dirname(settingsFile), { recursive: true });
    await fsp.writeFile(settingsFile, '{ broken json', 'utf8');
    const argv = ['model', 'set', targetId, 'model-orch'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.FAIL);
    assert.match(e.err.join('\n'), /SETTINGS_UNREADABLE/);
    assert.equal(e.err.join('\n').includes('REQUIRES_FORCE'), false);
    assert.equal(onlyFormatReads(e), true);
  });
});

test('sofort S4c: with --force, closing project, missing API key and held lock give CLOSING, NO_KEY and LOCK_BUSY', async () => {
  const mainId = uid(1), childId = uid(2);
  const argv = ['model', 'set', childId, 'model-orch', '--force'];

  // 1) Closing project -> CLOSING exit 7
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
      slots: [makeSeat({ sessionId: childId, state: 'ACTIVE' })],
    }));
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.REJECTED, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /CLOSING/);
    assert.equal(e.calls.length, 0);
  });

  // 2) Missing API key -> NO_KEY exit 1
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' } });
    assertStateInTemp(tmp, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.FAIL, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /NO_KEY/);
    assert.equal(e.calls.length, 0);
  });

  // 3) Held lock -> LOCK_BUSY exit 7
  if (OS_LOCK) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        lockWaitMs: 0,
        routes: makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      });
      const stateDir = assertStateInTemp(tmp, argv, e.deps);
      const { stateDirId } = await writeBaseState(stateDir);
      await writeProject(stateDir, makeProjectObj({
        mainId, stateDirId,
        slots: [makeSeat({ sessionId: childId, state: 'ACTIVE' })],
      }));
      const lock = await acquireLock(stateDir, { fs: fsp, platform: process.platform, randomUUID: () => uid(998), lockWaitMs: 0 });
      try {
        const code = await runCli(argv, e.deps);
        assert.equal(code, EXIT.REJECTED, JSON.stringify(e.err));
        assert.match(e.err.join('\n'), /LOCK_BUSY/);
        assert.equal(e.calls.length, 0);
      } finally {
        await lock.release();
      }
    });
  }
});

// ===========================================================================
// S5: team add --existing (T1)
// ===========================================================================

test('sofort S5a: team add --existing with model and without --force rejects before ownership/host GET and with 0 state accesses', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const wf = path.join(tmp, 'work.txt');
    await fsp.writeFile(wf, 'Existing seat task\n', 'utf8');
    const argv = ['team', 'add', '--existing', 'PeerWorkstream', '--model', 'model-orch', '--text-file', wf];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homeOf([{ sessionId: childId, title: 'PeerWorkstream' }]),
        [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title: 'PeerWorkstream', computerId: COMP_B } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({ mainId, stateDirId }));
    const before = await hashStateDir(stateDir);
    e.stateAccesses.length = 0;

    const code = await runCli(argv, e.deps);
    assertNurMitSofort(code, e);
    assert.deepEqual(await hashStateDir(stateDir), before);
  });
});

test('sofort S5b: team add --existing with model and --force reaches ASSIGNING', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const wf = path.join(tmp, 'work.txt');
    await fsp.writeFile(wf, 'Existing seat task\n', 'utf8');
    const argv = ['team', 'add', '--existing', 'PeerWorkstream', '--model', 'model-orch', '--text-file', wf, '--force'];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homeOf([{ sessionId: childId, title: 'PeerWorkstream' }]),
        [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title: 'PeerWorkstream', computerId: COMP_B } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({ mainId, stateDirId });
    await writeProject(stateDir, proj);

    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.patches().length, 1);
    const after = await readProject(stateDir, proj.projectId);
    assert.equal(after.slots[0].state, 'ASSIGNING');
    assert.equal(after.slots[0].models.orchestrator, 'model-orch');
  });
});

test('sofort S5c: team add --existing with --model unchanged works without --force (control)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const wf = path.join(tmp, 'work.txt');
    await fsp.writeFile(wf, 'Keep model task\n', 'utf8');
    const argv = ['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homeOf([{ sessionId: childId, title: 'Peer' }]),
        [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title: 'Peer', computerId: COMP_B } },
        [`POST ${msgsPath(childId)}`]: { status: 200, json: { ok: true } },
      },
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({ mainId, stateDirId });
    await writeProject(stateDir, proj);

    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.patches().length, 0);
    const after = await readProject(stateDir, proj.projectId);
    assert.equal(after.slots[0].state, 'ASSIGNING');
    assert.equal(after.slots[0].models.orchestrator, null);
  });
});

// ===========================================================================
// S6: team add --template (T2)
// ===========================================================================

test('sofort S6a: team add --template without --force runs start, PATCH, CHECK, ASSIGN (control)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const argv = ['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeCatalog(stateDir);
    const proj = makeProjectObj({ mainId, stateDirId });
    await writeProject(stateDir, proj);

    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.posts().filter((c) => c.path === '/api/v0/sessions/workstreams').length, 1);
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().filter((c) => /^\[wsr\/1 CHECK /.test(c.body?.text ?? '')).length, 1);
    assert.equal(e.posts().filter((c) => /^\[wsr\/1 ASSIGN /.test(c.body?.text ?? '')).length, 1);
    const after = await readProject(stateDir, proj.projectId);
    assert.equal(after.slots[0].state, 'ASSIGNING');
  });
});

test('sofort S6b: team add --template with --force behaves identically to without --force', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const argv = ['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent', '--force'];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeCatalog(stateDir);
    const proj = makeProjectObj({ mainId, stateDirId });
    await writeProject(stateDir, proj);

    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.posts().filter((c) => c.path === '/api/v0/sessions/workstreams').length, 1);
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().filter((c) => /^\[wsr\/1 CHECK /.test(c.body?.text ?? '')).length, 1);
    assert.equal(e.posts().filter((c) => /^\[wsr\/1 ASSIGN /.test(c.body?.text ?? '')).length, 1);
    const after = await readProject(stateDir, proj.projectId);
    assert.equal(after.slots[0].state, 'ASSIGNING');
  });
});

// ===========================================================================
// S7: team continue (T3, D1)
// ===========================================================================

test('sofort S7a-b: team continue needs --force regardless of seat origin (existing, template after 503, no source, after resolve)', async () => {
  const mainId = uid(1);
  const origins = [
    ['from --existing', async (tmp, stateDir, stateDirId, proj) => {
      const childId = uid(11);
      proj.slots.push(makeSeat({
        name: 'ExSeat', sessionId: childId, state: 'MODEL_FAILED',
        reason: 'PATCH_HTTP_503', source: { kind: 'existing', id: childId },
      }));
      await writeProject(stateDir, proj);
      return { seatName: 'ExSeat', childId, extraMessages: [] };
    }],
    ['from --template after PATCH 503 and delivered work message', async (tmp, stateDir, stateDirId, proj) => {
      const childId = uid(12);
      await writeCatalog(stateDir);
      await writeProject(stateDir, proj);
      const eAdd = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A } },
          [`PATCH ${sessPath(childId)}`]: { status: 503, json: { error: 'busy' } },
        },
      });
      const addCode = await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], eAdd.deps);
      assert.equal(addCode, EXIT.FAIL);
      const cur = await readProject(stateDir, proj.projectId);
      assert.equal(cur.slots[0].state, 'MODEL_FAILED');
      return {
        seatName: cur.slots[0].name,
        childId,
        extraMessages: [{ role: 'user', seq: 1, text: 'User delivered work directly to session' }],
      };
    }],
    ['without source field', async (tmp, stateDir, stateDirId, proj) => {
      const childId = uid(13);
      proj.slots.push(makeSeat({
        name: 'NoSrcSeat', sessionId: childId, state: 'MODEL_FAILED',
        reason: 'REQUIRES_FORCE', source: undefined,
      }));
      await writeProject(stateDir, proj);
      return { seatName: 'NoSrcSeat', childId, extraMessages: [] };
    }],
    ['in MODEL after team resolve', async (tmp, stateDir, stateDirId, proj) => {
      const childId = uid(14);
      const rid = hexUid('bb22cc33', 14);
      proj.slots.push(makeSeat({
        roleId: rid, name: 'ResolvedSeat', sessionId: null, state: 'UNCLEAR',
        source: { kind: 'template', id: 'dev' },
      }));
      await writeProject(stateDir, proj);
      const markedTitle = `ResolvedSeat [wsr:${rid.slice(0, 8)}]`;
      const eRes = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homeOf([{ sessionId: childId, title: markedTitle }]),
          [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title: markedTitle, computerId: COMP_A } },
        },
      });
      assert.equal(await runCli(['team', 'resolve', 'ResolvedSeat', '--session', childId], eRes.deps), EXIT.OK);
      const cur = await readProject(stateDir, proj.projectId);
      assert.equal(cur.slots[0].state, 'MODEL');
      return { seatName: 'ResolvedSeat', childId, extraMessages: [] };
    }],
  ];

  for (const [label, setup] of origins) {
    await withTempHome(async (tmp) => {
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      const { stateDirId } = await writeBaseState(stateDir);
      const proj = makeProjectObj({ mainId, stateDirId });
      const { seatName, childId, extraMessages } = await setup(tmp, stateDir, stateDirId, proj);
      const before = await hashStateDir(stateDir);

      // Without --force -> exit 7 REQUIRES_FORCE, 0 HTTP, 0 state accesses
      const argvNo = ['team', 'continue', seatName];
      const eNo = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childId, { answerModelId: 'model-orch', extraMessages }),
      });
      assertStateInTemp(tmp, argvNo, eNo.deps);
      const codeNo = await runCli(argvNo, eNo.deps);
      assertNurMitSofort(codeNo, eNo);
      assert.deepEqual(await hashStateDir(stateDir), before, `${label}: state unchanged without --force`);

      // With --force -> PATCH, CHECK, ASSIGN -> ASSIGNING
      const argvYes = ['team', 'continue', seatName, '--force'];
      const eYes = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childId, { answerModelId: 'model-orch', extraMessages }),
      });
      assertStateInTemp(tmp, argvYes, eYes.deps);
      const codeYes = await runCli(argvYes, eYes.deps);
      assert.equal(codeYes, EXIT.OK, `${label} with --force: ${JSON.stringify(eYes.err)}`);
      assert.equal(eYes.patches().length, 1, `${label}: 1 PATCH`);
      const after = await readProject(stateDir, proj.projectId);
      assert.equal(after.slots[0].state, 'ASSIGNING', `${label}: must reach ASSIGNING`);
    });
  }
});

test('sofort S7c: team continue on wrong-state seat gives REQUIRES_FORCE without --force and INVALID_STATE with --force', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({ name: 'ActiveSeat', sessionId: childId, state: 'ACTIVE' })],
    }));
    const before = await hashStateDir(stateDir);

    // Without --force -> REQUIRES_FORCE, 0 HTTP, 0 state accesses
    const eNo = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, ['team', 'continue', 'ActiveSeat'], eNo.deps);
    const codeNo = await runCli(['team', 'continue', 'ActiveSeat'], eNo.deps);
    assertNurMitSofort(codeNo, eNo);
    assert.deepEqual(await hashStateDir(stateDir), before);

    // With --force -> INVALID_STATE, 0 PATCH
    const eYes = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    const codeYes = await runCli(['team', 'continue', 'ActiveSeat', '--force'], eYes.deps);
    assert.equal(codeYes, EXIT.REJECTED, JSON.stringify(eYes.err));
    assert.match(eYes.err.join('\n'), /INVALID_STATE/);
    assert.equal(eYes.patches().length, 0);
    assert.equal(eYes.calls.length, 0);
  });
});

test('sofort S7d: team continue --dry follows D1 (REQUIRES_FORCE without --force, preview with --force, formatUpdate when pending)', async () => {
  const mainId = uid(1), childId = uid(2);

  // Current format: without --force -> exit 7; with --force -> preview exit 0
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({ name: 'ContSeat', sessionId: childId, state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE' })],
    }));
    const before = await hashStateDir(stateDir);

    const eNo = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, ['team', 'continue', 'ContSeat', '--dry'], eNo.deps);
    const codeNo = await runCli(['team', 'continue', 'ContSeat', '--dry'], eNo.deps);
    assertNurMitSofort(codeNo, eNo, { dryFormatRead: true });
    assert.deepEqual(await hashStateDir(stateDir), before);

    const eYes = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    const codeYes = await runCli(['team', 'continue', 'ContSeat', '--dry', '--force'], eYes.deps);
    assert.equal(codeYes, EXIT.OK, JSON.stringify(eYes.err));
    assert.ok(eYes.out.some((l) => l.includes('dry: would run team continue')), JSON.stringify(eYes.out));
    assert.equal(eYes.patches().length, 0);
    assert.deepEqual(await hashStateDir(stateDir), before);
  });

  // Old format (3 and 2): --dry --json exits 8 OUTDATED_FORMAT with empty stdout
  for (const oldVer of [3, 2]) {
    await withTempHome(async (tmp) => {
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      const { stateDirId } = await writeBaseState(stateDir, { formatVersion: oldVer });
      await writeProject(stateDir, makeProjectObj({
        formatVersion: oldVer, mainId, stateDirId,
        slots: [makeSeat({ name: 'ContSeat', sessionId: childId, state: 'MODEL' })],
      }));
      const before = await hashStateDir(stateDir);

      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
      assertStateInTemp(tmp, ['team', 'continue', 'ContSeat', '--dry', '--json'], e.deps);
      const code = await runCli(['team', 'continue', 'ContSeat', '--dry', '--json'], e.deps);
      assert.equal(code, EXIT.OLD_FORMAT, `format ${oldVer}: ${JSON.stringify(e.err)}`);
      assert.deepEqual(e.out, []);
      assert.match(e.err.join('\n'), /^OUTDATED_FORMAT:/m);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await hashStateDir(stateDir), before);
    });
  }
});

// ===========================================================================
// S8: Tick (T4, H1, H2)
// ===========================================================================

test('sofort S8a: tick never PATCHes phaseless MODEL seats (template, existing, resolved, no source); stamps modelAt, waits RESTART_AGE_MS, transitions to REQUIRES_FORCE/DONE and sends 1 notice', async () => {
  const mainId = uid(1);
  const cases = [
    ['template origin', { source: { kind: 'template', id: 'dev' } }],
    ['existing origin', { source: { kind: 'existing', id: uid(22) } }],
    ['after team resolve', { source: { kind: 'template', id: 'dev' }, resolved: true }],
    ['without source field', { source: undefined }],
  ];

  for (const [label, cfg] of cases) {
    await withTempHome(async (tmp) => {
      const childId = uid(22);
      const rid = hexUid('cc33dd44', 1);
      const slot8 = rid.slice(0, 8).toLowerCase();
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      const { stateDirId } = await writeBaseState(stateDir);
      const proj = makeProjectObj({
        mainId, stateDirId,
        slots: [makeSeat({
          roleId: rid, name: 'TickSeat', sessionId: cfg.resolved ? null : childId,
          state: cfg.resolved ? 'UNCLEAR' : 'MODEL',
          source: cfg.source,
          modelAt: undefined,
        })],
      });
      await writeProject(stateDir, proj);

      if (cfg.resolved) {
        const title = `TickSeat [wsr:${slot8}]`;
        const eRes = makeEnv(tmp, {
          clock: { t: T0 }, env: { FACTORY_SESSION_ID: mainId },
          routes: {
            'GET /api/v0/sessions/workstreams/home': homeOf([{ sessionId: childId, title }]),
            [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title, computerId: COMP_A } },
          },
        });
        assert.equal(await runCli(['team', 'resolve', 'TickSeat', '--session', childId], eRes.deps), EXIT.OK);
      }

      const routes = {
        ...makeModelCheckRoutes(childId, {
          answerModelId: 'model-orch',
          extraMessages: [{ role: 'user', seq: 1, text: 'Already working on a task' }],
        }),
        [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } },
      };

      // If modelAt is missing, first tick only stamps it
      if (!cfg.resolved) {
        const eStamp = makeEnv(tmp, { clock: { t: T0 }, routes });
        assertStateInTemp(tmp, ['tick'], eStamp.deps);
        assert.equal(await runCli(['tick'], eStamp.deps), EXIT.OK);
        assert.equal(eStamp.patches().length, 0, `${label}: stamp tick must not PATCH`);
        assert.equal(eStamp.calls.length, 0, `${label}: stamp tick must make 0 HTTP calls`);
        const stamped = (await readProject(stateDir, proj.projectId)).slots[0];
        assert.equal(stamped.state, 'MODEL');
        assert.equal(stamped.modelAt, new Date(T0).toISOString());
      }

      // Just before RESTART_AGE_MS -> no transition
      const eBefore = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS - 1000 }, routes, uuidStart: 200 });
      assert.equal(await runCli(['tick'], eBefore.deps), EXIT.OK);
      assert.equal(eBefore.patches().length, 0, `${label}: pre-deadline tick must not PATCH`);
      assert.equal(eBefore.calls.length, 0, `${label}: pre-deadline tick must make 0 HTTP calls`);
      const beforeSeat = (await readProject(stateDir, proj.projectId)).slots[0];
      assert.equal(beforeSeat.state, 'MODEL', `${label}: must stay MODEL before RESTART_AGE_MS`);
      assert.equal(beforeSeat.restart, undefined);

      // At/after RESTART_AGE_MS -> 0 PATCH, 0 CHECK, MODEL_FAILED / REQUIRES_FORCE / DONE, 1 notice
      const eAfter = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS }, routes, uuidStart: 300 });
      assert.equal(await runCli(['tick'], eAfter.deps), EXIT.OK);
      assert.equal(eAfter.patches().length, 0, `${label}: tick must never PATCH`);
      assert.equal(
        eAfter.posts().filter((c) => c.path === msgsPath(childId)).length,
        0,
        `${label}: tick must never send CHECK to child`,
      );
      const afterSeat = (await readProject(stateDir, proj.projectId)).slots[0];
      assert.equal(afterSeat.state, 'MODEL_FAILED', `${label}: state`);
      assert.equal(afterSeat.reason, 'REQUIRES_FORCE', `${label}: reason`);
      assert.equal(afterSeat.restart?.phase, 'DONE', `${label}: phase must be DONE`);
      assert.ok(afterSeat.noticeAt, `${label}: noticeAt must be set after outbox write`);

      const entries = await readMainOutboxEntries(stateDir, mainId);
      assert.equal(entries.length, 1, `${label}: expected exactly 1 logical outbox entry to main`);
      const noticeBody = entries[0].body;
      assert.equal(noticeBody.includes(`wsr team continue ${slot8} --force`), true, `${label}: notice must name team continue --force: ${noticeBody}`);
      assert.equal(noticeBody.includes(`wsr team drop ${slot8}`), true, `${label}: notice must name team drop: ${noticeBody}`);
      assert.match(noticeBody, /ask the user/i, `${label}: notice must instruct to ask the user: ${noticeBody}`);

      // Follow-up tick: no second notice, no PATCH
      const eAgain = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + 5 * MIN }, routes, uuidStart: 400 });
      assert.equal(await runCli(['tick'], eAgain.deps), EXIT.OK);
      assert.equal(eAgain.patches().length, 0);
      assert.equal(eAgain.posts().filter((c) => c.path === msgsPath(mainId)).length, 0);
      assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 1);
    });
  }
});

test('sofort S8a2: a seat an older version left in the restart step PATCH, PATCHED or CHECK is not continued: tick ends it with REQUIRES_FORCE and sends 1 notice', async () => {
  const mainId = uid(1), childId = uid(23);
  const rid = hexUid('cc33dd44', 2);
  const slot8 = rid.slice(0, 8).toLowerCase();
  const t0Iso = new Date(T0).toISOString();
  const checkHeader = buildMessage({
    typ: 'CHECK', eventId: uid(777), from: mainId, target: childId, text: 'check',
  }).header;
  const restarts = [
    { phase: 'PATCH', at: t0Iso },
    { phase: 'PATCHED', at: t0Iso },
    { phase: 'CHECK', at: t0Iso, header: checkHeader, checkAt: t0Iso },
  ];

  for (const restart of restarts) {
    const { phase } = restart;
    await withTempHome(async (tmp) => {
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      const { stateDirId } = await writeBaseState(stateDir);
      const proj = makeProjectObj({
        mainId, stateDirId,
        slots: [makeSeat({
          roleId: rid, name: 'LegacyRestart', sessionId: childId,
          state: 'MODEL', modelAt: t0Iso, restart,
        })],
      });
      await writeProject(stateDir, proj);
      const seatBefore = (await readProject(stateDir, proj.projectId)).slots[0];

      const routes = {
        ...makeModelCheckRoutes(childId),
        [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } },
      };

      const eBefore = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS - 1000 }, routes, uuidStart: 200 });
      assertStateInTemp(tmp, ['tick'], eBefore.deps);
      assert.equal(await runCli(['tick'], eBefore.deps), EXIT.OK, `${phase}: pre-deadline tick exit`);
      assert.equal(eBefore.calls.length, 0, `${phase}: pre-deadline tick must make 0 HTTP calls`);
      assert.deepEqual(
        (await readProject(stateDir, proj.projectId)).slots[0],
        seatBefore,
        `${phase}: seat must stay unchanged before RESTART_AGE_MS`,
      );

      const eAfter = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS }, routes, uuidStart: 300 });
      assert.equal(await runCli(['tick'], eAfter.deps), EXIT.OK, `${phase}: aged tick exit`);
      assert.equal(eAfter.patches().length, 0, `${phase}: aged tick must never PATCH`);
      assert.deepEqual(
        eAfter.calls.filter((c) => c.path === sessPath(childId) || c.path.startsWith(`${sessPath(childId)}/`)),
        [],
        `${phase}: aged tick must make no HTTP calls to child session`,
      );
      assert.equal(
        eAfter.posts().filter((c) => c.path === msgsPath(mainId)).length,
        1,
        `${phase}: aged tick must send exactly 1 POST to main`,
      );
      const afterSeat = (await readProject(stateDir, proj.projectId)).slots[0];
      assert.equal(afterSeat.state, 'MODEL_FAILED', `${phase}: state must be MODEL_FAILED`);
      assert.equal(afterSeat.reason, 'REQUIRES_FORCE', `${phase}: reason must be REQUIRES_FORCE`);
      assert.deepEqual(afterSeat.restart, { phase: 'DONE' }, `${phase}: restart must be DONE`);
      assert.ok(afterSeat.noticeAt, `${phase}: noticeAt must be set`);

      const entries = await readMainOutboxEntries(stateDir, mainId);
      assert.equal(entries.length, 1, `${phase}: expected exactly 1 outbox entry to main`);
      const noticeBody = entries[0].body;
      assert.equal(
        noticeBody.includes(`wsr team continue ${slot8} --force`),
        true,
        `${phase}: notice must name team continue --force: ${noticeBody}`,
      );
      assert.equal(
        noticeBody.includes(`wsr team drop ${slot8}`),
        true,
        `${phase}: notice must name team drop: ${noticeBody}`,
      );

      const eAgain = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + 5 * MIN }, routes, uuidStart: 400 });
      assert.equal(await runCli(['tick'], eAgain.deps), EXIT.OK, `${phase}: follow-up tick exit`);
      assert.equal(eAgain.calls.length, 0, `${phase}: follow-up tick must make 0 HTTP calls`);
      assert.equal(
        (await readMainOutboxEntries(stateDir, mainId)).length,
        1,
        `${phase}: still exactly 1 outbox entry to main`,
      );
    });
  }
});

test('sofort S8b1: notice delivery survives budget expiry between transition and notice and held OS lock', async () => {
  const mainId = uid(1), childId = uid(2);
  const rid = hexUid('ee55ff66', 1);
  const slot8 = rid.slice(0, 8).toLowerCase();
  const mainRoutes = { [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } } };

  // 1) Budget ends between transition and notice
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({ roleId: rid, name: 'BudgetSeat', sessionId: childId, state: 'MODEL', modelAt: new Date(T0).toISOString() })],
    });
    const projFile = await writeProject(stateDir, proj);

    let delayed = false;
    let perf = 0;
    const e1 = makeEnv(tmp, {
      clock: { t: T0 + RESTART_AGE_MS },
      routes: mainRoutes,
      tickBudgetMs: 25,
      perfNow: () => perf,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          const res = await orig(src, dst);
          if (!delayed && normPath(dst) === normPath(projFile)) {
            delayed = true;
            perf += 60;
          }
          return res;
        },
      },
    });
    assertStateInTemp(tmp, ['tick'], e1.deps);
    assert.equal(await runCli(['tick'], e1.deps), EXIT.OK);
    assert.equal(delayed, true);
    const sMid = (await readProject(stateDir, proj.projectId)).slots[0];
    assert.equal(sMid.state, 'MODEL_FAILED');
    assert.equal(sMid.reason, 'REQUIRES_FORCE');
    assert.equal(sMid.restart?.phase, 'DONE');
    assert.equal(sMid.noticeAt, undefined, 'budget expiry before notice must leave noticeAt unset');
    assert.equal(sMid.noticeEventId, undefined, 'a spent budget must stop the seat loop before the notice starts');
    assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 0);

    const e2 = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + MIN }, routes: mainRoutes, uuidStart: 200 });
    assert.equal(await runCli(['tick'], e2.deps), EXIT.OK);
    const entries = await readMainOutboxEntries(stateDir, mainId);
    assert.equal(entries.length, 1);
    assert.ok((await readProject(stateDir, proj.projectId)).slots[0].noticeAt);
    assert.equal(entries[0].body.includes(`wsr team continue ${slot8} --force`), true);
    assert.match(entries[0].body, /ask the user/i);
    assert.equal(entries[0].body.includes(`wsr team drop ${slot8}`), true);
  });

  // 2) Held OS lock defers transition/notice to later tick
  if (OS_LOCK) {
    await withTempHome(async (tmp) => {
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      const { stateDirId } = await writeBaseState(stateDir);
      const proj = makeProjectObj({
        mainId, stateDirId,
        slots: [makeSeat({ roleId: rid, name: 'LockSeat', sessionId: childId, state: 'MODEL', modelAt: new Date(T0).toISOString() })],
      });
      await writeProject(stateDir, proj);

      const lock = await acquireLock(stateDir, { fs: fsp, platform: process.platform, randomUUID: () => uid(997), lockWaitMs: 0 });
      try {
        const e1 = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS }, routes: mainRoutes });
        assertStateInTemp(tmp, ['tick'], e1.deps);
        await runCli(['tick'], e1.deps);
        assert.equal((await readProject(stateDir, proj.projectId)).slots[0].state, 'MODEL');
        assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 0);
      } finally {
        await lock.release();
      }

      const e2 = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + MIN }, routes: mainRoutes, uuidStart: 200 });
      assert.equal(await runCli(['tick'], e2.deps), EXIT.OK);
      assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 1);
      assert.ok((await readProject(stateDir, proj.projectId)).slots[0].noticeAt);
    });
  }
});

test('sofort S8b2: EIO on first outbox write leaves noticeAt unset; later tick delivers 1 logical outbox entry (H1a)', async () => {
  const mainId = uid(1), childId = uid(2);
  const rid = hexUid('ee55ff66', 2);
  const slot8 = rid.slice(0, 8).toLowerCase();
  const mainRoutes = { [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } } };

  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({
        roleId: rid, name: 'EioOutbox', sessionId: childId,
        state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE',
        restart: { phase: 'DONE', at: new Date(T0).toISOString() },
      })],
    });
    await writeProject(stateDir, proj);
    const outboxDir = path.join(stateDir, 'outbox');

    let injected = false;
    const e1 = makeEnv(tmp, {
      clock: { t: T0 + RESTART_AGE_MS },
      routes: mainRoutes,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (!injected && isInsideDir(dst, outboxDir) && String(dst).endsWith('.json')) {
            injected = true;
            throw Object.assign(new Error('injected EIO on outbox'), { code: 'EIO' });
          }
          return orig(src, dst);
        },
      },
    });
    assertStateInTemp(tmp, ['tick'], e1.deps);
    await runCli(['tick'], e1.deps);
    assert.equal(injected, true, 'EIO hook on outbox write did not fire');
    assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 0);
    assert.equal(
      (await readProject(stateDir, proj.projectId)).slots[0].noticeAt,
      undefined,
      'seat must NOT get noticeAt when outbox write failed with EIO',
    );

    const e2 = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + MIN }, routes: mainRoutes, uuidStart: 200 });
    assert.equal(await runCli(['tick'], e2.deps), EXIT.OK);
    const entries = await readMainOutboxEntries(stateDir, mainId);
    assert.equal(entries.length, 1, 'later tick must deliver exactly 1 logical outbox entry');
    assert.ok((await readProject(stateDir, proj.projectId)).slots[0].noticeAt);
    assert.equal(entries[0].body.includes(`wsr team continue ${slot8} --force`), true);
    assert.match(entries[0].body, /ask the user/i);
    assert.equal(entries[0].body.includes(`wsr team drop ${slot8}`), true);

    const e3 = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + 2 * MIN }, routes: mainRoutes, uuidStart: 300 });
    assert.equal(await runCli(['tick'], e3.deps), EXIT.OK);
    assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 1);
  });
});

test('sofort S8b3: EIO after durable outbox write and before noticeAt causes later tick to set noticeAt without creating a second entry (H1a)', async () => {
  const mainId = uid(1), childId = uid(2);
  const rid = hexUid('ee55ff66', 3);
  const mainRoutes = { [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } } };

  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({
        roleId: rid, name: 'EioNoticeAt', sessionId: childId,
        state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE',
        restart: { phase: 'DONE', at: new Date(T0).toISOString() },
      })],
    });
    const projFile = await writeProject(stateDir, proj);
    const outboxDir = path.join(stateDir, 'outbox');

    let outboxDurable = false;
    let injectedNoticeAt = false;
    const e1 = makeEnv(tmp, {
      clock: { t: T0 + RESTART_AGE_MS },
      routes: mainRoutes,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (isInsideDir(dst, outboxDir) && String(dst).endsWith('.json')) {
            const res = await orig(src, dst);
            outboxDurable = true;
            return res;
          }
          if (outboxDurable && !injectedNoticeAt && normPath(dst) === normPath(projFile)) {
            const raw = await fsp.readFile(src, 'utf8');
            if (raw.includes('"noticeAt"')) {
              injectedNoticeAt = true;
              throw Object.assign(new Error('injected EIO before noticeAt'), { code: 'EIO' });
            }
          }
          return orig(src, dst);
        },
      },
    });
    assertStateInTemp(tmp, ['tick'], e1.deps);
    await runCli(['tick'], e1.deps);
    assert.equal(outboxDurable, true, 'outbox entry must be written first');
    assert.equal(injectedNoticeAt, true, 'EIO before noticeAt must fire AFTER outbox entry is durable');
    assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 1);
    assert.equal((await readProject(stateDir, proj.projectId)).slots[0].noticeAt, undefined);

    const e2 = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS + MIN }, routes: mainRoutes, uuidStart: 200 });
    assert.equal(await runCli(['tick'], e2.deps), EXIT.OK);
    assert.ok((await readProject(stateDir, proj.projectId)).slots[0].noticeAt, 'later tick must set noticeAt');
    const entries = await readMainOutboxEntries(stateDir, mainId);
    assert.equal(
      entries.length,
      1,
      'later tick must NOT create a second logical outbox entry',
    );
    for (const c of e2.posts().filter((p) => p.path === msgsPath(mainId))) {
      assert.equal(
        c.body.text.split('\n')[0],
        entries[0].header,
        'later tick may only re-send the existing notice, never a new one',
      );
    }
  });
});

test('sofort S8c: dropped seat (DISCARDED), RELEASED seat with phase DONE, and closed project before notice receive no notice', async () => {
  const mainId = uid(1), childId = uid(2);
  const mainRoutes = { [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } } };

  // 1) team drop before notice -> DISCARDED gets no notice (even if restart.phase === DONE)
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({
      mainId, stateDirId,
      slots: [
        makeSeat({
          roleId: hexUid('11223344', 1), name: 'DropMe', sessionId: childId,
          state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE',
          restart: { phase: 'DONE', at: new Date(T0).toISOString() },
        }),
        makeSeat({
          roleId: hexUid('55667788', 2), name: 'AlreadySolved', sessionId: uid(3),
          state: 'RELEASED', restart: { phase: 'DONE', at: new Date(T0).toISOString() },
        }),
      ],
    });
    await writeProject(stateDir, proj);

    const eDrop = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, ['team', 'drop', 'DropMe'], eDrop.deps);
    assert.equal(await runCli(['team', 'drop', 'DropMe'], eDrop.deps), EXIT.OK);

    const eTick = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS }, routes: mainRoutes });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal(eTick.posts().filter((c) => c.path === msgsPath(mainId)).length, 0, 'DISCARDED/RELEASED must get no notice');
    assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 0);
  });

  // 2) Project closed before notice -> no notice
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    const proj = makeProjectObj({
      mainId, stateDirId,
      slots: [makeSeat({
        roleId: hexUid('9900aabb', 1), name: 'DroppedBeforeClose', sessionId: childId,
        state: 'DISCARDED', restart: { phase: 'DONE', at: new Date(T0).toISOString() },
      })],
    });
    await writeProject(stateDir, proj);

    const eClose = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, ['project', 'close'], eClose.deps);
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK);
    assert.equal((await readProject(stateDir, proj.projectId)).status, 'CLOSED');

    const eTick = makeEnv(tmp, { clock: { t: T0 + RESTART_AGE_MS }, routes: mainRoutes });
    assert.equal(await runCli(['tick'], eTick.deps), EXIT.OK);
    assert.equal(eTick.posts().filter((c) => c.path === msgsPath(mainId)).length, 0);
    assert.equal((await readMainOutboxEntries(stateDir, mainId)).length, 0);
  });
});

test('sofort S8d: project close for MODEL and MODEL_FAILED names team continue --force (ask the user first) and team drop (H2)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({
      mainId, stateDirId,
      slots: [
        makeSeat({ roleId: hexUid('33333333', 1), name: 'SModell', sessionId: uid(2), state: 'MODEL' }),
        makeSeat({ roleId: hexUid('44444444', 2), name: 'SMFail', sessionId: uid(3), state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE' }),
      ],
    }));

    const eTxt = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, ['project', 'close'], eTxt.deps);
    assert.equal(await runCli(['project', 'close'], eTxt.deps), EXIT.REJECTED);
    assert.equal(
      eTxt.out.includes('close: seat 33333333 MODEL name="SModell": run: wsr team continue SModell --force (ask the user first) or wsr team drop SModell'),
      true,
      JSON.stringify(eTxt.out),
    );
    assert.equal(
      eTxt.out.includes('close: seat 44444444 MODEL_FAILED name="SMFail": run: wsr team continue SMFail --force (ask the user first) or wsr team drop SMFail'),
      true,
      JSON.stringify(eTxt.out),
    );

    const eJson = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close', '--json'], eJson.deps), EXIT.REJECTED);
    const parsed = JSON.parse(eJson.out[0]);
    assert.equal(parsed.seats[0].way, 'run: wsr team continue SModell --force (ask the user first) or wsr team drop SModell');
    assert.equal(parsed.seats[1].way, 'run: wsr team continue SMFail --force (ask the user first) or wsr team drop SMFail');
  });
});

// ===========================================================================
// S9: Wait brief (W1)
// ===========================================================================

test('sofort S9: wait brief from start POST has exact W1 agent line and its embedded command parses and reaches PATCH', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), agentId = uid(3);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeCatalog(stateDir);
    await writeProject(stateDir, makeProjectObj({ mainId, stateDirId }));

    let startBrief = null;
    const eAdd = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': (rec) => {
          startBrief = rec.body?.brief ?? null;
          return { status: 201, json: { sessionId: childId, computerId: COMP_A } };
        },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    assertStateInTemp(tmp, ['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], eAdd.deps);
    const addCode = await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], eAdd.deps);
    assert.equal(addCode, EXIT.OK, JSON.stringify(eAdd.err));
    assert.ok(typeof startBrief === 'string');

    const agentLine = startBrief.split('\n').find((l) => l.startsWith('Agent model:'));
    assert.equal(agentLine, EXPECTED_W1_LINE('model-agent'));

    const match = /`(wsr [^`]+)`/.exec(agentLine);
    assert.ok(match, `no embedded wsr command found in: ${agentLine}`);
    const cmdTokens = match[1].replace('<agentSession>', agentId).split(/\s+/).slice(1);
    assert.equal(cmdTokens.includes('--force'), true, `embedded command must include --force: ${match[1]}`);

    const eAgent = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: childId },
      routes: makeModelCheckRoutes(agentId, { answerModelId: 'model-agent' }),
    });
    const agentCode = await runCli(cmdTokens, eAgent.deps);
    assert.equal(agentCode, EXIT.OK, `parsed command [${cmdTokens.join(' ')}] failed: ${JSON.stringify(eAgent.err)}`);
    assert.equal(eAgent.patches().length, 1);
    assert.equal(eAgent.patches()[0].path, sessPath(agentId));
    assert.deepEqual(eAgent.patches()[0].body, { sessionSettings: { model: 'model-agent' } });
  });
});

// ===========================================================================
// S10: Option --force (O1)
// ===========================================================================

test('sofort S10a: --force works before and after positional arguments (not after --) for model set, team add, team continue', async () => {
  const mainId = uid(1), childId = uid(2);

  // model set positions
  for (const argv of [
    ['--force', 'model', 'set', childId, 'model-orch'],
    ['model', '--force', 'set', childId, 'model-orch'],
    ['model', 'set', '--force', childId, 'model-orch'],
    ['model', 'set', childId, '--force', 'model-orch'],
    ['model', 'set', childId, 'model-orch', '--force'],
  ]) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      });
      assertStateInTemp(tmp, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.OK, `${argv.join(' ')}: ${JSON.stringify(e.err)}`);
      assert.equal(e.patches().length, 1);
    });
  }

  // After -- separator, --force is not an option -> exit 2
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', '--', childId, 'model-orch', '--force'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.USAGE);
    assert.equal(e.calls.length, 0);
  });

  // team add positions
  for (const makeArgv of [
    (wf) => ['--force', 'team', 'add', '--existing', childId, '--model', 'model-orch', '--text-file', wf],
    (wf) => ['team', 'add', '--existing', childId, '--model', 'model-orch', '--text-file', wf, '--force'],
  ]) {
    await withTempHome(async (tmp) => {
      const wf = path.join(tmp, 'w.txt');
      await fsp.writeFile(wf, 'task\n', 'utf8');
      const argv = makeArgv(wf);
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homeOf([{ sessionId: childId, title: 'Peer' }]),
          [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title: 'Peer', computerId: COMP_B } },
          ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
        },
      });
      const stateDir = assertStateInTemp(tmp, argv, e.deps);
      const { stateDirId } = await writeBaseState(stateDir);
      await writeProject(stateDir, makeProjectObj({ mainId, stateDirId }));
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.OK, `${argv.join(' ')}: ${JSON.stringify(e.err)}`);
    });
  }

  // team continue positions
  for (const argv of [
    ['--force', 'team', 'continue', 'RetrySeat'],
    ['team', 'continue', 'RetrySeat', '--force'],
  ]) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      });
      const stateDir = assertStateInTemp(tmp, argv, e.deps);
      const { stateDirId } = await writeBaseState(stateDir);
      await writeProject(stateDir, makeProjectObj({
        mainId, stateDirId,
        slots: [makeSeat({ name: 'RetrySeat', sessionId: childId, state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE' })],
      }));
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.OK, `${argv.join(' ')}: ${JSON.stringify(e.err)}`);
    });
  }
});

test('sofort S10b: --force=value and --force on forbidden commands exit 2 unknown option (controls)', async () => {
  const targetId = uid(2);
  const forbidden = [
    ['model', 'set', targetId, 'model-orch', '--force=1'],
    ['team', 'continue', 'SeatA', '--force=1'],
    ['send', targetId, 'hello', '--force'],
    ['team', 'release', 'SeatA', '--force'],
    ['team', 'resolve', 'SeatA', '--session', targetId, '--force'],
    ['status', '--force'],
    ['tick', '--force'],
  ];
  for (const argv of forbidden) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: uid(1) } });
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2, got ${code}`);
      assert.match(e.err.join('\n'), /unknown option/, `${argv.join(' ')}: ${JSON.stringify(e.err)}`);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(e.stateAccesses, []);
    });
  }
});

// ===========================================================================
// S11: --dry (D1, D2)
// ===========================================================================

test('sofort S11a: --dry on foreign model set and team add --existing rejects without --force and previews with --force without PATCH', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), targetId = uid(2);

    const eNo = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, ['model', 'set', targetId, 'model-orch', '--dry'], eNo.deps);
    const codeNo = await runCli(['model', 'set', targetId, 'model-orch', '--dry'], eNo.deps);
    assertNurMitSofort(codeNo, eNo, { dryFormatRead: true });
    assert.equal(fs.existsSync(eNo.stateDir), false, 'model set --dry without --force must not create state directory');

    const eYes = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    const codeYes = await runCli(['model', 'set', targetId, 'model-orch', '--dry', '--force'], eYes.deps);
    assert.equal(codeYes, EXIT.OK, JSON.stringify(eYes.err));
    assert.ok(eYes.out.includes('dry: would run model set'), JSON.stringify(eYes.out));
    assert.equal(eYes.patches().length, 0);
    assert.equal(eYes.calls.length, 0);

    // team add --existing --dry
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const { stateDirId } = await writeBaseState(stateDir);
    await writeProject(stateDir, makeProjectObj({ mainId, stateDirId }));
    const wf = path.join(tmp, 'dry-work.txt');
    await fsp.writeFile(wf, 'task\n', 'utf8');
    const existingRoutes = {
      'GET /api/v0/sessions/workstreams/home': homeOf([{ sessionId: targetId, title: 'Peer' }]),
      [`GET ${sessPath(targetId)}`]: { status: 200, json: { sessionId: targetId, title: 'Peer', computerId: COMP_B } },
    };

    const beforeEx = await hashStateDir(stateDir);
    const eExNo = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId }, routes: existingRoutes });
    const codeExNo = await runCli(['team', 'add', '--existing', targetId, '--model', 'model-orch', '--text-file', wf, '--dry'], eExNo.deps);
    assertNurMitSofort(codeExNo, eExNo, { dryFormatRead: true });
    assert.deepEqual(await hashStateDir(stateDir), beforeEx);

    const eExYes = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId }, routes: existingRoutes });
    const codeExYes = await runCli(['team', 'add', '--existing', targetId, '--model', 'model-orch', '--text-file', wf, '--dry', '--force'], eExYes.deps);
    assert.equal(codeExYes, EXIT.OK, JSON.stringify(eExYes.err));
    assert.ok(eExYes.out.includes('dry: would run team add'), JSON.stringify(eExYes.out));
    assert.equal(eExYes.patches().length, 0);
  });
});

test('sofort S11b: old format (3 and 2) exits 8 OUTDATED_FORMAT on --dry --json before text-file and model list (no droid in PATH)', async () => {
  const mainId = uid(1), targetId = uid(2);

  for (const oldVer of [3, 2]) {
    await withTempHome(async (tmp) => {
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      await writeBaseState(stateDir, { formatVersion: oldVer });
      const presentFile = path.join(tmp, 'present.txt');
      await fsp.writeFile(presentFile, 'task\n', 'utf8');
      const missingFile = path.join(tmp, 'does-not-exist.txt');
      const before = await hashStateDir(stateDir);

      for (const argv of [
        ['model', 'set', targetId, 'model-orch', '--dry', '--json'],
        ['team', 'add', '--existing', targetId, '--model', 'model-orch', '--text-file', presentFile, '--dry', '--json'],
        ['team', 'add', '--existing', targetId, '--model', 'model-orch', '--text-file', missingFile, '--dry', '--json'],
      ]) {
        const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId, PATH: '' }, defaultPath: false });
        assertStateInTemp(tmp, argv, e.deps);
        const code = await runCli(argv, e.deps);
        assert.equal(code, EXIT.OLD_FORMAT, `format ${oldVer}: ${JSON.stringify(e.err)}`);
        assert.deepEqual(e.out, []);
        assert.match(e.err.join('\n'), /^OUTDATED_FORMAT:/m);
        assert.equal(e.execCalls.length, 0);
        assert.equal(e.calls.length, 0);
        assert.deepEqual(await hashStateDir(stateDir), before);
      }
    });
  }
});

test('sofort S11c: at current format missing text-file exits 2 before REQUIRES_FORCE; on format 3 exits 8 OUTDATED_FORMAT (controls)', async () => {
  const mainId = uid(1), targetId = uid(2);

  // Current format + missing file -> exit 2 before question
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await writeBaseState(stateDir, { formatVersion: FORMAT_VERSION });
    const missingFile = path.join(tmp, 'missing.txt');
    const argv = ['team', 'add', '--existing', targetId, '--model', 'model-orch', '--text-file', missingFile, '--dry'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.USAGE, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /cannot read file/);
    assert.equal(e.err.join('\n').includes('REQUIRES_FORCE'), false);
    assert.equal(e.calls.length, 0);
  });

  // Format 3 marker -> exit 8 OUTDATED_FORMAT before model resolution, state unchanged
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await writeBaseState(stateDir, { formatVersion: 3 });
    const before = await hashStateDir(stateDir);
    const argv = ['model', 'set', targetId, 'unknown-model'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
    assertStateInTemp(tmp, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assert.equal(code, EXIT.OLD_FORMAT, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /^OUTDATED_FORMAT:/m);
    assert.deepEqual(await hashStateDir(stateDir), before);
    const fmt = JSON.parse(await fsp.readFile(path.join(stateDir, 'format.json'), 'utf8'));
    assert.equal(fmt.formatVersion, 3);
  });
});
