import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, readFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as nodeOs from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATE_DIR_NAME = '.droid-workstream-router';
export const FORMAT_VERSION = 8;
export const UNINSTALL_MARK = 'uninstalled.json';
export const UPDATE_NOTICE = 'workstream-router was updated; please restart active sessions to pick up the new version.';
export const RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

const PLUGIN_MANIFEST_PATH = fileURLToPath(new URL('../.factory-plugin/plugin.json', import.meta.url));
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const REJECTED_END_RE = /^FAILED\(REJECTED:[A-Z_]{1,32}\)$/;
const OUTBOX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;

export class StateError extends Error {
  constructor(code, exitCode, message, lines = []) {
    super(message);
    this.name = 'StateError';
    this.code = code;
    this.exitCode = exitCode;
    this.lines = lines;
  }
}

export class UsageError extends Error {
  constructor(message, lines = []) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
    this.lines = lines;
  }
}

export const defaultDeps = () => ({
  os: nodeOs, fs: fsPromises, env: process.env, platform: process.platform,
  pid: process.pid, now: () => new Date(), randomUUID, out: (line) => console.log(line),
});

const isEnoent = (err) => Boolean(err && err.code === 'ENOENT');
export const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
export const eqId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
export const parseSemver = (v) => {
  if (typeof v !== 'string') return null;
  const m = SEMVER_RE.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
export const cmpSemver = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

export function readCodeVersion(filePath = PLUGIN_MANIFEST_PATH) {
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!isPlainObject(data) || typeof data.version !== 'string') return null;
    return SEMVER_RE.test(data.version) ? data.version : null;
  } catch {
    return null;
  }
}

export const CODE_VERSION = readCodeVersion();

export const pathMod = (platform) => (platform === 'win32' ? path.win32 : path.posix);
const SENT_WHILE_LOCKED = new Set(['RELEASE', 'PREDECESSOR_RELEASE', 'MAIN_SWITCH', 'MSG']);
const HELD_WHILE_LOCKED = new Set(['WORK', 'ANSWER']);
const fail = (code, exitCode, msg) => { throw new StateError(code, exitCode, msg); };

export const isProjectOpen = (p) => Boolean(p && p.status !== 'CLOSED');
export const isProjectLocked = (p) => Boolean(p && (p.closing || p.closedReason === 'MAIN_ARCHIVED'));
export const isProjectClosing = (p) => isProjectOpen(p) && Boolean(p.closing);
// Without an event: may new work start in this project? With an event: may it be sent?
export const mayWrite = (p, ev = null) => isProjectOpen(p) && (!isProjectLocked(p) || SENT_WHILE_LOCKED.has(ev?.typ));
// Also true for a closed project: an expired deadline still ends once.
export const mayEndDeadline = (p, ev) => Boolean(p) && !(isProjectLocked(p) && HELD_WHILE_LOCKED.has(ev?.typ));
// An open event of a closed project that no deadline ends: end it at once, without a report.
export const isClosedLeftover = (p, ev) => Boolean(p) && !isProjectOpen(p) && !mayEndDeadline(p, ev);
export function assertNotLocked(p) {
  if (isProjectLocked(p)) fail('CLOSING', 7, 'Project is closing');
}
export function assertMayWrite(p, closedText = 'Project is no longer active') {
  assertNotLocked(p);
  if (!isProjectOpen(p)) fail('NO_PROJECT', 7, closedText);
}

export const configPath = (dir, deps) => pathMod(deps.platform).join(dir, 'config.json');
export const projectPath = (dir, id, deps) => pathMod(deps.platform).join(dir, 'projects', `${id}.json`);
export const sessionPath = (dir, id, deps) => pathMod(deps.platform).join(dir, 'sessions', `${id}.json`);
export const outboxEventPath = (dir, id, deps) => pathMod(deps.platform).join(dir, 'outbox', `${id}.json`);

async function writeSyncClose(fs, filePath, data) {
  const fh = await fs.open(filePath, 'wx');
  let err = null;
  try { await fh.writeFile(data); await fh.sync(); } catch (e) { err = e; throw e; }
  finally { if (err) await fh.close().catch(() => {}); else await fh.close(); }
}

async function lstatOrNull(fs, target, msg) {
  try { return await fs.lstat(target); } catch (e) {
    if (isEnoent(e)) return null;
    fail('NOT_WRITABLE', 6, msg);
  }
}

export async function checkStateDir(dir, deps) {
  const st = await lstatOrNull(deps.fs, dir, 'Cannot inspect state directory');
  if (st && !st.isDirectory()) fail('WRONG_DIRECTORY', 7, 'State path is not a directory');
  return st !== null;
}

export async function readJsonOrNull(fs, file) {
  let raw, data;
  try { raw = await fs.readFile(file, 'utf8'); } catch (e) {
    if (isEnoent(e)) return null;
    fail('NOT_WRITABLE', 6, 'Cannot read state file');
  }
  try { data = JSON.parse(raw); } catch { fail('FORMATVERSION', 5, 'Invalid JSON in state file'); }
  if (!isPlainObject(data)) fail('FORMATVERSION', 5, 'State JSON root must be an object');
  return data;
}

export function resolveStateDir(argv, deps) {
  if (argv.some((a) => a === '--state-dir' || a.startsWith('--state-dir='))) {
    fail('WRONG_DIRECTORY', 7, 'Custom --state-dir is not allowed');
  }
  const env = deps.env ?? {};
  const hasEnv = deps.platform === 'win32'
    ? Object.keys(env).some((k) => k.toUpperCase() === 'WSR_STATE_DIR' && env[k] !== undefined)
    : Object.prototype.hasOwnProperty.call(env, 'WSR_STATE_DIR') && env.WSR_STATE_DIR !== undefined;
  if (hasEnv) fail('WRONG_DIRECTORY', 7, 'WSR_STATE_DIR override is not allowed');
  let accountHome, effectiveHome;
  try { accountHome = deps.os.userInfo()?.homedir; } catch {
    fail('WRONG_DIRECTORY', 7, 'Cannot determine account home directory');
  }
  if (typeof accountHome !== 'string' || !accountHome) fail('WRONG_DIRECTORY', 7, 'Account home is empty');
  try { effectiveHome = deps.os.homedir(); } catch {
    fail('WRONG_DIRECTORY', 7, 'Cannot determine effective home directory');
  }
  const pm = pathMod(deps.platform);
  const a = pm.resolve(accountHome);
  const b = typeof effectiveHome === 'string' && effectiveHome ? pm.resolve(effectiveHome) : '';
  if (deps.platform === 'win32' ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
    fail('WRONG_DIRECTORY', 7, 'Effective home directory deviates from account home');
  }
  return pm.join(accountHome, STATE_DIR_NAME);
}

export async function readFormat(dir, deps, { strict = true } = {}) {
  const data = await readJsonOrNull(deps.fs, pathMod(deps.platform).join(dir, 'format.json'));
  if (data === null) return null;
  if (Number.isInteger(data.formatVersion) && data.formatVersion >= 2 && data.formatVersion < FORMAT_VERSION) {
    throw new StateError(
      'OUTDATED_FORMAT',
      8,
      `state format ${data.formatVersion} is no longer supported`,
      [`back up ${dir} by moving it elsewhere, then run wsr start to begin fresh`],
    );
  }
  if (!strict) return data;
  if (data.formatVersion !== FORMAT_VERSION || typeof data.stateDirId !== 'string' || !data.stateDirId) {
    fail('FORMATVERSION', 5, 'Unsupported format version');
  }
  return data;
}

export async function assertCurrentFormat(dir, deps, opts) {
  if (!(await checkStateDir(dir, deps))) return null;
  return readFormat(dir, deps, opts);
}

export async function readUninstallMark(dir, deps) {
  try {
    return await deps.fs.readFile(pathMod(deps.platform).join(dir, UNINSTALL_MARK), 'utf8');
  } catch (e) {
    if (isEnoent(e)) return '';
    fail('UNINSTALLED', 7, 'Cannot read uninstall mark');
  }
}

async function checkJsonVersion(file, deps) {
  const data = await readJsonOrNull(deps.fs, file);
  if (data !== null && data.formatVersion !== FORMAT_VERSION) {
    fail('FORMATVERSION', 5, 'Unsupported format version');
  }
  return data;
}

export const readConfigRecord = (dir, deps) => checkJsonVersion(configPath(dir, deps), deps);
export const readProjectRecord = (dir, id, deps) => checkJsonVersion(projectPath(dir, id, deps), deps);
export const readSessionRecord = (dir, id, deps) => checkJsonVersion(sessionPath(dir, id, deps), deps);
export const readOutboxRecord = (dir, id, deps) => checkJsonVersion(outboxEventPath(dir, id, deps), deps);

const READ_CONCURRENCY = 8;
const isJson = (name) => name.endsWith('.json');
const isAnyCaseJson = (name) => isJson(name.toLowerCase());
const isOutboxFile = (name) => OUTBOX_RE.test(name);
const presentData = (records) => records.filter((r) => r.data !== null).map((r) => r.data);

async function readSubdirRecords(dir, sub, accepts, deps) {
  const pm = pathMod(deps.platform);
  const subDir = pm.join(dir, sub);
  let names;
  try {
    names = await deps.fs.readdir(subDir);
  } catch (e) {
    if (isEnoent(e)) return [];
    fail('NOT_WRITABLE', 6, `Cannot read ${sub} directory`);
  }
  const files = names.filter(accepts).sort();
  if (!files.length) return [];
  const records = new Array(files.length);
  let next = 0;
  let firstErrIdx = Infinity;
  let firstErr;
  const worker = async () => {
    while (firstErrIdx === Infinity && next < files.length) {
      const i = next++;
      const name = files[i];
      try {
        records[i] = { name, data: await checkJsonVersion(pm.join(subDir, name), deps) };
      } catch (e) {
        if (i < firstErrIdx) { firstErrIdx = i; firstErr = e; }
      }
    }
  };
  // Drain started workers before throwing so no reader stays open on Windows and an earlier file's error still wins.
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, () => worker()));
  if (firstErrIdx !== Infinity) throw firstErr;
  return records;
}

export async function scanProjectRecords(dir, deps) {
  return presentData(await readSubdirRecords(dir, 'projects', isJson, deps));
}

export async function scanSessionRecords(dir, deps) {
  return (await readSubdirRecords(dir, 'sessions', isJson, deps))
    .map(({ name, data }) => ({ id: name.slice(0, -5), data }));
}

export async function scanOutboxRecords(dir, deps) {
  return presentData(await readSubdirRecords(dir, 'outbox', isOutboxFile, deps));
}

export async function checkState(argv, deps, { full = true } = {}) {
  const dir = resolveStateDir(argv, deps);
  if (!(await checkStateDir(dir, deps))) return full ? { dir, format: null, outbox: [] } : { dir, format: null };
  const format = await readFormat(dir, deps);
  if (!full) return { dir, format };
  await checkJsonVersion(pathMod(deps.platform).join(dir, 'config.json'), deps);
  await readSubdirRecords(dir, 'projects', isAnyCaseJson, deps);
  const outbox = presentData(
    (await readSubdirRecords(dir, 'outbox', isAnyCaseJson, deps)).filter((r) => isOutboxFile(r.name)),
  );
  await readSubdirRecords(dir, 'sessions', isAnyCaseJson, deps);
  return { dir, format, outbox };
}

export const RENAME_RETRY_MS = 1000;
export const RENAME_RETRY_STEP_MS = 10;
const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

// Windows refuses to replace a file another process has open (a reader without the lock),
// so the rename is retried for a bounded time. Date.now, not deps.now: tests freeze deps.now.
async function renameOver(src, dst, deps) {
  const until = Date.now() + RENAME_RETRY_MS;
  for (;;) {
    try { return await deps.fs.rename(src, dst); } catch (e) {
      if (deps.platform !== 'win32' || !RENAME_BUSY.has(e?.code) || Date.now() >= until) throw e;
      await new Promise((r) => setTimeout(r, RENAME_RETRY_STEP_MS));
    }
  }
}

// Atomic write for auxiliary non-formatVersion JSON files (update-check, uninstall mark)
// using optional Windows renameOver retry and temp-file cleanup on failure.
export async function writeAuxiliaryJsonAtomic(file, value, deps, { retryRename = true } = {}) {
  if (!isPlainObject(value)) throw new TypeError('writeAuxiliaryJsonAtomic expects a plain object');
  const pm = pathMod(deps.platform);
  const tmp = pm.join(pm.dirname(file), `${pm.basename(file)}.${deps.pid}.${deps.randomUUID()}.tmp`);
  try {
    await deps.fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    if (retryRename) await renameOver(tmp, file, deps);
    else await deps.fs.rename(tmp, file);
  } catch (err) {
    await deps.fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function writeUninstallMark(dir, deps) {
  return writeAuxiliaryJsonAtomic(pathMod(deps.platform).join(dir, UNINSTALL_MARK), { mark: deps.randomUUID() }, deps);
}

export async function writeJsonAtomic(file, value, deps, { ifExists = false, stateDir = null } = {}) {
  if (!isPlainObject(value)) throw new TypeError('writeJsonAtomic expects a plain object');
  const pm = pathMod(deps.platform);
  const dir = pm.dirname(file);
  const tmp = pm.join(dir, `.${pm.basename(file)}.${deps.pid}.${deps.randomUUID()}.tmp`);
  try {
    if (!ifExists) await deps.fs.mkdir(dir, { recursive: true });
    await writeSyncClose(deps.fs, tmp, JSON.stringify(value, null, 2) + '\n');
    await renameOver(tmp, file, deps);
  } catch (err) {
    await deps.fs.rm(tmp, { force: true }).catch(() => {});
    if (ifExists && (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') && !(await checkStateDir(stateDir ?? dir, deps))) {
      return false;
    }
    fail('NOT_WRITABLE', 6, 'Cannot write state file');
  }
  if (deps.platform !== 'win32') {
    // Some filesystems reject fsync on directory handles; ignore only this best-effort sync.
    let dirFh;
    try { dirFh = await deps.fs.open(dir, 'r'); await dirFh.sync(); } catch {}
    finally { if (dirFh) await dirFh.close().catch(() => {}); }
  }
  return true;
}

export async function updateJson(file, mutate, deps) {
  const obj = await readJsonOrNull(deps.fs, file);
  if (obj !== null && obj.formatVersion !== FORMAT_VERSION) {
    fail('FORMATVERSION', 5, 'Unsupported format version');
  }
  const next = await mutate(obj);
  if (!isPlainObject(next)) throw new TypeError('updateJson mutator must return a plain object');
  if (Object.prototype.hasOwnProperty.call(next, 'toJSON')) {
    throw new TypeError('updateJson mutator result must not define toJSON');
  }
  // Preserve unknown top-level fields; keys set to undefined in next are omitted by JSON.stringify.
  const merged = { formatVersion: FORMAT_VERSION, ...(obj ?? {}), ...next };
  const raw = JSON.stringify(merged);
  const out = raw === undefined ? null : JSON.parse(raw);
  if (!isPlainObject(out) || out.formatVersion !== FORMAT_VERSION) {
    throw new TypeError(`updateJson writes formatVersion ${FORMAT_VERSION} only`);
  }
  await writeJsonAtomic(file, out, deps);
  return out;
}

export const LOCK_WAIT_MS = 90000;
export const LOCK_POLL_MS = 250;
// macOS values; Node does not export O_EXLOCK in fs.constants.
const MAC_O_EXLOCK = 0x20;
const MAC_O_NONBLOCK = 0x4;
const MAC_O_NOFOLLOW = 0x100;

// realDir must be the realpath of the state directory, so every spelling of it maps to one pipe.
export function lockPipeName(realDir) {
  const h = createHash('sha256').update(path.win32.resolve(realDir).toLowerCase(), 'utf8').digest('hex').slice(0, 32);
  return `\\\\.\\pipe\\droid-wsr-${h}`;
}

// Linux abstract socket: the kernel frees it when the holder ends. The name fills the whole
// address (108 bytes with the leading NUL), because Node 20 pads a shorter name with NUL bytes
// and later versions do not: two Node versions would then lock two different sockets.
function lockSocketName(realDir) {
  const h = createHash('sha256').update(realDir, 'utf8').digest('hex');
  return `\0droid-wsr-${h}`.padEnd(108, '0');
}

// Before 20.8 Node cuts an abstract socket name at the NUL or rejects it.
function hasAbstractSockets() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > 20 || (major === 20 && minor >= 8);
}

async function assertNoLinks(dir, deps) {
  const pm = pathMod(deps.platform);
  const locks = await lstatOrNull(deps.fs, pm.join(dir, 'locks'), 'Cannot inspect state lock');
  if (!locks) return;
  if (locks.isSymbolicLink()) fail('UNSAFE_LOCK', 7, 'State lock path is a link');
  const v1 = await lstatOrNull(deps.fs, pm.join(dir, 'locks', 'state'), 'Cannot inspect state lock');
  if (v1 && v1.isSymbolicLink()) fail('UNSAFE_LOCK', 7, 'State lock path is a link');
}

async function lockTarget(dir, deps) {
  const { platform } = deps;
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    fail('UNSAFE_LOCK', 7, 'No OS state lock on this platform');
  }
  if (platform === 'linux' && !hasAbstractSockets()) {
    fail('UNSAFE_LOCK', 7, 'The state lock on Linux needs Node 20.8 or newer');
  }
  await assertNoLinks(dir, deps);
  if (platform === 'darwin') return {};
  const realDir = await realPathOf(dir, deps);
  return { pipe: platform === 'linux' ? lockSocketName(realDir) : lockPipeName(realDir) };
}

// The state directory may not exist yet: resolve the nearest existing ancestor and keep the rest.
async function realPathOf(dir, deps) {
  const pm = pathMod(deps.platform);
  const rest = [];
  for (let cur = dir; ;) {
    try {
      const real = await deps.fs.realpath(cur);
      return rest.length ? pm.join(real, ...rest.reverse()) : real;
    } catch (e) {
      const parent = pm.dirname(cur);
      if (!isEnoent(e) || parent === cur) fail('NOT_WRITABLE', 6, 'Cannot resolve state directory');
      rest.push(pm.basename(cur));
      cur = parent;
    }
  }
}

function listenPipe(name) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((c) => c.destroy());
    server.once('error', (e) => (e && e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    server.listen({ path: name, exclusive: true }, () => {
      server.removeAllListeners('error');
      server.on('error', () => {});
      server.unref();
      resolve(() => new Promise((r) => server.close(() => r())));
    });
  });
}

const LOCK_ABSENT = Symbol('LOCK_ABSENT');

async function tryOsLock(dir, target, deps, { ifExists = false } = {}) {
  const pm = pathMod(deps.platform);
  if (target.pipe) {
    try { return await listenPipe(target.pipe); } catch { fail('NOT_WRITABLE', 6, 'Cannot acquire state lock'); }
  }
  const locksDir = pm.join(dir, 'locks');
  let fh;
  try {
    if (ifExists) {
      try { await deps.fs.mkdir(locksDir); } catch (e) {
        if (isEnoent(e)) {
          if (!(await checkStateDir(dir, deps))) return LOCK_ABSENT;
          throw e;
        }
        if (e?.code !== 'EEXIST') throw e;
      }
    } else {
      await deps.fs.mkdir(locksDir, { recursive: true });
    }
    fh = await deps.fs.open(pm.join(locksDir, 'state.lck'),
      fsConstants.O_RDWR | fsConstants.O_CREAT | MAC_O_EXLOCK | MAC_O_NONBLOCK | MAC_O_NOFOLLOW, 0o600);
  } catch (e) {
    if (ifExists && isEnoent(e) && !(await checkStateDir(dir, deps))) return LOCK_ABSENT;
    if (e && (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK')) return null;
    if (e && e.code === 'ELOOP') fail('UNSAFE_LOCK', 7, 'State lock path is a link');
    fail('NOT_WRITABLE', 6, 'Cannot acquire state lock');
  }
  let st;
  try { st = await fh.stat(); } catch { await fh.close().catch(() => {}); fail('NOT_WRITABLE', 6, 'Cannot inspect state lock'); }
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
    await fh.close().catch(() => {});
    fail('UNSAFE_LOCK', 7, 'State lock file has an unsafe owner or mode');
  }
  return () => fh.close().catch(() => {});
}

export async function acquireLock(dir, deps, { ifExists = false } = {}) {
  if (ifExists && !(await checkStateDir(dir, deps))) return null;
  const waitMs = Number.isFinite(deps.lockWaitMs) ? deps.lockWaitMs : LOCK_WAIT_MS;
  const pollMs = Number.isFinite(deps.lockPollMs) ? deps.lockPollMs : LOCK_POLL_MS;
  const started = Date.now();
  const target = await lockTarget(dir, deps);
  let release = await tryOsLock(dir, target, deps, { ifExists });
  while (!release) {
    if (ifExists && !(await checkStateDir(dir, deps))) return null;
    const left = waitMs - (Date.now() - started);
    if (left <= 0) fail('LOCK_BUSY', 7, 'State lock is held');
    await new Promise((r) => setTimeout(r, Math.min(pollMs, left)));
    release = await tryOsLock(dir, target, deps, { ifExists });
  }
  if (release === LOCK_ABSENT) return null;
  let ok = true;
  try {
    if (ifExists && !(await checkStateDir(dir, deps))) ok = false;
  } catch (e) { await release(); throw e; }
  if (!ok) { await release(); return null; }
  let done = false;
  return { release: async () => { if (done) return false; done = true; await release(); return true; } };
}

const normReal = (p, platform) => {
  const r = pathMod(platform).resolve(String(p));
  return platform === 'win32' ? r.toLowerCase() : r;
};

export function messagesDir(dir, deps) {
  return pathMod(deps.platform).join(dir, 'messages');
}

async function checkSubdirSafe(dir, sub, deps) {
  const pm = pathMod(deps.platform);
  const subDir = pm.join(dir, sub);
  let st;
  try { st = await deps.fs.lstat(subDir); } catch (e) {
    return { ok: false, missing: isEnoent(e) };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, missing: false };
  try {
    const realDir = await deps.fs.realpath(dir);
    const realSub = await deps.fs.realpath(subDir);
    if (normReal(realSub, deps.platform) !== normReal(pm.join(realDir, sub), deps.platform)) {
      return { ok: false, missing: false };
    }
    return { ok: true, realSub };
  } catch {
    return { ok: false, missing: false };
  }
}

// Deletes the file only while it still holds `consumed`, the bytes this run read.
export async function removeMessageFile(filePath, dir, deps, consumed) {
  if (typeof filePath !== 'string' || !filePath) return false;
  try {
    const safe = await checkSubdirSafe(dir, 'messages', deps);
    if (!safe.ok) return false;
    const st = await deps.fs.lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const realFile = await deps.fs.realpath(filePath);
    const pm = pathMod(deps.platform);
    if (normReal(pm.dirname(realFile), deps.platform) !== normReal(safe.realSub, deps.platform)) return false;
    if (!Buffer.from(await deps.fs.readFile(realFile)).equals(consumed)) return false;
    await deps.fs.unlink(realFile);
    return true;
  } catch {
    return false;
  }
}

const ABORT_SWEEP = Symbol('ABORT_SWEEP');

const sameFile = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((k) => a[k] === b[k]);

async function sweepSubdir(dir, sub, deps, { allow = null, probe = false } = {}) {
  try {
    const safe = await checkSubdirSafe(dir, sub, deps);
    if (!safe.ok) return 0;
    const pm = pathMod(deps.platform), subDir = pm.join(dir, sub);
    const cutoff = deps.now().getTime() - RETENTION_MS;
    let removed = 0;
    for (const name of await deps.fs.readdir(subDir)) {
      try {
        const full = pm.join(subDir, name);
        const st = await deps.fs.lstat(full);
        if (!st.isFile() || st.isSymbolicLink() || !(st.mtimeMs < cutoff)) continue;
        const realFile = await deps.fs.realpath(full);
        if (normReal(pm.dirname(realFile), deps.platform) !== normReal(safe.realSub, deps.platform)) continue;
        if (allow) {
          const verdict = await allow({ name, realFile });
          if (verdict === ABORT_SWEEP) break;
          if (!verdict) continue;
        }
        if (probe) return 1;
        // Last step before the delete: still the real folder, and still the very file that was checked.
        if (!(await checkSubdirSafe(dir, sub, deps)).ok || !sameFile(st, await deps.fs.lstat(realFile))) continue;
        await deps.fs.unlink(realFile);
        removed += 1;
      } catch {}
    }
    return removed;
  } catch {
    return 0;
  }
}

const END_STATES = new Set([
  'CONFIRMED', 'REDIRECTED', 'PROVEN_IN_HISTORY', 'UNVERIFIABLE',
  ...['AUTH', 'NO_ACCESS', 'TARGET_GONE', 'OFFLINE', 'NOT_SENT', 'DEADLINE', 'CLOSING', 'LEGACY_ENTRY'].map((r) => `FAILED(${r})`),
]);
const isOutboxEndState = (s) => typeof s === 'string' && (END_STATES.has(s) || REJECTED_END_RE.test(s));

async function readProtectedOutboxIds(dir, deps) {
  const ids = new Set();
  for (const s of presentData(await readSubdirRecords(dir, 'sessions', isAnyCaseJson, deps))) {
    if (!s.handoff || !Array.isArray(s.handoff.ok)) continue;
    for (const id of s.handoff.ok) {
      if (typeof id === 'string' && id) ids.add(id.toLowerCase());
    }
  }
  for (const p of presentData(await readSubdirRecords(dir, 'projects', isAnyCaseJson, deps))) {
    for (const slot of Array.isArray(p.slots) ? p.slots : []) {
      if (slot && !slot.noticeAt && typeof slot.noticeEventId === 'string' && slot.noticeEventId) {
        ids.add(slot.noticeEventId.toLowerCase());
      }
    }
  }
  return ids;
}

export async function sweepMessages(dir, deps, { keepFile = null, probe = false } = {}) {
  let keepReal = null;
  if (typeof keepFile === 'string' && keepFile) {
    try { keepReal = normReal(await deps.fs.realpath(keepFile), deps.platform); } catch { return 0; }
  }
  return sweepSubdir(dir, 'messages', deps, {
    probe,
    allow: keepReal ? ({ realFile }) => normReal(realFile, deps.platform) !== keepReal : null,
  });
}

async function sweepOutbox(dir, deps, { probe = false } = {}) {
  let protectedIds;
  return sweepSubdir(dir, 'outbox', deps, {
    probe,
    allow: async ({ name, realFile }) => {
      if (!isOutboxFile(name)) return false;
      if (protectedIds === undefined) {
        try { protectedIds = await readProtectedOutboxIds(dir, deps); } catch { return ABORT_SWEEP; }
      }
      const id = name.slice(0, -5);
      if (protectedIds.has(id.toLowerCase())) return false;
      const data = JSON.parse(await deps.fs.readFile(realFile, 'utf8'));
      return isPlainObject(data) && data.formatVersion === FORMAT_VERSION && eqId(data.eventId, id)
        && data.state === 'DONE' && isOutboxEndState(data.endState) && !data.reportPending;
    },
  });
}

export async function hasSweepWork(dir, deps) {
  return Boolean(await sweepMessages(dir, deps, { probe: true }))
    || Boolean(await sweepOutbox(dir, deps, { probe: true }));
}

async function sweepAll(dir, deps, { keepFile = null } = {}) {
  await sweepMessages(dir, deps, { keepFile });
  await sweepOutbox(dir, deps);
}

const SWEPT_DEPS = new WeakSet();
async function sweepOnce(dir, deps) {
  const run = deps._wsrRun;
  if (run) {
    if (run.swept) return;
    run.swept = true;
    await sweepAll(dir, deps, { keepFile: run.keepFile });
    return;
  }
  if (SWEPT_DEPS.has(deps)) return;
  SWEPT_DEPS.add(deps);
  await sweepAll(dir, deps);
}

export async function ensureMessagesDir(argv, deps, { dry = false } = {}) {
  const dir = resolveStateDir(argv, deps);
  await assertCurrentFormat(dir, deps);
  const mDir = messagesDir(dir, deps);
  if (dry) {
    const safe = await checkSubdirSafe(dir, 'messages', deps);
    if (!safe.ok && !safe.missing) fail('UNSAFE_MESSAGES_DIR', 7, 'Messages folder is unsafe');
    return mDir;
  }
  return withState(argv, deps, async ({ dir: sdir }) => {
    const smDir = messagesDir(sdir, deps);
    let safe = await checkSubdirSafe(sdir, 'messages', deps);
    if (safe.missing) {
      try {
        await deps.fs.mkdir(smDir, { mode: 0o700 });
      } catch (e) {
        if (e?.code !== 'EEXIST') fail('NOT_WRITABLE', 6, 'Cannot create messages directory');
      }
      safe = await checkSubdirSafe(sdir, 'messages', deps);
    }
    if (!safe.ok) fail('UNSAFE_MESSAGES_DIR', 7, 'Messages folder is unsafe');
    return smDir;
  });
}

export async function ensureFormat(argv, deps) {
  const dir = resolveStateDir(argv, deps);
  await assertCurrentFormat(dir, deps);
  const pm = pathMod(deps.platform);
  const fmtPath = pm.join(dir, 'format.json');
  const uninstallBefore = deps.uninstallSeen !== undefined
    ? deps.uninstallSeen : await readUninstallMark(dir, deps);
  const lock = await acquireLock(dir, deps);
  let format;
  try {
    if ((await readUninstallMark(dir, deps)) !== uninstallBefore) {
      fail('UNINSTALLED', 7, 'Uninstalled before format initialization');
    }
    const curFmt = await readFormat(dir, deps);
    if (curFmt === null) {
      format = {
        formatVersion: FORMAT_VERSION,
        stateDirId: deps.randomUUID(),
        ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
      };
      await writeJsonAtomic(fmtPath, format, deps);
    } else {
      format = curFmt;
    }
    await sweepOnce(dir, deps);
  } catch (err) {
    await lock.release().catch(() => {});
    throw err;
  }
  await lock.release();
  return format;
}

export async function withState(argv, deps, fn, { ifExists = false, onAbsent } = {}) {
  const { dir } = await checkState(argv, deps, { full: false });
  if (ifExists && !(await checkStateDir(dir, deps))) return onAbsent?.();
  const lock = await acquireLock(dir, deps, { ifExists });
  if (!lock) return onAbsent?.();
  let result;
  let absent = false;
  try {
    const pm = pathMod(deps.platform);
    const fmtPath = pm.join(dir, 'format.json');
    let format = await readFormat(dir, deps);
    if (format === null) {
      if (ifExists && !(await checkStateDir(dir, deps))) {
        absent = true;
      } else {
        if (deps.uninstallSeen !== undefined && (await readUninstallMark(dir, deps)) !== deps.uninstallSeen) {
          fail('UNINSTALLED', 7, 'Uninstalled after this tick started');
        }
        format = {
          formatVersion: FORMAT_VERSION,
          stateDirId: deps.randomUUID(),
          ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
        };
        if (!(await writeJsonAtomic(fmtPath, format, deps, { ifExists, stateDir: dir }))) absent = true;
      }
    }
    if (!absent) {
      if (deps.uninstallSeen !== undefined && (await readUninstallMark(dir, deps)) !== deps.uninstallSeen) {
        fail('UNINSTALLED', 7, 'Uninstalled after this tick started');
      }
      await sweepOnce(dir, deps);
      result = await fn({ dir, format, deps });
    }
  } catch (err) {
    await lock.release().catch(() => {});
    throw err;
  }
  await lock.release();
  if (absent) return onAbsent?.();
  return result;
}

export async function syncCodeVersion(argv, format, deps, { interactive = false } = {}) {
  const running = parseSemver(CODE_VERSION);
  if (!format || !running) return false;
  const preCmp = cmpSemver(running, parseSemver(format.codeVersion) ?? [0, 0, 0]);
  if (preCmp < 0) return false;
  if (preCmp === 0 && (!interactive || format.switchNotice !== true)) return false;
  return withState(argv, deps, async ({ dir, format: cur }) => {
    const cmp = cmpSemver(running, parseSemver(cur.codeVersion) ?? [0, 0, 0]);
    if (cmp < 0) return false;
    if (cmp === 0 && (!interactive || cur.switchNotice !== true)) return false;
    const { switchNotice: _sn, ...rest } = cur;
    const next = interactive
      ? { ...rest, formatVersion: FORMAT_VERSION, codeVersion: CODE_VERSION }
      : { ...rest, formatVersion: FORMAT_VERSION, codeVersion: CODE_VERSION, switchNotice: true };
    if (!(await writeJsonAtomic(pathMod(deps.platform).join(dir, 'format.json'), next, deps, { ifExists: true, stateDir: dir }))) {
      return false;
    }
    return interactive;
  }, { ifExists: true, onAbsent: () => false });
}

export function decodeUtf8File(raw, file, makeError = (msg) => new StateError('INVALID_UTF8', 2, msg)) {
  const fail = () => { throw makeError(`cannot read file ${file}: not UTF-8 text; write it again as UTF-8`); };
  if (typeof raw === 'string') {
    if (raw.includes('\u0000')) fail();
    return raw;
  }
  if ((raw.length >= 4 && raw[0] === 0xff && raw[1] === 0xfe && raw[2] === 0x00 && raw[3] === 0x00)
    || (raw.length >= 4 && raw[0] === 0x00 && raw[1] === 0x00 && raw[2] === 0xfe && raw[3] === 0xff)
    || (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe)
    || (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff)) {
    fail();
  }
  const utf8Bytes = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  let decoded;
  try { decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(utf8Bytes); } catch { fail(); }
  if (decoded.includes('\u0000')) fail();
  return decoded;
}
