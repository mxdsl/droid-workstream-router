import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildMessage } from '../workstream-router/bin/delivery.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';

// Seam tests for a state lock held by the operating system: every command runs as its
// own process through runCli, so a hard kill is a real process end.
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
const CLI_URL = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
const FS_WRITES_URL = new URL('../test-helpers/fs-writes.mjs', import.meta.url).href;
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const CASE_MS = 60000;

const CHILD_SCRIPT = `
import { MAY_WRITE_FS_METHODS, isFsWrite } from ${JSON.stringify(FS_WRITES_URL)};
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
// The router reads the version of the running Node, so a test for another one replaces it there.
if (process.env.WSR_NODE_VERSION) {
  Object.defineProperty(process, 'versions', { value: { ...process.versions, node: process.env.WSR_NODE_VERSION } });
}
const { runCli } = await import(process.env.WSR_CLI_URL);
const home = process.env.WSR_HOME;
const pauseDir = process.env.WSR_PAUSE_DIR;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Counts every call that may change the file system, including failed ones.
let writes = 0;
const counted = (name) => async (...a) => {
  if (isFsWrite(name, a)) writes += 1;
  return fsp[name](...a);
};
const wrappedFs = {
  ...fsp,
  ...Object.fromEntries(MAY_WRITE_FS_METHODS.map((n) => [n, counted(n)])),
  rename: async (src, dst) => {
    writes += 1;
    if (pauseDir && path.basename(dst) === 'config.json') {
      fs.writeFileSync(path.join(pauseDir, 'inside'), String(process.pid));
      const deadline = Date.now() + 30000;
      while (!fs.existsSync(path.join(pauseDir, 'go'))) {
        if (Date.now() > deadline) process.exit(3);
        await sleep(20);
      }
    }
    return fsp.rename(src, dst);
  },
};
// Records every POST (path and first line of the text) so a test can count ACKs.
const posts = [];
const fetch = async (url, init = {}) => {
  if (String(init.method ?? 'GET').toUpperCase() === 'POST') {
    let first = null;
    try { const b = JSON.parse(init.body); first = String(b.text ?? b.prompt ?? '').split('\\n')[0]; } catch {}
    posts.push({ path: new URL(url).pathname, first });
  }
  const json = new URL(url).pathname.endsWith('/computers')
    ? { computers: [{ computerId: 'comp-a' }, { computerId: 'comp-b' }] } : { ok: true };
  const raw = JSON.stringify(json);
  return { ok: true, status: 200, text: async () => raw, json: async () => json };
};
const out = [];
const err = [];
const mkDeps = () => {
  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home },
    fs: wrappedFs, platform: process.env.WSR_PLATFORM || process.platform,
    env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: process.env.WSR_OWN_ID },
    fetch, now: () => new Date(), randomUUID: crypto.randomUUID,
    out: (l) => out.push(l), err: (l) => err.push(l),
  };
  if (process.env.WSR_LOCK_WAIT_MS) deps.lockWaitMs = Number(process.env.WSR_LOCK_WAIT_MS);
  return deps;
};
// WSR_ARGV is one argv or a list of argvs run in turn: WSR_REPEAT times, or until the
// file WSR_UNTIL exists. code is the first non-zero exit code, codes counts all of them.
const argvs = JSON.parse(process.env.WSR_ARGV);
const list = Array.isArray(argvs[0]) ? argvs : [argvs];
const repeat = Number(process.env.WSR_REPEAT) || list.length;
const until = process.env.WSR_UNTIL;
const t0 = Date.now();
const codes = {};
let code = 0;
let runs = 0;
while (until ? !fs.existsSync(until) && Date.now() - t0 < 30000 : runs < repeat) {
  const c = await runCli(list[runs % list.length], mkDeps());
  codes[c] = (codes[c] ?? 0) + 1;
  runs += 1;
  if (c !== 0 && code === 0) code = c;
}
console.log(JSON.stringify({ code, ms: Date.now() - t0, runs, codes, out: out.slice(-40), err: err.slice(-40), writes, posts }));
process.exit(code);
`;

const live = new Set();

function childEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(FACTORY_|WSR_)/i.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

function track(child) {
  live.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      live.delete(child);
      const last = stdout.trim().split('\n').pop();
      let result = null;
      try { result = JSON.parse(last); } catch {}
      resolve({ code, signal, result, stdout, stderr: stderr.slice(0, 2000) });
    });
  });
  return { child, done, lines: () => stdout.split('\n').map((l) => l.trim()) };
}

function startWsr(home, argv, { pauseDir = '', waitMs, ownId = '', platform = '', nodeVersion = '', repeat = 0, until = '' } = {}) {
  const env = childEnv({
    HOME: home, USERPROFILE: home, WSR_CLI_URL: CLI_URL, WSR_HOME: home,
    WSR_ARGV: JSON.stringify(argv), WSR_PAUSE_DIR: pauseDir, WSR_OWN_ID: ownId, WSR_PLATFORM: platform,
    WSR_NODE_VERSION: nodeVersion,
    WSR_LOCK_WAIT_MS: waitMs === undefined ? '' : String(waitMs),
    WSR_REPEAT: repeat ? String(repeat) : '', WSR_UNTIL: until,
  });
  return track(spawn(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT],
    { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, killSignal: 'SIGKILL', windowsHide: true }));
}

function startHelper(src, args) {
  return track(spawn(process.execPath, ['-e', src, ...args],
    { env: childEnv({}), stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, killSignal: 'SIGKILL', windowsHide: true }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, what, ms = 20000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(20);
  }
}

function hardKill(child) {
  if (IS_WIN) {
    const r = spawnSync('taskkill', ['/F', '/PID', String(child.pid)], { windowsHide: true, timeout: 10000 });
    assert.equal(r.status, 0, 'taskkill /F failed');
  } else {
    child.kill('SIGKILL');
  }
}

async function withHome(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-oslock-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  try {
    await fn(root, home);
  } finally {
    for (const c of live) { try { c.kill('SIGKILL'); } catch {} }
    await sleep(50);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const stateDirOf = (home) => path.join(home, STATE_DIR_NAME);
const configPath = (home) => path.join(stateDirOf(home), 'config.json');
const hostOf = (home) => (fs.existsSync(configPath(home))
  ? JSON.parse(fs.readFileSync(configPath(home), 'utf8')).hostComputerId : null);
const show = (r) => JSON.stringify({ code: r.code, signal: r.signal, result: r.result, stderr: r.stderr });

// A first wsr process that holds the state lock and stops inside its write phase
// until release() is called or it is killed.
async function holdLock(root, home, computerId = 'comp-a') {
  const pauseDir = path.join(root, `pause-${computerId}`);
  fs.mkdirSync(pauseDir, { recursive: true });
  const proc = startWsr(home, ['host', 'set', computerId], { pauseDir, waitMs: 20000 });
  await waitFor(() => fs.existsSync(path.join(pauseDir, 'inside')), 'holder inside the lock');
  return { proc, release: () => fs.writeFileSync(path.join(pauseDir, 'go'), '') };
}

function writeV1Lock(home, lockJson) {
  const lockDir = path.join(stateDirOf(home), 'locks', 'state');
  fs.mkdirSync(lockDir, { recursive: true });
  if (lockJson !== undefined) fs.writeFileSync(path.join(lockDir, 'lock.json'), lockJson);
  return lockDir;
}

test('OS lock: after a hard kill inside the lock the next command runs without unlock', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const a = await holdLock(root, home);
    hardKill(a.proc.child);
    const ra = await a.proc.done;
    assert.notEqual(ra.code, 0);
    const rb = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 5000 }).done;
    assert.equal(rb.result?.code, 0, show(rb));
    assert.equal(hostOf(home), 'comp-b');
  });
});

test('OS lock: a second command waits while the first holds and runs after it', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const a = await holdLock(root, home);
    const b = startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 20000 });
    await sleep(1200);
    assert.equal(b.child.exitCode, null, 'second command ended instead of waiting');
    assert.equal(fs.existsSync(configPath(home)), false, 'second command wrote while the first held the lock');
    a.release();
    const [ra, rb] = await Promise.all([a.proc.done, b.done]);
    assert.equal(ra.result?.code, 0, show(ra));
    assert.equal(rb.result?.code, 0, show(rb));
    assert.equal(hostOf(home), 'comp-b');
  });
});

test('OS lock: a waiting command gets the lock as soon as the holder is killed', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const a = await holdLock(root, home);
    const b = startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 20000 });
    await sleep(800);
    assert.equal(b.child.exitCode, null, 'second command ended instead of waiting');
    hardKill(a.proc.child);
    const killedAt = Date.now();
    await a.proc.done;
    const rb = await b.done;
    assert.equal(rb.result?.code, 0, show(rb));
    assert.ok(Date.now() - killedAt < 5000, 'waiter took longer than 5 s after the kill');
    assert.equal(hostOf(home), 'comp-b');
  });
});

test('OS lock: the wait is bounded, then exit 7 LOCK_BUSY and nothing written', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const a = await holdLock(root, home);
    const rb = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 1500 }).done;
    assert.equal(rb.result?.code, 7, show(rb));
    assert.match(rb.result.err.join('\n'), /LOCK_BUSY/);
    assert.ok(rb.result.ms >= 1400, `gave up after ${rb.result.ms} ms instead of waiting about 1500 ms`);
    assert.ok(rb.result.ms < 15000, `waited ${rb.result.ms} ms`);
    assert.equal(fs.existsSync(configPath(home)), false);
    a.release();
    const ra = await a.proc.done;
    assert.equal(ra.result?.code, 0, show(ra));
    assert.equal(hostOf(home), 'comp-a');
  });
});

test('OS lock: a V1 lock directory with a live (reused) PID does not block and stays untouched', { timeout: CASE_MS }, async () => {
  await withHome(async (_root, home) => {
    const lockDir = writeV1Lock(home, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n');
    const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 3000 }).done;
    assert.equal(r.result?.code, 0, show(r));
    assert.equal(hostOf(home), 'comp-b');
    assert.equal(fs.existsSync(lockDir), true);
  });
});

test('OS lock: empty or broken V1 lock remains do not block and stay untouched', { timeout: CASE_MS }, async () => {
  const cases = [
    ['empty lock directory', (home) => writeV1Lock(home)],
    ['unparsable lock.json', (home) => writeV1Lock(home, '{not json')],
    ['lock path is a file', (home) => {
      const p = path.join(stateDirOf(home), 'locks', 'state');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '');
      return p;
    }],
  ];
  for (const [name, setup] of cases) {
    await withHome(async (_root, home) => {
      const p = setup(home);
      const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 3000 }).done;
      assert.equal(r.result?.code, 0, `${name}: ${show(r)}`);
      assert.equal(hostOf(home), 'comp-b', name);
      assert.equal(fs.existsSync(p), true, name);
    });
  }
});

test('OS lock: receive waits for a held lock, then exit 7 without taking the message or sending an ACK; a rerun takes it and sends one ACK', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const ownId = uid(50);
    const eventId = uid(51);
    const sender = uid(52);
    const msgFile = path.join(root, 'msg.txt');
    fs.writeFileSync(msgFile, buildMessage({ typ: 'MSG', eventId, from: sender, target: ownId, name: 'Tester', text: 'hello' }).body);
    const sessionFile = path.join(stateDirOf(home), 'sessions', `${ownId}.json`);
    const a = await holdLock(root, home);
    const r1 = await startWsr(home, ['receive', '--file', msgFile], { waitMs: 1500, ownId }).done;
    assert.equal(r1.result?.code, 7, show(r1));
    assert.match(r1.result.err.join('\n'), /LOCK_BUSY/);
    assert.ok(r1.result.ms >= 1400, `receive gave up after ${r1.result.ms} ms instead of waiting about 1500 ms`);
    assert.equal(fs.existsSync(sessionFile), false);
    assert.deepEqual(r1.result.out, [], 'receive showed output while the lock was held');
    assert.deepEqual(r1.result.posts, [], 'receive sent a POST while the lock was held');
    a.release();
    await a.proc.done;
    const r2 = await startWsr(home, ['receive', '--file', msgFile], { waitMs: 3000, ownId }).done;
    assert.equal(r2.result?.code, 0, show(r2));
    assert.ok(r2.result.out.some((l) => l.includes('hello')), 'rerun did not present the message');
    assert.equal(r2.result.posts.length, 1, `rerun sent ${r2.result.posts.length} POSTs: ${JSON.stringify(r2.result.posts)}`);
    assert.equal(r2.result.posts[0].path, `/api/v0/sessions/${sender}/messages`);
    assert.match(r2.result.posts[0].first, /^\[wsr\/1 ACK /);
    const session = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    assert.ok(Object.keys(session.ledger ?? {}).some((k) => k.toLowerCase() === eventId), 'message missing from the ledger');
  });
});

const PIPE_HOLDER = `
const fs = require('fs');
const net = require('net');
let n = 0;
const server = net.createServer((c) => { n += 1; fs.writeFileSync(process.argv[2], String(n)); c.destroy(); });
server.on('error', (e) => { process.stdout.write('ERR ' + e.code + '\\n'); process.exit(1); });
// An argument cannot hold a NUL byte: a leading @ stands for it, as in /proc/net/unix.
server.listen({ path: process.argv[1].replace(/^@/, '\\0'), exclusive: true }, () => process.stdout.write('READY\\n'));
setTimeout(() => process.exit(0), 30000);
`;

test('OS lock (Windows): a foreign process on the router pipe keeps the lock busy and is never contacted', {
  timeout: CASE_MS, skip: IS_WIN ? false : 'Windows named pipe only',
}, async () => {
  await withHome(async (root, home) => {
    // The name hashes the real path (8.3 names, junctions and case resolved); the state
    // directory does not exist yet, so its nearest existing ancestor is resolved.
    const real = path.win32.join(fs.realpathSync.native(home), STATE_DIR_NAME);
    const hash = createHash('sha256').update(real.toLowerCase(), 'utf8').digest('hex').slice(0, 32);
    const pipe = `\\\\.\\pipe\\droid-wsr-${hash}`;
    const countFile = path.join(root, 'connections');
    const h = startHelper(PIPE_HOLDER, [pipe, countFile]);
    await waitFor(() => h.lines().includes('READY'), 'pipe holder ready');
    const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
    assert.equal(r.result?.code, 7, show(r));
    assert.match(r.result.err.join('\n'), /LOCK_BUSY/);
    assert.equal(fs.existsSync(configPath(home)), false);
    assert.equal(fs.existsSync(countFile), false, 'wsr connected to a foreign pipe');
  });
});

test('OS lock (Linux): the lock is the abstract socket of the real path, filled up to the full address length', {
  timeout: CASE_MS, skip: IS_LINUX ? false : 'Linux abstract socket only',
}, async () => {
  await withHome(async (root, home) => {
    // Node 20 pads a shorter name with NUL bytes and later versions do not, so with a short
    // name two Node versions would lock two different sockets for one state directory.
    const hash = createHash('sha256').update(path.join(fs.realpathSync(home), STATE_DIR_NAME), 'utf8').digest('hex');
    const name = `droid-wsr-${hash}`.padEnd(107, '0');
    const countFile = path.join(root, 'connections');
    const h = startHelper(PIPE_HOLDER, [`@${name}`, countFile]);
    await waitFor(() => h.lines().includes('READY'), 'socket holder ready');
    const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
    assert.equal(r.result?.code, 7, show(r));
    assert.match(r.result.err.join('\n'), /LOCK_BUSY/);
    assert.equal(fs.existsSync(configPath(home)), false);
    assert.equal(fs.existsSync(countFile), false, 'wsr connected to a foreign socket');
  });
});

const FLOCK_HOLDER = `
const fs = require('fs');
fs.mkdirSync(require('path').dirname(process.argv[1]), { recursive: true });
const fd = fs.openSync(process.argv[1], fs.constants.O_RDWR | fs.constants.O_CREAT | 0x20 | 0x4, 0o600);
process.stdout.write('READY\\n');
setTimeout(() => { fs.closeSync(fd); process.exit(0); }, 30000);
`;

test('OS lock (macOS): a foreign O_EXLOCK holder of locks/state.lck keeps the lock busy', {
  timeout: CASE_MS, skip: IS_MAC ? false : 'macOS O_EXLOCK only',
}, async () => {
  await withHome(async (_root, home) => {
    const h = startHelper(FLOCK_HOLDER, [path.join(stateDirOf(home), 'locks', 'state.lck')]);
    await waitFor(() => h.lines().includes('READY'), 'flock holder ready');
    const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
    assert.equal(r.result?.code, 7, show(r));
    assert.match(r.result.err.join('\n'), /LOCK_BUSY/);
    assert.equal(fs.existsSync(configPath(home)), false);
  });
});

test('OS lock (macOS): a lock file other users can open fails closed with UNSAFE_LOCK', {
  timeout: CASE_MS, skip: IS_MAC ? false : 'macOS lock file only',
}, async () => {
  await withHome(async (_root, home) => {
    const lck = path.join(stateDirOf(home), 'locks', 'state.lck');
    fs.mkdirSync(path.dirname(lck), { recursive: true });
    fs.writeFileSync(lck, '');
    fs.chmodSync(lck, 0o644);
    const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
    assert.equal(r.result?.code, 7, show(r));
    assert.match(r.result.err.join('\n'), /UNSAFE_LOCK/);
    assert.equal(fs.existsSync(configPath(home)), false);
  });
});

function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { out.push(`${path.relative(dir, p)}/`); walk(p); } else {
        const st = fs.statSync(p);
        out.push(`${path.relative(dir, p)} ${st.size} ${st.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out;
}

// The platform seam is the existing deps.platform; the lock path follows it like the
// path rules in state.mjs do, so these rules run on every CI system.
test('OS lock (Linux with Node before 20.8, and other systems): writing commands fail closed with UNSAFE_LOCK and write nothing; reading still works', { timeout: CASE_MS }, async () => {
  await withHome(async (_root, home) => {
    const r0 = await startWsr(home, ['host', 'set', 'comp-a'], { waitMs: 3000 }).done;
    assert.equal(r0.result?.code, 0, show(r0));
    const before = snapshot(home);
    const cases = [
      ['linux', '18.20.8', /UNSAFE_LOCK.*Node 20\.8/],
      ['linux', '19.9.0', /UNSAFE_LOCK.*Node 20\.8/],
      ['linux', '20.7.0', /UNSAFE_LOCK.*Node 20\.8/],
      ['freebsd', '22.0.0', /UNSAFE_LOCK/],
    ];
    for (const [platform, nodeVersion, message] of cases) {
      const label = `${platform}, Node ${nodeVersion}`;
      const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 3000, platform, nodeVersion }).done;
      assert.equal(r.result?.code, 7, `${label}: ${show(r)}`);
      assert.match(r.result.err.join('\n'), message, label);
      assert.equal(r.result.writes, 0, `${label}: called a writing fs function`);
      assert.deepEqual(snapshot(home), before, label);
      const rs = await startWsr(home, ['status'], { platform, nodeVersion }).done;
      assert.equal(rs.result?.code, 0, `${label}: ${show(rs)}`);
      assert.deepEqual(rs.result.out, ['no open events'], label);
      assert.equal(rs.result.writes, 0, label);
    }
    assert.equal(hostOf(home), 'comp-a');
  });
});

test('OS lock (Linux): the first supported Node version and later ones take the lock', {
  timeout: CASE_MS, skip: IS_LINUX ? false : 'Linux abstract socket only',
}, async () => {
  await withHome(async (_root, home) => {
    for (const nodeVersion of ['20.8.0', '20.10.0', '21.0.0', '100.0.0']) {
      const r = await startWsr(home, ['host', 'set', 'comp-a'], { waitMs: 3000, nodeVersion }).done;
      assert.equal(r.result?.code, 0, `Node ${nodeVersion}: ${show(r)}`);
    }
  });
});

test('OS lock: different state directories are locked at the same time', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const held = await holdLock(root, home);
    // Linux tells upper and lower case apart; Windows and macOS usually do not.
    for (const name of IS_LINUX ? ['other', 'HOME'] : ['other']) {
      const second = path.join(root, name);
      fs.mkdirSync(second);
      const r = await startWsr(second, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
      assert.equal(r.result?.code, 0, `${name}: ${show(r)}`);
      assert.equal(hostOf(second), 'comp-b', name);
    }
    assert.equal(held.proc.child.exitCode, null, 'the first lock was no longer held');
    held.release();
    const ra = await held.proc.done;
    assert.equal(ra.result?.code, 0, show(ra));
  });
});

// Readers take no lock. On Windows a reader that has a state file open makes the writer's
// rename over that file fail for a moment; the writer must ride that out.
test('OS lock: reading commands in a loop never make a concurrent writer fail; all exit 0', { timeout: CASE_MS }, async () => {
  const WRITES = 150;
  await withHome(async (root, home) => {
    const r0 = await startWsr(home, ['host', 'set', 'comp-a'], { waitMs: 5000 }).done;
    assert.equal(r0.result?.code, 0, show(r0));
    const stop = path.join(root, 'stop-readers');
    const reader = startWsr(home, [['status'], ['list']], { waitMs: 20000, until: stop });
    const writer = startWsr(home, [['host', 'set', 'comp-b'], ['host', 'set', 'comp-a']], { waitMs: 20000, repeat: WRITES });
    const rw = await writer.done;
    fs.writeFileSync(stop, '');
    const rr = await reader.done;
    assert.equal(rw.result?.code, 0, `writer: ${show(rw)}`);
    assert.deepEqual(rw.result.codes, { 0: WRITES });
    assert.equal(rr.result?.code, 0, `reader: ${show(rr)}`);
    assert.ok(rr.result.runs >= 20, `reader ran only ${rr.result.runs} times while the writer ran`);
    assert.equal(hostOf(home), 'comp-a');
  });
});

test('OS lock: three commands started at once never stand in the write phase together; all exit 0', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const dirs = [0, 1, 2].map((i) => path.join(root, `pause-${i}`));
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });
    const inside = () => dirs.filter((d) => fs.existsSync(path.join(d, 'inside')) && !fs.existsSync(path.join(d, 'go')));
    const procs = dirs.map((d, i) => startWsr(home, ['host', 'set', i === 1 ? 'comp-b' : 'comp-a'], { pauseDir: d, waitMs: 20000 }));
    let most = 0;
    const monitor = setInterval(() => { most = Math.max(most, inside().length); }, 5);
    try {
      const released = new Set();
      const settled = () => procs.every((p, i) => released.has(i) || p.child.exitCode !== null || p.child.signalCode !== null);
      for (let k = 0; k < dirs.length; k += 1) {
        await waitFor(() => inside().length > 0 || settled(), `command ${k + 1} inside the lock`);
        if (inside().length === 0) break;
        await sleep(400);
        const now = inside();
        assert.equal(now.length, 1, `${now.length} commands in the write phase at once`);
        const i = dirs.indexOf(now[0]);
        released.add(i);
        fs.writeFileSync(path.join(now[0], 'go'), '');
        await procs[i].done;
      }
    } finally { clearInterval(monitor); }
    const rs = await Promise.all(procs.map((p) => p.done));
    rs.forEach((r, i) => assert.equal(r.result?.code, 0, `command ${i + 1}: ${show(r)}`));
    assert.equal(most, 1, `${most} commands stood in the write phase at once`);
  });
});

const linkDir = (target, p) => fs.symlinkSync(target, p, IS_WIN ? 'junction' : 'dir');

// The automatic removal of V1 remains must never reach outside the state directory.
test('OS lock: a link at locks or locks/state fails closed with UNSAFE_LOCK; nothing is removed or created', { timeout: CASE_MS }, async () => {
  const cases = [
    ['locks links to a foreign directory with state/', (sd, foreign) => {
      fs.mkdirSync(path.join(foreign, 'state'), { recursive: true });
      fs.writeFileSync(path.join(foreign, 'state', 'keep.txt'), 'keep');
      linkDir(foreign, path.join(sd, 'locks'));
      return path.join(sd, 'locks');
    }],
    ['locks links to an empty foreign directory', (sd, foreign) => {
      linkDir(foreign, path.join(sd, 'locks'));
      return path.join(sd, 'locks');
    }],
    ['locks/state links to a foreign directory', (sd, foreign) => {
      fs.writeFileSync(path.join(foreign, 'keep.txt'), 'keep');
      fs.mkdirSync(path.join(sd, 'locks'), { recursive: true });
      linkDir(foreign, path.join(sd, 'locks', 'state'));
      return path.join(sd, 'locks', 'state');
    }],
  ];
  for (const [name, setup] of cases) {
    await withHome(async (root, home) => {
      const r0 = await startWsr(home, ['host', 'set', 'comp-a'], { waitMs: 3000 }).done;
      assert.equal(r0.result?.code, 0, `${name}: ${show(r0)}`);
      const foreign = path.join(root, 'foreign');
      fs.mkdirSync(foreign, { recursive: true });
      // V1 leaves an empty locks/ behind; the link takes its place.
      fs.rmSync(path.join(stateDirOf(home), 'locks'), { recursive: true, force: true });
      const link = setup(stateDirOf(home), foreign);
      const before = snapshot(foreign);
      for (const argv of [['host', 'set', 'comp-b']]) {
        const r = await startWsr(home, argv, { waitMs: 3000 }).done;
        assert.equal(r.result?.code, 7, `${name}, ${argv.join(' ')}: ${show(r)}`);
        assert.match(r.result.err.join('\n'), /UNSAFE_LOCK/, `${name}, ${argv.join(' ')}`);
        assert.equal(r.result.writes, 0, `${name}, ${argv.join(' ')} called a writing fs function`);
      }
      assert.deepEqual(snapshot(foreign), before, `${name}: the link target changed`);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true, `${name}: the link is gone`);
      assert.equal(hostOf(home), 'comp-a', name);
    });
  }
});

test('OS lock (macOS): a symlink at locks/state.lck fails closed with UNSAFE_LOCK; the target stays', {
  timeout: CASE_MS, skip: IS_MAC ? false : 'macOS lock file only',
}, async () => {
  await withHome(async (root, home) => {
    const target = path.join(root, 'foreign.txt');
    fs.writeFileSync(target, 'keep');
    const lck = path.join(stateDirOf(home), 'locks', 'state.lck');
    fs.mkdirSync(path.dirname(lck), { recursive: true });
    fs.symlinkSync(target, lck);
    const st = fs.statSync(target);
    const r = await startWsr(home, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
    assert.equal(r.result?.code, 7, show(r));
    assert.match(r.result.err.join('\n'), /UNSAFE_LOCK/);
    assert.equal(fs.existsSync(configPath(home)), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
    assert.equal(fs.statSync(target).mode, st.mode);
  });
});

test('OS lock: a second spelling of the home path (link alias) shares the lock', { timeout: CASE_MS }, async () => {
  await withHome(async (root, home) => {
    const alias = path.join(root, 'alias');
    linkDir(home, alias);
    const a = await holdLock(root, home);
    const rb = await startWsr(alias, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
    assert.equal(rb.result?.code, 7, `the alias path took its own lock: ${show(rb)}`);
    assert.match(rb.result.err.join('\n'), /LOCK_BUSY/);
    assert.ok(rb.result.ms >= 900, `gave up after ${rb.result.ms} ms instead of waiting about 1000 ms`);
    a.release();
    const ra = await a.proc.done;
    assert.equal(ra.result?.code, 0, show(ra));
    assert.equal(hostOf(home), 'comp-a');
  });
});

const STATE_URL = new URL('../workstream-router/bin/state.mjs', import.meta.url).href;
const SAME_PROCESS = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
const { acquireLock, STATE_DIR_NAME } = await import(process.argv[1]);
const dir = path.join(process.argv[2], STATE_DIR_NAME);
fs.mkdirSync(dir, { recursive: true });
const deps = { fs: fsp, platform: process.platform, pid: process.pid, randomUUID: crypto.randomUUID,
  now: () => new Date(), lockWaitMs: 800 };
const first = await acquireLock(dir, deps);
const t0 = Date.now();
let second;
try { const l = await acquireLock(dir, deps); second = 'acquired'; await l.release(); } catch (e) { second = e.code + ' ' + e.exitCode; }
const ms = Date.now() - t0;
await first.release();
const t1 = Date.now();
const third = await acquireLock(dir, deps);
const ms3 = Date.now() - t1;
await third.release();
console.log(JSON.stringify({ second, ms, ms3 }));
`;

test('OS lock: a second acquireLock in the same process waits like for a foreign holder, then exit 7', { timeout: CASE_MS }, async () => {
  await withHome(async (_root, home) => {
    const p = track(spawn(process.execPath, ['--input-type=module', '-e', SAME_PROCESS, STATE_URL, home],
      { env: childEnv({}), stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, killSignal: 'SIGKILL', windowsHide: true }));
    const r = await p.done;
    assert.equal(r.code, 0, show(r));
    assert.equal(r.result?.second, 'LOCK_BUSY 7', show(r));
    assert.ok(r.result.ms >= 750, `gave up after ${r.result.ms} ms instead of waiting about 800 ms`);
    assert.ok(r.result.ms < 10000, `waited ${r.result.ms} ms`);
    assert.ok(r.result.ms3 < 500, `the freed lock took ${r.result.ms3} ms to take again`);
  });
});

test('OS lock (Windows): 8.3 short name and long name of the home directory share the lock', {
  timeout: CASE_MS, skip: IS_WIN ? false : 'Windows 8.3 short names only',
}, async (t) => {
  await withHome(async (root) => {
    const longHome = path.join(root, 'r2-shortname-longhome');
    fs.mkdirSync(longHome, { recursive: true });
    const res = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${longHome}") do @echo %~sI`], {
      encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 10000,
    });
    const shortHome = res.status === 0 ? res.stdout.trim() : '';
    if (!shortHome || shortHome.toLowerCase() === longHome.toLowerCase() || !shortHome.includes('~')) {
      t.skip('volume does not generate 8.3 short names');
      return;
    }
    const a = await holdLock(root, longHome);
    const rb = await startWsr(shortHome, ['host', 'set', 'comp-b'], { waitMs: 1000 }).done;
    assert.equal(rb.result?.code, 7, `the 8.3 short path took its own lock: ${show(rb)}`);
    assert.match(rb.result.err.join('\n'), /LOCK_BUSY/);
    assert.ok(rb.result.ms >= 900, `gave up after ${rb.result.ms} ms instead of waiting about 1000 ms`);
    a.release();
    const ra = await a.proc.done;
    assert.equal(ra.result?.code, 0, show(ra));
    assert.equal(hostOf(longHome), 'comp-a');
  });
});
