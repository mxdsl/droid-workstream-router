import { createHash } from 'node:crypto';
import { RestError, UNSAFE_CHAR_RE } from './rest.mjs';
import {
  FORMAT_VERSION, StateError, eqId, mayWrite, outboxEventPath, pathMod,
  readOutboxRecord, readProjectRecord, scanOutboxRecords, withState, writeJsonAtomic,
} from './state.mjs';

export { pathMod };

export const ATTEMPT_SPACING_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
export const DEADLINE_MS = 60 * 60 * 1000;
export const OWNER_GRACE_MS = 24 * 60 * 60 * 1000;
export const MAX_DUE_RETRIES = 10;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_RE = /^[A-Z_]{1,32}$/;
const NOT_SENT_ERRNOS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
export const NOT_ACCEPTED = new Set(['not_sent', '404']);

export const normalizeText = (text) => String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
export const extractMessages = (d) => (Array.isArray(d) ? d : (d?.messages ?? d?.items ?? d?.data ?? []));
export const msgText = (m) => (!m || typeof m !== 'object' ? '' : typeof m.text === 'string' ? m.text : typeof m.content === 'string' ? m.content
  : Array.isArray(m.content) ? m.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).filter(Boolean).join('\n') : '');

const toMs = (v) => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v));
const clsOf = (a) => a?.class ?? 'unknown';

const HDR_VAL = '[^\\s\\]]+';
const MSG_HDR_FIELDS = [
  ['e', 'eventId', HDR_VAL], ['p', 'projectId', HDR_VAL], ['f', 'from', HDR_VAL],
  ['t', 'target', HDR_VAL], ['r', 'roleId', HDR_VAL], ['len', 'len', '\\d+'], ['sha', 'sha', '[0-9a-f]{16}'],
];
const REPLY_HDR_FIELDS = [['ref', 'ref', HDR_VAL], ['f', 'from', HDR_VAL], ['t', 'target', HDR_VAL]];
const VER_HDR_RE = /^\[wsr\/(\d+) /;
const headerRe = (typPat, fields) => new RegExp(`^\\[wsr/1 (${typPat}) ${fields.map(([k, , p]) => `${k}=(${p})`).join(' ')}\\]$`);
const REPLY_HDR_RE = headerRe('ACK|NACK', REPLY_HDR_FIELDS);
const MSG_HDR_RE = headerRe('[A-Z][A-Z0-9_-]*', MSG_HDR_FIELDS);
const formatHeader = (typ, fields, vals) => `[wsr/1 ${typ} ${fields.map(([k, p]) => `${k}=${vals[p]}`).join(' ')}]`;
const cleanOneLine = (v) => String(v ?? '').replace(UNSAFE_CHAR_RE, ' ').replace(/[\r\n]/g, ' ').trim();

export function buildMessage({ typ = 'MSG', eventId, projectId = '-', from = '-', target, roleId = '-', name = '-', text }) {
  const norm = normalizeText(text), len = Buffer.byteLength(norm, 'utf8');
  const sha = createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16);
  const f = typeof from === 'string' && UUID_RE.test(from) ? from : '-';
  const sender = cleanOneLine(name) || '-';
  const header = formatHeader(typ, MSG_HDR_FIELDS, { eventId, projectId: projectId || '-', from: f, target, roleId: roleId || '-', len, sha });
  return { header, body: `${header}\n\nFrom "${sender}" (Workstream-Router)\n\n${norm}`, len, sha, text: norm };
}

export function buildReply({ typ, ref, from, target, reason = null, projectName = null }) {
  const hdr = formatHeader(typ, REPLY_HDR_FIELDS, { ref, from, target });
  if (typ === 'ACK') return `${hdr}\n\naccepted`;
  const pn = reason === 'OCCUPIED' && projectName ? ` project=${cleanOneLine(projectName)}` : '';
  return `${hdr}\n\nreason=${reason}${pn}`;
}

export function parseHeader(line) {
  const vm = typeof line === 'string' ? VER_HDR_RE.exec(line) : null;
  if (!vm) return null;
  const version = Number(vm[1]);
  if (version < 1) return null;
  if (version > 1) return { version, kind: 'future' };
  const rm = REPLY_HDR_RE.exec(line);
  if (rm) return { version: 1, kind: 'reply', typ: rm[1], ...Object.fromEntries(REPLY_HDR_FIELDS.map(([, p], i) => [p, rm[i + 2]])) };
  const mm = MSG_HDR_RE.exec(line);
  if (!mm) return null;
  return { version: 1, kind: 'msg', typ: mm[1], ...Object.fromEntries(MSG_HDR_FIELDS.map(([, p], i) => [p, p === 'len' ? Number(mm[i + 2]) : mm[i + 2]])) };
}

export function exitOf(event) {
  const es = event?.endState;
  if (!es) return 3;
  if (es === 'CONFIRMED' || es === 'REDIRECTED') return 0;
  return (es === 'PROVEN_IN_HISTORY' || es === 'UNVERIFIABLE') ? 4 : 1;
}

export function decide(event, now, { kind = event?.kind ?? 'free' } = {}) {
  if (event.endState) return { action: 'none', endState: event.endState };
  const attempts = event.attempts ?? [], last = attempts.at(-1), lastCls = last ? clsOf(last) : null;
  if (lastCls === 'rejected') {
    return { action: 'finalize', endState: last.status === 403 ? 'FAILED(NO_ACCESS)' : 'FAILED(AUTH)' };
  }
  if (attempts.length >= MAX_ATTEMPTS) {
    if (attempts.every((a) => clsOf(a) === '404')) return { action: 'finalize', endState: 'FAILED(TARGET_GONE)' };
    if (attempts.every((a) => clsOf(a) === 'not_sent')) return { action: 'finalize', endState: 'FAILED(OFFLINE)' };
  }
  const nowMs = toMs(now), deadlineMs = event.deadlineAt ? toMs(event.deadlineAt) : Infinity;
  if (nowMs >= deadlineMs) {
    return !attempts.length ? { action: 'finalize', endState: 'FAILED(NOT_SENT)' } : { action: 'history' };
  }
  const retryable = kind === 'slot' ? (lastCls !== null && lastCls !== 'rejected') : NOT_ACCEPTED.has(lastCls);
  if (retryable && attempts.length < MAX_ATTEMPTS) {
    const dueMs = toMs(last.at) + ATTEMPT_SPACING_MS;
    if (nowMs >= dueMs) return { action: 'retry', attempt: attempts.length + 1, dueAt: new Date(dueMs).toISOString() };
    return { action: 'open', deadlineAt: event.deadlineAt, nextRetryAt: dueMs < deadlineMs ? new Date(dueMs).toISOString() : null };
  }
  return { action: 'open', deadlineAt: event.deadlineAt, nextRetryAt: null };
}

// Allowlists of `unknown` outcomes that certainly did not reach the target:
// HTTP rejections before delivery, and network/TLS errors before a connection stands.
const REFUSED_HTTP_STATUSES = new Set([
  400, 401, 402, 403, 404, 405, 406, 410, 411, 413, 414, 415, 422, 429, 431,
]);
const PRE_CONNECT_ERRNOS = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const REPORT_REFUSAL_TYPES = new Set(['MSG', 'QUESTION', 'ANSWER']);

function isCertainlyNotArrived(a) {
  if (!a || typeof a !== 'object') return false;
  if (NOT_ACCEPTED.has(a.class)) return true;
  if (a.class !== 'unknown') return false;
  if (typeof a.status === 'number' && REFUSED_HTTP_STATUSES.has(a.status)) return true;
  if (!a.status && typeof a.errno === 'string' && PRE_CONNECT_ERRNOS.has(a.errno)) return true;
  return false;
}

export function notArrivedReason(a) {
  if (!isCertainlyNotArrived(a)) return null;
  if (typeof a.status === 'number' && a.status > 0) return `refused by the server (HTTP ${a.status})`;
  if (typeof a.errno === 'string' && a.errno) return `no connection (${a.errno})`;
  return null;
}

function allAttemptsOf(ev) {
  const prev = Array.isArray(ev?.redirects)
    ? ev.redirects.flatMap((r) => (Array.isArray(r?.attempts) ? r.attempts : []))
    : [];
  const cur = Array.isArray(ev?.attempts) ? ev.attempts : [];
  return [...prev, ...cur];
}

export function allNotArrivedReason(ev) {
  const all = allAttemptsOf(ev);
  if (!all.length || !all.every(isCertainlyNotArrived)) return null;
  return notArrivedReason(all.at(-1));
}

export function refusalInfo(ev) {
  if (!ev || ev.endState !== 'UNVERIFIABLE') return null;
  if (!REPORT_REFUSAL_TYPES.has(ev.typ ?? 'MSG')) return null;
  const reason = allNotArrivedReason(ev);
  if (!reason) return null;
  const all = allAttemptsOf(ev);
  const alreadyReported = (ev.typ ?? 'MSG') === 'MSG' && (ev.kind ?? 'free') === 'free'
    && ev.projectId === '-' && all.length === 1 && all[0]?.class === 'unknown';
  return { reason, alreadyReported };
}

export function reportExitOf(report, sentIsSuccess = false) {
  if (sentIsSuccess && report?.refusal) return report.refusal.alreadyReported ? 0 : 1;
  return report?.exit;
}

function classifyError(k, at, err) {
  const isRest = err instanceof RestError;
  const endpoint = isRest && typeof err.endpoint === 'string' && err.endpoint.endsWith('/droid/execute') ? 'execute' : 'messages';
  const status = isRest ? (err.status || null) : null;
  const fallbackFrom = isRest && typeof err.fallbackFrom === 'number' ? err.fallbackFrom : null;
  const errno = isRest ? (err.errno ?? null) : (err?.cause?.code ?? err?.code ?? null);
  let cls = 'unknown';
  if (isRest) {
    if (err.code === 'AUTH') cls = 'rejected';
    else if (err.code === 'NO_KEY' || err.code === 'BAD_BASE') cls = 'not_sent';
    else if (err.code === 'HTTP' && err.status === 429) cls = 'not_sent';
    else if (err.code === 'NETWORK' && NOT_SENT_ERRNOS.has(errno)) cls = 'not_sent';
    else if (fallbackFrom !== null) {
      if (err.code === 'HTTP' && fallbackFrom === 404 && err.status === 404) cls = '404';
      else if (err.code === 'HTTP' && fallbackFrom === 403 && err.status === 403) cls = 'rejected';
    } else if (err.code === 'HTTP' && err.status === 403) cls = 'rejected';
    else if (err.code === 'HTTP' && err.status === 404) cls = '404';
  }
  return fallbackFrom !== null
    ? { k, at, endpoint, class: cls, status, fallbackFrom, errno }
    : { k, at, endpoint, class: cls, status, errno };
}

export async function runAttempt(dir, event, rest, deps, { save, now: attemptNow, holdReports = false, beforeSend } = {}) {
  rest.preflight();
  const now = attemptNow ?? deps.now(), at = now.toISOString();
  const prev = event.attempts ?? [], k = prev.length + 1;
  const firstAttemptAt = k === 1 ? at : event.firstAttemptAt;
  const deadlineAt = k === 1 ? new Date(now.getTime() + DEADLINE_MS).toISOString() : event.deadlineAt;
  const write = save ?? ((ev) => writeJsonAtomic(outboxEventPath(dir, event.eventId, deps), ev, deps));
  const shouldHold = (ev) => (typeof holdReports === 'function' ? holdReports(ev) : Boolean(holdReports));
  const pre = { ...event, firstAttemptAt, deadlineAt, state: 'ATTEMPT', attempts: [...prev, { k, at, endpoint: null, class: null, status: null, errno: null }] };
  await write(pre);
  if (beforeSend && !(await beforeSend(pre))) {
    const aborted = { ...event, state: 'DONE', endState: 'FAILED(DEADLINE)', ...(shouldHold(event) ? { reportPending: true } : {}) };
    await write(aborted);
    return aborted;
  }
  let res;
  try {
    const r = await rest.send(event.target.sessionId, event.body);
    res = { k, at, endpoint: r.endpoint, class: 'accepted', status: r.status, ...(r.fallbackFrom !== undefined ? { fallbackFrom: r.fallbackFrom } : {}), errno: null };
  } catch (err) {
    res = classifyError(k, at, err);
  }
  const post = { ...pre, attempts: [...prev, res] }, dec = decide(post, deps.now());
  const next = dec.action === 'finalize'
    ? { ...post, state: 'DONE', endState: dec.endState, ...(shouldHold(post) ? { reportPending: true } : {}) }
    : { ...post, state: 'OPEN', endState: null };
  try {
    await write(next);
  } catch (err) {
    if (err && typeof err === 'object') err.event = next;
    throw err;
  }
  return next;
}

export async function sendOne(dir, { eventId, target, from, name, text, projectId = '-' }, rest, deps) {
  const id = eventId ?? deps.randomUUID();
  const pid = projectId || '-';
  const { header, body } = buildMessage({ typ: 'MSG', eventId: id, projectId: '-', from, target: target.sessionId, roleId: '-', name, text });
  return runAttempt(dir, {
    formatVersion: FORMAT_VERSION, eventId: id, typ: 'MSG', kind: 'free',
    projectId: pid,
    target: { sessionId: target.sessionId, name: target.name },
    header, body, createdAt: deps.now().toISOString(), firstAttemptAt: null, deadlineAt: null, attempts: [], state: 'PLANNED', endState: null, log: [],
  }, rest, deps);
}

// One history read per event; an unreadable history counts as not provable.
export async function checkHistory(rest, event) {
  try {
    const list = extractMessages((await rest.getMessages(event.target.sessionId, { role: 'user', limit: 50 })).data);
    if (Array.isArray(list) && list.some((m) => m?.role === 'user' && msgText(m).split('\n').some((l) => l.replace(/\r$/, '') === event.header))) {
      return 'PROVEN_IN_HISTORY';
    }
  } catch {}
  return 'UNVERIFIABLE';
}

export function recordReply(event, reply, now, { allowLateAck = false, clearPending = false } = {}) {
  const { typ, reason = null } = reply ?? {};
  if (typ !== 'ACK' && typ !== 'NACK') throw new TypeError('reply typ must be ACK or NACK');
  if (typ === 'NACK' ? (typeof reason !== 'string' || !REASON_RE.test(reason)) : (reason !== null && (typeof reason !== 'string' || !REASON_RE.test(reason)))) {
    throw new TypeError('invalid reply reason');
  }
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const log = [...(event.log ?? []), { at, typ, reason }];
  let base = event;
  if (clearPending && Object.hasOwn(event, 'reportPending')) {
    const { reportPending: _rp, ...rest } = event;
    base = rest;
  }
  if (base.endState) {
    if (allowLateAck && base.typ === 'MAIN_SWITCH' && typ === 'ACK') {
      return { ...base, state: 'DONE', endState: 'CONFIRMED', log };
    }
    return { ...base, log };
  }
  if (typ === 'ACK') return { ...base, state: 'DONE', endState: 'CONFIRMED', log };
  if (reason === 'DAMAGED') return { ...base, log };
  return { ...base, state: 'DONE', endState: `FAILED(REJECTED:${reason})`, log };
}

export async function applyReply(dir, eventId, reply, deps, { reader = null } = {}) {
  const cur = await readOutboxRecord(dir, eventId, deps);
  if (cur === null) return null;
  const owner = outboxOwnerOf(cur);
  const clearPending = Boolean(cur.reportPending && owner && typeof reader === 'string' && reader && eqId(owner, reader));
  const next = recordReply(cur, reply, deps.now(), { clearPending });
  await writeJsonAtomic(outboxEventPath(dir, eventId, deps), next, deps);
  return next;
}

export const scanOutbox = (dir, deps) => scanOutboxRecords(dir, deps);

const isOutboxFirst = (ev) => Boolean(ev?.catchUp === true && ev.state === 'PLANNED' && !(ev.attempts?.length));
export const hasValidProjectId = (ev) => typeof ev?.projectId === 'string' && (ev.projectId === '-' || UUID_RE.test(ev.projectId));

export function selectDue(events, now, { kind, checkProjectId = false } = {}) {
  const deadlines = [], firsts = [], retries = [];
  for (const ev of events) {
    if (ev.endState) continue;
    if (checkProjectId && !hasValidProjectId(ev)) {
      deadlines.push({ ev, dec: { action: 'finalize', endState: 'FAILED(LEGACY_ENTRY)' } });
      continue;
    }
    if (isOutboxFirst(ev)) { firsts.push({ ev }); continue; }
    const dec = decide(ev, now, { kind });
    if (dec.action === 'history' || dec.action === 'finalize') deadlines.push({ ev, dec });
    else if (dec.action === 'retry') retries.push({ ev, dec, dueMs: toMs(dec.dueAt) });
  }
  firsts.sort((a, b) => String(a.ev.createdAt).localeCompare(String(b.ev.createdAt)) || a.ev.eventId.localeCompare(b.ev.eventId));
  retries.sort((a, b) => a.dueMs - b.dueMs || String(a.ev.createdAt).localeCompare(String(b.ev.createdAt)) || a.ev.eventId.localeCompare(b.ev.eventId));
  return { deadlines, firsts, retries };
}

export async function isOutboxBlocked(dir, ev, deps) {
  if (!ev || ev.endState || ev.typ === 'HANDOFF_OK' || !hasValidProjectId(ev) || ev.projectId === '-') {
    return false;
  }
  const p = await readProjectRecord(dir, ev.projectId, deps);
  if (p === null) return ev.typ !== 'QUESTION';
  return !mayWrite(p);
}

export async function filterUnblockedOutbox(dir, events, deps) {
  const out = [];
  for (const ev of events) {
    if (!ev.endState && await isOutboxBlocked(dir, ev, deps)) continue;
    out.push(ev);
  }
  return out;
}

export function outboxOwnerOf(ev) {
  const hdr = parseHeader(ev?.header);
  return hdr?.kind === 'msg' && hdr.from && hdr.from !== '-' ? hdr.from : null;
}

function graceOverAtMs(ev) {
  const dl = toMs(ev?.deadlineAt);
  if (Number.isFinite(dl)) return dl + OWNER_GRACE_MS;
  const cr = toMs(ev?.createdAt);
  if (Number.isFinite(cr)) return cr + DEADLINE_MS + OWNER_GRACE_MS;
  return -Infinity;
}

export function reportDecision(ev, ownerId, ctx, now = ctx?.deps?.now?.()) {
  if (ctx?.holdReports) return { report: false, foreign: false, sentBy: null };
  if (ctx?.takeAll) return { report: true, foreign: false, sentBy: null };
  const owner = typeof ownerId === 'string' && ownerId && ownerId !== '-' ? ownerId : null;
  const reader = typeof ctx?.ownId === 'string' ? ctx.ownId : '';
  if (!owner || (reader && eqId(owner, reader))) return { report: true, foreign: false, sentBy: null };
  if (ctx?.cmd !== 'uninstall' && toMs(now) >= graceOverAtMs(ev)) {
    return { report: true, foreign: true, sentBy: outboxOwnerOf(ev) ?? owner };
  }
  return { report: false, foreign: true, sentBy: null };
}

export function makeReport(ev, { foreign = false, sentBy = null } = {}) {
  const refusal = refusalInfo(ev);
  return {
    eventId: ev.eventId,
    typ: ev.typ,
    target: ev.target,
    endState: ev.endState,
    exit: exitOf(ev),
    ...(refusal ? { refusal } : {}),
    ...(foreign ? { foreign: true } : {}),
    ...(sentBy ? { sentBy } : {}),
  };
}

export async function runDueAttempt(dir, ev, ownerId, ctx, { save } = {}) {
  const d = ctx.deps;
  let rdec = null;
  const decideFor = (e) => (rdec = reportDecision(e, ownerId, ctx, d.now()));
  try {
    const next = await runAttempt(dir, ev, ctx.rest, d, {
      save,
      holdReports: (e) => !decideFor(e).report,
    });
    if (!next.endState) return null;
    const dec = rdec ?? reportDecision(next, ownerId, ctx, d.now());
    return ctx.holdReports || dec.report ? makeReport(next, dec) : null;
  } catch (err) {
    if (err && typeof err === 'object' && err.event) {
      const dec = rdec ?? reportDecision(err.event, ownerId, ctx, d.now());
      if (!dec.report) delete err.event;
      else if (dec.foreign) err.event = { ...err.event, foreign: true, sentBy: dec.sentBy };
    }
    throw err;
  }
}

export async function finalizeBlockedOutbox(ctx, { silentBusy = false, includeInvalidProject = false } = {}) {
  const candidates = [];
  for (const ev of ctx.outbox ?? []) {
    if (ev.endState) continue;
    if ((includeInvalidProject && !hasValidProjectId(ev)) || await isOutboxBlocked(ctx.dir, ev, ctx.deps)) {
      candidates.push(ev.eventId);
    }
  }
  if (!candidates.length) return [];
  const finalized = [];
  let changed = false;
  try {
    const res = await withState(ctx.argv, ctx.deps, async ({ dir }) => {
      for (const id of candidates) {
        const ev = await readOutboxRecord(dir, id, ctx.deps);
        if (!ev || ev.endState) continue;
        const invalidProject = includeInvalidProject && !hasValidProjectId(ev);
        if (!invalidProject && !(await isOutboxBlocked(dir, ev, ctx.deps))) continue;
        const endState = invalidProject ? 'FAILED(LEGACY_ENTRY)' : 'FAILED(CLOSING)';
        const dec = reportDecision(ev, outboxOwnerOf(ev), ctx, ctx.deps.now());
        const next = { ...ev, state: 'DONE', endState, ...(dec.report ? {} : { reportPending: true }) };
        await writeJsonAtomic(outboxEventPath(dir, id, ctx.deps), next, ctx.deps);
        changed = true;
        if (ctx.holdReports || dec.report) finalized.push(makeReport(next, dec));
      }
      return finalized;
    });
    if (changed && !res.length && Array.isArray(ctx.outbox)) ctx.outbox = await scanOutbox(ctx.dir, ctx.deps);
    return res;
  } catch (err) {
    if (silentBusy && err instanceof StateError && err.code === 'LOCK_BUSY') return [];
    if (!ctx.holdReports && finalized.length && err && typeof err === 'object') {
      err.reports = [...finalized, ...(err.reports ?? [])];
    }
    throw err;
  }
}

export async function listDue(ctx, { cap = MAX_DUE_RETRIES } = {}) {
  const unblocked = await filterUnblockedOutbox(ctx.dir, ctx.outbox ?? [], ctx.deps);
  const { deadlines, firsts, retries } = selectDue(unblocked, ctx.deps.now(), { checkProjectId: true });
  const cappedFirsts = firsts.slice(0, cap);
  const rem = Math.max(0, cap - cappedFirsts.length);
  return [
    ...deadlines.map(({ ev, dec }) => ({ id: ev.eventId, summary: `deadline e=${ev.eventId} ${ev.typ ?? 'MSG'} to "${ev.target?.name ?? '-'}": ${dec.action === 'history' ? 'history check' : dec.endState}` })),
    ...cappedFirsts.map(({ ev }) => ({ id: ev.eventId, summary: `send e=${ev.eventId} ${ev.typ ?? 'MSG'} to "${ev.target?.name ?? '-'}": attempt 1/${MAX_ATTEMPTS}` })),
    ...retries.slice(0, rem).map(({ ev, dec }) => ({ id: ev.eventId, summary: `retry e=${ev.eventId} ${ev.typ ?? 'MSG'} to "${ev.target?.name ?? '-'}": attempt ${dec.attempt}/${MAX_ATTEMPTS}` })),
  ];
}

export async function takeHeldReportsLocked(dir, ctx) {
  const out = [];
  try {
    for (const ev of await scanOutbox(dir, ctx.deps)) {
      if (!ev.reportPending) continue;
      const dec = reportDecision(ev, outboxOwnerOf(ev), ctx, ctx.deps.now());
      if (!dec.report) continue;
      const { reportPending, ...rest } = ev;
      await writeJsonAtomic(outboxEventPath(dir, ev.eventId, ctx.deps), rest, ctx.deps);
      out.push(makeReport(rest, dec));
    }
  } catch (err) { err.reports = [...out, ...(err.reports ?? [])]; throw err; }
  return out;
}

// Results saved without printing; the owner (or any session after the grace period) takes them once.
export async function takeHeldReports(ctx) {
  const now = ctx.deps.now();
  const canTake = (ev) => Boolean(ev.reportPending) && reportDecision(ev, outboxOwnerOf(ev), ctx, now).report;
  if (!(ctx.outbox ?? await scanOutbox(ctx.dir, ctx.deps)).some(canTake)) return [];
  return withState(ctx.argv, ctx.deps, ({ dir }) => takeHeldReportsLocked(dir, ctx));
}

export async function processDue(ctx) {
  ctx.outboxRetriesUsed = 0;
  const unblocked = await filterUnblockedOutbox(ctx.dir, ctx.outbox ?? [], ctx.deps);
  const { deadlines, firsts, retries } = selectDue(unblocked, ctx.deps.now(), { checkProjectId: true });
  if (!deadlines.length && !firsts.length && !retries.length) return [];
  const reports = [];
  try {
    return await withState(ctx.argv, ctx.deps, async ({ dir }) => {
      const finish = async (ev, endState) => {
        const dec = reportDecision(ev, outboxOwnerOf(ev), ctx, ctx.deps.now());
        const next = { ...ev, state: 'DONE', endState, ...(dec.report ? {} : { reportPending: true }) };
        await writeJsonAtomic(outboxEventPath(dir, ev.eventId, ctx.deps), next, ctx.deps);
        if (ctx.holdReports || dec.report) reports.push(makeReport(next, dec));
      };
      const load = async (id) => {
        const ev = await readOutboxRecord(dir, id, ctx.deps);
        if (!ev || ev.endState) return null;
        if (!hasValidProjectId(ev)) { await finish(ev, 'FAILED(LEGACY_ENTRY)'); return null; }
        if (await isOutboxBlocked(dir, ev, ctx.deps)) { await finish(ev, 'FAILED(CLOSING)'); return null; }
        return ev;
      };
      const decideOrFinish = async (ev) => {
        const dec = decide(ev, ctx.deps.now());
        if (dec.action === 'history') await finish(ev, await checkHistory(ctx.rest, ev));
        else if (dec.action === 'finalize') await finish(ev, dec.endState);
        return dec.action;
      };
      for (const { ev: cand } of deadlines) {
        if (ctx.overBudget?.()) break;
        const ev = await load(cand.eventId);
        if (ev) await decideOrFinish(ev);
      }
      const sends = [...firsts.map((x) => ({ ev: x.ev, first: true })), ...retries];
      for (const { ev: cand, first } of sends) {
        if (ctx.outboxRetriesUsed >= MAX_DUE_RETRIES || ctx.overBudget?.()) break;
        const ev = await load(cand.eventId);
        if (!ev) continue;
        if (first) {
          if (!isOutboxFirst(ev)) continue;
        } else if (await decideOrFinish(ev) !== 'retry') {
          continue;
        }
        ctx.outboxRetriesUsed += 1;
        const rep = await runDueAttempt(dir, ev, outboxOwnerOf(ev), ctx);
        if (rep) reports.push(rep);
      }
      return reports;
    });
  } catch (err) {
    if (err && typeof err === 'object') err.reports = reports;
    throw err;
  }
}
