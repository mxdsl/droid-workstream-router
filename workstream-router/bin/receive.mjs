import { UNSAFE_CHAR_RE } from './rest.mjs';
import {
  FORMAT_VERSION, StateError, isPlainObject, isProjectOpen, outboxEventPath, readJsonOrNull, readOutboxRecord, readProjectRecord,
  readSessionRecord, scanProjectRecords, sessionPath, updateJson, withState, writeJsonAtomic,
} from './state.mjs';
import { UUID_RE, applyReply, buildMessage, buildReply, exitOf, normalizeText, outboxOwnerOf, parseHeader, recordReply, runAttempt, scanOutbox } from './delivery.mjs';

const FROM_RE = /^From "(.+)" \(Workstream-Router\)$/;
const NACK_BODY_RE = /^reason=([A-Z_]{1,32})(?: project=([^\n]+))?$/;
const ASSIGN_LINE_RE = /^(?:project=(.+?)\s+)?mainHost=(\S+)\s+until=(\S+)\s*$/;
const HANDOFF_LINE_RE = /^(?:project=(.+?)\s+)?mainHost=(\S+)\s+until=(\S+)\s+handoff=(\S+)\s+seq=([1-9]\d*)\s*$/;
export const HANDOFF_REF_RE = /^handoff=(\S+)\s+seq=([1-9]\d*)$/;
const MAIN_SWITCH_LINE_RE = /^main_switch=(\S+)\s+new_main=(\S+)\s+mainHost=(\S+)\s*$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MEMBER_TYPES = new Set(['WORK', 'RELEASE', 'ANSWER']);
const MAX_HANDOFF_UNTIL_MS = 2 * 60 * 60 * 1000;
export const HANDOFF_DATA_MAX_BYTES = 48000;
export const D1_KEYS = ['task', 'status', 'work_state_ref', 'evidence_ref', 'next_step'];
export const MAIN_EXTRA_KEYS = ['project_rules', 'user_questions', 'approvals'];
const D2_KEYS = new Set([...D1_KEYS, 'handoff_id', 'seq', 'project', 'role', 'predecessor', 'successor', 'open_questions', 'more_questions']);
const D2_MAIN_KEYS = new Set([...D2_KEYS, ...MAIN_EXTRA_KEYS, 'seats']);
const MAX_MAIN_SEATS = 200;
const MAX_SEAT_NAME_POINTS = 80;
const D1_BAD_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cs}/u;
const D1_STATUS_BAD_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]|\p{Cs}/u;

const eqId = (a, b) => typeof a === 'string' && typeof b === 'string'
  && (UUID_RE.test(a) && UUID_RE.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b);
const memberFrom = (u) => ({
  projectId: u.projectId, roleId: u.roleId, mainSessionId: u.mainSessionId,
  mainHost: u.mainHost, projectName: u.projectName, handoffId: u.handoffId,
});

export const validateD1Value = (k, v) => typeof v === 'string' && v.trim().length > 0
  && Buffer.byteLength(v, 'utf8') <= (k === 'status' ? 8000 : 1000)
  && !(k === 'status' ? D1_STATUS_BAD_RE : D1_BAD_RE).test(v);
export const validateMainExtra = (k, v) => typeof v === 'string' && v.trim().length > 0
  && Buffer.byteLength(v, 'utf8') <= (k === 'project_rules' ? 8000 : 4000) && !D1_STATUS_BAD_RE.test(v);
const isValidSeatName = (name) => {
  if (typeof name !== 'string' || !name.trim()) return false;
  const pts = Array.from(name);
  if (pts.length < 1 || pts.length > MAX_SEAT_NAME_POINTS) return false;
  UNSAFE_CHAR_RE.lastIndex = 0;
  return !UNSAFE_CHAR_RE.test(name) && !/\p{Cs}/u.test(name);
};
async function readProjectForReceive(dir, projectId, d) {
  if (!UUID_RE.test(projectId)) return null;
  return readProjectRecord(dir, projectId, d);
}

export function isHandoffLive(u, now) {
  if (!isPlainObject(u)) return false;
  if (u.phase === 'CONFIRMED') return true;
  if (u.phase !== 'OFFER' && u.phase !== 'RECORD') return false;
  const untilMs = Date.parse(u.until), nowMs = now instanceof Date ? now.getTime() : Number(now);
  return Number.isFinite(untilMs) && nowMs < untilMs + 10 * 60 * 1000;
}
export const liveHandoff = (s, now) => (isHandoffLive(s?.handoff, now) ? s.handoff : null);

export async function isMainReservationCompleted(dir, sid, u, d) {
  if (u?.kind !== 'main' || !UUID_RE.test(u.projectId ?? '')) return false;
  const p = await readProjectRecord(dir, u.projectId, d);
  if (!p || !eqId(p.main?.sessionId, sid)) return false;
  return (p.handoffs ?? []).some((h) => h.kind === 'main' && eqId(h.handoffId, u.handoffId) && h.state === 'SWITCHED' && eqId(h.to, sid));
}

export async function liveHandoffReservation(dir, sid, sess, now, d) {
  const u = liveHandoff(sess, now);
  return u && (await isMainReservationCompleted(dir, sid, u, d)) ? null : u;
}

export function parseIncoming(raw) {
  const lines = normalizeText(raw).split('\n');
  const hdr = parseHeader(lines[0]);
  if (!hdr) return null;
  if (hdr.kind === 'future') return hdr;

  if (hdr.kind === 'reply') {
    const { typ, ref, from, target } = hdr;
    if (!UUID_RE.test(ref) || !UUID_RE.test(from) || !UUID_RE.test(target)) return null;
    if (lines.length < 3 || lines[1] !== '') return null;
    const body = lines.slice(2).join('\n').trim();
    if (typ === 'ACK') return body === 'accepted' ? { ...hdr, reason: null, projectName: null } : null;
    const gm = NACK_BODY_RE.exec(body);
    return gm ? { ...hdr, reason: gm[1], projectName: gm[2] ?? null } : null;
  }

  const { typ, eventId, projectId, from, target, roleId, len, sha } = hdr;
  if (typ === 'ACK' || typ === 'NACK') return null;
  if (!UUID_RE.test(eventId) || !UUID_RE.test(target) || (from !== '-' && !UUID_RE.test(from))) return null;
  if (!Number.isSafeInteger(len)) return null;

  const fromMatch = lines.length >= 5 && lines[1] === '' && lines[3] === '' ? FROM_RE.exec(lines[2]) : null;
  let name = null, text = null, damaged = true;
  if (fromMatch) {
    name = fromMatch[1];
    text = lines.slice(4).join('\n');
    const buf = Buffer.from(text, 'utf8');
    if (buf.length > len && buf.subarray(len).every((b) => b === 0x0a)) text = buf.subarray(0, len).toString('utf8');
    const rebuilt = buildMessage({ typ, eventId, projectId, from, target, roleId, name, text });
    damaged = rebuilt.len !== len || rebuilt.sha !== sha;
  }
  return { ...hdr, name, text, damaged };
}

export const readSession = (dir, ownId, d) => readSessionRecord(dir, ownId, d);

export async function findActiveMainProject(dir, ownId, d) {
  const projects = await scanProjectRecords(dir, d);
  return projects.find((data) => eqId(data.main?.sessionId, ownId) && isProjectOpen(data)) ?? null;
}

const parseIsoUtc = (s) => {
  const ms = ISO_UTC_RE.test(s) ? Date.parse(s) : NaN;
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(s.slice(0, 19)) ? ms : NaN;
};

function parseAssignLine(text, withHandoff = false) {
  const m = (withHandoff ? HANDOFF_LINE_RE : ASSIGN_LINE_RE).exec(String(text ?? '').split('\n')[0]);
  const untilMs = m ? parseIsoUtc(m[3]) : NaN;
  if (!m || !Number.isFinite(untilMs)) return null;
  if (!withHandoff) return { projectName: (m[1] ?? '').trim(), mainHost: m[2], until: m[3], untilMs };
  const seq = Number(m[5]);
  return UUID_RE.test(m[4]) && Number.isSafeInteger(seq) && seq >= 1
    ? { projectName: (m[1] ?? '').trim(), mainHost: m[2], until: m[3], untilMs, handoffId: m[4], seq } : null;
}

function parseMainSwitchLine(text) {
  const lines = String(text ?? '').split('\n');
  if (lines.length < 2) return null;
  const m = MAIN_SWITCH_LINE_RE.exec(lines[1]);
  if (!m || !UUID_RE.test(m[1]) || !UUID_RE.test(m[2]) || !m[3]) return null;
  return { handoffId: m[1], newMain: m[2], mainHost: m[3] };
}

function parseHandoffData(msg, u, ownId) {
  const txt = String(msg.text ?? ''), lines = txt.split('\n');
  if (Buffer.byteLength(txt, 'utf8') > HANDOFF_DATA_MAX_BYTES || lines.length !== 3 || lines[1] !== '') return null;
  const hm = HANDOFF_REF_RE.exec(lines[0]);
  if (!hm || !eqId(hm[1], u.handoffId) || Number(hm[2]) !== u.seq) return null;
  let rec;
  try { rec = JSON.parse(lines[2]); } catch { return null; }
  const isMain = u.kind === 'main', allowed = isMain ? D2_MAIN_KEYS : D2_KEYS;
  if (!isPlainObject(rec) || Object.keys(rec).some((k) => !allowed.has(k)) || D1_KEYS.some((k) => !validateD1Value(k, rec[k]))) return null;
  if (!eqId(rec.handoff_id, u.handoffId) || rec.seq !== u.seq || !eqId(rec.project, u.projectId) || !eqId(rec.role, u.roleId)
    || !eqId(rec.successor, ownId) || typeof rec.predecessor !== 'string' || !UUID_RE.test(rec.predecessor)) return null;
  if (!Array.isArray(rec.open_questions) || rec.open_questions.length > 50 || rec.open_questions.some((q) => !isPlainObject(q)
    || typeof q.question !== 'string' || !q.question || typeof q.excerpt !== 'string' || Buffer.byteLength(q.excerpt, 'utf8') > 300)) return null;
  if (rec.more_questions !== undefined && (!Number.isSafeInteger(rec.more_questions) || rec.more_questions < 0)) return null;
  if (isMain) {
    if (MAIN_EXTRA_KEYS.some((k) => !validateMainExtra(k, rec[k]))) return null;
    if (!Array.isArray(rec.seats) || rec.seats.length > MAX_MAIN_SEATS) return null;
    for (const pl of rec.seats) {
      if (!isPlainObject(pl) || Object.keys(pl).some((k) => k !== 'role' && k !== 'name' && k !== 'session')) return null;
      if (typeof pl.role !== 'string' || !UUID_RE.test(pl.role) || typeof pl.session !== 'string' || !UUID_RE.test(pl.session)) return null;
      if (!isValidSeatName(pl.name)) return null;
    }
  }
  return rec;
}

const findKey = (obj, key) => {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const lo = key.toLowerCase(), k = Object.keys(obj).find((x) => x.toLowerCase() === lo);
  return k !== undefined ? obj[k] : undefined;
};

// Older versions may still store other case spellings, so read the max across all spellings and collapse on write.
const maxHandoffSeq = (seqMap, key) => {
  if (!isPlainObject(seqMap)) return undefined;
  const lo = key.toLowerCase();
  let best;
  for (const [k, v] of Object.entries(seqMap)) {
    if (k.toLowerCase() === lo && Number.isSafeInteger(v) && v >= 1 && (best === undefined || v > best)) best = v;
  }
  return best;
};
const mergeHandoffSeq = (seqMap, key, val) => {
  const lo = key.toLowerCase();
  const entries = isPlainObject(seqMap) ? Object.entries(seqMap).filter(([k]) => k.toLowerCase() !== lo) : [];
  entries.push([lo, val]);
  return Object.fromEntries(entries);
};

const isPrevMainOf = (m, sid) => Array.isArray(m?.previousMains) && m.previousMains.some((v) => eqId(v, sid));
const matchRole = (b, msg) => b && msg.projectId !== '-' && msg.from !== '-' && msg.roleId !== '-'
  && eqId(b.projectId, msg.projectId) && eqId(b.mainSessionId, msg.from) && eqId(b.roleId, msg.roleId);
const matchMemberRole = (m, msg) => Boolean(m && msg.projectId !== '-' && msg.from !== '-' && msg.roleId !== '-'
  && eqId(m.projectId, msg.projectId) && eqId(m.roleId, msg.roleId)
  && (eqId(m.mainSessionId, msg.from) || isPrevMainOf(m, msg.from)));

function busyNack(session, activeProject, liveU, allowSameRoleMsg = null) {
  if (session?.membership) return { action: 'nack', reason: 'OCCUPIED', projectName: session.membership.projectName ?? session.membership.projectId };
  if (activeProject) return { action: 'nack', reason: 'OCCUPIED', projectName: activeProject.name ?? activeProject.projectId };
  if (liveU && (!allowSameRoleMsg || !eqId(liveU.projectId, allowSameRoleMsg.projectId) || !eqId(liveU.roleId, allowSameRoleMsg.roleId))) {
    return { action: 'nack', reason: 'OCCUPIED', projectName: liveU.projectName ?? liveU.projectId };
  }
  return null;
}

function evaluateMessage(msg, session, activeProject, now, ownId, targetProj = null) {
  const hit = findKey(session?.ledger, msg.eventId);
  if (hit) return { action: 'dup', entry: hit };
  const liveU = liveHandoff(session, now);
  if (msg.typ === 'ASSIGN' || msg.typ === 'HANDOFF') {
    const isH = msg.typ === 'HANDOFF', info = parseAssignLine(msg.text, isH);
    const badIds = isH ? (!UUID_RE.test(msg.projectId) || !UUID_RE.test(msg.from) || !UUID_RE.test(msg.roleId))
      : [msg.projectId, msg.from, msg.roleId].includes('-');
    const nowMs = now.getTime();
    if (!info || !(nowMs < info.untilMs) || (isH && info.untilMs > nowMs + MAX_HANDOFF_UNTIL_MS) || badIds) {
      return { action: 'nack', reason: 'UNASSIGNED' };
    }
    const busy = busyNack(session, activeProject, liveU, isH ? msg : null);
    if (busy) return busy;
    if (!isH) {
      return { action: 'accept', membership: { projectId: msg.projectId, roleId: msg.roleId, mainSessionId: msg.from, mainHost: info.mainHost, projectName: info.projectName || msg.projectId } };
    }
    const isMainOffer = Boolean(targetProj && eqId(targetProj.main?.roleId, msg.roleId));
    if (isMainOffer) {
      const validMainOffer = isProjectOpen(targetProj)
        && eqId(targetProj.main?.sessionId, msg.from)
        && (targetProj.handoffs ?? []).some(
          (h) => h.kind === 'main' && eqId(h.handoffId, info.handoffId) && eqId(h.to, ownId) && h.state === 'OFFER',
        );
      if (!validMainOffer) return { action: 'nack', reason: 'UNASSIGNED' };
    }
    const seqKey = `${msg.projectId}/${msg.roleId}`.toLowerCase(), prevSeq = maxHandoffSeq(session?.handoffSeq, seqKey);
    if (prevSeq !== undefined && info.seq <= prevSeq) return { action: 'nack', reason: 'STALE' };
    return {
      action: 'accept', handoffSeqKey: seqKey, handoffSeqVal: info.seq,
      handoff: {
        ...(isMainOffer ? { kind: 'main' } : {}),
        handoffId: info.handoffId, seq: info.seq, projectId: msg.projectId, roleId: msg.roleId,
        mainSessionId: msg.from, mainHost: info.mainHost, projectName: info.projectName || msg.projectId,
        until: info.until, phase: 'OFFER', record: null, ok: [],
      },
    };
  }
  if (msg.typ === 'HANDOFF_DATA') {
    const rec = liveU?.phase === 'OFFER' && matchRole(liveU, msg) ? parseHandoffData(msg, liveU, ownId) : null;
    return rec ? { action: 'accept', handoff: { ...liveU, phase: 'RECORD', record: rec } } : { action: 'nack', reason: 'UNASSIGNED' };
  }
  if (msg.typ === 'MAIN_SWITCH') {
    const m = session?.membership, info = parseMainSwitchLine(msg.text);
    const base = m ?? (liveU?.phase === 'CONFIRMED' && !liveU.kind ? memberFrom(liveU) : null);
    if (!base || !info) return { action: 'nack', reason: 'UNASSIGNED' };
    if (matchRole(base, msg) && !eqId(info.newMain, msg.from) && !isPrevMainOf(base, info.newMain)) {
      const prev = Array.isArray(base.previousMains) ? base.previousMains : [];
      const previousMains = prev.some((v) => eqId(v, msg.from)) ? prev : [...prev, msg.from];
      return {
        action: 'accept', mainSwitch: info, replyTo: info.newMain, ...(m ? {} : { clearHandoff: true }),
        membership: { ...base, mainSessionId: info.newMain, mainHost: info.mainHost, previousMains, mainSwitchId: info.handoffId },
      };
    }
    if (m && eqId(m.projectId, msg.projectId) && eqId(m.roleId, msg.roleId)
      && eqId(m.mainSessionId, info.newMain) && isPrevMainOf(m, msg.from) && eqId(m.mainSwitchId, info.handoffId)) {
      return { action: 'accept', mainSwitch: info, replyTo: info.newMain };
    }
    return { action: 'nack', reason: 'UNASSIGNED' };
  }
  // Not authentication: one user holds one API key for all sessions, the router grants no rights, and
  // `f` is text chosen by the sender. This comparison only routes: it rejects stale or misdirected messages.
  if (MEMBER_TYPES.has(msg.typ)) {
    if (matchMemberRole(session?.membership, msg)) return { action: 'accept', clearMembership: msg.typ === 'RELEASE' };
    if (liveU?.phase === 'CONFIRMED' && matchRole(liveU, msg)) {
      return msg.typ === 'RELEASE' ? { action: 'accept', clearMembership: true, clearHandoff: true }
        : { action: 'accept', clearHandoff: true, membership: memberFrom(liveU) };
    }
    return { action: 'nack', reason: 'UNASSIGNED' };
  }
  if (msg.typ === 'MSG') return { action: 'accept' };
  if (msg.typ === 'QUESTION' || msg.typ === 'HANDOFF_OK') return { action: 'nack', reason: 'UNASSIGNED' };
  return { action: 'nack', reason: 'UNKNOWN_TYPE' };
}

export function presentMessage(msg, dec, out, safeText) {
  if (msg.typ === 'HANDOFF' && dec?.handoff) {
    out(safeText(`receive: HANDOFF e=${msg.eventId} project="${dec.handoff.projectName}" role=${dec.handoff.roleId}: waiting for the handoff record`));
    return;
  }
  if (msg.typ === 'HANDOFF_DATA' && dec?.handoff?.record) {
    const u = dec.handoff, isMain = u.kind === 'main';
    out(safeText(`receive: HANDOFF_DATA e=${msg.eventId} project="${u.projectName}" role=${u.roleId}`));
    for (const k of (isMain ? [...D1_KEYS, ...MAIN_EXTRA_KEYS] : D1_KEYS)) out(safeText(`${k}: ${u.record[k]}`, true));
    if (isMain) {
      for (const pl of u.record.seats ?? []) {
        out(safeText(`seat ${pl.role.slice(0, 8).toLowerCase()} "${pl.name}" session=${pl.session}`));
      }
    }
    for (const q of u.record.open_questions ?? []) out(safeText(`open_question ${q.question}: ${q.excerpt}`, true));
    if (u.record.more_questions > 0) out(`more_questions: ${u.record.more_questions}`);
    const id8 = u.handoffId.slice(0, 8);
    out(isMain
      ? `Check that you can reach work_state_ref, tell the user which user questions and approvals you take over, then run \`wsr handoff confirm ${id8}\`. The previous main stays responsible until the main switches.`
      : `Check that you can reach work_state_ref, then run \`wsr handoff confirm ${id8}\`. The predecessor stays responsible until the main switches.`);
    return;
  }
  if (msg.typ === 'MAIN_SWITCH' && dec?.mainSwitch) {
    const pName = dec.projectName ?? msg.projectId;
    out(safeText(`receive: MAIN_SWITCH e=${msg.eventId} project="${pName}": main is now ${dec.mainSwitch.newMain}; ${dec.redirectedIds?.length ?? 0} open questions redirected`));
    for (const line of msg.text.split('\n')) out(safeText(line));
    return;
  }
  out(safeText(`receive: ${msg.typ} e=${msg.eventId} from "${msg.name}"`));
  for (const line of msg.text.split('\n')) out(safeText(line));
}

export async function sendReply(rest, target, replyText, stored, err) {
  try { await rest.send(target, replyText); return true; } catch (e) {
    err(stored
      ? `receive: reply was not sent (${e?.message ?? e}); run the same receive again to send the stored reply`
      : `receive: reply was not sent (${e?.message ?? e})`);
    return false;
  }
}

async function handleReply(ctx, reply, { out, outEvent, safeText, formatEventLine }) {
  const { dir, ownId, deps: d } = ctx;
  const evPre = await readJsonOrNull(d.fs, outboxEventPath(dir, reply.ref, d));
  if (evPre !== null && evPre.formatVersion !== FORMAT_VERSION) throw new StateError('FORMATVERSION', 5, 'Unsupported format version');
  if (evPre === null || !eqId(evPre.target?.sessionId, reply.from)) {
    out(safeText(`receive: unknown ref=${reply.ref}`));
    return { exit: 0, consumed: false };
  }
  const { ev, detached, handoffMsg } = await withState(ctx.argv, d, async ({ dir: sdir }) => {
    const curEv = await readJsonOrNull(d.fs, outboxEventPath(sdir, reply.ref, d));
    if (curEv !== null && curEv.formatVersion !== FORMAT_VERSION) throw new StateError('FORMATVERSION', 5, 'Unsupported format version');
    if (curEv === null || !eqId(curEv.target?.sessionId, reply.from)) return { ev: null, detached: null, handoffMsg: null };
    const clearPending = async (ev) => {
      if (!ev?.reportPending || !eqId(outboxOwnerOf(ev), ownId)) return ev;
      const { reportPending: _rp, ...rest } = ev;
      await writeJsonAtomic(outboxEventPath(sdir, ev.eventId, d), rest, d); return rest;
    };
    if (curEv.typ === 'HANDOFF_OK') {
      const u = liveHandoff(await readSession(sdir, ownId, d), d.now());
      let msg = null;
      if (u?.phase === 'CONFIRMED' && eqId(u.mainSessionId, reply.from) && (u.ok ?? []).some((id) => eqId(id, reply.ref))) {
        if (reply.typ === 'ACK') {
          if (u.kind === 'main') {
            await updateJson(sessionPath(sdir, ownId, d), () => ({ handoff: undefined }), d);
            msg = `handoff: this session is now the main of project "${u.projectName ?? u.projectId}"`;
          } else {
            await updateJson(sessionPath(sdir, ownId, d), () => ({ membership: memberFrom(u), handoff: undefined }), d);
            msg = `handoff: this session now holds role ${u.roleId}`;
          }
        } else if (reply.typ === 'NACK' && (reply.reason === 'HANDOFF_DISCARDED' || reply.reason === 'UNASSIGNED')) {
          await updateJson(sessionPath(sdir, ownId, d), () => ({ handoff: undefined }), d);
          msg = `handoff: cancelled (${reply.reason})`;
        } else if (reply.typ === 'NACK' && reply.reason === 'UNKNOWN_TYPE') {
          msg = "handoff: the main's router no longer knows handoffs; wait for a message from the main";
        }
      }
      return { ev: await clearPending(await applyReply(sdir, reply.ref, { typ: reply.typ, reason: reply.reason }, d)), detached: null, handoffMsg: msg };
    }
    let cleared = null;
    if (reply.typ === 'NACK' && reply.reason === 'UNASSIGNED') {
      const m = (await readSession(sdir, ownId, d))?.membership;
      const hdr = parseHeader(curEv.header);
      // Only a refusal for a message sent under the current membership detaches; an old or project-less event must not clear a newer one.
      if (m && eqId(m.mainSessionId, reply.from) && hdr?.kind === 'msg' && eqId(hdr.from, ownId)
        && hdr.projectId !== '-' && hdr.roleId !== '-' && eqId(hdr.projectId, m.projectId) && eqId(hdr.roleId, m.roleId)) {
        cleared = m;
      }
    }
    const raw = recordReply(curEv, { typ: reply.typ, reason: reply.reason }, d.now());
    const updated = cleared && !curEv.endState && raw.endState && exitOf(raw) > 0 ? { ...raw, reportPending: true } : raw;
    await writeJsonAtomic(outboxEventPath(sdir, reply.ref, d), updated, d);
    if (cleared) await updateJson(sessionPath(sdir, ownId, d), () => ({ membership: null }), d);
    return { ev: await clearPending(updated), detached: cleared, handoffMsg: null };
  });
  if (handoffMsg) out(safeText(handoffMsg));
  if (detached) out(safeText(`receive: project membership "${detached.projectName ?? detached.projectId}" removed (UNASSIGNED)`));
  if (ev) { if (outEvent) outEvent(ev); else out(formatEventLine(ev, d.now())); return { exit: exitOf(ev), consumed: true }; }
  out(safeText(`receive: unknown ref=${reply.ref}`));
  return { exit: 0, consumed: false };
}

async function settleHandoffOk(sdir, okIds, d) {
  for (const id of Array.isArray(okIds) ? okIds : []) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) continue;
    const ev = await readOutboxRecord(sdir, id, d);
    if (!ev || ev.endState) continue;
    await applyReply(sdir, id, { typ: 'ACK', reason: null }, d);
  }
}

async function redirectOpenQuestions(sdir, m, ownId, newMain, now, d) {
  const redirected = [];
  const events = await scanOutbox(sdir, d);
  const atIso = now.toISOString();
  for (const ev of events) {
    if (ev.typ !== 'QUESTION' || ev.endState) continue;
    const hdr = parseHeader(ev.header);
    if (!hdr || hdr.kind !== 'msg') continue;
    if (!eqId(hdr.projectId, m.projectId) || !eqId(hdr.roleId, m.roleId) || !eqId(hdr.from, ownId)) continue;
    if (eqId(ev.target?.sessionId, newMain)) continue;
    const origLines = normalizeText(ev.body).split('\n');
    const fromMatch = FROM_RE.exec(origLines[2] ?? '');
    const senderName = fromMatch ? fromMatch[1] : (ev.target?.name ?? m.projectName ?? m.projectId);
    const origText = origLines.slice(4).join('\n');
    const rebuilt = buildMessage({
      typ: 'QUESTION', eventId: ev.eventId, projectId: hdr.projectId, from: hdr.from,
      target: newMain, roleId: hdr.roleId, name: senderName, text: origText,
    });
    const nextEv = {
      ...ev, formatVersion: FORMAT_VERSION,
      target: { ...(ev.target ?? {}), sessionId: newMain },
      header: rebuilt.header, body: rebuilt.body,
      attempts: [], firstAttemptAt: null, deadlineAt: null, state: 'PLANNED', endState: null, catchUp: true,
      redirects: [
        ...(Array.isArray(ev.redirects) ? ev.redirects : []),
        { at: atIso, from: ev.target?.sessionId ?? null, to: newMain, attempts: [...(ev.attempts ?? [])] },
      ],
    };
    await writeJsonAtomic(outboxEventPath(sdir, ev.eventId, d), nextEv, d);
    redirected.push(ev.eventId);
  }
  return redirected;
}

function mainSwitchDupTarget(parsed, sess) {
  if (parsed.typ !== 'MAIN_SWITCH') return null;
  const m = sess?.membership, info = parseMainSwitchLine(parsed.text);
  return m && info && eqId(info.newMain, m.mainSessionId) && eqId(info.handoffId, m.mainSwitchId) ? { m, info } : null;
}

export function matchesSenderRecord(ev, parsed, ownId) {
  const hdr = ev && ev.typ === parsed.typ && (!ev.endState || ev.endState === 'CONFIRMED')
    && eqId(ev.eventId, parsed.eventId) && eqId(ev.target?.sessionId, ownId) ? parseHeader(ev.header) : null;
  return Boolean(hdr?.kind === 'msg' && hdr.typ === parsed.typ && eqId(hdr.eventId, parsed.eventId)
    && eqId(hdr.target, ownId) && eqId(hdr.from, parsed.from) && eqId(hdr.projectId, parsed.projectId)
    && eqId(hdr.roleId, parsed.roleId) && hdr.len === parsed.len && hdr.sha === parsed.sha);
}

// Only for a first acceptance: the ledger keeps no length or checksum, so a repeat cannot prove which text was accepted.
export async function confirmLocally(ctx, io) {
  const { parsed, dir, ownId, deps: d } = ctx;
  if (parsed.typ !== 'MSG' && parsed.typ !== 'QUESTION') return ctx.confirmSeat ? ctx.confirmSeat(ctx, io) : false;
  try {
    if (!matchesSenderRecord(await readOutboxRecord(dir, parsed.eventId, d), parsed, ownId)) return false;
    // Check without the lock so a mismatch never waits; re-check under the lock before writing.
    return await withState(ctx.argv, d, async ({ dir: sdir }) => {
      if (!matchesSenderRecord(await readOutboxRecord(sdir, parsed.eventId, d), parsed, ownId)) return false;
      return Boolean(await applyReply(sdir, parsed.eventId, { typ: 'ACK', reason: null }, d));
    });
  } catch {
    return false;
  }
}

export async function runReceive(ctx, io) {
  const { parsed, dir, ownId, rest, deps: d } = ctx;
  if (parsed.kind === 'reply') return handleReply(ctx, parsed, io);
  const { out, err, safeText, redact } = io;
  if (typeof redact !== 'function') throw new TypeError('redact function is required');
  const finishNack = async (reason, projectName = null, preflight = true) => {
    const nack = parsed.from !== '-' ? buildReply({
      typ: 'NACK', ref: parsed.eventId, from: ownId, target: parsed.from, reason,
      projectName: projectName ? redact(projectName) : null,
    }) : null;
    if (nack) {
      if (preflight) rest.preflight();
      if (!(await sendReply(rest, parsed.from, nack, false, err))) return { exit: 1, consumed: false };
    }
    out(safeText(`receive: NACK(${reason}) e=${parsed.eventId}`));
    return { exit: 1, consumed: false };
  };
  if (parsed.damaged) {
    if (parsed.typ === 'CHECK') { err(`receive: damaged CHECK e=${parsed.eventId}`); return { exit: 1, consumed: false }; }
    return finishNack('DAMAGED');
  }
  if (parsed.typ === 'CHECK') { presentMessage(parsed, null, out, safeText); return { exit: 0, consumed: true }; }
  const sessPre = await readSession(dir, ownId, d);
  const needsProj = parsed.typ === 'ASSIGN' || parsed.typ === 'HANDOFF';
  const projPre = needsProj ? await findActiveMainProject(dir, ownId, d) : null;
  const targetProjPre = parsed.typ === 'HANDOFF' ? await readProjectForReceive(dir, parsed.projectId, d) : null;
  const pre = evaluateMessage(parsed, sessPre, projPre, d.now(), ownId, targetProjPre);
  if (pre.action === 'dup') {
    const dupTarget = pre.entry.replyTo ?? parsed.from;
    if (pre.entry.reply && dupTarget !== '-') rest.preflight();
    if (mainSwitchDupTarget(parsed, sessPre)) {
      await withState(ctx.argv, d, async ({ dir: sdir }) => {
        const cur = await readSession(sdir, ownId, d);
        const t = mainSwitchDupTarget(parsed, cur);
        if (t) await redirectOpenQuestions(sdir, t.m, ownId, t.info.newMain, d.now(), d);
      });
    }
    out(safeText(`receive: e=${parsed.eventId} already accepted`));
    if (pre.entry.reply && dupTarget !== '-' && !(await sendReply(rest, dupTarget, pre.entry.reply, true, err))) {
      return { exit: 1, consumed: false };
    }
    return { exit: 0, consumed: true };
  }
  if (pre.action === 'nack') return finishNack(pre.reason, pre.projectName);
  const ackTarget = pre.replyTo ?? parsed.from;
  const ack = ackTarget !== '-' ? buildReply({ typ: 'ACK', ref: parsed.eventId, from: ownId, target: ackTarget }) : null;
  if (ack) rest.preflight();
  const res = await withState(ctx.argv, d, async ({ dir: sdir }) => {
    const cur = await readSession(sdir, ownId, d);
    const proj = needsProj ? await findActiveMainProject(sdir, ownId, d) : null;
    const targetProj = parsed.typ === 'HANDOFF' ? await readProjectForReceive(sdir, parsed.projectId, d) : null;
    const now = d.now();
    const dec = evaluateMessage(parsed, cur, proj, now, ownId, targetProj);
    if (dec.action === 'dup') {
      const t = mainSwitchDupTarget(parsed, cur);
      if (t) await redirectOpenQuestions(sdir, t.m, ownId, t.info.newMain, now, d);
      return dec;
    }
    if (dec.action !== 'accept') return dec;
    const swMember = cur?.membership ?? dec.membership;
    if (dec.clearHandoff) {
      await settleHandoffOk(sdir, cur?.handoff?.ok, d);
    }
    let redirectedIds = [];
    if (dec.mainSwitch) {
      redirectedIds = await redirectOpenQuestions(sdir, swMember, ownId, dec.mainSwitch.newMain, now, d);
    }
    await updateJson(sessionPath(sdir, ownId, d), (prev) => ({
      membership: dec.clearMembership ? null : (dec.membership ?? prev?.membership ?? null),
      handoff: dec.handoff !== undefined ? dec.handoff : dec.clearHandoff ? undefined : isHandoffLive(prev?.handoff, now) ? prev.handoff : undefined,
      ...(dec.handoffSeqKey ? { handoffSeq: mergeHandoffSeq(prev?.handoffSeq, dec.handoffSeqKey, dec.handoffSeqVal) } : {}),
      ledger: { ...(prev?.ledger ?? {}), [parsed.eventId]: { typ: parsed.typ, reply: ack, ...(dec.replyTo ? { replyTo: dec.replyTo } : {}) } },
    }), d);
    return { ...dec, redirectedIds, projectName: swMember?.projectName ?? parsed.projectId };
  });
  if (res.action === 'dup') {
    const dupTarget = res.entry.replyTo ?? parsed.from;
    out(safeText(`receive: e=${parsed.eventId} already accepted`));
    if (res.entry.reply && dupTarget !== '-' && !(await sendReply(rest, dupTarget, res.entry.reply, true, err))) {
      return { exit: 1, consumed: false };
    }
    return { exit: 0, consumed: true };
  }
  if (res.action === 'nack') return finishNack(res.reason, res.projectName, false);
  presentMessage(parsed, res, out, safeText);
  let ackSent = true;
  if (ack && !(await confirmLocally(ctx, io))
    && !(await sendReply(rest, ackTarget, ack, true, err))) {
    ackSent = false;
  }
  if (res.redirectedIds?.length) {
    await withState(ctx.argv, d, async ({ dir: sdir }) => {
      for (const qid of res.redirectedIds) {
        const curEv = await readJsonOrNull(d.fs, outboxEventPath(sdir, qid, d));
        if (!curEv || curEv.endState || curEv.state !== 'PLANNED' || curEv.attempts?.length) continue;
        if (curEv.formatVersion !== FORMAT_VERSION) throw new StateError('FORMATVERSION', 5, 'Unsupported format version');
        await runAttempt(sdir, curEv, rest, d, { now: d.now(), holdReports: true });
      }
    });
  }
  return { exit: ackSent ? 0 : 1, consumed: ackSent };
}

export async function runDetach(ctx, { out, safeText }) {
  const { dir, ownId, deps: d } = ctx;
  const cur = await readSession(dir, ownId, d);
  if (await liveHandoffReservation(dir, ownId, cur, d.now(), d)) throw new StateError('HANDOFF_IN_PROGRESS', 7, 'A handoff is in progress for this session');
  if (!cur?.membership) { out('detach: no active membership'); return 0; }
  const prev = await withState(ctx.argv, d, async ({ dir: sdir }) => {
    const s = await readSession(sdir, ownId, d), now = d.now();
    if (await liveHandoffReservation(sdir, ownId, s, now, d)) throw new StateError('HANDOFF_IN_PROGRESS', 7, 'A handoff is in progress for this session');
    if (!s?.membership) return null;
    await updateJson(sessionPath(sdir, ownId, d), (p) => ({
      membership: null,
      handoff: isHandoffLive(p?.handoff, now) ? p.handoff : undefined,
    }), d);
    return s.membership;
  });
  if (!prev) { out('detach: no active membership'); return 0; }
  out(safeText(`detach: removed membership for project "${prev.projectName ?? prev.projectId}"`));
  return 0;
}
