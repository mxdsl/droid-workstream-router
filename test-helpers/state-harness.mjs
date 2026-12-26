import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME,
} from '../workstream-router/bin/state.mjs';
import { buildMessage, pathMod } from '../workstream-router/bin/delivery.mjs';
import { assertStateInTemp, isInsideDir, normPath } from './state-paths.mjs';
import { readJson, writeJson } from './json-files.mjs';
import { fsPathArgs, isFsWrite } from './fs-writes.mjs';
import { makeMutationRecordingFs } from './recording-fs.mjs';
import { makeFakeFetch, makeSessionRoutes, msgsPath, sessPath, uid } from './session-api.mjs';

export {
  assertStateInTemp, isInsideDir, makeSessionRoutes, msgsPath, normPath, readJson, sessPath, uid, writeJson,
};

export const IS_WIN = process.platform === 'win32';
export const DROID_DIR = '.' + 'factory';
export const FAKE_KEY = 'test-key-not-real';
export const COMP_MAIN = 'comp-main';
export const T0 = Date.parse('2026-06-01T12:00:00.000Z');
export const MIN = 60 * 1000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const CASE_MS = 25000;
export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '',
].join('\n');

export function canonicalizeSync(p) {
  const s = String(p);
  try {
    return typeof fs.realpathSync?.native === 'function' ? fs.realpathSync.native(s) : fs.realpathSync(s);
  } catch {
    try { return fs.realpathSync(s); } catch { return path.resolve(s); }
  }
}

export function canonicalPath(p) {
  const resolved = path.resolve(String(p));
  const rest = [];
  let cur = resolved;
  for (;;) {
    try {
      const real = typeof fs.realpathSync?.native === 'function'
        ? fs.realpathSync.native(cur)
        : fs.realpathSync(cur);
      const joined = rest.length ? path.join(real, ...rest.reverse()) : real;
      return IS_WIN ? joined.toLowerCase() : joined;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return IS_WIN ? resolved.toLowerCase() : resolved;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function sameCanonicalPath(a, b) {
  return canonicalPath(a) === canonicalPath(b);
}

export function isInsideCanonicalDir(target, dir) {
  const t = canonicalPath(target);
  const d = canonicalPath(dir);
  return t === d || t.startsWith(d + path.sep);
}

export function stateDirWriteCalls(fsCalls, stateDir) {
  const hits = [];
  for (const [name, ...args] of fsCalls) {
    if (!isFsWrite(name, args)) continue;
    for (const p of fsPathArgs(name, args)) {
      if (p === undefined || p === null) continue;
      const s = String(p);
      if (isInsideDir(s, stateDir) || isInsideCanonicalDir(s, stateDir)) {
        hits.push(`${name}(${s})`);
        break;
      }
    }
  }
  return hits;
}

export async function withTempHome(prefix, fn) {
  const rawRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const root = canonicalizeSync(rawRoot);
  const home = path.join(root, 'home');
  const workDir = path.join(root, 'work');
  const outsideDir = path.join(root, 'outside');
  await Promise.all([
    fsp.mkdir(home, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
    fsp.mkdir(outsideDir, { recursive: true }),
  ]);
  const stateDir = pathMod(process.platform).join(home, STATE_DIR_NAME);
  const messagesDir = pathMod(process.platform).join(stateDir, 'messages');
  try {
    return await fn({ root, home, workDir, outsideDir, stateDir, messagesDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export async function withLinkedParentTempHome(prefix, fn) {
  const rawOuter = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const outer = canonicalizeSync(rawOuter);
  const realBase = path.join(outer, 'real-base');
  const linkBase = path.join(outer, 'link-base');
  const realHome = path.join(realBase, 'home');
  const linkedHome = path.join(linkBase, 'home');
  const workDir = path.join(realBase, 'work');
  const outsideDir = path.join(realBase, 'outside');
  await Promise.all([
    fsp.mkdir(realHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
    fsp.mkdir(outsideDir, { recursive: true }),
  ]);
  await createDirLink(realBase, linkBase);
  const stateDir = pathMod(process.platform).join(linkedHome, STATE_DIR_NAME);
  const realStateDir = pathMod(process.platform).join(realHome, STATE_DIR_NAME);
  const messagesDir = pathMod(process.platform).join(stateDir, 'messages');
  const realMessagesDir = pathMod(process.platform).join(realStateDir, 'messages');
  try {
    return await fn({
      outer,
      realBase,
      linkBase,
      home: linkedHome,
      realHome,
      workDir,
      outsideDir,
      stateDir,
      realStateDir,
      messagesDir,
      realMessagesDir,
    });
  } finally {
    await fsp.rm(linkBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
    await fsp.rm(outer, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export function exists(filePath) {
  return fs.existsSync(filePath);
}

export async function setMtime(filePath, ms) {
  const sec = ms / 1000;
  await fsp.utimes(filePath, sec, sec);
}

export async function snapshotDir(rootDir) {
  if (!fs.existsSync(rootDir)) return { exists: false, entries: [] };
  const entries = [];
  const walk = async (cur, relBase) => {
    const items = await fsp.readdir(cur, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of items) {
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        const target = await fsp.readlink(full).catch(() => '');
        entries.push({ rel, kind: 'symlink', target });
      } else if (ent.isDirectory()) {
        entries.push({ rel, kind: 'dir' });
        await walk(full, rel);
      } else {
        const buf = await fsp.readFile(full);
        const sha256 = createHash('sha256').update(buf).digest('hex');
        entries.push({ rel, kind: 'file', size: buf.length, sha256 });
      }
    }
  };
  await walk(rootDir, '');
  return { exists: true, entries };
}

export function makeEnv(homeDir, {
  routes = {},
  env = {},
  platform = process.platform,
  clock,
  uuidStart = 100,
  fsOverrides = {},
  updateCheck = null,
  execFile = null,
  readStdin = null,
  withFakeDroid = false,
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedFs = withFakeDroid
    ? {
      stat: async (orig, p, ...r) => (p === defaultProg ? { isFile: () => true } : orig(p, ...r)),
      access: async (orig, p, ...r) => (p === defaultProg ? undefined : orig(p, ...r)),
      ...fsOverrides,
    }
    : fsOverrides;
  const recFs = makeMutationRecordingFs(mergedFs);
  const recFetch = makeFakeFetch(routes);
  const out = [];
  const err = [];
  const execFileCalls = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;

  const execFileWrapper = async (cmd, args, opts) => {
    execFileCalls.push({ cmd, args, opts });
    if (execFile) return execFile(cmd, args, opts);
    if (withFakeDroid) return { stdout: HELP_MODELS, stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const mergedEnv = {
    FACTORY_API_KEY: FAKE_KEY,
    FACTORY_SESSION_ID: uid(1),
    ...(withFakeDroid ? { PATH: defaultBin } : {}),
    ...env,
  };

  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform,
    env: mergedEnv,
    fetch: recFetch.fetch,
    execFile: execFileWrapper,
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(updateCheck ? { updateCheck } : {}),
    ...(readStdin ? { readStdin } : {}),
  };

  return {
    deps,
    out,
    err,
    clock: clk,
    stateDir,
    messagesDir: pathMod(platform).join(stateDir, 'messages'),
    fsCalls: recFs.all,
    calls: recFetch.calls,
    execFileCalls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
  };
}

export async function setupUpdateCheckFixture(homeDir, stateDir, {
  marketplace = 'test-mp',
  repo = 'example-org/example-router',
  claimedAt = new Date(T0 - 2 * DAY).toISOString(),
  latestVersion = 'v9.9.9',
} = {}) {
  const pm = pathMod(process.platform);
  const kmFile = pm.join(homeDir, DROID_DIR, 'plugins', 'known_marketplaces', `${marketplace}.json`);
  await writeJson(kmFile, {
    name: marketplace,
    entry: { source: { source: 'github', repo } },
  });
  const updateFile = pm.join(stateDir, `update-check.${marketplace}.json`);
  await writeJson(updateFile, {
    v: 1,
    marketplace,
    repo,
    ref: null,
    claimedAt,
    checkedAt: claimedAt,
    latest: 'a'.repeat(40),
    latestVersion,
    shownAt: claimedAt,
  });
  const spawnCalls = [];
  const updateCheck = {
    spawn: (...args) => {
      spawnCalls.push(args);
      return { on: () => {}, unref: () => {} };
    },
    wsrPath: pm.join(homeDir, 'fake', 'wsr.mjs'),
    pluginRoot: pm.join(homeDir, 'cache', `${marketplace}-0123456789ab`, 'workstream-router', 'abcdef1'),
    version: CODE_VERSION,
  };
  return { updateCheck, spawnCalls, updateFile };
}

export async function writeFormat(stateDir, version = FORMAT_VERSION, {
  stateDirId = uid(900),
  omitCodeVersion = false,
  omitStateDirId = false,
  extra = {},
} = {}) {
  const obj = {
    ...(version !== undefined ? { formatVersion: version } : {}),
    ...(!omitStateDirId ? { stateDirId } : {}),
    ...(!omitCodeVersion && CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
    ...extra,
  };
  await writeJson(path.join(stateDir, 'format.json'), obj);
  return obj;
}

export function makeOutboxEntry({
  eventId = uid(500),
  typ = 'MSG',
  kind = 'free',
  projectId,
  hasProjectId = projectId !== undefined,
  from = '-',
  roleId = '-',
  targetId = uid(2),
  targetName = 'Target',
  text = 'outbox payload',
  createdAt = new Date(T0 - 30 * MIN).toISOString(),
  firstAttemptAt = new Date(T0 - 30 * MIN).toISOString(),
  deadlineAt = new Date(T0 + 30 * MIN).toISOString(),
  attempts = [{ k: 1, at: new Date(T0 - 30 * MIN).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
  state = 'OPEN',
  endState = null,
  reportPending,
  formatVersion = FORMAT_VERSION,
} = {}) {
  const hdrProjectId = typeof projectId === 'string' && projectId ? projectId : '-';
  const { header, body } = buildMessage({
    typ,
    eventId,
    projectId: hdrProjectId,
    from,
    target: targetId,
    roleId,
    name: 'Sender',
    text,
  });
  return {
    formatVersion,
    eventId,
    typ,
    kind,
    ...(hasProjectId ? { projectId } : {}),
    target: { sessionId: targetId, name: targetName },
    header,
    body,
    createdAt,
    firstAttemptAt,
    deadlineAt,
    attempts,
    state,
    endState,
    ...(reportPending !== undefined ? { reportPending } : {}),
    log: [],
  };
}

export async function writeOutboxEntry(stateDir, opts) {
  const ev = makeOutboxEntry(opts);
  const filePath = path.join(stateDir, 'outbox', `${ev.eventId}.json`);
  await writeJson(filePath, ev);
  return { ev, filePath };
}

export function makeD1Record(overrides = {}) {
  return {
    task: 'Complete the assigned workstream task',
    status: 'Initial phase finished; ready for next phase.',
    work_state_ref: 'branch:work/seam-handoff',
    evidence_ref: 'check:ok-101',
    next_step: 'Run final verification and report',
    ...overrides,
  };
}

export function makeMainD1Record(overrides = {}) {
  return {
    ...makeD1Record(),
    project_rules: 'Follow repository guidelines in AGENTS.md',
    user_questions: 'none',
    approvals: 'none',
    ...overrides,
  };
}

export async function createActiveProjectWithSeat({
  stateDir,
  mainId = uid(1),
  childId = uid(2),
  projId = uid(10),
  mainRoleId = uid(11),
  seatRoleId = uid(12),
  seatName = 'Worker',
  hostComputerId = COMP_MAIN,
  passcode = 'handoff-kw-1',
  withAnfrage = true,
  questions = [],
  handoffs = [],
  slotEvents = [],
  mainModel = 'model-orch',
  seatAgentModel = null,
  formatVersion = FORMAT_VERSION,
  omitCodeVersion = false,
} = {}) {
  const stateDirId = uid(900);
  await writeFormat(stateDir, formatVersion, { stateDirId, omitCodeVersion });
  await writeJson(path.join(stateDir, 'config.json'), { formatVersion, hostComputerId });
  const proj = {
    formatVersion,
    projectId: projId,
    name: 'DemoProj',
    status: 'ACTIVE',
    stateHost: hostComputerId,
    stateDirId,
    main: {
      roleId: mainRoleId,
      sessionId: mainId,
      ...(mainModel ? { models: { orchestrator: mainModel } } : {}),
    },
    slots: [{
      roleId: seatRoleId,
      name: seatName,
      source: { kind: 'existing', id: childId },
      sessionId: childId,
      hostComputerId,
      models: { orchestrator: 'model-orch', agent: seatAgentModel },
      state: 'ACTIVE',
      workText: 'Primary task',
      handoffSeq: 0,
      ...(withAnfrage ? {
        request: {
          passcode,
          from: childId,
          eventId: uid(400),
          at: new Date(T0 - 5 * MIN).toISOString(),
          beforeStart: [],
          openAtStart: [],
        },
      } : {}),
      events: slotEvents,
    }],
    questions,
    handoffs,
    ledger: {},
  };
  const projFile = path.join(stateDir, 'projects', `${projId}.json`);
  await writeJson(projFile, proj);
  return { proj, projFile, projId, mainId, childId, mainRoleId, seatRoleId, seatName, passcode };
}

export async function createDirLink(target, linkPath) {
  await fsp.mkdir(path.dirname(linkPath), { recursive: true });
  await fsp.symlink(target, linkPath, IS_WIN ? 'junction' : 'dir');
}

export async function tryCreateFileLink(target, linkPath) {
  await fsp.mkdir(path.dirname(linkPath), { recursive: true });
  try {
    await fsp.symlink(target, linkPath, 'file');
    return { ok: true, reason: null };
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ENOTSUP')) {
      return { ok: false, reason: `account cannot create file symlinks (${err.code})` };
    }
    throw err;
  }
}
