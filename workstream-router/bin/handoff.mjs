import { RestError, UNSAFE_CHAR_RE, redact } from './rest.mjs';
import {
  FORMAT_VERSION, StateError, UsageError, decodeUtf8File, isProjectLocked, outboxEventPath,
  readJsonOrNull, readOutboxRecord, scanSessionRecords, sessionPath, updateJson, withState,
} from './state.mjs';
import {
  UUID_RE, buildMessage, buildReply, exitOf, normalizeText, runAttempt,
} from './delivery.mjs';
import { D1_KEYS, HANDOFF_DATA_MAX_BYTES, liveHandoff, readSession, validateD1Value } from './receive.mjs';
import { verifyModel } from './models.mjs';
import {
  ASSIGN_UNTIL_MS, MESSAGE_FILE_RULE, OCCUPYING, OPEN_HANDOFF_STATES, REJECTED, WAIT_BRIEF,
  allRoles, appendQBlock, applyEv, assertNoOpenMainHandoff, assertNotOccupied, bodyTextOf, checkHomePresence, cleanProjectName,
  cleanTitle, discardOpenHandoffs, endHeldEvents, predecessorReleaseEvOf, predecessorReleaseOk, eqId, fail,
  findRole, findSeat, findSlot, hasLocalArchiveEvidence, hasOpenHandoff, isArchiveFinal,
  isDecisiveReply, isEventHeldForSeat, isHeldUnattempted, isMainRole, isMainSwitchUnconfirmed,
  isPlainObject, keyOf, listHostWorkstreams, lockMain, lockProj, mainAsSeat, mainSwitchBlockers,
  makeSlotEv, maybeCompleteMainHandoffs, nonEmpty, openHandoffOf, openProjects, putBy, putEv, putRole, putSlot,
  readConfig, readProject, readSessionInfo, releaseEndMs, requireMain, saveRole, saveSlot,
  scanProjects, sendPlannedMainEvent, sendStoredAck, slot8Of, stateOf, stripCopyOf, writeProj,
} from './project.mjs';

const SEARCH_BUDGET_MS = 20000;
const SEARCH_WAIT_MS = 10 * 60 * 1000;
const ARCHIVE_INTERVAL_MS = 10 * 60 * 1000;
const ARCHIVE_LIMIT_MS = 60 * 60 * 1000;
const LIST_RETAIN_MS = 7 * 24 * 60 * 60 * 1000;
const REBUILD_STATES = new Set(['ASSIGNING', 'RELEASING', 'MODEL', 'MODEL_FAILED']);
const EARLY_HANDOFF_STATES = new Set(['STARTING', 'UNCLEAR', 'MODEL']);
const MAIN_EXTRA_KEYS = ['project_rules', 'user_questions', 'approvals'];
const MAIN_D1_KEYS = [...D1_KEYS, ...MAIN_EXTRA_KEYS];
const MAIN_FIELD_BAD_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]|\p{Cs}/u;
const MAX_MAIN_ACTIVE_SEATS = 200;
const PROBE_UUID = ['00000000', '0000', '4000', '8000', '000000000000'].join('-');
const HANDOFF_MARKER_RE = /\[wsr:[0-9a-f]{8}\//i;
const UNSAFE_CHAR_SINGLE = new RegExp(`^(?:${UNSAFE_CHAR_RE.source})$`, 'u');
const LONE_SURROGATE_RE = /\p{Cs}/gu;
const HANDOFF_REF_RE = /^handoff=(\S+)\s+seq=([1-9]\d*)$/;
const GRAPHEME_SEG = new Intl.Segmenter('en', { granularity: 'grapheme' });

export const handoffForEv = (p, ev) => ((ev.typ === 'HANDOFF' || ev.typ === 'HANDOFF_DATA') && ev.handoffId
  ? (p?.handoffs ?? []).find((h) => eqId(h.handoffId, ev.handoffId)) ?? null : null);
export const handoffMatches = (h, ev) => Boolean(h && ((ev.typ === 'HANDOFF' && h.state === 'OFFER') || (ev.typ === 'HANDOFF_DATA' && h.state === 'RECORD')));
export const beforeUntil = (h, nowMs) => Boolean(h && Number.isFinite(Date.parse(h.until)) && nowMs < Date.parse(h.until));
export const isHandoffUntilDue = (h, ev, nowMs) => Boolean(!ev.endState && handoffMatches(h, ev) && Number.isFinite(Date.parse(h.until)) && nowMs >= Date.parse(h.until));
export const setHandoff = (p, h, state, reason) => ({ ...p, handoffs: putBy(p.handoffs, { ...h, state, reason }, 'handoffId') });
export const syncHandoffEnd = (p, ev) => {
  if (!ev?.endState?.startsWith('FAILED(')) return p;
  const h = handoffForEv(p, ev);
  return handoffMatches(h, ev) ? setHandoff(p, h, 'DISCARDED', ev.endState === 'FAILED(DEADLINE)' ? 'DEADLINE' : 'DELIVERY') : p;
};

const HANDOFF_BRIEF_LINE = 'If the router shows a handoff record, check that you can reach work_state_ref, name the next step and open questions in your chat, then run the confirm command it shows.';
const MAIN_HANDOFF_BRIEF = [
  'You were started by the Workstream Router as the successor of the main of a project. Reply only with READY and wait.',
  'Do not start any work until a router message hands you the main. When a message begins with "[wsr/1 ", write it unchanged to a file with a file tool, never through a shell string, run `wsr receive --file <path>` and follow the result. '
    + MESSAGE_FILE_RULE,
  'If the router shows a handoff record for the main, check that you can reach work_state_ref, tell the user which user questions and approvals you take over, then run the confirm command it shows.',
].join('\n');
const mainTakeoverText = (name, handoffId) => [
  `project=${name}`,
  `takeover=${handoffId}`,
  '',
  'You are the main of this project now. Follow project_rules, tell the user in this chat that you took over, answer the open questions with `wsr questions` and `wsr answer`, and use the workstream-router skill as the main.',
].join('\n');
const mainSwitchText = (name, handoffId, succId, mainHost) => [
  `project=${name}`,
  `main_switch=${handoffId} new_main=${succId} mainHost=${mainHost}`,
  '',
  `The main of this project moved to session ${succId}. Your router now sends your questions there. Keep working on your role.`,
].join('\n');

const handoffBrief = (agentModel, key) => redact([
  ...(agentModel ? [WAIT_BRIEF.replace('<agentModel>', () => agentModel)] : WAIT_BRIEF.split('\n').slice(0, 2)),
  HANDOFF_BRIEF_LINE,
].join('\n'), key);
const quoteFileArg = (file, platform = process.platform) => {
  const safe = platform === 'win32' ? /^[A-Za-z0-9_./:\\-]+$/ : /^[A-Za-z0-9_./:-]+$/;
  if (safe.test(file)) return file;
  return platform === 'win32' ? `'${file.replace(/'/g, "''")}'` : `'${file.replace(/'/g, "'\\''")}'`;
};
const handoffStateOf = (h) => (h.state === 'STARTING' ? 'UNCLEAR' : h.state);
export const markerOf = (h) => (h?.started ? `[wsr:${h.roleId.slice(0, 8).toLowerCase()}/${h.kind === 'main' ? 'm' : ''}${h.seq}]` : null);

export function handoffCopyLists(seat) {
  const evs = seat?.events ?? [];
  return {
    beforeStart: evs.map((e) => e.eventId),
    openAtStart: evs
      .filter((e) => (e.typ === 'WORK' || e.typ === 'ANSWER') && eqId(e.target?.sessionId, seat.sessionId) && !e.endState && !e.request)
      .map((e) => e.eventId),
  };
}
export function listHandoffEntries(p, nowMs) {
  return (p?.handoffs ?? []).filter((h) => {
    if (OPEN_HANDOFF_STATES.has(h.state) || h.startOpen) return true;
    const at = Date.parse(h.createdAt ?? '');
    if (!Number.isFinite(at) || nowMs - at > LIST_RETAIN_MS) return false;
    return (h.state === 'DISCARDED' && h.started)
      || (h.state === 'SWITCHED' && Boolean(h.predecessorRelease || h.archive) && h.archive?.status !== 'ARCHIVED');
  });
}

function makeHandoffOkEv(u, ownId, eventId, now, key) {
  const label = u.projectName ?? u.projectId;
  const { header, body } = buildMessage({
    typ: 'HANDOFF_OK', eventId, projectId: u.projectId, from: ownId,
    target: u.mainSessionId, roleId: u.roleId, name: redact(label, key), text: `handoff=${u.handoffId} seq=${u.seq}`,
  });
  return {
    formatVersion: FORMAT_VERSION, eventId, typ: 'HANDOFF_OK', kind: 'slot', projectId: u.projectId,
    target: { sessionId: u.mainSessionId, name: label }, header, body,
    createdAt: now.toISOString(), firstAttemptAt: null, deadlineAt: null, attempts: [], state: 'PLANNED', endState: null, log: [],
  };
}

function trunc300(str) {
  if (Buffer.byteLength(str, 'utf8') <= 300) return str;
  let out = '', bytes = 0;
  for (const { segment } of GRAPHEME_SEG.segment(str)) {
    const b = Buffer.byteLength(segment, 'utf8');
    if (bytes + b > 297) break;
    out += segment; bytes += b;
  }
  return `${out}…`;
}

const validateMainExtraValue = (k, v) => typeof v === 'string' && v.trim().length > 0
  && Buffer.byteLength(v, 'utf8') <= (k === 'project_rules' ? 8000 : 4000) && !MAIN_FIELD_BAD_RE.test(v);
export const cleanSeatName = (seat, key) => cleanProjectName(redact(seat.name, key).replace(LONE_SURROGATE_RE, ' '), seat.roleId);

export async function validateHandoffFile(filePath, d, key, { strict = false, main = false } = {}) {
  const bad = (k) => { throw new UsageError(k ? `invalid handoff record: ${k}` : 'invalid handoff record'); };
  let rawBuf;
  try { rawBuf = await d.fs.readFile(filePath); } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new StateError('FILE_MISSING', 2, `handoff file ${filePath} is missing; write the handoff record again`);
    }
    bad();
  }
  const text = decodeUtf8File(rawBuf, filePath, (msg) => new UsageError(`invalid handoff record (${msg})`));
  let obj;
  try { obj = JSON.parse(text); } catch { bad(); }
  if (!isPlainObject(obj)) bad();
  const keys = main ? MAIN_D1_KEYS : D1_KEYS;
  for (const k of keys) if (!Object.prototype.hasOwnProperty.call(obj, k)) bad(k);
  for (const k of Object.keys(obj)) if (!keys.includes(k)) bad(k);
  const validVal = (k, v) => (D1_KEYS.includes(k) ? validateD1Value(k, v) : validateMainExtraValue(k, v));
  const rec = Object.fromEntries(keys.map((k) => {
    const raw = typeof obj[k] === 'string' ? obj[k] : null;
    const v = main ? raw : (raw !== null ? redact(raw, key) : null);
    if (!validVal(k, v)) bad(k);
    return [k, v];
  }));
  if (strict) {
    for (const k of keys) {
      for (const ch of rec[k]) {
        if (ch === '\ufffd' || (ch !== '\n' && ch !== '\t' && UNSAFE_CHAR_SINGLE.test(ch))) {
          const hex = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
          throw new UsageError(`invalid handoff record: ${k} contains U+${hex}, which wsr receive cannot show unchanged; ask the predecessor to send the record without it`);
        }
      }
    }
    for (const k of keys) {
      if (main) {
        if (redact(rec[k], key) !== rec[k]) {
          throw new UsageError(`invalid handoff record: ${k} contains a part the router hides on the way; replace it with a reference without it, such as a commit id`);
        }
      } else if (rec[k].includes('[REDACTED]')) {
        throw new UsageError(`invalid handoff record: ${k} contains [REDACTED]; the router hid a secret-like part on the way; ask the predecessor for a reference without it, such as a commit id`);
      }
    }
  }
  return rec;
}

export const HANDOFF_TOO_LARGE_REASON = 'RECORD_TOO_LARGE';
export const handoffTooLargeLine = (id8) => `handoff ${id8}: record too large to send even without questions; this session stays the main; shorten project_rules, user_questions or approvals`;
export const handoffDataText = (id, seq, rec) => `handoff=${id} seq=${seq}\n\n${JSON.stringify(rec)}`;

export function buildHandoffData(d1Rec, p, s, handoffId, seq, toId, key, { main = false, noQuestions = false } = {}) {
  const all = (p.questions ?? []).filter((q) => !q.answer && (main || eqId(q.roleId, s.roleId)));
  const kept = noQuestions ? [] : all.slice(0, 50).map((q) => ({ question: q.eventId, excerpt: trunc300(redact(q.text, key)) }));
  let over = Math.max(0, all.length - kept.length);
  const seats = main
    ? (p.slots ?? []).filter((x) => x.state === 'ACTIVE').map((x) => ({
      role: x.roleId, name: cleanSeatName(x, key), session: x.sessionId,
    })) : null;
  const mk = () => ({
    ...d1Rec, handoff_id: handoffId, seq, project: p.projectId, role: s.roleId, predecessor: s.sessionId,
    successor: toId, open_questions: kept, ...(over > 0 ? { more_questions: over } : {}),
    ...(main ? { seats } : {}),
  });
  let record = mk(), text = handoffDataText(handoffId, seq, record);
  while (kept.length > 0 && Buffer.byteLength(text, 'utf8') > HANDOFF_DATA_MAX_BYTES) {
    kept.pop(); over += 1; record = mk(); text = handoffDataText(handoffId, seq, record);
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  return { ok: bytes <= HANDOFF_DATA_MAX_BYTES, record, text, bytes };
}

function expireHandoffsInProj(p, nowMs) {
  let changed = false, handoffs = p.handoffs ?? [];
  const mapEvs = (evs) => {
    let ec = false;
    const next = (evs ?? []).map((ev) => {
      const h = handoffForEv({ ...p, handoffs }, ev);
      if (!isHandoffUntilDue(h, ev, nowMs)) return ev;
      changed = ec = true;
      handoffs = putBy(handoffs, { ...h, state: 'DISCARDED', reason: 'DEADLINE' }, 'handoffId');
      return { ...ev, state: 'DONE', endState: 'FAILED(DEADLINE)' };
    });
    return { next, ec };
  };
  const slots = (p.slots ?? []).map((s) => { const r = mapEvs(s.events); return r.ec ? { ...s, events: r.next } : s; });
  const mainR = mapEvs(p.mainEvents);
  return { proj: changed ? { ...p, slots, handoffs, ...(mainR.ec ? { mainEvents: mainR.next } : {}) } : p, changed };
}

export async function maintainDueHandoffs(ctx) {
  const d = ctx.deps, nowMs = d.now().getTime();
  const hasDue = (p, evs) => (evs ?? []).some((ev) => isHandoffUntilDue(handoffForEv(p, ev), ev, nowMs));
  const pids = (await scanProjects(ctx.dir, d))
    .filter((p) => (p.slots ?? []).some((s) => hasDue(p, s.events)) || hasDue(p, p.mainEvents)).map((p) => p.projectId);
  if (!pids.length) return;
  await withState(ctx.argv, d, async ({ dir: sdir }) => {
    for (const pid of pids) {
      const p = await readProject(sdir, pid, d), exp = p ? expireHandoffsInProj(p, d.now().getTime()) : null;
      if (exp?.changed) await writeProj(sdir, exp.proj, d);
    }
  });
}

function checkHandoffSeat(p, seat, what = 'handoff') {
  if (isProjectLocked(p)) fail('CLOSING', 'Project is closing');
  if (p.status === 'CLOSED') fail('NO_PROJECT', 'Project is no longer active');
  if (!seat || seat.state !== 'ACTIVE') fail('INVALID_STATE', `Seat is ${seat ? stateOf(seat) : 'missing'}; ${what} requires ACTIVE`);
}

function checkRequest(seat, passcode) {
  const a = seat.request;
  if (!a || !eqId(a.from, seat.sessionId)) fail('REQUEST_MISSING', 'run `wsr handoff ask <seat>` first');
  if (a.passcode !== passcode) {
    fail('WRONG_PASSCODE', 'this record answers another request; use the reply to the latest wsr handoff ask or ask again');
  }
}

async function findOccupancy(dir, p, seat, sid, d, key) {
  if ((p.status !== 'CLOSED' && eqId(sid, p.main?.sessionId)) || eqId(sid, seat?.sessionId)
    || (seat?.predecessors ?? []).some((v) => eqId(v, sid))) {
    return redact(p.name ?? p.projectId, key);
  }
  const hit = (await scanProjects(dir, d)).find((x) => (eqId(x.main?.sessionId, sid) && x.status !== 'CLOSED')
    || (x.slots ?? []).some((s) => eqId(s.sessionId, sid) && OCCUPYING.has(s.state)));
  return hit ? redact(hit.name ?? hit.projectId, key) : null;
}

export async function g6Line(dir, p, seat, to, d, key) {
  const projName = await findOccupancy(dir, p, seat, to, d, key);
  return projName
    ? `successor ${to} is in use: project="${projName}"`
    : `successor ${to} has no role in projects on this computer; ask the user to check in the Factory app whether it has other work before archiving it`;
}

async function checkTargetEligible(dir, p, seat, targetId, d, key, ignoreHandoffId = null) {
  if (eqId(targetId, p.main?.sessionId) || eqId(targetId, seat.sessionId) || (seat.predecessors ?? []).some((v) => eqId(v, targetId))) {
    fail('OCCUPIED', `session=${targetId} project="${redact(p.name ?? p.projectId, key)}"`);
  }
  await assertNotOccupied(dir, targetId, d, key);
  const startedHit = (p.handoffs ?? []).find((h) => h.started && eqId(h.to, targetId)
    && (!ignoreHandoffId || !eqId(h.handoffId, ignoreHandoffId)));
  if (startedHit) {
    fail('STARTED_SUCCESSOR', `session ${targetId} was started for handoff ${startedHit.handoffId.slice(0, 8)}; it gets no offer by hand`);
  }
}

async function checkHandoffStart(dir, p, seat, opts, d, key) {
  checkHandoffSeat(p, seat, 'handoff');
  const openH = openHandoffOf(p, seat.roleId);
  if (openH && EARLY_HANDOFF_STATES.has(openH.state)) {
    fail('HANDOFF_OPEN', 'use `wsr handoff new <seat> --file <path> --passcode <k> --replace` or `wsr handoff abort <seat>`');
  }
  if (openH && (!opts.replace || (seat.events ?? []).some((e) => !e.endState && (e.typ === 'HANDOFF' || e.typ === 'HANDOFF_DATA') && eqId(handoffForEv(p, e)?.handoffId, openH.handoffId)))) {
    fail('HANDOFF_OPEN', 'A handoff is already open for this seat');
  }
  await checkTargetEligible(dir, p, seat, opts.to, d, key);
  checkRequest(seat, opts.passcode);
  return openH ?? null;
}

async function sendHandoffOffer(sdir, p, seat, hEntry, rest, d, key, { now, setHandoffNr = false } = {}) {
  const sender = redact(p.name, key);
  const ev = makeSlotEv('HANDOFF', p, seat, d.randomUUID(), now, sender,
    `project=${sender} mainHost=${p.stateHost} until=${hEntry.until} handoff=${hEntry.handoffId} seq=${hEntry.seq}`,
    { targetId: hEntry.to, handoffId: hEntry.handoffId });
  let curP = { ...p, handoffs: putBy(p.handoffs, hEntry, 'handoffId') };
  let curS = setHandoffNr ? { ...seat, handoffSeq: hEntry.seq } : seat;
  if (!beforeUntil(hEntry, d.now().getTime())) {
    const deadlineEv = { ...ev, state: 'DONE', endState: 'FAILED(DEADLINE)' };
    curS = putEv(curS, deadlineEv);
    curP = putRole(setHandoff(curP, hEntry, 'DISCARDED', 'DEADLINE'), curS);
    await writeProj(sdir, curP, d);
    return { handoff: (curP.handoffs ?? []).find((x) => eqId(x.handoffId, hEntry.handoffId)), ev: deadlineEv, proj: curP, seat: curS };
  }
  const finalEv = await runAttempt(sdir, ev, rest, d, {
    now, beforeSend: () => beforeUntil(hEntry, d.now().getTime()),
    save: async (e) => {
      curS = putEv(curS, e); curP = syncHandoffEnd(putRole(curP, curS), e); await writeProj(sdir, curP, d);
    },
  });
  return { handoff: (curP.handoffs ?? []).find((x) => eqId(x.handoffId, hEntry.handoffId)), ev: finalEv, proj: curP, seat: curS };
}

async function prepareHandoffStart(ctx, ownId, { key }) {
  if (!ctx.opts.dry) await maintainDueHandoffs(ctx);
  const proj = expireHandoffsInProj(await requireMain(ctx.dir, ownId, ctx.deps), ctx.deps.now().getTime()).proj;
  if (isProjectLocked(proj)) fail('CLOSING', 'Project is closing');
  assertNoOpenMainHandoff(proj);
  const seat = findSeat(proj, ctx.opts.seat);
  await checkHandoffStart(ctx.dir, proj, seat, ctx.opts, ctx.deps, key);
  const { computerId: toHost, title } = await readSessionInfo(ctx.rest, ctx.opts.to);
  if (typeof title !== 'string') {
    fail('UNKNOWN_TITLE', `session ${ctx.opts.to} has no readable title; the router cannot rule out a router-started session`);
  }
  if (HANDOFF_MARKER_RE.test(title)) {
    fail('STARTED_SUCCESSOR', `session ${ctx.opts.to} carries a handoff marker; it gets no offer by hand; use \`wsr handoff new\` or a session the user creates`);
  }
  return { proj, seat, toHost };
}

function runHandoffStart(ctx, key) {
  const { opts, rest, deps: d, handoff: { proj, seat: preSeat, toHost }, handoffRecord } = ctx;
  return lockMain(ctx, proj.projectId, async (sdir, rawP) => {
    const exp = expireHandoffsInProj(rawP, d.now().getTime()), p = exp.proj, seat = findSlot(p, preSeat.roleId);
    let openH;
    try { assertNoOpenMainHandoff(p); openH = await checkHandoffStart(sdir, p, seat, opts, d, key); } catch (err) { if (exp.changed) await writeProj(sdir, p, d); throw err; }
    const now = d.now(), seq = (seat.handoffSeq ?? 0) + 1, handoffId = d.randomUUID(), until = new Date(now.getTime() + ASSIGN_UNTIL_MS).toISOString();
    const hEntry = {
      handoffId, seq, roleId: seat.roleId, from: seat.sessionId, to: opts.to, toHost, until,
      record: buildHandoffData(handoffRecord, p, seat, handoffId, seq, opts.to, key).record,
      openAtStart: [...seat.request.openAtStart], beforeStart: [...seat.request.beforeStart],
      state: 'OFFER', reason: null, createdAt: now.toISOString(), switchedAt: null,
    };
    const baseP = openH ? setHandoff(p, openH, 'DISCARDED', 'REPLACED') : p;
    const res = await sendHandoffOffer(sdir, baseP, seat, hEntry, rest, d, key, { now, setHandoffNr: true });
    const note = openH?.started && openH.to ? await g6Line(sdir, res.proj, res.seat, openH.to, d, key) : null;
    return { handoffId, seq, ev: res.ev, note };
  });
}

const checkMainSwitchSeat = (seat) => {
  const mw = seat?.mainSwitch;
  if (!seat || seat.state !== 'ACTIVE' || !mw || !eqId(mw.to, seat.sessionId)
    || mw.status === 'OPEN' || mw.status === 'CONFIRMED') {
    fail('NO_MAIN_SWITCH', 'Seat has no failed main change to retry');
  }
  return mw;
};

async function prepareHandoffMainSwitch(ctx, ownId) {
  const proj = await requireMain(ctx.dir, ownId, ctx.deps);
  if (isProjectLocked(proj)) fail('CLOSING', 'Project is closing');
  const seat = findSeat(proj, ctx.opts.seat);
  checkMainSwitchSeat(seat);
  ctx.rest.preflight();
  return { proj, seat };
}

function runHandoffMainSwitch(ctx, key) {
  const { rest, deps: d, handoff: { proj, seat: preSeat } } = ctx;
  return lockMain(ctx, proj.projectId, async (sdir, p) => {
    if (isProjectLocked(p)) fail('CLOSING', 'Project is closing');
    if (p.status === 'CLOSED') fail('NO_PROJECT', 'Project is no longer active');
    const seat = findSlot(p, preSeat.roleId);
    const mw = checkMainSwitchSeat(seat);
    const now = d.now(), newEvId = d.randomUUID(), sender = redact(p.name, key);
    const newEv = makeSlotEv('MAIN_SWITCH', p, seat, newEvId, now, sender,
      mainSwitchText(sender, mw.handoffId, p.main.sessionId, p.stateHost),
      { from: mw.from, targetId: seat.sessionId, handoffId: mw.handoffId });
    let curS = { ...seat, mainSwitch: { ...mw, eventId: newEvId, status: 'OPEN', reported: false } };
    const finalEv = await runAttempt(sdir, newEv, rest, d, {
      now, save: async (e) => { curS = applyEv(curS, e); await saveSlot(sdir, p, curS, d); },
    });
    return { slot8: slot8Of(seat), handoffId: mw.handoffId, ev: finalEv };
  });
}

async function prepareHandoffAsk(ctx, ownId) {
  const proj = await requireMain(ctx.dir, ownId, ctx.deps);
  if (isProjectLocked(proj)) fail('CLOSING', 'Project is closing');
  assertNoOpenMainHandoff(proj);
  const seat = findSeat(proj, ctx.opts.seat);
  checkHandoffSeat(proj, seat, 'handoff ask');
  if (openHandoffOf(proj, seat.roleId)) {
    fail('HANDOFF_OPEN', 'a handoff for this seat is open; wait for its result or run `wsr handoff abort <seat>` first');
  }
  return { proj, seat };
}

function runHandoffAsk(ctx, key) {
  const { rest, deps: d, handoff: { proj, seat: preSeat } } = ctx;
  return lockMain(ctx, proj.projectId, async (sdir, p) => {
    assertNoOpenMainHandoff(p);
    const seat = findSlot(p, preSeat.roleId);
    checkHandoffSeat(p, seat, 'handoff ask');
    if (openHandoffOf(p, seat.roleId)) {
      fail('HANDOFF_OPEN', 'a handoff for this seat is open; wait for its result or run `wsr handoff abort <seat>` first');
    }
    const now = d.now(), slot8 = slot8Of(seat), passcode = `handoff-${slot8}-${d.randomUUID().slice(0, 8).toLowerCase()}`;
    const eventId = d.randomUUID();
    const text = [
      `passcode=${passcode}`,
      '',
      `The main asks you to hand this role to a new session. Save your work where a new session can reach it. Then send one message with \`wsr send ${p.main.sessionId} -\`, as the workstream-router skill shows: first line \`passcode=${passcode}\`, then exactly one JSON object with exactly task, status, work_state_ref, evidence_ref, next_step, without invisible characters or key-like parts. Do not start new work for this role afterwards.`,
    ].join('\n');
    const reqEv = { ...makeSlotEv('WORK', p, seat, eventId, now, redact(p.name, key), text), request: true };
    const { beforeStart, openAtStart } = handoffCopyLists(putEv(seat, reqEv));
    let curS = { ...seat, request: { passcode, from: seat.sessionId, eventId, at: now.toISOString(), beforeStart, openAtStart } };
    if (isEventHeldForSeat(reqEv, curS)) {
      curS = putEv(curS, reqEv);
      await saveSlot(sdir, p, curS, d);
      return { slot8, passcode, ev: reqEv, held: true };
    }
    const finalEv = await runAttempt(sdir, reqEv, rest, d, {
      now, save: async (e) => { curS = putEv(curS, e); await saveSlot(sdir, p, curS, d); },
    });
    return { slot8, passcode, ev: finalEv };
  });
}

function checkHandoffNew(p, seat, opts, resolvedModel) {
  checkHandoffSeat(p, seat, 'handoff');
  checkRequest(seat, opts.passcode);
  const model = resolvedModel ?? seat.models?.orchestrator ?? null;
  if (!model) fail('MODEL_MISSING', 'Seat has no stored orchestrator model; pass --model <model>');
  const openH = openHandoffOf(p, seat.roleId);
  if (openH) {
    if (!opts.replace) fail('HANDOFF_OPEN', 'A handoff is already open for this seat');
    if (openH.state === 'OFFER' || openH.state === 'RECORD') {
      fail('HANDOFF_OPEN', 'the offer for this seat is running; wait for its result or run `wsr handoff abort <seat>` first');
    }
  }
  return { model, openH };
}

function assertMainHandoffSize(handoffRecord, p, seq, key) {
  if (!buildHandoffData(handoffRecord, p, mainAsSeat(p), PROBE_UUID, seq, PROBE_UUID, key, { main: true, noQuestions: true }).ok) {
    const activeCount = (p.slots ?? []).filter((s) => s.state === 'ACTIVE').length;
    throw new UsageError(`invalid handoff record: too large with ${activeCount} seats; shorten project_rules, user_questions or approvals`);
  }
}

function checkMainHandoffNew(p, opts, resolvedModel, handoffRecord, key) {
  if (isProjectLocked(p)) fail('CLOSING', 'Project is closing');
  if (p.status === 'CLOSED') fail('NO_PROJECT', 'Current session is not the main of an active project');
  const model = resolvedModel ?? p.main?.models?.orchestrator ?? null;
  if (!model) fail('MODEL_MISSING', 'Main has no stored orchestrator model; pass --model <model>');
  const openH = openHandoffOf(p, p.main.roleId);
  if (openH) {
    if (!opts.replace) fail('HANDOFF_OPEN', 'A main handoff is already open');
    if (openH.state === 'OFFER' || openH.state === 'RECORD') {
      fail('HANDOFF_OPEN', 'the offer for main is running; wait for its result or run `wsr handoff abort --main` first');
    }
  }
  if ((p.handoffs ?? []).some((h) => OPEN_HANDOFF_STATES.has(h.state) && h.kind !== 'main' && !eqId(h.roleId, p.main.roleId))) {
    fail('HANDOFF_OPEN', 'a seat handoff is open; wait for its result or run `wsr handoff abort <seat>` first');
  }
  const rebuilding = (p.slots ?? []).filter((s) => REBUILD_STATES.has(s.state));
  if (rebuilding.length) {
    throw new StateError('TEAM_REBUILDING', REJECTED, 'Team seats are being modified',
      rebuilding.map((s) => `seat ${slot8Of(s)} state=${s.state}`));
  }
  const unconfirmed = (p.slots ?? []).filter((s) => s.state === 'ACTIVE' && isMainSwitchUnconfirmed(s));
  if (unconfirmed.length) {
    throw new StateError('MAIN_SWITCH_OPEN', REJECTED, 'Active seats have not confirmed the last main change',
      unconfirmed.map((s) => `seat ${slot8Of(s)} has not confirmed the main change`));
  }
  const activeSeats = (p.slots ?? []).filter((s) => s.state === 'ACTIVE');
  if (activeSeats.length > MAX_MAIN_ACTIVE_SEATS) {
    fail('TOO_MANY_SEATS', `the project has ${activeSeats.length} active seats; a main handoff supports at most ${MAX_MAIN_ACTIVE_SEATS}`);
  }
  const probeSeq = openH ? openH.seq : (p.main?.handoffSeq ?? 0) + 1;
  assertMainHandoffSize(handoffRecord, p, probeSeq, key, UsageError);
  return { model, openH };
}

async function prepareHandoffNew(ctx, ownId) {
  const rawProj = await requireMain(ctx.dir, ownId, ctx.deps);
  const proj = expireHandoffsInProj(rawProj, ctx.deps.now().getTime()).proj;
  if (isProjectLocked(proj)) fail('CLOSING', 'Project is closing');
  const isMain = Boolean(ctx.opts.main);
  let seat, model;
  if (isMain) {
    seat = mainAsSeat(proj);
    ({ model } = checkMainHandoffNew(proj, ctx.opts, ctx.model, ctx.handoffRecord, keyOf(ctx.deps), UsageError));
  } else {
    assertNoOpenMainHandoff(proj);
    seat = findSeat(proj, ctx.opts.seat);
    ({ model } = checkHandoffNew(proj, seat, ctx.opts, ctx.model));
  }
  ctx.rest.preflight();
  if (!ctx.opts.dry) await maintainDueHandoffs(ctx);
  return { proj, seat, model, isMain, UsageError };
}

async function runHandoffNew(ctx, key) {
  const { opts, rest, deps: d, handoff: { proj, seat: preSeat, isMain = false, UsageError }, handoffRecord } = ctx;
  const phase1 = await lockMain(ctx, proj.projectId, async (sdir, rawP) => {
    const exp = expireHandoffsInProj(rawP, d.now().getTime());
    let p = exp.proj, seat = isMain ? mainAsSeat(p) : findSlot(p, preSeat.roleId);
    let checked;
    try {
      if (isMain) checked = checkMainHandoffNew(p, opts, ctx.model, handoffRecord, key, UsageError);
      else { assertNoOpenMainHandoff(p); checked = checkHandoffNew(p, seat, opts, ctx.model); }
    } catch (err) { if (exp.changed) await writeProj(sdir, p, d); throw err; }
    const { model, openH } = checked, lines = [];

    if (openH?.state === 'MODEL') {
      const nextH = { ...openH, attempt: (openH.attempt ?? 1) + 1, d1: handoffRecord, model };
      await writeProj(sdir, { ...p, handoffs: putBy(p.handoffs, nextH, 'handoffId') }, d);
      return { phase: 'model', handoff: nextH, lines };
    }

    const searchList = (p.handoffs ?? []).filter((h) => eqId(h.roleId, seat.roleId) && h.startOpen);
    if (searchList.length) {
      const searchStartedMs = d.now().getTime();
      const hosts = [...new Set(searchList.map((h) => h.startHost))];
      const hitsById = new Map();
      for (const host of hosts) {
        const res = await listHostWorkstreams(rest, host, { strict: true, budgetMs: SEARCH_BUDGET_MS, now: d.now, rethrowAuth: true });
        if (!res.complete) fail('UNCLEAR', 'Search incomplete; start remains unclear', 3);
        for (const h of searchList.filter((x) => x.startHost === host)) {
          const marker = markerOf(h), seen = new Set(), hits = [];
          for (const e of res.sessions) {
            if (typeof e.title === 'string' && e.title.includes(marker)) {
              if (e.computerId !== undefined && e.computerId !== host) {
                fail('UNCLEAR', 'Search returned a session from another computer', 3);
              }
              const lo = e.sessionId.toLowerCase();
              if (!seen.has(lo)) { seen.add(lo); hits.push({ sessionId: e.sessionId, title: cleanTitle(e.title) }); }
            }
          }
          hitsById.set(h.handoffId, hits);
        }
      }
      const partById = new Map();
      for (const h of searchList) {
        const free = [], occ = [];
        for (const x of hitsById.get(h.handoffId) ?? []) {
          const projName = await findOccupancy(sdir, p, seat, x.sessionId, d, key);
          if (projName) occ.push({ ...x, projName });
          else free.push(x);
        }
        partById.set(h.handoffId, {
          free, occ,
          occLines: occ.map((x) => `do not archive ${x.sessionId.slice(0, 8)}: it is already a seat in project ${x.projName}`),
        });
      }
      for (const h of searchList) {
        const { free, occLines } = partById.get(h.handoffId);
        if (free.length >= 2) {
          throw new StateError('AMBIGUOUS_START', REJECTED, 'Multiple started sessions match the handoff marker', [
            ...free.map((x) => `session=${x.sessionId} title="${x.title}"`),
            'ask the user to archive all but one of these sessions, then run this command again',
            ...occLines,
          ]);
        }
      }
      for (const h of searchList) {
        const { free, occ } = partById.get(h.handoffId);
        if (!free.length && !occ.length) {
          const until = Date.parse(h.createdAt) + SEARCH_WAIT_MS;
          if (searchStartedMs < until) {
            fail('SEARCH_TOO_EARLY', `handoff ${h.handoffId.slice(0, 8)}: the earlier start may still appear; run this command again after ${new Date(until).toISOString()}`, 3);
          }
        }
      }
      for (const h of searchList) {
        if (h.state !== 'DISCARDED') continue;
        const { free, occ, occLines } = partById.get(h.handoffId);
        if (free.length === 1 || occ.length >= 1) {
          const hitId = (free[0] ?? occ[0]).sessionId;
          p = { ...p, handoffs: putBy(p.handoffs, { ...h, to: hitId, startOpen: false }, 'handoffId') };
          lines.push(await g6Line(sdir, p, seat, hitId, d, key), ...occLines);
        } else {
          p = { ...p, handoffs: putBy(p.handoffs, { ...h, startOpen: false }, 'handoffId') };
        }
      }
      if (openH && (openH.state === 'STARTING' || openH.state === 'UNCLEAR')) {
        const { free, occ, occLines } = partById.get(openH.handoffId);
        if (free.length === 1) {
          const hitId = free[0].sessionId;
          try { await checkTargetEligible(sdir, p, seat, hitId, d, key, openH.handoffId); } catch (err) {
            p = { ...p, handoffs: putBy(p.handoffs, { ...openH, to: hitId, startOpen: false, state: 'DISCARDED', reason: 'INELIGIBLE' }, 'handoffId') };
            await writeProj(sdir, p, d);
            throw err;
          }
          const taken = { ...openH, to: hitId, toHost: openH.startHost, startOpen: false, d1: handoffRecord, model, state: 'MODEL', reason: null };
          p = { ...p, handoffs: putBy(p.handoffs, taken, 'handoffId') };
          await writeProj(sdir, p, d);
          lines.push(...occLines, `handoff ${taken.handoffId.slice(0, 8)}: found started session ${hitId}; checking its model`);
          return { phase: 'model', handoff: taken, lines };
        }
        if (occ.length >= 1) {
          const hit = occ[0];
          p = { ...p, handoffs: putBy(p.handoffs, { ...openH, to: hit.sessionId, startOpen: false, state: 'DISCARDED', reason: 'INELIGIBLE' }, 'handoffId') };
          await writeProj(sdir, p, d);
          throw new StateError('OCCUPIED', REJECTED, `session=${hit.sessionId} project="${hit.projName}"`, occLines);
        }
      }
    }

    const now = d.now(), seq = (seat.handoffSeq ?? 0) + 1, handoffId = d.randomUUID();
    if (isMain && openH) assertMainHandoffSize(handoffRecord, p, seq, key);
    const startHost = isMain ? p.stateHost : (seat.hostComputerId || p.stateHost);
    if (!isMain && !seat.hostComputerId) lines.push(`handoff ${handoffId.slice(0, 8)}: seat computer unknown; starting on the project computer`);
    if (openH) p = { ...p, handoffs: putBy(p.handoffs, { ...openH, state: 'DISCARDED', reason: 'REPLACED', startOpen: false }, 'handoffId') };
    const hNew = {
      handoffId, seq, ...(isMain ? { kind: 'main' } : {}), roleId: seat.roleId, from: seat.sessionId, to: null, toHost: null,
      startHost, started: true, startOpen: true, attempt: 1, model, d1: handoffRecord,
      beforeStart: isMain ? [] : [...seat.request.beforeStart],
      openAtStart: isMain ? [] : [...seat.request.openAtStart],
      state: 'STARTING', reason: null, createdAt: now.toISOString(),
    };
    p = putRole({ ...p, handoffs: [...(p.handoffs ?? []), hNew] }, { ...seat, handoffSeq: seq });
    await writeProj(sdir, p, d);
    const fileArg = quoteFileArg(opts.file, d.platform);
    try {
      const title = isMain
        ? `${cleanProjectName(redact(p.name, key).replace(LONE_SURROGATE_RE, ' '), p.projectId)} main ${markerOf(hNew)}`
        : `${cleanSeatName(seat, key)} ${markerOf(hNew)}`;
      const r = await rest.createWorkstream({
        target: { kind: 'computer', computerId: startHost },
        title,
        brief: isMain ? MAIN_HANDOFF_BRIEF : handoffBrief(seat.models?.agent, key),
      });
      const valid = r.status === 201 && isPlainObject(r.data) && typeof r.data.sessionId === 'string' && UUID_RE.test(r.data.sessionId);
      if (valid) {
        const toHost = typeof r.data.computerId === 'string' && r.data.computerId ? r.data.computerId : startHost;
        const hModel = { ...hNew, to: r.data.sessionId, toHost, startOpen: false, state: 'MODEL' };
        await writeProj(sdir, { ...p, handoffs: putBy(p.handoffs, hModel, 'handoffId') }, d);
        return { phase: 'model', handoff: hModel, lines };
      }
    } catch (err) {
      if (err instanceof RestError && (err.code === 'NO_KEY' || err.code === 'AUTH')) {
        const hAuth = { ...hNew, startOpen: false, state: 'DISCARDED', reason: 'ABORTED' };
        await writeProj(sdir, { ...p, handoffs: putBy(p.handoffs, hAuth, 'handoffId') }, d);
        throw err;
      }
      if (err instanceof RestError && err.code === 'HTTP' && (err.status === 400 || err.status === 403)) {
        const hRef = { ...hNew, startOpen: false, state: 'DISCARDED', reason: 'START_REFUSED' };
        await writeProj(sdir, { ...p, handoffs: putBy(p.handoffs, hRef, 'handoffId') }, d);
        lines.push(isMain
          ? `handoff ${handoffId.slice(0, 8)}: start refused; this session stays the main; try again later`
          : `handoff ${handoffId.slice(0, 8)}: start refused; ask the user to create a workstream on that computer, then run \`wsr handoff start ${opts.seat} --to <id> --file ${fileArg} --passcode ${opts.passcode}\``);
        return { phase: 'done', handoff: hRef, exit: 1, lines };
      }
    }
    const hUnk = { ...hNew, state: 'UNCLEAR' };
    await writeProj(sdir, { ...p, handoffs: putBy(p.handoffs, hUnk, 'handoffId') }, d);
    const afterIso = new Date(Date.parse(hNew.createdAt) + SEARCH_WAIT_MS).toISOString();
    lines.push(isMain
      ? ('handoff ' + handoffId.slice(0, 8) + ': start unclear; do not start again; after ' + afterIso + ' run `wsr handoff new --main --file <path> --replace`, which looks for the session first').replace('<path>', () => fileArg)
      : `handoff ${handoffId.slice(0, 8)}: start unclear; do not start again; after ${afterIso} run \`wsr handoff new ${opts.seat} --file ${fileArg} --passcode ${opts.passcode} --replace\`, which looks for the session first`);
    return { phase: 'done', handoff: hUnk, exit: 3, lines };
  });

  if (phase1.phase === 'done') return phase1;
  const h = phase1.handoff, lines = phase1.lines, pid = proj.projectId;

  const assertModelReady = async (sdir, p) => {
    if (!isMain) assertNoOpenMainHandoff(p);
    const cur = (p.handoffs ?? []).find((x) => eqId(x.handoffId, h.handoffId));
    if (!cur) fail('HANDOFF_DISCARDED', 'Handoff no longer exists');
    if (cur.attempt !== h.attempt) fail('HANDOFF_CONTINUED', 'Another call is continuing this handoff');
    if (cur.state !== 'MODEL' && cur.state !== 'DISCARDED') fail('HANDOFF_CONTINUED', 'Handoff already moved on');
    const seat = findRole(p, h.roleId);
    if (isProjectLocked(p) || p.status === 'CLOSED') {
      const nextP = cur.state === 'DISCARDED' ? p : setHandoff(p, cur, 'DISCARDED', 'CLOSING');
      if (nextP !== p) await writeProj(sdir, nextP, d);
      throw new StateError('CLOSING', REJECTED, 'Project is closing', [await g6Line(sdir, nextP, seat, cur.to, d, key)]);
    }
    if (!seat || seat.state !== 'ACTIVE' || !eqId(seat.sessionId, cur.from)) {
      const nextP = cur.state === 'DISCARDED' ? p : setHandoff(p, cur, 'DISCARDED', 'SEAT_CHANGED');
      if (nextP !== p) await writeProj(sdir, nextP, d);
      throw new StateError('INVALID_STATE', REJECTED, 'Seat changed while checking model', [await g6Line(sdir, nextP, seat, cur.to, d, key)]);
    }
    if (cur.state === 'DISCARDED') fail('HANDOFF_DISCARDED', 'Handoff was discarded');
    try { await checkTargetEligible(sdir, p, seat, cur.to, d, key, cur.handoffId); } catch (err) {
      await writeProj(sdir, setHandoff(p, cur, 'DISCARDED', 'INELIGIBLE'), d);
      throw err;
    }
    return { cur, seat };
  };

  const OCCUPANCY_CACHE_MS = 1000;
  let lastNotOccupiedAt = -Infinity;
  const checkStop = async () => {
    try {
      const p = await readProject(ctx.dir, pid, d);
      if (!p || p.status === 'CLOSED' || isProjectLocked(p) || !eqId(p.main?.sessionId, proj.main.sessionId)) return true;
      const cur = (p.handoffs ?? []).find((x) => eqId(x.handoffId, h.handoffId));
      if (!cur || cur.state !== 'MODEL' || cur.attempt !== h.attempt) return true;
      const seat = findRole(p, h.roleId);
      if (!seat || seat.state !== 'ACTIVE' || !eqId(seat.sessionId, cur.from)) return true;
      if (eqId(cur.to, p.main?.sessionId) || eqId(cur.to, seat.sessionId)
        || (seat.predecessors ?? []).some((v) => eqId(v, cur.to))
        || (p.slots ?? []).some((s) => eqId(s.sessionId, cur.to) && OCCUPYING.has(s.state))) return true;
      const nowMs = d.now().getTime();
      if (nowMs >= lastNotOccupiedAt && nowMs - lastNotOccupiedAt < OCCUPANCY_CACHE_MS) return false;
      if (await findOccupancy(ctx.dir, p, seat, cur.to, d, key)) return true;
      lastNotOccupiedAt = d.now().getTime();
      return false;
    } catch { return true; }
  };

  const vRes = await verifyModel({
    rest, sessionId: h.to, model: h.model, from: proj.main.sessionId, projectId: pid, roleId: h.roleId, name: redact(proj.name, key),
    runPatch: (send) => lockMain(ctx, pid, async (sdir, p) => { await assertModelReady(sdir, p); return send(); }),
    runCheck: (send) => lockMain(ctx, pid, async (sdir, p) => { await assertModelReady(sdir, p); return send(); }),
    stop: checkStop,
  }, d);

  if (!vRes.ok) {
    return lockMain(ctx, pid, async (sdir, p) => {
      const { cur, seat } = await assertModelReady(sdir, p);
      const nextH = { ...cur, state: 'DISCARDED', reason: 'MODEL' };
      const nextP = { ...p, handoffs: putBy(p.handoffs, nextH, 'handoffId') };
      await writeProj(sdir, nextP, d);
      lines.push(`handoff ${cur.handoffId.slice(0, 8)}: model check failed (${vRes.cause}) for ${cur.to}`);
      lines.push(await g6Line(sdir, nextP, seat, cur.to, d, key));
      return { handoff: nextH, exit: 1, lines };
    });
  }

  return lockMain(ctx, pid, async (sdir, p) => {
    const { cur, seat } = await assertModelReady(sdir, p);
    const now = d.now(), until = new Date(now.getTime() + ASSIGN_UNTIL_MS).toISOString();
    const record = isMain ? null : buildHandoffData(cur.d1, p, seat, cur.handoffId, cur.seq, cur.to, key).record;
    const hOffer = { ...cur, until, record, state: 'OFFER', reason: null, switchedAt: null };
    const res = await sendHandoffOffer(sdir, p, seat, hOffer, rest, d, key, { now });
    if (res.handoff.state === 'DISCARDED' && res.handoff.started && res.handoff.to) {
      lines.push(await g6Line(sdir, res.proj, res.seat, res.handoff.to, d, key));
    }
    return { handoff: res.handoff, ev: res.ev, exit: exitOf(res.ev), lines };
  });
}

async function prepareHandoffAbort(ctx, ownId) {
  const proj = await requireMain(ctx.dir, ownId, ctx.deps);
  const isMain = Boolean(ctx.opts.main);
  const seat = isMain ? mainAsSeat(proj) : findSeat(proj, ctx.opts.seat);
  if (!openHandoffOf(proj, seat.roleId)) {
    fail('NO_HANDOFF', isMain ? 'No open handoff for main' : 'No open handoff for this seat');
  }
  return { proj, seat, isMain };
}

function runHandoffAbort(ctx, key) {
  const { deps: d, handoff: { proj, seat: preSeat, isMain = false } } = ctx;
  return lockMain(ctx, proj.projectId, async (sdir, p) => {
    if (p.status === 'CLOSED') fail('NO_PROJECT', 'Project is no longer active');
    const seat = isMain ? mainAsSeat(p) : findSlot(p, preSeat.roleId);
    const openH = seat ? openHandoffOf(p, seat.roleId) : null;
    if (!openH) fail('NO_HANDOFF', isMain ? 'No open handoff for main' : 'No open handoff for this seat');
    const nextH = { ...openH, state: 'DISCARDED', reason: 'ABORTED' };
    const nextEvents = (seat.events ?? []).map((e) => (
      !e.endState && (e.typ === 'HANDOFF' || e.typ === 'HANDOFF_DATA') && eqId(e.handoffId, openH.handoffId)
        ? { ...e, state: 'DONE', endState: 'FAILED(ABORTED)' } : e
    ));
    const nextP = putRole({ ...p, handoffs: putBy(p.handoffs, nextH, 'handoffId') }, { ...seat, events: nextEvents });
    await writeProj(sdir, nextP, d);
    const note = nextH.startOpen
      ? `a session titled ${markerOf(nextH)} may exist; the next ${isMain ? 'wsr handoff new --main' : 'wsr handoff new for this seat'} looks for it first`
      : (nextH.started && nextH.to ? await g6Line(sdir, nextP, seat, nextH.to, d, key) : null);
    return { handoff: nextH, note };
  });
}


const HANDOFF_REJECT_END = {
  CLOSING: 'FAILED(CLOSING)',
  SEAT_CHANGED: 'FAILED(RELEASED)',
  MAIN_CHANGED: 'FAILED(SWITCHED)',
};

function endHandoffData(events, handoffId, endState) {
  let changed = false;
  const next = events.map((ev) => {
    if (!ev.endState && ev.typ === 'HANDOFF_DATA' && eqId(ev.handoffId, handoffId)) {
      changed = true;
      return { ...ev, state: 'DONE', endState };
    }
    return ev;
  });
  return changed ? next : events;
}

function discardHandoffWithData(proj, h, reason) {
  const base = setHandoff(proj, h, 'DISCARDED', reason);
  const endState = HANDOFF_REJECT_END[reason];
  if (!endState) return base;
  if (h.kind === 'main') {
    if (!Array.isArray(base.mainEvents)) return base;
    const mainEvents = endHandoffData(base.mainEvents, h.handoffId, endState);
    return mainEvents === base.mainEvents ? base : { ...base, mainEvents };
  }
  const seat = findSlot(base, h.roleId);
  if (!seat || !Array.isArray(seat.events)) return base;
  const events = endHandoffData(seat.events, h.handoffId, endState);
  return events === seat.events ? base : putSlot(base, { ...seat, events });
}

export async function handleHandoffOk(ctx, { out, err, safeText, formatEventLine, redact: redactFn }) {
  const { dir, ownId, parsed: msg, rest, deps: d } = ctx, key = keyOf(d);
  const rm = UUID_RE.test(msg.projectId) && UUID_RE.test(msg.roleId) && UUID_RE.test(msg.from)
    ? HANDOFF_REF_RE.exec(String(msg.text ?? '').split('\n')[0]) : null;
  const handoffId = rm?.[1], seq = rm ? Number(rm[2]) : NaN;
  if (!rm || !UUID_RE.test(handoffId) || !Number.isSafeInteger(seq) || seq < 1) return null;
  const matchH = (p) => (p?.handoffs ?? []).find((h) => eqId(h.handoffId, handoffId) && h.seq === seq && eqId(h.to, msg.from) && eqId(h.roleId, msg.roleId));
  const pPre = await readProject(dir, msg.projectId, d);
  const hPre = matchH(pPre);
  if (!pPre || !hPre || (!eqId(pPre.main?.sessionId, ownId) && !(hPre.kind === 'main' && hPre.state === 'SWITCHED' && eqId(hPre.from, ownId)))) return null;
  rest.preflight();
  const res = await lockProj(ctx, msg.projectId, async (sdir, proj) => {
    const h = matchH(proj);
    if (!h) return { kind: 'none' };
    if (h.state === 'SWITCHED') return { kind: 'ack', switched: false, failed: [] };
    if (h.state !== 'RECORD') return { kind: 'nack', reason: 'HANDOFF_DISCARDED' };
    if (h.kind === 'main') {
      const lockStartMs = d.now().getTime();
      const hasOpenSeatH = (proj.handoffs ?? []).some((x) => OPEN_HANDOFF_STATES.has(x.state) && x.kind !== 'main' && !eqId(x.roleId, proj.main.roleId));
      const badReason = proj.status === 'CLOSED' || isProjectLocked(proj) ? 'CLOSING'
        : !eqId(proj.main?.sessionId, h.from) ? 'MAIN_CHANGED'
        : ((proj.slots ?? []).some((s) => REBUILD_STATES.has(s.state)) || hasOpenSeatH) ? 'SEAT_CHANGED' : null;
      if (badReason) {
        await writeProj(sdir, discardHandoffWithData(proj, h, badReason), d);
        return { kind: 'nack', reason: 'HANDOFF_DISCARDED' };
      }
      const now = d.now(), sender = redactFn(proj.name);
      const nextMain = {
        ...proj.main, sessionId: h.to, predecessors: [...(proj.main.predecessors ?? []), h.from],
        ...(h.model ? { models: { ...(proj.main.models ?? {}), orchestrator: h.model } } : {}),
      };
      const switchedH = { ...h, state: 'SWITCHED', switchedAt: now.toISOString() };
      const mwList = [];
      const nextSlots = (proj.slots ?? []).map((seat) => {
        if (seat.state !== 'ACTIVE') return seat;
        const mwEvId = d.randomUUID();
        const mwEv = makeSlotEv('MAIN_SWITCH', proj, seat, mwEvId, now, sender,
          mainSwitchText(sender, h.handoffId, h.to, proj.stateHost),
          { from: h.from, targetId: seat.sessionId, handoffId: h.handoffId });
        mwList.push({ rid: seat.roleId, ev: mwEv });
        return {
          ...seat,
          mainSwitch: { handoffId: h.handoffId, eventId: mwEvId, from: h.from, to: seat.sessionId, newMain: h.to, status: 'OPEN', reported: false },
          events: [...(seat.events ?? []), mwEv],
        };
      });
      const takeId = d.randomUUID();
      const takeEv = makeSlotEv('MSG', proj, mainAsSeat(proj), takeId, now, sender,
        mainTakeoverText(sender, h.handoffId), { from: h.from, targetId: h.to });
      await writeProj(sdir, {
        ...proj, main: nextMain, slots: nextSlots,
        handoffs: putBy(proj.handoffs, switchedH, 'handoffId'),
        mainEvents: [...endHandoffData(proj.mainEvents ?? [], h.handoffId, 'CONFIRMED'), takeEv],
      }, d);
      const failed = [];
      for (const { rid, ev: mwEv } of mwList) {
        if (d.now().getTime() - lockStartMs >= SEARCH_BUDGET_MS) break;
        const next = await runAttempt(sdir, mwEv, rest, d, {
          now: d.now(), holdReports: true,
          save: async (e) => {
            const curP = await readProject(sdir, proj.projectId, d), curS = findSlot(curP, rid);
            if (curP && curS) await writeProj(sdir, maybeCompleteMainHandoffs(putSlot(curP, applyEv(curS, e)), d).proj, d);
          },
        });
        if (next.endState) failed.push(next);
      }
      return { kind: 'ack', switched: true, isMain: true, handoffId: h.handoffId, roleId: 'main', to: h.to, failed, takeId };
    }
    const seat = findSlot(proj, h.roleId);
    const badReason = proj.status === 'CLOSED' || isProjectLocked(proj) ? 'CLOSING'
      : (!seat || seat.state !== 'ACTIVE' || !eqId(seat.sessionId, h.from)) ? 'SEAT_CHANGED' : null;
    if (badReason) {
      await writeProj(sdir, discardHandoffWithData(proj, h, badReason), d);
      return { kind: 'nack', reason: 'HANDOFF_DISCARDED' };
    }
    const now = d.now(), sender = redactFn(proj.name);
    const openSet = new Set((h.openAtStart ?? []).map((x) => x.toLowerCase())), beforeSet = new Set((h.beforeStart ?? []).map((x) => x.toLowerCase()));
    const copies = [];
    const nextEvents = endHandoffData((seat.events ?? []).map((ev) => {
      if (ev.request) return ev.endState ? ev : { ...ev, state: 'DONE', endState: 'FAILED(SWITCHED)' };
      if ((ev.typ !== 'WORK' && ev.typ !== 'ANSWER') || !eqId(ev.target?.sessionId, h.from)
        || (!openSet.has(ev.eventId.toLowerCase()) && beforeSet.has(ev.eventId.toLowerCase()))) return ev;
      let base = stripCopyOf(bodyTextOf(ev.body));
      if (ev.typ === 'ANSWER') {
        const fm = /^question=(\S+)\s+source=/.exec(base);
        const q = (proj.questions ?? []).find((x) => (fm && eqId(x.eventId, fm[1])) || eqId(x.answer?.eventId, ev.eventId));
        base = appendQBlock(base, q, h.to, key, true);
      }
      copies.push(makeSlotEv(ev.typ, proj, seat, d.randomUUID(), now, sender, `copy_of=${ev.eventId}\n\n${base}`,
        { targetId: h.to, copyOf: ev.eventId }));
      return ev.endState ? ev : { ...ev, state: 'DONE', endState: 'REDIRECTED' };
    }), h.handoffId, 'CONFIRMED');
    const predRelId = d.randomUUID();
    const predRelText = [
      `project=${sender}`,
      `handoff=${h.handoffId} successor=${h.to}`,
      '',
      'This role moved to the successor session. Do not continue work for it. Run `wsr archive-self`; if it cannot archive this session, show its output to the user.',
    ].join('\n');
    const predRelEv = {
      ...makeSlotEv('RELEASE', proj, seat, predRelId, now, sender, predRelText, { targetId: h.from, handoffId: h.handoffId }),
      typ: 'PREDECESSOR_RELEASE',
    };
    const nextModels = h.model ? { ...(seat.models ?? {}), orchestrator: h.model } : seat.models;
    const nextSeat = {
      ...seat, sessionId: h.to, hostComputerId: h.toHost, models: nextModels, request: null,
      predecessors: [...(seat.predecessors ?? []), h.from], events: [...nextEvents, ...copies, predRelEv],
    };
    const switchedH = {
      ...h, fromHost: seat.hostComputerId ?? null, predecessorRelease: predRelId,
      state: 'SWITCHED', switchedAt: now.toISOString(),
    };
    await writeProj(sdir, putSlot({ ...proj, handoffs: putBy(proj.handoffs, switchedH, 'handoffId') }, nextSeat), d);
    const failed = [];
    const saveSlotEv = async (e) => {
      const curP = await readProject(sdir, proj.projectId, d), curS = findSlot(curP, seat.roleId);
      if (curP && curS) await saveSlot(sdir, curP, putEv(curS, e), d);
    };
    for (const c of copies) {
      const next = await runAttempt(sdir, c, rest, d, { now, save: saveSlotEv });
      if (next.endState) failed.push(next);
    }
    const predRelRes = await runAttempt(sdir, predRelEv, rest, d, { now, save: saveSlotEv });
    return { kind: 'ack', switched: true, roleId: seat.roleId, to: h.to, failed, predRelLine: predRelRes.endState ? predRelRes : null };
  });
  if (res.kind === 'none') return null;
  if (res.kind === 'nack') {
    await sendStoredAck(rest, msg.from, buildReply({ typ: 'NACK', ref: msg.eventId, from: ownId, target: msg.from, reason: res.reason }), err);
    out(safeText(`receive: NACK(${res.reason}) e=${msg.eventId}`));
    return { exit: 1, consumed: false };
  }
  const ack = buildReply({ typ: 'ACK', ref: msg.eventId, from: ownId, target: msg.from });
  out(safeText(`receive: HANDOFF_OK e=${msg.eventId} ${res.switched ? `switched role=${res.roleId} to=${res.to}` : 'already switched'}`));
  for (const f of res.failed ?? []) out(formatEventLine(f, d.now()));
  if (res.predRelLine) out(formatEventLine(res.predRelLine, d.now()));
  if (res.switched && res.isMain) {
    const id8 = res.handoffId.slice(0, 8).toLowerCase();
    out(`handoff ${id8}: switched; session ${res.to} is now the main. Tell the user to continue in that session. Decide nothing more for this project and run no main commands; keep running wsr receive for router messages. Run wsr archive-self only after the router says the main change is complete.`);
  }
  const ackSent = await sendStoredAck(rest, msg.from, ack, err);
  if (res.switched && res.isMain && res.takeId) await sendPlannedMainEvent(ctx, msg.projectId, res.takeId);
  return { exit: Math.max(ackSent ? 0 : 1, res.predRelLine ? exitOf(res.predRelLine) : 0, ...(res.failed ?? []).map(exitOf)), consumed: ackSent };
}


const matchHandoffId = (u, arg) => (UUID_RE.test(arg) ? eqId(u.handoffId, arg) : u.handoffId.slice(0, 8).toLowerCase() === arg.toLowerCase());

async function isMainReservationCompleted(dir, sid, u, d) {
  if (u?.kind !== 'main' || !UUID_RE.test(u.projectId ?? '')) return false;
  const p = await readProject(dir, u.projectId, d);
  if (!p || !eqId(p.main?.sessionId, sid)) return false;
  return (p.handoffs ?? []).some((h) => h.kind === 'main' && eqId(h.handoffId, u.handoffId) && h.state === 'SWITCHED' && eqId(h.to, sid));
}

export async function clearCompletedMainReservation(ctx, ownId = '', skipAck = null) {
  const d = ctx.deps, sid = ownId || (typeof d.env?.FACTORY_SESSION_ID === 'string' ? d.env.FACTORY_SESSION_ID.trim() : '');
  if (!UUID_RE.test(sid)) return;
  const isPendingAck = (u) => Boolean(skipAck && eqId(u?.mainSessionId, skipAck.from) && (u?.ok ?? []).some((id) => eqId(id, skipAck.ref)));
  const sess = await readSession(ctx.dir, sid, d);
  if (isPendingAck(sess?.handoff) || !(await isMainReservationCompleted(ctx.dir, sid, sess?.handoff, d))) return;
  await withState(ctx.argv, d, async ({ dir: sdir }) => {
    const cur = await readSession(sdir, sid, d);
    if (!isPendingAck(cur?.handoff) && await isMainReservationCompleted(sdir, sid, cur?.handoff, d)) {
      await updateJson(sessionPath(sdir, sid, d), () => ({ handoff: undefined }), d);
    }
  });
}

async function scanLiveConfirmations(dir, d) {
  const sessions = await scanSessionRecords(dir, d);
  const out = [], now = d.now();
  for (const { id, data } of sessions) {
    const u = liveHandoff(data, now);
    if (await isMainReservationCompleted(dir, id, u, d)) continue;
    const lastId = u?.phase === 'CONFIRMED' ? (u.ok ?? []).at(-1) : null;
    if (lastId) out.push({ id, u, lastId, ev: await readJsonOrNull(d.fs, outboxEventPath(dir, lastId, d)) });
  }
  return out;
}

const requireConfirmable = (sess, arg, now) => {
  const u = liveHandoff(sess, now);
  if (!u || (u.phase !== 'RECORD' && u.phase !== 'CONFIRMED') || !matchHandoffId(u, arg)) {
    fail('NO_HANDOFF', 'No confirmable handoff for this session');
  }
  return u;
};

async function prepareHandoffConfirm(ctx, ownId) {
  if (!UUID_RE.test(ownId)) fail('NO_SESSION', 'FACTORY_SESSION_ID is missing or invalid');
  const u = requireConfirmable(await readSession(ctx.dir, ownId, ctx.deps), ctx.opts.handoffId, ctx.deps.now());
  ctx.rest.preflight();
  return { ownId, handoffId: u.handoffId };
}

function runHandoffConfirm(ctx, key) {
  const { rest, opts, deps: d, handoffConfirm: { ownId } } = ctx;
  return withState(ctx.argv, d, async ({ dir: sdir }) => {
    const now = d.now(), u = requireConfirmable(await readSession(sdir, ownId, d), opts.handoffId, now);
    const sendNew = async (evId, nextU) => {
      rest.preflight();
      await updateJson(sessionPath(sdir, ownId, d), () => ({ handoff: nextU }), d);
      return { handoffId: u.handoffId, ev: await runAttempt(sdir, makeHandoffOkEv(u, ownId, evId, now, key), rest, d) };
    };
    if (u.phase === 'RECORD') { const id = d.randomUUID(); return sendNew(id, { ...u, phase: 'CONFIRMED', ok: [id] }); }
    const okList = Array.isArray(u.ok) ? u.ok : [], lastId = okList.at(-1);
    if (!lastId) { const id = d.randomUUID(); return sendNew(id, { ...u, ok: [id] }); }
    const existing = await readOutboxRecord(sdir, lastId, d);
    if (!existing) return { handoffId: u.handoffId, ev: await runAttempt(sdir, makeHandoffOkEv(u, ownId, lastId, now, key), rest, d) };
    if (!existing.endState) {
      return { handoffId: u.handoffId, ev: (existing.attempts ?? []).some((a) => a?.class === 'accepted') ? existing : await runAttempt(sdir, existing, rest, d) };
    }
    if ((existing.log ?? []).some(isDecisiveReply)) return { handoffId: u.handoffId, ev: existing };
    const id2 = d.randomUUID(), { noAnswerReportedFor: _nr, ...baseU } = u;
    return sendNew(id2, { ...baseU, ok: [...okList, id2] });
  });
}

export const hasMissingHandoffOk = async (ctx) => (await scanLiveConfirmations(ctx.dir, ctx.deps)).some((x) => x.ev === null);

export async function processSuccessorHandoffs(ctx, push) {
  const d = ctx.deps, key = keyOf(d), targets = (await scanLiveConfirmations(ctx.dir, d)).filter((x) => x.ev === null);
  if (!targets.length) return;
  await withState(ctx.argv, d, async ({ dir: sdir }) => {
    for (const { id, lastId } of targets) {
      if (ctx.overBudget?.()) break;
      const u = liveHandoff(await readSession(sdir, id, d), d.now());
      if (await isMainReservationCompleted(sdir, id, u, d)) continue;
      if (u?.phase !== 'CONFIRMED' || !eqId((u.ok ?? []).at(-1), lastId) || (await readJsonOrNull(d.fs, outboxEventPath(sdir, lastId, d))) !== null) continue;
      const ev = await runAttempt(sdir, makeHandoffOkEv(u, id, lastId, d.now(), key), ctx.rest, d, { holdReports: ctx.holdReports });
      if (ev.endState) push?.([{ eventId: ev.eventId, typ: ev.typ, target: ev.target, endState: ev.endState, exit: exitOf(ev), deadlineAt: ev.deadlineAt }]);
    }
  });
}

export async function takeSuccessorHandoffHints(ctx, ownId = '') {
  const d = ctx.deps, sid = ownId || (typeof d.env?.FACTORY_SESSION_ID === 'string' ? d.env.FACTORY_SESSION_ID.trim() : '');
  if (!UUID_RE.test(sid)) return [];
  const check = async (dir) => {
    const u = liveHandoff(await readSession(dir, sid, d), d.now());
    if (await isMainReservationCompleted(dir, sid, u, d)) return null;
    const lastId = u?.phase === 'CONFIRMED' ? (u.ok ?? []).at(-1) : null;
    if (!lastId || eqId(u.noAnswerReportedFor, lastId)) return null;
    const ev = await readJsonOrNull(d.fs, outboxEventPath(dir, lastId, d));
    return ev?.endState && !(ev.log ?? []).some(isDecisiveReply) ? { u, lastId } : null;
  };
  if (!(await check(ctx.dir))) return [];
  return withState(ctx.argv, d, async ({ dir: sdir }) => {
    const hit = await check(sdir);
    if (!hit) return [];
    await updateJson(sessionPath(sdir, sid, d), () => ({ handoff: { ...hit.u, noAnswerReportedFor: hit.lastId } }), d);
    const id8 = hit.u.handoffId.slice(0, 8);
    return [`handoff ${id8}: no answer from the main; run \`wsr handoff confirm ${id8}\``];
  });
}

function isArchiveCheckDue(p, h, hostComputerId, nowMs) {
  if (!p || p.status === 'CLOSED' || !hostComputerId || p.stateHost !== hostComputerId) return false;
  if (h.state !== 'SWITCHED' || isArchiveFinal(h)) return false;
  const isMain = h.kind === 'main';
  const ev = isMain ? null : predecessorReleaseEvOf(p, h);
  if (isMain ? !h.completedAt : (!h.predecessorRelease || !ev || !ev.endState)) return false;
  if (h.archive?.at) {
    const at = Date.parse(h.archive.at);
    return !Number.isFinite(at) || at <= nowMs - ARCHIVE_INTERVAL_MS || at > nowMs + ARCHIVE_INTERVAL_MS;
  }
  return nowMs >= (isMain ? Date.parse(h.completedAt) : releaseEndMs(ev)) + ARCHIVE_INTERVAL_MS;
}

export async function findArchiveCheckCandidates(ctx) {
  const d = ctx.deps;
  const cfg = ctx.cfg !== undefined ? ctx.cfg : await readConfig(ctx.dir, d);
  const hostId = cfg?.hostComputerId;
  if (!hostId) return [];
  const nowMs = d.now().getTime(), out = [];
  for (const p of await openProjects(ctx.dir, d)) {
    for (const h of p.handoffs ?? []) {
      if (isArchiveCheckDue(p, h, hostId, nowMs)) out.push({ pid: p.projectId, handoffId: h.handoffId });
    }
  }
  return out;
}

export async function processArchiveChecks(ctx, candidates) {
  const d = ctx.deps;
  for (const { pid, handoffId } of candidates) {
    if (ctx.overBudget?.()) break;
    const step = await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const cfg = await readConfig(sdir, d), p = await readProject(sdir, pid, d);
      const h = (p?.handoffs ?? []).find((x) => eqId(x.handoffId, handoffId));
      if (!h || !isArchiveCheckDue(p, h, cfg?.hostComputerId, d.now().getTime())) return { kind: 'skip' };
      const nowIso = d.now().toISOString(), prev = h.archive ?? {}, isMain = h.kind === 'main';
      const saveStatus = async (status) => {
        const nextH = { ...h, archive: { ...prev, status, since: prev.since ?? nowIso, at: nowIso, reported: prev.reported ?? false } };
        await writeProj(sdir, { ...p, handoffs: putBy(p.handoffs, nextH, 'handoffId') }, d);
      };
      if (!isMain && !predecessorReleaseOk(predecessorReleaseEvOf(p, h))) { await saveStatus('NOT_RELEASED'); return { kind: 'done' }; }
      const fromHost = isMain ? p.stateHost : h.fromHost;
      if (fromHost && fromHost !== cfg.hostComputerId) { await saveStatus('UNCHECKABLE'); return { kind: 'done' }; }
      if (ctx.overBudget?.()) return { kind: 'stop' };
      ctx.rest.preflight();
      const since = prev.since ?? nowIso;
      await saveStatus(prev.status ?? 'OPEN');
      return { kind: 'check', from: h.from, since };
    });
    if (step.kind === 'stop') break;
    if (step.kind !== 'check') continue;
    const localBefore = await hasLocalArchiveEvidence(step.from, d);
    const presence = await checkHomePresence(ctx.rest, step.from, ctx.overBudget);
    await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const p = await readProject(sdir, pid, d);
      const h = (p?.handoffs ?? []).find((x) => eqId(x.handoffId, handoffId));
      if (!p || p.status === 'CLOSED' || !h || h.state !== 'SWITCHED' || isArchiveFinal(h)) return;
      const localNow = localBefore && presence === 'absent' ? await hasLocalArchiveEvidence(step.from, d) : false;
      const elapsed = d.now().getTime() - Date.parse(step.since);
      const status = localNow ? 'ARCHIVED'
        : presence === 'present' ? (elapsed >= ARCHIVE_LIMIT_MS ? 'NOT_ARCHIVED' : 'OPEN')
        : (elapsed >= ARCHIVE_LIMIT_MS ? 'UNCHECKABLE' : 'OPEN');
      const nextH = { ...h, archive: { ...(h.archive ?? {}), status, since: step.since, at: h.archive?.at ?? d.now().toISOString(), reported: h.archive?.reported ?? false } };
      await writeProj(sdir, { ...p, handoffs: putBy(p.handoffs, nextH, 'handoffId') }, d);
    });
  }
}

const activeRoleLines = (projects, pid, sid, key) => {
  const from8 = sid.slice(0, 8).toLowerCase(), mains = [], seats = [];
  for (const x of projects) {
    if (x.status === 'CLOSED' || eqId(x.projectId, pid)) continue;
    const name = redact(x.name ?? x.projectId, key);
    if (eqId(x.main?.sessionId, sid)) mains.push(`do not archive ${from8}: it is the main of project ${name}`);
    else if ((x.slots ?? []).some((s) => eqId(s.sessionId, sid) && OCCUPYING.has(s.state))) {
      seats.push(`do not archive ${from8}: it is already a seat in project ${name}`);
    }
  }
  return [...mains, ...seats];
};

const formatArchiveHints = (p, h, projects, key) => {
  const id8 = h.handoffId.slice(0, 8), status = h.archive?.status;
  if (status === 'ARCHIVED') return [`handoff ${id8}: predecessor ${h.from.slice(0, 8)} archived`];
  if (status === 'NOT_ARCHIVED' || status === 'UNCHECKABLE' || status === 'NOT_RELEASED') {
    const lines = activeRoleLines(projects, p.projectId, h.from, key);
    if (lines.length) return lines;
  }
  if (status === 'NOT_ARCHIVED') return [`handoff ${id8}: predecessor ${h.from} is not archived; ask the user to archive it in the Factory app`];
  if (status === 'UNCHECKABLE') return [`handoff ${id8}: predecessor ${h.from} could not be checked; ask the user to check it in the Factory app`];
  if (status === 'NOT_RELEASED') return [`handoff ${id8}: predecessor ${h.from} did not confirm the release; ask the user to archive it in the Factory app`];
  return [];
};

export async function takeArchiveHints(ctx, ownId = '') {
  const d = ctx.deps, sid = ownId || (typeof d.env?.FACTORY_SESSION_ID === 'string' ? d.env.FACTORY_SESSION_ID.trim() : '');
  if (!UUID_RE.test(sid)) return [];
  const hasPending = (p) => eqId(p.main?.sessionId, sid) && (p.handoffs ?? []).some((h) => isArchiveFinal(h) && !h.archive?.reported);
  if (!(await scanProjects(ctx.dir, d)).some(hasPending)) return [];
  return withState(ctx.argv, d, async ({ dir: sdir }) => {
    const out = [], projects = await scanProjects(sdir, d), key = keyOf(d);
    for (const p of projects) {
      if (!hasPending(p)) continue;
      const nextHandoffs = (p.handoffs ?? []).map((h) => {
        if (!isArchiveFinal(h) || h.archive?.reported) return h;
        out.push(...formatArchiveHints(p, h, projects, key));
        return { ...h, archive: { ...h.archive, reported: true } };
      });
      await writeProj(sdir, { ...p, handoffs: nextHandoffs }, d);
    }
    return out;
  });
}

const needsMwHint = (s) => s.state === 'ACTIVE' && Boolean(s.mainSwitch) && eqId(s.mainSwitch.to, s.sessionId)
  && s.mainSwitch.status !== 'OPEN' && s.mainSwitch.status !== 'CONFIRMED' && !s.mainSwitch.reported;

export async function takeMainSwitchHints(ctx, ownId = '') {
  const d = ctx.deps, sid = ownId || (typeof d.env?.FACTORY_SESSION_ID === 'string' ? d.env.FACTORY_SESSION_ID.trim() : '');
  if (!UUID_RE.test(sid)) return [];
  const hasPending = (p) => p.status !== 'CLOSED' && eqId(p.main?.sessionId, sid) && (p.slots ?? []).some(needsMwHint);
  if (!(await scanProjects(ctx.dir, d)).some(hasPending)) return [];
  return withState(ctx.argv, d, async ({ dir: sdir }) => {
    const out = [];
    for (const p of await scanProjects(sdir, d)) {
      if (!hasPending(p)) continue;
      const nextSlots = (p.slots ?? []).map((s) => {
        if (!needsMwHint(s)) return s;
        const id8 = s.mainSwitch.handoffId.slice(0, 8).toLowerCase(), s8 = slot8Of(s);
        out.push(`handoff ${id8}: seat ${s8} did not confirm the main change (${s.mainSwitch.status}); ask the user to restart that session, then run \`wsr handoff main-switch ${s8}\`, or release the seat with \`wsr team release ${s8}\``);
        return { ...s, mainSwitch: { ...s.mainSwitch, reported: true } };
      });
      await writeProj(sdir, { ...p, slots: nextSlots }, d);
    }
    return out;
  });
}

const hasReadyMainCompletion = (p, hostId) => Boolean(p && p.status !== 'CLOSED' && hostId && p.stateHost === hostId
  && (p.handoffs ?? []).some((h) => h.kind === 'main' && h.state === 'SWITCHED' && !h.completedAt && mainSwitchBlockers(p, h.from).length === 0));

export async function hasPendingMainCompletions(ctx) {
  const d = ctx.deps, cfg = ctx.cfg !== undefined ? ctx.cfg : await readConfig(ctx.dir, d);
  const hostId = cfg?.hostComputerId;
  if (!hostId) return false;
  return (await openProjects(ctx.dir, d)).some((p) => hasReadyMainCompletion(p, hostId));
}

export async function processMainCompletions(ctx) {
  const d = ctx.deps, cfg = ctx.cfg !== undefined ? ctx.cfg : await readConfig(ctx.dir, d);
  const hostId = cfg?.hostComputerId;
  if (!hostId) return false;
  const pids = (await openProjects(ctx.dir, d)).filter((p) => hasReadyMainCompletion(p, hostId)).map((p) => p.projectId);
  if (!pids.length) return false;
  let anyChanged = false;
  await withState(ctx.argv, d, async ({ dir: sdir }) => {
    const curCfg = await readConfig(sdir, d), curHost = curCfg?.hostComputerId;
    for (const pid of pids) {
      const p = await readProject(sdir, pid, d);
      if (!hasReadyMainCompletion(p, curHost)) continue;
      const res = maybeCompleteMainHandoffs(p, d);
      if (res.changed) { await writeProj(sdir, res.proj, d); anyChanged = true; }
    }
  });
  return anyChanged;
}

export async function handoffStartCommand(ctx, { ownId, handoffRecord, key, dry = false }) {
  const handoff = await prepareHandoffStart({ ...ctx, handoffRecord }, ownId, { key });
  return { dry, ...handoff, commit: dry ? null : () => runHandoffStart({ ...ctx, handoff, handoffRecord }, key) };
}

export async function handoffMainSwitchCommand(ctx, { ownId, key, dry = false }) {
  const handoff = await prepareHandoffMainSwitch(ctx, ownId);
  return { dry, ...handoff, commit: dry ? null : () => runHandoffMainSwitch({ ...ctx, handoff }, key) };
}

export async function handoffAskCommand(ctx, { ownId, key, dry = false }) {
  const handoff = await prepareHandoffAsk(ctx, ownId);
  return { dry, ...handoff, commit: dry ? null : () => runHandoffAsk({ ...ctx, handoff }, key) };
}

export async function handoffNewCommand(ctx, { ownId, model, handoffRecord, key, dry = false }) {
  const handoff = await prepareHandoffNew({ ...ctx, model, handoffRecord }, ownId);
  return { dry, ...handoff, commit: dry ? null : () => runHandoffNew({ ...ctx, model, handoffRecord, handoff }, key) };
}

export async function handoffAbortCommand(ctx, { ownId, key, dry = false }) {
  const handoff = await prepareHandoffAbort(ctx, ownId);
  return { dry, ...handoff, commit: dry ? null : () => runHandoffAbort({ ...ctx, handoff }, key) };
}

export async function handoffConfirmCommand(ctx, { ownId, key, dry = false }) {
  const handoffConfirm = await prepareHandoffConfirm(ctx, ownId);
  return { dry, ...handoffConfirm, commit: dry ? null : () => runHandoffConfirm({ ...ctx, handoffConfirm }, key) };
}
