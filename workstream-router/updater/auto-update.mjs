import { execFile as nodeExecFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const DROID_DIR = '.' + 'factory';
const UPDATER_DIR_NAME = '.droid-workstream-router-updater';
const MARKETPLACE_NAME = 'droid-workstream-router@release';
const PLUGIN_ID = `workstream-router@${MARKETPLACE_NAME}`;
const TASK_NAME = 'droid-workstream-router-auto-update';
const WIN_CONHOST_PATH = '%SystemRoot%\\System32\\conhost.exe';
const PLIST_LABEL = 'com.droid-workstream-router.auto-update';
const PLIST_FILENAME = `${PLIST_LABEL}.plist`;
const MAC_STABLE_NODE_PATHS = Object.freeze([
  '/opt/homebrew/bin/node',
  '/usr/local/bin/node',
]);
const DEFAULT_REF = 'release';
const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  windowStart: '03:00',
  windowEnd: '05:00',
});

const STALE_LOCK_MS = 2 * 60 * 60 * 1000;
const MAX_LOG_LINES = 500;
const GIT_TIMEOUT_MS = 2 * 60 * 1000;
const DROID_TIMEOUT_MS = 10 * 60 * 1000;
const SCHEDULER_TIMEOUT_MS = 60 * 1000;
const MAX_BUFFER = 16 * 1024 * 1024;
const RENAME_RETRY_MS = 1000;
const RENAME_RETRY_STEP_MS = 10;
const RENAME_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MIN_WINDOW_MINUTES = 60;

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEX_12_RE = /^[0-9a-f]{12}$/i;
const HEX_40_RE = /^[0-9a-f]{40}$/i;
const FORMAT_VERSION_RE = /^export const FORMAT_VERSION = (\d+);\r?$/gm;
const FORMAT_VERSION_ASSIGN_RE = /\bFORMAT_VERSION\s*=(?!=)/g;
const REPO_SEG_RE = /^[A-Za-z0-9_.-]{1,100}$/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeText(raw, env) {
  let text = String(raw ?? '');
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === 'FACTORY_API_KEY' && typeof v === 'string' && v.length > 0) {
        text = text.split(v).join('[REDACTED]');
      }
    }
  }
  return text.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 160);
}

function errorDetail(err, env) {
  const stderrText = typeof err?.stderr === 'string' ? sanitizeText(err.stderr, env) : '';
  return stderrText || sanitizeText(err?.message ?? err, env);
}

function parseHHMM(value) {
  if (typeof value !== 'string') return null;
  const m = HHMM_RE.exec(value);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function isInsideWindow(nowDate, startMin, endMin) {
  const cur = nowDate.getHours() * 60 + nowDate.getMinutes();
  if (startMin < endMin) return cur >= startMin && cur < endMin;
  return cur >= startMin || cur < endMin;
}

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const m = SEMVER_RE.exec(value);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function compareSemver(a, b) {
  return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
}

function parseFormatVersion(text) {
  if (typeof text !== 'string') return null;
  if ([...text.matchAll(FORMAT_VERSION_ASSIGN_RE)].length !== 1) return null;
  const matches = [...text.matchAll(FORMAT_VERSION_RE)];
  if (matches.length !== 1) return null;
  const n = Number(matches[0][1]);
  return Number.isSafeInteger(n) ? n : null;
}

function isValidRepo(value) {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  if (parts.length !== 2) return false;
  return parts.every(
    (p) => REPO_SEG_RE.test(p) && p !== '.' && p !== '..' && !p.startsWith('-') && !p.includes('..'),
  );
}

function isValidRef(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) return false;
  if (value.startsWith('-')) return false;
  if (/[\s\x00-\x1f\x7f~^:?*[\]\\]/.test(value)) return false;
  if (value.includes('..') || value.includes('//') || value.includes('@{')) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false;
  return !value.split('/').some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.lock'));
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function copyEnv(env) {
  const out = {};
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

function buildGitEnv(env) {
  const out = copyEnv(env);
  for (const k of Object.keys(out)) {
    const upper = k.toUpperCase();
    if (upper === 'FACTORY_API_KEY' || upper === 'GIT_TERMINAL_PROMPT' || upper === 'GCM_INTERACTIVE') {
      delete out[k];
    }
  }
  out.GIT_TERMINAL_PROMPT = '0';
  out.GCM_INTERACTIVE = 'never';
  return out;
}

function procOpts(env, timeout) {
  return { env, timeout, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: MAX_BUFFER };
}

function updaterDirOf(home) {
  return path.join(home, UPDATER_DIR_NAME);
}

function plistPathOf(home) {
  return path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);
}

async function pathExists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readFileOrNull(filePath) {
  try {
    return await fsp.readFile(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function isSameFile(a, b) {
  const normalize = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  let ra;
  let rb;
  try {
    ra = await fsp.realpath(a);
  } catch {
    ra = path.resolve(a);
  }
  try {
    rb = await fsp.realpath(b);
  } catch {
    rb = path.resolve(b);
  }
  return normalize(ra) === normalize(rb);
}

async function renameOver(src, dst, platform) {
  const until = Date.now() + RENAME_RETRY_MS;
  for (;;) {
    try {
      return await fsp.rename(src, dst);
    } catch (err) {
      if (platform !== 'win32' || !RENAME_BUSY.has(err?.code) || Date.now() >= until) throw err;
      await new Promise((r) => setTimeout(r, RENAME_RETRY_STEP_MS));
    }
  }
}

async function writeFileAtomic(filePath, data, opts = {}) {
  const { ensureDir = true, platform = process.platform } = opts;
  const dir = path.dirname(filePath);
  if (ensureDir) await fsp.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    await fsp.writeFile(tmpPath, data);
    await renameOver(tmpPath, filePath, platform);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function copyFileAtomic(srcPath, destPath, opts = {}) {
  if (await isSameFile(srcPath, destPath)) {
    await fsp.access(srcPath);
    return;
  }
  await writeFileAtomic(destPath, await fsp.readFile(srcPath), opts);
}

function createExclusiveFile(filePath, content) {
  return fsp.writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
}

// macOS open flags; Node does not export O_EXLOCK in fs.constants.
const MAC_LOCK_FLAGS = 0x20 /* O_EXLOCK */ | 0x4 /* O_NONBLOCK */ | 0x100 /* O_NOFOLLOW */;

// The OS holds this lock for the life of the process, so a paused run can never lose it.
// It lives outside the updater directory, because uninstall deletes the updater directory.
async function tryOsLock(home) {
  const realHome = await fsp.realpath(home);
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(realHome.toLowerCase(), 'utf8').digest('hex').slice(0, 32);
    return new Promise((resolve, reject) => {
      const server = net.createServer((c) => {
        c.on('error', () => {});
        c.destroy();
      });
      server.once('error', (err) => (err?.code === 'EADDRINUSE' ? resolve(null) : reject(err)));
      server.listen({ path: `\\\\.\\pipe\\droid-wsr-updater-${hash}`, exclusive: true }, () => {
        server.unref();
        resolve(() => new Promise((r) => server.close(() => r())));
      });
    });
  }
  if (process.platform !== 'darwin') throw new Error('no OS lock on this platform');
  const lockFile = path.join(realHome, `${UPDATER_DIR_NAME}.lock`);
  let fh;
  try {
    fh = await fsp.open(lockFile, fs.constants.O_RDWR | fs.constants.O_CREAT | MAC_LOCK_FLAGS, 0o600);
  } catch (err) {
    if (err?.code === 'EAGAIN' || err?.code === 'EWOULDBLOCK') return null;
    throw err;
  }
  // Only the holder deletes the file. If it did so while we opened it, our lock is on a dead file.
  let same = false;
  try {
    const held = await fh.stat();
    const current = await fsp.lstat(lockFile).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
      return null;
    });
    same = current !== null && current.dev === held.dev && current.ino === held.ino;
  } finally {
    if (!same) await fh.close();
  }
  if (!same) return null;
  return async () => {
    await fsp.unlink(lockFile).catch(() => {});
    await fh.close();
  };
}

async function acquireLock(updaterDir, nowMs) {
  const releaseOs = await tryOsLock(path.dirname(updaterDir));
  if (!releaseOs) return { acquired: false };
  let acquired = false;
  try {
    await fsp.mkdir(updaterDir, { recursive: true });
    const lockPath = path.join(updaterDir, 'run.lock');
    const token = `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`;
    // No live run holds an old file here; a fresh one may still have a running droid child.
    const st = await fsp.stat(lockPath).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
      return null;
    });
    if (st && nowMs - st.mtimeMs <= STALE_LOCK_MS) return { acquired: false };
    if (st) {
      await fsp.unlink(lockPath).catch((err) => {
        if (err?.code !== 'ENOENT') throw err;
      });
    }
    await createExclusiveFile(lockPath, `${JSON.stringify({ token })}\n`);
    acquired = true;
    return { acquired: true, lockPath, token, releaseOs };
  } finally {
    if (!acquired) await releaseOs();
  }
}

async function acquireLockOrLog(updaterDir, nowMs, env) {
  try {
    return await acquireLock(updaterDir, nowMs);
  } catch (err) {
    process.stderr.write(`auto-update: lock error: ${sanitizeText(err?.message ?? err, env)}\n`);
    return null;
  }
}

async function ownsLock(lock) {
  if (!lock || !lock.acquired) return false;
  try {
    const parsed = JSON.parse(await fsp.readFile(lock.lockPath, 'utf8'));
    return isPlainObject(parsed) && parsed.token === lock.token;
  } catch {
    return false;
  }
}

async function releaseLock(lock) {
  if (await ownsLock(lock)) {
    await fsp.unlink(lock.lockPath).catch(() => {});
  }
  await lock.releaseOs();
}

async function appendLog(updaterDir, entry, platform) {
  const logPath = path.join(updaterDir, 'log.jsonl');
  let lines = [];
  try {
    const raw = await fsp.readFile(logPath, 'utf8');
    lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  lines.push(JSON.stringify(entry));
  if (lines.length > MAX_LOG_LINES) {
    lines = lines.slice(lines.length - MAX_LOG_LINES);
  }
  await writeFileAtomic(logPath, `${lines.join('\n')}\n`, { ensureDir: false, platform });
}

async function readConfigObject(configPath) {
  let raw;
  try {
    raw = await fsp.readFile(configPath, 'utf8');
  } catch (err) {
    return { status: err?.code === 'ENOENT' ? 'missing' : 'unreadable', data: null, code: err?.code };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'invalid_json', data: null };
  }
  if (!isPlainObject(parsed)) return { status: 'not_object', data: null };
  return { status: 'ok', data: parsed };
}

async function loadConfig(updaterDir) {
  const res = await readConfigObject(path.join(updaterDir, 'config.json'));
  if (res.status === 'unreadable') return { ok: false, reason: 'unreadable config.json' };
  if (res.status === 'invalid_json' || res.status === 'not_object') {
    return { ok: false, reason: 'invalid config.json' };
  }
  return checkConfig(res.data);
}

function checkConfig(data) {
  const merged = { ...DEFAULT_CONFIG, ...data };
  if (typeof merged.enabled !== 'boolean') {
    return { ok: false, reason: 'invalid config: enabled must be boolean' };
  }
  const startMin = parseHHMM(merged.windowStart);
  const endMin = parseHHMM(merged.windowEnd);
  if (startMin === null || endMin === null) {
    return { ok: false, reason: 'invalid config: malformed window' };
  }
  const windowLengthMin = endMin >= startMin ? endMin - startMin : (1440 - startMin) + endMin;
  if (windowLengthMin < MIN_WINDOW_MINUTES) {
    return { ok: false, reason: 'invalid config: window shorter than 60 minutes' };
  }

  return { ok: true, config: merged, startMin, endMin };
}

async function readJsonDir(dirPath) {
  let names;
  try {
    names = await fsp.readdir(dirPath);
  } catch {
    return [];
  }
  const records = [];
  for (const name of names.filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
    try {
      const data = JSON.parse(await fsp.readFile(path.join(dirPath, name), 'utf8'));
      if (isPlainObject(data)) records.push(data);
    } catch {
      // Skip malformed unrelated files
    }
  }
  return records;
}

async function findPluginEntry(home, subdir, match) {
  const records = await readJsonDir(path.join(home, DROID_DIR, 'plugins', subdir));
  const matches = records.filter((rec) => isPlainObject(rec.entry) && match(rec));
  if (matches.length === 0) return { status: 'missing' };
  if (matches.length > 1) return { status: 'ambiguous' };
  return { status: 'found', record: matches[0] };
}

function findMarketplaceEntry(home) {
  return findPluginEntry(home, 'known_marketplaces', (rec) => rec.name === MARKETPLACE_NAME);
}

function findInstalledEntry(home) {
  return findPluginEntry(home, 'installed_plugins', (rec) => (
    rec.pluginId === PLUGIN_ID
    && (rec.entry.scope === undefined || rec.entry.scope === null || rec.entry.scope === 'user')
  ));
}

function parseMarketplaceSource(source) {
  if (!isPlainObject(source)) return { ok: false, reason: 'invalid marketplace source' };
  if (source.source !== undefined && source.source !== 'github') {
    return { ok: false, reason: 'unsupported marketplace source' };
  }
  if (!isValidRepo(source.repo)) return { ok: false, reason: 'invalid marketplace repo' };
  let ref = DEFAULT_REF;
  if (source.ref !== undefined && source.ref !== null) {
    if (!isValidRef(source.ref)) return { ok: false, reason: 'invalid marketplace ref' };
    ref = source.ref;
  }
  return { ok: true, repo: source.repo, ref };
}

async function readInstalledMeta(installPath) {
  let format = null;
  try {
    const stateText = await fsp.readFile(path.join(installPath, 'bin', 'state.mjs'), 'utf8');
    format = parseFormatVersion(stateText);
  } catch {
    format = null;
  }

  let version = null;
  let semver = null;
  try {
    const pluginRaw = await fsp.readFile(path.join(installPath, '.factory-plugin', 'plugin.json'), 'utf8');
    const pluginObj = JSON.parse(pluginRaw);
    if (isPlainObject(pluginObj) && typeof pluginObj.version === 'string') {
      semver = parseSemver(pluginObj.version);
      if (semver !== null) version = pluginObj.version;
    }
  } catch {
    version = null;
    semver = null;
  }

  return { format, version, semver };
}

function buildTaskXml(nodePath, updaterCopyPath) {
  const cmdXml = escapeXml(WIN_CONHOST_PATH);
  const argsXml = escapeXml(`--headless "${nodePath}" "${updaterCopyPath}" run`);
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>Optional auto-updater for droid-workstream-router</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <TimeTrigger>',
    '      <Repetition>',
    '        <Interval>PT1H</Interval>',
    '        <StopAtDurationEnd>false</StopAtDurationEnd>',
    '      </Repetition>',
    '      <StartBoundary>2020-01-01T00:00:00</StartBoundary>',
    '      <Enabled>true</Enabled>',
    '    </TimeTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${cmdXml}</Command>`,
    `      <Arguments>${argsXml}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

function buildPlistXml(nodePath, updaterCopyPath, envPath) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(PLIST_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(updaterCopyPath)}</string>`,
    '    <string>run</string>',
    '  </array>',
    '  <key>StartInterval</key>',
    '  <integer>3600</integer>',
  ];

  if (typeof envPath === 'string' && envPath.length > 0) {
    lines.push(
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      '    <key>PATH</key>',
      `    <string>${escapeXml(envPath)}</string>`,
      '  </dict>',
    );
  }

  lines.push('</dict>', '</plist>', '');
  return lines.join('\n');
}

async function readRunGuards(home, updaterDir) {
  const cfgRes = await loadConfig(updaterDir);
  if (!cfgRes.ok) return { ok: false, reason: cfgRes.reason };
  if (!cfgRes.config.enabled) return { ok: false, reason: 'disabled' };

  const mpRes = await findMarketplaceEntry(home);
  if (mpRes.status === 'missing') return { ok: false, reason: 'marketplace entry missing' };
  if (mpRes.status === 'ambiguous') return { ok: false, reason: 'multiple marketplace entries' };
  if (mpRes.record.entry.autoUpdate !== false) return { ok: false, reason: 'guard bypassed' };

  const instRes = await findInstalledEntry(home);
  if (instRes.status === 'missing') return { ok: false, reason: 'installed entry missing' };
  if (instRes.status === 'ambiguous') return { ok: false, reason: 'multiple installed entries' };

  return { ok: true, cfgRes, mpEntry: mpRes.record.entry, instEntry: instRes.record.entry };
}

async function recheckBeforeApply({
  deps,
  updaterDir,
  lock,
  fetchRemoteSha,
  remoteSha,
  sourceRes,
  instEntry,
  installedMeta,
}) {
  const headRes = await fetchRemoteSha();
  if (headRes.lostLock) return { lostLock: true };
  if (!headRes.ok) return { ok: false, decision: 'blocked', reason: headRes.reason };
  if (headRes.sha !== remoteSha) {
    return { ok: false, decision: 'pending', reason: 'remote changed during run' };
  }

  const guards = await readRunGuards(deps.home, updaterDir);
  if (!guards.ok) return { ok: false, decision: 'skipped', reason: guards.reason };

  const freshSource = parseMarketplaceSource(guards.mpEntry.source);
  if (!freshSource.ok || freshSource.repo !== sourceRes.repo || freshSource.ref !== sourceRes.ref) {
    return { ok: false, decision: 'pending', reason: 'local state changed during run' };
  }

  const freshInstEntry = guards.instEntry;
  if (
    freshInstEntry.installPath !== instEntry.installPath
    || typeof freshInstEntry.version !== 'string'
    || freshInstEntry.version.toLowerCase() !== instEntry.version.toLowerCase()
  ) {
    return { ok: false, decision: 'pending', reason: 'local state changed during run' };
  }

  const freshMeta = await readInstalledMeta(freshInstEntry.installPath);
  if (
    freshMeta.format !== installedMeta.format
    || freshMeta.semver === null
    || compareSemver(freshMeta.semver, installedMeta.semver) !== 0
  ) {
    return { ok: false, decision: 'pending', reason: 'local state changed during run' };
  }

  if (!(await ownsLock(lock))) return { lostLock: true };
  // Read the clock last, so nothing slow runs between this check and the droid start.
  if (!isInsideWindow(deps.now(), guards.cfgRes.startMin, guards.cfgRes.endMin)) {
    return { ok: false, decision: 'pending', reason: 'outside window' };
  }
  return { ok: true };
}

export async function runOnce(deps) {
  const nowDate = deps.now();
  const nowMs = nowDate.getTime();
  const updaterDir = updaterDirOf(deps.home);

  const lock = await acquireLockOrLog(updaterDir, nowMs, deps.env);
  if (!lock) return 1;
  if (!lock.acquired) return 0;

  let installedVersion = null;
  let remoteVersion = null;
  let installedFormat = null;
  let remoteFormat = null;
  let droidStarted = false;

  const lostLock = () => {
    process.stderr.write('auto-update: lock ownership lost\n');
    return 1;
  };

  const logAndReturn = async (decision, reason, exitCode = 0) => {
    if (!(await ownsLock(lock))) return lostLock();
    await appendLog(updaterDir, {
      at: nowDate.toISOString(),
      decision,
      reason,
      installed: installedVersion,
      remote: remoteVersion,
      installedFormat,
      remoteFormat,
    }, deps.platform);
    return exitCode;
  };

  try {
    const guards = await readRunGuards(deps.home, updaterDir);
    if (!guards.ok) return await logAndReturn('skipped', guards.reason, 0);
    const { cfgRes, mpEntry, instEntry } = guards;
    if (typeof instEntry.installPath !== 'string' || !path.isAbsolute(instEntry.installPath)) {
      return await logAndReturn('blocked', 'invalid installed path', 0);
    }
    if (typeof instEntry.version !== 'string' || !HEX_12_RE.test(instEntry.version)) {
      return await logAndReturn('blocked', 'invalid installed version hash', 0);
    }
    const installedHex = instEntry.version.toLowerCase();

    const installedMeta = await readInstalledMeta(instEntry.installPath);
    installedFormat = installedMeta.format;
    installedVersion = installedMeta.version;

    if (installedFormat === null) return await logAndReturn('blocked', 'unparseable installed format', 0);
    if (installedMeta.semver === null) return await logAndReturn('blocked', 'unparseable installed version', 0);

    const sourceRes = parseMarketplaceSource(mpEntry.source);
    if (!sourceRes.ok) return await logAndReturn('blocked', sourceRes.reason, 0);
    const { repo, ref } = sourceRes;

    const repoUrl = `https://github.com/${repo}.git`;
    const repoDir = path.join(updaterDir, 'repo.git');
    const gitOpts = procOpts(buildGitEnv(deps.env), GIT_TIMEOUT_MS);

    const gitStep = async (step, args) => {
      try {
        const res = await deps.execFile('git', ['-c', 'credential.interactive=false', ...args], gitOpts);
        return { ok: true, stdout: String(res?.stdout ?? '') };
      } catch (err) {
        if (await ownsLock(lock)) {
          await fsp.rm(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
        }
        return { ok: false, reason: `git ${step} failed: ${errorDetail(err, deps.env)}` };
      }
    };

    const fetchRemoteSha = async () => {
      if (!(await ownsLock(lock))) return { lostLock: true };
      // A kept ref lets git skip objects the cache already has. The destination is fixed because
      // one derived from the ref name would block the fetch after a rename from `a` to `a/b`.
      const keepRef = `--refmap=+${ref}:refs/updater/kept`;
      const fetchRes = await gitStep('fetch', ['--git-dir', repoDir, 'fetch', '--depth', '1', keepRef, repoUrl, ref]);
      if (!fetchRes.ok) return fetchRes;
      const revRes = await gitStep('rev-parse', ['--git-dir', repoDir, 'rev-parse', 'FETCH_HEAD']);
      if (!revRes.ok) return revRes;
      const sha = revRes.stdout.trim().toLowerCase();
      if (!HEX_40_RE.test(sha)) return { ok: false, reason: 'invalid FETCH_HEAD sha' };
      return { ok: true, sha };
    };

    if (!(await pathExists(repoDir))) {
      if (!(await ownsLock(lock))) return lostLock();
      const initRes = await gitStep('init', ['init', '--bare', repoDir]);
      if (!initRes.ok) return await logAndReturn('blocked', initRes.reason, 0);
    }

    const headRes = await fetchRemoteSha();
    if (headRes.lostLock) return lostLock();
    if (!headRes.ok) return await logAndReturn('blocked', headRes.reason, 0);
    const remoteSha = headRes.sha;

    const stateRes = await gitStep('show state.mjs', ['--git-dir', repoDir, 'show', 'FETCH_HEAD:workstream-router/bin/state.mjs']);
    if (!stateRes.ok) return await logAndReturn('blocked', stateRes.reason, 0);

    const pluginRes = await gitStep('show plugin.json', ['--git-dir', repoDir, 'show', 'FETCH_HEAD:workstream-router/.factory-plugin/plugin.json']);
    if (!pluginRes.ok) return await logAndReturn('blocked', pluginRes.reason, 0);

    remoteFormat = parseFormatVersion(stateRes.stdout);
    let remotePluginObj = null;
    try {
      const parsed = JSON.parse(pluginRes.stdout);
      if (isPlainObject(parsed)) remotePluginObj = parsed;
    } catch {
      remotePluginObj = null;
    }
    const rawRemoteVersion = typeof remotePluginObj?.version === 'string' ? remotePluginObj.version : null;
    const remoteSemver = parseSemver(rawRemoteVersion);
    remoteVersion = remoteSemver ? rawRemoteVersion : null;

    if (remoteFormat === null) return await logAndReturn('blocked', 'unparseable remote format', 0);
    if (remotePluginObj === null || remoteSemver === null) {
      return await logAndReturn('blocked', 'unparseable remote version', 0);
    }

    const updaterCopyPath = path.join(updaterDir, 'auto-update.mjs');

    if (remoteSha.startsWith(installedHex)) {
      if (remoteFormat === installedFormat) {
        const installedUpdaterPath = path.join(instEntry.installPath, 'updater', 'auto-update.mjs');
        try {
          const srcBuf = await readFileOrNull(installedUpdaterPath);
          if (srcBuf !== null) {
            const copyBuf = await readFileOrNull(updaterCopyPath);
            if (copyBuf === null || !srcBuf.equals(copyBuf)) {
              if (!(await ownsLock(lock))) return lostLock();
              await writeFileAtomic(updaterCopyPath, srcBuf, { ensureDir: false, platform: deps.platform });
              return await logAndReturn('noop', 'already at remote commit, updater copy refreshed', 0);
            }
          }
        } catch (err) {
          const msg = sanitizeText(err?.message ?? err, deps.env);
          process.stderr.write(`auto-update: failed to refresh updater copy: ${msg}\n`);
          return await logAndReturn('alert', `failed to refresh updater copy: ${msg}`, 1);
        }
      }
      return await logAndReturn('noop', 'already at remote commit', 0);
    }
    if (compareSemver(remoteSemver, installedMeta.semver) <= 0) {
      return await logAndReturn('noop', 'remote version not newer', 0);
    }
    if (remoteFormat !== installedFormat) {
      return await logAndReturn('blocked', `format ${installedFormat}->${remoteFormat}`, 0);
    }
    if (Object.prototype.hasOwnProperty.call(remotePluginObj, 'wsrUpgrade') && remotePluginObj.wsrUpgrade !== undefined) {
      const marker = remotePluginObj.wsrUpgrade;
      if (marker === 'manual') {
        return await logAndReturn('blocked', 'manual', 0);
      }
      const markerSemver = parseSemver(marker);
      if (markerSemver === null) {
        return await logAndReturn('blocked', 'unknown wsrUpgrade value', 0);
      }
      if (compareSemver(installedMeta.semver, markerSemver) < 0) {
        return await logAndReturn('blocked', `manual steps since ${marker}`, 0);
      }
    }
    if (!isInsideWindow(nowDate, cfgRes.startMin, cfgRes.endMin)) {
      return await logAndReturn('pending', 'outside window', 0);
    }

    const recheck = await recheckBeforeApply({
      deps,
      updaterDir,
      lock,
      fetchRemoteSha,
      remoteSha,
      sourceRes,
      instEntry,
      installedMeta,
    });
    if (recheck.lostLock) return lostLock();
    if (!recheck.ok) return await logAndReturn(recheck.decision, recheck.reason, 0);

    const droidOpts = procOpts(copyEnv(deps.env), DROID_TIMEOUT_MS);

    droidStarted = true;
    try {
      await deps.execFile('droid', ['plugin', 'marketplace', 'update', MARKETPLACE_NAME], droidOpts);
    } catch (err) {
      return await logAndReturn('alert', `droid marketplace update failed: ${errorDetail(err, deps.env)}`, 1);
    }

    if (!(await ownsLock(lock))) return lostLock();
    try {
      await deps.execFile('droid', ['plugin', 'update', PLUGIN_ID], droidOpts);
    } catch (err) {
      return await logAndReturn('alert', `droid plugin update failed: ${errorDetail(err, deps.env)}`, 1);
    }

    const postInstRes = await findInstalledEntry(deps.home);
    if (postInstRes.status !== 'found') {
      return await logAndReturn('alert', 'post-apply installed entry missing', 1);
    }
    const postEntry = postInstRes.record.entry;
    if (typeof postEntry.installPath !== 'string' || !path.isAbsolute(postEntry.installPath)) {
      return await logAndReturn('alert', 'post-apply installed path invalid', 1);
    }
    if (typeof postEntry.version !== 'string' || !HEX_12_RE.test(postEntry.version)) {
      return await logAndReturn('alert', 'post-apply installed version invalid', 1);
    }
    const postHex = postEntry.version.toLowerCase();
    const postMeta = await readInstalledMeta(postEntry.installPath);

    if (postMeta.format === null || postMeta.format !== installedFormat) {
      return await logAndReturn('alert', `post-apply format mismatch: ${installedFormat}->${postMeta.format}`, 1);
    }
    if (!remoteSha.startsWith(postHex)) {
      return await logAndReturn('alert', `post-apply version mismatch: ${postHex}`, 1);
    }

    const newUpdaterSrc = path.join(postEntry.installPath, 'updater', 'auto-update.mjs');
    if (!(await ownsLock(lock))) return lostLock();
    try {
      await copyFileAtomic(newUpdaterSrc, updaterCopyPath, { ensureDir: false, platform: deps.platform });
    } catch (err) {
      const msg = sanitizeText(err?.message ?? err, deps.env);
      process.stderr.write(`auto-update: failed to refresh updater copy: ${msg}\n`);
      return await logAndReturn('alert', `applied but failed to refresh updater copy: ${msg}`, 1);
    }

    return await logAndReturn('applied', 'updated', 0);
  } catch (err) {
    const decision = droidStarted ? 'alert' : 'blocked';
    const reason = `unexpected error: ${sanitizeText(err?.message ?? err, deps.env)}`;
    await logAndReturn(decision, reason, 1).catch(() => {});
    return 1;
  } finally {
    await releaseLock(lock);
  }
}

async function resolveStableNodePath(nodePath, candidates = MAC_STABLE_NODE_PATHS) {
  if (candidates.includes(nodePath)) return nodePath;
  let realNode;
  try {
    realNode = await fsp.realpath(nodePath);
  } catch {
    return nodePath;
  }
  for (const candidate of candidates) {
    try {
      if ((await fsp.realpath(candidate)) === realNode) return candidate;
    } catch {
      // Candidate missing or unreadable
    }
  }
  return nodePath;
}

export async function install(deps) {
  if (deps.platform !== 'win32' && deps.platform !== 'darwin') {
    process.stderr.write(`auto-update: unsupported platform: ${String(deps.platform)}\n`);
    return 1;
  }

  const updaterDir = updaterDirOf(deps.home);
  const updaterCopyPath = path.join(updaterDir, 'auto-update.mjs');
  const configPath = path.join(updaterDir, 'config.json');
  const schedulerOpts = procOpts(copyEnv(deps.env), SCHEDULER_TIMEOUT_MS);

  const lock = await acquireLockOrLog(updaterDir, deps.now().getTime(), deps.env);
  if (!lock) return 1;
  if (!lock.acquired) {
    process.stderr.write('auto-update: updater run is in progress; try again later\n');
    return 1;
  }

  try {
    await copyFileAtomic(deps.selfPath, updaterCopyPath, { platform: deps.platform });

    try {
      await createExclusiveFile(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    if (deps.platform === 'win32') {
      const taskXmlPath = path.join(updaterDir, 'task.xml');
      const xml = buildTaskXml(deps.nodePath, updaterCopyPath);
      const utf16WithBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
      await writeFileAtomic(taskXmlPath, utf16WithBom, { platform: deps.platform });

      try {
        await deps.execFile('schtasks', ['/Create', '/TN', TASK_NAME, '/XML', taskXmlPath, '/F'], schedulerOpts);
      } catch (err) {
        process.stderr.write(`auto-update: schtasks failed: ${errorDetail(err, deps.env)}\n`);
        return 1;
      }
      return 0;
    }

    if (typeof deps.uid !== 'number' && (typeof deps.uid !== 'string' || deps.uid.length === 0)) {
      process.stderr.write('auto-update: missing uid for darwin install\n');
      return 1;
    }

    const stableCandidates = Array.isArray(deps.stableNodePaths) ? deps.stableNodePaths : MAC_STABLE_NODE_PATHS;
    const plistNodePath = await resolveStableNodePath(deps.nodePath, stableCandidates);
    const plistPath = plistPathOf(deps.home);
    const plist = buildPlistXml(plistNodePath, updaterCopyPath, deps.env?.PATH);
    await writeFileAtomic(plistPath, plist, { platform: deps.platform });

    try {
      await deps.execFile('launchctl', ['bootstrap', `gui/${deps.uid}`, plistPath], schedulerOpts);
      return 0;
    } catch {
      // Fall through to bootout + single bootstrap retry for already-loaded jobs
    }

    try {
      await deps.execFile('launchctl', ['bootout', `gui/${deps.uid}`, plistPath], schedulerOpts);
    } catch {
      // Ignore bootout failure (e.g. job was not loaded)
    }
    try {
      await deps.execFile('launchctl', ['bootstrap', `gui/${deps.uid}`, plistPath], schedulerOpts);
      return 0;
    } catch (retryErr) {
      process.stderr.write(`auto-update: launchctl failed: ${errorDetail(retryErr, deps.env)}\n`);
      return 1;
    }
  } catch (err) {
    process.stderr.write(`auto-update: install failed: ${sanitizeText(err?.message ?? err, deps.env)}\n`);
    return 1;
  } finally {
    await releaseLock(lock);
  }
}

async function setEnabled(deps, enabled) {
  const configPath = path.join(updaterDirOf(deps.home), 'config.json');
  const cmdName = enabled ? 'enable' : 'disable';
  const res = await readConfigObject(configPath);

  // Never write over a file the updater itself would refuse: that would lose the user's window or report a false success.
  let detail = null;
  if (res.status === 'missing') detail = enabled ? 'config.json is missing' : null;
  else if (res.status === 'unreadable') detail = `config.json cannot be read (${res.code ?? 'unknown error'})`;
  else if (res.status === 'invalid_json') detail = 'config.json is not valid JSON';
  else if (res.status === 'not_object') detail = 'config.json is not a valid JSON object';
  else detail = checkConfig(res.data).reason ?? null;
  if (detail) {
    process.stderr.write(`auto-update: ${cmdName} failed: ${detail}\n`);
    return 1;
  }

  const base = { ...DEFAULT_CONFIG, ...res.data, enabled };
  try {
    await writeFileAtomic(configPath, `${JSON.stringify(base, null, 2)}\n`, { platform: deps.platform });
    return 0;
  } catch (err) {
    process.stderr.write(`auto-update: ${cmdName} failed: ${sanitizeText(err?.message ?? err, deps.env)}\n`);
    return 1;
  }
}

export function enable(deps) {
  return setEnabled(deps, true);
}

export function disable(deps) {
  return setEnabled(deps, false);
}

export async function uninstall(deps) {
  if (deps.platform !== 'win32' && deps.platform !== 'darwin') {
    process.stderr.write(`auto-update: unsupported platform: ${String(deps.platform)}\n`);
    return 1;
  }
  if (deps.platform === 'darwin' && typeof deps.uid !== 'number' && (typeof deps.uid !== 'string' || deps.uid.length === 0)) {
    process.stderr.write('auto-update: missing uid for darwin uninstall\n');
    return 1;
  }

  const updaterDir = updaterDirOf(deps.home);
  const lock = await acquireLockOrLog(updaterDir, deps.now().getTime(), deps.env);
  if (!lock) return 1;
  if (!lock.acquired) {
    process.stderr.write('auto-update: updater run is in progress; try again later\n');
    return 1;
  }

  const plistPath = plistPathOf(deps.home);
  const schedulerOpts = procOpts(copyEnv(deps.env), SCHEDULER_TIMEOUT_MS);

  try {
    if (deps.platform === 'win32') {
      try {
        await deps.execFile('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], schedulerOpts);
      } catch (delErr) {
        let queryRes;
        try {
          queryRes = await deps.execFile('schtasks', ['/Query', '/FO', 'CSV', '/NH'], schedulerOpts);
        } catch (queryErr) {
          process.stderr.write(`auto-update: scheduler removal failed (${errorDetail(delErr, deps.env)}); query failed: ${errorDetail(queryErr, deps.env)}\n`);
          return 1;
        }
        const taskCsvPrefix = `"\\${TASK_NAME}"`;
        const lines = String(queryRes?.stdout ?? '').split(/\r?\n/);
        if (lines.some((line) => line.startsWith(taskCsvPrefix))) {
          process.stderr.write(`auto-update: scheduled task still present: ${errorDetail(delErr, deps.env)}\n`);
          return 1;
        }
      }
    } else {
      try {
        await deps.execFile('launchctl', ['bootout', `gui/${deps.uid}`, plistPath], schedulerOpts);
      } catch (bootoutErr) {
        try {
          await deps.execFile('launchctl', ['print', `gui/${deps.uid}/${PLIST_LABEL}`], schedulerOpts);
          process.stderr.write(`auto-update: launchd job still present: ${errorDetail(bootoutErr, deps.env)}\n`);
          return 1;
        } catch (printErr) {
          if (printErr?.code !== 113) {
            process.stderr.write(`auto-update: scheduler removal failed (${errorDetail(bootoutErr, deps.env)}); check failed: ${errorDetail(printErr, deps.env)}\n`);
            return 1;
          }
        }
      }
    }

    let failed = false;
    if (deps.platform === 'darwin') {
      try {
        await fsp.rm(plistPath, { force: true });
      } catch (err) {
        failed = true;
        process.stderr.write(`auto-update: plist cleanup failed: ${sanitizeText(err?.message ?? err, deps.env)}\n`);
      }
    }

    try {
      await fsp.rm(updaterDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (err) {
      failed = true;
      process.stderr.write(`auto-update: directory cleanup failed: ${sanitizeText(err?.message ?? err, deps.env)}\n`);
    }

    return failed ? 1 : 0;
  } finally {
    await releaseLock(lock);
  }
}

const execFileP = promisify(nodeExecFile);

function buildCliDeps() {
  const env = copyEnv(process.env);
  const home = os.homedir();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));

  return {
    home,
    platform: process.platform,
    now: () => new Date(),
    execFile: execFileP,
    env,
    selfPath,
    nodePath: process.execPath,
    uid,
  };
}

function isMainModule() {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const a = fs.realpathSync(arg1);
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

async function runCli(argv) {
  const subcmd = argv.length === 1 ? argv[0] : null;
  if (subcmd !== 'run' && subcmd !== 'install' && subcmd !== 'enable' && subcmd !== 'disable' && subcmd !== 'uninstall') {
    process.stderr.write('Usage: node auto-update.mjs run|install|enable|disable|uninstall\n');
    return 2;
  }
  const deps = buildCliDeps();
  if (subcmd === 'run') return runOnce(deps);
  if (subcmd === 'install') return install(deps);
  if (subcmd === 'enable') return enable(deps);
  if (subcmd === 'disable') return disable(deps);
  return uninstall(deps);
}

if (isMainModule()) {
  process.stderr.on('error', () => {});
  if (process.platform === 'win32' && process.env.SystemRoot) {
    process.chdir(path.join(process.env.SystemRoot, 'System32'));
  }
  process.exitCode = await runCli(process.argv.slice(2));
}
