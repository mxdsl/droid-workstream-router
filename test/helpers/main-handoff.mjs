import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEADLINE_MS, buildMessage } from '../../workstream-router/bin/delivery.mjs';
import { HANDOFF_DATA_MAX_BYTES } from '../../workstream-router/bin/receive.mjs';
import { isInsideDir } from '../../test-helpers/state-paths.mjs';

const ASSIGN_BIS_MS = 50 * 60 * 1000;
const OPEN_STATES = new Set(['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']);
const GRAPHEME_SEG = new Intl.Segmenter('en', { granularity: 'grapheme' });

export const DEFAULT_MAIN_RECORD = Object.freeze({
  task: 'Lead project delivery and coordinate active team seats',
  status: 'Initial milestones completed.\nActive seats executing assigned tasks.',
  work_state_ref: 'branch:work/main-handoff-demo',
  evidence_ref: 'ci-run:204',
  next_step: 'Review open questions and verify active seat progress',
  project_rules: 'Follow repository guidelines and run node --test before pushing.',
  user_questions: 'none',
  approvals: 'none',
});

function assertInTmpDir(target, label) {
  if (!target || !isInsideDir(target, os.tmpdir())) {
    throw new Error(`${label}: path ${target} must resolve inside os.tmpdir() (${os.tmpdir()})`);
  }
}

function toIso(at) {
  if (at === undefined || at === null) return new Date().toISOString();
  if (at instanceof Date) return at.toISOString();
  if (typeof at === 'number') return new Date(at).toISOString();
  return String(at);
}

function eqId(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function trunc300(str) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= 300) return s;
  let out = '';
  let bytes = 0;
  for (const { segment } of GRAPHEME_SEG.segment(s)) {
    const b = Buffer.byteLength(segment, 'utf8');
    if (bytes + b > 297) break;
    out += segment;
    bytes += b;
  }
  return `${out}…`;
}

async function resolveProjectFile(stateDir, projectId, caller) {
  assertInTmpDir(stateDir, caller);
  const projectsDir = path.join(stateDir, 'projects');
  if (projectId) return path.join(projectsDir, `${projectId}.json`);
  const names = (await fsp.readdir(projectsDir)).filter((n) => n.endsWith('.json')).sort();
  if (names.length !== 1) {
    throw new Error(`${caller}: expected 1 project file when projectId is omitted, found ${names.length}`);
  }
  return path.join(projectsDir, names[0]);
}

function makeMainRecordPayload(d1Rec, proj, handoffId, seq, toId) {
  const activeSeats = (proj.slots ?? [])
    .filter((s) => s.state === 'ACTIVE')
    .map((s) => ({ role: s.roleId, name: s.name, session: s.sessionId }));
  const openQuestions = (proj.questions ?? []).filter((q) => !q.answer);
  const kept = openQuestions.slice(0, 50).map((q) => ({ question: q.eventId, excerpt: trunc300(q.text) }));
  let over = Math.max(0, openQuestions.length - kept.length);
  const mk = () => ({
    ...d1Rec,
    handoff_id: handoffId,
    seq,
    project: proj.projectId,
    role: proj.main.roleId,
    predecessor: proj.main.sessionId,
    successor: toId,
    open_questions: kept,
    ...(over > 0 ? { more_questions: over } : {}),
    seats: activeSeats,
  });
  let rec = mk();
  while (
    kept.length > 0
    && Buffer.byteLength(`handoff=${handoffId} seq=${seq}\n\n${JSON.stringify(rec)}`, 'utf8') > HANDOFF_DATA_MAX_BYTES
  ) {
    kept.pop();
    over += 1;
    rec = mk();
  }
  return rec;
}

// Mirrors makeSlotEv (project.mjs:291-304) and runAttempt (delivery.mjs:123-155).
function makeEvent({
  eventId, typ, projectId, from, targetId, targetName, roleId, senderName, text,
  createdAt, handoffId = null, attempted = false, endState = null,
}) {
  const { header, body } = buildMessage({
    typ,
    eventId,
    projectId,
    from,
    target: targetId,
    roleId,
    name: senderName,
    text,
  });
  const atMs = Date.parse(createdAt);
  const firstAttemptAt = attempted ? createdAt : null;
  const deadlineAt = attempted ? new Date(atMs + DEADLINE_MS).toISOString() : null;
  const attempts = attempted
    ? [{ k: 1, at: createdAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }]
    : [];
  const state = endState ? 'DONE' : (attempted ? 'OPEN' : 'PLANNED');
  const log = endState === 'CONFIRMED' ? [{ at: createdAt, typ: 'ACK', reason: null }] : [];
  return {
    eventId,
    typ,
    kind: 'slot',
    target: { sessionId: targetId, name: targetName },
    ...(handoffId ? { handoffId } : {}),
    header,
    body,
    createdAt,
    firstAttemptAt,
    deadlineAt,
    attempts,
    state,
    endState,
    log,
  };
}

export function mainMarker(mainRoleId, nr) {
  return `[wsr:${String(mainRoleId).slice(0, 8).toLowerCase()}/m${nr}]`;
}

export function mainwechselText({ projectName, handoffId, successorId, mainHost }) {
  return [
    `project=${projectName}`,
    `main_switch=${handoffId} new_main=${successorId} mainHost=${mainHost}`,
    '',
    `The main of this project moved to session ${successorId}. Your router now sends your questions there. Keep working on your role.`,
  ].join('\n');
}

export function mainTakeoverText({ projectName, handoffId }) {
  return [
    `project=${projectName}`,
    `takeover=${handoffId}`,
    '',
    'You are the main of this project now. Follow project_rules, tell the user in this chat that you took over, answer the open questions with `wsr questions` and `wsr answer`, and use the workstream-router skill as the main.',
  ].join('\n');
}

export async function writeMainRecord(filePath, overrides = {}) {
  assertInTmpDir(filePath, 'writeMainRecord');
  const obj = { ...DEFAULT_MAIN_RECORD };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete obj[k];
    else obj[k] = v;
  }
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return obj;
}

export async function openMainByHand({
  stateDir,
  projectId,
  successorId = null,
  handoffId = randomUUID(),
  state = 'RECORD',
  at,
  model,
  recordOverrides = {},
  dataEndState = null,
} = {}) {
  if (!OPEN_STATES.has(state)) {
    throw new Error(`openMainByHand: state must be one of ${[...OPEN_STATES].join(', ')}, got ${state}`);
  }
  const needsSuccessor = state === 'MODEL' || state === 'OFFER' || state === 'RECORD';
  if (needsSuccessor && !successorId) {
    throw new Error(`openMainByHand: successorId is required for state ${state}`);
  }

  const projFile = await resolveProjectFile(stateDir, projectId, 'openMainByHand');
  const proj = JSON.parse(await fsp.readFile(projFile, 'utf8'));
  const atIso = toIso(at);
  const atMs = Date.parse(atIso);
  const nr = (proj.main.handoffSeq ?? 0) + 1;
  const resolvedModel = model ?? proj.main?.models?.orchestrator ?? 'model-orch';
  const d1 = { ...DEFAULT_MAIN_RECORD };
  for (const [k, v] of Object.entries(recordOverrides)) {
    if (v === undefined) delete d1[k];
    else d1[k] = v;
  }

  const entry = {
    handoffId,
    seq: nr,
    kind: 'main',
    roleId: proj.main.roleId,
    from: proj.main.sessionId,
    to: needsSuccessor ? successorId : null,
    toHost: needsSuccessor ? proj.stateHost : null,
    startHost: proj.stateHost,
    started: true,
    startOpen: state === 'STARTING' || state === 'UNCLEAR',
    attempt: 1,
    model: resolvedModel,
    d1,
    beforeStart: [],
    openAtStart: [],
    state,
    reason: null,
    createdAt: atIso,
  };

  let offerEventId = null;
  let dataEventId = null;
  const mainEvents = [...(proj.mainEvents ?? [])];

  if (state === 'OFFER' || state === 'RECORD') {
    const bis = new Date(atMs + ASSIGN_BIS_MS).toISOString();
    const fullRec = makeMainRecordPayload(d1, proj, handoffId, nr, successorId);
    entry.until = bis;
    entry.record = fullRec;
    entry.switchedAt = null;

    const sender = proj.name ?? proj.projectId;
    offerEventId = randomUUID();
    mainEvents.push(makeEvent({
      eventId: offerEventId,
      typ: 'HANDOFF',
      projectId: proj.projectId,
      from: proj.main.sessionId,
      targetId: successorId,
      targetName: 'main',
      roleId: proj.main.roleId,
      senderName: sender,
      text: `project=${sender} mainHost=${proj.stateHost} until=${bis} handoff=${handoffId} seq=${nr}`,
      createdAt: atIso,
      handoffId,
      attempted: true,
      endState: state === 'RECORD' ? 'CONFIRMED' : null,
    }));

    if (state === 'RECORD') {
      dataEventId = randomUUID();
      mainEvents.push(makeEvent({
        eventId: dataEventId,
        typ: 'HANDOFF_DATA',
        projectId: proj.projectId,
        from: proj.main.sessionId,
        targetId: successorId,
        targetName: 'main',
        roleId: proj.main.roleId,
        senderName: sender,
        text: `handoff=${handoffId} seq=${nr}\n\n${JSON.stringify(fullRec)}`,
        createdAt: atIso,
        handoffId,
        attempted: true,
        endState: dataEndState,
      }));
    }
  }

  const nextProj = {
    ...proj,
    main: { ...proj.main, handoffSeq: nr },
    handoffs: [...(proj.handoffs ?? []), entry],
    ...(state === 'OFFER' || state === 'RECORD' || proj.mainEvents ? { mainEvents } : {}),
  };

  await fsp.writeFile(projFile, `${JSON.stringify(nextProj, null, 2)}\n`, 'utf8');
  return { handoff: entry, handoffId, nr, offerEventId, dataEventId, projFile };
}

export async function switchByHand({
  stateDir,
  projectId,
  successorId,
  handoffId = randomUUID(),
  at,
  stand = 'OPEN',
  status = stand,
  model,
} = {}) {
  if (!successorId) throw new Error('switchByHand: successorId is required');
  const projFile = await resolveProjectFile(stateDir, projectId, 'switchByHand');
  const proj = JSON.parse(await fsp.readFile(projFile, 'utf8'));
  const atIso = toIso(at);
  const atMs = Date.parse(atIso);
  const oldMain = proj.main.sessionId;
  const sender = proj.name ?? proj.projectId;

  const nextMain = {
    ...proj.main,
    sessionId: successorId,
    predecessors: [...(proj.main.predecessors ?? []), oldMain],
  };
  if (model) {
    nextMain.models = { ...(proj.main.models ?? {}), orchestrator: model };
  }

  const handoffs = [...(proj.handoffs ?? [])];
  const existingIdx = handoffs.findIndex((h) => eqId(h.handoffId, handoffId));
  if (existingIdx >= 0) {
    const prev = handoffs[existingIdx];
    handoffs[existingIdx] = {
      ...prev,
      to: successorId,
      toHost: prev.toHost ?? proj.stateHost,
      ...(model ? { model } : {}),
      state: 'SWITCHED',
      reason: null,
      switchedAt: atIso,
    };
  } else {
    const nr = (proj.main.handoffSeq ?? 0) + 1;
    nextMain.handoffSeq = nr;
    const bis = new Date(atMs + ASSIGN_BIS_MS).toISOString();
    const d1 = { ...DEFAULT_MAIN_RECORD };
    handoffs.push({
      handoffId,
      seq: nr,
      kind: 'main',
      roleId: proj.main.roleId,
      from: oldMain,
      to: successorId,
      toHost: proj.stateHost,
      startHost: proj.stateHost,
      started: true,
      startOpen: false,
      attempt: 1,
      model: model ?? proj.main?.models?.orchestrator ?? 'model-orch',
      d1,
      until: bis,
      record: makeMainRecordPayload(d1, proj, handoffId, nr, successorId),
      beforeStart: [],
      openAtStart: [],
      state: 'SWITCHED',
      reason: null,
      createdAt: atIso,
      switchedAt: atIso,
    });
  }

  const mainwechselEventIds = [];
  const mainwechselByRole = {};
  const nextSlots = (proj.slots ?? []).map((seat) => {
    if (seat.state !== 'ACTIVE') return seat;
    const evId = randomUUID();
    mainwechselEventIds.push(evId);
    mainwechselByRole[seat.roleId] = evId;
    const mwEv = makeEvent({
      eventId: evId,
      typ: 'MAIN_SWITCH',
      projectId: proj.projectId,
      from: oldMain,
      targetId: seat.sessionId,
      targetName: seat.name,
      roleId: seat.roleId,
      senderName: sender,
      text: mainwechselText({
        projectName: sender,
        handoffId,
        successorId,
        mainHost: proj.stateHost,
      }),
      createdAt: atIso,
      handoffId,
      attempted: false,
      endState: null,
    });
    return {
      ...seat,
      mainSwitch: {
        handoffId,
        eventId: evId,
        from: oldMain,
        to: seat.sessionId,
        newMain: successorId,
        status,
        reported: false,
      },
      events: [...(seat.events ?? []), mwEv],
    };
  });

  const takeoverEventId = randomUUID();
  const takeoverEv = makeEvent({
    eventId: takeoverEventId,
    typ: 'MSG',
    projectId: proj.projectId,
    from: oldMain,
    targetId: successorId,
    targetName: 'main',
    roleId: proj.main.roleId,
    senderName: sender,
    text: mainTakeoverText({ projectName: sender, handoffId }),
    createdAt: atIso,
    attempted: false,
    endState: null,
  });

  const nextProj = {
    ...proj,
    main: nextMain,
    slots: nextSlots,
    handoffs,
    mainEvents: [...(proj.mainEvents ?? []), takeoverEv],
  };

  await fsp.writeFile(projFile, `${JSON.stringify(nextProj, null, 2)}\n`, 'utf8');
  return { mainwechselEventIds, mainwechselByRole, takeoverEventId };
}
