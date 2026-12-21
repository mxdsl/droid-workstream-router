import { constants as fsConstants } from 'node:fs';
import { RestError } from './rest.mjs';
import {
  FORMAT_VERSION, STATE_DIR_NAME, StateError, checkStateDir, isProjectLocked, pathMod,
  readJsonOrNull, readProjectRecord, scanProjectRecords, withState, writeJsonAtomic,
} from './state.mjs';
import { buildMessage, extractMessages, msgText } from './delivery.mjs';

export const CHECK_TEXT = 'Model check. Reply with one short line; no other action.';
export const POLL_INTERVAL_MS = 15000;
export const POLL_SCHEDULE_MS = [1000, 2000, 4000, 8000, 15000];
export const POLL_LIMIT_MS = 300000;
export const MODEL_CACHE_FILE = 'model-cache.json';
const MODEL_CACHE_VERSION = 1;
const MAX_PAGES = 4;
const WIN_ABS_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+\\[^\\/]+)/;
const depsCache = new WeakMap();

function getMemo(deps) {
  if (!deps || (typeof deps !== 'object' && typeof deps !== 'function')) return null;
  let memo = depsCache.get(deps);
  if (!memo) {
    memo = { programs: new Map(), catalogs: new Map(), probes: new Map(), pendingCache: null };
    depsCache.set(deps, memo);
  }
  return memo;
}

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);

const hasFiniteMeta = (info) => Boolean(info && Number.isFinite(info.mtimeMs) && Number.isFinite(info.size));

function getRawPath(deps) {
  const win = deps.platform === 'win32';
  const env = deps.env && typeof deps.env === 'object' ? deps.env : null;
  const key = !env ? undefined : win
    ? Object.keys(env).find((k) => /^path$/i.test(k))
    : (Object.prototype.hasOwnProperty.call(env, 'PATH') ? 'PATH' : undefined);
  return key !== undefined ? env[key] : undefined;
}

async function findProgramInfo(deps) {
  const raw = getRawPath(deps);
  if (typeof raw !== 'string' || !raw) return null;
  const memo = getMemo(deps);
  const cacheKey = `${String(deps.platform ?? '')}\0${raw}`;
  if (memo?.programs.has(cacheKey)) return memo.programs.get(cacheKey);
  const win = deps.platform === 'win32';
  const pm = pathMod(deps.platform), name = win ? 'droid.exe' : 'droid';
  let found = null;
  for (const entry of raw.split(win ? ';' : ':')) {
    if (!(win ? WIN_ABS_RE.test(entry) : entry.startsWith('/'))) continue;
    const candidate = pm.join(entry, name);
    try {
      const st = await deps.fs.stat(candidate);
      if (!st?.isFile?.()) continue;
      if (!win) await deps.fs.access(candidate, fsConstants.X_OK);
      found = {
        path: candidate,
        mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : null,
        size: Number.isFinite(st.size) ? st.size : null,
      };
      break;
    } catch {}
  }
  if (memo) memo.programs.set(cacheKey, found);
  return found;
}

async function statSettingsMeta(settingsPath, deps) {
  try {
    const st = await deps.fs.stat(settingsPath);
    if (!st?.isFile?.()) return { cacheable: false };
    if (!Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size)) return { cacheable: false };
    return { cacheable: true, exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch (e) {
    if (e?.code === 'ENOENT') return { cacheable: true, exists: false, mtimeMs: null, size: null };
    return { cacheable: false };
  }
}

async function stateDirExistsSafe(dir, deps) {
  if (typeof deps?.fs?.lstat !== 'function') return false;
  try {
    return await checkStateDir(dir, deps);
  } catch {
    return false;
  }
}

function matchDiskCache(data, prog, settingsMeta) {
  if (!isPlainObject(data) || data.version !== MODEL_CACHE_VERSION) return null;
  const bin = data.binary, set = data.settings;
  if (!isPlainObject(bin) || !isPlainObject(set)) return null;
  if (bin.path !== prog.path || bin.mtimeMs !== prog.mtimeMs || bin.size !== prog.size) return null;
  if (set.exists !== settingsMeta.exists) return null;
  if (settingsMeta.exists) {
    if (set.mtimeMs !== settingsMeta.mtimeMs || set.size !== settingsMeta.size) return null;
  } else if (set.mtimeMs !== null || set.size !== null) {
    return null;
  }
  if (!isStringArray(data.available) || data.available.length === 0) return null;
  if (!isStringArray(data.custom) || !isStringArray(data.settingsIds)) return null;
  return {
    available: data.available,
    custom: data.custom,
    settingsIds: data.settingsIds,
    known: new Set([...data.available, ...data.custom, ...data.settingsIds]),
  };
}

async function readDiskCache(cachePath, prog, settingsMeta, deps) {
  let raw;
  try { raw = await deps.fs.readFile(cachePath, 'utf8'); } catch { return null; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  return matchDiskCache(parsed, prog, settingsMeta);
}

export async function flushModelCache(dir, deps) {
  const memo = getMemo(deps);
  if (!memo?.pendingCache) return false;
  const payload = memo.pendingCache;
  memo.pendingCache = null;
  if (!(await stateDirExistsSafe(dir, deps))) return false;
  const cachePath = pathMod(deps.platform).join(dir, MODEL_CACHE_FILE);
  try {
    return await writeJsonAtomic(cachePath, payload, deps, { ifExists: true, stateDir: dir });
  } catch {
    return false;
  }
}

export class ModelError extends Error {
  constructor(code, exitCode, message) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function parseHelpSections(text) {
  const available = [], custom = [];
  let section = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) { section = null; continue; }
    if (trimmed === 'Available Models:') { section = available; continue; }
    if (trimmed === 'Custom Models:') { section = custom; continue; }
    if (!section) continue;
    if (!/^\s/.test(line)) { section = null; continue; }
    const id = trimmed.split(/\s+/)[0];
    if (id) section.push(id);
  }
  return { available, custom };
}

export function parseHelpModels(text) {
  const { available, custom } = parseHelpSections(text);
  return [...available, ...custom];
}

export function customModelIds(settings) {
  const list = settings && typeof settings === 'object' ? settings.customModels : null;
  if (!Array.isArray(list)) return [];
  const ids = [];
  for (const entry of list) {
    if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0) ids.push(entry.id);
  }
  return ids;
}

export async function findProgram(deps) {
  return (await findProgramInfo(deps))?.path ?? null;
}

async function loadModelCatalog(prog, deps, memo) {
  const pm = pathMod(deps.platform);
  let home = null;
  try {
    const h = deps.os.userInfo()?.homedir;
    if (typeof h === 'string' && h) home = h;
  } catch {}
  const catalogKey = home !== null ? `${String(deps.platform ?? '')}\0${prog.path}\0${home}` : null;
  if (catalogKey !== null && memo?.catalogs.has(catalogKey)) {
    return memo.catalogs.get(catalogKey);
  }

  let settingsMeta = null;
  if (home !== null && hasFiniteMeta(prog)) {
    const stateDir = pm.join(home, STATE_DIR_NAME);
    if (await stateDirExistsSafe(stateDir, deps)) {
      const settingsPath = pm.join(home, '.' + 'factory', 'settings.json');
      settingsMeta = await statSettingsMeta(settingsPath, deps);
      if (settingsMeta.cacheable) {
        let cached = await readDiskCache(pm.join(stateDir, MODEL_CACHE_FILE), prog, settingsMeta, deps);
        if (cached && settingsMeta.exists) {
          try {
            const raw = await deps.fs.readFile(settingsPath, 'utf8');
            JSON.parse(raw);
          } catch {
            cached = null;
          }
        }
        if (cached) {
          if (memo) memo.catalogs.set(catalogKey, cached);
          return cached;
        }
      }
    }
  }

  let stdout = '';
  try {
    const res = await deps.execFile(prog.path, ['exec', '--help'], { timeout: 30000, windowsHide: true, maxBuffer: 4194304 });
    if (typeof res?.stdout === 'string') stdout = res.stdout;
  } catch {
    throw new ModelError('MODELS_UNREADABLE', 1, 'Cannot read the model list from droid exec --help');
  }
  const { available, custom } = parseHelpSections(stdout);
  if (!available.length) {
    throw new ModelError('MODELS_UNREADABLE', 1, 'Cannot read the model list from droid exec --help');
  }
  if (home === null) {
    throw new ModelError('SETTINGS_UNREADABLE', 1, 'Cannot read the settings file');
  }
  const settingsPath = pm.join(home, '.' + 'factory', 'settings.json');
  let raw = null;
  try { raw = await deps.fs.readFile(settingsPath, 'utf8'); } catch (e) {
    if (e?.code !== 'ENOENT') throw new ModelError('SETTINGS_UNREADABLE', 1, 'Cannot read the settings file');
  }
  let settingsIds = [];
  if (raw !== null) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      throw new ModelError('SETTINGS_UNREADABLE', 1, 'Cannot read the settings file');
    }
    settingsIds = customModelIds(parsed);
  }
  const catalog = {
    available,
    custom,
    settingsIds,
    known: new Set([...available, ...custom, ...settingsIds]),
  };
  if (memo) {
    memo.catalogs.set(catalogKey, catalog);
    if (hasFiniteMeta(prog) && settingsMeta?.cacheable && settingsMeta.exists === (raw !== null)) {
      memo.pendingCache = {
        version: MODEL_CACHE_VERSION,
        binary: { path: prog.path, mtimeMs: prog.mtimeMs, size: prog.size },
        settings: { exists: settingsMeta.exists, mtimeMs: settingsMeta.mtimeMs, size: settingsMeta.size },
        available,
        custom,
        settingsIds,
      };
    }
  }
  return catalog;
}

export async function resolveModel(input, deps) {
  const prog = await findProgramInfo(deps);
  if (!prog) throw new ModelError('MODELS_UNREADABLE', 1, 'Cannot read the model list from droid exec --help');
  const memo = getMemo(deps);
  const { known } = await loadModelCatalog(prog, deps, memo);
  if (typeof input === 'string' && known.has(input)) return input;
  if (typeof input !== 'string' || !input || /\s/.test(input) || input.startsWith('-')) {
    throw new ModelError('UNKNOWN_MODEL', 2, 'Unknown model id');
  }
  const probeKey = `${prog.path}\0${input}`;
  if (memo?.probes.get(probeKey) === true) return input;
  const combineOut = (x) => `${typeof x?.stdout === 'string' ? x.stdout : ''}\n${typeof x?.stderr === 'string' ? x.stderr : ''}`;
  try {
    const res = await deps.execFile(prog.path, ['exec', '-m', input], { timeout: 30000, windowsHide: true, maxBuffer: 4194304 });
    if (combineOut(res).includes('Invalid model:')) {
      throw new ModelError('UNKNOWN_MODEL', 2, 'Unknown model id');
    }
    if (memo) memo.probes.set(probeKey, true);
    return input;
  } catch (err) {
    if (err instanceof ModelError) throw err;
    const output = combineOut(err);
    if (output.includes('Invalid model:')) {
      throw new ModelError('UNKNOWN_MODEL', 2, 'Unknown model id');
    }
    if (err?.code === 1 && !err?.killed && /No prompt received/i.test(output)) {
      if (memo) memo.probes.set(probeKey, true);
      return input;
    }
    throw new ModelError('MODELS_UNREADABLE', 1, 'Cannot verify the model id with droid exec');
  }
}

export const restCause = (prefix, err) => (err.code === 'HTTP' ? `${prefix}_HTTP_${err.status}` : `${prefix}_${err.code}`);
const isCheckMsg = (m, header) => m?.role === 'user'
  && Number.isSafeInteger(m.seq)
  && msgText(m).split('\n').some((l) => l.replace(/\r$/, '') === header);

// One pass over the target's history: the first answer after the CHECK decides. null means the
// CHECK or its answer is not visible yet.
export async function readCheckAnswer(rest, sessionId, header, model, { limitMs = Infinity, now = () => new Date(), stop = () => false, state = null } = {}) {
  const cachedSeq = Number.isSafeInteger(state?.checkSeq) ? state.checkSeq : null;
  const collected = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (now().getTime() >= limitMs) return { ok: false, cause: 'NO_RESPONSE' };
    if (page > 0 && (await stop())) return null;
    let data;
    try { ({ data } = await rest.getMessages(sessionId, cursor === null ? { limit: 50 } : { limit: 50, cursor })); } catch (err) {
      if (err instanceof RestError) return { ok: false, cause: restCause('HISTORY', err) };
      throw err;
    }
    const list = extractMessages(data);
    if (Array.isArray(list)) {
      collected.push(...list);
      if (cachedSeq !== null) {
        if (list.some((m) => Number.isSafeInteger(m?.seq) && m.seq <= cachedSeq)) break;
      } else if (list.some((m) => isCheckMsg(m, header))) {
        break;
      }
    }
    const pag = data && typeof data === 'object' ? data.pagination : null;
    if (pag?.hasMore !== true || typeof pag.nextCursor !== 'string' || !pag.nextCursor) break;
    cursor = pag.nextCursor;
  }
  let checkSeq = cachedSeq;
  if (checkSeq === null) {
    for (const m of collected) {
      if (isCheckMsg(m, header) && (checkSeq === null || m.seq < checkSeq)) checkSeq = m.seq;
    }
    if (checkSeq === null) return null;
    if (state && typeof state === 'object') state.checkSeq = checkSeq;
  }
  let answer = null;
  for (const m of collected) {
    if (m?.role === 'assistant' && Number.isSafeInteger(m.seq) && m.seq > checkSeq && (answer === null || m.seq < answer.seq)) answer = m;
  }
  if (answer === null) return null;
  const got = answer.modelId;
  if (typeof got !== 'string' || !got) return { ok: false, cause: 'UNREADABLE' };
  if (got !== model) return { ok: false, cause: 'MISMATCH' };
  return { ok: true, modelId: got };
}

export const buildCheck = ({ sessionId, from = '-', projectId = '-', roleId = '-', name = '-' }, deps) =>
  buildMessage({ typ: 'CHECK', eventId: deps.randomUUID(), projectId, from, target: sessionId, roleId, name, text: CHECK_TEXT });

const INACTIVE_MODEL_SEATS = new Set(['RELEASED', 'DISCARDED']);
const eqId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

async function findTargetProjectIds(dir, sessionId, deps) {
  const projects = await scanProjectRecords(dir, deps);
  const ids = [];
  for (const p of projects) {
    if ((p.slots ?? []).some((s) => eqId(s.sessionId, sessionId) && !INACTIVE_MODEL_SEATS.has(s.state))) {
      ids.push(p.projectId);
    }
  }
  return ids;
}

async function assertRelevantUnlocked(dir, relevantPids, sessionId, deps, { rescan = false } = {}) {
  if (rescan) {
    for (const pid of await findTargetProjectIds(dir, sessionId, deps)) relevantPids.add(pid);
  }
  for (const pid of relevantPids) {
    const p = await readProjectRecord(dir, pid, deps);
    if (isProjectLocked(p)) throw new StateError('CLOSING', 7, 'Project is closing');
  }
}

export async function prepareModelSet(ctx) {
  const relevantPids = new Set(await findTargetProjectIds(ctx.dir, ctx.opts.sessionId, ctx.deps));
  await assertRelevantUnlocked(ctx.dir, relevantPids, ctx.opts.sessionId, ctx.deps);
  ctx.rest.preflight();
  return { relevantPids };
}

export async function verifyModel({
  rest, sessionId, model, from = '-', projectId = '-', roleId = '-', name = '-',
  runPatch = (fn) => fn(), runCheck = (fn) => fn(), stop = () => false,
}, deps) {
  try { await runPatch(() => rest.setModel(sessionId, model)); } catch (err) {
    if (err instanceof RestError) return { ok: false, cause: restCause('PATCH', err) };
    throw err;
  }
  const msg = buildCheck({ sessionId, from, projectId, roleId, name }, deps);
  try { await runCheck(() => rest.send(sessionId, msg.body)); } catch (err) {
    if (err instanceof RestError) return { ok: false, cause: restCause('CHECK', err) };
    throw err;
  }
  const schedule = Array.isArray(deps.pollScheduleMs) && deps.pollScheduleMs.length > 0
    ? deps.pollScheduleMs
    : POLL_SCHEDULE_MS;
  const t0 = deps.now().getTime(), limit = t0 + POLL_LIMIT_MS;
  const pollState = { checkSeq: null };
  let idx = 0;
  let nextAt = t0 + schedule[0];
  while (nextAt < limit) {
    if (await stop()) return { ok: false, cause: 'STOPPED' };
    const wait = nextAt - deps.now().getTime();
    if (wait > 0) await deps.sleep(wait);
    if (await stop()) return { ok: false, cause: 'STOPPED' };
    const res = await readCheckAnswer(rest, sessionId, msg.header, model, { limitMs: limit, now: deps.now, stop, state: pollState });
    if (res) return res;
    if (await stop()) return { ok: false, cause: 'STOPPED' };
    const nowMs = deps.now().getTime();
    do {
      idx += 1;
      nextAt += schedule[Math.min(idx, schedule.length - 1)];
    } while (nextAt < nowMs && nextAt < limit);
  }
  return { ok: false, cause: 'NO_RESPONSE' };
}

export async function runModelSet(ctx, { sessionId, model, from = '-', ownSession = false }) {
  const { argv, dir, rest, deps } = ctx;
  const relevantPids = new Set(ctx.modelSet?.relevantPids ?? []);
  const runPatch = relevantPids.size > 0
    ? (send) => withState(argv, deps, async ({ dir: sdir }) => {
      await assertRelevantUnlocked(sdir, relevantPids, sessionId, deps, { rescan: true });
      return send();
    }, { ifExists: true, onAbsent: send })
    : (send) => send();
  if (ownSession) {
    try {
      await runPatch(() => rest.setModel(sessionId, model));
      return { ok: true, modelId: model };
    } catch (err) {
      if (err instanceof RestError) return { ok: false, cause: restCause('PATCH', err) };
      throw err;
    }
  }
  const runCheck = async (send) => {
    if (!(await checkStateDir(dir, deps))) return send();
    return withState(argv, deps, async ({ dir: sdir }) => {
      await assertRelevantUnlocked(sdir, relevantPids, sessionId, deps, { rescan: true });
      return send();
    }, { ifExists: true, onAbsent: send });
  };
  return verifyModel({
    rest, sessionId, model, from, projectId: '-', roleId: '-', name: '-',
    runPatch, runCheck,
  }, deps);
}
