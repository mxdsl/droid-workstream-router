import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME,
} from '../workstream-router/bin/state.mjs';
import { buildMessage, pathMod } from '../workstream-router/bin/delivery.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { assertStateInTemp, normPath } from '../test-helpers/state-paths.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid, makeFakeFetch, msgsPath, sessPath } from '../test-helpers/session-api.mjs';
import { makeStateAccessRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { hashStateDir } from '../test-helpers/state-snapshots.mjs';

// Failing seam tests (S12: E1, A1, A2) freezing state format version 4 and status state creation.
// Every test injects home through deps.os into a fresh temp dir and verifies resolveStateDir lies inside it.

const IS_MAC = process.platform === 'darwin';
const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '',
].join('\n');

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-v4-'));
  try {
    return await fn(tmp);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(tmp, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100, fsOverrides = {},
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
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, PATH: defaultBin, ...env },
    fetch: recFetch.fetch,
    execFile: async () => ({ stdout: HELP_MODELS, stderr: '' }),
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return {
    deps, out, err, stateDir,
    fsAll: recFs.all, stateAccesses: recFs.stateAccesses,
    calls: recFetch.calls,
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

function makeModelCheckRoutes(targetId, model = 'model-orch') {
  let checkText = null;
  return {
    [`PATCH ${sessPath(targetId)}`]: { status: 200, json: { ok: true } },
    [`POST ${msgsPath(targetId)}`]: (rec) => {
      if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) checkText = rec.body.text;
      return { status: 200, json: { ok: true } };
    },
    [`GET ${msgsPath(targetId)}`]: () => ({
      status: 200,
      json: {
        messages: checkText
          ? [
            { role: 'user', seq: 1, text: checkText },
            { role: 'assistant', seq: 2, modelId: model, text: 'ok' },
          ]
          : [],
        pagination: { hasMore: false, nextCursor: null },
      },
    }),
  };
}

async function writeFullVersionedState(stateDir, version, {
  stateDirId = uid(901), hostComputerId = 'comp-a',
} = {}) {
  const mainId = uid(1), childId = uid(2), projId = uid(10), evId = uid(20);
  const { header, body } = buildMessage({ typ: 'MSG', eventId: evId, target: childId, text: 'archived msg' });
  const files = {
    'format.json': {
      formatVersion: version, stateDirId,
      ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
      x2: { keep: 'format' },
    },
    'config.json': { formatVersion: version, hostComputerId, x2: { keep: 'config' } },
    [`projects/${projId}.json`]: {
      formatVersion: version, projectId: projId, name: 'DemoProj', status: 'ACTIVE',
      stateHost: hostComputerId, stateDirId,
      main: { roleId: uid(11), sessionId: mainId },
      slots: [], questions: [], ledger: {}, x2: { keep: 'project' },
    },
    [`outbox/${evId}.json`]: {
      formatVersion: version, eventId: evId, typ: 'MSG', kind: 'free',
      target: { sessionId: childId, name: 'Child' }, header, body,
      createdAt: new Date(T0 - 30 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 30 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 30 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 30 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      state: 'DONE', endState: 'CONFIRMED', log: [], x2: { keep: 'outbox' },
    },
    [`sessions/${childId}.json`]: {
      formatVersion: version, membership: null, ledger: {}, x2: { keep: 'session' },
    },
  };
  for (const [rel, data] of Object.entries(files)) {
    await writeJson(path.join(stateDir, ...rel.split('/')), data);
  }
  return files;
}

// ===========================================================================
// S12c: A1 — wsr status without target and without --dry creates missing state
// ===========================================================================

test('sofort S12c: wsr status on missing state takes OS lock, creates format.json (format 4) and nothing else, prints no open events; second call changes nothing', { skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withTempHome(async (tmp) => {
    const e1 = makeEnv(tmp);
    const stateDir = assertStateInTemp(tmp, ['status'], e1.deps);
    assert.equal(fs.existsSync(stateDir), false, 'state dir must start absent');

    const code1 = await runCli(['status'], e1.deps);
    assert.equal(code1, EXIT.OK, JSON.stringify(e1.err));
    assert.deepEqual(e1.out, ['no open events']);
    assert.deepEqual(e1.err, []);
    assert.equal(e1.calls.length, 0);

    // Recorder proves acquireLock ran (lstat of <state>/locks on both platforms; open state.lck on macOS)
    const locksPath = path.join(stateDir, 'locks');
    assert.equal(
      e1.stateAccesses.some((a) => a.op === 'lstat' && normPath(a.path) === normPath(locksPath)),
      true,
      `status must take OS lock (expected lstat of ${locksPath}), saw: ${JSON.stringify(e1.stateAccesses)}`,
    );
    if (IS_MAC) {
      const lckPath = path.join(locksPath, 'state.lck');
      assert.equal(
        e1.stateAccesses.some((a) => a.op === 'open' && normPath(a.path) === normPath(lckPath)),
        true,
        `macOS status must open ${lckPath}`,
      );
    }

    assert.equal(fs.existsSync(stateDir), true, 'status must create state directory');
    const fmt = await readJson(path.join(stateDir, 'format.json'));
    assert.equal(fmt.formatVersion, FORMAT_VERSION, `format.json must have formatVersion ${FORMAT_VERSION}, got ${fmt.formatVersion}`);
    assert.equal(typeof fmt.stateDirId === 'string' && fmt.stateDirId.length > 0, true);
    if (CODE_VERSION) assert.equal(fmt.codeVersion, CODE_VERSION);

    const afterFirst = await hashStateDir(stateDir);
    const allowedFiles = IS_MAC ? ['format.json', 'locks/state.lck'] : ['format.json'];
    for (const rel of afterFirst.files) {
      assert.equal(
        allowedFiles.includes(rel),
        true,
        `unexpected file created by status: ${rel} (all files: ${JSON.stringify(afterFirst.files)})`,
      );
    }
    assert.equal(afterFirst.files.includes('format.json'), true);
    assert.equal(fs.existsSync(path.join(stateDir, 'config.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'projects')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'outbox')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'sessions')), false);

    // Second call changes nothing
    const e2 = makeEnv(tmp);
    assertStateInTemp(tmp, ['status'], e2.deps);
    const code2 = await runCli(['status'], e2.deps);
    assert.equal(code2, EXIT.OK, JSON.stringify(e2.err));
    assert.deepEqual(e2.out, ['no open events']);
    assert.deepEqual(await hashStateDir(stateDir), afterFirst);
  });
});

// ===========================================================================
// S12d: A1 race — marker appears between first check and OS lock
// ===========================================================================

test('sofort S12d: wsr status re-reads format.json under lock when a current-format marker appears before lock acquisition (preserves stateDirId)', { skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withTempHome(async (tmp) => {
    const racedStateDirId = uid(700 + FORMAT_VERSION);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const locksPath = path.join(stateDir, 'locks');
    let triggered = false;
    let racedFiles = null;

    const e = makeEnv(tmp, {
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!triggered && normPath(p) === normPath(locksPath)) {
            triggered = true;
            racedFiles = await writeFullVersionedState(stateDir, FORMAT_VERSION, {
              stateDirId: racedStateDirId,
              hostComputerId: 'comp-race',
            });
          }
          return orig(p, ...rest);
        },
      },
    });
    assertStateInTemp(tmp, ['status'], e.deps);
    assert.equal(fs.existsSync(stateDir), false);

    const code = await runCli(['status'], e.deps);
    assert.equal(triggered, true, 'format race trigger on first lstat(locks) did not fire');
    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.deepEqual(e.out, ['no open events']);

    const fmtAfter = await readJson(path.join(stateDir, 'format.json'));
    assert.equal(fmtAfter.formatVersion, FORMAT_VERSION);
    assert.equal(fmtAfter.stateDirId, racedStateDirId);
    for (const [rel, prev] of Object.entries(racedFiles)) {
      const after = await readJson(path.join(stateDir, ...rel.split('/')));
      assert.deepEqual(after, prev, `${rel} fields changed`);
    }
  });
});

// ===========================================================================
// S12e-f: A2 — commands that must NOT create a missing state directory
// ===========================================================================

test('sofort S12e: without state dir, status <target>, own model set --dry, and tick create no state directory (controls)', async () => {
  const ownId = uid(1), targetId = uid(2);

  // 1) status <target>
  await withTempHome(async (tmp) => {
    const argv = ['status', targetId];
    const e = makeEnv(tmp, {
      routes: {
        [`GET ${sessPath(targetId)}`]: { status: 200, json: { sessionId: targetId, title: 'Peer', status: 'idle' } },
        [`GET ${msgsPath(targetId)}`]: { status: 200, json: { messages: [] } },
      },
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    assert.equal(fs.existsSync(stateDir), false);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal(fs.existsSync(stateDir), false, 'status <target> must not create state directory');
  });

  // 2) model set <ownId> <m> --dry
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', ownId, 'model-orch', '--dry'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: ownId } });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    assert.equal(fs.existsSync(stateDir), false);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal(fs.existsSync(stateDir), false, 'model set --dry must not create state directory');
  });

  // 3) tick
  await withTempHome(async (tmp) => {
    const argv = ['tick'];
    const e = makeEnv(tmp);
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    assert.equal(fs.existsSync(stateDir), false);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal(fs.existsSync(stateDir), false, 'tick without existing state must not create state directory');
  });
});

test('sofort S12f: without state dir, model set (with --force, own session, --dry --force) and M4 rejection create no state directory', async () => {
  const ownId = uid(1), targetId = uid(2);

  // 1) model set foreign with --force (PATCH + CHECK via stub)
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', targetId, 'model-orch', '--force'];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: ownId },
      routes: makeModelCheckRoutes(targetId, 'model-orch'),
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    assert.equal(fs.existsSync(stateDir), false);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().length, 1);
    assert.equal(fs.existsSync(stateDir), false, 'model set --force must not create state directory');
  });

  // 2) model set own session (PATCH without CHECK)
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', ownId, 'model-orch'];
    const e = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: ownId },
      routes: { [`PATCH ${sessPath(ownId)}`]: { status: 200, json: { ok: true } } },
    });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    assert.equal(fs.existsSync(stateDir), false);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().length, 0);
    assert.equal(fs.existsSync(stateDir), false, 'own model set must not create state directory');
  });

  // 3) model set foreign --dry --force
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', targetId, 'model-orch', '--dry', '--force'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: ownId } });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    assert.equal(fs.existsSync(stateDir), false);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    assert.equal(fs.existsSync(stateDir), false, 'model set --dry --force must not create state directory');
  });

  // 4) M4 rejection (foreign model set without --force)
  await withTempHome(async (tmp) => {
    const argv = ['model', 'set', targetId, 'model-orch'];
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: ownId } });
    const stateDir = assertStateInTemp(tmp, argv, e.deps);
    assert.equal(fs.existsSync(stateDir), false);
    assert.equal(await runCli(argv, e.deps), EXIT.REJECTED, JSON.stringify(e.err));
    assert.match(e.err.join('\n'), /^REQUIRES_FORCE: /);
    assert.equal(fs.existsSync(stateDir), false, 'M4 rejection must not create state directory');
  });
});
