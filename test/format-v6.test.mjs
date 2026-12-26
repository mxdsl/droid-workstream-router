import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  STATE_DIR_NAME,
} from '../workstream-router/bin/state.mjs';
import { buildMessage, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import { readJson, writeJson } from '../test-helpers/json-files.mjs';
import {
  fixedPrefixUid as uid, makeFakeFetch, makeSessionRoutes, msgsPath,
} from '../test-helpers/session-api.mjs';
import { extractBodyText } from '../test-helpers/message-text.mjs';
import { readSingleProject } from '../test-helpers/state-snapshots.mjs';

// Seam test for the switch of a child handoff that is waiting in RECORD (S11).

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_SUCC = 'comp-succ';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-v6-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const succHome = path.join(root, 'home-succ');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childHome, { recursive: true }),
    fsp.mkdir(succHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childHome, succHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, {
  routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100,
} = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: fsp,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return {
    deps, out, err, stateDir, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    gets: () => recFetch.calls.filter((c) => c.method === 'GET'),
  };
}

function makeValidRecord() {
  return {
    task: 'Complete module migration',
    status: 'Phase 1 done.\nPhase 2 queued.',
    work_state_ref: 'branch:work/v6-seam',
    evidence_ref: 'ci-run:101',
    next_step: 'Run verification tests',
  };
}

let msgSeq = 0;
async function deliverText(homeDir, workDir, ownId, rawText, { routes, clock, uuidStart = 500 } = {}) {
  const msgFile = path.join(workDir, `v6-msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgFile, rawText, 'utf8');
  const e = makeEnv(homeDir, { routes, env: { FACTORY_SESSION_ID: ownId }, clock, uuidStart });
  assertStateInTemp(homeDir, ['receive', '--file', msgFile], e.deps);
  const code = await runCli(['receive', '--file', msgFile], e.deps);
  return { code, ...e };
}

// A main with one ACTIVE seat, built with the CLI, plus a hand-written handoff of that seat in RECORD.
async function seatWithHandoffInRecord(ws, { clock, model }) {
  const mainId = uid(1), childId = uid(2), succId = uid(3), handoffId = uid(60);
  const routes = makeSessionRoutes([
    { id: mainId, title: 'MainProj', computerId: COMP_MAIN },
    { id: childId, title: 'Worker', computerId: COMP_MAIN },
    { id: succId, title: 'Successor', computerId: COMP_SUCC },
  ]);
  const onMain = async (argv, uuidStart) => {
    const e = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart });
    assertStateInTemp(ws.mainHome, argv, e.deps);
    assert.equal(await runCli(argv, e.deps), EXIT.OK, JSON.stringify(e.err));
    return e;
  };

  await onMain(['start'], 100);
  const taskFile = path.join(ws.workDir, 'task.txt');
  await fsp.writeFile(taskFile, 'Primary seat task', 'utf8');
  const eAdd = await onMain(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', taskFile], 120);
  const rAssign = await deliverText(ws.childHome, ws.workDir, childId, eAdd.posts()[0].body.text, { routes, clock, uuidStart: 140 });
  assert.equal(rAssign.code, EXIT.OK);
  await deliverText(ws.mainHome, ws.workDir, mainId, rAssign.posts()[0].body.text, { routes, clock, uuidStart: 160 });
  const eStatus = await onMain(['status'], 180);
  const rWork = await deliverText(ws.childHome, ws.workDir, childId, eStatus.posts()[0].body.text, { routes, clock, uuidStart: 200 });
  await deliverText(ws.mainHome, ws.workDir, mainId, rWork.posts()[0].body.text, { routes, clock, uuidStart: 220 });

  const mainStateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const { file: projFile, data: proj } = await readSingleProject(mainStateDir);
  const seat = proj.slots[0];
  const at = new Date(clock.t).toISOString();
  await writeJson(projFile, {
    ...proj,
    slots: [{ ...seat, handoffSeq: 1 }],
    handoffs: [{
      handoffId,
      seq: 1,
      roleId: seat.roleId,
      from: childId,
      to: succId,
      toHost: COMP_SUCC,
      startHost: COMP_MAIN,
      started: true,
      startOpen: false,
      attempt: 1,
      model,
      d1: makeValidRecord(),
      until: new Date(clock.t + 50 * MIN).toISOString(),
      beforeStart: seat.events.map((ev) => ev.eventId),
      openAtStart: [],
      state: 'RECORD',
      reason: null,
      createdAt: at,
      switchedAt: null,
    }],
  });
  return { routes, projFile, proj, seat, mainId, childId, succId, handoffId };
}

test('child handoff S11a: current router switches a HANDOFF_OK on a handoff in RECORD with PREDECESSOR_RELEASE and orchestrator model (M7)', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const expectedModel = 'model-s10-orch';
    const ctx = await seatWithHandoffInRecord(ws, { clock, model: expectedModel });
    const { routes, projFile, mainId, childId, succId, handoffId } = ctx;

    const newOkBody = buildMessage({
      typ: 'HANDOFF_OK',
      eventId: uid(701),
      projectId: ctx.proj.projectId,
      from: succId,
      target: mainId,
      roleId: ctx.seat.roleId,
      name: ctx.proj.name,
      text: `handoff=${handoffId} seq=1`,
    }).body;
    const newOkMsgFile = path.join(ws.workDir, 's11a-ok-new.txt');
    await fsp.writeFile(newOkMsgFile, newOkBody, 'utf8');

    const eNewRecv = makeEnv(ws.mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 700 });
    assertStateInTemp(ws.mainHome, ['receive', '--file', newOkMsgFile], eNewRecv.deps);
    const newCode = await runCli(['receive', '--file', newOkMsgFile], eNewRecv.deps);
    assert.equal(newCode, EXIT.OK, `new router must process format-7 HANDOFF_OK: ${JSON.stringify(eNewRecv.err)}`);

    const pAfter = await readJson(projFile);
    const sAfter = pAfter.slots[0];
    const hAfter = pAfter.handoffs[0];
    assert.equal(sAfter.sessionId, succId, 'slot must switch to successor');
    assert.equal(sAfter.models.orchestrator, expectedModel, 'slot.models.orchestrator must adopt entry.model');
    assert.equal(hAfter.state, 'SWITCHED');
    assert.equal(typeof hAfter.predecessorRelease === 'string' && hAfter.predecessorRelease.length > 0, true, 'handoff must store predecessorRelease eventId');

    const entEvs = sAfter.events.filter((ev) => ev.typ === 'PREDECESSOR_RELEASE');
    assert.equal(entEvs.length, 1, 'must store exactly 1 PREDECESSOR_RELEASE event');
    assert.equal(entEvs[0].eventId, hAfter.predecessorRelease);
    assert.equal(entEvs[0].target.sessionId, childId);
    assert.equal(parseHeader(entEvs[0].header)?.typ, 'RELEASE', 'PREDECESSOR_RELEASE must carry RELEASE header');

    const predPosts = eNewRecv.posts().filter((p) => p.path === msgsPath(childId));
    assert.equal(predPosts.length, 1, 'must send 1 RELEASE POST to predecessor');
    const predMsg = extractBodyText(predPosts[0].body.text);
    assert.equal(predMsg.hdr.typ, 'RELEASE');
    assert.equal(predMsg.text.includes(`handoff=${handoffId} successor=${succId}`), true);
  });
});
