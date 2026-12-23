import { redact } from './rest.mjs';
import { FORMAT_VERSION, StateError, UsageError, isProjectLocked, withState } from './state.mjs';
import { UUID_RE, buildMessage, buildReply, exitOf, normalizeText, parseHeader, runAttempt } from './delivery.mjs';
import { confirmLocally, readSession } from './receive.mjs';
import {
  REJECTED, SLOT8_RE, appendQBlock, assertNoHandoff, eqId, fail, findSlot, isEventHeldForSeat,
  isMainOrPrev, isMainSwitchUnconfirmed, keyOf, lockMain, lockProj, mainAsSeat, makeSlotEv,
  putBy, putEv, putRole, readProject, requireMain, saveSlot, sendPlannedMainEvent, sendStoredAck,
  slot8Of, stateOf, writeProj,
} from './project.mjs';

const mainForwardQuestionText = (name, eventId, qId8, slot8, childName, text) => [
  `project=${name}`,
  `question_event=${eventId} question=${qId8} seat=${slot8}`,
  '',
  `A question from "${childName}" reached the previous main after the switch. It is stored in this project. Answer it with \`wsr questions\` and \`wsr answer\`:`,
  '',
  text,
].join('\n');

function matchQuestionSeat(p, msg) {
  if (!p || p.status === 'CLOSED' || !eqId(p.projectId, msg.projectId)) return null;
  const s = findSlot(p, msg.roleId);
  return s && s.state === 'ACTIVE'
    && (eqId(s.sessionId, msg.from) || (s.predecessors ?? []).some((v) => eqId(v, msg.from))) ? s : null;
}

export async function handleQuestion(ctx, { out, err, safeText }) {
  const { dir, ownId, parsed: msg, rest, deps: d } = ctx;
  if (!UUID_RE.test(msg.projectId)) return null;
  const ackForDup = (storedAck) => (!storedAck ? storedAck
    : eqId(parseHeader(String(storedAck).split('\n')[0])?.from, ownId) ? storedAck
    : buildReply({ typ: 'ACK', ref: msg.eventId, from: ownId, target: msg.from }));
  const replyDup = async (storedAck) => {
    out(safeText(`receive: e=${msg.eventId} already accepted`));
    const sent = !storedAck || (await sendStoredAck(rest, msg.from, storedAck, err));
    return { exit: sent ? 0 : 1, consumed: sent };
  };
  const projPre = await readProject(dir, msg.projectId, d);
  if (!projPre || !isMainOrPrev(projPre, ownId) || !matchQuestionSeat(projPre, msg)) return null;
  const dupPre = (projPre.questions ?? []).find((q) => eqId(q.eventId, msg.eventId));
  if (dupPre) {
    const dupAck = ackForDup(dupPre.ack);
    if (dupAck) rest.preflight();
    return replyDup(dupAck);
  }
  const ack = buildReply({ typ: 'ACK', ref: msg.eventId, from: ownId, target: msg.from });
  rest.preflight();
  const res = await lockProj(ctx, projPre.projectId, async (sdir, p) => {
    const isCur = eqId(p.main?.sessionId, ownId);
    const isPrev = !isCur && (p.main?.predecessors ?? []).some((v) => eqId(v, ownId));
    const s = (isCur || isPrev) ? matchQuestionSeat(p, msg) : null;
    if (!s) return { kind: 'none' };
    const dup = (p.questions ?? []).find((q) => eqId(q.eventId, msg.eventId));
    if (dup) return { kind: 'dup', ack: ackForDup(dup.ack) };
    const entry = {
      questionId: d.randomUUID(), eventId: msg.eventId, roleId: s.roleId,
      childName: s.name, sessionId: msg.from, text: msg.text,
      receivedAt: d.now().toISOString(), ack, answer: null,
    };
    let nextP = { ...p, questions: [...(p.questions ?? []), entry] };
    let fwdId = null;
    if (isPrev) {
      const now = d.now(), key = keyOf(d), sender = redact(p.name, key);
      const fwdText = mainForwardQuestionText(
        sender, msg.eventId, entry.questionId.slice(0, 8).toLowerCase(),
        slot8Of(s), redact(s.name, key), redact(msg.text, key),
      );
      fwdId = d.randomUUID();
      const fwdEv = makeSlotEv('MSG', p, mainAsSeat(p), fwdId, now, sender, fwdText, { from: ownId, targetId: p.main.sessionId });
      nextP = putRole(nextP, putEv(mainAsSeat(nextP), fwdEv));
    }
    await writeProj(sdir, nextP, d);
    return { kind: 'new', entry, fwdId };
  });
  if (res.kind === 'none') return null;
  if (res.kind === 'dup') return replyDup(res.ack);
  const { childName, questionId } = res.entry;
  out(safeText(`receive: QUESTION e=${msg.eventId} from "${childName}" question=${questionId}`));
  for (const line of msg.text.split('\n')) out(safeText(line));
  const ackSent = (await confirmLocally(ctx)) || (await sendStoredAck(rest, msg.from, ack, err));
  if (res.fwdId) await sendPlannedMainEvent(ctx, projPre.projectId, res.fwdId);
  return { exit: ackSent ? 0 : 1, consumed: ackSent };
}

async function prepareQuestion(ctx, ownId) {
  if (!UUID_RE.test(ownId)) fail('NO_SESSION', 'FACTORY_SESSION_ID is missing or invalid');
  const sess = await readSession(ctx.dir, ownId, ctx.deps);
  assertNoHandoff(sess, ctx.deps.now());
  if (!sess?.membership) fail('NO_MAIN', 'This session has no main');
  const p = await readProject(ctx.dir, sess.membership.projectId, ctx.deps);
  if (isProjectLocked(p)) fail('CLOSING', 'Project is closing');
  return sess.membership;
}

// The sender line is for people only, so a failed lookup must not stop the question.
async function ownTitle(rest, ownId) {
  try { return (await rest.getSession(ownId)).data?.title || '-'; } catch { return '-'; }
}

async function runQuestion(ctx, key) {
  const { ownId, text, rest, deps: d } = ctx;
  const sender = await ownTitle(rest, ownId);
  return withState(ctx.argv, d, async ({ dir: sdir }) => {
    const sess = await readSession(sdir, ownId, d);
    assertNoHandoff(sess, d.now());
    const m = sess?.membership;
    if (!m) fail('NO_MAIN', 'This session has no main');
    const p = await readProject(sdir, m.projectId, d);
    if (isProjectLocked(p)) fail('CLOSING', 'Project is closing');
    const eventId = d.randomUUID(), label = m.projectName ?? m.projectId;
    const { header, body } = buildMessage({
      typ: 'QUESTION', eventId, projectId: m.projectId, from: ownId,
      target: m.mainSessionId, roleId: m.roleId,
      name: redact(sender, key), text: redact(text, key),
    });
    return runAttempt(sdir, {
      formatVersion: FORMAT_VERSION, eventId, typ: 'QUESTION', kind: 'slot', projectId: m.projectId,
      target: { sessionId: m.mainSessionId, name: label }, header, body,
      createdAt: d.now().toISOString(), firstAttemptAt: null, deadlineAt: null,
      attempts: [], state: 'PLANNED', endState: null, log: [],
    }, rest, d);
  });
}

function findQuestion(proj, arg) {
  const qs = proj.questions ?? [], lo = arg.toLowerCase();
  const matches = UUID_RE.test(arg) ? qs.filter((q) => eqId(q.questionId, arg))
    : SLOT8_RE.test(arg) ? qs.filter((q) => q.questionId.slice(0, 8).toLowerCase() === lo) : [];
  if (matches.length === 1) return matches[0];
  const list = (xs) => xs.map((q) => `  - ${q.questionId} ${q.answer ? 'ANSWERED' : 'OPEN'} ${q.childName}`);
  if (!matches.length) throw new UsageError(`unknown question: ${arg}`, list(qs));
  throw new UsageError(`ambiguous question "${arg}":`, list(matches));
}

const checkAnswerSeat = (s) => {
  if (!s || s.state !== 'ACTIVE') {
    fail('INVALID_STATE', `Seat is ${s ? stateOf(s) : 'missing'}; answer requires ACTIVE`);
  }
};

async function prepareAnswer(ctx, ownId) {
  const { dir, opts, rest, deps: d } = ctx;
  const proj = await requireMain(dir, ownId, d);
  if (isProjectLocked(proj)) fail('CLOSING', 'Project is closing');
  const question = findQuestion(proj, opts.questionId, UsageError);
  if (question.answer) fail('ANSWERED', 'Question is already answered');
  checkAnswerSeat(findSlot(proj, question.roleId));
  rest.preflight();
  return { proj, question };
}

const RELEASE_ANSWER_ENDS = new Set(['FAILED(AUTH)', 'FAILED(NO_ACCESS)']);

function runAnswer(ctx, key) {
  const { rest, opts, deps: d, answer: { proj, question } } = ctx;
  return lockMain(ctx, proj.projectId, async (sdir, p) => {
    if (isProjectLocked(p)) fail('CLOSING', 'Project is closing');
    if (p.status === 'CLOSED') fail('NO_PROJECT', 'Project is no longer active');
    const q = (p.questions ?? []).find((x) => eqId(x.questionId, question.questionId));
    if (!q) fail('INVALID_STATE', 'Question no longer exists');
    if (q.answer) fail('ANSWERED', 'Question is already answered');
    let seat = findSlot(p, q.roleId);
    checkAnswerSeat(seat);
    const now = d.now(), eventId = d.randomUUID();
    const text = appendQBlock(redact(`question=${q.eventId} source=${opts.source}\n\n${ctx.text}`, key), q, seat.sessionId, key);
    const ev = makeSlotEv('ANSWER', p, seat, eventId, now, redact(p.name, key), text);
    const nextQ = { ...q, answer: { source: opts.source, answeredAt: now.toISOString(), eventId } };
    const pWithQ = { ...p, questions: putBy(p.questions, nextQ, 'questionId') };
    if (isEventHeldForSeat(ev, seat)) {
      seat = putEv(seat, ev);
      await saveSlot(sdir, pWithQ, seat, d);
      return { question: nextQ, seat, ev, held: true };
    }
    const finalEv = await runAttempt(sdir, ev, rest, d, { now, save: async (e) => {
      if (e.attempts?.length === 1 && RELEASE_ANSWER_ENDS.has(e.endState)) {
        // Drop the rejected event in the same write so handoff confirmation cannot copy it to a successor.
        await writeProj(sdir, p, d);
        return;
      }
      seat = putEv(seat, e);
      await saveSlot(sdir, pWithQ, seat, d);
    } });
    return { question: nextQ, seat, ev: finalEv };
  });
}


export async function questionCommand(ctx, { ownId, text, key, dry = false }) {
  const membership = await prepareQuestion(ctx, ownId);
  return { dry, membership, commit: dry ? null : () => runQuestion({ ...ctx, ownId, text }, key) };
}

export async function answerCommand(ctx, { ownId, text, key, dry = false }) {
  const answer = await prepareAnswer(ctx, ownId);
  return { dry, ...answer, commit: dry ? null : () => runAnswer({ ...ctx, answer, text }, key) };
}
