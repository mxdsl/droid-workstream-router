import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import {
  StateError, assertCurrentFormat, checkStateDir, cmpSemver, isPlainObject, parseSemver,
  pathMod, resolveStateDir, writeAuxiliaryJsonAtomic,
} from './state.mjs';

const DROID_DIR = '.' + 'factory';
const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_LOCK_MS = 10 * 60 * 1000;
const CHILD_LOCK_WAIT_MS = 2000;
const CHILD_LOCK_STEP_MS = 100;
const GIT_TIMEOUT_MS = 10000;
const GIT_MAX_BUFFER = 1024 * 1024;
const DISABLED = new Set(['off', '0', 'false', 'no']);
const HEX_7_40_RE = /^[0-9a-f]{7,40}$/i;
const HEX_40_RE = /^[0-9a-f]{40}$/i;
const MARKETPLACE_DIR_RE = /^([A-Za-z0-9_.][A-Za-z0-9_.@-]{0,99})-[0-9a-f]{12}$/i;
const REPO_PART_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9_][A-Za-z0-9._/@-]{0,199}$/;

const parseVTag = (v) => (typeof v === 'string' && v.startsWith('v') ? parseSemver(v.slice(1)) : null);
const isDue = (iso, nowMs) => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return !Number.isFinite(t) || Math.abs(nowMs - t) >= DAY_MS;
};

export function defaultUpdateCheck(wsrPath, version) {
  return { spawn: nodeSpawn, wsrPath, pluginRoot: path.resolve(wsrPath, '..', '..'), version };
}

function isDisabled(env, platform) {
  if (!env || typeof env !== 'object') return false;
  const key = platform === 'win32'
    ? Object.keys(env).find((k) => k.toUpperCase() === 'WSR_UPDATE_CHECK')
    : (Object.prototype.hasOwnProperty.call(env, 'WSR_UPDATE_CHECK') ? 'WSR_UPDATE_CHECK' : undefined);
  const val = key !== undefined ? env[key] : undefined;
  return typeof val === 'string' && DISABLED.has(val.trim().toLowerCase());
}

function stripApiKey(env) {
  const out = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (k.toUpperCase() !== 'FACTORY_API_KEY' && v !== undefined) out[k] = v;
  }
  return out;
}

const isValidRepo = (v) => typeof v === 'string' && v.split('/').length === 2
  && v.split('/').every((p) => REPO_PART_RE.test(p) && p !== '.' && p !== '..' && !p.startsWith('-') && !p.includes('..'));

const isValidRef = (v) => typeof v === 'string' && REF_RE.test(v)
  && !v.includes('..') && !v.includes('//') && !v.includes('@{')
  && !v.endsWith('/') && !v.endsWith('.') && !v.endsWith('.lock')
  && !v.split('/').some((s) => !s || s.startsWith('.') || s.endsWith('.lock'));

// Which marketplace installed the plugin that is running: Droid caches it under <marketplace>-<hash>, and
// exactly one known_marketplaces record has that name. Null when that cannot be told.
async function findMarketplace(stateDir, deps, uc) {
  if (typeof uc?.pluginRoot !== 'string' || !uc.pluginRoot) return null;
  const pm = pathMod(deps.platform);
  const root = pm.resolve(uc.pluginRoot);
  if (!HEX_7_40_RE.test(pm.basename(root))) return null;
  const mpMatch = MARKETPLACE_DIR_RE.exec(pm.basename(pm.dirname(pm.dirname(root))));
  if (!mpMatch || mpMatch[1] === '.' || mpMatch[1] === '..') return null;
  const marketplace = mpMatch[1];
  const kmDir = pm.join(pm.dirname(stateDir), DROID_DIR, 'plugins', 'known_marketplaces');
  let names;
  try { names = await deps.fs.readdir(kmDir); } catch { return null; }
  const matches = [];
  for (const name of names.filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
    let data;
    try { data = JSON.parse(await deps.fs.readFile(pm.join(kmDir, name), 'utf8')); } catch { continue; }
    if (isPlainObject(data) && data.name === marketplace) matches.push(data);
  }
  return matches.length === 1 ? { marketplace, record: matches[0] } : null;
}

export async function installedPluginId(stateDir, deps) {
  const found = await findMarketplace(stateDir, deps, deps.updateCheck);
  return found && `workstream-router@${found.marketplace}`;
}

async function resolveSource(stateDir, deps, uc) {
  const found = await findMarketplace(stateDir, deps, uc);
  if (!found) return null;
  const { marketplace, record } = found;
  const src = record.entry?.source;
  if (!isPlainObject(src) || src.source !== 'github' || !isValidRepo(src.repo)) return null;
  let ref = null;
  if (src.ref !== undefined && src.ref !== null) {
    if (!isValidRef(src.ref)) return null;
    ref = src.ref;
  }
  return { marketplace, repo: src.repo, ref };
}

async function readRecord(file, deps) {
  let raw;
  try { raw = await deps.fs.readFile(file, 'utf8'); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const data = JSON.parse(raw);
    return isPlainObject(data) && data.v === 1 ? data : null;
  } catch { return null; }
}

async function tryOpenLock(lockFile, deps) {
  const fh = await deps.fs.open(lockFile, 'wx');
  await fh.close().catch(() => {});
}

async function acquireForegroundLock(lockFile, nowMs, deps) {
  try { await tryOpenLock(lockFile, deps); return true; } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    try {
      const st = await deps.fs.stat(lockFile);
      if (nowMs - st.mtimeMs > STALE_LOCK_MS) await deps.fs.unlink(lockFile).catch(() => {});
    } catch {}
    return false;
  }
}

async function acquireChildLock(lockFile, deps) {
  const start = deps.now().getTime();
  for (;;) {
    try { await tryOpenLock(lockFile, deps); return true; } catch (err) {
      if (err?.code !== 'EEXIST' || deps.now().getTime() - start >= CHILD_LOCK_WAIT_MS) return false;
      await deps.sleep(CHILD_LOCK_STEP_MS);
    }
  }
}

function parseLsRemote(stdout, refPattern) {
  let tipSha = null;
  const direct = new Map(), peeled = new Map();
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const sha = line.slice(0, tab).trim().toLowerCase(), refName = line.slice(tab + 1).trim();
    if (!HEX_40_RE.test(sha)) continue;
    if (refName === refPattern) tipSha = sha;
    else if (refName.startsWith('refs/tags/')) {
      const raw = refName.slice(10), isPeeled = raw.endsWith('^{}'), tag = isPeeled ? raw.slice(0, -3) : raw;
      if (parseVTag(tag)) (isPeeled ? peeled : direct).set(tag, sha);
    }
  }
  if (!tipSha) return { latest: null, latestVersion: null };
  let bestTag = null, bestVer = null;
  for (const tag of new Set([...direct.keys(), ...peeled.keys()])) {
    if ((peeled.get(tag) ?? direct.get(tag)) !== tipSha) continue;
    const ver = parseVTag(tag);
    if (!bestVer || cmpSemver(ver, bestVer) > 0) { bestVer = ver; bestTag = tag; }
  }
  return { latest: tipSha, latestVersion: bestTag };
}

const formatNotice = (latestNoV, version, marketplace) => `update available: workstream-router ${latestNoV} (installed ${version}). `
  + `Run "droid plugin marketplace update ${marketplace}", `
  + `then "droid plugin update workstream-router@${marketplace}", then restart active sessions.`;

export async function maybeUpdateNotice(stateDir, deps) {
  const uc = deps.updateCheck;
  if (!uc || isDisabled(deps.env, deps.platform)) return null;
  let source;
  try { source = await resolveSource(stateDir, deps, uc); } catch { return null; }
  if (!source) return null;
  const pm = pathMod(deps.platform);
  const updateFile = pm.join(stateDir, `update-check.${source.marketplace}.json`);
  const lockFile = pm.join(stateDir, `update-check.${source.marketplace}.lock`);
  const nowMs = deps.now().getTime(), nowIso = new Date(nowMs).toISOString();
  let acquired = false, wantClaim = false, notice = null;
  try {
    if (!(await acquireForegroundLock(lockFile, nowMs, deps))) return null;
    acquired = true;
    const rec = await readRecord(updateFile, deps);
    const same = Boolean(rec && rec.marketplace === source.marketplace && rec.repo === source.repo && rec.ref === source.ref);
    wantClaim = !rec || isDue(rec.claimedAt, nowMs);
    const inst = parseSemver(uc.version), latestVer = same ? parseVTag(rec.latestVersion) : null;
    const wantNotice = Boolean(inst && latestVer && cmpSemver(latestVer, inst) > 0 && isDue(rec.shownAt, nowMs));
    if (wantClaim || wantNotice) {
      await writeAuxiliaryJsonAtomic(updateFile, {
        v: 1, marketplace: source.marketplace, repo: source.repo, ref: source.ref,
        claimedAt: wantClaim ? nowIso : (rec?.claimedAt ?? null),
        checkedAt: same ? (rec.checkedAt ?? null) : null,
        latest: same ? (rec.latest ?? null) : null,
        latestVersion: same ? (rec.latestVersion ?? null) : null,
        shownAt: wantNotice ? nowIso : (typeof rec?.shownAt === 'string' ? rec.shownAt : null),
      }, deps, { retryRename: false });
      if (wantNotice) notice = formatNotice(rec.latestVersion.slice(1), uc.version, source.marketplace);
    }
  } catch {
    if (acquired) await deps.fs.unlink(lockFile).catch(() => {});
    return null;
  }
  try { await deps.fs.unlink(lockFile); } catch { return null; }
  if (wantClaim) {
    try {
      const child = uc.spawn(process.execPath, [uc.wsrPath, 'update-check'], {
        detached: true, stdio: 'ignore', windowsHide: true, env: stripApiKey(deps.env),
      });
      child?.on?.('error', () => {});
      child?.unref?.();
    } catch {}
  }
  return notice;
}

export async function runUpdateCheck(argv, deps) {
  const uc = deps.updateCheck;
  let stateDir, source;
  try {
    stateDir = resolveStateDir(argv, deps);
    await assertCurrentFormat(stateDir, deps);
    if (!uc || isDisabled(deps.env, deps.platform)) return 0;
    if (!(await checkStateDir(stateDir, deps))) return 0;
    source = await resolveSource(stateDir, deps, uc);
  } catch (err) {
    if (err instanceof StateError && (err.code === 'OUTDATED_FORMAT' || err.code === 'FORMATVERSION')) return err.exitCode;
    return 0;
  }
  if (!source) return 0;
  const refPattern = source.ref ? `refs/heads/${source.ref}` : 'HEAD';
  let latest = null, latestVersion = null;
  try {
    const { stdout } = await deps.execFile(
      'git', ['-c', 'credential.interactive=false', 'ls-remote', '--', `https://github.com/${source.repo}.git`, refPattern, 'refs/tags/v*'],
      { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true, env: { ...stripApiKey(deps.env), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } },
    );
    ({ latest, latestVersion } = parseLsRemote(stdout, refPattern));
  } catch {}
  const pm = pathMod(deps.platform);
  const updateFile = pm.join(stateDir, `update-check.${source.marketplace}.json`);
  const lockFile = pm.join(stateDir, `update-check.${source.marketplace}.lock`);
  let acquired = false;
  try {
    if (!(await acquireChildLock(lockFile, deps))) return 0;
    acquired = true;
    const rec = await readRecord(updateFile, deps);
    if (rec && (rec.marketplace !== source.marketplace || rec.repo !== source.repo || rec.ref !== source.ref)) return 0;
    await writeAuxiliaryJsonAtomic(updateFile, {
      v: 1, marketplace: source.marketplace, repo: source.repo, ref: source.ref,
      claimedAt: rec?.claimedAt ?? null, checkedAt: deps.now().toISOString(),
      latest, latestVersion, shownAt: rec?.shownAt ?? null,
    }, deps);
  } catch {} finally {
    if (acquired) await deps.fs.unlink(lockFile).catch(() => {});
  }
  return 0;
}
