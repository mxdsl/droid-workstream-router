import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { fixedPrefixUid as uid, msgsPath } from '../test-helpers/session-api.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';

// Seam tests for the plugin hooks: SessionStart, UserPromptSubmit and Stop run bin/hook.mjs,
// which starts `wsr tick` detached and ends at once with exit 0 and no output. Each hook runs as
// its own process with stdin as Droid sends it. A preload (NODE_OPTIONS --import) gives the hook
// and every tick it starts a temp home and a fake REST that logs each call; it also logs each
// tick process, its exit code, and each hook's runtime from preload to exit. Without the preload
// the child would not run at all.
const IS_WIN = process.platform === 'win32';
const PLUGIN_DIR = fileURLToPath(new URL('../workstream-router/', import.meta.url));
const HOOK = path.join(PLUGIN_DIR, 'bin', 'hook.mjs');
const PLUGIN_JSON = path.join(PLUGIN_DIR, '.factory-plugin', 'plugin.json');
const CLI_URL = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;
const T0 = Date.parse('2026-05-01T12:00:00.000Z');
const AT_DEADLINE = T0 + 60 * MIN + 120;
const CASE_MS = 60000;
// The hook must end within 1 s, measured inside the hook process from preload load to 'exit'.
// Wall time from spawn to 'close' (which also waits for stdout and stderr to close) is bounded
// by the hook timeout declared in plugin.json.
const HOOK_LIMIT_MS = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PRELOAD = `
import fs from 'node:fs';
import os from 'node:os';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const loadedAt = performance.now();
const preloadEpoch = performance.timeOrigin + loadedAt;
const env = process.env;
if (!env.WSR_HOME || !env.WSR_CALLS) process.exit(97);
if (env.WSR_SPAWN_THROW) cp.spawn = () => { throw new Error('spawn failed'); };
os.userInfo = () => ({ homedir: env.WSR_HOME, username: 'test', uid: -1, gid: -1, shell: null });
os.homedir = () => env.WSR_HOME;
syncBuiltinESMExports();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.argv.slice(2).includes('tick')) {
  fs.appendFileSync(env.WSR_PROCS, JSON.stringify({ pid: process.pid, argv: process.argv.slice(1), cwd: process.cwd(),
    key: env.FACTORY_API_KEY === '${FAKE_KEY}' }) + '\\n');
  process.on('exit', (code) => fs.appendFileSync(env.WSR_EXITS, JSON.stringify({ pid: process.pid, code }) + '\\n'));
} else if (env.WSR_HOOKT) {
  process.on('exit', () => fs.appendFileSync(env.WSR_HOOKT, JSON.stringify({
    pid: process.pid, hookMs: performance.now() - loadedAt, preloadEpoch,
  }) + '\\n'));
}
const routes = JSON.parse(env.WSR_ROUTES || '{}');
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = String(init.method ?? 'GET').toUpperCase();
  let first = null;
  if (init.body) { try { const b = JSON.parse(init.body); first = String(b.text ?? b.prompt ?? '').split('\\n')[0]; } catch {} }
  fs.appendFileSync(env.WSR_CALLS, JSON.stringify({ method, path: u.pathname, query: u.search, first }) + '\\n');
  const spec = routes[method + ' ' + u.pathname + u.search] ?? routes[method + ' ' + u.pathname] ?? routes['*'];
  if (!spec) {
    const raw = JSON.stringify({ error: 'unhandled' });
    return { ok: false, status: 404, text: async () => raw, json: async () => JSON.parse(raw) };
  }
  if (spec.delay) await sleep(spec.delay);
  if (spec.hang) {
    return new Promise((_, reject) => {
      init.signal?.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    });
  }
  const status = spec.status ?? 200, raw = JSON.stringify(spec.json ?? {});
  return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
};
`;

const readLines = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function childEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(FACTORY_|WSR_|DROID_|CLAUDE_|NODE_OPTIONS$)/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

function makeCtx(root, home, routes = {}) {
  const preload = path.join(root, 'preload.mjs');
  if (!fs.existsSync(preload)) fs.writeFileSync(preload, PRELOAD);
  const files = {
    calls: path.join(root, 'calls.jsonl'),
    procs: path.join(root, 'procs.jsonl'),
    exits: path.join(root, 'exits.jsonl'),
    hookt: path.join(root, 'hookt.jsonl'),
  };
  const env = childEnv({
    HOME: home, USERPROFILE: home, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    WSR_HOME: home, WSR_CALLS: files.calls, WSR_PROCS: files.procs, WSR_EXITS: files.exits, WSR_HOOKT: files.hookt,
    WSR_ROUTES: JSON.stringify(routes), FACTORY_API_KEY: FAKE_KEY,
    DROID_PLUGIN_ROOT: PLUGIN_DIR, CLAUDE_PLUGIN_ROOT: PLUGIN_DIR,
  });
  return {
    env, files,
    calls: () => readLines(files.calls),
    procs: () => readLines(files.procs),
    exits: () => readLines(files.exits),
    hookt: () => readLines(files.hookt),
  };
}

const hookInput = (event, extra = {}) => JSON.stringify({
  session_id: uid(77), transcript_path: path.join(os.tmpdir(), 'none.jsonl'), cwd: os.tmpdir(),
  permission_mode: 'auto-low', hook_event_name: event,
  ...(event === 'SessionStart' ? { source: 'startup' } : {}),
  ...(event === 'UserPromptSubmit' ? { prompt: 'hello', has_images: false } : {}),
  ...(event === 'Stop' ? { stop_hook_active: false, tool_execution_count: 0, elapsed_time: 1 } : {}),
  ...extra,
});

const live = new Set();

// Runs the hook like Droid's exec form: `node <plugin>/bin/hook.mjs`, JSON on stdin.
function runHook(ctx, { stdin = hookInput('UserPromptSubmit'), keepOpen = false, hookPath = HOOK, cwd = os.tmpdir() } = {}) {
  const started = performance.now();
  const spawnEpoch = performance.timeOrigin + started;
  const child = spawn(process.execPath, [hookPath], { env: ctx.env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15000, killSignal: 'SIGKILL' });
  live.add(child);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { stderr += d; });
  child.stdin.on('error', () => {});
  child.stdin.write(stdin);
  if (!keepOpen) child.stdin.end();
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      live.delete(child);
      resolve({ code, signal, stdout, stderr, wallMs: performance.now() - started, pid: child.pid, spawnEpoch });
    });
  });
}

let cachedDroidTimeoutMs = null;
function droidHookTimeoutMs() {
  if (cachedDroidTimeoutMs !== null) return cachedDroidTimeoutMs;
  const manifest = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
  const timeouts = Object.values(manifest.hooks ?? {})
    .flatMap((groups) => groups.flatMap((g) => g.hooks ?? []))
    .map((h) => h.timeout);
  assert.ok(timeouts.length > 0 && timeouts.every((t) => Number.isFinite(t) && t > 0), `invalid hook timeout in ${PLUGIN_JSON}: ${JSON.stringify(timeouts)}`);
  cachedDroidTimeoutMs = Math.min(...timeouts) * 1000;
  return cachedDroidTimeoutMs;
}

async function assertQuietHook(ctx, r, what = 'hook') {
  const show = JSON.stringify({ code: r.code, signal: r.signal, ms: Math.round(r.wallMs), stdout: r.stdout.slice(0, 400), stderr: r.stderr.slice(0, 400) });
  assert.equal(r.code, 0, `${what} exit code: ${show}`);
  assert.equal(r.stdout, '', `${what} wrote to stdout: ${show}`);
  assert.equal(r.stderr, '', `${what} wrote to stderr: ${show}`);
  const entry = ctx.hookt().findLast((e) => e.pid === r.pid);
  const hookMs = entry && Number.isFinite(entry.hookMs) ? entry.hookMs : null;
  const startToPreloadMs = entry && Number.isFinite(entry.preloadEpoch) ? Math.max(0, entry.preloadEpoch - r.spawnEpoch) : null;
  const wallMs = r.wallMs;
  const fmt = (v) => (v === null ? 'n/a' : `${Math.round(v)} ms`);
  const timing = `hook from preload=${fmt(hookMs)}, Node start to preload=${fmt(startToPreloadMs)}, spawn->close=${fmt(wallMs)}`;
  assert.ok(entry && hookMs !== null, `${what} never reached exit (${timing})`);
  assert.ok(hookMs <= HOOK_LIMIT_MS, `${what} exceeded ${HOOK_LIMIT_MS} ms promise (${timing})`);
  const droidTimeoutMs = droidHookTimeoutMs();
  assert.ok(wallMs <= droidTimeoutMs, `${what} exceeded Droid hook timeout ${droidTimeoutMs} ms (${timing})`);
}

async function waitFor(check, what, ms = 20000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}

// Waits until every tick the hooks started has ended.
async function ticksDone(ctx, n, ms = 20000) {
  await waitFor(() => ctx.procs().length >= n, `${n} tick process(es) to start`, ms);
  await waitFor(() => ctx.exits().length >= ctx.procs().length, 'the ticks to end', ms);
  return ctx.exits();
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-hook-'));
  try {
    await fn(root);
  } finally {
    for (const c of live) { try { c.kill('SIGKILL'); } catch {} }
    for (const p of readLines(path.join(root, 'procs.jsonl'))) {
      if (!isAlive(p.pid)) continue;
      if (IS_WIN) spawnSync('taskkill', ['/F', '/PID', String(p.pid)], { windowsHide: true, timeout: 10000 });
      else { try { process.kill(p.pid, 'SIGKILL'); } catch {} }
    }
    for (const p of readLines(path.join(root, 'procs.jsonl'))) {
      const until = Date.now() + 5000;
      while (isAlive(p.pid) && Date.now() < until) await sleep(25);
      assert.equal(isAlive(p.pid), false, `tick process ${p.pid} still runs after the test`);
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const newHome = (root, name) => {
  const home = path.join(root, name);
  fs.mkdirSync(home, { recursive: true });
  return home;
};
const stateDirOf = (home) => path.join(home, STATE_DIR_NAME);
const outboxEvents = (home) => {
  const dir = path.join(stateDirOf(home), 'outbox');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
};
function snapshotState(home) {
  const out = {};
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === 'locks') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { out[`${r}/`] = ''; walk(p, r); } else out[r] = fs.readFileSync(p, 'utf8');
    }
  };
  if (fs.existsSync(stateDirOf(home))) walk(stateDirOf(home), '');
  return out;
}
const countIn = (s, id) => (s.match(new RegExp(id, 'g')) ?? []).length;

// In-process commands of today, used to build state and to read what the next command reports.
function fakeFetch(routes, calls) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, path: u.pathname, query: u.search, body };
    calls.push(rec);
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[`${method} ${u.pathname}`] ?? routes['*'];
    if (!handler) return { ok: false, status: 404, text: async () => '{"error":"unhandled"}' };
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200, raw = JSON.stringify(spec.json ?? {});
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
}

async function cli(home, argv, { now = Date.now(), routes = {}, uuidStart = 100, execFile = async () => ({ stdout: '', stderr: '' }), fsOver = {} } = {}) {
  const calls = [], out = [], err = [];
  let seq = uuidStart;
  const bin = IS_WIN ? 'C:\\fake-bin' : '/fake-bin';
  const prog = path.join(bin, IS_WIN ? 'droid.exe' : 'droid');
  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
    fs: {
      ...fsp,
      stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
      access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
      ...fsOver,
    },
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, PATH: bin },
    fetch: fakeFetch(routes, calls),
    execFile,
    sleep: async () => {},
    now: () => new Date(now),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    updateCheck: installedRouter(home),
  };
  const code = await runCli(argv, deps);
  return { code, out, err, calls };
}

const wsList = (...items) => ({
  'GET /api/v0/sessions/workstreams/home': { status: 200, json: { workstreams: items } },
});

// One free message whose deadline is already over at the real clock: sent 61 minutes ago.
async function sendDue(home, { targetId = uid(1), title = 'TargetA', sentAt = Date.now() - 61 * MIN } = {}) {
  let header = null;
  const msgFile = path.join(home, `send-due-${targetId}.txt`);
  fs.writeFileSync(msgFile, 'hello\n', 'utf8');
  const r = await cli(home, ['send', targetId, '--file', msgFile], {
    now: sentAt,
    routes: {
      ...wsList({ sessionId: targetId, title }),
      [`POST ${msgsPath(targetId)}`]: (rec) => { header = rec.body.text.split('\n')[0]; return { status: 200, json: {} }; },
    },
  });
  assert.equal(r.code, EXIT.PENDING, JSON.stringify(r.err));
  return { targetId, header, eventId: outboxEvents(home)[0].eventId };
}

const historyFound = (targetId, header, delay = 0) => ({
  [`GET ${msgsPath(targetId)}?role=user&limit=50`]: {
    status: 200, delay, json: { messages: [{ role: 'user', text: `${header}\n\nhello` }] },
  },
});

const tickArgvOk = (p) => p.argv.length === 2 && path.basename(p.argv[0]) === 'wsr.mjs' && p.argv[1] === 'tick';

test('plugin.json registers SessionStart, UserPromptSubmit and Stop, each once, in exec form: node with only the hook path, no shell, no other event', () => {
  const manifest = JSON.parse(fs.readFileSync(PLUGIN_JSON, 'utf8'));
  assert.ok(manifest.hooks && typeof manifest.hooks === 'object' && !Array.isArray(manifest.hooks), `plugin.json has no inline hooks map: ${JSON.stringify(manifest)}`);
  assert.deepEqual(Object.keys(manifest.hooks).sort(), ['SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    const cmds = manifest.hooks[ev].flatMap((g) => g.hooks ?? []);
    assert.equal(cmds.length, 1, `${ev}: ${JSON.stringify(manifest.hooks[ev])}`);
    const [h] = cmds;
    assert.equal(h.type, 'command');
    assert.equal(h.command, 'node');
    assert.deepEqual(h.args, ['${DROID_PLUGIN_ROOT}/bin/hook.mjs']);
    assert.equal(h.shell, undefined);
    assert.ok(Number.isInteger(h.timeout) && h.timeout >= 2 && h.timeout <= 10, `${ev} timeout: ${h.timeout}`);
    for (const g of manifest.hooks[ev]) assert.equal(g.matcher ?? '', '', `${ev} must not filter by matcher`);
  }
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json')), false, 'hooks belong in plugin.json only');
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, 'hooks.json')), false, 'hooks belong in plugin.json only');
});

test('hook seam: on Windows, macOS and Linux one detached tick with fixed arguments and no stdio; on other systems no process at all', async () => {
  assert.ok(fs.existsSync(HOOK), 'workstream-router/bin/hook.mjs is missing');
  const { runHook: run } = await import(pathToFileURL(HOOK).href);
  assert.equal(typeof run, 'function', 'hook.mjs exports no runHook');
  for (const platform of ['win32', 'darwin', 'linux', 'freebsd']) {
    const spawned = [];
    const fakeSpawn = (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { on() {}, unref() {} }; };
    const env = { FACTORY_API_KEY: FAKE_KEY, PATH: '/x' };
    run({ platform, spawn: fakeSpawn, execPath: '/node', wsrPath: '/plugin/bin/wsr.mjs', env, stdin: '{"prompt":"$(touch x)"}' });
    if (platform !== 'freebsd') {
      assert.equal(spawned.length, 1, platform);
      const [s] = spawned;
      assert.equal(s.cmd, '/node');
      assert.deepEqual(s.args, ['/plugin/bin/wsr.mjs', 'tick']);
      assert.equal(s.opts.detached, true);
      assert.equal(s.opts.stdio, 'ignore');
      assert.equal(s.opts.windowsHide, true);
      assert.notEqual(s.opts.shell, true);
      assert.equal(s.opts.env, env, 'the tick gets the hook environment unchanged (FACTORY_API_KEY)');
    } else {
      assert.equal(spawned.length, 0, `${platform}: no tick without an OS lock`);
    }
  }
});

test('hook: a prompt with a due deadline -> hook ends at once, exit 0, no output; the detached tick works it off; the next status reports it once', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId, header, eventId } = await sendDue(a);
    const ctx = makeCtx(root, a, historyFound(targetId, header, 5000));
    const r = await runHook(ctx);
    await assertQuietHook(ctx, r);
    await waitFor(() => ctx.procs().length >= 1, 'one tick process to start');
    assert.equal(ctx.procs().length, 1);
    assert.equal(ctx.exits().length, 0, 'the hook waited for the tick');
    const exits = await ticksDone(ctx, 1);
    const procs = ctx.procs();
    assert.equal(procs.length, 1);
    assert.ok(tickArgvOk(procs[0]), JSON.stringify(procs[0]));
    assert.equal(procs[0].key, true, 'the tick did not get FACTORY_API_KEY');
    assert.deepEqual(exits.map((e) => e.code), [EXIT.UNPROVEN]);
    assert.deepEqual(ctx.calls().map((c) => `${c.method} ${c.path}${c.query}`), [`GET ${msgsPath(targetId)}?role=user&limit=50`]);
    assert.equal(outboxEvents(a)[0].endState, 'PROVEN_IN_HISTORY');
    const s1 = await cli(a, ['status']);
    assert.equal(s1.code, EXIT.UNPROVEN, JSON.stringify(s1));
    assert.deepEqual(s1.calls, []);
    assert.equal(countIn(s1.out.join('\n'), eventId), 1, JSON.stringify(s1.out));
    const s2 = await cli(a, ['status']);
    assert.equal(s2.code, EXIT.OK);
    assert.equal(countIn(s2.out.join('\n'), eventId), 0);
  });
});

test('hook: SessionStart, UserPromptSubmit and Stop each start one tick; nothing due -> ticks end 0, no REST call, no state created', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const ctx = makeCtx(root, a, { '*': { status: 500, json: {} } });
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
      const r = await runHook(ctx, { stdin: hookInput(ev) });
      await assertQuietHook(ctx, r, ev);
    }
    const exits = await ticksDone(ctx, 3);
    assert.equal(ctx.procs().length, 3);
    assert.ok(ctx.procs().every(tickArgvOk), JSON.stringify(ctx.procs()));
    assert.deepEqual(exits.map((e) => e.code), [0, 0, 0]);
    assert.deepEqual(ctx.calls(), []);
    assert.equal(fs.existsSync(stateDirOf(a)), false, 'a tick without due work created the state directory');
  });
});

test('hook with broken stdin (invalid JSON, 10 MB, held open, shell text in the prompt): exit 0, no output, within the limit; the tick starts with fixed arguments', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const ctx = makeCtx(root, a);
    const cases = [
      { what: 'invalid JSON', stdin: '{"session_id": ' },
      { what: 'empty', stdin: '' },
      { what: '10 MB', stdin: 'x'.repeat(10 * 1024 * 1024) },
      { what: 'held open', stdin: hookInput('UserPromptSubmit').slice(0, 20), keepOpen: true },
      { what: 'shell text', stdin: hookInput('UserPromptSubmit', { prompt: '"; $(echo pwned) `id` & del x | rm -rf ~', session_id: '../../x' }) },
    ];
    for (const c of cases) {
      const r = await runHook(ctx, c);
      await assertQuietHook(ctx, r, `hook (${c.what})`);
    }
    await ticksDone(ctx, cases.length);
    assert.equal(ctx.procs().length, cases.length);
    assert.ok(ctx.procs().every(tickArgvOk), JSON.stringify(ctx.procs()));
    assert.ok(ctx.procs().every((p) => !JSON.stringify(p.argv).includes('pwned')));
    assert.deepEqual(ctx.calls(), []);
  });
});

test('hook without wsr.mjs next to it: exit 0, no output, within the limit', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const ctx = makeCtx(root, a);
    const lonely = path.join(root, 'plugin', 'bin', 'hook.mjs');
    fs.mkdirSync(path.dirname(lonely), { recursive: true });
    if (fs.existsSync(HOOK)) fs.copyFileSync(HOOK, lonely);
    const r = await runHook(ctx, { hookPath: lonely });
    await assertQuietHook(ctx, r);
    await sleep(500);
    assert.deepEqual(ctx.calls(), []);
  });
});

test('hook with broken state (outbox file with invalid JSON) or a newer format: hook silent and exit 0; the tick ends 5 with no REST call and no change', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendDue(a);
    const ob = path.join(stateDirOf(a), 'outbox');
    fs.writeFileSync(path.join(ob, fs.readdirSync(ob).find((f) => f.endsWith('.json'))), '{ broken');
    const b = newHome(root, 'b');
    await sendDue(b);
    const fmt = path.join(stateDirOf(b), 'format.json');
    fs.writeFileSync(fmt, JSON.stringify({ ...JSON.parse(fs.readFileSync(fmt, 'utf8')), formatVersion: FORMAT_VERSION + 1 }));
    for (const home of [a, b]) {
      const before = snapshotState(home);
      const ctx = makeCtx(fs.mkdtempSync(path.join(root, 'run-')), home, { '*': { status: 200, json: {} } });
      const r = await runHook(ctx);
      await assertQuietHook(ctx, r);
      const exits = await ticksDone(ctx, 1);
      assert.deepEqual(exits.map((e) => e.code), [EXIT.VERSION]);
      assert.deepEqual(ctx.calls(), []);
      assert.deepEqual(snapshotState(home), before);
    }
  });
});

test('hook while the API hangs: the hook still ends within the limit, exit 0, no output, while its tick is still running', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendDue(a);
    const ctx = makeCtx(root, a, { '*': { hang: true } });
    const r = await runHook(ctx);
    await assertQuietHook(ctx, r);
    await waitFor(() => ctx.calls().length === 1, 'the tick to call the API');
    const [p] = ctx.procs();
    assert.equal(isAlive(p.pid), true, 'the tick should still wait for the API');
    assert.deepEqual(ctx.exits(), []);
  });
});

test('hook: ten hooks at once on one due deadline -> every hook silent within the limit; one history read in total; the next status reports it once', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId, header, eventId } = await sendDue(a);
    const ctx = makeCtx(root, a, historyFound(targetId, header, 800));
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => runHook(ctx, { stdin: hookInput(i % 2 ? 'Stop' : 'UserPromptSubmit') })));
    for (const r of rs) await assertQuietHook(ctx, r);
    const exits = await ticksDone(ctx, 10);
    assert.equal(exits.filter((e) => e.code === EXIT.UNPROVEN).length, 1, JSON.stringify(exits));
    assert.ok(exits.every((e) => [EXIT.OK, EXIT.UNPROVEN, EXIT.REJECTED].includes(e.code)), JSON.stringify(exits));
    assert.equal(ctx.calls().length, 1, JSON.stringify(ctx.calls()));
    const s1 = await cli(a, ['status']);
    assert.equal(s1.code, EXIT.UNPROVEN);
    assert.equal(countIn(s1.out.join('\n'), eventId), 1);
    const s2 = await cli(a, ['status']);
    assert.equal(countIn(s2.out.join('\n'), eventId), 0);
  });
});

test('hook tick next to a command: the command waits for the lock the tick holds; one history read in total, the line reported once', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const { targetId, header, eventId } = await sendDue(a);
    const ctx = makeCtx(root, a, historyFound(targetId, header, 1500));
    const r = await runHook(ctx);
    await assertQuietHook(ctx, r);
    await waitFor(() => ctx.calls().length === 1, 'the tick to hold the lock and call the API');
    const s = await cli(a, ['status'], { routes: historyFound(targetId, header) });
    await ticksDone(ctx, 1);
    assert.deepEqual(s.calls, [], 'status repeated the history read of the tick');
    const s2 = await cli(a, ['status']);
    assert.equal(countIn([...s.out, ...s2.out].join('\n'), eventId), 1, JSON.stringify([s.out, s2.out]));
  });
});

// A tick process that survives `wsr uninstall` must not work: it was started before the uninstall
// and reaches the lock after it. A tick started after the uninstall works as before.
const SURVIVOR_SCRIPT = `
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
const env = process.env;
const { runCli } = await import(env.WSR_CLI_URL);
const home = env.WSR_HOME;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pauseDir = env.WSR_PAUSE_DIR;
// Pause points: 'outbox' while reading the outbox (early, without the lock), 'locks' at the
// first look at the locks folder, the first step of taking the state lock, after every read a
// tick makes without the lock.
const pauseAt = env.WSR_PAUSE_AT || 'locks';
const pause = async () => {
  fs.writeFileSync(path.join(pauseDir, 'inside'), String(process.pid));
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(path.join(pauseDir, 'go'))) {
    if (Date.now() > deadline) process.exit(3);
    await sleep(20);
  }
};
const shouldPause = (p, name) => pauseDir && pauseAt === name && path.basename(String(p)) === name
  && !fs.existsSync(path.join(pauseDir, 'go'));
let markReads = 0;
const wrappedFs = {
  ...fsp,
  readdir: async (p, ...rest) => {
    if (shouldPause(p, 'outbox')) await pause();
    return fsp.readdir(p, ...rest);
  },
  lstat: async (p, ...rest) => {
    if (shouldPause(p, 'locks')) await pause();
    return fsp.lstat(p, ...rest);
  },
  readFile: async (p, ...rest) => {
    if (path.basename(String(p)) === 'uninstalled.json') {
      markReads += 1;
      if (env.WSR_MARK_FAIL_FROM && markReads >= Number(env.WSR_MARK_FAIL_FROM)) {
        const e = new Error('resource busy'); e.code = env.WSR_MARK_FAIL_CODE || 'EBUSY'; throw e;
      }
    }
    if (env.WSR_MARK_FAIL && pauseDir && path.basename(String(p)) === 'uninstalled.json' && fs.existsSync(path.join(pauseDir, 'go'))) {
      const e = new Error('resource busy'); e.code = env.WSR_MARK_FAIL; throw e;
    }
    return fsp.readFile(p, ...rest);
  },
};
const routes = JSON.parse(env.WSR_ROUTES || '{}');
const fetch = async (url, init = {}) => {
  const u = new URL(url);
  const method = String(init.method ?? 'GET').toUpperCase();
  fs.appendFileSync(env.WSR_CALLS, JSON.stringify({ method, path: u.pathname, query: u.search }) + '\\n');
  const spec = routes[method + ' ' + u.pathname + u.search] ?? routes['*'] ?? { status: 404, json: {} };
  const status = spec.status ?? 200, raw = JSON.stringify(spec.json ?? {});
  return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
};
const deps = {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: () => home },
  fs: wrappedFs, platform: process.platform, env: { FACTORY_API_KEY: '${FAKE_KEY}' },
  fetch, now: () => new Date(Number(env.WSR_NOW)), randomUUID: () => '${uid(999)}',
};
process.exitCode = await runCli(['tick'], deps);
`;

function startTick(root, home, { now, routes, pauseDir = '', markFail = '', pauseAt = '' }) {
  const calls = path.join(root, `tick-calls-${Math.random().toString(16).slice(2)}.jsonl`);
  const env = childEnv({ WSR_CLI_URL: CLI_URL, WSR_HOME: home, WSR_NOW: String(now), WSR_ROUTES: JSON.stringify(routes), WSR_CALLS: calls, WSR_PAUSE_DIR: pauseDir, WSR_MARK_FAIL: markFail, WSR_PAUSE_AT: pauseAt });
  const child = spawn(process.execPath, ['--input-type=module', '-e', SURVIVOR_SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, killSignal: 'SIGKILL', windowsHide: true });
  live.add(child);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => { live.delete(child); resolve({ code, stdout, stderr, calls: readLines(calls) }); });
  });
  return { done };
}

function startTickMarkFailFrom(root, home, { now, routes, failFrom, failCode }) {
  const calls = path.join(root, `tick-calls-${Math.random().toString(16).slice(2)}.jsonl`);
  const env = childEnv({ WSR_CLI_URL: CLI_URL, WSR_HOME: home, WSR_NOW: String(now), WSR_ROUTES: JSON.stringify(routes), WSR_CALLS: calls, WSR_MARK_FAIL_FROM: String(failFrom), WSR_MARK_FAIL_CODE: failCode });
  const child = spawn(process.execPath, ['--input-type=module', '-e', SURVIVOR_SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, killSignal: 'SIGKILL', windowsHide: true });
  live.add(child);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8'); child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => { live.delete(child); resolve({ code, stdout, stderr, calls: readLines(calls) }); });
  });
  return { done };
}

test('uninstall while a tick runs (paused while reading the outbox, and right before the lock): the surviving tick takes the lock after the uninstall and ends 7 silently with no REST call and no change; a tick started later works', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    for (const pauseAt of ['outbox', 'locks']) {
      const a = newHome(root, `a-${pauseAt}`);
      const { targetId, header, eventId } = await sendDue(a, { sentAt: T0 });
      const routes = historyFound(targetId, header);
      const pauseDir = path.join(root, `pause-${pauseAt}`);
      fs.mkdirSync(pauseDir);
      const survivor = startTick(root, a, { now: AT_DEADLINE, routes, pauseDir, pauseAt });
      await waitFor(() => fs.existsSync(path.join(pauseDir, 'inside')), `the tick to pause at ${pauseAt}`);
      const u = await cli(a, ['uninstall'], { now: T0 + 30 * MIN });
      assert.equal(u.code, EXIT.OK, JSON.stringify(u));
      const before = snapshotState(a);
      fs.writeFileSync(path.join(pauseDir, 'go'), '');
      const rs = await survivor.done;
      assert.deepEqual(rs.calls, [], `${pauseAt}: the surviving tick called the API after uninstall`);
      assert.equal(rs.code, EXIT.REJECTED, JSON.stringify(rs));
      assert.equal(rs.stdout, '');
      assert.equal(rs.stderr, '');
      assert.deepEqual(snapshotState(a), before, `${pauseAt}: the surviving tick changed the state`);
      assert.equal(outboxEvents(a).find((e) => e.eventId === eventId).endState, null);

      const later = await startTick(root, a, { now: AT_DEADLINE, routes }).done;
      assert.equal(later.code, EXIT.UNPROVEN, JSON.stringify(later));
      assert.equal(later.calls.length, 1);
      assert.equal(outboxEvents(a)[0].endState, 'PROVEN_IN_HISTORY');
    }
  });
});

test('hook when starting the tick fails (spawn throws): exit 0, no output, within the limit, no tick', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendDue(a);
    const ctx = makeCtx(root, a);
    ctx.env.WSR_SPAWN_THROW = '1';
    const r = await runHook(ctx);
    await assertQuietHook(ctx, r);
    await sleep(500);
    assert.deepEqual(ctx.procs(), []);
    assert.deepEqual(ctx.calls(), []);
  });
});

const markFile = (home) => path.join(stateDirOf(home), 'uninstalled.json');
const readMark = (home) => (fs.existsSync(markFile(home)) ? fs.readFileSync(markFile(home), 'utf8') : null);

test('uninstall mark: a failed `droid plugin uninstall` leaves no mark; a successful one writes it', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendDue(a, { sentAt: Date.now() });
    const failing = async () => { const e = new Error('uninstall failed'); e.code = 1; e.stdout = ''; e.stderr = 'boom'; throw e; };
    const u1 = await cli(a, ['uninstall'], { execFile: failing });
    assert.notEqual(u1.code, EXIT.OK, JSON.stringify(u1));
    assert.equal(readMark(a), null, 'a failed uninstall wrote the mark');
    const u2 = await cli(a, ['uninstall']);
    assert.equal(u2.code, EXIT.OK, JSON.stringify(u2));
    assert.notEqual(readMark(a), null, 'no uninstalled.json after a successful uninstall');
  });
});

test('uninstall mark: each successful uninstall writes a new mark', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendDue(a, { sentAt: Date.now() });
    assert.equal((await cli(a, ['uninstall'], { uuidStart: 300 })).code, EXIT.OK);
    const m1 = readMark(a);
    assert.notEqual(m1, null, 'no uninstalled.json after a successful uninstall');
    assert.equal((await cli(a, ['uninstall'], { uuidStart: 400 })).code, EXIT.OK);
    const m2 = readMark(a);
    assert.notEqual(m2, null);
    assert.notEqual(m2, m1, 'the second uninstall kept the mark of the first');
  });
});

test('uninstall mark: writing the mark fails after a successful uninstall -> exit 0, done line, one warning line on stderr', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    await sendDue(a, { sentAt: Date.now() });
    const deny = (orig) => async (p, ...r) => {
      if (path.basename(String(p)).startsWith('uninstalled')) { const e = new Error('denied'); e.code = 'EPERM'; throw e; }
      return orig(p, ...r);
    };
    const u = await cli(a, ['uninstall'], { fsOver: { writeFile: deny(fsp.writeFile), open: deny(fsp.open), rename: deny(fsp.rename) } });
    assert.equal(u.code, EXIT.OK, JSON.stringify(u));
    assert.ok(u.out.some((l) => l.startsWith('uninstall: done')), JSON.stringify(u.out));
    assert.equal(u.err.length, 1, `expected one warning line about the mark, got ${JSON.stringify(u.err)}`);
    assert.match(u.err[0], /uninstalled\.json/);
    assert.equal(readMark(a), null);
  });
});

test('tick with a read error on the mark under the lock (EBUSY, EPERM): ends 7, no REST call, no change', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    for (const code of ['EBUSY', 'EPERM']) {
      const a = newHome(root, code);
      const { targetId, header } = await sendDue(a, { sentAt: T0 });
      const pauseDir = path.join(root, `pause-${code}`);
      fs.mkdirSync(pauseDir);
      fs.writeFileSync(path.join(pauseDir, 'go'), '');
      const before = snapshotState(a);
      const r = await startTick(root, a, { now: AT_DEADLINE, routes: historyFound(targetId, header), pauseDir, markFail: code }).done;
      assert.deepEqual(r.calls, [], `${code}: the tick called the API although it could not read the mark`);
      assert.equal(r.code, EXIT.REJECTED, JSON.stringify(r));
      assert.equal(r.stdout + r.stderr, '');
      assert.deepEqual(snapshotState(a), before);
    }
    for (const code of ['EBUSY', 'EPERM']) {
      const a = newHome(root, `lock-${code}`);
      const { targetId, header } = await sendDue(a, { sentAt: T0 });
      const before = snapshotState(a);
      const r = await startTickMarkFailFrom(root, a, { now: AT_DEADLINE, routes: historyFound(targetId, header), failFrom: 2, failCode: code }).done;
      assert.deepEqual(r.calls, [], `${code} (second read under lock): the tick called the API although it could not read the mark`);
      assert.equal(r.code, EXIT.REJECTED, JSON.stringify(r));
      assert.equal(r.stdout + r.stderr, '');
      assert.deepEqual(snapshotState(a), before);
    }
  });
});

test('hook with Node diagnostics in its environment (NODE_DEBUG=child_process): exit 0, no output, the key never printed', { timeout: CASE_MS, skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withRoot(async (root) => {
    const a = newHome(root, 'a');
    const ctx = makeCtx(root, a);
    ctx.env.NODE_DEBUG = 'child_process';
    const r = await runHook(ctx);
    assert.equal(r.stdout.includes(FAKE_KEY), false, 'hook printed FACTORY_API_KEY to stdout');
    assert.equal(r.stderr.includes(FAKE_KEY), false, 'hook printed FACTORY_API_KEY to stderr');
    await assertQuietHook(ctx, r);
    await ticksDone(ctx, 1);
  });
});
