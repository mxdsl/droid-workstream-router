import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { format as formatArgs } from 'node:util';
import { MAY_WRITE_FS_METHODS, isFsWrite } from './fs-writes.mjs';
import { FAKE_KEY } from './state-harness.mjs';

export const DRIVER_PATH = fileURLToPath(import.meta.url);
export const DEFAULT_CLI_URL = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
export const DEFAULT_TIMEOUT_MS = 45000;
export const DEFAULT_DROID_HELP = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-a   Model A\n';

const DEFAULT_DRIVER_OPTIONS = Object.freeze({
  now: undefined,
  routes: {},
  uuidStart: 900,
  ownId: '',
  noKey: false,
  lockWaitMs: undefined,
  budgetMs: undefined,
  restTimeoutMs: undefined,
  perfClock: false,
  fakeDroid: false,
  fastSleep: false,
  pauseDir: '',
  pauseMatch: '',
  trackOutboxReads: false,
  outboxReadDelayMs: 0,
});

function resolveDriverOptions(options = {}) {
  const resolved = { ...DEFAULT_DRIVER_OPTIONS };
  for (const key of Object.keys(DEFAULT_DRIVER_OPTIONS)) {
    if (options[key] !== undefined) resolved[key] = options[key];
  }
  return resolved;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isOutboxJson = (filePath) => {
  const normalized = String(filePath).replace(/\\/g, '/').toLowerCase();
  return normalized.includes('/outbox/') && normalized.endsWith('.json');
};

export function createCountingFs({
  fakeDroid = DEFAULT_DRIVER_OPTIONS.fakeDroid,
  pauseDir = DEFAULT_DRIVER_OPTIONS.pauseDir,
  pauseMatch = DEFAULT_DRIVER_OPTIONS.pauseMatch,
  trackOutboxReads = DEFAULT_DRIVER_OPTIONS.trackOutboxReads,
  outboxReadDelayMs = DEFAULT_DRIVER_OPTIONS.outboxReadDelayMs,
  onOutboxReadDelay,
} = {}) {
  let writes = 0;
  let outboxReads = 0;
  const outboxFileCounts = new Map();
  const isWin = process.platform === 'win32';
  const fakeBin = isWin ? 'C:\\fake-bin' : '/fake-bin';
  const fakeProg = path.join(fakeBin, isWin ? 'droid.exe' : 'droid');
  const pauseRe = pauseMatch ? new RegExp(pauseMatch) : null;
  const counted = (name) => async (...args) => {
    if (isFsWrite(name, args)) writes += 1;
    return fsp[name](...args);
  };

  const wrappedFs = {
    ...fsp,
    ...Object.fromEntries(MAY_WRITE_FS_METHODS.map((name) => [name, counted(name)])),
  };

  if (pauseDir && pauseRe) {
    wrappedFs.rename = async (src, dst) => {
      writes += 1;
      if (pauseRe.test(path.basename(dst)) && !fs.existsSync(path.join(pauseDir, 'go'))) {
        fs.writeFileSync(path.join(pauseDir, 'inside'), String(process.pid));
        const deadline = Date.now() + 30000;
        while (!fs.existsSync(path.join(pauseDir, 'go'))) {
          if (Date.now() > deadline) process.exit(3);
          await sleep(20);
        }
      }
      return fsp.rename(src, dst);
    };
  }

  if (fakeDroid) {
    wrappedFs.stat = async (filePath, ...rest) => (
      filePath === fakeProg ? { isFile: () => true } : fsp.stat(filePath, ...rest)
    );
    wrappedFs.access = async (filePath, ...rest) => (
      filePath === fakeProg ? undefined : fsp.access(filePath, ...rest)
    );
  }

  if (trackOutboxReads || outboxReadDelayMs > 0) {
    const baseReadFile = wrappedFs.readFile;
    wrappedFs.readFile = async (filePath, ...rest) => {
      if (isOutboxJson(filePath)) {
        outboxReads += 1;
        const key = path.basename(String(filePath)).toLowerCase();
        outboxFileCounts.set(key, (outboxFileCounts.get(key) ?? 0) + 1);
        if (outboxReadDelayMs > 0) onOutboxReadDelay?.(outboxReadDelayMs);
      }
      return baseReadFile(filePath, ...rest);
    };
  }

  return {
    fs: wrappedFs,
    fakeBin,
    getWrites: () => writes,
    getOutboxStats: () => ({
      outboxReads,
      maxPerFileOutboxReads: outboxFileCounts.size ? Math.max(...outboxFileCounts.values()) : 0,
    }),
  };
}

export function createRouteFetch({
  routes = DEFAULT_DRIVER_OPTIONS.routes,
  onCall,
  perfClock = DEFAULT_DRIVER_OPTIONS.perfClock,
  restTimeoutMs,
  onPerfAdvance,
} = {}) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const method = String(init.method ?? 'GET').toUpperCase();
    let text = null;
    let first = null;
    if (init.body) {
      try {
        const body = JSON.parse(init.body);
        text = String(body.text ?? body.prompt ?? '');
        first = text.split('\n')[0];
      } catch {}
    }
    onCall?.({ method, path: u.pathname, query: u.search, first, text });
    const cursor = u.searchParams.get('cursor');
    const route = routes[`${method} ${u.pathname}${u.search}`]
      ?? (cursor !== null ? routes[`${method} ${u.pathname} cursor=${cursor}`] : undefined)
      ?? routes[`${method} ${u.pathname}`]
      ?? routes['*'];
    if (!route) {
      const bodyText = JSON.stringify({ error: 'unhandled' });
      return { ok: false, status: 404, text: async () => bodyText, json: async () => JSON.parse(bodyText) };
    }
    if (route.delay) {
      await sleep(route.delay);
      if (perfClock) onPerfAdvance?.(route.delay);
    }
    if (route.hang) {
      return new Promise((_, reject) => {
        const onAbort = () => {
          if (perfClock) onPerfAdvance?.(Number(restTimeoutMs || 30000));
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init.signal?.aborted) {
          onAbort();
          return;
        }
        init.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    const status = route.status ?? 200;
    const bodyText = JSON.stringify(route.json ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => bodyText,
      json: async () => JSON.parse(bodyText),
    };
  };
}

export function buildTickDeps(options = {}) {
  const { home, onCall, out, err } = options;
  const opts = resolveDriverOptions(options);
  let perfMs = 0;
  let perfOffset = 0;
  const realPerfNow = performance.now.bind(performance);
  const counting = createCountingFs({
    fakeDroid: opts.fakeDroid,
    pauseDir: opts.pauseDir,
    pauseMatch: opts.pauseMatch,
    trackOutboxReads: opts.trackOutboxReads,
    outboxReadDelayMs: opts.outboxReadDelayMs,
    onOutboxReadDelay: (delta) => { perfOffset += delta; },
  });
  const fetch = createRouteFetch({
    routes: opts.routes,
    onCall,
    perfClock: opts.perfClock,
    restTimeoutMs: opts.restTimeoutMs,
    onPerfAdvance: (delta) => { perfMs += delta; },
  });
  let seq = Number(opts.uuidStart);
  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: () => home },
    fs: counting.fs,
    platform: process.platform,
    pid: process.pid,
    env: {
      ...(opts.noKey ? {} : { FACTORY_API_KEY: FAKE_KEY }),
      ...(opts.ownId ? { FACTORY_SESSION_ID: opts.ownId } : {}),
      ...(opts.fakeDroid ? { PATH: counting.fakeBin } : {}),
    },
    fetch,
    now: () => (opts.now === undefined ? new Date() : new Date(Number(opts.now))),
    randomUUID: () => ['00000000', '0000', '4000', '8000', String(++seq).padStart(12, '0')].join('-'),
    ...(out ? { out } : {}),
    ...(err ? { err } : {}),
    ...(opts.fakeDroid ? { execFile: async () => ({ stdout: DEFAULT_DROID_HELP, stderr: '' }) } : {}),
    ...(opts.fastSleep ? { sleep: async () => {} } : {}),
  };
  if (opts.lockWaitMs !== undefined) deps.lockWaitMs = Number(opts.lockWaitMs);
  if (opts.budgetMs !== undefined) deps.tickBudgetMs = Number(opts.budgetMs);
  if (opts.restTimeoutMs !== undefined) deps.restOptions = { timeoutMs: Number(opts.restTimeoutMs) };
  if (opts.perfClock) deps.perfNow = () => perfMs;
  else if (opts.outboxReadDelayMs > 0) deps.perfNow = () => realPerfNow() + perfOffset;

  return {
    deps,
    getWrites: counting.getWrites,
    getOutboxStats: counting.getOutboxStats,
  };
}

let defaultCliPromise = null;
async function loadRunCli(cliUrl = DEFAULT_CLI_URL) {
  if (cliUrl === DEFAULT_CLI_URL) {
    defaultCliPromise ??= import(DEFAULT_CLI_URL).then((mod) => mod.runCli);
    return defaultCliPromise;
  }
  const mod = await import(cliUrl);
  return mod.runCli;
}

const captureStore = new AsyncLocalStorage();

export async function runInProcess(home, argv, options = {}) {
  const opts = resolveDriverOptions(options);
  const runCli = await loadRunCli(DEFAULT_CLI_URL);
  const calls = [];
  const capture = { stdout: '', stderr: '' };
  const { deps, getWrites, getOutboxStats } = buildTickDeps({
    ...opts,
    home,
    onCall: (entry) => { calls.push(entry); },
    out: (line) => { capture.stdout += `${line}\n`; },
    err: (line) => { capture.stderr += `${line}\n`; },
  });

  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
    dir: console.dir,
    trace: console.trace,
  };
  const appendChunk = (target, chunk, encoding) => {
    const text = Buffer.isBuffer(chunk)
      ? chunk.toString(typeof encoding === 'string' ? encoding : 'utf8')
      : String(chunk);
    if (target === 'out') capture.stdout += text;
    else capture.stderr += text;
  };
  const onWarning = (warning) => {
    capture.stderr += `${warning?.stack || warning?.message || String(warning)}\n`;
  };
  let unhandledErr = null;
  const onUnhandledRejection = (reason) => {
    if (!unhandledErr) unhandledErr = reason instanceof Error ? reason : new Error(String(reason));
  };

  process.stdout.write = function wrappedStdoutWrite(chunk, encoding, cb) {
    if (captureStore.getStore() !== capture) {
      return origStdoutWrite.apply(this, arguments);
    }
    appendChunk('out', chunk, typeof encoding === 'string' ? encoding : undefined);
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') done();
    return true;
  };
  process.stderr.write = function wrappedStderrWrite(chunk, encoding, cb) {
    if (captureStore.getStore() !== capture) {
      return origStderrWrite.apply(this, arguments);
    }
    appendChunk('err', chunk, typeof encoding === 'string' ? encoding : undefined);
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') done();
    return true;
  };
  console.log = (...args) => {
    if (captureStore.getStore() !== capture) return origConsole.log(...args);
    capture.stdout += `${formatArgs(...args)}\n`;
  };
  console.info = (...args) => {
    if (captureStore.getStore() !== capture) return origConsole.info(...args);
    capture.stdout += `${formatArgs(...args)}\n`;
  };
  console.debug = (...args) => {
    if (captureStore.getStore() !== capture) return origConsole.debug(...args);
    capture.stdout += `${formatArgs(...args)}\n`;
  };
  console.dir = (obj, ...rest) => {
    if (captureStore.getStore() !== capture) return origConsole.dir(obj, ...rest);
    capture.stdout += `${formatArgs(obj)}\n`;
  };
  console.warn = (...args) => {
    if (captureStore.getStore() !== capture) return origConsole.warn(...args);
    capture.stderr += `${formatArgs(...args)}\n`;
  };
  console.error = (...args) => {
    if (captureStore.getStore() !== capture) return origConsole.error(...args);
    capture.stderr += `${formatArgs(...args)}\n`;
  };
  console.trace = (...args) => {
    if (captureStore.getStore() !== capture) return origConsole.trace(...args);
    capture.stderr += `Trace: ${formatArgs(...args)}\n`;
  };
  process.on('warning', onWarning);
  process.on('unhandledRejection', onUnhandledRejection);

  const started = Date.now();
  let code;
  let timer;
  try {
    code = await Promise.race([
      captureStore.run(capture, () => runCli(argv, deps)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`in-process ${argv[0] ?? 'cli'}() timed out after ${DEFAULT_TIMEOUT_MS}ms`));
        }, DEFAULT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    process.off('warning', onWarning);
    process.off('unhandledRejection', onUnhandledRejection);
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    Object.assign(console, origConsole);
  }
  if (unhandledErr) throw unhandledErr;
  const ms = Date.now() - started;
  const result = {
    code,
    writes: getWrites(),
    ms,
    ...(opts.trackOutboxReads || opts.outboxReadDelayMs > 0 ? getOutboxStats() : {}),
  };
  return { code, signal: null, result, stdout: capture.stdout, stderr: capture.stderr, calls, wallMs: ms };
}

export function cleanChildEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(FACTORY_|WSR_)/i.test(key)) delete env[key];
  }
  return { ...env, ...extra };
}

export function readJsonLines(file) {
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
}

let childSeq = 0;

function prepareChild(root, home, argv, options = {}, prefix = '') {
  const { cliUrl = DEFAULT_CLI_URL, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const opts = resolveDriverOptions(options);
  childSeq += 1;
  const configFile = path.join(root, `${prefix}config-${childSeq}.json`);
  const callsFile = path.join(root, `${prefix}calls-${childSeq}.jsonl`);
  const resultFile = path.join(root, `${prefix}result-${childSeq}.json`);
  const startedFile = path.join(root, `${prefix}started-${childSeq}`);
  fs.writeFileSync(configFile, JSON.stringify({ cliUrl, home, argv, ...opts }), 'utf8');
  const env = cleanChildEnv({
    HOME: home,
    USERPROFILE: home,
    WSR_DRIVER_CHILD: '1',
    WSR_CONFIG_FILE: configFile,
    WSR_CALLS: callsFile,
    WSR_RESULT: resultFile,
    WSR_STARTED: startedFile,
  });
  return { env, callsFile, resultFile, startedFile, timeoutMs };
}

export function startChild(root, home, argv, options = {}) {
  const { live } = options;
  const { env, callsFile, resultFile, startedFile, timeoutMs } = prepareChild(root, home, argv, options);
  const started = Date.now();
  const child = spawn(
    process.execPath,
    [DRIVER_PATH],
    { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true },
  );
  live?.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      live?.delete(child);
      let result = null;
      try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch {}
      resolve({
        code,
        signal,
        result,
        stdout,
        stderr,
        calls: readJsonLines(callsFile),
        wallMs: Date.now() - started,
      });
    });
  });
  return { child, done, calls: () => readJsonLines(callsFile), hasStarted: () => fs.existsSync(startedFile) };
}

export function spawnChildSync(root, home, argv, options = {}) {
  const { env, callsFile, resultFile, timeoutMs } = prepareChild(root, home, argv, options, 'sync-');
  const proc = spawnSync(process.execPath, [DRIVER_PATH], {
    env,
    stdio: 'pipe',
    timeout: timeoutMs,
    windowsHide: true,
  });
  let result = null;
  try { result = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch {}
  return {
    code: proc.status,
    signal: proc.signal,
    result,
    stdout: proc.stdout?.toString('utf8') ?? '',
    stderr: proc.stderr?.toString('utf8') ?? '',
    calls: readJsonLines(callsFile),
  };
}

function isDirectChildInvocation() {
  if (process.env.WSR_DRIVER_CHILD !== '1') return false;
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const actual = pathToFileURL(fs.realpathSync(argv1)).href;
    const expected = pathToFileURL(fs.realpathSync(DRIVER_PATH)).href;
    return process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  } catch {
    return false;
  }
}

async function runChildFromEnv() {
  const config = JSON.parse(fs.readFileSync(process.env.WSR_CONFIG_FILE, 'utf8'));
  const callsFile = process.env.WSR_CALLS;
  const resultFile = process.env.WSR_RESULT;
  const runCli = await loadRunCli(config.cliUrl);
  const { deps, getWrites, getOutboxStats } = buildTickDeps({
    ...config,
    onCall: (entry) => {
      fs.appendFileSync(callsFile, `${JSON.stringify(entry)}\n`);
    },
  });
  fs.writeFileSync(process.env.WSR_STARTED, '');
  const started = Date.now();
  const code = await runCli(config.argv, deps);
  const ms = Date.now() - started;
  const result = {
    code,
    writes: getWrites(),
    ms,
    ...(config.trackOutboxReads || config.outboxReadDelayMs > 0 ? getOutboxStats() : {}),
  };
  fs.writeFileSync(resultFile, JSON.stringify(result), 'utf8');
  process.exitCode = code;
}

if (isDirectChildInvocation()) {
  await runChildFromEnv();
}
