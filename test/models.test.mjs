import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as nodeExecFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CHECK_TEXT, MODEL_CACHE_FILE, ModelError, POLL_LIMIT_MS, POLL_SCHEDULE_MS,
  customModelIds, findProgram, readCheckAnswer, resolveModel, verifyModel,
} from '../workstream-router/bin/models.mjs';
import { createRest } from '../workstream-router/bin/rest.mjs';
import { buildMessage, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { fixedPrefixUid as uid } from '../test-helpers/session-api.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';

const FIX_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const HELP_MAC = await fsp.readFile(path.join(FIX_DIR, 'droid-exec-help-macos.txt'), 'utf8');
const HELP_WIN = await fsp.readFile(path.join(FIX_DIR, 'droid-exec-help-windows.txt'), 'utf8');
const SET_MAC = await fsp.readFile(path.join(FIX_DIR, 'settings-macos.json'), 'utf8');
const SET_WIN = await fsp.readFile(path.join(FIX_DIR, 'settings-windows.json'), 'utf8');

const FAKE_KEY = 'test-key-not-real';

function settingsPathOf(home, platform = process.platform) {
  return pathMod(platform).join(home, '.' + 'factory', 'settings.json');
}

async function writeSettings(home, content) {
  const file = settingsPathOf(home, process.platform);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  return file;
}

function makeFakeFetch(routes = {}, onCall) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = {
      method, url, path: u.pathname, query: u.search,
      params: Object.fromEntries(u.searchParams.entries()), headers, body, signal: init.signal,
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

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mod-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

function makeEnv(tmp, {
  routes = {}, env = {}, platform = process.platform, defaultPath = true,
  clock, uuidStart = 100, helpText = HELP_MAC,
  execFile, fsOverrides, onFetch, restOptions,
} = {}) {
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedFsOverrides = {
    stat: async (orig, p, ...rest) => (p === defaultProg ? { isFile: () => true } : orig(p, ...rest)),
    access: async (orig, p, ...rest) => (p === defaultProg ? undefined : orig(p, ...rest)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(mergedFsOverrides);
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [], execCalls = [], sleeps = [];
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  let seq = uuidStart;
  const fakeExec = async (cmd, args, opts) => {
    execCalls.push({ cmd, args, opts });
    if (execFile) return execFile(cmd, args, opts);
    if (args?.[0] === 'exec' && args?.[1] === '-m') {
      throw Object.assign(new Error('Command failed'), {
        code: 1,
        stdout: '',
        stderr: `Invalid model: ${args[2]}\n`,
      });
    }
    return { stdout: helpText };
  };
  const fakeSleep = async (ms) => { sleeps.push(ms); clk.t += ms; };
  const hasPathKey = Object.keys(env).some((k) => (platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...(defaultPath && !hasPathKey ? { PATH: defaultBin } : {}), ...env },
    fetch: recFetch.fetch,
    execFile: fakeExec,
    sleep: fakeSleep,
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(restOptions ? { restOptions } : {}),
  };
  return {
    deps, out, err, clock: clk, stateDir: path.join(tmp, STATE_DIR_NAME), programPath: defaultProg,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    execCalls, sleeps,
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
  };
}

function makeStandardRoutes(targetId, { answerModelId, historyFn, patchSpec, postSpec, executeSpec } = {}) {
  let sentBody = null;
  const routes = {
    [`PATCH /api/v0/sessions/${targetId}`]: patchSpec ?? { status: 200, json: { ok: true } },
    [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
      sentBody = rec.body?.text ?? null;
      return typeof postSpec === 'function' ? postSpec(rec) : (postSpec ?? { status: 200, json: { ok: true } });
    },
    'POST /api/v0/droid/execute': (rec) => {
      sentBody = rec.body?.prompt ?? null;
      return typeof executeSpec === 'function' ? executeSpec(rec) : (executeSpec ?? { status: 200, json: { ok: true } });
    },
    [`GET /api/v0/sessions/${targetId}/messages`]: (rec) => {
      if (historyFn) return historyFn(rec, sentBody);
      return {
        status: 200,
        json: {
          messages: [
            { seq: 2, role: 'assistant', modelId: answerModelId, text: 'ok' },
            { seq: 1, role: 'user', text: sentBody },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      };
    },
  };
  return { routes, getSentBody: () => sentBody };
}

// The ids the CLI takes from the help text. The temp home has no settings file and the fake probe refuses every id.
async function listedIds(helpText, others = []) {
  return withTempHome(async (tmp) => {
    const { deps } = makeEnv(tmp, { helpText });
    const firstWords = helpText.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[0]);
    const ids = [];
    for (const id of new Set([...firstWords, ...others])) {
      try { ids.push(await resolveModel(id, deps)); } catch (err) { assert.equal(err.code, 'UNKNOWN_MODEL', id); }
    }
    return ids;
  });
}

test('Fixtures, both hosts: ids from the help text, trap ids, custom ids, settings-only id, missing id entries, CRLF', async () => {
  const macIds = await listedIds(HELP_MAC);
  const winIds = await listedIds(HELP_WIN);
  const macAvail = macIds.filter((id) => !id.startsWith('custom:'));
  const winAvail = winIds.filter((id) => !id.startsWith('custom:'));
  assert.equal(macAvail.length, 61);
  assert.equal(winAvail.length, 61);
  assert.deepEqual(macAvail, winAvail);

  for (const [host, helpText, setRaw] of [['macos', HELP_MAC, SET_MAC], ['windows', HELP_WIN, SET_WIN]]) {
    const traps = ['custom:deepseek-v3', 'custom:qwen-turbo', 'gpt-5', 'Opus', 'Auto Model', '-', 'Fable 5.1'];
    const lfIds = await listedIds(helpText.replace(/\r\n/g, '\n'), traps);
    const crlfIds = await listedIds(helpText.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), traps);
    assert.deepEqual(crlfIds, lfIds, `${host}: CRLF must match LF`);

    for (const trap of traps) {
      assert.equal(lfIds.includes(trap), false, `${host}: trap ${trap} must not be known`);
    }

    await withTempHome(async (tmp) => {
      const targetId = uid(1);
      const settingsObj = JSON.parse(setRaw);
      settingsObj.customModels.push({ id: 'custom:only-in-settings:model-1', displayName: 'Settings Only' });
      await writeSettings(tmp, settingsObj);
      const sharedCustom = 'custom:example-a:model-b-5-5';
      for (const m of [sharedCustom, 'custom:only-in-settings:model-1', 'auto']) {
        const r = makeStandardRoutes(targetId, { answerModelId: m });
        const e = makeEnv(tmp, { helpText, routes: r.routes });
        assert.equal(await runCli(['model', 'set', targetId, m, '--force'], e.deps), EXIT.OK, `${host}: ${m}`);
        assert.deepEqual(e.out, [`model set: ok modelId=${m}`]);
      }
      const eRes = makeEnv(tmp, { helpText });
      assert.equal(await resolveModel(sharedCustom, eRes.deps), sharedCustom);
      for (const trap of ['custom:deepseek-v3', 'custom:qwen-turbo', 'Opus 5.5', 'Auto Model']) {
        await assert.rejects(() => resolveModel(trap, eRes.deps), (err) => err instanceof ModelError && err.code === 'UNKNOWN_MODEL' && err.exitCode === 2);
      }
    });
  }

  // The four macOS settings entries without id contribute nothing and cause no error
  const macSettings = JSON.parse(SET_MAC);
  assert.equal(macSettings.customModels.slice(0, 4).every((x) => !('id' in x)), true);
  assert.equal(customModelIds(macSettings).length, macSettings.customModels.length - 4);
  assert.deepEqual(customModelIds({ customModels: [null, 42, {}, { id: '' }, { id: 123 }, { id: 'custom:ok' }] }), ['custom:ok']);
});

test('Interpretation 1 (ids only): display name, case, trailing space, prefix, custom:, tier alias, wildcard -> exit 2, 0 fetch', async () => {
  await withTempHome(async (tmp) => {
    await writeSettings(tmp, SET_MAC);
    const targetId = uid(1);
    const badInputs = [
      'Opus 5.5',
      'Auto Model',
      'CLAUDE-OPUS-5-5',
      'claude-opus-5-5 ',
      'claude-opus',
      'custom:',
      'anthropic-latest-premium',
      'claude-opus-*',
      'gpt-*-sol',
    ];
    for (const bad of badInputs) {
      const e = makeEnv(tmp, { helpText: HELP_MAC });
      assert.equal(await runCli(['model', 'set', targetId, bad], e.deps), EXIT.USAGE, `input "${bad}"`);
      assert.equal(e.calls.length, 0);
      assert.match(e.err.join('\n'), /UNKNOWN_MODEL/);
      assert.equal(e.err.join('\n').includes(bad), false, `stderr must not echo "${bad}"`);
    }
  });
});

test('Interpretation 2 (exit code): mismatch, unreadable, no answer -> exit 1; success -> exit 0', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const model = 'claude-opus-5-5';

    // Success -> exit 0
    const rOk = makeStandardRoutes(targetId, { answerModelId: model });
    const eOk = makeEnv(tmp, { routes: rOk.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eOk.deps), EXIT.OK);
    assert.deepEqual(eOk.out, [`model set: ok modelId=${model}`]);

    // Mismatch -> exit 1
    const rMis = makeStandardRoutes(targetId, { answerModelId: 'gpt-5.4' });
    const eMis = makeEnv(tmp, { routes: rMis.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eMis.deps), EXIT.FAIL);
    assert.deepEqual(eMis.out, ['model set: MODEL_FAILED(MISMATCH)']);

    // Unreadable -> exit 1
    const rUnr = makeStandardRoutes(targetId, { answerModelId: '' });
    const eUnr = makeEnv(tmp, { routes: rUnr.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eUnr.deps), EXIT.FAIL);
    assert.deepEqual(eUnr.out, ['model set: MODEL_FAILED(UNREADABLE)']);

    // No answer within 5 minutes (22 reads) -> exit 1
    const rNone = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({ status: 200, json: { messages: [{ seq: 1, role: 'user', text: sentBody }] } }),
    });
    const eNone = makeEnv(tmp, { routes: rNone.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eNone.deps), EXIT.FAIL);
    assert.deepEqual(eNone.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.equal(eNone.gets().length, 22);
    assert.equal(eNone.sleeps.length, 22);
  });
});

test('Interpretation 3 (CHECK not stored): 0 mutating fs calls, no outbox file, fresh uuid e, p=-, r=-, valid/invalid FACTORY_SESSION_ID', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), ownId = uid(2), model = 'claude-opus-5-5';
    const r1 = makeStandardRoutes(targetId, { answerModelId: model });
    const e1 = makeEnv(tmp, { routes: r1.routes, env: { FACTORY_SESSION_ID: ownId }, uuidStart: 500 });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e1.deps), EXIT.OK);
    assert.equal(e1.fsMutating.length, 0);
    await assert.rejects(() => fsp.access(path.join(e1.stateDir, 'outbox')));

    const hdr1 = parseHeader(e1.posts()[0].body.text.split('\n')[0]);
    assert.equal(hdr1.typ, 'CHECK');
    assert.equal(hdr1.eventId, uid(501));
    assert.equal(hdr1.projectId, '-');
    assert.equal(hdr1.roleId, '-');
    assert.equal(hdr1.from, ownId);
    assert.equal(hdr1.target, targetId);

    // Invalid FACTORY_SESSION_ID -> f=-
    const r2 = makeStandardRoutes(targetId, { answerModelId: model });
    const e2 = makeEnv(tmp, { routes: r2.routes, env: { FACTORY_SESSION_ID: 'not-a-uuid' }, uuidStart: 600 });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e2.deps), EXIT.OK);
    const hdr2 = parseHeader(e2.posts()[0].body.text.split('\n')[0]);
    assert.equal(hdr2.from, '-');
    assert.notEqual(hdr2.eventId, hdr1.eventId);
  });
});

test('Interpretation 4 (transport): POST /messages 404 falls back to /droid/execute and succeeds', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, {
      answerModelId: model,
      postSpec: { status: 404, json: { error: 'no messages endpoint' } },
      executeSpec: { status: 200, json: { ok: true } },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.equal(e.posts().length, 2);
    assert.equal(e.posts()[0].path, `/api/v0/sessions/${targetId}/messages`);
    assert.equal(e.posts()[1].path, '/api/v0/droid/execute');
    assert.equal(e.posts()[1].body.target.sessionId, targetId);
    assert.deepEqual(e.out, [`model set: ok modelId=${model}`]);
  });
});

test('Interpretation 4 (transport): POST /messages 404 and a failed fallback (500) end with CHECK_HTTP_500, no history read', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, {
      answerModelId: model,
      postSpec: { status: 404, json: { error: 'no messages endpoint' } },
      executeSpec: { status: 500, json: { error: 'execute failed' } },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(CHECK_HTTP_500)']);
    assert.equal(e.posts().length, 2);
    assert.equal(e.posts()[0].path, `/api/v0/sessions/${targetId}/messages`);
    assert.equal(e.posts()[1].path, '/api/v0/droid/execute');
    assert.equal(e.gets().length, 0);
    assert.equal(e.sleeps.length, 0);
  });
});

test('Interpretation 5 (history errors, F12): 403, 404, 401, 500, timeout, network end on first failing read', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const cases = [
    ['403', { status: 403, json: { error: 'forbidden' } }, 'HISTORY_HTTP_403', null],
    ['404', { status: 404, json: { error: 'not found' } }, 'HISTORY_HTTP_404', null],
    ['401', { status: 401, json: { error: 'unauth' } }, 'HISTORY_AUTH', null],
    ['500', { status: 500, json: { error: 'server' } }, 'HISTORY_HTTP_500', null],
    ['network', new TypeError('fetch failed'), 'HISTORY_NETWORK', null],
    ['timeout', 'TIMEOUT', 'HISTORY_TIMEOUT', null],
  ];
  for (const [label, spec, expectedCause] of cases) {
    await withTempHome(async (tmp) => {
      let cb = null;
      const r = makeStandardRoutes(targetId, {
        historyFn: (rec) => {
          if (spec === 'TIMEOUT') {
            return new Promise((_, reject) => {
              rec.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
              cb();
            });
          }
          return spec;
        },
      });
      const restOptions = spec === 'TIMEOUT'
        ? { setTimeout: (fn) => { cb = fn; return 1; }, clearTimeout: () => {} }
        : undefined;
      const e = makeEnv(tmp, { routes: r.routes, restOptions });
      assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL, label);
      assert.equal(e.gets().length, 1, `${label}: exactly 1 history GET`);
      assert.deepEqual(e.out, [`model set: MODEL_FAILED(${expectedCause})`], label);
    });
  }
});

test('Interpretation 6 (session argument): name, empty, malformed uuid, wrong count, unknown option -> exit 2, 0 fetch', async () => {
  await withTempHome(async (tmp) => {
    const validId = uid(1);
    const badArgvs = [
      ['model', 'set', 'my-session-name', 'claude-opus-5-5'],
      ['model', 'set', '', 'claude-opus-5-5'],
      ['model', 'set', '11111111-1111-1111-1111-11111111111g', 'claude-opus-5-5'],
      ['model', 'set', validId, ''],
      ['model', 'set', validId],
      ['model', 'set', validId, 'claude-opus-5-5', 'extra'],
      ['model', 'set', validId, 'claude-opus-5-5', '--limit', '5'],
      ['model', 'set', validId, 'claude-opus-5-5', '--yes'],
      ['model', 'set', validId, 'claude-opus-5-5', '--unknown'],
    ];
    for (const argv of badArgvs) {
      const e = makeEnv(tmp);
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, JSON.stringify(argv));
      assert.equal(e.calls.length, 0);
      assert.equal(e.execCalls.length, 0);
    }
  });
});

test('Interpretation 7 (CHECK text): POST body equals buildMessage with CHECK_TEXT and matching len/sha', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), ownId = uid(2), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeEnv(tmp, { routes: r.routes, env: { FACTORY_SESSION_ID: ownId }, uuidStart: 700 });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    const expected = buildMessage({
      typ: 'CHECK', eventId: uid(701), projectId: '-', from: ownId, target: targetId, roleId: '-', name: '-', text: CHECK_TEXT,
    });
    assert.equal(e.posts()[0].body.text, expected.body);
    const hdr = parseHeader(e.posts()[0].body.text.split('\n')[0]);
    assert.equal(hdr.len, expected.len);
    assert.equal(hdr.sha, expected.sha);
  });
});

test('Interpretation 8 (local process): fixed command/args/timeout/no shell, timeout rejects exit 1, model arg never passed', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const eOk = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eOk.deps), EXIT.OK);
    assert.equal(eOk.execCalls.length, 1);
    assert.equal(eOk.execCalls[0].cmd, eOk.programPath);
    assert.equal(pathMod(eOk.deps.platform).isAbsolute(eOk.execCalls[0].cmd), true);
    assert.deepEqual(eOk.execCalls[0].args, ['exec', '--help']);
    assert.equal(eOk.execCalls[0].opts.timeout, 30000);
    assert.equal(eOk.execCalls[0].opts.windowsHide, true);
    assert.equal(eOk.execCalls[0].opts.maxBuffer, 4194304);
    assert.equal('shell' in eOk.execCalls[0].opts, false);
    assert.equal(JSON.stringify(eOk.execCalls[0]).includes(model), false);

    // Timeout / rejection -> exit 1, 0 fetch, process error not leaked
    const eFail = makeEnv(tmp, {
      execFile: async () => { throw new Error('SECRET_PROC_ERR timed out'); },
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eFail.deps), EXIT.FAIL);
    assert.equal(eFail.calls.length, 0);
    assert.match(eFail.err.join('\n'), /MODELS_UNREADABLE/);
    assert.equal(eFail.err.join('\n').includes('SECRET_PROC_ERR'), false);
  });
});

test('Interpretation 9 (help failures): help output without Available Models section -> exit 1, 0 fetch', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    for (const badHelp of ['Usage: droid exec\n\nCustom Models:\n  custom:a  A\n', 'Available Models:\n\nModel details:\n  - X\n', '']) {
      const e = makeEnv(tmp, { helpText: badHelp });
      assert.equal(await runCli(['model', 'set', targetId, 'claude-opus-5-5', '--force'], e.deps), EXIT.FAIL);
      assert.equal(e.calls.length, 0);
      assert.match(e.err.join('\n'), /MODELS_UNREADABLE/);
    }
  });
});

test('F12 PATCH errors: 400, 404, 500, timeout -> MODEL_FAILED(PATCH_...), exit 1, no POST, no GET', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const cases = [
    ['400', { status: 400, json: { error: 'bad' } }, 'PATCH_HTTP_400'],
    ['404', { status: 404, json: { error: 'missing' } }, 'PATCH_HTTP_404'],
    ['500', { status: 500, json: { error: 'boom' } }, 'PATCH_HTTP_500'],
    ['timeout', 'TIMEOUT', 'PATCH_TIMEOUT'],
  ];
  for (const [label, spec, expectedCause] of cases) {
    await withTempHome(async (tmp) => {
      let cb = null;
      const r = makeStandardRoutes(targetId, {
        patchSpec: spec === 'TIMEOUT'
          ? (rec) => new Promise((_, reject) => {
            rec.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            cb();
          })
          : spec,
      });
      const restOptions = spec === 'TIMEOUT'
        ? { setTimeout: (fn) => { cb = fn; return 1; }, clearTimeout: () => {} }
        : undefined;
      const e = makeEnv(tmp, { routes: r.routes, restOptions });
      assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL, label);
      assert.deepEqual(e.out, [`model set: MODEL_FAILED(${expectedCause})`], label);
      assert.equal(e.patches().length, 1);
      assert.equal(e.posts().length, 0);
      assert.equal(e.gets().length, 0);
    });
  }
});

test('F12 mismatch: first answer has wrong modelId, later assistant message has right one -> still MISMATCH', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 12, role: 'assistant', modelId: model, text: 'later right' },
            { seq: 11, role: 'assistant', modelId: 'gpt-5.4', text: 'first wrong' },
            { seq: 10, role: 'user', text: sentBody },
          ],
        },
      }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(MISMATCH)']);
  });
});

test('F67 evaluation: real-capture shapes, 3rd-read answer, UNREADABLE variants, assistant CHECK ignored, non-JSON/missing messages -> 19 reads', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';

  // Complex real-capture shape + answer appears only on 3rd read
  await withTempHome(async (tmp) => {
    let readCount = 0;
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => {
        readCount += 1;
        const base = [
          { seq: 7, role: 'user', createdAt: '2026-05-01T12:00:02.000Z', parentId: 'other-2', text: 'injected 2' },
          { seq: 6, role: 'user', createdAt: '2026-05-01T12:00:00.000Z', parentId: 'other-1', text: 'same createdAt as CHECK' },
          { seq: 5, role: 'user', createdAt: 1777636800000, parentId: 'root', content: [{ type: 'text', text: sentBody }] },
          { seq: 4, role: 'assistant', modelId: model, createdAt: 1777636740000, content: [{ type: 'text', text: 'before CHECK' }] },
        ];
        if (readCount >= 3) {
          base.unshift({
            seq: 8, role: 'assistant', modelId: model, reasoningEffort: 'high', createdAt: 1777636805000,
            parentId: 'unrelated-parent', content: [{ type: 'text', text: 'reply' }],
          });
        }
        return { status: 200, json: { messages: base, pagination: { hasMore: false, nextCursor: null } } };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.equal(e.gets().length, 3);
    assert.deepEqual(e.sleeps, [1000, 2000, 4000]);
    assert.deepEqual(e.out, [`model set: ok modelId=${model}`]);
  });

  // Assistant before CHECK with right model must not count when no answer follows
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 5, role: 'user', text: sentBody },
            { seq: 4, role: 'assistant', modelId: model, text: 'earlier assistant' },
          ],
        },
      }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.equal(e.gets().length, 22);
  });

  // UNREADABLE: missing modelId, number, object
  for (const badAnswer of [
    { seq: 6, role: 'assistant', text: 'no modelId' },
    { seq: 6, role: 'assistant', modelId: 123, text: 'number modelId' },
    { seq: 6, role: 'assistant', modelId: { id: model }, text: 'object modelId' },
  ]) {
    await withTempHome(async (tmp) => {
      const r = makeStandardRoutes(targetId, {
        historyFn: (_rec, sentBody) => ({
          status: 200,
          json: { messages: [badAnswer, { seq: 5, role: 'user', text: sentBody }] },
        }),
      });
      const e = makeEnv(tmp, { routes: r.routes });
      assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
      assert.deepEqual(e.out, ['model set: MODEL_FAILED(UNREADABLE)']);
    });
  }

  // CHECK header only inside assistant message does not count as CHECK
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 6, role: 'assistant', modelId: model, text: 'ok' },
            { seq: 5, role: 'assistant', modelId: model, text: sentBody },
          ],
        },
      }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.equal(e.gets().length, 22);
  });

  // History body not JSON fails closed immediately with HISTORY_INVALID_JSON (1 read)
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, { historyFn: () => ({ status: 200, text: 'not-json{{' }) });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(HISTORY_INVALID_JSON)']);
    assert.equal(e.gets().length, 1);
  });

  // History body valid JSON with messages missing -> keeps polling and ends NO_RESPONSE after exactly 22 reads
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, { historyFn: () => ({ status: 200, json: { ok: true } }) });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.equal(e.gets().length, 22);
  });
});

test('Paging: page 2 CHECK+answer, stop on page 1 when CHECK found, 4-page cap, 403 on page 2, unordered seq', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const cursorTok = 'opaque/cursor+val==123';

  // CHECK and answer on page 2
  await withTempHome(async (tmp) => {
    const page1Msgs = Array.from({ length: 50 }, (_, i) => ({ seq: 100 - i, role: 'user', text: `newer-${i}` }));
    const r = makeStandardRoutes(targetId, {
      historyFn: (rec, sentBody) => {
        if (!rec.params.cursor) {
          return { status: 200, json: { messages: page1Msgs, pagination: { hasMore: true, nextCursor: cursorTok } } };
        }
        assert.equal(rec.params.cursor, cursorTok);
        return {
          status: 200,
          json: {
            messages: [
              { seq: 49, role: 'assistant', modelId: model, text: 'ans' },
              { seq: 48, role: 'user', text: sentBody },
            ],
            pagination: { hasMore: false, nextCursor: null },
          },
        };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.equal(e.gets().length, 2);
    assert.equal(e.gets()[1].params.cursor, cursorTok);
  });

  // CHECK on page 1 -> no second page although hasMore is true
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 2, role: 'assistant', modelId: model, text: 'ok' },
            { seq: 1, role: 'user', text: sentBody },
          ],
          pagination: { hasMore: true, nextCursor: 'should-not-fetch' },
        },
      }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.equal(e.gets().length, 1);
  });

  // hasMore true on every page without CHECK -> exactly 4 GETs per round (88 total)
  await withTempHome(async (tmp) => {
    let n = 0;
    const r = makeStandardRoutes(targetId, {
      historyFn: () => ({
        status: 200,
        json: { messages: [{ seq: ++n, role: 'user', text: 'other' }], pagination: { hasMore: true, nextCursor: `c-${n}` } },
      }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.equal(e.gets().length, 88);
  });

  // 403 on page 2 -> HISTORY_HTTP_403 immediately
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, {
      historyFn: (rec) => (rec.params.cursor
        ? { status: 403, json: { error: 'denied' } }
        : { status: 200, json: { messages: [{ seq: 50, role: 'user', text: 'x' }], pagination: { hasMore: true, nextCursor: 'p2' } } }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(HISTORY_HTTP_403)']);
    assert.equal(e.gets().length, 2);
  });

  // Out-of-order seq list (9, 7, 8, 6 and 9, 8, 7, 6): lowest seq > CHECK wins regardless of array position
  await withTempHome(async (tmp) => {
    const rOk = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 9, role: 'user', text: 'later' },
            { seq: 7, role: 'assistant', modelId: model, text: 'first by seq' },
            { seq: 8, role: 'assistant', modelId: 'gpt-5.4', text: 'second by seq' },
            { seq: 6, role: 'user', text: sentBody },
          ],
        },
      }),
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], makeEnv(tmp, { routes: rOk.routes }).deps), EXIT.OK);

    const rBad = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 9, role: 'user', text: 'later' },
            { seq: 8, role: 'assistant', modelId: model, text: 'second by seq' },
            { seq: 7, role: 'assistant', modelId: 'gpt-5.4', text: 'first by seq' },
            { seq: 6, role: 'user', text: sentBody },
          ],
        },
      }),
    });
    const eBad = makeEnv(tmp, { routes: rBad.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eBad.deps), EXIT.FAIL);
    assert.deepEqual(eBad.out, ['model set: MODEL_FAILED(MISMATCH)']);
  });
});

test('User message traps, non-numeric seq ignored, first UNREADABLE not repaired by later assistant', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';

  // User message carrying modelId and user message quoting header are not taken as answer; non-numeric seq ignored
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => {
        const hdrLine = sentBody.split('\n')[0];
        return {
          status: 200,
          json: {
            messages: [
              { seq: 15, role: 'assistant', modelId: model, text: 'real answer' },
              { seq: '12', role: 'assistant', modelId: 'gpt-5.4', text: 'string seq ignored' },
              { seq: 11.5, role: 'assistant', modelId: 'gpt-5.4', text: 'float seq ignored' },
              { role: 'assistant', modelId: 'gpt-5.4', text: 'missing seq ignored' },
              { seq: 13, role: 'user', modelId: 'gpt-5.4', text: `quoted:\n${hdrLine}` },
              { seq: 11, role: 'user', modelId: model, text: 'user with modelId' },
              { seq: 10, role: 'user', text: sentBody },
            ],
          },
        };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.deepEqual(e.out, [`model set: ok modelId=${model}`]);
  });

  // First answer without string modelId gives UNREADABLE even when later assistant has right modelId
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 12, role: 'assistant', modelId: model, text: 'later ok' },
            { seq: 11, role: 'assistant', modelId: null, text: 'first unreadable' },
            { seq: 10, role: 'user', text: sentBody },
          ],
        },
      }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(UNREADABLE)']);
  });
});

test('F52 and call order: 1 PATCH { sessionSettings: { model } }, 1 CHECK POST (no WORK/ASSIGN), then history GET', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);

    assert.equal(e.patches().length, 1);
    assert.deepEqual(e.patches()[0].body, { sessionSettings: { model } });
    assert.equal(e.posts().length, 1);
    const postText = e.posts()[0].body.text;
    assert.match(postText, /^\[wsr\/1 CHECK /);
    assert.equal(/^\[wsr\/1 (?:WORK|ASSIGN) /m.test(postText), false);
    assert.deepEqual(e.calls.slice(0, 3).map((c) => c.method), ['PATCH', 'POST', 'GET']);
  });
});

test('Preconditions: missing key, bad base URL, higher formatVersion, due outbox retry + unknown model, --dry', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';

  // Missing API key -> exit 1, no PATCH, no POST
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: { FACTORY_API_KEY: '' } });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.equal(e.patches().length, 0);
    assert.equal(e.posts().length, 0);
    assert.match(e.err.join('\n'), /NO_KEY/);
  });

  // Invalid base URL -> exit 2
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: { FACTORY_API_BASE_URL: 'http://insecure.example.invalid' } });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.USAGE);
    assert.equal(e.calls.length, 0);
    assert.match(e.err.join('\n'), /BAD_BASE/);
  });

  // State dir with higher formatVersion -> exit 5, 0 fetch calls
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(path.join(stateDir, 'format.json'), JSON.stringify({ formatVersion: FORMAT_VERSION + 1, stateDirId: uid(9) }));
    const e = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.VERSION);
    assert.equal(e.calls.length, 0);
  });

  // Due outbox retry + unknown model -> exit 2, 0 POST, 0 PATCH
  await withTempHome(async (tmp) => {
    const outboxDir = path.join(tmp, STATE_DIR_NAME, 'outbox');
    await fsp.mkdir(outboxDir, { recursive: true });
    const evId = uid(50);
    const { header, body } = buildMessage({ typ: 'MSG', eventId: evId, target: targetId, text: 'retry me' });
    await fsp.writeFile(path.join(outboxDir, `${evId}.json`), JSON.stringify({
      formatVersion: FORMAT_VERSION, eventId: evId, typ: 'MSG', kind: 'free',
      target: { sessionId: targetId, name: 'T' }, header, body,
      createdAt: '2026-05-01T11:00:00.000Z', firstAttemptAt: '2026-05-01T11:00:00.000Z',
      deadlineAt: '2026-05-01T12:30:00.000Z',
      attempts: [{ k: 1, at: '2026-05-01T11:00:00.000Z', endpoint: 'messages', class: '404', status: 404, errno: null }],
      state: 'OPEN', endState: null, log: [],
    }));
    const e = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, 'unknown-model-id'], e.deps), EXIT.USAGE);
    assert.equal(e.posts().length, 0);
    assert.equal(e.patches().length, 0);
    assert.equal(e.fsMutating.length, 0);
  });

  // --dry -> 0 PATCH, 0 POST, exit 0
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, model, '--dry', '--force'], e.deps), EXIT.OK);
    assert.equal(e.patches().length, 0);
    assert.equal(e.posts().length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.ok(e.out.includes('dry: would run model set'));
  });
});

test('Settings file: absent, invalid JSON (no leak), customModels not an array', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';

  // Absent settings file -> help ids still resolve
  await withTempHome(async (tmp) => {
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
  });

  // Invalid JSON -> exit 1, 0 fetch, nothing from file in error text
  await withTempHome(async (tmp) => {
    await writeSettings(tmp, '{ "apiKey": "SECRET_FILE_MARKER_99", invalid');
    const e = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.equal(e.calls.length, 0);
    assert.match(e.err.join('\n'), /SETTINGS_UNREADABLE/);
    assert.equal(e.err.join('\n').includes('SECRET_FILE_MARKER_99'), false);
  });

  // Non-ENOENT fs error reading settings -> exit 1, 0 fetch, fs error message not leaked
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, {
      fsOverrides: {
        readFile: async (orig, p, ...rest) => {
          if (String(p).endsWith('settings.json')) throw Object.assign(new Error('SECRET_FS_PATH denied'), { code: 'EACCES' });
          return orig(p, ...rest);
        },
      },
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.equal(e.calls.length, 0);
    assert.match(e.err.join('\n'), /SETTINGS_UNREADABLE/);
    assert.equal(e.err.join('\n').includes('SECRET_FS_PATH'), false);
  });

  // customModels not an array -> no ids from it, no error
  await withTempHome(async (tmp) => {
    await writeSettings(tmp, { customModels: { id: 'custom:not-an-array' } });
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const eOk = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eOk.deps), EXIT.OK);

    const eBad = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, 'custom:not-an-array'], eBad.deps), EXIT.USAGE);
  });
});

test('Secrets and answer-text spoofing: settings apiKey/baseUrl, error body marker, and API key never leak', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const markerKey = 'MARKER_SETTINGS_SECRET_KEY';
  const markerUrl = 'https://marker-secret-base.invalid/v1';
  const markerErr = 'MARKER_SERVICE_ERR_BODY';
  const settingsData = {
    customModels: [{ id: 'custom:sec:model', apiKey: markerKey, baseUrl: markerUrl }],
  };
  const assertNoSecrets = (e, label) => {
    const all = [...e.out, ...e.err].join('\n');
    for (const s of [markerKey, markerUrl, markerErr, FAKE_KEY]) {
      assert.equal(all.includes(s), false, `${label}: leaked ${s}`);
    }
  };

  await withTempHome(async (tmp) => {
    await writeSettings(tmp, settingsData);

    // Unknown model
    const eUnk = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, 'no-such-model'], eUnk.deps), EXIT.USAGE);
    assertNoSecrets(eUnk, 'unknown-model');

    // PATCH error carrying markers
    const rPatch = makeStandardRoutes(targetId, { patchSpec: { status: 500, text: `${markerErr} ${FAKE_KEY}` } });
    const ePatch = makeEnv(tmp, { routes: rPatch.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], ePatch.deps), EXIT.FAIL);
    assertNoSecrets(ePatch, 'patch-error');

    // CHECK error carrying markers
    const rChk = makeStandardRoutes(targetId, { postSpec: { status: 500, text: `${markerErr} ${FAKE_KEY}` } });
    const eChk = makeEnv(tmp, { routes: rChk.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eChk.deps), EXIT.FAIL);
    assert.deepEqual(eChk.out, ['model set: MODEL_FAILED(CHECK_HTTP_500)']);
    assertNoSecrets(eChk, 'check-error');

    // History error carrying markers
    const rHist = makeStandardRoutes(targetId, { historyFn: () => ({ status: 403, text: `${markerErr} ${FAKE_KEY}` }) });
    const eHist = makeEnv(tmp, { routes: rHist.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eHist.deps), EXIT.FAIL);
    assertNoSecrets(eHist, 'history-error');

    // Answer text claims right model while modelId is wrong -> MISMATCH
    const rSpoof = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => ({
        status: 200,
        json: {
          messages: [
            { seq: 2, role: 'assistant', modelId: 'gpt-5.4', text: `I am ${model}` },
            { seq: 1, role: 'user', text: sentBody },
          ],
        },
      }),
    });
    const eSpoof = makeEnv(tmp, { routes: rSpoof.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eSpoof.deps), EXIT.FAIL);
    assert.deepEqual(eSpoof.out, ['model set: MODEL_FAILED(MISMATCH)']);
    assertNoSecrets(eSpoof, 'spoof');
  });
});

test('--json output for success and failure', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const rOk = makeStandardRoutes(targetId, { answerModelId: model });
    const eOk = makeEnv(tmp, { routes: rOk.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--json', '--force'], eOk.deps), EXIT.OK);
    assert.equal(eOk.out.length, 1);
    assert.deepEqual(JSON.parse(eOk.out[0]), { sessionId: targetId, model, result: 'OK', cause: null });

    const rFail = makeStandardRoutes(targetId, { answerModelId: 'gpt-5.4' });
    const eFail = makeEnv(tmp, { routes: rFail.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--json', '--force'], eFail.deps), EXIT.FAIL);
    assert.equal(eFail.out.length, 1);
    assert.deepEqual(JSON.parse(eFail.out[0]), {
      sessionId: targetId, model, result: 'MODEL_FAILED', cause: 'MISMATCH',
    });
  });
});

test('Hostile service text: control chars or 10 kB modelId -> MISMATCH and never printed', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const ctrl = '\x1b[31mEVIL_CTRL\x07\u202e\nFAKE';
  const big = 'X'.repeat(10240);
  for (const hostile of [ctrl, big]) {
    await withTempHome(async (tmp) => {
      for (const extra of [[], ['--json']]) {
        const r = makeStandardRoutes(targetId, { answerModelId: hostile });
        const e = makeEnv(tmp, { routes: r.routes });
        assert.equal(await runCli(['model', 'set', targetId, model, '--force', ...extra], e.deps), EXIT.FAIL);
        const combined = [...e.out, ...e.err].join('\n');
        assert.equal(combined.includes('EVIL_CTRL'), false);
        assert.equal(combined.includes('XXXX'), false);
        assert.equal(combined.includes('\x1b'), false);
        if (extra.length) {
          assert.deepEqual(JSON.parse(e.out[0]), {
            sessionId: targetId, model, result: 'MODEL_FAILED', cause: 'MISMATCH',
          });
        } else {
          assert.deepEqual(e.out, ['model set: MODEL_FAILED(MISMATCH)']);
        }
      }
    });
  }
});

test('model list from the help text: a blank line ends a section', async () => {
  const helpText = [
    'Available Models:',
    '  model-a    Model A',
    '',
    '  trap-after-blank    Not a model',
    'Custom Models:',
    '  custom:x   X',
  ].join('\n');
  assert.deepEqual(await listedIds(helpText), ['model-a', 'custom:x']);

  const helpTextWithSpaces = [
    'Available Models:',
    '  model-a    Model A',
    '   ',
    '  trap-after-blank    Not a model',
    'Custom Models:',
    '  custom:x   X',
  ].join('\n');
  assert.deepEqual(await listedIds(helpTextWithSpaces), ['model-a', 'custom:x']);
});

test('model list from the help text: a non-indented line ends a section', async () => {
  const helpText = [
    'Available Models:',
    '  model-a    Model A',
    'Notes:',
    '  trap-after-heading    Not a model',
  ].join('\n');
  assert.deepEqual(await listedIds(helpText), ['model-a']);
});

test('verifyModel: CHECK is the matching user message with the lowest seq', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, {
      historyFn: (_rec, sentBody) => {
        const hdrLine = sentBody.split('\n')[0];
        return {
          status: 200,
          json: {
            messages: [
              { seq: 15, role: 'assistant', modelId: model, text: 'later right' },
              { seq: 13, role: 'user', text: `quoted:\n${hdrLine}` },
              { seq: 11, role: 'assistant', modelId: 'gpt-5.4', text: 'first wrong' },
              { seq: 10, role: 'user', text: sentBody },
            ],
          },
        };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(MISMATCH)']);
  });
});

async function writeDueOutboxEvent(tmp, targetId, evId) {
  const outboxDir = path.join(tmp, STATE_DIR_NAME, 'outbox');
  await fsp.mkdir(outboxDir, { recursive: true });
  const { header, body } = buildMessage({ typ: 'MSG', eventId: evId, target: targetId, text: 'retry me' });
  await fsp.writeFile(path.join(outboxDir, `${evId}.json`), JSON.stringify({
    formatVersion: FORMAT_VERSION, eventId: evId, typ: 'MSG', kind: 'free', projectId: '-',
    target: { sessionId: targetId, name: 'T' }, header, body,
    createdAt: '2026-05-01T11:00:00.000Z', firstAttemptAt: '2026-05-01T11:00:00.000Z',
    deadlineAt: '2026-05-01T12:30:00.000Z',
    attempts: [{ k: 1, at: '2026-05-01T11:00:00.000Z', endpoint: 'messages', class: '404', status: 404, errno: null }],
    state: 'OPEN', endState: null, log: [],
  }));
  return { outboxDir, header, body };
}

test('Time limit: the clock starts when the CHECK send returned, not before a slow send', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let t0 = null;
    const getStarts = [];
    const r = makeStandardRoutes(targetId, {
      postSpec: () => {
        clock.t += 10000;
        t0 = clock.t;
        return { status: 200, json: { ok: true } };
      },
      historyFn: (_rec, sentBody) => {
        getStarts.push(clock.t);
        return { status: 200, json: { messages: [{ seq: 1, role: 'user', text: sentBody }] } };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes, clock });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.notEqual(t0, null);
    assert.equal(e.gets().length, 22);
    assert.equal(getStarts.length, 22);
    assert.equal(getStarts[0] - t0, 1000);
    assert.equal(getStarts.at(-1) - t0, 285000);
    const expectedStarts = [1000, 3000, 7000, 15000, ...Array.from({ length: 18 }, (_, i) => 30000 + i * 15000)];
    assert.deepEqual(getStarts.map((ts) => ts - t0), expectedStarts);
    assert.equal(getStarts.every((ts) => ts < t0 + 300000), true);
    assert.equal(e.sleeps[0], 1000);
  });
});

test('Time limit: 1000 ms reads end NO_RESPONSE within 5 minutes, 22 GETs, none at or after t0 + 300000', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let t0 = null;
    const getStarts = [];
    const r = makeStandardRoutes(targetId, {
      postSpec: () => { t0 = clock.t; return { status: 200, json: { ok: true } }; },
      historyFn: (_rec, sentBody) => {
        getStarts.push(clock.t);
        clock.t += 1000;
        return { status: 200, json: { messages: [{ seq: 1, role: 'user', text: sentBody }] } };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes, clock });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.notEqual(t0, null);
    assert.ok(e.clock.t <= t0 + 300000, `clock ${e.clock.t} exceeded ${t0 + 300000}`);
    assert.equal(e.gets().length, 22);
    assert.equal(getStarts.length, 22);
    assert.equal(getStarts.every((ts) => ts < t0 + 300000), true);
  });
});

test('Time limit: slow 40000 ms reads skip passed backoff steps and stop before t0 + 300000', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let t0 = null;
    const getStarts = [];
    const r = makeStandardRoutes(targetId, {
      postSpec: () => { t0 = clock.t; return { status: 200, json: { ok: true } }; },
      historyFn: (_rec, sentBody) => {
        getStarts.push(clock.t);
        clock.t += 40000;
        return { status: 200, json: { messages: [{ seq: 1, role: 'user', text: sentBody }] } };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes, clock });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.notEqual(t0, null);
    assert.deepEqual(getStarts.map((ts) => ts - t0), [1000, 45000, 90000, 135000, 180000, 225000, 270000]);
    assert.equal(getStarts.every((ts) => ts < t0 + 300000), true);
    assert.equal(e.sleeps.every((ms) => ms > 0), true);
  });
});

test('Time limit: paging stops at the 5-minute limit with 30000 ms pages and returns NO_RESPONSE', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let t0 = null, n = 0;
    const getStarts = [];
    const r = makeStandardRoutes(targetId, {
      postSpec: () => { t0 = clock.t; return { status: 200, json: { ok: true } }; },
      historyFn: () => {
        getStarts.push(clock.t);
        clock.t += 30000;
        n += 1;
        return {
          status: 200,
          json: { messages: [{ seq: n, role: 'user', text: 'other' }], pagination: { hasMore: true, nextCursor: `c-${n}` } },
        };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes, clock });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.notEqual(t0, null);
    assert.ok(getStarts.length > 0);
    assert.equal(getStarts.every((ts) => ts < t0 + 300000), true);
    assert.deepEqual(
      getStarts.map((ts) => ts - t0),
      [1000, 31000, 61000, 91000, 135000, 165000, 195000, 225000, 255000, 285000],
    );
  });
});

test('Time limit: a page that would start exactly at the limit is not started', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let t0 = null, n = 0;
    const getStarts = [];
    const r = makeStandardRoutes(targetId, {
      postSpec: () => { t0 = clock.t; return { status: 200, json: { ok: true } }; },
      historyFn: () => {
        getStarts.push(clock.t);
        clock.t += 149500;
        n += 1;
        return {
          status: 200,
          json: { messages: [{ seq: n, role: 'user', text: 'other' }], pagination: { hasMore: true, nextCursor: `c-${n}` } },
        };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes, clock });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)']);
    assert.notEqual(t0, null);
    assert.deepEqual(getStarts.map((ts) => ts - t0), [1000, 150500]);
    assert.equal(e.gets().length, 2);
    assert.deepEqual(e.sleeps, [1000]);
  });
});

test('Time limit: answer at 285 s is accepted; exact-step read triggers next read immediately without 0/negative sleep', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';

  // Answer appears in the read at 285 s -> exit 0
  await withTempHome(async (tmp) => {
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let t0 = null;
    const getStarts = [];
    const r = makeStandardRoutes(targetId, {
      postSpec: () => { t0 = clock.t; return { status: 200, json: { ok: true } }; },
      historyFn: (_rec, sentBody) => {
        const at = clock.t;
        getStarts.push(at);
        const messages = [{ seq: 1, role: 'user', text: sentBody }];
        if (at - t0 === 285000) messages.unshift({ seq: 2, role: 'assistant', modelId: model, text: 'ok' });
        return { status: 200, json: { messages } };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes, clock });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.deepEqual(e.out, [`model set: ok modelId=${model}`]);
    assert.equal(getStarts.at(-1) - t0, 285000);
    assert.equal(e.gets().length, 22);
  });

  // Read taking exactly 2000 ms reaches next step (3000 ms) exactly -> immediate next read, no 0/negative sleep
  await withTempHome(async (tmp) => {
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let t0 = null, readNum = 0;
    const getStarts = [];
    const r = makeStandardRoutes(targetId, {
      postSpec: () => { t0 = clock.t; return { status: 200, json: { ok: true } }; },
      historyFn: (_rec, sentBody) => {
        readNum += 1;
        getStarts.push(clock.t);
        if (readNum === 1) {
          clock.t += 2000;
          return { status: 200, json: { messages: [{ seq: 1, role: 'user', text: sentBody }] } };
        }
        return {
          status: 200,
          json: {
            messages: [
              { seq: 2, role: 'assistant', modelId: model, text: 'ok' },
              { seq: 1, role: 'user', text: sentBody },
            ],
          },
        };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes, clock });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.deepEqual(e.out, [`model set: ok modelId=${model}`]);
    assert.deepEqual(getStarts.map((ts) => ts - t0), [1000, 3000]);
    assert.deepEqual(e.sleeps, [1000]);
    assert.equal(e.sleeps.every((ms) => ms > 0), true);
  });
});

test('Precondition order: model resolution runs before base URL check', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const badBaseEnv = { FACTORY_API_BASE_URL: 'http://insecure.example.invalid' };

  // Unknown model + invalid base URL -> UNKNOWN_MODEL, exit 2, 0 fetch calls
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: badBaseEnv });
    assert.equal(await runCli(['model', 'set', targetId, 'unknown-model-id'], e.deps), EXIT.USAGE);
    assert.equal(e.calls.length, 0);
    assert.match(e.err.join('\n'), /UNKNOWN_MODEL/);
  });

  // Known model + invalid base URL -> BAD_BASE, exit 2, 0 fetch calls, local help called once
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, { env: badBaseEnv });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.USAGE);
    assert.equal(e.calls.length, 0);
    assert.match(e.err.join('\n'), /BAD_BASE/);
    assert.equal(e.execCalls.length, 1);
  });
});

async function snapshotDir(dir) {
  const result = {};
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return result;
    throw err;
  }
  const walk = async (cur, relBase, list) => {
    const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) {
      const full = path.join(cur, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        result[rel] = '<dir>';
        await walk(full, rel, await fsp.readdir(full, { withFileTypes: true }));
      } else {
        result[rel] = (await fsp.readFile(full)).toString('base64');
      }
    }
  };
  await walk(dir, '', entries);
  return result;
}

test('Precondition order: unknown model with higher state format version exits 2 with UNKNOWN_MODEL, 0 fetch, state untouched', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION + 1, stateDirId: uid(9) }),
      'utf8',
    );
    const before = await snapshotDir(stateDir);
    const e = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, 'unknown-model-id'], e.deps), EXIT.USAGE);
    assert.match(e.err.join('\n'), /UNKNOWN_MODEL/);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.deepEqual(await snapshotDir(stateDir), before);
  });
});

test('Precondition order: unreadable model list or invalid settings JSON with valid base URL and key exits 1, 0 fetch, nothing written', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const validEnv = { FACTORY_API_BASE_URL: 'https://api.example.invalid', FACTORY_API_KEY: FAKE_KEY };

  // Local help command fails -> exit 1, 0 fetch calls, nothing written
  await withTempHome(async (tmp) => {
    const before = await snapshotDir(tmp);
    const e = makeEnv(tmp, {
      env: validEnv,
      execFile: async () => { throw new Error('help command failed'); },
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.match(e.err.join('\n'), /MODELS_UNREADABLE/);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.deepEqual(await snapshotDir(tmp), before);
  });

  // Settings file holds invalid JSON -> exit 1, 0 fetch calls, nothing written
  await withTempHome(async (tmp) => {
    await writeSettings(tmp, '{ invalid json');
    const before = await snapshotDir(tmp);
    const e = makeEnv(tmp, { env: validEnv });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.match(e.err.join('\n'), /SETTINGS_UNREADABLE/);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.deepEqual(await snapshotDir(tmp), before);
  });
});

test('Precondition order: known model with higher state format version exits 5, 0 fetch calls, local help called once', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION + 1, stateDirId: uid(9) }),
      'utf8',
    );
    const e = makeEnv(tmp);
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.VERSION);
    assert.equal(e.calls.length, 0);
    assert.equal(e.execCalls.length, 1);
  });
});

test('Common entry: due outbox event is processed before PATCH and CHECK, CHECK not stored, exit is max of both', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';

  // Variant 1: due event delivered, model ok -> exit 0
  await withTempHome(async (tmp) => {
    const evId = uid(50);
    const { outboxDir, body } = await writeDueOutboxEvent(tmp, targetId, evId);
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.deepEqual(e.calls.map((c) => c.method), ['POST', 'PATCH', 'POST', 'GET']);
    assert.equal(e.posts()[0].body.text, body);
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().length, 2);
    const checkHdr = parseHeader(e.posts()[1].body.text.split('\n')[0]);
    assert.equal(checkHdr.typ, 'CHECK');
    assert.notEqual(checkHdr.eventId, evId);
    assert.deepEqual(await fsp.readdir(outboxDir), [`${evId}.json`]);
    assert.deepEqual(e.out, [`model set: ok modelId=${model}`]);
  });

  // Variant 2: due event retry fails with non-zero event exit (401 -> AUTH -> exit 1), model ok -> exit 1
  await withTempHome(async (tmp) => {
    const evId = uid(51);
    const { outboxDir, body } = await writeDueOutboxEvent(tmp, targetId, evId);
    const r = makeStandardRoutes(targetId, {
      answerModelId: model,
      postSpec: (rec) => (rec.body?.text === body
        ? { status: 401, json: { error: 'unauth' } }
        : { status: 200, json: { ok: true } }),
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.calls.map((c) => c.method), ['POST', 'PATCH', 'POST', 'GET']);
    assert.equal(e.posts()[0].body.text, body);
    assert.equal(e.patches().length, 1);
    assert.equal(e.posts().length, 2);
    const checkHdr = parseHeader(e.posts()[1].body.text.split('\n')[0]);
    assert.equal(checkHdr.typ, 'CHECK');
    assert.notEqual(checkHdr.eventId, evId);
    assert.deepEqual(await fsp.readdir(outboxDir), [`${evId}.json`]);
    assert.ok(e.out.includes(`model set: ok modelId=${model}`));
  });
});

test('Common entry: due outbox event processed before PATCH 500 failure, no CHECK sent, exit 1', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5', evId = uid(52);
    const { outboxDir, body } = await writeDueOutboxEvent(tmp, targetId, evId);
    const r = makeStandardRoutes(targetId, {
      patchSpec: { status: 500, json: { error: 'boom' } },
      postSpec: { status: 200, json: { ok: true } },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL);
    assert.deepEqual(e.calls.map((c) => c.method), ['POST', 'PATCH']);
    assert.equal(e.posts().length, 1);
    assert.equal(e.posts()[0].body.text, body);
    assert.deepEqual(e.out, ['model set: MODEL_FAILED(PATCH_HTTP_500)']);
    assert.deepEqual(await fsp.readdir(outboxDir), [`${evId}.json`]);
  });
});

test('Help-only custom id: custom id listed only in help output (removed from settings) is accepted for both hosts', async () => {
  const targetId = uid(1);
  const helpOnlyId = 'custom:example-a:model-b-5-5';
  for (const [host, helpText, setRaw] of [['macos', HELP_MAC, SET_MAC], ['windows', HELP_WIN, SET_WIN]]) {
    await withTempHome(async (tmp) => {
      const settingsObj = JSON.parse(setRaw);
      settingsObj.customModels = settingsObj.customModels.filter((x) => x?.id !== helpOnlyId);
      const settingsFile = await writeSettings(tmp, settingsObj);
      const written = JSON.parse(await fsp.readFile(settingsFile, 'utf8'));
      assert.equal(customModelIds(written).includes(helpOnlyId), false, `${host}: id must be absent from written settings`);

      const r = makeStandardRoutes(targetId, { answerModelId: helpOnlyId });
      const e = makeEnv(tmp, { helpText, routes: r.routes });
      assert.equal(await runCli(['model', 'set', targetId, helpOnlyId, '--force'], e.deps), EXIT.OK, host);
      assert.deepEqual(e.out, [`model set: ok modelId=${helpOnlyId}`], host);
    });
  }
});

test('History read: every history GET carries limit=50 on first page and cursor page', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, {
      historyFn: (rec, sentBody) => {
        if (!rec.params.cursor) {
          return {
            status: 200,
            json: { messages: [{ seq: 10, role: 'user', text: 'newer' }], pagination: { hasMore: true, nextCursor: 'next-p2' } },
          };
        }
        return {
          status: 200,
          json: {
            messages: [
              { seq: 2, role: 'assistant', modelId: model, text: 'ok' },
              { seq: 1, role: 'user', text: sentBody },
            ],
            pagination: { hasMore: false, nextCursor: null },
          },
        };
      },
    });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.equal(e.gets().length, 2);
    assert.equal(e.gets()[0].params.cursor, undefined);
    assert.equal(e.gets()[1].params.cursor, 'next-p2');
    for (const rec of e.gets()) {
      assert.equal(rec.params.limit, '50');
    }
  });
});

test('History read: user message with sent header but non-integer seq is not used as CHECK', async () => {
  const targetId = uid(1), model = 'claude-opus-5-5';
  const badSeqCases = [
    ['missing', (sentBody) => ({ role: 'user', text: sentBody })],
    ['string', (sentBody) => ({ seq: '10', role: 'user', text: sentBody })],
    ['float', (sentBody) => ({ seq: 10.5, role: 'user', text: sentBody })],
  ];
  for (const [label, makeUserMsg] of badSeqCases) {
    await withTempHome(async (tmp) => {
      const r = makeStandardRoutes(targetId, {
        historyFn: (_rec, sentBody) => ({
          status: 200,
          json: {
            messages: [
              { seq: 11, role: 'assistant', modelId: model, text: 'ok' },
              makeUserMsg(sentBody),
            ],
          },
        }),
      });
      const e = makeEnv(tmp, { routes: r.routes });
      assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL, label);
      assert.deepEqual(e.out, ['model set: MODEL_FAILED(NO_RESPONSE)'], label);
    });
  }
});

test('History read: CHECK text part equals the literal check prompt without using CHECK_TEXT', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), model = 'claude-opus-5-5';
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeEnv(tmp, { routes: r.routes });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    const lines = e.posts()[0].body.text.split('\n');
    assert.match(lines[0], /^\[wsr\/1 CHECK /);
    assert.equal(lines[1], '');
    assert.equal(lines[3], '');
    assert.equal(lines.slice(4).join('\n'), 'Model check. Reply with one short line; no other action.');
  });
});

const WSR_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../workstream-router/bin/wsr.mjs')).href;
const UNREADABLE_MODELS_LINE = 'MODELS_UNREADABLE: Cannot read the model list from droid exec --help';
const UNKNOWN_MODEL_LINE = 'UNKNOWN_MODEL: Unknown model id';
const REAL_PROG_NAME = process.platform === 'win32' ? 'droid.exe' : 'droid';
const REAL_MODEL_ID = 'test-real-model';
const REAL_UNLISTED_MODEL_ID = 'unlisted-real-model';

function enoent(p) {
  return Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
}

function makeLookupEnv({ platform, env = {}, defaultPath = false, stat, access, routes = {}, helpText = HELP_MAC } = {}) {
  const virtualHome = platform === 'win32' ? 'C:\\test-home' : '/test-home';
  const e = makeEnv(virtualHome, {
    platform,
    env,
    defaultPath,
    routes,
    helpText,
    fsOverrides: {
      stat: async (_orig, p) => (stat ? stat(p) : Promise.reject(enoent(p))),
      access: async (_orig, p, mode) => (access ? access(p, mode) : undefined),
      readFile: async (_orig, p) => { throw enoent(p); },
      lstat: async (_orig, p) => { throw enoent(p); },
      readdir: async (_orig, p) => { throw enoent(p); },
    },
  });
  return e;
}

function assertLookupFailed(code, e, label = '') {
  assert.equal(code, EXIT.FAIL, label);
  assert.deepEqual(e.out, [], label);
  assert.deepEqual(e.err, [UNREADABLE_MODELS_LINE], label);
  assert.equal(e.execCalls.length, 0, label);
  assert.equal(e.calls.length, 0, label);
  assert.equal(e.fsMutating.length, 0, label);
}

test('Local program lookup: Windows and POSIX pick the first matching absolute PATH entry', async () => {
  const targetId = uid(801), model = 'claude-opus-5-5';

  // Windows: earlier missing entry skipped, first of two matching entries wins, access is not required
  const winFiles = new Set(['C:\\first\\droid.exe', 'C:\\second\\droid.exe']);
  const rWin1 = makeStandardRoutes(targetId, { answerModelId: model });
  const eWin1 = makeLookupEnv({
    platform: 'win32',
    env: { PATH: 'C:\\missing;C:\\first;C:\\second' },
    routes: rWin1.routes,
    stat: async (p) => (winFiles.has(p) ? { isFile: () => true } : Promise.reject(enoent(p))),
    access: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  });
  assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eWin1.deps), EXIT.OK);
  assert.equal(eWin1.execCalls.length, 1);
  assert.equal(eWin1.execCalls[0].cmd, 'C:\\first\\droid.exe');

  // Windows: skips earlier missing entry and picks second entry
  const rWin2 = makeStandardRoutes(targetId, { answerModelId: model });
  const eWin2 = makeLookupEnv({
    platform: 'win32',
    env: { PATH: 'C:\\missing;C:\\second' },
    routes: rWin2.routes,
    stat: async (p) => (p === 'C:\\second\\droid.exe' ? { isFile: () => true } : Promise.reject(enoent(p))),
  });
  assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eWin2.deps), EXIT.OK);
  assert.equal(eWin2.execCalls.length, 1);
  assert.equal(eWin2.execCalls[0].cmd, 'C:\\second\\droid.exe');

  // POSIX: earlier missing entry skipped, first of two matching entries wins, access uses X_OK
  const posixFiles = new Set(['/first/droid', '/second/droid']);
  const accessModes = [];
  const rPosix1 = makeStandardRoutes(targetId, { answerModelId: model });
  const ePosix1 = makeLookupEnv({
    platform: 'linux',
    env: { PATH: '/missing:/first:/second' },
    routes: rPosix1.routes,
    stat: async (p) => (posixFiles.has(p) ? { isFile: () => true } : Promise.reject(enoent(p))),
    access: async (p, mode) => {
      accessModes.push({ p, mode });
      if (!posixFiles.has(p)) throw enoent(p);
    },
  });
  assert.equal(await runCli(['model', 'set', targetId, model, '--force'], ePosix1.deps), EXIT.OK);
  assert.equal(ePosix1.execCalls.length, 1);
  assert.equal(ePosix1.execCalls[0].cmd, '/first/droid');
  assert.deepEqual(accessModes, [{ p: '/first/droid', mode: fsConstants.X_OK }]);

  // POSIX: skips earlier missing entry and picks second entry
  const rPosix2 = makeStandardRoutes(targetId, { answerModelId: model });
  const ePosix2 = makeLookupEnv({
    platform: 'darwin',
    env: { PATH: '/missing:/second' },
    routes: rPosix2.routes,
    stat: async (p) => (p === '/second/droid' ? { isFile: () => true } : Promise.reject(enoent(p))),
    access: async (p) => { if (p !== '/second/droid') throw enoent(p); },
  });
  assert.equal(await runCli(['model', 'set', targetId, model, '--force'], ePosix2.deps), EXIT.OK);
  assert.equal(ePosix2.execCalls.length, 1);
  assert.equal(ePosix2.execCalls[0].cmd, '/second/droid');
});

test('Local program lookup: one outer pair of double quotes is removed from a PATH entry, on Windows only', async () => {
  const lookup = (platform, PATH, file) => findProgram({
    platform,
    env: { PATH },
    fs: {
      stat: async (p) => (p === file ? { isFile: () => true } : Promise.reject(enoent(p))),
      access: async () => undefined,
    },
  });
  const exe = 'C:\\Program Files\\Droid\\droid.exe';
  assert.equal(await lookup('win32', 'C:\\missing;"C:\\Program Files\\Droid"', exe), exe);
  assert.equal(await lookup('win32', '"C:\\Program Files\\Droid\\"', exe), exe);
  for (const bad of ['"C:\\Program Files\\Droid', 'C:\\Program Files\\Droid"', '""C:\\Program Files\\Droid""', '"', '""', '"bin"']) {
    assert.equal(await lookup('win32', bad, exe), null, bad);
  }
  assert.equal(await lookup('linux', '"/opt/droid"', '/opt/droid/droid'), null);
});

test('Local program lookup: empty and relative PATH entries are ignored and never stat-checked', async () => {
  const targetId = uid(802), model = 'claude-opus-5-5';
  for (const [platform, pathVal] of [
    ['win32', ';.;bin;.\\bin;./bin'],
    ['linux', ':.:bin:./bin'],
  ]) {
    const statCalls = [];
    const e = makeLookupEnv({
      platform,
      env: { PATH: pathVal },
      stat: async (p) => { statCalls.push(p); return { isFile: () => true }; },
      access: async () => undefined,
    });
    const code = await runCli(['model', 'set', targetId, model, '--force'], e.deps);
    assertLookupFailed(code, e, platform);
    assert.deepEqual(statCalls, [], `${platform}: must not stat non-absolute paths`);
  }
});

test('Local program lookup: Windows matches PATH case-insensitively and uses the first matching key', async () => {
  const targetId = uid(803), model = 'claude-opus-5-5';

  for (const [keyName, dir] of [['PATH', 'C:\\upper'], ['Path', 'C:\\mixed'], ['path', 'C:\\lower']]) {
    const expected = `${dir}\\droid.exe`;
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeLookupEnv({
      platform: 'win32',
      env: { [keyName]: dir },
      routes: r.routes,
      stat: async (p) => (p === expected ? { isFile: () => true } : Promise.reject(enoent(p))),
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK, keyName);
    assert.equal(e.execCalls.length, 1);
    assert.equal(e.execCalls[0].cmd, expected);
  }

  // Two PATH-like keys: first in object key order wins
  for (const [envObj, expected] of [
    [{ Path: 'C:\\first', PATH: 'C:\\second' }, 'C:\\first\\droid.exe'],
    [{ path: 'C:\\first', Path: 'C:\\second' }, 'C:\\first\\droid.exe'],
    [{ PATH: 'C:\\first', path: 'C:\\second' }, 'C:\\first\\droid.exe'],
  ]) {
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeLookupEnv({
      platform: 'win32',
      env: envObj,
      routes: r.routes,
      stat: async () => ({ isFile: () => true }),
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.equal(e.execCalls.length, 1);
    assert.equal(e.execCalls[0].cmd, expected);
  }

  // First matching key has no match -> second key is not consulted
  const eNoFallback = makeLookupEnv({
    platform: 'win32',
    env: { Path: 'C:\\empty', PATH: 'C:\\second' },
    stat: async (p) => (p === 'C:\\second\\droid.exe' ? { isFile: () => true } : Promise.reject(enoent(p))),
  });
  assertLookupFailed(await runCli(['model', 'set', targetId, model, '--force'], eNoFallback.deps), eNoFallback, 'first-key-only');

  // POSIX requires exact PATH key
  const ePosixCase = makeLookupEnv({
    platform: 'linux',
    env: { Path: '/bin', path: '/usr/bin' },
    stat: async () => ({ isFile: () => true }),
    access: async () => undefined,
  });
  assertLookupFailed(await runCli(['model', 'set', targetId, model, '--force'], ePosixCase.deps), ePosixCase, 'posix-exact-key');
});

test('Local program lookup: Windows rejects drive-less, drive-relative, and badly quoted entries and accepts drive, UNC, and quoted paths', async () => {
  const targetId = uid(804), model = 'claude-opus-5-5';

  // Ignored entries even when fake fs accepts everything
  for (const badPath of ['\\bin', '/bin', 'C:bin', '"C:\\bin', '"\\bin"', '"C:bin"', '\\bin;/bin;C:bin;"C:\\bin;"C:bin"']) {
    const statCalls = [];
    const e = makeLookupEnv({
      platform: 'win32',
      env: { PATH: badPath },
      stat: async (p) => { statCalls.push(p); return { isFile: () => true }; },
      access: async () => undefined,
    });
    assertLookupFailed(await runCli(['model', 'set', targetId, model, '--force'], e.deps), e, badPath);
    assert.deepEqual(statCalls, [], `must not stat ${badPath}`);
  }

  // Accepted drive and UNC forms
  for (const [entry, expected] of [
    ['C:\\bin', 'C:\\bin\\droid.exe'],
    ['c:/bin', 'c:\\bin\\droid.exe'],
    ['"C:\\bin"', 'C:\\bin\\droid.exe'],
    ['\\\\server\\share\\bin', '\\\\server\\share\\bin\\droid.exe'],
  ]) {
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeLookupEnv({
      platform: 'win32',
      env: { PATH: entry },
      routes: r.routes,
      stat: async (p) => (p === expected ? { isFile: () => true } : Promise.reject(enoent(p))),
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK, entry);
    assert.equal(e.execCalls.length, 1);
    assert.equal(e.execCalls[0].cmd, expected);
  }
});

test('Local program lookup: POSIX skips non-executable files, directories, tilde, and quoted entries', async () => {
  const targetId = uid(805), model = 'claude-opus-5-5';
  const statCalls = [];
  const r = makeStandardRoutes(targetId, { answerModelId: model });
  const e = makeLookupEnv({
    platform: 'linux',
    env: { PATH: '~/bin:"/quoted/bin":/dir-bin:/noexec-bin:/ok-bin' },
    routes: r.routes,
    stat: async (p) => {
      statCalls.push(p);
      if (p === '/dir-bin/droid') return { isFile: () => false };
      return { isFile: () => true };
    },
    access: async (p, mode) => {
      assert.equal(mode, fsConstants.X_OK);
      if (p === '/noexec-bin/droid') throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
  });
  assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
  assert.equal(e.execCalls.length, 1);
  assert.equal(e.execCalls[0].cmd, '/ok-bin/droid');
  assert.deepEqual(statCalls, ['/dir-bin/droid', '/noexec-bin/droid', '/ok-bin/droid']);

  // Negative case when only skipped/ignored entries exist
  const negStatCalls = [];
  const eNeg = makeLookupEnv({
    platform: 'linux',
    env: { PATH: '~/bin:"/quoted/bin":/dir-bin:/noexec-bin' },
    stat: async (p) => {
      negStatCalls.push(p);
      if (p === '/dir-bin/droid') return { isFile: () => false };
      return { isFile: () => true };
    },
    access: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  });
  assertLookupFailed(await runCli(['model', 'set', targetId, model, '--force'], eNeg.deps), eNeg, 'posix-all-skipped');
  assert.deepEqual(negStatCalls, ['/dir-bin/droid', '/noexec-bin/droid']);
});

test('Local program lookup: entries are not trimmed', async () => {
  const targetId = uid(808), model = 'claude-opus-5-5';

  // Windows: leading-space entry is skipped, trailing-space entry keeps its space
  const winStatCalls = [];
  const rWin = makeStandardRoutes(targetId, { answerModelId: model });
  const eWin = makeLookupEnv({
    platform: 'win32',
    env: { PATH: ' C:\\bin;C:\\bin ' },
    routes: rWin.routes,
    stat: async (p) => {
      winStatCalls.push(p);
      return p === 'C:\\bin\\droid.exe' ? { isFile: () => true } : Promise.reject(enoent(p));
    },
  });
  assertLookupFailed(await runCli(['model', 'set', targetId, model, '--force'], eWin.deps), eWin, 'win32');
  assert.deepEqual(winStatCalls, [pathMod('win32').join('C:\\bin ', 'droid.exe')]);
  assert.equal(winStatCalls.includes('C:\\bin\\droid.exe'), false);

  // POSIX: leading-space entry is skipped, trailing-space entry keeps its space
  const posixStatCalls = [];
  const rPosix = makeStandardRoutes(targetId, { answerModelId: model });
  const ePosix = makeLookupEnv({
    platform: 'linux',
    env: { PATH: ' /bin:/bin ' },
    routes: rPosix.routes,
    stat: async (p) => {
      posixStatCalls.push(p);
      return p === '/bin/droid' ? { isFile: () => true } : Promise.reject(enoent(p));
    },
    access: async () => undefined,
  });
  assertLookupFailed(await runCli(['model', 'set', targetId, model, '--force'], ePosix.deps), ePosix, 'linux');
  assert.deepEqual(posixStatCalls, ['/bin /droid']);
});

test('Local program lookup: missing, empty, non-string, or unmatched PATH fails cleanly', async () => {
  const targetId = uid(806), model = 'claude-opus-5-5';
  for (const platform of ['win32', 'linux']) {
    const absUnmatched = platform === 'win32' ? 'C:\\no-a;C:\\no-b' : '/no-a:/no-b';
    const cases = [
      ['missing', {}],
      ['empty', { PATH: '' }],
      ['number', { PATH: 123 }],
      ['null', { PATH: null }],
      ['array', { PATH: [platform === 'win32' ? 'C:\\bin' : '/bin'] }],
      ['unmatched', { PATH: absUnmatched }],
    ];
    for (const [label, envObj] of cases) {
      const e = makeLookupEnv({
        platform,
        env: envObj,
        stat: async (p) => { throw enoent(p); },
        access: async (p) => { throw enoent(p); },
      });
      assertLookupFailed(await runCli(['model', 'set', targetId, model, '--force'], e.deps), e, `${platform}:${label}`);
    }
  }
});

test('Local program lookup: does not cache resolved path across calls', async () => {
  const targetId = uid(807), model = 'claude-opus-5-5';
  for (const [platform, dir1, dir2, dirEmpty, prog] of [
    ['win32', 'C:\\one', 'C:\\two', 'C:\\empty', 'droid.exe'],
    ['linux', '/one', '/two', '/empty', 'droid'],
  ]) {
    const pm = pathMod(platform);
    const p1 = pm.join(dir1, prog);
    const p2 = pm.join(dir2, prog);
    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const e = makeLookupEnv({
      platform,
      env: { PATH: dir1 },
      routes: r.routes,
      stat: async (p) => (p === p1 || p === p2 ? { isFile: () => true } : Promise.reject(enoent(p))),
      access: async () => undefined,
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK, `${platform}:call1`);
    assert.equal(e.execCalls.length, 1);
    assert.equal(e.execCalls[0].cmd, p1);

    e.deps.env.PATH = dir2;
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK, `${platform}:call2`);
    assert.equal(e.execCalls.length, 2);
    assert.equal(e.execCalls[1].cmd, p2);

    e.deps.env.PATH = dirEmpty;
    e.out.length = 0;
    e.err.length = 0;
    const callsBefore = e.calls.length;
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.FAIL, `${platform}:call3`);
    assert.deepEqual(e.out, []);
    assert.deepEqual(e.err, [UNREADABLE_MODELS_LINE]);
    assert.equal(e.execCalls.length, 2);
    assert.equal(e.calls.length, callsBefore);
    assert.equal(e.fsMutating.length, 0);
  }
});

let realRoot = null;
let realDriver = null;
let realEmptyDir = null;
let realCwdA = null;
let realCwdB = null;
let realBinDir = null;
let realHome = null;
let realMarkerA = null;
let realMarkerB = null;
let realClosedPort = null;

async function placeRealProgram(dest, existing = null) {
  if (process.platform === 'win32') {
    if (!existing) {
      // Windows does not let a link to a running program file be deleted on every supported Node version.
      await fsp.copyFile(process.execPath, dest);
      return;
    }
    try {
      await fsp.link(existing, dest);
    } catch {
      await fsp.copyFile(existing, dest);
    }
  } else {
    await fsp.symlink(process.execPath, dest);
  }
}

function makeExecScript(markerPath) {
  return [
    "import('node:fs').then((fs) => {",
    `  fs.writeFileSync(${JSON.stringify(markerPath)}, 'started\\n', 'utf8');`,
    '  const args = process.argv.slice(2);',
    "  if (args[0] === '--help') {",
    `    process.stdout.write('Available Models:\\n  ${REAL_MODEL_ID}  Test Real Model\\n');`,
    '    return;',
    '  }',
    "  if (args[0] === '-m') {",
    "    const id = args[1] ?? '';",
    `    if (id === ${JSON.stringify(REAL_UNLISTED_MODEL_ID)}) {`,
    '      const finish = () => {',
    "        process.stderr.write('No prompt received on stdin (the input was empty).\\n');",
    '        process.exitCode = 1;',
    '      };',
    '      if (process.stdin.readableEnded) { finish(); return; }',
    "      process.stdin.once('end', finish);",
    '      process.stdin.resume();',
    '      return;',
    '    }',
    "    process.stderr.write(`Invalid model: ${id}\\nAvailable built-in models:\\n  auto\\n`);",
    '    process.exitCode = 1;',
    '    return;',
    '  }',
    '  process.exitCode = 1;',
    '});',
    '',
  ].join('\n');
}

async function getClosedPort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
  return port;
}

function makeChildEnv(pathVal) {
  const env = {
    ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    PATH: pathVal,
    FACTORY_API_KEY: FAKE_KEY,
    FACTORY_API_BASE_URL: `https://127.0.0.1:${realClosedPort}`,
  };
  assert.equal(Object.keys(env).some((k) => /^NoDefaultCurrentDirectoryInExePath$/i.test(k)), false);
  return env;
}

function runRealDriver({ cwd, env, sessionId, modelId }) {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      process.execPath,
      [realDriver, realHome, sessionId, modelId],
      { cwd, env, timeout: 30000, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`driver failed: ${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch (parseErr) {
          reject(new Error(`invalid driver JSON: ${parseErr.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
        }
      },
    );
  });
}

before(async () => {
  realRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-real-'));
  realEmptyDir = path.join(realRoot, 'empty-path');
  realCwdA = path.join(realRoot, 'cwd-a');
  realCwdB = path.join(realRoot, 'cwd-b');
  realBinDir = path.join(realRoot, 'abs-bin');
  realHome = path.join(realRoot, 'home');
  realMarkerA = path.join(realRoot, 'marker-a.txt');
  realMarkerB = path.join(realRoot, 'marker-b.txt');
  realDriver = path.join(realRoot, 'driver.mjs');
  for (const d of [realEmptyDir, realCwdA, realCwdB, realBinDir, realHome]) {
    await fsp.mkdir(d, { recursive: true });
  }
  const progA = path.join(realCwdA, REAL_PROG_NAME);
  await placeRealProgram(progA);
  await placeRealProgram(path.join(realBinDir, REAL_PROG_NAME), progA);
  await fsp.writeFile(path.join(realCwdA, 'exec'), makeExecScript(realMarkerA), 'utf8');
  await fsp.writeFile(path.join(realCwdB, 'exec'), makeExecScript(realMarkerB), 'utf8');
  await fsp.writeFile(realDriver, [
    "import os from 'node:os';",
    `import { runCli } from ${JSON.stringify(WSR_URL)};`,
    'const [homeDir, sessionId, modelId] = process.argv.slice(2);',
    'const out = [], err = [];',
    "const code = await runCli(['model', 'set', sessionId, modelId, '--force'], {",
    "  os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },",
    '  out: (l) => out.push(l),',
    '  err: (l) => err.push(l),',
    '});',
    "process.stdout.write(JSON.stringify({ code, out, err }) + '\\n');",
    '',
  ].join('\n'), 'utf8');
  realClosedPort = await getClosedPort();
});

after(async () => {
  if (realRoot) await fsp.rm(realRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('Real process: a program file in the working folder is not started', { timeout: 60000 }, async () => {
  const env = makeChildEnv(realEmptyDir);
  const res = await runRealDriver({ cwd: realCwdA, env, sessionId: uid(901), modelId: REAL_MODEL_ID });
  const markerExists = await fsp.access(realMarkerA).then(() => true, () => false);
  assert.equal(markerExists, false, 'marker file must not be created');
  assert.equal(res.code, EXIT.FAIL);
  assert.deepEqual(res.out, []);
  assert.deepEqual(res.err, [UNREADABLE_MODELS_LINE]);
});

test('Real process: the program in an absolute PATH folder is found and its list is used', { timeout: 60000 }, async () => {
  assert.deepEqual(await fsp.readdir(realCwdB), ['exec']);
  const relEntry = path.relative(realCwdB, realBinDir);
  assert.equal(path.isAbsolute(relEntry), false);
  assert.equal(path.isAbsolute(realBinDir), true);
  const env = makeChildEnv([relEntry, realEmptyDir, realBinDir].join(path.delimiter));
  const res = await runRealDriver({ cwd: realCwdB, env, sessionId: uid(902), modelId: 'unknown-real-model' });
  const markerExists = await fsp.access(realMarkerB).then(() => true, () => false);
  assert.equal(markerExists, true, 'marker file must be created');
  assert.equal(res.code, EXIT.USAGE);
  assert.deepEqual(res.out, []);
  assert.deepEqual(res.err, [UNKNOWN_MODEL_LINE]);

  // The listed id passes model resolution and fails on the first PATCH request to the closed loopback port.
  const resKnown = await runRealDriver({ cwd: realCwdB, env, sessionId: uid(903), modelId: REAL_MODEL_ID });
  assert.equal(resKnown.code, EXIT.FAIL);
  assert.deepEqual(resKnown.err, []);
  assert.equal(resKnown.out.length, 1);
  assert.notEqual(resKnown.out[0], UNKNOWN_MODEL_LINE);
  assert.notEqual(resKnown.out[0], UNREADABLE_MODELS_LINE);
  assert.equal(resKnown.out[0], 'model set: MODEL_FAILED(PATCH_NETWORK)');
});

function makeProbeEnv({
  platform = 'darwin', helpText = HELP_MAC, settingsRaw, routes = {}, onProbe, missingBinary = false,
} = {}) {
  const virtualHome = platform === 'win32' ? 'C:\\test-home' : '/test-home';
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  return makeEnv(virtualHome, {
    platform,
    defaultPath: !missingBinary,
    env: missingBinary ? { PATH: '' } : {},
    helpText,
    routes,
    fsOverrides: {
      stat: async (_orig, p) => (!missingBinary && p === defaultProg ? { isFile: () => true } : Promise.reject(enoent(p))),
      access: async (_orig, p) => (!missingBinary && p === defaultProg ? undefined : Promise.reject(enoent(p))),
      readFile: async (_orig, p) => {
        if (settingsRaw !== undefined && String(p).endsWith('settings.json')) return settingsRaw;
        throw enoent(p);
      },
      lstat: async (_orig, p) => { throw enoent(p); },
      readdir: async (_orig, p) => { throw enoent(p); },
    },
    execFile: async (cmd, args, opts) => {
      if (args[0] === 'exec' && args[1] === '--help') return { stdout: helpText, stderr: '' };
      if (onProbe) return onProbe(cmd, args, opts);
      throw new Error(`unexpected execFile args: ${JSON.stringify(args)}`);
    },
  });
}

test('Unlisted model probe: listed id succeeds with exactly 1 execFile call (--help) and zero -m probe call', async () => {
  const targetId = uid(910), model = 'claude-opus-5-5';
  for (const [platform, helpText, settingsRaw] of [['darwin', HELP_MAC, SET_MAC], ['win32', HELP_WIN, SET_WIN]]) {
    const failOnProbe = async () => { throw new Error('probe must not be called for listed model'); };

    const eRes = makeProbeEnv({ platform, helpText, settingsRaw, onProbe: failOnProbe });
    assert.equal(await resolveModel(model, eRes.deps), model, platform);
    assert.equal(eRes.execCalls.length, 1, platform);
    assert.deepEqual(eRes.execCalls[0].args, ['exec', '--help'], platform);
    assert.equal(eRes.execCalls.some((c) => c.args.includes('-m')), false, platform);

    const r = makeStandardRoutes(targetId, { answerModelId: model });
    const eCli = makeProbeEnv({ platform, helpText, settingsRaw, routes: r.routes, onProbe: failOnProbe });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eCli.deps), EXIT.OK, platform);
    assert.deepEqual(eCli.out, [`model set: ok modelId=${model}`], platform);
    assert.equal(eCli.execCalls.length, 1, platform);
    assert.deepEqual(eCli.execCalls[0].args, ['exec', '--help'], platform);
    assert.equal(eCli.execCalls.some((c) => c.args.includes('-m')), false, platform);
    assert.equal(eCli.patches().length, 1, platform);
    assert.equal(eCli.posts().length, 1, platform);
    assert.equal(eCli.gets().length, 1, platform);
  }
});

test('Unlisted model probe: unlisted-but-runnable id passes probe and proceeds to PATCH+CHECK with safe execFile opts', async () => {
  const targetId = uid(911), model = 'model-unlisted-9';
  const probeVariants = [
    ['empty-stdin-reject', async () => {
      throw Object.assign(new Error('Command failed'), {
        code: 1,
        stdout: '',
        stderr: 'No prompt received on stdin (the input was empty).\n',
      });
    }],
    ['clean-resolve', async () => ({ stdout: '', stderr: '' })],
  ];

  for (const [platform, helpText, settingsRaw] of [['darwin', HELP_MAC, SET_MAC], ['win32', HELP_WIN, SET_WIN]]) {
    assert.equal(customModelIds(JSON.parse(settingsRaw)).includes(model), false, `${platform}: ${model} must be omitted from settings`);

    for (const [variant, onProbe] of probeVariants) {
      const label = `${platform}:${variant}`;

      const eRes = makeProbeEnv({ platform, helpText, settingsRaw, onProbe });
      assert.equal(await resolveModel(model, eRes.deps), model, label);
      assert.equal(eRes.execCalls.length, 2, label);
      assert.deepEqual(eRes.execCalls[0].args, ['exec', '--help'], label);
      assert.equal(eRes.execCalls[1].cmd, eRes.programPath, label);
      assert.equal(pathMod(platform).isAbsolute(eRes.execCalls[1].cmd), true, label);
      assert.deepEqual(eRes.execCalls[1].args, ['exec', '-m', model], label);
      assert.equal(eRes.execCalls[1].opts.timeout, 30000, label);
      assert.equal(eRes.execCalls[1].opts.windowsHide, true, label);
      assert.equal(eRes.execCalls[1].opts.maxBuffer, 4194304, label);
      assert.equal('shell' in eRes.execCalls[1].opts, false, label);

      const r = makeStandardRoutes(targetId, { answerModelId: model });
      const eCli = makeProbeEnv({ platform, helpText, settingsRaw, routes: r.routes, onProbe });
      assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eCli.deps), EXIT.OK, label);
      assert.deepEqual(eCli.out, [`model set: ok modelId=${model}`], label);
      assert.deepEqual(eCli.err, [], label);
      assert.equal(eCli.execCalls.length, 2, label);
      assert.deepEqual(eCli.execCalls[0].args, ['exec', '--help'], label);
      assert.equal(eCli.execCalls[1].cmd, eCli.programPath, label);
      assert.equal(pathMod(platform).isAbsolute(eCli.execCalls[1].cmd), true, label);
      assert.deepEqual(eCli.execCalls[1].args, ['exec', '-m', model], label);
      assert.equal(eCli.execCalls[1].opts.timeout, 30000, label);
      assert.equal(eCli.execCalls[1].opts.windowsHide, true, label);
      assert.equal(eCli.execCalls[1].opts.maxBuffer, 4194304, label);
      assert.equal('shell' in eCli.execCalls[1].opts, false, label);
      assert.equal(eCli.patches().length, 1, label);
      assert.deepEqual(eCli.patches()[0].body, { sessionSettings: { model } }, label);
      assert.equal(eCli.posts().length, 1, label);
      assert.equal(eCli.gets().length, 1, label);
      assert.deepEqual(eCli.calls.slice(0, 3).map((c) => c.method), ['PATCH', 'POST', 'GET'], label);
    }
  }
});

test('Unlisted model probe: unknown/typo id and malformed inputs reject with UNKNOWN_MODEL (exit 2) and 0 fetch calls', async () => {
  const targetId = uid(912), typoModel = 'model-unlistd-9';
  const invalidModelProbe = async (_cmd, args) => {
    const id = args[2];
    throw Object.assign(new Error('Command failed'), {
      code: 1,
      stdout: '',
      stderr: `Invalid model: ${id}\nAvailable built-in models:\n  auto\n`,
    });
  };
  const failOnProbe = async () => { throw new Error('probe must not be called for malformed input'); };

  for (const [platform, helpText, settingsRaw] of [['darwin', HELP_MAC, SET_MAC], ['win32', HELP_WIN, SET_WIN]]) {
    // Typo id: probe is called and rejects with Invalid model -> UNKNOWN_MODEL (exit 2), 0 fetch calls
    const eRes = makeProbeEnv({ platform, helpText, settingsRaw, onProbe: invalidModelProbe });
    await assert.rejects(
      () => resolveModel(typoModel, eRes.deps),
      (err) => err instanceof ModelError && err.code === 'UNKNOWN_MODEL' && err.exitCode === 2,
      platform,
    );
    assert.equal(eRes.execCalls.length, 2, platform);
    assert.deepEqual(eRes.execCalls[1].args, ['exec', '-m', typoModel], platform);

    const r = makeStandardRoutes(targetId, { answerModelId: typoModel });
    const eCli = makeProbeEnv({ platform, helpText, settingsRaw, routes: r.routes, onProbe: invalidModelProbe });
    assert.equal(await runCli(['model', 'set', targetId, typoModel, '--force'], eCli.deps), EXIT.USAGE, platform);
    assert.equal(eCli.calls.length, 0, platform);
    assert.equal(eCli.patches().length, 0, platform);
    assert.equal(eCli.execCalls.length, 2, platform);
    assert.deepEqual(eCli.execCalls[1].args, ['exec', '-m', typoModel], platform);
    assert.match(eCli.err.join('\n'), /UNKNOWN_MODEL/, platform);
    assert.equal(eCli.err.join('\n').includes(typoModel), false, platform);

    // Malformed inputs (whitespace, leading '-', empty): rejected with UNKNOWN_MODEL without invoking -m probe
    const malformedInputs = [
      'model-unlisted-9 ',
      ' model-unlisted-9',
      'model 9',
      'model\t9',
      'model\n9',
      '-',
      '-flag',
      '--help',
      '',
    ];
    for (const bad of malformedInputs) {
      const eBadRes = makeProbeEnv({ platform, helpText, settingsRaw, onProbe: failOnProbe });
      await assert.rejects(
        () => resolveModel(bad, eBadRes.deps),
        (err) => err instanceof ModelError && err.code === 'UNKNOWN_MODEL' && err.exitCode === 2,
        `${platform}: ${JSON.stringify(bad)}`,
      );
      assert.equal(eBadRes.execCalls.some((c) => c.args.includes('-m')), false, `${platform}: ${JSON.stringify(bad)}`);
    }

    const cliMalformedArgvs = [
      ['model', 'set', targetId, 'model 9', '--force'],
      ['model', 'set', targetId, 'model-unlisted-9 ', '--force'],
      ['model', 'set', '--force', targetId, '--', '-flag'],
      ['model', 'set', targetId, '-', '--force'],
    ];
    for (const argv of cliMalformedArgvs) {
      const eBadCli = makeProbeEnv({ platform, helpText, settingsRaw, routes: r.routes, onProbe: failOnProbe });
      assert.equal(await runCli(argv, eBadCli.deps), EXIT.USAGE, `${platform}: ${JSON.stringify(argv)}`);
      assert.equal(eBadCli.calls.length, 0, `${platform}: ${JSON.stringify(argv)}`);
      assert.equal(eBadCli.execCalls.some((c) => c.args.includes('-m')), false, `${platform}: ${JSON.stringify(argv)}`);
      assert.match(eBadCli.err.join('\n'), /UNKNOWN_MODEL/, `${platform}: ${JSON.stringify(argv)}`);
    }
  }
});

test('Unlisted model probe: missing binary, unexpected probe failure, and timeout reject with MODELS_UNREADABLE (exit 1) and 0 fetch calls', async () => {
  const targetId = uid(913), model = 'model-unlisted-9';
  const probeErrors = [
    ['unexpected-stderr', () => Object.assign(new Error('Command failed'), {
      code: 1, stdout: '', stderr: 'Error: SECRET_PROBE_ERR unexpected crash\n',
    })],
    ['spawn-error', () => Object.assign(new Error('SECRET_SPAWN_ERR'), {
      code: 'EACCES', stdout: '', stderr: '',
    })],
    ['killed-timeout', () => Object.assign(new Error('Command failed'), {
      killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '',
    })],
    ['etimedout', () => Object.assign(new Error('timed out'), {
      code: 'ETIMEDOUT', stdout: '', stderr: '',
    })],
  ];

  for (const [platform, helpText, settingsRaw] of [['darwin', HELP_MAC, SET_MAC], ['win32', HELP_WIN, SET_WIN]]) {
    const r = makeStandardRoutes(targetId, { answerModelId: model });

    // Missing droid binary on PATH -> MODELS_UNREADABLE (exit 1), 0 execCalls, 0 fetch calls
    const eMissRes = makeProbeEnv({ platform, helpText, settingsRaw, missingBinary: true });
    await assert.rejects(
      () => resolveModel(model, eMissRes.deps),
      (err) => err instanceof ModelError && err.code === 'MODELS_UNREADABLE' && err.exitCode === 1,
      `${platform}:missing`,
    );
    assert.equal(eMissRes.execCalls.length, 0, `${platform}:missing`);

    const eMissCli = makeProbeEnv({ platform, helpText, settingsRaw, routes: r.routes, missingBinary: true });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eMissCli.deps), EXIT.FAIL, `${platform}:missing`);
    assert.equal(eMissCli.calls.length, 0, `${platform}:missing`);
    assert.equal(eMissCli.execCalls.length, 0, `${platform}:missing`);
    assert.match(eMissCli.err.join('\n'), /MODELS_UNREADABLE/, `${platform}:missing`);

    // Unexpected probe failure / timeout -> MODELS_UNREADABLE (exit 1), 0 fetch calls, error text not leaked
    for (const [label, makeErr] of probeErrors) {
      const tag = `${platform}:${label}`;
      const onProbe = async () => { throw makeErr(); };

      const eRes = makeProbeEnv({ platform, helpText, settingsRaw, onProbe });
      await assert.rejects(
        () => resolveModel(model, eRes.deps),
        (err) => err instanceof ModelError && err.code === 'MODELS_UNREADABLE' && err.exitCode === 1,
        tag,
      );
      assert.equal(eRes.execCalls.length, 2, tag);
      assert.deepEqual(eRes.execCalls[1].args, ['exec', '-m', model], tag);

      const eCli = makeProbeEnv({ platform, helpText, settingsRaw, routes: r.routes, onProbe });
      assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eCli.deps), EXIT.FAIL, tag);
      assert.equal(eCli.calls.length, 0, tag);
      assert.equal(eCli.execCalls.length, 2, tag);
      assert.deepEqual(eCli.execCalls[1].args, ['exec', '-m', model], tag);
      assert.match(eCli.err.join('\n'), /MODELS_UNREADABLE/, tag);
      assert.equal(eCli.err.join('\n').includes('SECRET_PROBE_ERR'), false, tag);
      assert.equal(eCli.err.join('\n').includes('SECRET_SPAWN_ERR'), false, tag);
    }
  }
});

test('Unlisted model probe: real process closes stdin EOF so unlisted runnable id passes resolution', { timeout: 60000 }, async () => {
  const relEntry = path.relative(realCwdB, realBinDir);
  const env = makeChildEnv([relEntry, realEmptyDir, realBinDir].join(path.delimiter));
  const res = await runRealDriver({ cwd: realCwdB, env, sessionId: uid(914), modelId: REAL_UNLISTED_MODEL_ID });
  assert.equal(res.code, EXIT.FAIL);
  assert.deepEqual(res.err, []);
  assert.equal(res.out.length, 1);
  assert.notEqual(res.out[0], UNKNOWN_MODEL_LINE);
  assert.notEqual(res.out[0], UNREADABLE_MODELS_LINE);
  assert.equal(res.out[0], 'model set: MODEL_FAILED(PATCH_NETWORK)');
});

test('Progressive backoff: POLL_SCHEDULE_MS export and injectable deps.pollScheduleMs', async () => {
  assert.deepEqual(POLL_SCHEDULE_MS, [1000, 2000, 4000, 8000, 15000]);
  assert.equal(POLL_LIMIT_MS, 300000);

  const targetId = uid(920), model = 'claude-opus-5-5';
  const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
  const t0 = clock.t;
  const sleeps = [], getStarts = [];
  let sentBody = null, pollNum = 0;

  const rest = createRest({
    env: { FACTORY_API_KEY: FAKE_KEY },
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'PATCH') {
        const raw = JSON.stringify({ ok: true });
        return { ok: true, status: 200, text: async () => raw, json: async () => ({ ok: true }) };
      }
      if (method === 'POST') {
        sentBody = JSON.parse(init.body).text;
        const raw = JSON.stringify({ ok: true });
        return { ok: true, status: 200, text: async () => raw, json: async () => ({ ok: true }) };
      }
      pollNum += 1;
      getStarts.push(clock.t);
      const messages = [{ seq: 1, role: 'user', text: sentBody }];
      if (pollNum === 4) messages.unshift({ seq: 2, role: 'assistant', modelId: model, text: 'ok' });
      const data = { messages, pagination: { hasMore: false, nextCursor: null } };
      const raw = JSON.stringify(data);
      return { ok: true, status: 200, text: async () => raw, json: async () => data };
    },
  });

  const res = await verifyModel({ rest, sessionId: targetId, model }, {
    now: () => new Date(clock.t),
    sleep: async (ms) => { sleeps.push(ms); clock.t += ms; },
    randomUUID: () => uid(921),
    pollScheduleMs: [500, 1500, 5000],
  });

  assert.deepEqual(res, { ok: true, modelId: model });
  assert.deepEqual(sleeps, [500, 1500, 5000, 5000]);
  assert.deepEqual(getStarts.map((ts) => ts - t0), [500, 2000, 7000, 12000]);
});

test('readCheckAnswer: checkSeq caching stops pagination at cached seq and chooses lowest seq when header is quoted', async () => {
  const targetId = uid(922), model = 'claude-opus-5-5';
  const header = `[wsr/1 CHECK ${uid(923)} - - - -]`;
  const state = { checkSeq: null };
  let phase = 1;
  const cursors = [];

  const rest = createRest({
    env: { FACTORY_API_KEY: FAKE_KEY },
    fetch: async (url) => {
      const cursor = new URL(url).searchParams.get('cursor');
      cursors.push(cursor);
      let data;
      if (phase === 1) {
        if (!cursor) {
          data = {
            messages: [{ seq: 20, role: 'user', text: 'newer chatter' }],
            pagination: { hasMore: true, nextCursor: 'p2' },
          };
        } else {
          data = {
            messages: [
              { seq: 13, role: 'user', text: `quoted:\n${header}` },
              { seq: 10, role: 'user', text: `${header}\n${CHECK_TEXT}` },
            ],
            pagination: { hasMore: true, nextCursor: 'should-not-fetch' },
          };
        }
      } else {
        // Phase 2: CHECK header text is omitted/changed on seq 10, hasMore is true,
        // yet pagination must stop on page 1 because seq <= cached checkSeq (10),
        // and earliest assistant message with seq > 10 (seq 11) must be selected.
        data = {
          messages: [
            { seq: 14, role: 'assistant', modelId: 'gpt-5.4', text: 'later assistant' },
            { seq: 11, role: 'assistant', modelId: model, text: 'first answer' },
            { seq: 10, role: 'user', text: 'older message at cached seq' },
          ],
          pagination: { hasMore: true, nextCursor: 'must-not-fetch-p2' },
        };
      }
      const raw = JSON.stringify(data);
      return { ok: true, status: 200, text: async () => raw, json: async () => data };
    },
  });

  const r1 = await readCheckAnswer(rest, targetId, header, model, { state });
  assert.equal(r1, null);
  assert.equal(state.checkSeq, 10, 'must cache the lowest matching CHECK seq');
  assert.deepEqual(cursors, [null, 'p2']);

  phase = 2;
  const r2 = await readCheckAnswer(rest, targetId, header, model, { state });
  assert.deepEqual(r2, { ok: true, modelId: model });
  assert.deepEqual(cursors, [null, 'p2', null], 'poll 2 must stop on page 1 once seq <= cached checkSeq');
});

test('readCheckAnswer: checks only newly fetched page for CHECK instead of rescanning collected pages', async () => {
  const targetId = uid(924), model = 'claude-opus-5-5';
  const header = `[wsr/1 CHECK ${uid(925)} - - - -]`;
  let page1TextReads = 0;

  const makePage1Msg = (seq) => ({
    seq,
    role: 'user',
    get text() {
      page1TextReads += 1;
      return `msg-${seq}`;
    },
  });

  const rest = {
    getMessages: async (_sid, params) => {
      if (!params.cursor) {
        return { data: { messages: [makePage1Msg(30)], pagination: { hasMore: true, nextCursor: 'p2' } } };
      }
      if (params.cursor === 'p2') {
        return { data: { messages: [{ seq: 20, role: 'user', text: 'other' }], pagination: { hasMore: true, nextCursor: 'p3' } } };
      }
      return {
        data: {
          messages: [
            { seq: 11, role: 'assistant', modelId: model, text: 'ok' },
            { seq: 10, role: 'user', text: `${header}\n${CHECK_TEXT}` },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      };
    },
  };

  const res = await readCheckAnswer(rest, targetId, header, model);
  assert.deepEqual(res, { ok: true, modelId: model });
  // msgText reads m.text twice per isCheckMsg call: page 1 msg is checked once on page 1
  // and once during the final lowest-seq pass (2 calls * 2 reads = 4), NOT rescanned on
  // pages 2 and 3 (which would have been 4 calls * 2 reads = 8).
  assert.equal(page1TextReads, 4);
});

test('Memoization: wsr team add with distinct --model and --agent-model spawns droid exec --help once and scans PATH once', async () => {
  const mainId = uid(920), projId = uid(921), roleId = uid(922);
  const platform = process.platform;
  const helpText = platform === 'win32' ? HELP_WIN : HELP_MAC;
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(path.join(stateDir, 'projects'), { recursive: true });
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId: uid(923) }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(stateDir, 'catalog.json'),
      JSON.stringify({ formatVersion: 1, templates: [{ id: 'dev', title: 'Dev', text: 'Do work' }] }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(stateDir, 'projects', `${projId}.json`),
      JSON.stringify({
        formatVersion: FORMAT_VERSION,
        projectId: projId,
        name: 'Alpha',
        status: 'ACTIVE',
        main: { sessionId: mainId, roleId, computerId: 'comp-a' },
        slots: [],
        questions: [],
        handoffs: [],
      }),
      'utf8',
    );
    let statProgCalls = 0;
    const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
    const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
    const e = makeEnv(tmp, {
      platform,
      helpText,
      env: { FACTORY_SESSION_ID: mainId },
      fsOverrides: {
        stat: async (orig, p, ...rest) => {
          if (p === defaultProg) {
            statProgCalls += 1;
            return { isFile: () => true, mtimeMs: 1700000000000, size: 4096 };
          }
          return orig(p, ...rest);
        },
      },
    });
    const code = await runCli(
      ['team', 'add', '--template', 'dev', '--model', 'claude-opus-5-5', '--agent-model', 'gpt-5.4', '--dry'],
      e.deps,
    );
    assert.equal(code, EXIT.OK);
    assert.equal(e.execCalls.length, 1, 'droid exec --help must be spawned once');
    assert.deepEqual(e.execCalls[0].args, ['exec', '--help']);
    assert.equal(statProgCalls, 1, 'PATH binary stat must run once');
    assert.equal(e.fsMutating.length, 0, '--dry must perform 0 filesystem writes');
  });
});

test('Memoization: deps-scoped cache reuses catalog and validated probes, and invalidates on PATH mutation', async () => {
  for (const [platform, dir1, dir2, progName, helpText] of [
    ['darwin', '/bin-one', '/bin-two', 'droid', HELP_MAC],
    ['win32', 'C:\\bin-one', 'C:\\bin-two', 'droid.exe', HELP_WIN],
  ]) {
    await withTempHome(async (tmp) => {
      const pm = pathMod(platform);
      const p1 = pm.join(dir1, progName);
      const p2 = pm.join(dir2, progName);
      const statCounts = { [p1]: 0, [p2]: 0 };
      const unlisted = 'model-unlisted-9';
      const e = makeEnv(tmp, {
        platform,
        helpText,
        env: { PATH: dir1 },
        fsOverrides: {
          stat: async (orig, p, ...rest) => {
            if (p === p1 || p === p2) {
              statCounts[p] += 1;
              // Deliberately omit mtimeMs/size to verify mocked stat bypasses disk cache cleanly
              return { isFile: () => true };
            }
            return orig(p, ...rest);
          },
          access: async (orig, p, ...rest) => (p === p1 || p === p2 ? undefined : orig(p, ...rest)),
        },
        execFile: async (_cmd, args) => {
          if (args[0] === 'exec' && args[1] === '--help') return { stdout: helpText, stderr: '' };
          if (args[0] === 'exec' && args[1] === '-m' && args[2] === unlisted) {
            throw Object.assign(new Error('Command failed'), {
              code: 1,
              stdout: '',
              stderr: 'No prompt received on stdin.\n',
            });
          }
          throw Object.assign(new Error('Command failed'), {
            code: 1,
            stdout: '',
            stderr: `Invalid model: ${args[2]}\n`,
          });
        },
      });

      assert.equal(await findProgram(e.deps), p1, platform);
      assert.equal(await findProgram(e.deps), p1, platform);
      assert.equal(statCounts[p1], 1, `${platform}: findProgram memoized per deps`);

      assert.equal(await resolveModel('claude-opus-5-5', e.deps), 'claude-opus-5-5', platform);
      assert.equal(await resolveModel('gpt-5.4', e.deps), 'gpt-5.4', platform);
      assert.equal(e.execCalls.length, 1, `${platform}: catalog memoized across models`);

      // Validated unlisted probe is memoized per deps
      assert.equal(await resolveModel(unlisted, e.deps), unlisted, platform);
      assert.equal(await resolveModel(unlisted, e.deps), unlisted, platform);
      assert.equal(e.execCalls.length, 2, `${platform}: validated -m probe memoized`);

      // Mutating PATH invalidates findProgram and catalog without reusing stale binary path
      e.deps.env.PATH = dir2;
      assert.equal(await findProgram(e.deps), p2, `${platform}: PATH change resolves new binary`);
      assert.equal(statCounts[p2], 1, platform);
      assert.equal(await resolveModel('claude-opus-5-5', e.deps), 'claude-opus-5-5', platform);
      assert.equal(e.execCalls.length, 3, `${platform}: new binary triggers fresh --help`);
      assert.equal(e.execCalls[2].cmd, p2, platform);
      assert.equal(e.fsMutating.length, 0, `${platform}: no disk writes`);
    });
  }
});

test('Disk cache: repeat CLI runs reuse model-cache.json and invalidate on binary/settings metadata or corruption', async () => {
  const ownId = uid(930), model = 'claude-opus-5-5';
  const platform = process.platform;
  const bin1 = platform === 'win32' ? 'C:\\real-bin-1' : '/real-bin-1';
  const bin2 = platform === 'win32' ? 'C:\\real-bin-2' : '/real-bin-2';
  const progName = platform === 'win32' ? 'droid.exe' : 'droid';
  const helpText = platform === 'win32' ? HELP_WIN : HELP_MAC;
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const cacheFile = path.join(stateDir, MODEL_CACHE_FILE);
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({
        formatVersion: FORMAT_VERSION,
        stateDirId: uid(931),
        ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
      }),
      'utf8',
    );
    const pm = pathMod(platform);
    const p1 = pm.join(bin1, progName);
    const p2 = pm.join(bin2, progName);
    let binMeta = { mtimeMs: 1700000001000, size: 8192 };
    const r = makeStandardRoutes(ownId, { answerModelId: model });
    const runOnce = async (pathVal = bin1, modelArg = model) => {
      const e = makeEnv(tmp, {
        platform,
        helpText,
        routes: r.routes,
        env: { FACTORY_SESSION_ID: ownId, PATH: pathVal },
        fsOverrides: {
          stat: async (orig, p, ...rest) => {
            if (p === p1 || p === p2) return { isFile: () => true, mtimeMs: binMeta.mtimeMs, size: binMeta.size };
            return orig(p, ...rest);
          },
          access: async (orig, p, ...rest) => (p === p1 || p === p2 ? undefined : orig(p, ...rest)),
        },
      });
      const code = await runCli(['model', 'set', ownId, modelArg], e.deps);
      return { code, e };
    };

    // 1. First run (absent settings.json): cache miss -> spawns --help once and writes model-cache.json
    const r1 = await runOnce();
    assert.equal(r1.code, EXIT.OK, 'run1');
    assert.equal(r1.e.execCalls.length, 1, 'run1 spawns --help');
    const cached1 = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
    assert.equal(cached1.binary.path, p1);
    assert.equal(cached1.settings.exists, false);

    // 2. Second run (same metadata): cache hit -> 0 execFile calls, 0 mutating fs calls
    const r2 = await runOnce();
    assert.equal(r2.code, EXIT.OK, 'run2');
    assert.equal(r2.e.execCalls.length, 0, 'run2 hits disk cache');
    assert.equal(r2.e.fsMutating.length, 0, 'run2 does not rewrite cache');

    // 3. Binary mtimeMs change -> invalidates cache and refreshes it
    binMeta = { mtimeMs: 1700000002000, size: 8192 };
    const r3 = await runOnce();
    assert.equal(r3.code, EXIT.OK, 'run3');
    assert.equal(r3.e.execCalls.length, 1, 'mtimeMs change invalidates cache');

    // 4. PATH change -> invalidates cache
    const r4 = await runOnce(bin2);
    assert.equal(r4.code, EXIT.OK, 'run4');
    assert.equal(r4.e.execCalls.length, 1, 'PATH change invalidates cache');

    // 5. Creating settings.json -> invalidates absent-settings cache entry and picks up custom id
    const customId = 'custom:cache-test:model-1';
    await writeSettings(tmp, { customModels: [{ id: customId }] });
    const r5 = await runOnce(bin2, customId);
    assert.equal(r5.code, EXIT.OK, 'run5');
    assert.equal(r5.e.execCalls.length, 1, 'creating settings.json invalidates cache');

    // 6. Repeat with settings.json unchanged -> cache hit
    const r6 = await runOnce(bin2, customId);
    assert.equal(r6.code, EXIT.OK, 'run6');
    assert.equal(r6.e.execCalls.length, 0, 'run6 hits cache with settings.json');

    // 7. Corrupt model-cache.json -> falls back cleanly to live lookup
    await fsp.writeFile(cacheFile, '{corrupt json', 'utf8');
    const r7 = await runOnce(bin2, customId);
    assert.equal(r7.code, EXIT.OK, 'run7');
    assert.equal(r7.e.execCalls.length, 1, 'corrupt cache falls back to live lookup');

    // 8. Unreadable settings.json with unchanged mtimeMs/size -> must NOT return stale cache hit; fails with SETTINGS_UNREADABLE
    const settingsFile = path.join(tmp, '.' + 'factory', 'settings.json');
    {
      const eUnreadable = makeEnv(tmp, {
        platform,
        helpText,
        routes: r.routes,
        env: { FACTORY_SESSION_ID: ownId, PATH: bin2 },
        fsOverrides: {
          stat: async (orig, p, ...rest) => {
            if (p === p1 || p === p2) return { isFile: () => true, mtimeMs: binMeta.mtimeMs, size: binMeta.size };
            return orig(p, ...rest);
          },
          access: async (orig, p, ...rest) => (p === p1 || p === p2 ? undefined : orig(p, ...rest)),
          readFile: async (orig, p, ...rest) => {
            if (p === settingsFile) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            return orig(p, ...rest);
          },
        },
      });
      assert.equal(await runCli(['model', 'set', ownId, customId], eUnreadable.deps), EXIT.FAIL, 'unreadable settings');
      assert.match(eUnreadable.err.join('\n'), /SETTINGS_UNREADABLE/);
      assert.equal(eUnreadable.calls.length, 0);
      assert.equal(eUnreadable.fsMutating.length, 0);
    }
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await fsp.chmod(settingsFile, 0o000);
      try {
        const rChmod = await runOnce(bin2, customId);
        assert.equal(rChmod.code, EXIT.FAIL, 'chmod 000 settings');
        assert.match(rChmod.e.err.join('\n'), /SETTINGS_UNREADABLE/);
        assert.equal(rChmod.e.calls.length, 0);
        assert.equal(rChmod.e.fsMutating.length, 0);
      } finally {
        await fsp.chmod(settingsFile, 0o600);
      }
    }

    // 9. Editing settings.json to invalid JSON -> invalidates cache and fails with SETTINGS_UNREADABLE
    await writeSettings(tmp, '{ broken settings json');
    const r8 = await runOnce(bin2, model);
    assert.equal(r8.code, EXIT.FAIL, 'run8');
    assert.match(r8.e.err.join('\n'), /SETTINGS_UNREADABLE/);
    assert.equal(r8.e.execCalls.length, 1, 'invalid settings invalidates cache');
  });
});

test('Disk cache zero-write guarantees: absent stateDir, --dry, and rejected commands never write model-cache.json', async () => {
  const targetId = uid(940), ownId = uid(941), model = 'claude-opus-5-5';
  const r = makeStandardRoutes(targetId, { answerModelId: model });

  // 1. Absent stateDir: wsr model set performs 0 mutating fs calls and never creates stateDir
  await withTempHome(async (tmp) => {
    const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
    const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
    const e = makeEnv(tmp, {
      routes: r.routes,
      env: { FACTORY_SESSION_ID: ownId },
      fsOverrides: {
        stat: async (orig, p, ...rest) => (p === defaultProg
          ? { isFile: () => true, mtimeMs: 1700000001000, size: 4096 } : orig(p, ...rest)),
      },
    });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], e.deps), EXIT.OK);
    assert.equal(e.fsMutating.length, 0);
    await assert.rejects(() => fsp.access(e.stateDir));
  });

  // 2. Existing stateDir + --dry or rejected command (missing --force, higher formatVersion): 0 mutating fs calls
  await withTempHome(async (tmp) => {
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId: uid(942) }),
      'utf8',
    );
    const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
    const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
    const statWithMeta = async (orig, p, ...rest) => (p === defaultProg
      ? { isFile: () => true, mtimeMs: 1700000001000, size: 4096 } : orig(p, ...rest));
    const before = await snapshotDir(stateDir);

    // --dry -> exit 0, 0 writes
    const eDry = makeEnv(tmp, { routes: r.routes, fsOverrides: { stat: statWithMeta } });
    assert.equal(await runCli(['model', 'set', targetId, model, '--dry', '--force'], eDry.deps), EXIT.OK);
    assert.equal(eDry.fsMutating.length, 0);
    assert.deepEqual(await snapshotDir(stateDir), before);

    // Rejected (missing --force) -> exit 7, 0 writes
    const eRej = makeEnv(tmp, { routes: r.routes, fsOverrides: { stat: statWithMeta } });
    assert.equal(await runCli(['model', 'set', targetId, model], eRej.deps), EXIT.REJECTED);
    assert.equal(eRej.fsMutating.length, 0);
    assert.deepEqual(await snapshotDir(stateDir), before);

    // Rejected (higher formatVersion) -> exit 5, 0 writes
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION + 1, stateDirId: uid(942) }),
      'utf8',
    );
    const beforeFmt = await snapshotDir(stateDir);
    const eFmt = makeEnv(tmp, { routes: r.routes, fsOverrides: { stat: statWithMeta } });
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eFmt.deps), EXIT.VERSION);
    assert.equal(eFmt.fsMutating.length, 0);
    assert.deepEqual(await snapshotDir(stateDir), beforeFmt);

    // Rejected (LOCK_BUSY while state lock is held) on cache miss -> exit 7, model-cache.json must NOT be written
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({
        formatVersion: FORMAT_VERSION,
        stateDirId: uid(942),
        ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
      }),
      'utf8',
    );
    await fsp.mkdir(path.join(stateDir, 'locks'), { recursive: true });
    const beforeLock = await snapshotDir(stateDir);
    const darwinProg = pathMod('darwin').join('/fake-bin', 'droid');
    const eLock = makeEnv(tmp, {
      platform: 'darwin',
      helpText: HELP_MAC,
      routes: r.routes,
      env: { FACTORY_SESSION_ID: ownId, PATH: '/fake-bin' },
      fsOverrides: {
        stat: async (orig, p, ...rest) => (p === darwinProg
          ? { isFile: () => true, mtimeMs: 1700000001000, size: 4096 } : orig(p, ...rest)),
        access: async (orig, p, ...rest) => (p === darwinProg ? undefined : orig(p, ...rest)),
        open: async (orig, p, ...rest) => {
          if (String(p).endsWith('state.lck')) throw Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' });
          return orig(p, ...rest);
        },
      },
    });
    eLock.deps.lockWaitMs = 0;
    assert.equal(await runCli(['model', 'set', targetId, model, '--force'], eLock.deps), EXIT.REJECTED);
    assert.match(eLock.err.join('\n'), /LOCK_BUSY/);
    await assert.rejects(() => fsp.access(path.join(stateDir, MODEL_CACHE_FILE)));
    assert.deepEqual(await snapshotDir(stateDir), beforeLock);
  });
});
