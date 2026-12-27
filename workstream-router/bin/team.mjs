import { fileURLToPath } from 'node:url';
import { DEFAULT_TIMEOUT_MS, RestError, redact } from './rest.mjs';
import {
  FORMAT_VERSION, StateError, UsageError, assertMayWrite, assertNotLocked, eqId, isClosedLeftover,
  isPlainObject, isProjectLocked, isProjectOpen, mayEndDeadline, mayWrite, outboxEventPath,
  pathMod, readJsonOrNull, sessionPath, updateJson, withState,
} from './state.mjs';
import {
  MAX_ATTEMPTS, MAX_DUE_RETRIES, UUID_RE, buildReply, checkHistory, decide, exitOf,
  filterUnblockedOutbox, makeReport, normalizeText, recordReply, reportDecision, runAttempt,
  runDueAttempt, selectDue, sendOne,
} from './delivery.mjs';
import { HANDOFF_DATA_MAX_BYTES, findActiveMainProject, matchesSenderRecord, parseIncoming, presentMessage, readSession } from './receive.mjs';
import { POLL_LIMIT_MS, verifyModel } from './models.mjs';
import {
  ASSIGN_UNTIL_MS, CLOSED_OK, CONT_STATES, REJECTED, WAIT_BRIEF, allRoles, applyEv,
  assertNoOpenMainHandoff, assertNotOccupied, assignDeadlineMs, checkOwnership, cleanProjectName,
  cleanTitle, discardOpenHandoffs, endClosedLeftovers, endHeldEvents, fail, findRole, findSeat, findSlot,
  isDecisiveReply, isEventHeldForSeat, isMainOrPrev, isMainRole,
  keyOf, listHostWorkstreams, lockMain,
  lockProj, makeReleaseEv, makeSlotEv, maybeCompleteMainHandoffs, nonEmpty, openCopiesOf, openHandoffOf, openProjects, planned, putEv,
  putRole, putSlot, readProject, readSessionHost, requireMain, saveRole, saveSlot,
  scanProjects, slot8Of, stateOf, writeProj,
} from './project.mjs';
import {
  HANDOFF_TOO_LARGE_REASON, beforeUntil, buildHandoffData, cleanSeatName, g6Line, handoffDataText,
  handoffForEv, handoffMatches, handoffTooLargeLine, isHandoffUntilDue, setHandoff, syncHandoffEnd,
} from './handoff.mjs';

const CATALOG_FORMAT_VERSION = 1;
const DROP_STATES = new Set(['UNCLEAR', 'MODEL', 'MODEL_FAILED']);
const CLOSING_REFUSED_TEAM = new Set(['team continue', 'team resolve', 'team release']);
const BUILTIN_CATALOG = fileURLToPath(new URL('../catalog/templates.json', import.meta.url));

export async function lookupTemplate(dir, id, d) {
  const raw = await d.fs.readFile(pathMod(d.platform).join(dir, 'catalog.json'), 'utf8').catch((e) => {
    if (e?.code === 'ENOENT') return null;
    fail('NOT_WRITABLE', 'Cannot read catalog.json', 6);
  });
  const hit = raw !== null ? parseCatalog(raw, false).find((t) => t.id === id) : null;
  if (hit) return hit;
  const bRaw = await d.fs.readFile(d.builtinCatalog ?? BUILTIN_CATALOG, 'utf8').catch(() => {
    fail('CATALOG', 'built-in catalog is invalid', 1);
  });
  const tpl = parseCatalog(bRaw, true).find((t) => t.id === id);
  if (!tpl) throw new UsageError(`unknown template: ${id}`);
  return tpl;
}

function parseCatalog(raw, builtin) {
  const bad = (msg) => {
    if (builtin) fail('CATALOG', 'built-in catalog is invalid', 1);
    throw new UsageError(`invalid catalog.json: ${msg}`);
  };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    bad('malformed JSON');
  }
  if (!isPlainObject(data)) bad('root must be an object');
  if (!builtin && typeof data.formatVersion === 'number' && data.formatVersion > CATALOG_FORMAT_VERSION) {
    fail('FORMATVERSION', 'Unsupported format version', 5);
  }
  if (data.formatVersion !== CATALOG_FORMAT_VERSION) bad(`formatVersion must be ${CATALOG_FORMAT_VERSION}`);
  if (!Array.isArray(data.templates)) bad('templates must be an array');
  const hasExtra = Object.keys(data).some((k) => k !== 'formatVersion' && k !== 'templates');
  if (hasExtra) bad('unknown root field');
  const seenIds = new Set();
  for (const entry of data.templates) {
    const validEntry = isPlainObject(entry) && nonEmpty(entry.id) && nonEmpty(entry.title)
      && typeof entry.text === 'string'
      && (!builtin || (nonEmpty(entry.category) && nonEmpty(entry.source)));
    if (!validEntry) bad('invalid template entry');
    if (seenIds.has(entry.id)) bad(`duplicate template id "${entry.id}"`);
    seenIds.add(entry.id);
  }
  return data.templates;
}

export async function scanEntries(dir, d) {
  return (await scanProjects(dir, d)).flatMap((p) => allRoles(p).flatMap((s) => (s.events ?? [])
    .map((ev) => ({ pid: p.projectId, rid: s.roleId, owner: p.main?.sessionId ?? null, ev }))));
}

export async function scanSlotEvents(dir, d) {
  return (await scanEntries(dir, d)).map((x) => x.ev);
}

async function prepareTeamAdd(ctx, ownId, { resolveTarget, key, text }) {
  const { dir, opts, rest, deps: d } = ctx;
  const proj = await requireMain(dir, ownId, d);
  assertNotLocked(proj);
  assertNoOpenMainHandoff(proj);
  if (opts.template !== undefined) {
    const tpl = ctx.template ?? await lookupTemplate(dir, opts.template, d);
    const workText = text ?? normalizeText(tpl.text);
    if (!workText.trim()) throw new UsageError('template text is empty; pass --text-file');
    rest.preflight();
    return {
      proj, kind: 'template', id: tpl.id, name: cleanProjectName(tpl.title, tpl.id),
      workText, model: ctx.model, agentModel: ctx.agentModel,
    };
  }
  const { sessionId } = await resolveTarget(opts.existing, rest, false);
  if (!UUID_RE.test(sessionId)) throw new UsageError(`invalid target session id: ${sessionId}`);
  const title = await checkOwnership(rest, sessionId), computerId = await readSessionHost(rest, sessionId);
  await assertNotOccupied(dir, sessionId, d, key);
  return {
    proj, kind: 'existing', id: sessionId, name: cleanProjectName(title, sessionId),
    computerId, workText: text, model: ctx.model,
  };
}

function runAssign(ctx, pid, rid, key, { newSeat = null, fromStates = ['MODEL'] } = {}) {
  return lockMain(ctx, pid, async (sdir, proj) => {
    const { rest, deps: d } = ctx;
    assertMayWrite(proj);
    assertNoOpenMainHandoff(proj);
    let seat = newSeat ?? findSlot(proj, rid);
    if (!seat || (!newSeat && !fromStates.includes(seat.state))) {
      fail('INVALID_STATE', 'Seat changed state while waiting');
    }
    await assertNotOccupied(sdir, seat.sessionId, d, key);
    const now = d.now(), until = new Date(now.getTime() + ASSIGN_UNTIL_MS).toISOString();
    const sender = redact(proj.name, key), { reason: _r, restart: _x, noticeEventId: _ne, ...base } = seat;
    const assignText = `project=${sender} mainHost=${proj.stateHost} until=${until}`;
    const ev = makeSlotEv('ASSIGN', proj, seat, d.randomUUID(), now, sender, assignText);
    await runAttempt(sdir, ev, rest, d, { now, save: async (e) => {
      seat = putEv({ ...base, state: 'ASSIGNING', events: seat.events }, e);
      await saveSlot(sdir, proj, seat, d);
    } });
    return seat;
  });
}

async function runModelAndAssign(ctx, proj, seat, key, fromStates = ['MODEL'], { stamp = true } = {}) {
  const { rest, deps: d } = ctx, pid = proj.projectId, rid = seat.roleId;
  const assertSeatReady = (p) => {
    assertMayWrite(p);
    assertNoOpenMainHandoff(p);
    const s = findSlot(p, rid);
    if (!s || !fromStates.includes(s.state)) fail('INVALID_STATE', 'Seat changed state while waiting');
    return s;
  };
  // A tick waits RESTART_AGE_MS from this stamp before it takes over a seat in MODEL. team add
  // stamps in the same write that saves MODEL, right before this call. A retried MODEL_FAILED seat
  // goes back to MODEL so that a tick also reports an interrupted retry.
  if (stamp) await lockMain(ctx, pid, async (sdir, p) => {
    const s = assertSeatReady(p);
    await assertNotOccupied(sdir, s.sessionId, d, key);
    const { reason: _r, restart: _x, noticeAt: _n, noticeEventId: _ne, ...b } = s;
    await saveSlot(sdir, p, { ...b, state: 'MODEL', modelAt: d.now().toISOString() }, d);
  });
  const vRes = await verifyModel({
    rest, sessionId: seat.sessionId, model: seat.models.orchestrator,
    from: proj.main.sessionId, projectId: pid, roleId: rid, name: redact(proj.name, key),
    runPatch: (send) => lockMain(ctx, pid, async (sdir, p) => {
      const s = assertSeatReady(p);
      await assertNotOccupied(sdir, s.sessionId, d, key);
      return send();
    }),
    runCheck: (send) => lockMain(ctx, pid, async (sdir, p) => {
      const s = assertSeatReady(p);
      await assertNotOccupied(sdir, s.sessionId, d, key);
      return send();
    }),
  }, d);
  if (vRes.ok) return { seat: await runAssign(ctx, pid, rid, key, { fromStates }), exit: 0 };
  const failed = await lockMain(ctx, pid, async (sdir, p) => {
    const s = assertSeatReady(p);
    const { restart: _x, ...b } = s;
    const next = { ...b, state: 'MODEL_FAILED', reason: vRes.cause };
    await saveSlot(sdir, p, next, d);
    return next;
  });
  return { seat: failed, exit: 1 };
}

async function runTeamAdd(ctx, key) {
  const { rest, deps: d, team } = ctx, pid = team.proj.projectId, isEx = team.kind === 'existing';
  let seat = {
    roleId: d.randomUUID(), name: team.name, source: { kind: team.kind, id: team.id },
    sessionId: isEx ? team.id : null, hostComputerId: isEx ? team.computerId : null,
    models: { orchestrator: team.model === 'unchanged' ? null : team.model, agent: team.agentModel ?? null },
    state: isEx ? 'MODEL' : 'DRAFT', ...(isEx ? { modelAt: d.now().toISOString() } : {}), workText: team.workText, events: [],
  };
  if (isEx && team.model === 'unchanged') {
    return { seat: await runAssign(ctx, pid, seat.roleId, key, { newSeat: seat }), exit: 0 };
  }
  await lockMain(ctx, pid, async (sdir, p) => {
    assertMayWrite(p);
    assertNoOpenMainHandoff(p);
    if (isEx) await assertNotOccupied(sdir, team.id, d, key);
    await saveSlot(sdir, p, seat, d);
  });
  if (!isEx) {
    seat = await lockMain(ctx, pid, async (sdir, p) => {
      assertMayWrite(p);
      assertNoOpenMainHandoff(p);
      let s = findSlot(p, seat.roleId);
      if (!s || s.state !== 'DRAFT') fail('INVALID_STATE', 'Seat is no longer in DRAFT');
      s = { ...s, state: 'STARTING' };
      await saveSlot(sdir, p, s, d);
      try {
        const cleanedTitle = cleanSeatName(s, key);
        const brief = redact(WAIT_BRIEF.replace('<agentModel>', () => s.models.agent), key);
        const r = await rest.createWorkstream({
          target: { kind: 'computer', computerId: p.stateHost }, title: `${cleanedTitle} [wsr:${slot8Of(s)}]`, brief,
        });
        const validStart = r.status === 201 && isPlainObject(r.data)
          && typeof r.data.sessionId === 'string' && UUID_RE.test(r.data.sessionId);
        if (validStart) {
          const hostId = typeof r.data.computerId === 'string' && r.data.computerId ? r.data.computerId : null;
          s = { ...s, state: 'MODEL', modelAt: d.now().toISOString(), sessionId: r.data.sessionId, hostComputerId: hostId };
        } else s = { ...s, state: 'UNCLEAR' };
      } catch (err) {
        if (err instanceof RestError && (err.code === 'NO_KEY' || err.code === 'AUTH')) {
          await saveSlot(sdir, p, { ...s, state: 'DISCARDED', reason: 'ABORTED' }, d);
          throw err;
        }
        const rejected = err instanceof RestError && err.code === 'HTTP' && (err.status === 400 || err.status === 403);
        s = rejected ? { ...s, state: 'DISCARDED', reason: 'START_REFUSED' } : { ...s, state: 'UNCLEAR' };
      }
      await saveSlot(sdir, p, s, d);
      return s;
    });
    if (seat.state !== 'MODEL') return { seat, exit: seat.state === 'UNCLEAR' ? 3 : 1 };
  }
  return runModelAndAssign(ctx, team.proj, seat, key, ['MODEL'], { stamp: false });
}

const SEAT_CONFIRM_STATES = new Map([['ASSIGN', 'ASSIGNING'], ['WORK', 'ACTIVE'], ['ANSWER', 'ACTIVE'], ['RELEASE', 'RELEASING']]);

function applySeatConfirm(p, s, ev, now, d, redactFn) {
  const nextEv = recordReply(ev, { typ: 'ACK', reason: null }, now);
  let ns = putEv(s, nextEv), workEv = null;
  if (!ev.endState && ev.typ === 'ASSIGN') {
    workEv = isProjectLocked(p) ? null : makeSlotEv('WORK', p, s, d.randomUUID(), now, redactFn(p.name), redactFn(s.workText));
    ns = workEv ? putEv({ ...ns, state: 'ACTIVE' }, workEv) : { ...ns, state: 'ACTIVE' };
  } else if (!ev.endState && ev.typ === 'RELEASE') {
    ns = { ...endHeldEvents(ns), state: 'RELEASED' };
  }
  return { proj: maybeCompleteMainHandoffs(putSlot(p, ns), d).proj, seat: ns, ev: nextEv, workEv };
}

async function findConfirmSeat(dir, parsed, ownId, d) {
  const expected = SEAT_CONFIRM_STATES.get(parsed.typ);
  if (!expected || !UUID_RE.test(parsed.projectId) || !UUID_RE.test(parsed.roleId)) return null;
  const p = await readProject(dir, parsed.projectId, d);
  if (!isProjectOpen(p) || (p.main?.roleId && openHandoffOf(p, p.main.roleId)) || !eqId(p.main?.sessionId, parsed.from)) return null;
  const s = findSlot(p, parsed.roleId);
  const ev = s && eqId(s.sessionId, ownId) && s.state === expected ? (s.events ?? []).find((e) => matchesSenderRecord(e, parsed, ownId)) : null;
  if (!ev) return null;
  if (parsed.typ === 'ASSIGN') {
    const m = (await readSession(dir, ownId, d))?.membership;
    if (!m || !eqId(m.projectId, parsed.projectId) || !eqId(m.roleId, parsed.roleId) || !eqId(m.mainSessionId, parsed.from)) return null;
  }
  return { p, s, ev };
}

export async function confirmSeatLocally(ctx, io) {
  const { parsed, dir, ownId, deps: d } = ctx;
  let confirmed = false;
  try {
    if (!(await findConfirmSeat(dir, parsed, ownId, d))) return false;
    return await withState(ctx.argv, d, async ({ dir: sdir }) => {
      const hit = await findConfirmSeat(sdir, parsed, ownId, d);
      if (!hit) return false;
      const { proj: nextP, seat: nextS, workEv } = applySeatConfirm(hit.p, hit.s, hit.ev, d.now(), d, io.redact);
      await writeProj(sdir, nextP, d);
      // Once ASSIGN is confirmed in the project record, no ACK is needed even if WORK delivery stops below.
      confirmed = true;
      if (!workEv) return true;
      const workAck = buildReply({ typ: 'ACK', ref: workEv.eventId, from: ownId, target: parsed.from });
      await updateJson(sessionPath(sdir, ownId, d), (prev) => ({ ledger: { ...(prev?.ledger ?? {}), [workEv.eventId]: { typ: 'WORK', reply: workAck } } }), d);
      presentMessage(parseIncoming(workEv.body), null, io.out, io.safeText);
      await writeProj(sdir, applySeatConfirm(nextP, nextS, workEv, d.now(), d, io.redact).proj, d);
      return true;
    });
  } catch { return confirmed; }
}

export async function handleSlotReply(ctx, { out, outEvent, safeText, formatEventLine, redact: redactFn }) {
  const { dir, ownId, parsed: reply, deps: d } = ctx;
  const matchEv = (e) => eqId(e.eventId, reply.ref) && eqId(e.target?.sessionId, reply.from);
  const hit = (await scanProjects(dir, d)).flatMap((p) => (isMainOrPrev(p, ownId)
    ? allRoles(p).filter((s) => (s.events ?? []).some(matchEv)).map((s) => ({ pid: p.projectId, rid: s.roleId }))
    : []))[0];
  if (!hit) return null;
  const res = await lockProj(ctx, hit.pid, async (sdir, p) => {
    const s = findRole(p, hit.rid), ev = s?.events?.find(matchEv);
    if (!ev) return null;
    const now = d.now(), hadDecisive = (ev.log ?? []).some(isDecisiveReply);
    const mwMatch = ev.typ === 'MAIN_SWITCH' && Boolean(s.mainSwitch && eqId(s.mainSwitch.handoffId, ev.handoffId) && eqId(s.mainSwitch.to, reply.from));
    const mwSwitched = ev.typ === 'MAIN_SWITCH' && !eqId(s.sessionId, reply.from);
    const isCurrentMain = Boolean(p.main?.sessionId) && eqId(p.main.sessionId, ownId);
    // The close ended this event before the seat answered, so its ACK still proves the delivery.
    const endedByClose = !isProjectOpen(p) && ev.endState === 'FAILED(CLOSING)' && !ev.typ.startsWith('HANDOFF');
    const rawNext = recordReply(ev, { typ: reply.typ, reason: reply.reason }, now, { allowLateAck: mwMatch || mwSwitched || endedByClose });
    const forCurrentMain = Boolean(p.main?.sessionId) && !isCurrentMain && Boolean(rawNext.endState) && exitOf(rawNext) > 0;
    const nextEv = forCurrentMain && !ev.endState ? { ...rawNext, reportPending: true } : rawNext;
    if (ev.endState === 'REDIRECTED') {
      await saveRole(sdir, p, putEv(s, nextEv), d);
      const copy = (s.events ?? []).find((c) => eqId(c.copyOf, ev.eventId));
      return { ev: nextEv, redirectedCopy8: copy ? copy.eventId.slice(0, 8) : '-' };
    }
    let ns = putEv(s, nextEv), nextP = putRole(p, ns), hints = [], dataEv = null, dataH = null;
    const isSeatAck = reply.typ === 'ACK' && !endedByClose && SEAT_CONFIRM_STATES.has(ev.typ) && !isMainRole(p, s.roleId);
    if (isSeatAck) ({ proj: nextP, seat: ns } = applySeatConfirm(p, s, ev, now, d, redactFn));
    else if (mwMatch && nextEv.endState) {
      const mwUpdate = reply.typ === 'ACK' && nextEv.endState === 'CONFIRMED'
        ? { ...s.mainSwitch, status: 'CONFIRMED' }
        : (!ev.endState && s.mainSwitch.status !== 'CONFIRMED' && eqId(s.mainSwitch.eventId, ev.eventId)
          ? { ...s.mainSwitch, status: nextEv.endState } : null);
      if (mwUpdate) { ns = { ...ns, mainSwitch: mwUpdate }; nextP = putRole(p, ns); }
    } else if (!ev.endState && ev.typ === 'ASSIGN' && nextEv.endState) {
      nextP = putSlot(p, { ...ns, state: 'RELEASED' });
    } else if (!ev.endState && ev.typ === 'RELEASE' && nextEv.endState) {
      nextP = putSlot(p, { ...endHeldEvents(ns), state: 'RELEASED' });
    } else if ((ev.typ === 'HANDOFF' || ev.typ === 'HANDOFF_DATA') && !hadDecisive && isDecisiveReply(reply)) {
      const h = handoffForEv(p, ev);
      if (ev.typ === 'HANDOFF' && h?.state === 'OFFER') {
        if (reply.typ === 'ACK') {
          const seat = findRole(p, h.roleId);
          const badReason = !mayWrite(p) ? 'CLOSING'
            : (!seat || seat.state !== 'ACTIVE' || !eqId(seat.sessionId, h.from)) ? 'SEAT_CHANGED' : null;
          if (badReason) {
            nextP = putRole(setHandoff(p, h, 'DISCARDED', badReason), ns);
          } else if (beforeUntil(h, now.getTime())) {
            const isM = h.kind === 'main';
            const built = isM
              ? (h.d1 ? buildHandoffData(h.d1, p, seat, h.handoffId, h.seq, h.to, keyOf(d), { main: true })
                : { ok: Buffer.byteLength(handoffDataText(h.handoffId, h.seq, h.record), 'utf8') <= HANDOFF_DATA_MAX_BYTES,
                  record: h.record, text: handoffDataText(h.handoffId, h.seq, h.record) })
              : { ok: true, record: h.record, text: handoffDataText(h.handoffId, h.seq, h.record) };
            if (!built.ok) {
              nextP = putRole(setHandoff(p, h, 'DISCARDED', HANDOFF_TOO_LARGE_REASON), ns);
              hints.push(handoffTooLargeLine(h.handoffId.slice(0, 8)));
              if (h.started && h.to) hints.push(await g6Line(sdir, nextP, seat, h.to, d, keyOf(d)));
            } else {
              dataH = isM ? { ...h, record: built.record } : h;
              dataEv = makeSlotEv('HANDOFF_DATA', p, s, d.randomUUID(), now, redactFn(p.name),
                built.text, { targetId: h.to, handoffId: h.handoffId });
              nextP = putRole(setHandoff(p, dataH, 'RECORD', null), putEv(ns, dataEv));
            }
          } else {
            nextP = putRole(setHandoff(p, h, 'DISCARDED', 'DEADLINE'), ns);
          }
        } else {
          const gr = reply.reason;
          nextP = putRole(setHandoff(p, h, 'DISCARDED', gr), ns);
          if (gr === 'UNKNOWN_TYPE') hints.push("The successor's router does not know HANDOFF; run `droid plugin update` on its machine and start again.");
        }
      } else if (ev.typ === 'HANDOFF_DATA' && h?.state === 'RECORD' && reply.typ === 'NACK') {
        nextP = putRole(setHandoff(p, h, 'DISCARDED', reply.reason), ns);
      }
    }
    if (!isSeatAck) nextP = maybeCompleteMainHandoffs(nextP, d).proj;
    if (dataEv) ctx.rest.preflight();
    await writeProj(sdir, nextP, d);
    let failedDataEv = null;
    if (dataEv) {
      if (!beforeUntil(dataH, d.now().getTime())) {
        const deadlineEv = { ...dataEv, state: 'DONE', endState: 'FAILED(DEADLINE)', reportPending: true };
        await writeProj(sdir, putRole(setHandoff(nextP, dataH, 'DISCARDED', 'DEADLINE'), putEv(ns, deadlineEv)), d);
        failedDataEv = deadlineEv;
      } else {
        const dataRes = await runAttempt(sdir, dataEv, ctx.rest, d, {
          now: d.now(), holdReports: true, beforeSend: () => beforeUntil(dataH, d.now().getTime()),
          save: async (e) => {
            const curP = await readProject(sdir, p.projectId, d), curS = findRole(curP, s.roleId);
            if (curP && curS) await writeProj(sdir, syncHandoffEnd(putRole(curP, putEv(curS, e)), e), d);
          },
        });
        if (dataRes.endState) failedDataEv = dataRes;
      }
    }
    if (isCurrentMain && nextEv.reportPending) {
      const curP = await readProject(sdir, p.projectId, d), curS = findRole(curP, s.roleId), { reportPending: _rp, ...cleared } = nextEv;
      if (curP && curS) { await saveRole(sdir, curP, putEv(curS, cleared), d); return { ev: cleared, hints, failedDataEv, forCurrentMain }; }
    }
    return { ev: nextEv, hints, failedDataEv, forCurrentMain };
  });
  if (!res) return null;
  if (res.redirectedCopy8 !== undefined) {
    out(safeText(`receive: e=${res.ev.eventId} REDIRECTED copy=${res.redirectedCopy8}`));
    return { exit: 0, consumed: true };
  }
  if (res.forCurrentMain) {
    out(safeText(`receive: e=${res.ev.eventId} recorded for the current main`));
    for (const h of res.hints ?? []) out(h);
    return { exit: exitOf(res.ev), consumed: true };
  }
  if (outEvent) outEvent(res.ev); else out(formatEventLine(res.ev, d.now()));
  if (res.failedDataEv) out(formatEventLine(res.failedDataEv, d.now()));
  for (const h of res.hints ?? []) out(h);
  return { exit: Math.max(exitOf(res.ev), res.failedDataEv ? exitOf(res.failedDataEv) : 0), consumed: true };
}


const isFirstSend = (ev, seat, h, nowMs) => {
  if (ev.state !== 'PLANNED' || ev.attempts?.length || isEventHeldForSeat(ev, seat)) return false;
  const st = seat?.state;
  return ev.typ === 'MSG' || ev.typ === 'PREDECESSOR_RELEASE'
    || ((ev.typ === 'WORK' || ev.typ === 'ANSWER' || ev.typ === 'MAIN_SWITCH') && st === 'ACTIVE')
    || (ev.typ === 'RELEASE' && st === 'RELEASING')
    || (handoffMatches(h, ev) && st === 'ACTIVE' && beforeUntil(h, nowMs));
};
const retryOk = (ev, seat, h, nowMs) => {
  if (isEventHeldForSeat(ev, seat)) return false;
  const st = seat?.state;
  return ev.typ === 'MSG' || ev.typ === 'PREDECESSOR_RELEASE'
    || (ev.typ === 'ASSIGN' && st === 'ASSIGNING')
    || ((ev.typ === 'WORK' || ev.typ === 'ANSWER' || ev.typ === 'MAIN_SWITCH') && st === 'ACTIVE')
    || (ev.typ === 'RELEASE' && st === 'RELEASING')
    || (handoffMatches(h, ev) && st === 'ACTIVE' && beforeUntil(h, nowMs));
};

const assignEndNeedsRelease = (ev) => Boolean(ev?.endState) && ev.endState !== 'CONFIRMED'
  && !ev.endState.startsWith('FAILED(REJECTED:');

function findEndedAssignDue(s, now) {
  const assigns = (s.events ?? []).filter((e) => e.typ === 'ASSIGN');
  if (!assigns.length || assigns.some((e) => !e.endState)) return null;
  const ev = assigns.at(-1);
  return assignEndNeedsRelease(ev) && now.getTime() >= assignDeadlineMs(ev) ? ev : null;
}

const releasesOf = (projects, now) => projects.flatMap((p) => (p.slots ?? []).flatMap((s) => {
  const ev = s.state === 'ASSIGNING' ? findEndedAssignDue(s, now) : null;
  return ev ? [{ pid: p.projectId, rid: s.roleId, s, ev }] : [];
}));


export function selectSlotDue(entries, now, budget, { unlimitedPid } = {}) {
  const nowMs = now.getTime();
  const open = entries.filter((it) => !it.ev.endState), byEv = new Map(open.map((it) => [it.ev, it]));
  const untilDead = open.filter((it) => isHandoffUntilDue(it.h, it.ev, nowMs)), untilSet = new Set(untilDead.map((it) => it.ev));
  const closedLeftovers = open.filter((it) => !untilSet.has(it.ev) && isClosedLeftover(it.p, it.ev));
  const preDead = new Set([...untilSet, ...closedLeftovers.map((it) => it.ev)]);
  const { deadlines: rawD, retries: rawR } = selectDue(open.filter((it) => !preDead.has(it.ev)).map((it) => it.ev), now, { kind: 'slot' });
  const deadSet = new Set([...preDead, ...rawD.map((x) => x.ev)]);
  const firsts = open.filter((it) => !deadSet.has(it.ev)
    && mayWrite(it.p, it.ev) && isFirstSend(it.ev, it.seat, it.h, nowMs));
  const deadlines = [
    ...untilDead.map((it) => ({ ...it, dec: { action: 'finalize', endState: 'FAILED(DEADLINE)' } })),
    ...closedLeftovers.map((it) => ({ ...it, dec: { action: 'finalize', endState: 'FAILED(CLOSING)' } })),
    ...rawD.filter(({ ev }) => mayEndDeadline(byEv.get(ev).p, ev)).map(({ ev, dec }) => ({ ...byEv.get(ev), dec })),
  ];
  let rem = Math.max(0, budget);
  const retries = rawR
    .filter(({ ev }) => { const it = byEv.get(ev); return !deadSet.has(ev) && mayWrite(it.p, ev) && retryOk(ev, it.seat, it.h, nowMs); })
    .map(({ ev, dec }) => ({ ...byEv.get(ev), dec })).filter((it) => (unlimitedPid && eqId(it.pid, unlimitedPid)) || (rem > 0 && (rem -= 1, true)));
  return { deadlines, firsts, retries };
}

async function slotDueFor(ctx, used) {
  const now = ctx.deps.now(), projects = await scanProjects(ctx.dir, ctx.deps);
  const outSel = used !== undefined ? null : selectDue(await filterUnblockedOutbox(ctx.dir, ctx.outbox ?? [], ctx.deps), now);
  const spent = used ?? (outSel.firsts.length + outSel.retries.length);
  const entries = projects.flatMap((p) => allRoles(p).flatMap((s) => (s.events ?? [])
    .map((ev) => ({
      pid: p.projectId, rid: s.roleId, seat: s, p, h: handoffForEv(p, ev), ev,
    }))));
  const opts = { unlimitedPid: ctx.unlimitedPid };
  const sel = selectSlotDue(entries, now, MAX_DUE_RETRIES - spent, opts);
  return { ...sel, releases: releasesOf(projects.filter(isProjectOpen), now) };
}

export async function listDueSlots(ctx) {
  const { deadlines, firsts, retries, releases } = await slotDueFor(ctx);
  const nm = (ev) => ev.target?.name ?? '-';
  return [
    ...deadlines.map(({ ev, dec }) => ({ id: ev.eventId,
      summary: `deadline e=${ev.eventId} ${ev.typ} to "${nm(ev)}": `
        + `${dec.action === 'history' ? 'history check' : dec.endState}` })),
    ...releases.map(({ s, ev }) => ({ id: s.roleId,
      summary: `release seat ${slot8Of(s)}: ASSIGN ended ${ev.endState}` })),
    ...firsts.map(({ ev }) => ({ id: ev.eventId,
      summary: `send e=${ev.eventId} ${ev.typ} to "${nm(ev)}": attempt 1/${MAX_ATTEMPTS}` })),
    ...retries.map(({ ev, dec }) => ({ id: ev.eventId,
      summary: `retry e=${ev.eventId} ${ev.typ} to "${nm(ev)}": attempt ${dec.attempt}/${MAX_ATTEMPTS}` })),
  ];
}

export async function takeHeldSlotReportsLocked(sdir, ctx) {
  const d = ctx.deps, out = [];
  try {
    for (const { pid, rid, ev } of await scanEntries(sdir, d)) {
      if (!ev.reportPending) continue;
      const p = await readProject(sdir, pid, d), s = findRole(p, rid);
      if (!p || !s) continue;
      const dec = reportDecision(ev, p.main?.sessionId ?? null, ctx, d.now());
      if (!dec.report) continue;
      const { reportPending, ...rest } = ev;
      await saveRole(sdir, p, putEv(s, rest), d);
      out.push(makeReport(rest, dec));
    }
  } catch (err) { err.reports = [...out, ...(err.reports ?? [])]; throw err; }
  return out;
}

export async function takeHeldSlotReports(ctx) {
  const d = ctx.deps, now = d.now();
  const canTake = ({ ev, owner }) => Boolean(ev.reportPending) && reportDecision(ev, owner, ctx, now).report;
  if (!(await scanEntries(ctx.dir, d)).some(canTake)) return [];
  return withState(ctx.argv, d, ({ dir: sdir }) => takeHeldSlotReportsLocked(sdir, ctx));
}

export async function processDueSlots(ctx) {
  const { deadlines, firsts, retries, releases } = await slotDueFor(ctx, ctx.outboxRetriesUsed);
  if (!deadlines.length && !firsts.length && !retries.length && !releases.length) return [];
  const d = ctx.deps, key = keyOf(d), reports = [];
  const load = async (sdir, { pid, rid, ev: cand }, allowClosed = false) => {
    const p = await readProject(sdir, pid, d);
    if (!p || (!allowClosed && !isProjectOpen(p))) return null;
    const s = findRole(p, rid);
    const ev = s?.events?.find((e) => eqId(e.eventId, cand.eventId) && !e.endState);
    return ev ? { p, s, ev, h: handoffForEv(p, ev) } : null;
  };
  const saveEv = (sdir, pid, rid) => async (ev) => {
    const p = await readProject(sdir, pid, d), s = findRole(p, rid);
    if (p && s) await writeProj(sdir, maybeCompleteMainHandoffs(syncHandoffEnd(putRole(p, applyEv(s, ev)), ev), d).proj, d);
  };
  const finishUntil = async (sdir, { p, s, ev, h }) => {
    const dec = reportDecision(ev, p.main?.sessionId ?? null, ctx, d.now());
    const next = { ...ev, state: 'DONE', endState: 'FAILED(DEADLINE)', ...(dec.report ? {} : { reportPending: true }) };
    await writeProj(sdir, maybeCompleteMainHandoffs(putRole(setHandoff(p, h, 'DISCARDED', 'DEADLINE'), putEv(s, next)), d).proj, d);
    if (ctx.holdReports || dec.report) reports.push(makeReport(next, dec));
  };
  const finish = async (sdir, { p, s, ev }, dec) => {
    const endState = dec.action === 'history' ? await checkHistory(ctx.rest, ev) : dec.endState;
    const now = d.now();
    const rdec = reportDecision(ev, p.main?.sessionId ?? null, ctx, now);
    const next = {
      ...ev, state: 'DONE', endState,
      ...(ev.typ === 'PREDECESSOR_RELEASE' ? { endedAt: now.toISOString() } : {}),
      ...(rdec.report ? {} : { reportPending: true }),
    };
    await writeProj(sdir, maybeCompleteMainHandoffs(syncHandoffEnd(putRole(p, applyEv(s, next)), next), d).proj, d);
    if (ctx.holdReports || rdec.report) reports.push(makeReport(next, rdec));
  };
  const attempt = async (sdir, { p, s, ev }) => {
    const rep = await runDueAttempt(sdir, ev, p.main?.sessionId ?? null, ctx, { save: saveEv(sdir, p.projectId, s.roleId) });
    if (rep) reports.push(rep);
  };
  const step = async (sdir, { first, ...it }) => {
    const cur = await load(sdir, it);
    if (!cur) return;
    const { p, s, ev, h } = cur;
    const now = d.now(), nowMs = now.getTime();
    if (isHandoffUntilDue(h, ev, nowMs)) { await finishUntil(sdir, cur); return; }
    if (first) {
      if (mayWrite(p, ev) && isFirstSend(ev, s, h, nowMs)) await attempt(sdir, cur);
      return;
    }
    const dec = decide(ev, now, { kind: 'slot' });
    if (dec.action === 'history' || dec.action === 'finalize') {
      if (mayEndDeadline(p, ev)) await finish(sdir, cur, dec);
      return;
    }
    if (dec.action === 'retry' && mayWrite(p, ev) && retryOk(ev, s, h, nowMs)) {
      await attempt(sdir, cur);
    }
  };
  const isRel = (it) => it.ev.typ === 'RELEASE' || it.ev.typ === 'PREDECESSOR_RELEASE';
  const sends = [...firsts.map((it) => ({ ...it, first: true })), ...retries];
  const normalSends = sends.filter((it) => !isRel(it));
  const releaseSends = sends.filter(isRel);
  try {
    if (deadlines.some((it) => isClosedLeftover(it.p, it.ev))) await endClosedLeftovers(ctx);
    let releaseTargets = releases;
    if (deadlines.length) {
      await withState(ctx.argv, d, async ({ dir: sdir }) => {
        for (const it of deadlines) {
          if (ctx.overBudget?.()) break;
          const cur = await load(sdir, it, true);
          if (!cur) continue;
          if (isHandoffUntilDue(cur.h, cur.ev, d.now().getTime())) { await finishUntil(sdir, cur); continue; }
          if (!mayEndDeadline(cur.p, cur.ev)) continue;
          const dec = decide(cur.ev, d.now(), { kind: 'slot' });
          if (dec.action === 'history' || dec.action === 'finalize') await finish(sdir, cur, dec);
        }
        releaseTargets = releasesOf(await openProjects(sdir, d), d.now());
      });
    }
    for (const it of releaseTargets) {
      if (ctx.overBudget?.()) break;
      await withState(ctx.argv, d, async ({ dir: sdir }) => {
        if (ctx.overBudget?.()) return;
        const p = await readProject(sdir, it.pid, d);
        const s = isProjectOpen(p) ? findSlot(p, it.rid) : null;
        if (!s || s.state !== 'ASSIGNING' || !findEndedAssignDue(s, d.now())) return;
        ctx.rest.preflight();
        const now = d.now(), sender = redact(p.name, key);
        const relEv = makeSlotEv('RELEASE', p, s, d.randomUUID(), now, sender, `project=${sender}`);
        const ns = putEv({ ...s, state: 'RELEASING' }, relEv);
        await saveSlot(sdir, p, ns, d);
        await attempt(sdir, { p, s: ns, ev: relEv });
      });
    }
    if (!ctx.overBudget?.() && normalSends.length) {
      await withState(ctx.argv, d, async ({ dir: sdir }) => {
        for (const it of normalSends) {
          if (ctx.overBudget?.()) break;
          await step(sdir, it);
        }
      });
    }
    for (const it of releaseSends) {
      if (ctx.overBudget?.()) break;
      await withState(ctx.argv, d, async ({ dir: sdir }) => {
        if (ctx.overBudget?.()) return;
        await step(sdir, it);
      });
    }
    return reports;
  } catch (err) {
    if (err && typeof err === 'object') err.reports = reports;
    throw err;
  }
}


function activeHint(s) {
  if (s.state === 'ASSIGNING') {
    const ev = (s.events ?? []).find((e) => e.typ === 'ASSIGN' && !e.endState && e.deadlineAt);
    return ev ? `seat is being assigned; the assignment expires at ${ev.deadlineAt}` : 'seat is being assigned';
  }
  if (s.state === 'ACTIVE' || s.state === 'RELEASING') return `seat is active; use: wsr team release ${s.name}`;
  return null;
}

function checkManageState(cmd, s) {
  const st = stateOf(s);
  if (cmd === 'team resolve' && st !== 'UNCLEAR') fail('INVALID_STATE', `Seat is ${st}; resolve requires UNCLEAR`);
  if (cmd === 'team cancel' && s.state !== 'DRAFT') {
    fail('INVALID_STATE', activeHint(s) ?? `Seat is ${st}; cancel requires DRAFT`);
  }
  if (cmd === 'team drop' && !DROP_STATES.has(st)) {
    fail('INVALID_STATE', activeHint(s) ?? `Seat is ${st}; drop is not allowed in this state`);
  }
  if (cmd === 'team continue' && (!CONT_STATES.has(s.state) || !s.sessionId)) {
    fail('INVALID_STATE', `Seat is ${st}; continue requires MODEL or MODEL_FAILED with session`);
  }
  if (cmd === 'team release' && s.state !== 'ACTIVE') {
    const msg = s.state === 'ASSIGNING' ? activeHint(s)
      : s.state === 'RELEASING' ? 'seat is already being released'
      : `Seat is ${st}; release requires ACTIVE`;
    fail('INVALID_STATE', msg);
  }
}

function checkReleaseCopies(seat, opts) {
  const copies = openCopiesOf(seat);
  if (copies.length && !opts['discard-copies']) {
    throw new StateError('OPEN_COPIES', REJECTED, 'Seat has open handoff copies',
      copies.map((c) => `copy ${c.eventId.slice(0, 8)} ${c.typ} ${c.endState ?? 'open'}`));
  }
  return copies;
}

async function prepareTeamManage(ctx, ownId, { key }) {
  const { dir, cmd, opts, rest, deps: d } = ctx;
  const proj = await requireMain(dir, ownId, d);
  if (CLOSING_REFUSED_TEAM.has(cmd)) assertNotLocked(proj);
  if (cmd !== 'team show') assertNoOpenMainHandoff(proj);
  const seat = findSeat(proj, opts.seat);
  checkManageState(cmd, seat);
  if (cmd === 'team release') checkReleaseCopies(seat, opts);
  if (cmd === 'team resolve') {
    const title = await checkOwnership(rest, opts.session);
    if (typeof title !== 'string' || !title.includes(`[wsr:${slot8Of(seat)}]`)) {
      fail('WRONG_MARKER', 'Session title does not contain seat marker');
    }
    const cid = await readSessionHost(rest, opts.session);
    if (cid !== proj.stateHost) fail('WRONG_HOST', 'Session host does not match project host');
    await assertNotOccupied(dir, opts.session, d, key);
    return { proj, seat, resolveHost: cid };
  }
  if (cmd === 'team continue') await assertNotOccupied(dir, seat.sessionId, d, key);
  if (cmd === 'team continue' || cmd === 'team release') rest.preflight();
  return { proj, seat };
}


async function runTeamShow({ rest, team: { proj, seat } }) {
  if (stateOf(seat) !== 'UNCLEAR') return { seat, candidates: null, complete: null, exit: 0 };
  const marker = `[wsr:${slot8Of(seat)}]`, seen = new Set(), candidates = [];
  const { sessions, complete } = await listHostWorkstreams(rest, proj.stateHost);
  for (const e of sessions) {
    if (typeof e.title === 'string' && e.title.includes(marker) && !seen.has(e.sessionId)) {
      seen.add(e.sessionId);
      candidates.push({ sessionId: e.sessionId, title: cleanTitle(e.title) });
    }
  }
  return { seat, candidates, complete, exit: 0 };
}

async function runTeamManage(ctx, key) {
  const { cmd, opts, deps: d, team: { proj, seat, resolveHost } } = ctx;
  if (cmd === 'team show') return runTeamShow(ctx);
  if (cmd === 'team continue') {
    return runModelAndAssign(ctx, proj, seat, key, ['MODEL', 'MODEL_FAILED']);
  }
  return lockMain(ctx, proj.projectId, async (sdir, p) => {
    if (CLOSING_REFUSED_TEAM.has(cmd)) assertMayWrite(p);
    else if (!isProjectOpen(p)) fail('NO_PROJECT', 'Project is no longer active');
    assertNoOpenMainHandoff(p);
    const s = findSlot(p, seat.roleId);
    if (!s) fail('INVALID_STATE', 'Seat no longer exists');
    checkManageState(cmd, s);
    const st = stateOf(s), { reason: _r, ...base } = s;
    if (cmd === 'team resolve') {
      await assertNotOccupied(sdir, opts.session, d, key);
      const { restart: _x, noticeAt: _n, noticeEventId: _ne, ...rb } = base;
      const next = { ...rb, state: 'MODEL', modelAt: d.now().toISOString(), sessionId: opts.session, hostComputerId: resolveHost };
      await saveSlot(sdir, p, next, d);
      return { seat: next, exit: 0 };
    }
    if (cmd === 'team release') {
      const openCopies = checkReleaseCopies(s, opts);
      const now = d.now(), sender = redact(p.name, key);
      const ev = makeReleaseEv(p, s, d.randomUUID(), now, sender);
      const discarded = openCopies.map((c) => c.eventId);
      const isDiscardedCopy = (e) => discarded.some((id) => eqId(e.eventId, id));
      const { proj: baseP } = discardOpenHandoffs(p, 'SEAT_CHANGED', 'FAILED(RELEASED)', s.roleId);
      const baseSeat = endHeldEvents(findSlot(baseP, s.roleId) ?? s);
      let cur = openCopies.length
        ? { ...baseSeat, events: (baseSeat.events ?? []).map((e) => (isDiscardedCopy(e) ? { ...e, state: 'DONE', endState: 'FAILED(RELEASED)', reportPending: undefined } : e)) }
        : baseSeat;
      const finalEv = await runAttempt(sdir, ev, ctx.rest, d, { now, save: async (e) => {
        cur = putEv({ ...cur, state: e.endState ? 'RELEASED' : 'RELEASING' }, e);
        await saveSlot(sdir, baseP, cur, d);
      } });
      return { seat: cur, ev: finalEv, discardedCopies: discarded, exit: finalEv.endState ? exitOf(finalEv) : 0 };
    }
    const next = { ...base, state: 'DISCARDED' };
    await saveSlot(sdir, p, next, d);
    const note = cmd !== 'team drop' ? null : st === 'UNCLEAR' ? 'start unclear'
      : (s.source?.kind === 'template' ? 'continues running without a project; archive if no longer needed' : null);
    return { seat: next, note, exit: 0 };
  });
}

export async function noteModelChange(ctx, ownId, sid, model) {
  if (!UUID_RE.test(ownId)) return;
  let pid = ctx.modelSet?.mainPid ?? null;
  if (!pid) {
    const proj = await findActiveMainProject(ctx.dir, ownId, ctx.deps);
    if (!mayWrite(proj) || !(proj.slots ?? []).some((s) => s.state === 'ACTIVE' && eqId(s.sessionId, sid))) return;
    pid = proj.projectId;
  }
  await lockMain(ctx, pid, async (sdir, p) => {
    if (!mayWrite(p)) return;
    const s = (p.slots ?? []).find((x) => x.state === 'ACTIVE' && eqId(x.sessionId, sid));
    if (s) await saveSlot(sdir, p, { ...s, models: { ...(s.models ?? {}), orchestrator: model } }, ctx.deps);
  }, ownId);
}


// The longest model check a command can still be in: PATCH and CHECK each up to one REST
// timeout, the poll up to POLL_LIMIT_MS, and a last history read that started just before it.
const RESTART_AGE_MS = 2 * DEFAULT_TIMEOUT_MS + POLL_LIMIT_MS + DEFAULT_TIMEOUT_MS + 60 * 1000;
const NOTICE_STATES = new Set(['UNCLEAR', 'STARTING']);
const ended = (s) => s.restart?.phase === 'DONE';
const wantsNotice = (s) => !s.noticeAt && !CLOSED_OK.has(stateOf(s)) && (NOTICE_STATES.has(s.state) || ended(s));

function isStaleModel(s, nowMs) {
  if (s.state !== 'MODEL' || ended(s) || !UUID_RE.test(s.sessionId ?? '')) return false;
  const at = Date.parse(s.modelAt ?? '');
  return !Number.isFinite(at) || nowMs - at >= RESTART_AGE_MS;
}

export async function needsRestart(ctx) {
  const nowMs = ctx.deps.now().getTime();
  return (await openProjects(ctx.dir, ctx.deps))
    .filter((p) => mayWrite(p))
    .some((p) => (p.slots ?? []).some((s) => wantsNotice(s) || isStaleModel(s, nowMs)));
}

async function noticeSeat(ctx, sdir, pid, rid) {
  const d = ctx.deps;
  let p = await readProject(sdir, pid, d), s = findSlot(p, rid);
  if (!mayWrite(p) || !s || !wantsNotice(s)) return;
  if (!UUID_RE.test(p.main?.sessionId ?? '')) {
    const { noticeEventId: _ne, ...rest } = s;
    await saveSlot(sdir, p, { ...rest, noticeAt: d.now().toISOString() }, d);
    return;
  }
  let eventId = s.noticeEventId;
  let existing = null;
  if (eventId) {
    existing = await readJsonOrNull(d.fs, outboxEventPath(sdir, eventId, d));
    if (existing !== null && existing.formatVersion !== FORMAT_VERSION) {
      fail('FORMATVERSION', 'Unsupported format version', 5);
    }
  } else {
    eventId = d.randomUUID();
    s = { ...s, noticeEventId: eventId };
    await saveSlot(sdir, p, s, d);
    p = putSlot(p, s);
  }
  if (existing === null) {
    if (ctx.overBudget?.()) return;
    const slot8 = slot8Of(s), st = stateOf(s);
    const why = s.reason ? ` (${s.reason})` : '';
    const lines = [
      `Seat ${slot8} is in ${st}${why} and needs a decision; the router will not continue it automatically.`,
      `Inspect: wsr team show ${slot8}`,
    ];
    if (CONT_STATES.has(st)) {
      lines.push(`Continue (ask the user first): wsr team continue ${slot8} --force`);
    }
    lines.push(`Drop: wsr team drop ${slot8}`);
    await sendOne(sdir, {
      eventId, target: { sessionId: p.main.sessionId, name: 'main' },
      from: '-', name: '-', text: lines.join('\n'), projectId: p.projectId,
    }, ctx.rest, d);
  }
  const { noticeEventId: _ne, ...rest } = s;
  await saveSlot(sdir, p, { ...rest, noticeAt: d.now().toISOString() }, d);
}

// Sends already-due main notices (UNCLEAR/STARTING/DONE) independently of restart work so a heavy
// due-outbox pass cannot push pending notices to the next tick.
export async function processNotices(ctx) {
  const d = ctx.deps, seats = [];
  const attempted = (ctx.attemptedNotices ??= new Set());
  for (const p of (await openProjects(ctx.dir, d)).filter((x) => mayWrite(x))) {
    for (const s of p.slots ?? []) {
      if (wantsNotice(s)) seats.push({ pid: p.projectId, rid: s.roleId });
    }
  }
  for (const { pid, rid } of seats) {
    if (ctx.overBudget?.()) return;
    try {
      await withState(ctx.argv, d, ({ dir: sdir }) => {
        // Only now: a notice that found the lock busy gets its second try in processRestarts.
        attempted.add(`${pid}:${rid}`);
        return noticeSeat(ctx, sdir, pid, rid);
      });
    } catch (err) {
      if (!(err instanceof StateError || err instanceof RestError)) throw err;
    }
  }
}

// Ends a seat a killed command left in MODEL once no command can still be checking it, and
// tells the main once about every seat that needs a person.
// Only a notice makes REST calls here. The budget is checked before each seat and again before
// the send, so no send starts once it is spent; each notice runs under its own lock.
export async function processRestarts(ctx) {
  const d = ctx.deps, seats = [];
  for (const p of (await openProjects(ctx.dir, d)).filter((x) => mayWrite(x))) {
    for (const s of p.slots ?? []) seats.push({ pid: p.projectId, rid: s.roleId });
  }
  const each = async (fn) => {
    for (const { pid, rid } of seats) {
      if (ctx.overBudget?.()) return;
      try { await withState(ctx.argv, d, ({ dir: sdir }) => fn(sdir, pid, rid)); } catch (err) {
        if (!(err instanceof StateError || err instanceof RestError)) throw err;
      }
    }
  };
  await each(async (sdir, pid, rid) => {
    const p = await readProject(sdir, pid, d), s = findSlot(p, rid), now = d.now();
    if (!mayWrite(p) || !s || !isStaleModel(s, now.getTime())) return;
    await saveSlot(sdir, p, s.modelAt
      ? { ...s, state: 'MODEL_FAILED', reason: 'REQUIRES_FORCE', restart: { phase: 'DONE' } }
      : { ...s, modelAt: now.toISOString() }, d);
  });
  await each((sdir, pid, rid) => {
    if (!ctx.attemptedNotices?.has(`${pid}:${rid}`)) return noticeSeat(ctx, sdir, pid, rid);
  });
}


export const teamAddCommand = planned('team', prepareTeamAdd, runTeamAdd);
export const teamManageCommand = planned('team', prepareTeamManage, runTeamManage);
