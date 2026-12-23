import { RestError, UNSAFE_CHAR_RE, redact } from './rest.mjs';
import {
  FORMAT_VERSION, StateError, UsageError, configPath, isProjectLocked,
  pathMod, projectPath, readConfigRecord, readProjectRecord, scanProjectRecords,
  scanSessionRecords, updateJson, withState, writeJsonAtomic, writeUninstallMark,
} from './state.mjs';
import {
  DEADLINE_MS, UUID_RE, buildMessage, exitOf, normalizeText, parseHeader, runAttempt,
} from './delivery.mjs';
import { findActiveMainProject, liveHandoff, readSession } from './receive.mjs';
import { findProgram } from './models.mjs';

export { isProjectLocked };

export const HOME_PAGE_LIMIT = 50;
export const SHOW_PAGE_LIMIT = 100;
export const MAX_HOME_PAGES = 10;
export const MAX_NAME_POINTS = 80;
export const REJECTED = 7;
export const ASSIGN_UNTIL_MS = 50 * 60 * 1000;
const MAIN_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const ARCHIVE_SCAN_CONCURRENCY = 8;
export const OCCUPYING = new Set(['ASSIGNING', 'ACTIVE', 'RELEASING']);
export const CONT_STATES = new Set(['MODEL', 'MODEL_FAILED']);
export const CLOSED_OK = new Set(['DRAFT', 'DISCARDED', 'RELEASED']);
const CLOSING_BLOCKERS = new Set(['ASSIGNING', 'ACTIVE', 'RELEASING', 'MODEL', 'MODEL_FAILED']);
export const OPEN_HANDOFF_STATES = new Set(['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']);
const FINAL_ARCHIVE = new Set(['ARCHIVED', 'NOT_ARCHIVED', 'UNCHECKABLE', 'NOT_RELEASED']);
export const UNINSTALL_ARGS = ['plugin', 'uninstall',
  'workstream-router@droid-workstream-router', '--scope', 'user'];
export const SLOT8_RE = /^[0-9a-f]{8}$/i;
export const isDecisiveReply = (r) => r?.typ === 'ACK' || (r?.typ === 'NACK' && r?.reason !== 'DAMAGED');
const UNRESOLVED_COPY_ENDS = new Set(['FAILED(AUTH)', 'FAILED(NO_ACCESS)', 'FAILED(TARGET_GONE)', 'FAILED(OFFLINE)']);
export const isUnresolvedCopy = (e) => Boolean(e.copyOf) && (!e.endState || UNRESOLVED_COPY_ENDS.has(e.endState));
export const openCopiesOf = (s) => (s?.events ?? []).filter(isUnresolvedCopy);
export const bodyTextOf = (body) => normalizeText(body).split('\n').slice(4).join('\n');
export const stripCopyOf = (t) => { const ls = normalizeText(t).split('\n'); return ls.length >= 2 && /^copy_of=\S+$/.test(ls[0]) && ls[1] === '' ? ls.slice(2).join('\n') : t; };
export const appendQBlock = (t, q, sid, key, checkExisting = false) => {
  if (!q || eqId(sid, q.sessionId)) return t;
  const block = `\n\n--- question from ${q.sessionId.slice(0, 8)} ---\n${redact(q.text, key)}`;
  return checkExisting && t.endsWith(block) ? t : `${t}${block}`;
};
export const assertNoHandoff = (sess, now) => { if (liveHandoff(sess, now)) fail('HANDOFF_IN_PROGRESS', 'A handoff is in progress for this session'); };
export const MESSAGE_FILE_RULE = 'Store message files in the folder printed by `wsr messages` using the first 8 characters of your session id and a random part in the filename; never overwrite an existing file, and use one file per target.';
export const WAIT_BRIEF = [
  'You were started by the Workstream Router as a team member. Reply only with READY and wait.',
  'Do not start any work until a router message assigns it.'
    + ' Before your first router call, load the skill `workstream-router`: it shows how to call `wsr` and how to send text.'
    + ' When a message begins with "[wsr/1 ", write it unchanged to a file with a file tool, never through a shell string,'
    + ' run `wsr receive --file <path>` and follow the result. '
    + MESSAGE_FILE_RULE,
  'Agent model: right after you start an agent, run `wsr model set <agentSession> <agentModel> --force` once for it.'
    + ' The user chose this model for your agents.'
    + ' If it fails or you did not run it right after the start, leave the agent\'s model unchanged.',
].join('\n');

const mainCompletionText = (name, handoffId) => [
  `project=${name}`,
  `main_switch=${handoffId} completed`,
  '',
  'The main change is complete. Run `wsr archive-self` and show its output to the user.',
].join('\n');

export const openHandoffOf = (p, rid) => (p?.handoffs ?? []).find((h) => eqId(h.roleId, rid) && OPEN_HANDOFF_STATES.has(h.state)) ?? null;
export const hasOpenHandoff = (p, rid = null) => (p?.handoffs ?? []).some(
  (h) => OPEN_HANDOFF_STATES.has(h.state) && (rid == null || eqId(h.roleId, rid)),
);
export const isMainRole = (p, rid) => Boolean(p?.main?.roleId && eqId(p.main.roleId, rid));
export const isMainOrPrev = (p, sid) => eqId(p?.main?.sessionId, sid) || (p?.main?.predecessors ?? []).some((v) => eqId(v, sid));
export const isMainSwitchUnconfirmed = (s) => Boolean(s?.mainSwitch && eqId(s.mainSwitch.to, s.sessionId) && s.mainSwitch.status !== 'CONFIRMED');
const eventFromOf = (ev) => parseHeader(ev?.header)?.from ?? null;
export function isEventHeldForSeat(ev, seat) {
  const mw = seat?.mainSwitch;
  if (!mw || mw.status === 'CONFIRMED' || !eqId(seat.sessionId, mw.to)) return false;
  if (!eqId(ev?.target?.sessionId, seat.sessionId)) return false;
  return !eqId(eventFromOf(ev), mw.from);
}
export const isHeldUnattempted = (e, seat) => !e.endState && e.state === 'PLANNED' && !(e.attempts?.length) && isEventHeldForSeat(e, seat);
export function endHeldEvents(seat, endState) {
  if (!isMainSwitchUnconfirmed(seat)) return seat;
  let changed = false;
  const events = (seat.events ?? []).map((e) => {
    if (!isHeldUnattempted(e, seat)) return e;
    changed = true;
    return { ...e, state: 'DONE', endState };
  });
  return changed ? { ...seat, events } : seat;
}
export function mainSwitchBlockers(p, fromSessionId) {
  if (!p || p.status === 'CLOSED') return [];
  const lines = [];
  for (const s of p.slots ?? []) {
    if (s.state === 'ACTIVE' && isMainSwitchUnconfirmed(s)) {
      lines.push(`seat ${slot8Of(s)} has not confirmed the main change`);
    }
  }
  for (const s of allRoles(p)) {
    for (const ev of s.events ?? []) {
      if (!ev.endState && eqId(eventFromOf(ev), fromSessionId)) {
        lines.push(`event ${ev.eventId.slice(0, 8).toLowerCase()} from this session is still open`);
      }
    }
  }
  return lines;
}
export function maybeCompleteMainHandoffs(p, d) {
  if (!p || p.status === 'CLOSED') return { proj: p, changed: false };
  let cur = p, changed = false;
  const now = d.now(), nowIso = now.toISOString(), key = keyOf(d);
  for (const h of p.handoffs ?? []) {
    if (h.kind !== 'main' || h.state !== 'SWITCHED' || h.completedAt) continue;
    if (mainSwitchBlockers(cur, h.from).length > 0) continue;
    changed = true;
    const nextH = { ...h, completedAt: nowIso };
    const sender = redact(cur.name, key);
    const compEv = makeSlotEv('MSG', cur, mainAsSeat(cur), d.randomUUID(), now, sender,
      mainCompletionText(sender, h.handoffId), { from: cur.main.sessionId, targetId: h.from });
    cur = putRole({ ...cur, handoffs: putBy(cur.handoffs, nextH, 'handoffId') }, putEv(mainAsSeat(cur), compEv));
  }
  return { proj: cur, changed };
}
export const mainAsSeat = (p) => ({
  roleId: p.main.roleId, name: 'main', sessionId: p.main.sessionId, state: 'ACTIVE',
  hostComputerId: p.stateHost, models: p.main.models ?? {}, handoffSeq: p.main.handoffSeq ?? 0,
  predecessors: p.main.predecessors ?? [], events: p.mainEvents ?? [],
});
export const findRole = (p, rid) => (isMainRole(p, rid) ? mainAsSeat(p) : findSlot(p, rid));
export const allRoles = (p) => [...(p.slots ?? []), ...(p.main?.roleId && (p.mainEvents ?? []).length ? [mainAsSeat(p)] : [])];
export function putRole(p, s) {
  if (!isMainRole(p, s.roleId)) return putSlot(p, s);
  const nextMain = s.handoffSeq !== undefined && s.handoffSeq !== (p.main.handoffSeq ?? 0)
    ? { ...p.main, handoffSeq: s.handoffSeq } : p.main;
  const next = { ...p, main: nextMain };
  if (s.events?.length || p.mainEvents !== undefined) next.mainEvents = s.events ?? [];
  return next;
}
export const saveRole = (sdir, p, s, d) => writeProj(sdir, putRole(p, s), d);
export function assertNoOpenMainHandoff(p) {
  const openM = p?.main?.roleId ? openHandoffOf(p, p.main.roleId) : null;
  if (openM) {
    const id8 = openM.handoffId.slice(0, 8).toLowerCase();
    fail('MAIN_HANDOFF_OPEN', 'the main handoff ' + id8 + ' is open; wait for its result or run `wsr handoff abort --main` first');
  }
}
export function discardOpenHandoffs(p, reason, endState, rid = null) {
  const ids = new Set();
  const handoffs = (p.handoffs ?? []).map((h) => {
    if (!OPEN_HANDOFF_STATES.has(h.state) || (rid != null && !eqId(h.roleId, rid))) return h;
    ids.add(String(h.handoffId ?? '').toLowerCase());
    return { ...h, state: 'DISCARDED', reason };
  });
  if (!ids.size) return { proj: p, changed: false };
  const endEvs = (evs) => {
    let ec = false;
    const next = (evs ?? []).map((e) => {
      if (!e.endState && (e.typ === 'HANDOFF' || e.typ === 'HANDOFF_DATA') && ids.has(String(e.handoffId ?? '').toLowerCase())) {
        ec = true;
        return { ...e, state: 'DONE', endState };
      }
      return e;
    });
    return { next, ec };
  };
  const slots = (p.slots ?? []).map((s) => {
    if (rid != null && !eqId(s.roleId, rid)) return s;
    const r = endEvs(s.events);
    return r.ec ? { ...s, events: r.next } : s;
  });
  const mainR = (rid == null || isMainRole(p, rid)) ? endEvs(p.mainEvents) : { ec: false };
  return { proj: { ...p, handoffs, slots, ...(mainR.ec ? { mainEvents: mainR.next } : {}) }, changed: true };
}
export const isArchiveFinal = (h) => FINAL_ARCHIVE.has(h?.archive?.status);
export const predecessorReleaseEvOf = (p, h) => (h?.predecessorRelease ? (findSlot(p, h.roleId)?.events ?? []).find((e) => eqId(e.eventId, h.predecessorRelease)) ?? null : null);
export const predecessorReleaseOk = (ev) => ev?.endState === 'CONFIRMED' || ev?.endState === 'PROVEN_IN_HISTORY';
export const isPredecessorReleaseOpen = (p) => (p?.slots ?? []).some((s) => (s.events ?? []).some((e) => e.typ === 'PREDECESSOR_RELEASE' && !e.endState));
export const releaseEndMs = (ev) => {
  const ms = Date.parse(ev?.endedAt ?? ev?.log?.at(-1)?.at ?? ev?.attempts?.at(-1)?.at ?? ev?.deadlineAt ?? '');
  return Number.isFinite(ms) ? ms : 0;
};
export function finalizeArchiveOnClose(p, nowIso) {
  if (!(p.handoffs ?? []).length) return p.handoffs;
  return p.handoffs.map((h) => {
    if (OPEN_HANDOFF_STATES.has(h.state)) return { ...h, state: 'DISCARDED', reason: 'CLOSING' };
    const isMain = h.kind === 'main';
    if (h.state !== 'SWITCHED' || (!isMain && !h.predecessorRelease) || isArchiveFinal(h)) return h;
    const status = isMain || predecessorReleaseOk(predecessorReleaseEvOf(p, h)) ? 'UNCHECKABLE' : 'NOT_RELEASED';
    const prev = h.archive ?? {};
    return { ...h, archive: { ...prev, status, since: prev.since ?? nowIso, at: nowIso, reported: prev.reported ?? false } };
  });
}

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v));
export const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
export const eqId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
export const stateOf = (s) => (s.state === 'STARTING' ? 'UNCLEAR' : s.state);
export const slot8Of = (s) => s.roleId.slice(0, 8).toLowerCase();
export const keyOf = (d) => (typeof d.env?.FACTORY_API_KEY === 'string'
  ? d.env.FACTORY_API_KEY.trim() : '');
export const cleanTitle = (t) => String(t ?? '').replace(UNSAFE_CHAR_RE, ' ').trim();
export const writeProj = (sdir, p, d) => writeJsonAtomic(projectPath(sdir, p.projectId, d), p, d);

export const readConfig = (dir, d) => readConfigRecord(dir, d);

export function cleanProjectName(title, projectId) {
  if (typeof title !== 'string') return projectId;
  const cleaned = title.replace(UNSAFE_CHAR_RE, ' ').trim();
  const cut = Array.from(cleaned).slice(0, MAX_NAME_POINTS).join('').trim();
  return cut || projectId;
}

export async function verifyComputer(rest, computerId, hint = '') {
  const { data } = await rest.getComputers();
  const list = Array.isArray(data) ? data : (data?.computers ?? data?.items ?? data?.data ?? []);
  const matches = (Array.isArray(list) ? list : []).filter((c) => (c?.computerId ?? c?.id) === computerId);
  if (matches.length !== 1) {
    const msg = matches.length ? 'Ambiguous host computer' : 'Unknown host computer';
    throw new StateError('UNKNOWN_HOST', REJECTED, hint ? `${msg}; ${hint}` : msg);
  }
}

export async function checkOwnership(rest, ownId) {
  const ownLo = ownId.toLowerCase();
  const fail = (msg) => { throw new StateError('NOT_OWNED', REJECTED, msg); };
  let cursor;
  for (let page = 0; page < MAX_HOME_PAGES; page += 1) {
    const { data } = await rest.getHome({ limit: HOME_PAGE_LIMIT, cursor });
    if (!isPlainObject(data) || !Array.isArray(data.workstreams) || !isPlainObject(data.pagination)) {
      fail('Unusable workstream home response');
    }
    const { hasMore, nextCursor } = data.pagination;
    if (typeof hasMore !== 'boolean') fail('Unusable workstream home pagination');
    if (hasMore && (typeof nextCursor !== 'string' || !nextCursor)) {
      fail('Missing nextCursor in workstream home response');
    }
    const hits = data.workstreams.filter(
      (e) => isPlainObject(e) && typeof e.sessionId === 'string' && e.sessionId.toLowerCase() === ownLo,
    );
    if (hits.length > 0) {
      if (!hits.every((e) => e.access === 'owner')) fail('Current workstream is not owned by this user');
      return hits[0].title;
    }
    if (!hasMore) fail('Current workstream was not found');
    cursor = nextCursor;
  }
  fail('Current workstream was not found within home page limit');
}


async function prepareStart(ctx, ownId) {
  if (!UUID_RE.test(ownId)) {
    throw new StateError('NO_SESSION', REJECTED, 'FACTORY_SESSION_ID is missing or invalid');
  }
  const { dir, rest, deps: d } = ctx;
  const session = await readSession(dir, ownId, d);
  assertNoHandoff(session, d.now());
  const title = await checkOwnership(rest, ownId);
  const computerId = await readSessionHost(rest, ownId);
  const cfg = await readConfig(dir, d);
  const hasHost = cfg?.hostComputerId !== undefined;
  if (hasHost && cfg.hostComputerId !== computerId) {
    throw new StateError('WRONG_HOST', REJECTED, 'Stored host does not match session host');
  }
  await verifyComputer(rest, computerId, 'run: wsr host set <computerId>');
  if (session?.membership != null) {
    throw new StateError('ALREADY_MEMBER', REJECTED, 'Session already belongs to a project');
  }
  return { ownId, title, computerId };
}

async function runStart(ctx) {
  const { dir, deps: d, start: { ownId, title, computerId } } = ctx;
  const existing = await findActiveMainProject(dir, ownId, d);
  if (existing) return existing;
  return withState(ctx.argv, d, async ({ dir: sdir, format }) => {
    const cfg = await readConfig(sdir, d);
    const hasHost = cfg?.hostComputerId !== undefined;
    const session = await readSession(sdir, ownId, d);
    const active = await findActiveMainProject(sdir, ownId, d);
    assertNoHandoff(session, d.now());
    if (hasHost && cfg.hostComputerId !== computerId) {
      throw new StateError('WRONG_HOST', REJECTED, 'Stored host does not match session host');
    }
    if (session?.membership != null) {
      throw new StateError('ALREADY_MEMBER', REJECTED, 'Session already belongs to a project');
    }
    if (active) return active;
    if (!hasHost) {
      await updateJson(configPath(sdir, d), (cur) => ({ ...(cur ?? {}), hostComputerId: computerId }), d);
    }
    const projectId = d.randomUUID();
    const project = {
      formatVersion: FORMAT_VERSION,
      projectId,
      name: cleanProjectName(title, projectId),
      status: 'ACTIVE',
      stateHost: computerId,
      stateDirId: format.stateDirId,
      main: { roleId: d.randomUUID(), sessionId: ownId },
      slots: [],
      questions: [],
      ledger: {},
    };
    await writeJsonAtomic(projectPath(sdir, projectId, d), project, d);
    return project;
  });
}


export const fail = (c, m, x = REJECTED) => {
  throw new StateError(c, x, m);
};
export const findSlot = (p, rid) => (p?.slots ?? []).find((x) => eqId(x.roleId, rid));

export function putBy(arr, item, keyName) {
  const list = [...(arr ?? [])], idx = list.findIndex((x) => eqId(x[keyName], item[keyName]));
  if (idx >= 0) list[idx] = item;
  else list.push(item);
  return list;
}

export const putSlot = (p, s) => ({ ...p, slots: putBy(p.slots, s, 'roleId') });
export const putEv = (s, e) => ({ ...s, events: putBy(s.events, e, 'eventId') });
export const saveSlot = (sdir, p, s, d) => writeProj(sdir, putSlot(p, s), d);

export function makeSlotEv(typ, p, s, eventId, now, sender, text, extra = {}) {
  const targetId = extra.targetId ?? s.sessionId;
  const fromId = extra.from ?? p.main.sessionId;
  const { header, body } = buildMessage({
    typ, eventId, projectId: p.projectId, from: fromId,
    target: targetId, roleId: s.roleId, name: sender, text,
  });
  return {
    eventId, typ, kind: 'slot', target: { sessionId: targetId, name: s.name },
    ...(extra.handoffId ? { handoffId: extra.handoffId } : {}),
    ...(extra.copyOf ? { copyOf: extra.copyOf } : {}),
    header, body, createdAt: now.toISOString(), firstAttemptAt: null, deadlineAt: null,
    attempts: [], state: 'PLANNED', endState: null, log: [],
  };
}


export async function readSessionInfo(rest, id) {
  const { data } = await rest.getSession(id);
  const computerId = isPlainObject(data) && typeof data.computerId === 'string' && data.computerId
    ? data.computerId : null;
  if (!computerId) fail('UNKNOWN_HOST', 'Session computerId is missing or invalid');
  return { computerId, title: data.title };
}

export async function readSessionHost(rest, id) {
  return (await readSessionInfo(rest, id)).computerId;
}

export const readProject = (dir, id, d) => readProjectRecord(dir, id, d);
export const scanProjects = (dir, d) => scanProjectRecords(dir, d);

export function lockProj(ctx, pid, fn) {
  return withState(ctx.argv, ctx.deps, async ({ dir: sdir }) => {
    const proj = await readProject(sdir, pid, ctx.deps);
    if (!proj) fail('NO_PROJECT', 'Project no longer exists');
    return fn(sdir, proj);
  });
}

export function lockMain(ctx, pid, fn, ownId = null) {
  const sid = ownId ?? (typeof ctx.deps?.env?.FACTORY_SESSION_ID === 'string' ? ctx.deps.env.FACTORY_SESSION_ID.trim() : '');
  return withState(ctx.argv, ctx.deps, async ({ dir: sdir }) => {
    const proj = await readProject(sdir, pid, ctx.deps);
    if (!proj || !UUID_RE.test(sid) || !eqId(proj.main?.sessionId, sid)) {
      fail('NO_PROJECT', 'Current session is not the main of an active project');
    }
    return fn(sdir, proj);
  });
}

export async function requireMain(dir, ownId, d) {
  const proj = UUID_RE.test(ownId) ? await findActiveMainProject(dir, ownId, d) : null;
  if (!proj) fail('NO_PROJECT', 'Current session is not the main of an active project');
  return proj;
}

export async function assertNotOccupied(dir, sid, d, key) {
  const hit = (await scanProjects(dir, d)).find((p) => (eqId(p.main?.sessionId, sid) && p.status !== 'CLOSED')
    || (p.slots ?? []).some((s) => eqId(s.sessionId, sid) && OCCUPYING.has(s.state)));
  if (hit) fail('OCCUPIED', `session=${sid} project="${redact(hit.name ?? hit.projectId, key)}"`);
}


export function applyEv(s, ev) {
  let next = s;
  if (ev.typ === 'RELEASE' && ev.endState) next = { ...endHeldEvents(next, 'FAILED(RELEASED)'), state: 'RELEASED' };
  if (ev.typ === 'MAIN_SWITCH' && ev.endState && next.mainSwitch
    && next.mainSwitch.status !== 'CONFIRMED' && eqId(next.mainSwitch.eventId, ev.eventId)) {
    next = { ...next, mainSwitch: { ...next.mainSwitch, status: ev.endState } };
  }
  return putEv(next, ev);
}

export function assignDeadlineMs(ev) {
  if (ev.deadlineAt) {
    const ms = Date.parse(ev.deadlineAt);
    if (Number.isFinite(ms)) return ms;
  }
  const first = ev.firstAttemptAt ?? ev.attempts?.[0]?.at;
  const ms = first ? Date.parse(first) : NaN;
  return Number.isFinite(ms) ? ms + DEADLINE_MS : Infinity;
}

export async function sendStoredAck(rest, target, ack, err) {
  try { await rest.send(target, ack); return true; } catch (e) {
    err(`receive: reply was not sent (${e?.message ?? e}); `
      + 'run the same receive again to send the stored reply');
    return false;
  }
}

export async function sendPlannedMainEvent(ctx, pid, eventId) {
  const { rest, deps: d } = ctx;
  await lockProj(ctx, pid, async (sdir, p) => {
    const ev = (p.mainEvents ?? []).find((e) => eqId(e.eventId, eventId) && !e.endState && e.state === 'PLANNED' && !(e.attempts?.length));
    if (!ev) return;
    await runAttempt(sdir, ev, rest, d, {
      now: d.now(), holdReports: true,
      save: async (e) => {
        const curP = await readProject(sdir, p.projectId, d);
        if (curP) await writeProj(sdir, maybeCompleteMainHandoffs(putRole(curP, putEv(mainAsSeat(curP), e)), d).proj, d);
      },
    });
  });
}

export async function openProjects(dir, d) {
  return (await scanProjects(dir, d)).filter((p) => p.status !== 'CLOSED');
}


export function findSeat(proj, arg, ErrClass = UsageError) {
  const slots = proj.slots ?? [];
  const byHex = SLOT8_RE.test(arg) ? slots.filter((s) => slot8Of(s) === arg.toLowerCase()) : [];
  const matches = byHex.length ? byHex : slots.filter((s) => s.name === arg);
  if (matches.length === 1) return matches[0];
  const list = (xs) => xs.map((s) => `  - ${slot8Of(s)} ${stateOf(s)} ${s.name}`);
  if (!matches.length) throw new ErrClass(`unknown seat: ${arg}`, list(slots));
  throw new ErrClass(`ambiguous seat "${arg}":`, list(matches));
}


export async function listHostWorkstreams(rest, computerId, { strict = false, budgetMs = Infinity, now = null, rethrowAuth = false } = {}) {
  const sessions = [], startedMs = now ? now().getTime() : 0;
  let cursor;
  for (let page = 0; page < MAX_HOME_PAGES; page += 1) {
    if (page > 0 && now && now().getTime() - startedMs >= budgetMs) return { sessions, complete: false };
    let data;
    try { ({ data } = await rest.listWorkstreams({ computerId, limit: SHOW_PAGE_LIMIT, cursor })); } catch (err) {
      if (err instanceof RestError) {
        if (err.code === 'NO_KEY' || err.code === 'AUTH') throw err;
        if (rethrowAuth && err.code === 'HTTP' && err.status === 403) throw err;
        if (!rethrowAuth || err.code === 'TIMEOUT' || err.code === 'NETWORK' || err.code === 'HTTP') return { sessions, complete: false };
      }
      throw err;
    }
    const pag = isPlainObject(data?.pagination) ? data.pagination : null;
    if (!isPlainObject(data) || !Array.isArray(data.sessions) || !pag || typeof pag.hasMore !== 'boolean'
      || (pag.hasMore && (typeof pag.nextCursor !== 'string' || !pag.nextCursor))) {
      return { sessions, complete: false };
    }
    for (const e of data.sessions) {
      if (!isPlainObject(e) || typeof e.sessionId !== 'string' || !e.sessionId || (strict && !UUID_RE.test(e.sessionId))) {
        return { sessions, complete: false };
      }
      sessions.push(e);
    }
    if (!pag.hasMore) return { sessions, complete: true };
    cursor = pag.nextCursor;
  }
  return { sessions, complete: false };
}


async function checkArchiveRole(dir, ownId, d) {
  const sess = await readSession(dir, ownId, d);
  assertNoHandoff(sess, d.now());
  const proj = await findActiveMainProject(dir, ownId, d);
  if (proj) fail('ACTIVE_ROLE',
    `Session is the main of active project "${proj.name ?? proj.projectId}"; run: wsr project close`);
  const mem = sess?.membership;
  if (mem) {
    const pn = mem.projectName ?? mem.projectId;
    fail('ACTIVE_ROLE',
      `Session is a member of project "${pn}"; wait for the release or run: wsr detach`);
  }
  const blockers = [];
  for (const p of await openProjects(dir, d)) {
    if ((p.main?.predecessors ?? []).some((v) => eqId(v, ownId))) {
      blockers.push(...mainSwitchBlockers(p, ownId));
    }
  }
  if (blockers.length) {
    throw new StateError('MAIN_SWITCH_OPEN', REJECTED, 'Main change is not complete yet', blockers);
  }
}

async function prepareArchiveSelf(ctx, ownId) {
  if (!UUID_RE.test(ownId)) fail('NO_SESSION', 'FACTORY_SESSION_ID is missing or invalid');
  const { dir, rest, deps: d } = ctx;
  await checkArchiveRole(dir, ownId, d); rest.preflight();
  const computerId = await readSessionHost(rest, ownId), cfg = await readConfig(dir, d);
  if (cfg?.hostComputerId && cfg.hostComputerId !== computerId) fail('WRONG_HOST',
    'Stored host does not match session host');
  return { ownId, computerId };
}

function runArchiveSelf(ctx) {
  const { rest, deps: d, archive: { ownId, computerId } } = ctx;
  const is404 = (e) => e instanceof RestError && e.code === 'HTTP' && e.status === 404;
  const no = (reason) => ({ archived: false, sessionId: ownId, already: false, reason });
  return withState(ctx.argv, d, async ({ dir: sdir }) => {
    await checkArchiveRole(sdir, ownId, d);
    let already = false;
    try { await rest.deleteSession(ownId, computerId); } catch (err) {
      if (is404(err)) already = true;
      else if (err instanceof RestError) return no(err.message); else throw err;
    }
    try { await rest.getSession(ownId, { computerId }); return no('session still present');
    } catch (err) {
      if (is404(err)) return { archived: true, sessionId: ownId, already };
      if (err instanceof RestError) return no(err.message); throw err;
    }
  });
}

function closeSeatInfo(s) {
  const state = stateOf(s), slot8 = slot8Of(s), evs = s.events ?? [];
  let way, deadlineAt = null;
  if (state === 'UNCLEAR') way = `run: wsr team drop ${s.name}`;
  else if (CONT_STATES.has(state)) way = `run: wsr team continue ${s.name} --force (ask the user first) or wsr team drop ${s.name}`;
  else if (state === 'ACTIVE') way = `run: wsr team release ${s.name}`;
  else if (state === 'ASSIGNING') {
    const assigns = evs.filter((e) => e.typ === 'ASSIGN'), open = assigns.find((e) => !e.endState);
    const ev = open ?? assigns.at(-1), ms = ev ? assignDeadlineMs(ev) : Infinity;
    deadlineAt = open?.deadlineAt ?? (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
    way = open ? `assignment expires at ${deadlineAt ?? '-'}` : `release starts at ${deadlineAt ?? '-'}`;
  } else if (state === 'RELEASING') {
    deadlineAt = evs.find((e) => e.typ === 'RELEASE' && !e.endState)?.deadlineAt ?? null;
    way = deadlineAt ? `release expires at ${deadlineAt}` : 'release not yet sent';
  } else way = `seat is ${state}`;
  return { slot8, roleId: s.roleId, name: s.name, state, way, deadlineAt };
}

function runProjectClose(ctx) {
  const d = ctx.deps;
  return lockMain(ctx, ctx.proj.projectId, async (sdir, p) => {
    if (isProjectLocked(p)) fail('CLOSING', 'Project is closing');
    if (p.status === 'CLOSED') fail('NO_PROJECT', 'Project is no longer active');
    const seats = (p.slots ?? []).filter((s) => !CLOSED_OK.has(stateOf(s))).map(closeSeatInfo);
    const releases = (p.slots ?? []).flatMap((s) => (s.events ?? [])
      .filter((e) => e.typ === 'PREDECESSOR_RELEASE' && !e.endState)
      .map((e) => ({ eventId: e.eventId, ev8: e.eventId.slice(0, 8), from8: (e.target?.sessionId ?? '').slice(0, 8) })));
    if (seats.length || releases.length) return { closed: false, projectId: p.projectId, name: p.name, seats, releases };
    const { proj: cleaned } = discardOpenHandoffs(p, 'CLOSING', 'FAILED(CLOSING)');
    const nowIso = d.now().toISOString();
    await writeProj(sdir, { ...cleaned, status: 'CLOSED', closedAt: nowIso, handoffs: finalizeArchiveOnClose(cleaned, nowIso) }, d);
    return { closed: true, projectId: p.projectId, name: p.name };
  });
}

async function scanUninstallBlockers(dir, d) {
  const projects = (await openProjects(dir, d)).map((p) => (
    { projectId: p.projectId, name: p.name ?? p.projectId, status: p.status }));
  const sessions = await scanSessionRecords(dir, d);
  const memberships = [];
  const now = d.now();
  for (const { id, data: s } of sessions) {
    const m = s?.membership ?? liveHandoff(s, now);
    if (m != null) {
      const pn = m.projectName ?? m.projectId ?? null;
      memberships.push({ sessionId: id, projectId: m.projectId ?? null, projectName: pn });
    }
  }
  return { projects, memberships, blocked: projects.length > 0 || memberships.length > 0 };
}

async function prepareUninstall(ctx) {
  const blockers = await scanUninstallBlockers(ctx.dir, ctx.deps);
  return { blockers, program: blockers.blocked ? null : await findProgram(ctx.deps) };
}

function runUninstall(ctx) {
  const { deps: d, uninstall: { program } } = ctx;
  return withState(ctx.argv, d, async ({ dir: sdir }) => {
    const blockers = await scanUninstallBlockers(sdir, d);
    if (blockers.blocked) return { blocked: true, blockers };
    const env = Object.fromEntries(Object.entries(d.env ?? {})
      .filter(([k]) => !/^FACTORY_API_KEY$/i.test(k)));
    try {
      const res = await d.execFile(program, UNINSTALL_ARGS,
        { timeout: 120000, windowsHide: true, maxBuffer: 4194304, env });
      let markError = null;
      try {
        await writeUninstallMark(sdir, d);
      } catch (err) {
        markError = err?.code ?? err?.message ?? 'unknown';
      }
      return { blocked: false, ok: true, markError, stdout: res?.stdout ?? '', stderr: res?.stderr ?? '' };
    } catch (err) {
      return { blocked: false, ok: false, exit: err?.code ?? err?.signal ?? 'unknown',
        stdout: err?.stdout ?? '', stderr: err?.stderr ?? '' };
    }
  });
}

const settingsTargetName = (sessionId) => `${sessionId}.settings.json`.toLowerCase();

async function listSessionSubdirs(d) {
  let home;
  try { home = d.os.userInfo()?.homedir; } catch { return null; }
  if (typeof home !== 'string' || !home) return null;
  const pm = pathMod(d.platform);
  const root = pm.join(home, '.' + 'factory', 'sessions');
  let rootEntries;
  try {
    rootEntries = await d.fs.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const subdirs = [];
  for (const ent of rootEntries) {
    if (!ent || typeof ent.isDirectory !== 'function' || !ent.isDirectory()) continue;
    subdirs.push(pm.join(root, ent.name));
  }
  return { pm, subdirs };
}

function collectTargetMatches(subDir, files, pm, matchesByTarget) {
  for (const f of files) {
    const name = typeof f === 'string' ? f : f?.name;
    if (typeof name !== 'string') continue;
    const list = matchesByTarget.get(name.toLowerCase());
    if (list) list.push(pm.join(subDir, name));
  }
}

async function hasValidArchivedAt(filePath, d) {
  let raw, data;
  try { raw = await d.fs.readFile(filePath, 'utf8'); } catch { return false; }
  try { data = JSON.parse(raw); } catch { return false; }
  if (!isPlainObject(data)) return false;
  if (typeof data.archivedAt !== 'string' || !data.archivedAt.trim()) return false;
  return Number.isFinite(Date.parse(data.archivedAt));
}

// Local evidence requires a complete, error-free scan of all session subfolders with exactly one
// matching settings file carrying a valid archivedAt timestamp. Any error makes the result unclear.
export async function hasLocalArchiveEvidence(mainSessionId, d) {
  const listed = await listSessionSubdirs(d);
  if (!listed) return false;
  const target = settingsTargetName(mainSessionId);
  const matchesByTarget = new Map([[target, []]]);
  for (const subDir of listed.subdirs) {
    let files;
    try {
      files = await d.fs.readdir(subDir);
    } catch {
      return false;
    }
    collectTargetMatches(subDir, files, listed.pm, matchesByTarget);
  }
  const matches = matchesByTarget.get(target);
  if (matches.length !== 1) return false;
  return hasValidArchivedAt(matches[0], d);
}

// Shared pre-check scan for all due projects: reads subfolders with bounded parallelism,
// invalidates the whole scan on any folder read error, and validates each project's match alone.
async function findLocalArchivedSessions(sessionIds, d) {
  const listed = await listSessionSubdirs(d);
  if (!listed) return new Set();
  const matchesByTarget = new Map();
  for (const sid of sessionIds) matchesByTarget.set(settingsTargetName(sid), []);
  let nextIdx = 0;
  let scanFailed = false;
  const workerCount = Math.min(ARCHIVE_SCAN_CONCURRENCY, listed.subdirs.length);
  const worker = async () => {
    while (!scanFailed) {
      const idx = nextIdx;
      if (idx >= listed.subdirs.length) return;
      nextIdx += 1;
      const subDir = listed.subdirs[idx];
      let files;
      try {
        files = await d.fs.readdir(subDir);
      } catch {
        scanFailed = true;
        return;
      }
      if (!scanFailed) collectTargetMatches(subDir, files, listed.pm, matchesByTarget);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, worker));
  if (scanFailed) return new Set();
  const archived = new Set();
  for (const [target, matches] of matchesByTarget) {
    if (matches.length === 1 && await hasValidArchivedAt(matches[0], d)) {
      archived.add(target);
    }
  }
  return archived;
}

function isMainCheckDue(p, hostComputerId, nowMs) {
  if (!p || p.status === 'CLOSED' || p.closing) return false;
  if (!hostComputerId || p.stateHost !== hostComputerId) return false;
  if (!UUID_RE.test(p.main?.sessionId ?? '')) return false;
  if (p.mainCheckAt === undefined || p.mainCheckAt === null) return true;
  if (typeof p.mainCheckAt !== 'string') return true;
  const at = Date.parse(p.mainCheckAt);
  if (!Number.isFinite(at)) return true;
  return at <= nowMs - MAIN_CHECK_INTERVAL_MS || at > nowMs + MAIN_CHECK_INTERVAL_MS;
}

export async function findMainCheckCandidates(ctx) {
  const d = ctx.deps;
  const cfg = ctx.cfg !== undefined ? ctx.cfg : await readConfig(ctx.dir, d);
  const hostId = cfg?.hostComputerId;
  if (!hostId) return [];
  const nowMs = d.now().getTime();
  const due = (await openProjects(ctx.dir, d)).filter((p) => isMainCheckDue(p, hostId, nowMs));
  if (!due.length) return [];
  const archived = await findLocalArchivedSessions(due.map((p) => p.main.sessionId), d);
  return due
    .filter((p) => archived.has(settingsTargetName(p.main.sessionId)))
    .map((p) => ({ pid: p.projectId, mainId: p.main.sessionId }));
}

export async function checkHomePresence(rest, targetSessionId, overBudget) {
  const targetLo = targetSessionId.toLowerCase();
  let cursor;
  for (let page = 0; page < MAX_HOME_PAGES; page += 1) {
    if (overBudget?.()) return 'unknown';
    let data;
    try { ({ data } = await rest.getHome({ limit: HOME_PAGE_LIMIT, cursor })); } catch (err) {
      if (err instanceof RestError) return 'unknown';
      throw err;
    }
    if (!isPlainObject(data) || !Array.isArray(data.workstreams) || !isPlainObject(data.pagination)) return 'unknown';
    const { hasMore, nextCursor } = data.pagination;
    if (typeof hasMore !== 'boolean' || (hasMore && (typeof nextCursor !== 'string' || !nextCursor))) return 'unknown';
    for (const e of data.workstreams) {
      if (!isPlainObject(e) || typeof e.sessionId !== 'string' || !UUID_RE.test(e.sessionId)) return 'unknown';
      if (e.sessionId.toLowerCase() === targetLo) return 'present';
    }
    if (!hasMore) return 'absent';
    cursor = nextCursor;
  }
  return 'unknown';
}

const isMainAbsentFromHome = async (rest, mainSessionId, overBudget) => (await checkHomePresence(rest, mainSessionId, overBudget)) === 'absent';

export async function processMainChecks(ctx, candidates) {
  const d = ctx.deps;
  for (const { pid, mainId } of candidates) {
    if (ctx.overBudget?.()) break;
    ctx.rest.preflight();
    const checkedMainId = await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const cfg = await readConfig(sdir, d);
      const p = await readProject(sdir, pid, d);
      if (!isMainCheckDue(p, cfg?.hostComputerId, d.now().getTime()) || !eqId(p.main?.sessionId, mainId)) {
        return null;
      }
      if (!(await hasLocalArchiveEvidence(p.main.sessionId, d))) return null;
      await writeProj(sdir, { ...p, mainCheckAt: d.now().toISOString() }, d);
      return p.main.sessionId;
    });
    if (!checkedMainId) continue;
    const absent = await isMainAbsentFromHome(ctx.rest, checkedMainId, ctx.overBudget);
    if (!absent) continue;
    await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const p = await readProject(sdir, pid, d);
      if (!p || p.status === 'CLOSED' || p.closing || !eqId(p.main?.sessionId, checkedMainId)) return;
      if (!(await hasLocalArchiveEvidence(checkedMainId, d))) return;
      const closing = { reason: 'MAIN_ARCHIVED', mainSessionId: checkedMainId, at: d.now().toISOString() };
      const slots = (p.slots ?? []).map((s) => (
        s.state === 'MODEL' || s.state === 'MODEL_FAILED' ? { ...s, state: 'DISCARDED' } : s
      ));
      await writeProj(sdir, { ...p, closing, slots }, d);
    });
  }
}

const isUnsentRelease = (s, e) => s.state === 'RELEASING' && e.typ === 'RELEASE' && !e.endState
  && e.state === 'PLANNED' && !(e.attempts?.length);
const canCompleteClosing = (p) => Boolean(p && p.status !== 'CLOSED' && p.closing
  && !(p.slots ?? []).some((s) => CLOSING_BLOCKERS.has(s.state)) && !isPredecessorReleaseOpen(p));

export async function inspectClosingWork(ctx) {
  let needsPrep = false, needsSend = false, needsComplete = false;
  for (const p of await openProjects(ctx.dir, ctx.deps)) {
    if (!p.closing) continue;
    const slots = p.slots ?? [];
    if (slots.some((s) => s.state === 'MODEL' || s.state === 'MODEL_FAILED' || s.state === 'ACTIVE')
      || hasOpenHandoff(p)) {
      needsPrep = true;
    }
    if (slots.some((s) => (s.events ?? []).some((e) => isUnsentRelease(s, e)))) {
      needsSend = true;
    }
    if (canCompleteClosing(p)) needsComplete = true;
  }
  return { needsPrep, needsSend, needsComplete };
}

export async function processClosingWork(ctx, push) {
  const d = ctx.deps, key = keyOf(d);
  const rep = (ev) => ({
    eventId: ev.eventId, typ: ev.typ, target: ev.target,
    endState: ev.endState, exit: exitOf(ev), deadlineAt: ev.deadlineAt,
  });

  // 5a: Convert MODEL/MODEL_FAILED -> DISCARDED and queue RELEASE for every ACTIVE seat.
  for (const cand of await openProjects(ctx.dir, d)) {
    if (!cand.closing) continue;
    const hasPrep = (cand.slots ?? []).some(
      (s) => s.state === 'MODEL' || s.state === 'MODEL_FAILED' || s.state === 'ACTIVE',
    ) || hasOpenHandoff(cand);
    if (!hasPrep) continue;
    await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const p = await readProject(sdir, cand.projectId, d);
      if (!p || p.status === 'CLOSED' || !p.closing) return;
      const { proj: baseP, changed: handoffsChanged } = discardOpenHandoffs(p, 'CLOSING', 'FAILED(CLOSING)');
      let changed = handoffsChanged;
      const now = d.now(), sender = redact(baseP.name, key);
      const endedCopies = [];
      const nextSlots = (baseP.slots ?? []).map((s) => {
        if (s.state === 'MODEL' || s.state === 'MODEL_FAILED') {
          changed = true;
          return { ...s, state: 'DISCARDED' };
        }
        if (s.state === 'ACTIVE') {
          changed = true;
          const events = (s.events ?? []).map((e) => {
            if (e.copyOf && !e.endState) {
              const nextE = { ...e, state: 'DONE', endState: 'FAILED(CLOSING)', ...(ctx.holdReports ? { reportPending: true } : {}) };
              endedCopies.push(nextE);
              return nextE;
            }
            if (isHeldUnattempted(e, s)) return { ...e, state: 'DONE', endState: 'FAILED(CLOSING)' };
            return e;
          });
          const relFrom = isMainSwitchUnconfirmed(s) ? s.mainSwitch.from : baseP.main.sessionId;
          const relEv = makeSlotEv('RELEASE', baseP, s, d.randomUUID(), now, sender, `project=${sender}`, { from: relFrom });
          return putEv({ ...s, state: 'RELEASING', events }, relEv);
        }
        return s;
      });
      if (changed) await writeProj(sdir, { ...baseP, slots: nextSlots }, d);
      if (!ctx.holdReports && endedCopies.length) push?.(endedCopies.map(rep));
    });
  }

  // 5b: Send each unsent planned RELEASE under its own lock, checking budget before each.
  const toSend = [];
  for (const p of await openProjects(ctx.dir, d)) {
    if (!p.closing) continue;
    for (const s of p.slots ?? []) {
      for (const e of s.events ?? []) {
        if (isUnsentRelease(s, e)) toSend.push({ pid: p.projectId, rid: s.roleId, eventId: e.eventId });
      }
    }
  }
  for (const { pid, rid, eventId } of toSend) {
    if (ctx.overBudget?.()) break;
    ctx.rest.preflight();
    await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const p = await readProject(sdir, pid, d);
      if (!p || p.status === 'CLOSED' || !p.closing) return;
      const s = findSlot(p, rid);
      const ev = s?.events?.find((e) => eqId(e.eventId, eventId));
      if (!s || !ev || !isUnsentRelease(s, ev)) return;
      const saveEv = async (nextEv) => {
        const curP = await readProject(sdir, pid, d), curS = findSlot(curP, rid);
        if (curP && curS) await saveSlot(sdir, curP, applyEv(curS, nextEv), d);
      };
      const next = await runAttempt(sdir, ev, ctx.rest, d, { save: saveEv, holdReports: ctx.holdReports });
      if (next.endState) push?.([rep(next)]);
    });
  }
}

export async function processClosingCompletion(ctx) {
  const d = ctx.deps;
  for (const cand of await openProjects(ctx.dir, d)) {
    if (!canCompleteClosing(cand)) continue;
    await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const p = await readProject(sdir, cand.projectId, d);
      if (!canCompleteClosing(p)) return;
      const { proj: cleaned } = discardOpenHandoffs(p, 'CLOSING', 'FAILED(CLOSING)');
      const nowIso = d.now().toISOString();
      await writeProj(sdir, {
        ...cleaned,
        status: 'CLOSED',
        closedAt: nowIso,
        closedReason: cleaned.closing.reason ?? 'MAIN_ARCHIVED',
        handoffs: finalizeArchiveOnClose(cleaned, nowIso),
      }, d);
    });
  }
}

export async function startCommand(ctx, { ownId, dry = false }) {
  const start = await prepareStart(ctx, ownId);
  return { dry, ...start, commit: dry ? null : () => runStart({ ...ctx, start }) };
}

export async function archiveSelfCommand(ctx, { ownId, dry = false }) {
  const archive = await prepareArchiveSelf(ctx, ownId);
  return { dry, ...archive, commit: dry ? null : () => runArchiveSelf({ ...ctx, archive }) };
}

export async function projectCloseCommand(ctx, { ownId, dry = false }) {
  const proj = await requireMain(ctx.dir, ownId, ctx.deps);
  if (isProjectLocked(proj)) fail('CLOSING', 'Project is closing');
  ctx.unlimitedPid = proj.projectId;
  return { dry, proj, commit: dry ? null : () => runProjectClose({ ...ctx, proj }) };
}

export async function uninstallCommand(ctx, { dry = false } = {}) {
  const uninstall = await prepareUninstall(ctx);
  return { dry, ...uninstall, commit: dry ? null : () => runUninstall({ ...ctx, uninstall }) };
}
