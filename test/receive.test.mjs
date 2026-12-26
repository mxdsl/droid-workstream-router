import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, buildReply, parseHeader } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import {
  fixedPrefixUid as uid, makeFakeFetch,
} from '../test-helpers/session-api.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';

const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-rcv-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function makeEnv(tmp, {
  routes = { '*': { status: 200, json: { ok: true } } }, env = {}, clock, uuidStart = 100,
  fsOverrides, onFetch, readStdin, outHook,
} = {}) {
  const recFs = makeRecordingFs(fsOverrides);
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [];
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => (outHook ? outHook(l, out) : out.push(l)),
    err: (l) => err.push(l),
    ...(readStdin ? { readStdin } : {}),
  };
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  const sessionFile = (id) => path.join(stateDir, 'sessions', `${id}.json`);
  return {
    deps, out, err, clock: clk, stateDir, sessionFile,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    readSession: async (id) => JSON.parse(await fsp.readFile(sessionFile(id), 'utf8')),
  };
}

const okPost = (id) => ({ [`POST /api/v0/sessions/${id}/messages`]: { status: 200, json: { ok: true } } });
const assignBody = ({ eventId, projectId, from, target, roleId, name = 'Main', projectName = 'Alpha', mainHost = 'host-A', until, extra = '' }) =>
  buildMessage({
    typ: 'ASSIGN', eventId, projectId, from, target, roleId, name,
    text: `project=${projectName} mainHost=${mainHost} until=${until}${extra ? `\n${extra}` : ''}`,
  }).body;

async function writeProjectOutboxEvent(stateDir, eventId, targetSession, projectId, roleId, overrides = {}) {
  const {
    from = '-', name = 'Child', targetName = 'Main', text = 'project question',
    createdAt = '2026-05-01T12:00:00.000Z',
    deadlineAt = '2026-05-01T13:00:00.000Z',
    ...rest
  } = overrides;
  const { header, body } = buildMessage({
    typ: 'QUESTION', eventId, projectId, from, target: targetSession, roleId, name, text,
  });
  const ev = {
    formatVersion: FORMAT_VERSION,
    eventId,
    typ: 'QUESTION',
    kind: 'free',
    projectId,
    target: { sessionId: targetSession, name: targetName },
    header,
    body,
    createdAt,
    firstAttemptAt: createdAt,
    deadlineAt,
    attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state: 'OPEN',
    endState: null,
    log: [],
    ...rest,
  };
  const outboxDir = path.join(stateDir, 'outbox');
  await fsp.mkdir(outboxDir, { recursive: true });
  const filePath = path.join(outboxDir, `${eventId}.json`);
  await fsp.writeFile(filePath, `${JSON.stringify(ev, null, 2)}\n`, 'utf8');
  return filePath;
}

test('F30: damaged message sends NACK(DAMAGED) without saving; intact copy with same id is taken over once', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), evId = uid(10);
    const intact = buildMessage({ typ: 'MSG', eventId: evId, from: mainId, target: childId, name: 'Main', text: 'payload text' }).body;
    const badSha = intact.replace(/sha=[0-9a-f]{16}/, 'sha=0000000000000000');
    const brokenFrame = intact.split('\n').slice(0, 3).join('\n');

    for (const bad of [badSha, brokenFrame]) {
      const eBad = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
      assert.equal(await runCli(['receive', bad], eBad.deps), EXIT.FAIL);
      assert.equal(eBad.fsMutating.length, 0);
      assert.equal(eBad.posts().length, 1);
      assert.equal(eBad.posts()[0].path, `/api/v0/sessions/${mainId}/messages`);
      assert.equal(eBad.posts()[0].body.text, buildReply({ typ: 'NACK', ref: evId, from: childId, target: mainId, reason: 'DAMAGED' }));
      assert.equal(eBad.out.some((l) => l.includes('payload text')), false);
    }

    const eOk = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
    assert.equal(await runCli(['receive', intact], eOk.deps), EXIT.OK);
    assert.equal(eOk.out.filter((l) => l === 'payload text').length, 1);
    assert.match(eOk.out[0], new RegExp(`^receive: MSG e=${evId} from "Main"`));
    assert.equal(eOk.posts().length, 1);
    assert.equal(eOk.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId }));
    const sess = await eOk.readSession(childId);
    assert.equal(sess.ledger[evId].typ, 'MSG');
  });
});

test('F31: empty, foreign, or malformed wsr/1 input exits 2 with 0 mutating fs calls and 0 POSTs', async () => {
  await withTempHome(async (tmp) => {
    const childId = uid(2), mainId = uid(1), evId = uid(10);
    const badInputs = [
      '   ',
      'hello plain text',
      '[wsr/0 MSG e=x]',
      `[wsr/1 MSG e=not-uuid p=- f=${mainId} t=${childId} r=- len=1 sha=0000000000000000]`,
      `[wsr/1 ACK ref=${evId} f=${mainId} t=${childId}]\n\nwrong-body`,
      `[wsr/1 NACK ref=${evId} f=${mainId} t=${childId}]\n\nno-reason`,
    ];
    for (const raw of badInputs) {
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId } });
      assert.equal(await runCli(['receive', raw], e.deps), EXIT.USAGE);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
    }
    const eEmptyStdin = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, readStdin: async () => '\n\t  ' });
    assert.equal(await runCli(['receive', '-'], eEmptyStdin.deps), EXIT.USAGE);
    assert.equal(eEmptyStdin.fsMutating.length, 0);
    assert.equal(eEmptyStdin.posts().length, 0);
  });
});

test('F32: wsr/2 input with a due outbox retry exits 5 before processDue with 0 writes, 0 POSTs, state byte-identical', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), ownId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      'GET /api/v0/sessions/workstreams/home': { status: 200, json: { workstreams: [{ sessionId: targetId, title: 'T' }] } },
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: { error: 'rate limit' } },
    };
    const e0 = makeEnv(tmp, { routes, clock, env: { FACTORY_SESSION_ID: ownId } });
    const f0 = path.join(tmp, 'due-retry.txt');
    await fsp.writeFile(f0, 'due retry\n', 'utf8');
    assert.equal(await runCli(['send', targetId, '--file', f0], e0.deps), EXIT.PENDING);

    const outboxDir = path.join(e0.stateDir, 'outbox');
    const [evFile] = await fsp.readdir(outboxDir);
    const beforeBytes = await fsp.readFile(path.join(outboxDir, evFile));

    clock.t += 10 * MIN;
    const e2 = makeEnv(tmp, { routes, clock, env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['receive', `[wsr/2 FUTURE e=${uid(9)} t=${ownId}]\n\nbody`], e2.deps), EXIT.VERSION);
    assert.equal(e2.fsMutating.length, 0);
    assert.equal(e2.posts().length, 0);
    assert.deepEqual(await fsp.readFile(path.join(outboxDir, evFile)), beforeBytes);
  });
});

test('F33/F58: crash after save (out throws; POST fails) then replay gives 1 presentation total, already accepted, stored ACK', async () => {
  // Variant 1: out throws during presentation (after presenting header line)
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), evId = uid(11);
    const msg = buildMessage({ typ: 'MSG', eventId: evId, from: mainId, target: childId, name: 'Main', text: 'do once' }).body;
    const presented = [];
    let calls = 0;
    const eCrash = makeEnv(tmp, {
      routes: okPost(mainId),
      env: { FACTORY_SESSION_ID: childId },
      outHook: (line, out) => {
        calls += 1;
        out.push(line);
        if (line === 'do once') presented.push(line);
        if (calls === 2) throw new Error('stdout crash');
      },
    });
    assert.equal(await runCli(['receive', msg], eCrash.deps), EXIT.FAIL);
    assert.equal(eCrash.posts().length, 0);
    assert.equal(presented.length, 1);

    const eReplay = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
    assert.equal(await runCli(['receive', msg], eReplay.deps), EXIT.OK);
    assert.equal(eReplay.fsMutating.length, 0);
    assert.equal(eReplay.out.some((l) => l.includes('do once')), false);
    assert.ok(eReplay.out.some((l) => l.includes('already accepted')));
    assert.equal(eReplay.posts().length, 1);
    assert.equal(eReplay.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId }));
  });

  // Variant 2: POST of ACK fails on WORK message, then replay resends stored ACK with no second presentation
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), projId = uid(3), roleId = uid(4);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const assign = assignBody({ eventId: uid(12), projectId: projId, from: mainId, target: childId, roleId, until: '2026-05-01T12:50:00.000Z' });
    assert.equal(await runCli(['receive', assign], makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.OK);

    const workId = uid(13);
    const work = buildMessage({ typ: 'WORK', eventId: workId, projectId: projId, from: mainId, target: childId, roleId, name: 'Main', text: 'build feature' }).body;
    const eFailPost = makeEnv(tmp, {
      routes: { [`POST /api/v0/sessions/${mainId}/messages`]: { status: 500, json: { error: 'boom' } } },
      env: { FACTORY_SESSION_ID: childId },
      clock,
    });
    assert.equal(await runCli(['receive', work], eFailPost.deps), EXIT.FAIL);
    assert.equal(eFailPost.out.filter((l) => l === 'build feature').length, 1);
    assert.match(eFailPost.err.join('\n'), /reply was not sent.*receive/i);

    const eReplay = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', work], eReplay.deps), EXIT.OK);
    assert.equal(eReplay.fsMutating.length, 0);
    assert.equal(eReplay.out.some((l) => l.includes('build feature')), false);
    assert.ok(eReplay.out.some((l) => l.includes('already accepted')));
    assert.equal(eReplay.posts().length, 1);
    assert.equal(eReplay.posts()[0].body.text, buildReply({ typ: 'ACK', ref: workId, from: childId, target: mainId }));
  });
});

test('F49: EACCES and ENOSPC writing sessions file exit 6 with no presentation and 0 POSTs; retry succeeds once', async () => {
  for (const [op, code] of [['rename', 'EACCES'], ['open', 'ENOSPC']]) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2), evId = uid(20);
      const msg = buildMessage({ typ: 'MSG', eventId: evId, from: mainId, target: childId, name: 'Main', text: 'important' }).body;
      const eFail = makeEnv(tmp, {
        routes: okPost(mainId),
        env: { FACTORY_SESSION_ID: childId },
        fsOverrides: {
          [op]: async (orig, ...args) => {
            if (args.some((a) => String(a).includes('sessions'))) throw Object.assign(new Error(code), { code });
            return orig(...args);
          },
        },
      });
      assert.equal(await runCli(['receive', msg], eFail.deps), EXIT.NOT_WRITABLE);
      assert.equal(eFail.out.length, 0);
      assert.equal(eFail.posts().length, 0);

      const eRetry = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
      assert.equal(await runCli(['receive', msg], eRetry.deps), EXIT.OK);
      assert.equal(eRetry.out.filter((l) => l === 'important').length, 1);
      assert.equal(eRetry.posts().length, 1);
      assert.equal(eRetry.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId }));
    });
  }
});

test('F57: crash around rename leaves either complete old file (retry takes over once) or complete new file (duplicate path)', async () => {
  // Old-complete: rename fails before replacing file
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), evId = uid(21);
    const msg = buildMessage({ typ: 'MSG', eventId: evId, from: mainId, target: childId, name: 'Main', text: 'old-complete' }).body;
    const eCrash = makeEnv(tmp, {
      routes: okPost(mainId),
      env: { FACTORY_SESSION_ID: childId },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('sessions')) throw Object.assign(new Error('crash before rename'), { code: 'EIO' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['receive', msg], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);

    const eRetry = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
    assert.equal(await runCli(['receive', msg], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.out.filter((l) => l === 'old-complete').length, 1);
    assert.equal(eRetry.posts().length, 1);
  });

  // New-complete: rename completes then process crashes before returning
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), evId = uid(22);
    const msg = buildMessage({ typ: 'MSG', eventId: evId, from: mainId, target: childId, name: 'Main', text: 'new-complete' }).body;
    const eCrash = makeEnv(tmp, {
      routes: okPost(mainId),
      env: { FACTORY_SESSION_ID: childId },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('sessions')) {
            await orig(src, dst);
            throw Object.assign(new Error('crash right after rename'), { code: 'EIO' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['receive', msg], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    assert.equal((await eCrash.readSession(childId)).ledger[evId].typ, 'MSG');

    const eRetry = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId } });
    assert.equal(await runCli(['receive', msg], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.fsMutating.length, 0);
    assert.ok(eRetry.out.some((l) => l.includes('already accepted')));
    assert.equal(eRetry.out.some((l) => l.includes('new-complete')), false);
    assert.equal(eRetry.posts().length, 1);
    assert.equal(eRetry.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId }));
  });
});

test('F55: ASSIGN rejects now == until and now > until, accepts now < until; RELEASE before late ASSIGN leaves session free with no file', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), projId = uid(3), roleId = uid(4);
    const until = '2026-05-01T12:50:00.000Z';
    const rel = buildMessage({ typ: 'RELEASE', eventId: uid(30), projectId: projId, from: mainId, target: childId, roleId, name: 'Main', text: 'release' }).body;
    const assignEq = assignBody({ eventId: uid(31), projectId: projId, from: mainId, target: childId, roleId, until });
    const assignPast = assignBody({ eventId: uid(32), projectId: projId, from: mainId, target: childId, roleId, until });

    // RELEASE(r) before late ASSIGN(r) at now == until and now > until
    const clock = { t: Date.parse(until) };
    const eRel = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', rel], eRel.deps), EXIT.FAIL);
    assert.equal(eRel.fsMutating.length, 0);
    assert.match(eRel.posts()[0].body.text, /reason=UNASSIGNED/);

    const eEq = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignEq], eEq.deps), EXIT.FAIL);
    assert.equal(eEq.fsMutating.length, 0);
    assert.match(eEq.posts()[0].body.text, /reason=UNASSIGNED/);

    clock.t += 1;
    const eGt = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignPast], eGt.deps), EXIT.FAIL);
    assert.equal(eGt.fsMutating.length, 0);
    assert.match(eGt.posts()[0].body.text, /reason=UNASSIGNED/);
    await assert.rejects(() => fsp.access(eGt.sessionFile(childId)));

    // now < until is accepted
    clock.t = Date.parse(until) - 1;
    const eLt = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignEq], eLt.deps), EXIT.OK);
    assert.equal((await eLt.readSession(childId)).membership.projectId, projId);
  });
});

test('F56: old RELEASE from P after detach and joining Q leaves Q unchanged; WORK and ANSWER reject wrong p, f, or r', async () => {
  await withTempHome(async (tmp) => {
    const mainP = uid(1), mainQ = uid(2), childId = uid(3), projP = uid(4), projQ = uid(5), roleP = uid(6), roleQ = uid(7);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const until = '2026-05-01T12:50:00.000Z';

    // Join P -> detach -> join Q
    assert.equal(await runCli(['receive', assignBody({ eventId: uid(40), projectId: projP, from: mainP, target: childId, roleId: roleP, projectName: 'Proj P', until })],
      makeEnv(tmp, { routes: okPost(mainP), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.OK);
    assert.equal(await runCli(['detach'], makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.OK);
    assert.equal(await runCli(['receive', assignBody({ eventId: uid(41), projectId: projQ, from: mainQ, target: childId, roleId: roleQ, projectName: 'Proj Q', until })],
      makeEnv(tmp, { routes: okPost(mainQ), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.OK);

    // Old RELEASE from P
    const oldRel = buildMessage({ typ: 'RELEASE', eventId: uid(42), projectId: projP, from: mainP, target: childId, roleId: roleP, name: 'Main P', text: 'old release' }).body;
    const eOld = makeEnv(tmp, { routes: okPost(mainP), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', oldRel], eOld.deps), EXIT.FAIL);
    assert.equal(eOld.fsMutating.length, 0);
    assert.match(eOld.posts()[0].body.text, /reason=UNASSIGNED/);
    assert.equal((await eOld.readSession(childId)).membership.projectId, projQ);

    // WORK and ANSWER with each of p, f, r wrong
    let seq = 43;
    for (const typ of ['WORK', 'ANSWER']) {
      for (const bad of [
        { projectId: projP, from: mainQ, roleId: roleQ },
        { projectId: projQ, from: mainP, roleId: roleQ },
        { projectId: projQ, from: mainQ, roleId: roleP },
      ]) {
        const body = buildMessage({ typ, eventId: uid(++seq), ...bad, target: childId, name: 'Sender', text: 'wrong' }).body;
        const eBad = makeEnv(tmp, { routes: okPost(bad.from), env: { FACTORY_SESSION_ID: childId }, clock });
        assert.equal(await runCli(['receive', body], eBad.deps), EXIT.FAIL);
        assert.equal(eBad.fsMutating.length, 0);
        assert.match(eBad.posts()[0].body.text, /reason=UNASSIGNED/);
      }
      // Valid WORK and ANSWER accepted
      const ok = buildMessage({ typ, eventId: uid(++seq), projectId: projQ, from: mainQ, target: childId, roleId: roleQ, name: 'Main Q', text: `ok ${typ}` }).body;
      const eOk = makeEnv(tmp, { routes: okPost(mainQ), env: { FACTORY_SESSION_ID: childId }, clock });
      assert.equal(await runCli(['receive', ok], eOk.deps), EXIT.OK);
      assert.ok(eOk.out.includes(`ok ${typ}`));
      assert.match(eOk.posts()[0].body.text, /\[wsr\/1 ACK /);
    }

    // Matching RELEASE from Q clears membership atomically with ledger
    const relId = uid(++seq);
    const relQ = buildMessage({ typ: 'RELEASE', eventId: relId, projectId: projQ, from: mainQ, target: childId, roleId: roleQ, name: 'Main Q', text: 'done' }).body;
    const eRelQ = makeEnv(tmp, { routes: okPost(mainQ), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', relQ], eRelQ.deps), EXIT.OK);
    const sess = await eRelQ.readSession(childId);
    assert.equal(sess.membership, null);
    assert.equal(sess.ledger[relId].typ, 'RELEASE');
  });
});

test('F61: ASSIGN stores mainHost and projectName with spaces; missing mainHost or until sends NACK(UNASSIGNED)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), projId = uid(3), roleId = uid(4);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };

    for (const [i, text] of [
      'project=NoHost until=2026-05-01T12:50:00.000Z',
      'project=NoUntil mainHost=comp-A',
      'project=BadUntil mainHost=comp-A until=not-a-date',
      'project=BadCal mainHost=comp-A until=2026-02-30T12:50:00.000Z',
    ].entries()) {
      const body = buildMessage({ typ: 'ASSIGN', eventId: uid(50 + i), projectId: projId, from: mainId, target: childId, roleId, name: 'Main', text }).body;
      const e = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
      assert.equal(await runCli(['receive', body], e.deps), EXIT.FAIL);
      assert.equal(e.fsMutating.length, 0);
      assert.match(e.posts()[0].body.text, /reason=UNASSIGNED/);
    }

    const ok = assignBody({ eventId: uid(55), projectId: projId, from: mainId, target: childId, roleId, projectName: 'My Cool Project', mainHost: 'comp-main-01', until: '2026-05-01T12:50:00.000Z' });
    const eOk = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', ok], eOk.deps), EXIT.OK);
    const { membership } = await eOk.readSession(childId);
    assert.deepEqual(membership, {
      projectId: projId, roleId, mainSessionId: mainId, mainHost: 'comp-main-01', projectName: 'My Cool Project',
    });
  });
});

test('F63: own session as main of active project rejects ASSIGN with NACK(OCCUPIED); CLOSED allows ASSIGN; foreign project formatVersion exits 5', async () => {
  await withTempHome(async (tmp) => {
    const otherMain = uid(1), ownId = uid(2), projOwn = uid(3), projOther = uid(4), roleId = uid(5);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const pDir = path.join(tmp, STATE_DIR_NAME, 'projects');
    const pFile = path.join(pDir, `${projOwn}.json`);
    await fsp.mkdir(pDir, { recursive: true });
    await fsp.writeFile(pFile, JSON.stringify({
      formatVersion: FORMAT_VERSION, projectId: projOwn, name: 'Active Main Proj', status: 'ACTIVE', main: { roleId: 'main', sessionId: ownId },
    }), 'utf8');

    const assign = assignBody({ eventId: uid(60), projectId: projOther, from: otherMain, target: ownId, roleId, until: '2026-05-01T12:50:00.000Z' });
    const eBusy = makeEnv(tmp, { routes: okPost(otherMain), env: { FACTORY_SESSION_ID: ownId }, clock });
    assert.equal(await runCli(['receive', assign], eBusy.deps), EXIT.FAIL);
    assert.equal(eBusy.fsMutating.length, 0);
    assert.equal(eBusy.posts()[0].body.text, buildReply({ typ: 'NACK', ref: uid(60), from: ownId, target: otherMain, reason: 'OCCUPIED', projectName: 'Active Main Proj' }));

    // Foreign formatVersion in projects/*.json -> exit 5, 0 writes, 0 POSTs
    await fsp.writeFile(pFile, JSON.stringify({ formatVersion: FORMAT_VERSION + 1, projectId: projOwn, status: 'CLOSED', main: { sessionId: ownId } }), 'utf8');
    const eVer = makeEnv(tmp, { routes: okPost(otherMain), env: { FACTORY_SESSION_ID: ownId }, clock });
    assert.equal(await runCli(['receive', assign], eVer.deps), EXIT.VERSION);
    assert.equal(eVer.fsMutating.length, 0);
    assert.equal(eVer.posts().length, 0);

    // Status CLOSED -> ASSIGN accepted
    await fsp.writeFile(pFile, JSON.stringify({
      formatVersion: FORMAT_VERSION, projectId: projOwn, name: 'Closed Proj', status: 'CLOSED', main: { roleId: 'main', sessionId: ownId },
    }), 'utf8');
    const eOk = makeEnv(tmp, { routes: okPost(otherMain), env: { FACTORY_SESSION_ID: ownId }, clock });
    assert.equal(await runCli(['receive', assign], eOk.deps), EXIT.OK);
    assert.equal((await eOk.readSession(ownId)).membership.projectId, projOther);
  });
});

test('F20 / F39: second ASSIGN while member gets NACK(OCCUPIED, first project); after detach same eventId is accepted', async () => {
  await withTempHome(async (tmp) => {
    const mainP = uid(1), mainQ = uid(2), childId = uid(3), projP = uid(4), projQ = uid(5), roleP = uid(6), roleQ = uid(7);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const until = '2026-05-01T12:50:00.000Z';

    const aP = assignBody({ eventId: uid(70), projectId: projP, from: mainP, target: childId, roleId: roleP, projectName: 'First Project', until });
    assert.equal(await runCli(['receive', aP], makeEnv(tmp, { routes: okPost(mainP), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.OK);

    const idQ = uid(71);
    const aQ = assignBody({ eventId: idQ, projectId: projQ, from: mainQ, target: childId, roleId: roleQ, projectName: 'Second Project', until });
    const eBusy = makeEnv(tmp, { routes: okPost(mainQ), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', aQ], eBusy.deps), EXIT.FAIL);
    assert.equal(eBusy.fsMutating.length, 0);
    assert.equal(eBusy.posts()[0].body.text, buildReply({ typ: 'NACK', ref: idQ, from: childId, target: mainQ, reason: 'OCCUPIED', projectName: 'First Project' }));
    assert.equal((await eBusy.readSession(childId)).ledger[idQ], undefined);

    assert.equal(await runCli(['detach'], makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.OK);

    const eAfter = makeEnv(tmp, { routes: okPost(mainQ), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', aQ], eAfter.deps), EXIT.OK);
    assert.equal((await eAfter.readSession(childId)).membership.projectId, projQ);
    assert.equal(eAfter.posts()[0].body.text, buildReply({ typ: 'ACK', ref: idQ, from: childId, target: mainQ }));
  });
});

test('F67: CHECK without membership prints text with exit 0, 0 mutating fs calls, 0 POSTs', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), evId = uid(80);
    const chk = buildMessage({ typ: 'CHECK', eventId: evId, from: mainId, target: childId, name: 'Main', text: 'model check ping' }).body;
    const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId, FACTORY_API_KEY: '' } });
    assert.equal(await runCli(['receive', chk], e.deps), EXIT.OK);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
    assert.ok(e.out.includes('model check ping'));
  });
});

test('F36 child side: NACK(UNASSIGNED) from main removes membership and informs; from another session changes nothing', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), otherId = uid(2), childId = uid(3), projId = uid(4), roleId = uid(5);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const a = assignBody({ eventId: uid(90), projectId: projId, from: mainId, target: childId, roleId, projectName: 'Alpha', until: '2026-05-01T12:50:00.000Z' });
    assert.equal(await runCli(['receive', a], makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.OK);

    // From unrelated session -> 0 writes, membership intact
    const nackOther = buildReply({ typ: 'NACK', ref: uid(91), from: otherId, target: childId, reason: 'UNASSIGNED' });
    const eOther = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackOther], eOther.deps), EXIT.OK);
    assert.equal(eOther.fsMutating.length, 0);
    assert.equal((await eOther.readSession(childId)).membership.projectId, projId);

    // Project message sent to main under the current membership, then main answers with NACK(UNASSIGNED)
    const evId = uid(92);
    const evPath = await writeProjectOutboxEvent(eOther.stateDir, evId, mainId, projId, roleId, { from: childId });

    // From main -> removes membership, informs, and records the refusal on the outbox event
    const nackMain = buildReply({ typ: 'NACK', ref: evId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eMain = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackMain], eMain.deps), EXIT.FAIL);
    assert.equal(eMain.posts().length, 0);
    assert.match(eMain.out.join('\n'), /membership.*removed/i);
    assert.equal((await eMain.readSession(childId)).membership, null);
    const evAfter = JSON.parse(await fsp.readFile(evPath, 'utf8'));
    assert.equal(evAfter.endState, 'FAILED(REJECTED:UNASSIGNED)');
  });
});

test('Producer to consumer: send -> receive -> ACK -> sender receive ends CONFIRMED (exit 0); also QUESTION, unknown type, NACK(DAMAGED), unknown ref', async () => {
  await withTempHome(async (senderHome) => {
    await withTempHome(async (recipientHome) => {
      const senderId = uid(1), recipientId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const senderRoutes = {
        'GET /api/v0/sessions/workstreams/home': {
          status: 200,
          json: { workstreams: [{ sessionId: senderId, title: 'Sender' }, { sessionId: recipientId, title: 'Recipient' }] },
        },
        [`POST /api/v0/sessions/${recipientId}/messages`]: { status: 200, json: { ok: true } },
      };

      const eSend = makeEnv(senderHome, { routes: senderRoutes, env: { FACTORY_SESSION_ID: senderId }, clock });
      const fSend = path.join(senderHome, 'e2e.txt');
      await fsp.writeFile(fSend, 'hello end-to-end', 'utf8');
      assert.equal(await runCli(['send', 'Recipient', '--file', fSend], eSend.deps), EXIT.PENDING);
      const postedBody = eSend.posts()[0].body.text;

      // Recipient receives unchanged POST body
      const eRecv = makeEnv(recipientHome, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: recipientId }, clock });
      assert.equal(await runCli(['receive', postedBody], eRecv.deps), EXIT.OK);
      assert.equal(eRecv.out.filter((l) => l === 'hello end-to-end').length, 1);
      assert.equal(eRecv.posts().length, 1);
      const ackBody = eRecv.posts()[0].body.text;

      // Sender receives non-final NACK(DAMAGED) first -> stays open (exit 3)
      const [evBefore] = await fsp.readdir(path.join(eSend.stateDir, 'outbox'));
      const evId = evBefore.replace(/\.json$/, '');
      const nackDmg = buildReply({ typ: 'NACK', ref: evId, from: recipientId, target: senderId, reason: 'DAMAGED' });
      const eDmg = makeEnv(senderHome, { env: { FACTORY_SESSION_ID: senderId }, clock });
      assert.equal(await runCli(['receive', nackDmg], eDmg.deps), EXIT.PENDING);

      // Sender receives recipient's unchanged ACK body -> CONFIRMED (exit 0)
      const eAck = makeEnv(senderHome, { env: { FACTORY_SESSION_ID: senderId }, clock });
      assert.equal(await runCli(['receive', ackBody], eAck.deps), EXIT.OK);
      assert.match(eAck.out.join('\n'), /CONFIRMED/);
      const evAfter = JSON.parse(await fsp.readFile(path.join(eSend.stateDir, 'outbox', evBefore), 'utf8'));
      assert.equal(evAfter.endState, 'CONFIRMED');
      assert.equal(evAfter.log.length, 2);

      // Unknown ref -> note, exit 0, 0 writes
      const unkAck = buildReply({ typ: 'ACK', ref: uid(999), from: recipientId, target: senderId });
      const eUnk = makeEnv(senderHome, { env: { FACTORY_SESSION_ID: senderId }, clock });
      assert.equal(await runCli(['receive', unkAck], eUnk.deps), EXIT.OK);
      assert.equal(eUnk.fsMutating.length, 0);
      assert.match(eUnk.out.join('\n'), /unknown ref/i);

      // QUESTION -> NACK(UNASSIGNED); unknown type -> NACK(UNKNOWN_TYPE)
      const q = buildMessage({ typ: 'QUESTION', eventId: uid(150), from: senderId, target: recipientId, name: 'S', text: 'why?' }).body;
      const eQ = makeEnv(recipientHome, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: recipientId }, clock });
      assert.equal(await runCli(['receive', q], eQ.deps), EXIT.FAIL);
      assert.equal(eQ.fsMutating.length, 0);
      assert.match(eQ.posts()[0].body.text, /reason=UNASSIGNED/);

      const u = buildMessage({ typ: 'PING', eventId: uid(151), from: senderId, target: recipientId, name: 'S', text: 'ping' }).body;
      const eU = makeEnv(recipientHome, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: recipientId }, clock });
      assert.equal(await runCli(['receive', u], eU.deps), EXIT.FAIL);
      assert.equal(eU.fsMutating.length, 0);
      assert.match(eU.posts()[0].body.text, /reason=UNKNOWN_TYPE/);
    });
  });
});

test('Mutation probe: mutating e, sha, t, r, mainHost, or until prevents original takeover', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(9), projId = uid(3), roleId = uid(4), origEvId = uid(100);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const origUntil = '2026-05-01T12:50:00.000Z';
    const origAssign = assignBody({ eventId: origEvId, projectId: projId, from: mainId, target: childId, roleId, projectName: 'Probe', mainHost: 'host-A', until: origUntil });

    // Mutate sha -> NACK(DAMAGED), not taken over
    const mutSha = origAssign.replace(/sha=[0-9a-f]{16}/, 'sha=ffffffffffffffff');
    assert.equal(await runCli(['receive', mutSha], makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.FAIL);

    // Mutate t -> exit 7, not taken over
    const mutT = origAssign.replace(`t=${childId}`, `t=${otherId}`);
    assert.equal(await runCli(['receive', mutT], makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.REJECTED);

    // Mutate until (expired) -> NACK(UNASSIGNED), not taken over
    const mutUntil = assignBody({ eventId: origEvId, projectId: projId, from: mainId, target: childId, roleId, projectName: 'Probe', mainHost: 'host-A', until: '2026-05-01T12:00:00.000Z' });
    assert.equal(await runCli(['receive', mutUntil], makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.FAIL);

    // Mutate mainHost (removed/empty) -> NACK(UNASSIGNED), not taken over
    const mutHost = buildMessage({ typ: 'ASSIGN', eventId: origEvId, projectId: projId, from: mainId, target: childId, roleId, name: 'Main', text: `project=Probe mainHost= until=${origUntil}` }).body;
    assert.equal(await runCli(['receive', mutHost], makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.FAIL);

    // Accept original ASSIGN now
    const eOrig = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', origAssign], eOrig.deps), EXIT.OK);

    // Mutate e on ASSIGN -> not recognized as duplicate of origEvId; rejected with NACK(OCCUPIED)
    const mutE = origAssign.replace(`e=${origEvId}`, `e=${uid(101)}`);
    const eMutE = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', mutE], eMutE.deps), EXIT.FAIL);
    assert.match(eMutE.posts()[0].body.text, /reason=OCCUPIED/);

    // Mutate r on WORK -> NACK(UNASSIGNED), not taken over
    const work = buildMessage({ typ: 'WORK', eventId: uid(102), projectId: projId, from: mainId, target: childId, roleId, name: 'Main', text: 'task' }).body;
    const mutR = work.replace(`r=${roleId}`, `r=${uid(99)}`);
    const eMutR = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', mutR], eMutR.deps), EXIT.FAIL);
    assert.match(eMutR.posts()[0].body.text, /reason=UNASSIGNED/);
  });
});

test('Entry checks, unknown fields, missing API key, output hygiene, detach, --dry, --file and stdin', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3), projId = uid(4), roleId = uid(5);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const msg = buildMessage({ typ: 'MSG', eventId: uid(200), from: mainId, target: childId, name: 'Main', text: `hi ${FAKE_KEY}\x1b[31m!` }).body;

    // Missing / invalid FACTORY_SESSION_ID -> exit 7 for receive and detach
    for (const env of [{}, { FACTORY_SESSION_ID: 'not-a-uuid' }]) {
      const eR = makeEnv(tmp, { env, clock });
      assert.equal(await runCli(['receive', msg], eR.deps), EXIT.REJECTED);
      assert.equal(eR.fsMutating.length, 0);
      assert.equal(eR.posts().length, 0);
      const eD = makeEnv(tmp, { env, clock });
      assert.equal(await runCli(['detach'], eD.deps), EXIT.REJECTED);
      assert.equal(eD.fsMutating.length, 0);
    }

    // Wrong target t -> exit 7, 0 writes, 0 POSTs
    const eWrongT = makeEnv(tmp, { env: { FACTORY_SESSION_ID: otherId }, clock });
    assert.equal(await runCli(['receive', msg], eWrongT.deps), EXIT.REJECTED);
    assert.equal(eWrongT.fsMutating.length, 0);
    assert.equal(eWrongT.posts().length, 0);

    // Missing API key -> exit 1, nothing saved, nothing presented, 0 POSTs
    const eNoKey = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId, FACTORY_API_KEY: '' }, clock });
    assert.equal(await runCli(['receive', msg], eNoKey.deps), EXIT.FAIL);
    assert.equal(eNoKey.fsMutating.length, 0);
    assert.equal(eNoKey.out.length, 0);
    assert.equal(eNoKey.posts().length, 0);

    // detach with extra arg -> exit 2; detach without membership -> exit 0, 0 writes, 0 POSTs
    assert.equal(await runCli(['detach', 'extra'], makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock }).deps), EXIT.USAGE);
    const eDet0 = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['detach'], eDet0.deps), EXIT.OK);
    assert.equal(eDet0.fsMutating.length, 0);
    assert.equal(eDet0.posts().length, 0);

    // MSG with f=- (no sender session) and uppercase target UUID -> accepted with 0 POSTs, no key needed
    const anonId = uid(205);
    const anonMsg = buildMessage({ typ: 'MSG', eventId: anonId, from: '-', target: childId.toUpperCase(), name: 'Anon', text: 'no sender' }).body;
    const eAnon = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId, FACTORY_API_KEY: '' }, clock });
    assert.equal(await runCli(['receive', anonMsg], eAnon.deps), EXIT.OK);
    assert.equal(eAnon.posts().length, 0);
    assert.ok(eAnon.out.includes('no sender'));
    const eAnonDup = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId, FACTORY_API_KEY: '' }, clock });
    assert.equal(await runCli(['receive', anonMsg], eAnonDup.deps), EXIT.OK);
    assert.equal(eAnonDup.fsMutating.length, 0);
    assert.equal(eAnonDup.posts().length, 0);
    assert.ok(eAnonDup.out.some((l) => l.includes('already accepted')));

    // --dry receive writes and sends nothing
    const eDry = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', '--dry', msg], eDry.deps), EXIT.OK);
    assert.equal(eDry.fsMutating.length, 0);
    assert.equal(eDry.posts().length, 0);
    assert.ok(eDry.out.includes('dry: would run receive'));

    // sessions/<own>.json with formatVersion: 3 -> exit 5 byte-identical, 0 writes, 0 POSTs (receive and detach)
    const sessPath = eDry.sessionFile(childId);
    await fsp.mkdir(path.dirname(sessPath), { recursive: true });
    const v3Raw = JSON.stringify({ formatVersion: FORMAT_VERSION + 1, membership: null, ledger: {} });
    await fsp.writeFile(sessPath, v3Raw, 'utf8');
    for (const argv of [['receive', msg], ['detach']]) {
      const eV3 = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
      assert.equal(await runCli(argv, eV3.deps), EXIT.VERSION);
      assert.equal(eV3.fsMutating.length, 0);
      assert.equal(eV3.posts().length, 0);
      assert.equal(await fsp.readFile(sessPath, 'utf8'), v3Raw);
    }

    // Unknown top-level field survives takeover and detach; API key redacted & control chars sanitized
    await fsp.writeFile(sessPath, JSON.stringify({ formatVersion: FORMAT_VERSION, membership: null, ledger: {}, x2: { keep: 42 } }), 'utf8');
    const filePath = path.join(tmp, 'in.txt');
    await fsp.writeFile(filePath, msg.replace(/\n/g, '\r\n'), 'utf8');
    const eFile = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', '--file', filePath], eFile.deps), EXIT.OK);
    const RAW_CTRL = /[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/;
    for (const line of [...eFile.out, ...eFile.err]) {
      assert.equal(line.includes(FAKE_KEY), false);
      assert.equal(RAW_CTRL.test(line), false);
    }
    assert.deepEqual((await eFile.readSession(childId)).x2, { keep: 42 });

    // Stdin ASSIGN then detach preserves ledger and unknown field x2
    const assign = assignBody({ eventId: uid(201), projectId: projId, from: mainId, target: childId, roleId, projectName: 'KeepX2', until: '2026-05-01T12:50:00.000Z' });
    const eStdin = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock, readStdin: async () => assign });
    assert.equal(await runCli(['receive', '-'], eStdin.deps), EXIT.OK);
    assert.deepEqual((await eStdin.readSession(childId)).x2, { keep: 42 });

    const eDet1 = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['detach'], eDet1.deps), EXIT.OK);
    assert.equal(eDet1.posts().length, 0);
    const afterDet = await eDet1.readSession(childId);
    assert.equal(afterDet.membership, null);
    assert.ok(afterDet.ledger[uid(200)]);
    assert.ok(afterDet.ledger[uid(201)]);
    assert.deepEqual(afterDet.x2, { keep: 42 });
  });
});

test('Write order: sessions file is saved before the presentation and before the ACK POST', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), evId = uid(300);
    const msg = buildMessage({ typ: 'MSG', eventId: evId, from: mainId, target: childId, name: 'Main', text: 'ordered' }).body;
    const file = path.join(tmp, STATE_DIR_NAME, 'sessions', `${childId}.json`);
    const savedAck = async () => JSON.parse(await fsp.readFile(file, 'utf8')).ledger[evId].reply;
    const seen = [];
    const e = makeEnv(tmp, {
      routes: okPost(mainId),
      env: { FACTORY_SESSION_ID: childId },
      outHook: (line, out) => { out.push(line); seen.push(['out', fs.readFileSync(file, 'utf8').includes(evId)]); },
      onFetch: async (rec) => { if (rec.method === 'POST') seen.push(['post', (await savedAck()) === rec.body.text]); },
    });
    assert.equal(await runCli(['receive', msg], e.deps), EXIT.OK);
    assert.deepEqual(seen, [['out', true], ['out', true], ['post', true]]);
  });
});

test('F32 / K2b edges: any higher wsr version exits 5; ASSIGN without project, sender or role is not taken over', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), projId = uid(3), roleId = uid(4);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    for (const raw of ['[wsr/2 MSG e=x [nested] more]\n\nbody', '[wsr/3 X', '[wsr/12345678901234567890 X y]']) {
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
      assert.equal(await runCli(['receive', raw], e.deps), EXIT.VERSION);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
    }
    const until = '2026-05-01T12:50:00.000Z';
    for (const [i, part] of [{ projectId: '-' }, { roleId: '-' }, { from: '-' }].entries()) {
      const body = assignBody({ eventId: uid(310 + i), projectId: projId, from: mainId, target: childId, roleId, until, ...part });
      const e = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
      assert.equal(await runCli(['receive', body], e.deps), EXIT.FAIL);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, part.from === '-' ? 0 : 1);
      if (part.from !== '-') assert.match(e.posts()[0].body.text, /reason=UNASSIGNED/);
      await assert.rejects(() => fsp.access(e.sessionFile(childId)));
    }
  });
});

test('V1 / F30: wrong len with intact sha and frame sends NACK(DAMAGED) without saving; intact copy is taken over once', async () => {
  await withTempHome(async (tmp) => {
    const sender = uid(1), own = uid(2), evId = uid(320);
    const text = 'exact length payload';
    const built = buildMessage({ typ: 'MSG', eventId: evId, from: sender, target: own, name: 'Main', text });

    for (const badLen of [1, built.len - 1, built.len + 1]) {
      const damaged = built.body.replace(` len=${built.len} `, ` len=${badLen} `);
      assert.notEqual(damaged, built.body);
      const eBad = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
      assert.equal(await runCli(['receive', damaged], eBad.deps), EXIT.FAIL);
      assert.equal(eBad.fsMutating.length, 0);
      assert.equal(eBad.posts().length, 1);
      assert.equal(eBad.posts()[0].path, `/api/v0/sessions/${sender}/messages`);
      assert.equal(eBad.posts()[0].body.text, buildReply({ typ: 'NACK', ref: evId, from: own, target: sender, reason: 'DAMAGED' }));
      assert.equal(eBad.out.some((l) => l.includes(text)), false);
    }

    const eOk = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
    assert.equal(await runCli(['receive', built.body], eOk.deps), EXIT.OK);
    assert.equal(eOk.out.filter((l) => l === text).length, 1);
    assert.equal(eOk.posts().length, 1);
    assert.equal(eOk.posts()[0].path, `/api/v0/sessions/${sender}/messages`);
    assert.equal(eOk.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: own, target: sender }));
    const sess = await eOk.readSession(own);
    assert.equal(sess.ledger[evId].typ, 'MSG');
  });
});

test('V2 / F33 / F58: duplicate replay resends the stored ledger reply verbatim on normal and post-failure paths', async () => {
  const cases = [
    {
      evId: uid(330),
      text: 'normal replay payload',
      firstRoutes: (sender) => okPost(sender),
      firstExit: EXIT.OK,
      suffix: '\nstored-marker-1',
    },
    {
      evId: uid(331),
      text: 'failed post replay payload',
      firstRoutes: (sender) => ({ [`POST /api/v0/sessions/${sender}/messages`]: { status: 500, json: { error: 'boom' } } }),
      firstExit: EXIT.FAIL,
      suffix: '\nstored-marker-2',
    },
  ];

  for (const c of cases) {
    await withTempHome(async (tmp) => {
      const sender = uid(1), own = uid(2);
      const msg = buildMessage({ typ: 'MSG', eventId: c.evId, from: sender, target: own, name: 'Main', text: c.text }).body;
      const rebuiltAck = buildReply({ typ: 'ACK', ref: c.evId, from: own, target: sender });

      const e1 = makeEnv(tmp, { routes: c.firstRoutes(sender), env: { FACTORY_SESSION_ID: own } });
      assert.equal(await runCli(['receive', msg], e1.deps), c.firstExit);
      assert.equal(e1.out.filter((l) => l === c.text).length, 1);

      // Replace stored reply on disk with a marker that buildReply could never produce.
      const sessPath = e1.sessionFile(own);
      const saved = JSON.parse(await fsp.readFile(sessPath, 'utf8'));
      const marker = `${saved.ledger[c.evId].reply}${c.suffix}`;
      saved.ledger[c.evId].reply = marker;
      await fsp.writeFile(sessPath, JSON.stringify(saved, null, 2), 'utf8');
      const storedOnDisk = JSON.parse(await fsp.readFile(sessPath, 'utf8')).ledger[c.evId].reply;

      const eDup = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
      assert.equal(await runCli(['receive', msg], eDup.deps), EXIT.OK);
      assert.equal(eDup.fsMutating.length, 0);
      assert.equal(eDup.out.some((l) => l.includes(c.text)), false);
      assert.ok(eDup.out.some((l) => l.includes('already accepted')));
      assert.equal(eDup.posts().length, 1);
      assert.equal(eDup.posts()[0].path, `/api/v0/sessions/${sender}/messages`);
      assert.equal(eDup.posts()[0].body.text, storedOnDisk);
      assert.notEqual(eDup.posts()[0].body.text, rebuiltAck);
    });
  }
});

test('V3 / F57: ASSIGN crash around rename keeps membership and ledger atomic in a single write', async () => {
  const mainId = uid(1), childId = uid(2), projId = uid(3), roleId = uid(4);
  const startMs = Date.parse('2026-05-01T12:00:00.000Z');
  const until = new Date(startMs + 50 * MIN).toISOString();

  // a) Crash before rename: nothing committed, retry succeeds once with both membership and ledger
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const evId = uid(340);
    const assign = assignBody({ eventId: evId, projectId: projId, from: mainId, target: childId, roleId, mainHost: 'host-A', until });
    const eCrash = makeEnv(tmp, {
      routes: okPost(mainId),
      env: { FACTORY_SESSION_ID: childId },
      clock,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('sessions')) throw Object.assign(new Error('crash before rename'), { code: 'EIO' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['receive', assign], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.out.length, 0);
    assert.equal(eCrash.posts().length, 0);
    await assert.rejects(() => fsp.access(eCrash.sessionFile(childId)));

    const eRetry = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assign], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.out.filter((l) => l.includes('mainHost=host-A')).length, 1);
    assert.equal(eRetry.posts().length, 1);
    assert.equal(eRetry.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId }));
    const sess = await eRetry.readSession(childId);
    assert.equal(sess.membership.projectId, projId);
    assert.equal(sess.membership.roleId, roleId);
    assert.equal(sess.membership.mainSessionId, mainId);
    assert.equal(sess.membership.mainHost, 'host-A');
    assert.equal(sess.ledger[evId].typ, 'ASSIGN');
  });

  // b) Crash right after the first rename onto sessions: both ledger and membership already on disk
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const evId = uid(341);
    const assign = assignBody({ eventId: evId, projectId: projId, from: mainId, target: childId, roleId, mainHost: 'host-A', until });
    let sessionRenames = 0;
    const eCrash = makeEnv(tmp, {
      routes: okPost(mainId),
      env: { FACTORY_SESSION_ID: childId },
      clock,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('sessions')) {
            sessionRenames += 1;
            if (sessionRenames === 1) await orig(src, dst);
            throw Object.assign(new Error('crash right after first rename'), { code: 'EIO' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['receive', assign], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    assert.equal(sessionRenames, 1);

    const afterCrash = await eCrash.readSession(childId);
    assert.equal(afterCrash.ledger[evId].typ, 'ASSIGN');
    assert.equal(afterCrash.membership.projectId, projId);
    assert.equal(afterCrash.membership.roleId, roleId);
    assert.equal(afterCrash.membership.mainSessionId, mainId);
    assert.equal(afterCrash.membership.mainHost, 'host-A');

    const eRetry = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assign], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.fsMutating.length, 0);
    assert.ok(eRetry.out.some((l) => l.includes('already accepted')));
    assert.equal(eRetry.out.some((l) => l.includes('mainHost=host-A')), false);
    assert.equal(eRetry.posts().length, 1);
    assert.equal(eRetry.posts()[0].body.text, afterCrash.ledger[evId].reply);
    assert.equal(eRetry.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId }));

    const workId = uid(342);
    const work = buildMessage({
      typ: 'WORK', eventId: workId, projectId: projId, from: mainId, target: childId, roleId, name: 'Main', text: 'assigned work',
    }).body;
    const eWork = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', work], eWork.deps), EXIT.OK);
    assert.equal(eWork.out.filter((l) => l === 'assigned work').length, 1);
    assert.equal(eWork.posts().length, 1);
    assert.equal(eWork.posts()[0].body.text, buildReply({ typ: 'ACK', ref: workId, from: childId, target: mainId }));
  });
});

test('L1: message text is framed by header len when transport appends trailing line feeds', async () => {
  const sender = uid(1), own = uid(2);

  // 1. --file with one added LF, then duplicate receive of the same file
  await withTempHome(async (tmp) => {
    const evId = uid(401);
    const text = 'first line\nsecond line';
    const msg = buildMessage({ typ: 'MSG', eventId: evId, from: sender, target: own, name: 'Main', text }).body;
    const filePath = path.join(tmp, 'msg-lf.txt');
    await fsp.writeFile(filePath, `${msg}\n`, 'utf8');
    const expectedAck = buildReply({ typ: 'ACK', ref: evId, from: own, target: sender });

    const e1 = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
    assert.equal(await runCli(['receive', '--file', filePath], e1.deps), EXIT.OK);
    assert.deepEqual(e1.out, [`receive: MSG e=${evId} from "Main"`, 'first line', 'second line']);
    assert.equal(e1.posts().length, 1);
    assert.equal(e1.posts()[0].path, `/api/v0/sessions/${sender}/messages`);
    assert.equal(e1.posts()[0].body.text, expectedAck);
    assert.deepEqual((await e1.readSession(own)).ledger[evId], { typ: 'MSG', reply: expectedAck });

    const e2 = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
    assert.equal(await runCli(['receive', '--file', filePath], e2.deps), EXIT.OK);
    assert.equal(e2.fsMutating.length, 0);
    assert.ok(e2.out.some((l) => l.includes('already accepted')));
    assert.equal(e2.out.some((l) => l.includes('first line') || l.includes('second line')), false);
    assert.equal(e2.posts().length, 1);
    assert.equal(e2.posts()[0].body.text, expectedAck);
  });

  // 2. --file with one added CRLF
  await withTempHome(async (tmp) => {
    const evId = uid(402);
    const text = 'crlf file payload';
    const msg = buildMessage({ typ: 'MSG', eventId: evId, from: sender, target: own, name: 'Main', text }).body;
    const filePath = path.join(tmp, 'msg-crlf.txt');
    await fsp.writeFile(filePath, `${msg}\r\n`, 'utf8');

    const e = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
    assert.equal(await runCli(['receive', '--file', filePath], e.deps), EXIT.OK);
    assert.deepEqual(e.out, [`receive: MSG e=${evId} from "Main"`, text]);
    assert.equal(e.posts().length, 1);
    assert.equal(e.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: own, target: sender }));
    assert.equal((await e.readSession(own)).ledger[evId].typ, 'MSG');
  });

  // 3. stdin and single-argument input with added LF and CRLF
  await withTempHome(async (tmp) => {
    const cases = [
      { mode: 'stdin', eol: '\n', evId: uid(403), text: 'stdin lf payload' },
      { mode: 'stdin', eol: '\r\n', evId: uid(404), text: 'stdin crlf payload' },
      { mode: 'arg', eol: '\n', evId: uid(405), text: 'arg lf payload' },
      { mode: 'arg', eol: '\r\n', evId: uid(406), text: 'arg crlf payload' },
    ];
    for (const c of cases) {
      const msg = buildMessage({ typ: 'MSG', eventId: c.evId, from: sender, target: own, name: 'Main', text: c.text }).body;
      const raw = `${msg}${c.eol}`;
      const expectedAck = buildReply({ typ: 'ACK', ref: c.evId, from: own, target: sender });
      const e = makeEnv(tmp, {
        routes: okPost(sender),
        env: { FACTORY_SESSION_ID: own },
        ...(c.mode === 'stdin' ? { readStdin: async () => raw } : {}),
      });
      const argv = c.mode === 'stdin' ? ['receive', '-'] : ['receive', raw];
      assert.equal(await runCli(argv, e.deps), EXIT.OK);
      assert.deepEqual(e.out, [`receive: MSG e=${c.evId} from "Main"`, c.text]);
      assert.equal(e.posts().length, 1);
      assert.equal(e.posts()[0].body.text, expectedAck);
      assert.equal((await e.readSession(own)).ledger[c.evId].typ, 'MSG');

      if (c.mode === 'arg') {
        const eDup = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
        assert.equal(await runCli(['receive', raw], eDup.deps), EXIT.OK);
        assert.equal(eDup.fsMutating.length, 0);
        assert.ok(eDup.out.some((l) => l.includes('already accepted')));
        assert.equal(eDup.out.some((l) => l.includes(c.text)), false);
      }
    }
  });

  // 4. Text that itself ends with LF, both unchanged and with one transport LF added
  await withTempHome(async (tmp) => {
    const text = 'line one\nline two\n';
    for (const [evId, extra] of [[uid(407), ''], [uid(408), '\n']]) {
      const built = buildMessage({ typ: 'MSG', eventId: evId, from: sender, target: own, name: 'Main', text });
      assert.equal(built.len, Buffer.byteLength(text, 'utf8'));
      const expectedAck = buildReply({ typ: 'ACK', ref: evId, from: own, target: sender });
      const e = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
      assert.equal(await runCli(['receive', `${built.body}${extra}`], e.deps), EXIT.OK);
      assert.deepEqual(e.out, [`receive: MSG e=${evId} from "Main"`, 'line one', 'line two', '']);
      assert.equal(e.posts().length, 1);
      assert.equal(e.posts()[0].body.text, expectedAck);
      assert.deepEqual((await e.readSession(own)).ledger[evId], { typ: 'MSG', reply: expectedAck });
    }
  });

  // 5. Text ending with multi-byte UTF-8 characters plus an added LF
  await withTempHome(async (tmp) => {
    const evId = uid(409);
    const text = 'Grüße aus Köln: äöü';
    const built = buildMessage({ typ: 'MSG', eventId: evId, from: sender, target: own, name: 'Main', text });
    assert.ok(built.len > text.length);
    const filePath = path.join(tmp, 'msg-utf8.txt');
    await fsp.writeFile(filePath, `${built.body}\n`, 'utf8');

    const e = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
    assert.equal(await runCli(['receive', '--file', filePath], e.deps), EXIT.OK);
    assert.deepEqual(e.out, [`receive: MSG e=${evId} from "Main"`, text]);
    assert.equal(e.out.at(-1), text);
    assert.equal(e.posts().length, 1);
    assert.equal(e.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: own, target: sender }));
    assert.equal((await e.readSession(own)).ledger[evId].typ, 'MSG');
  });

  // 6. Still damaged inputs send NACK(DAMAGED) without saving; intact copy with same id is taken over once
  const damagedCases = [
    { evId: uid(410), text: 'extra non-lf', mutate: (body) => `${body}\nX` },
    { evId: uid(411), text: 'trailing space', mutate: (body) => `${body} ` },
    { evId: uid(412), text: 'same length text', mutate: (body) => body.replace('same length text', 'same length texu') },
    { evId: uid(413), text: 'cut payload text', mutate: (body) => body.slice(0, -1) },
  ];
  for (const c of damagedCases) {
    await withTempHome(async (tmp) => {
      const intact = buildMessage({ typ: 'MSG', eventId: c.evId, from: sender, target: own, name: 'Main', text: c.text }).body;
      const bad = c.mutate(intact);
      assert.notEqual(bad, intact);

      const eBad = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
      assert.equal(await runCli(['receive', bad], eBad.deps), EXIT.FAIL);
      assert.equal(eBad.fsMutating.length, 0);
      assert.equal(eBad.posts().length, 1);
      assert.equal(eBad.posts()[0].path, `/api/v0/sessions/${sender}/messages`);
      assert.equal(eBad.posts()[0].body.text, buildReply({ typ: 'NACK', ref: c.evId, from: own, target: sender, reason: 'DAMAGED' }));
      assert.deepEqual(eBad.out, [`receive: NACK(DAMAGED) e=${c.evId}`]);

      const eOk = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
      assert.equal(await runCli(['receive', intact], eOk.deps), EXIT.OK);
      assert.deepEqual(eOk.out, [`receive: MSG e=${c.evId} from "Main"`, c.text]);
      assert.equal(eOk.posts().length, 1);
      assert.equal(eOk.posts()[0].body.text, buildReply({ typ: 'ACK', ref: c.evId, from: own, target: sender }));
      assert.equal((await eOk.readSession(own)).ledger[c.evId].typ, 'MSG');
    });
  }
});

test('L2: several transport line feeds or carriage returns after the frame are cut back to len; other trailing bytes stay DAMAGED; ASSIGN fields survive the cut', async () => {
  const sender = uid(1), own = uid(2);
  // A lone CR is read as LF before the frame check, so it is cut like LF.
  const cases = [
    { mode: 'arg', eol: '\n\n', evId: uid(451), text: 'arg two lf' },
    { mode: 'arg', eol: '\n\n\n', evId: uid(452), text: 'arg three lf' },
    { mode: 'stdin', eol: '\r\n\r\n', evId: uid(453), text: 'stdin two crlf' },
    { mode: 'file', eol: '\n\r\n\n', evId: uid(454), text: 'file mixed line ends' },
    { mode: 'arg', eol: '\n\n', evId: uid(455), text: 'text ends with lf\n' },
    { mode: 'arg', eol: '\r', evId: uid(457), text: 'arg one cr' },
    { mode: 'stdin', eol: '\n\r', evId: uid(458), text: 'stdin lf then cr' },
    { mode: 'file', eol: '\r\r', evId: uid(459), text: 'file two cr' },
  ];
  for (const c of cases) {
    await withTempHome(async (tmp) => {
      const raw = `${buildMessage({ typ: 'MSG', eventId: c.evId, from: sender, target: own, name: 'Main', text: c.text }).body}${c.eol}`;
      const filePath = path.join(tmp, 'msg.txt');
      if (c.mode === 'file') await fsp.writeFile(filePath, raw, 'utf8');
      const e = makeEnv(tmp, {
        routes: okPost(sender),
        env: { FACTORY_SESSION_ID: own },
        ...(c.mode === 'stdin' ? { readStdin: async () => raw } : {}),
      });
      const argv = { arg: ['receive', raw], stdin: ['receive', '-'], file: ['receive', '--file', filePath] }[c.mode];
      assert.equal(await runCli(argv, e.deps), EXIT.OK, `${c.mode} ${JSON.stringify(c.eol)}: ${e.err.join('\n')}`);
      assert.deepEqual(e.out, [`receive: MSG e=${c.evId} from "Main"`, ...c.text.split('\n')]);
      assert.equal(e.posts().length, 1);
      assert.equal(e.posts()[0].body.text, buildReply({ typ: 'ACK', ref: c.evId, from: own, target: sender }));
      assert.equal((await e.readSession(own)).ledger[c.evId].typ, 'MSG');
    });
  }

  for (const [i, tail] of ['\x00', '\t', '\u2028', '\x85', '\r\t'].entries()) {
    await withTempHome(async (tmp) => {
      const evId = uid(480 + i);
      const raw = `${buildMessage({ typ: 'MSG', eventId: evId, from: sender, target: own, name: 'Main', text: 'tail check' }).body}${tail}`;
      const e = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
      assert.equal(await runCli(['receive', raw], e.deps), EXIT.FAIL, JSON.stringify(tail));
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 1);
      assert.equal(e.posts()[0].body.text, buildReply({ typ: 'NACK', ref: evId, from: own, target: sender, reason: 'DAMAGED' }));
      assert.deepEqual(e.out, [`receive: NACK(DAMAGED) e=${evId}`]);
    });
  }

  await withTempHome(async (tmp) => {
    const projId = uid(3), roleId = uid(4), evId = uid(456);
    const projectName = 'Alpha mainHost=comp-fake until=2099-01-01T00:00:00.000Z';
    const body = assignBody({
      eventId: evId, projectId: projId, from: sender, target: own, roleId,
      projectName, mainHost: 'comp-real', until: '2026-05-01T12:50:00.000Z',
    });
    const e = makeEnv(tmp, { routes: okPost(sender), env: { FACTORY_SESSION_ID: own } });
    assert.equal(await runCli(['receive', `${body}\n\n\n`], e.deps), EXIT.OK, e.err.join('\n'));
    assert.equal(e.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: own, target: sender }));
    assert.deepEqual((await e.readSession(own)).membership, {
      projectId: projId, roleId, mainSessionId: sender, mainHost: 'comp-real', projectName,
    });
  });
});

test('F61b: only the first ASSIGN text line carries project, mainHost and until; later lines that look like fields are ignored', async () => {
  const mainId = uid(1), childId = uid(2), projId = uid(3), roleId = uid(4);
  const laterLines = [
    'mainHost=comp-fake until=2099-01-01T00:00:00.000Z',
    'project=Evil mainHost=comp-fake until=2099-01-01T00:00:00.000Z',
  ];
  for (const [i, extra] of laterLines.entries()) {
    const make = (eventId) => assignBody({
      eventId, projectId: projId, from: mainId, target: childId, roleId,
      projectName: 'Alpha', mainHost: 'comp-real', until: '2026-05-01T12:50:00.000Z', extra,
    });

    await withTempHome(async (tmp) => {
      const evId = uid(460 + i);
      const e = makeEnv(tmp, {
        routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock: { t: Date.parse('2026-05-01T12:49:00.000Z') },
      });
      assert.equal(await runCli(['receive', make(evId)], e.deps), EXIT.OK, `${extra}: ${e.err.join('\n')}`);
      assert.equal(e.posts()[0].body.text, buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId }));
      assert.deepEqual((await e.readSession(childId)).membership, {
        projectId: projId, roleId, mainSessionId: mainId, mainHost: 'comp-real', projectName: 'Alpha',
      });
    });

    await withTempHome(async (tmp) => {
      const evId = uid(470 + i);
      const e = makeEnv(tmp, {
        routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock: { t: Date.parse('2026-05-01T12:50:00.000Z') },
      });
      assert.equal(await runCli(['receive', make(evId)], e.deps), EXIT.FAIL, extra);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 1);
      assert.equal(
        e.posts()[0].body.text,
        buildReply({ typ: 'NACK', ref: evId, from: childId, target: mainId, reason: 'UNASSIGNED' }),
      );
    });
  }
});
test('V4: every header the shared builder emits parses back to the same fields', () => {
  const from = uid(1), target = uid(2), projectId = uid(3), roleId = uid(4);
  const msgTypes = ['MSG', 'ASSIGN', 'WORK', 'RELEASE', 'ANSWER', 'CHECK', 'QUESTION'];

  for (const [i, typ] of msgTypes.entries()) {
    const eventId = uid(500 + i * 2);
    const full = buildMessage({ typ, eventId, projectId, from, target, roleId, name: 'Main', text: `payload ${typ}` });
    assert.deepEqual(parseHeader(full.header), {
      version: 1, kind: 'msg', typ, eventId, projectId, from, target, roleId, len: full.len, sha: full.sha,
    });

    const defEventId = uid(501 + i * 2);
    const defaults = buildMessage({ typ, eventId: defEventId, target, text: `default ${typ}` });
    assert.deepEqual(parseHeader(defaults.header), {
      version: 1, kind: 'msg', typ, eventId: defEventId, projectId: '-', from: '-', target, roleId: '-', len: defaults.len, sha: defaults.sha,
    });
  }

  const ref = uid(600);
  const replies = [
    { typ: 'ACK', ref, from, target },
    { typ: 'NACK', ref, from, target, reason: 'DAMAGED' },
    { typ: 'NACK', ref, from, target, reason: 'OCCUPIED', projectName: 'Alpha Project' },
  ];
  for (const r of replies) {
    const firstLine = buildReply(r).split('\n')[0];
    assert.deepEqual(parseHeader(firstLine), { version: 1, kind: 'reply', typ: r.typ, ref: r.ref, from: r.from, target: r.target });
  }

  for (const line of ['[wsr/2 MSG any shape]', '[wsr/2 [nested] trailing', '[wsr/2 X']) {
    assert.deepEqual(parseHeader(line), { version: 2, kind: 'future' });
  }
  assert.deepEqual(parseHeader('[wsr/10 FUTURE'), { version: 10, kind: 'future' });

  const sampleMsg = buildMessage({ typ: 'MSG', eventId: uid(610), projectId, from, target, roleId, text: 'check' });
  const sampleAckHdr = buildReply({ typ: 'ACK', ref, from, target }).split('\n')[0];
  const invalidLines = [
    '',
    'plain foreign line',
    '[wsr/0 MSG e=x]',
    '[wsr/0 ',
    sampleMsg.header.replace(` r=${roleId}`, ''),
    sampleMsg.header.replace(/\]$/, ' x=1]'),
    `[wsr/1 MSG p=${projectId} e=${uid(610)} f=${from} t=${target} r=${roleId} len=${sampleMsg.len} sha=${sampleMsg.sha}]`,
    sampleMsg.header.replace(/sha=[0-9a-f]{16}/, 'sha=0123456789ABCDEF'),
    `${sampleMsg.header} trailing`,
    sampleAckHdr.replace(` t=${target}`, ''),
    sampleAckHdr.replace(/\]$/, ' x=1]'),
    `[wsr/1 ACK ref=${ref} t=${target} f=${from}]`,
    `${sampleAckHdr} trailing`,
  ];
  for (const bad of invalidLines) {
    assert.equal(parseHeader(bad), null, `expected null for: ${bad}`);
  }
});

test('V4: receive.mjs holds no header grammar of its own', async () => {
  const src = await fsp.readFile(new URL('../workstream-router/bin/receive.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('wsr/'), false);
  assert.equal(src.includes('wsr\\/'), false);
  assert.equal(src.includes('function buildReply'), false);
  assert.match(src, /import\s*\{[^}]*\bparseHeader\b[^}]*\}\s*from\s*['"]\.\/delivery\.mjs['"]/);
});

test('SEC-1: UNASSIGNED clears the membership only for a ref of an own outbox event addressed to the main', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), thirdId = uid(2), childId = uid(3), projId = uid(4), roleId = uid(5);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const assign = assignBody({
      eventId: uid(700), projectId: projId, from: mainId, target: childId, roleId,
      projectName: 'Alpha', until: '2026-05-01T12:50:00.000Z',
    });
    const eAssign = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assign], eAssign.deps), EXIT.OK);
    const membershipBefore = (await eAssign.readSession(childId)).membership;
    assert.ok(membershipBefore);

    // a) Ref that names no outbox event
    const unknownRef = uid(701);
    const nackUnknown = buildReply({ typ: 'NACK', ref: unknownRef, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eA = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackUnknown], eA.deps), EXIT.OK);
    assert.ok(eA.out.some((l) => l.includes(`unknown ref=${unknownRef}`)));
    assert.equal(eA.fsMutating.length, 0);
    assert.equal(eA.posts().length, 0);
    assert.deepEqual((await eA.readSession(childId)).membership, membershipBefore);

    // b) Message to a third session, then NACK with f=<main> for that event's ref
    const sendRoutes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: mainId, title: 'Main' },
            { sessionId: thirdId, title: 'Third' },
            { sessionId: childId, title: 'Child' },
          ],
        },
      },
      ...okPost(thirdId),
      ...okPost(mainId),
    };
    const eSendThird = makeEnv(tmp, { routes: sendRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 710 });
    const fThird = path.join(tmp, 'ping-third.txt');
    await fsp.writeFile(fThird, 'ping third\n', 'utf8');
    assert.equal(await runCli(['send', 'Third', '--file', fThird], eSendThird.deps), EXIT.PENDING);
    const thirdEvId = uid(711);
    const thirdEvPath = path.join(eSendThird.stateDir, 'outbox', `${thirdEvId}.json`);
    const thirdEvBefore = await fsp.readFile(thirdEvPath);

    const nackWrongFrom = buildReply({ typ: 'NACK', ref: thirdEvId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eB = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackWrongFrom], eB.deps), EXIT.OK);
    assert.ok(eB.out.some((l) => l.includes(`unknown ref=${thirdEvId}`)));
    assert.equal(eB.fsMutating.length, 0);
    assert.equal(eB.posts().length, 0);
    assert.deepEqual((await eB.readSession(childId)).membership, membershipBefore);
    assert.deepEqual(await fsp.readFile(thirdEvPath), thirdEvBefore);

    // c) Same ref as in b, with f=<third> (the real target)
    const nackThird = buildReply({ typ: 'NACK', ref: thirdEvId, from: thirdId, target: childId, reason: 'UNASSIGNED' });
    const eC = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackThird], eC.deps), EXIT.FAIL);
    assert.equal(eC.posts().length, 0);
    const thirdEvAfter = JSON.parse(await fsp.readFile(thirdEvPath, 'utf8'));
    assert.equal(thirdEvAfter.endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.deepEqual((await eC.readSession(childId)).membership, membershipBefore);

    // d) Project message of the current membership addressed to main, then NACK with f=<main>
    const mainEvId = uid(721);
    const mainEvPath = await writeProjectOutboxEvent(eAssign.stateDir, mainEvId, mainId, projId, roleId, { from: childId });

    const nackMain = buildReply({ typ: 'NACK', ref: mainEvId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eD = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackMain], eD.deps), EXIT.FAIL);
    assert.equal(eD.posts().length, 0);
    assert.match(eD.out.join('\n'), /membership.*removed/i);
    assert.equal((await eD.readSession(childId)).membership, null);
    const mainEvAfter = JSON.parse(await fsp.readFile(mainEvPath, 'utf8'));
    assert.equal(mainEvAfter.endState, 'FAILED(REJECTED:UNASSIGNED)');
  });
});

// Shared ids for the DR-1 cases below
const mainId = uid(1), childId = uid(2), projP = uid(3), projQ = uid(4), roleR1 = uid(5), roleR2 = uid(6);
const startMs = Date.parse('2026-05-01T12:00:00.000Z');
const until = '2026-05-01T12:50:00.000Z';

test('DR-1 a: Replay after a new assignment', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const eA1 = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(800), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eA1.deps), EXIT.OK);

    const evId = uid(801);
    const evPath = await writeProjectOutboxEvent(eA1.stateDir, evId, mainId, projP, roleR1, { from: childId });
    const nackMain = buildReply({ typ: 'NACK', ref: evId, from: mainId, target: childId, reason: 'UNASSIGNED' });

    const eRef1 = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackMain], eRef1.deps), EXIT.FAIL);
    assert.equal(eRef1.posts().length, 0);
    assert.match(eRef1.out.join('\n'), /membership.*removed/i);
    assert.equal((await eRef1.readSession(childId)).membership, null);
    const evAfter1 = JSON.parse(await fsp.readFile(evPath, 'utf8'));
    assert.equal(evAfter1.endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.equal(evAfter1.log.length, 1);

    const eA2 = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(802), projectId: projP, from: mainId, target: childId, roleId: roleR2, projectName: 'Proj P', until,
    })], eA2.deps), EXIT.OK);
    const membershipAfterA2 = (await eA2.readSession(childId)).membership;
    assert.equal(membershipAfterA2.roleId, roleR2);

    const eReplay = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackMain], eReplay.deps), EXIT.FAIL);
    assert.equal(eReplay.posts().length, 0);
    assert.deepEqual((await eReplay.readSession(childId)).membership, membershipAfterA2);
    assert.doesNotMatch(eReplay.out.join('\n'), /membership.*removed/i);
    const evAfter2 = JSON.parse(await fsp.readFile(evPath, 'utf8'));
    assert.equal(evAfter2.log.length, 2);
  });
});

test('DR-1 b: Earlier role, event still open', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const eA1 = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(810), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eA1.deps), EXIT.OK);

    const evId = uid(811);
    const evPath = await writeProjectOutboxEvent(eA1.stateDir, evId, mainId, projP, roleR1, { from: childId });

    const rel = buildMessage({ typ: 'RELEASE', eventId: uid(812), projectId: projP, from: mainId, target: childId, roleId: roleR1, name: 'Main', text: 'done' }).body;
    const eRel = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', rel], eRel.deps), EXIT.OK);
    assert.equal((await eRel.readSession(childId)).membership, null);

    const eA2 = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(813), projectId: projP, from: mainId, target: childId, roleId: roleR2, projectName: 'Proj P', until,
    })], eA2.deps), EXIT.OK);
    const membershipR2 = (await eA2.readSession(childId)).membership;

    const nackOld = buildReply({ typ: 'NACK', ref: evId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eRef = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackOld], eRef.deps), EXIT.FAIL);
    assert.equal(eRef.posts().length, 0);
    assert.equal(JSON.parse(await fsp.readFile(evPath, 'utf8')).endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.deepEqual((await eRef.readSession(childId)).membership, membershipR2);
    assert.doesNotMatch(eRef.out.join('\n'), /membership.*removed/i);
  });
});

test('DR-1 c: Other project with the same role id', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const eA1 = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(820), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eA1.deps), EXIT.OK);

    const evId = uid(821);
    const evPath = await writeProjectOutboxEvent(eA1.stateDir, evId, mainId, projP, roleR1, { from: childId });

    const rel = buildMessage({ typ: 'RELEASE', eventId: uid(822), projectId: projP, from: mainId, target: childId, roleId: roleR1, name: 'Main', text: 'done' }).body;
    const eRel = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', rel], eRel.deps), EXIT.OK);
    assert.equal((await eRel.readSession(childId)).membership, null);

    const eA2 = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(823), projectId: projQ, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj Q', until,
    })], eA2.deps), EXIT.OK);
    const membershipQ = (await eA2.readSession(childId)).membership;

    const nackOld = buildReply({ typ: 'NACK', ref: evId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eRef = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackOld], eRef.deps), EXIT.FAIL);
    assert.equal(eRef.posts().length, 0);
    assert.equal(JSON.parse(await fsp.readFile(evPath, 'utf8')).endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.deepEqual((await eRef.readSession(childId)).membership, membershipQ);
    assert.doesNotMatch(eRef.out.join('\n'), /membership.*removed/i);
  });
});

test('DR-1 d: Free message sent with wsr send', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const eAssign = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(830), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eAssign.deps), EXIT.OK);
    const membershipBefore = (await eAssign.readSession(childId)).membership;

    const sendRoutes = {
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: { workstreams: [{ sessionId: mainId, title: 'Main' }, { sessionId: childId, title: 'Child' }] },
      },
      ...okPost(mainId),
    };
    const eSend = makeEnv(tmp, { routes: sendRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 830 });
    const fPing = path.join(tmp, 'free-ping.txt');
    await fsp.writeFile(fPing, 'free ping\n', 'utf8');
    assert.equal(await runCli(['send', 'Main', '--file', fPing], eSend.deps), EXIT.PENDING);
    const freeEvId = uid(831);
    const freeEvPath = path.join(eSend.stateDir, 'outbox', `${freeEvId}.json`);

    const nackFree = buildReply({ typ: 'NACK', ref: freeEvId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eRef = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackFree], eRef.deps), EXIT.FAIL);
    assert.equal(eRef.posts().length, 0);
    assert.equal(JSON.parse(await fsp.readFile(freeEvPath, 'utf8')).endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.deepEqual((await eRef.readSession(childId)).membership, membershipBefore);
    assert.doesNotMatch(eRef.out.join('\n'), /membership.*removed/i);
  });
});

test('DR-1 e: Already ended event of the current membership', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const eAssign = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(840), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eAssign.deps), EXIT.OK);

    const evId = uid(841);
    const evPath = await writeProjectOutboxEvent(eAssign.stateDir, evId, mainId, projP, roleR1, {
      from: childId, state: 'DONE', endState: 'UNVERIFIABLE',
    });

    const nackEnded = buildReply({ typ: 'NACK', ref: evId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eRef = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackEnded], eRef.deps), EXIT.UNPROVEN);
    assert.equal(eRef.posts().length, 0);
    assert.equal((await eRef.readSession(childId)).membership, null);
    assert.match(eRef.out.join('\n'), /membership.*removed/i);
    const evAfter = JSON.parse(await fsp.readFile(evPath, 'utf8'));
    assert.equal(evAfter.endState, 'UNVERIFIABLE');
    assert.equal(evAfter.log.length, 1);
  });
});

test('DR-1 f: Unreadable stored header (missing header and garbage string)', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs };
    const eAssign = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(850), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eAssign.deps), EXIT.OK);
    const membershipBefore = (await eAssign.readSession(childId)).membership;

    for (const [evId, header] of [[uid(851), undefined], [uid(852), 'garbage']]) {
      const evPath = await writeProjectOutboxEvent(eAssign.stateDir, evId, mainId, projP, roleR1, { from: childId, header });
      if (header === undefined) assert.equal('header' in JSON.parse(await fsp.readFile(evPath, 'utf8')), false);

      const nackBad = buildReply({ typ: 'NACK', ref: evId, from: mainId, target: childId, reason: 'UNASSIGNED' });
      const eRef = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
      assert.equal(await runCli(['receive', nackBad], eRef.deps), EXIT.FAIL);
      assert.equal(eRef.posts().length, 0);
      assert.deepEqual((await eRef.readSession(childId)).membership, membershipBefore);
      assert.doesNotMatch(eRef.out.join('\n'), /membership.*removed/i);
      const evAfter = JSON.parse(await fsp.readFile(evPath, 'utf8'));
      assert.equal(evAfter.endState, 'FAILED(REJECTED:UNASSIGNED)');
      assert.equal(evAfter.log.length, 1);
    }
  });
});

test('DR-1 g: Event of the current project and role addressed to another session, refused by that session', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs }, thirdId = uid(9);
    const eAssign = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(860), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eAssign.deps), EXIT.OK);
    const membershipBefore = (await eAssign.readSession(childId)).membership;

    const evId = uid(861);
    const evPath = await writeProjectOutboxEvent(eAssign.stateDir, evId, thirdId, projP, roleR1, { from: childId, targetName: 'Third' });
    const nackThird = buildReply({ typ: 'NACK', ref: evId, from: thirdId, target: childId, reason: 'UNASSIGNED' });
    const eRef = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackThird], eRef.deps), EXIT.FAIL);
    assert.equal(JSON.parse(await fsp.readFile(evPath, 'utf8')).endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.deepEqual((await eRef.readSession(childId)).membership, membershipBefore);
    assert.doesNotMatch(eRef.out.join('\n'), /membership.*removed/i);
  });
});

test('R3-1: Event of another local session with the same project and role, refused by the main', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: startMs }, otherId = uid(9);
    const eAssign = makeEnv(tmp, { routes: okPost(mainId), env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', assignBody({
      eventId: uid(870), projectId: projP, from: mainId, target: childId, roleId: roleR1, projectName: 'Proj P', until,
    })], eAssign.deps), EXIT.OK);
    const membershipBefore = (await eAssign.readSession(childId)).membership;

    const evId = uid(871);
    const evPath = await writeProjectOutboxEvent(eAssign.stateDir, evId, mainId, projP, roleR1, { from: otherId });
    const nackMain = buildReply({ typ: 'NACK', ref: evId, from: mainId, target: childId, reason: 'UNASSIGNED' });
    const eRef = makeEnv(tmp, { env: { FACTORY_SESSION_ID: childId }, clock });
    assert.equal(await runCli(['receive', nackMain], eRef.deps), EXIT.FAIL);
    assert.equal(JSON.parse(await fsp.readFile(evPath, 'utf8')).endState, 'FAILED(REJECTED:UNASSIGNED)');
    assert.deepEqual((await eRef.readSession(childId)).membership, membershipBefore);
    assert.doesNotMatch(eRef.out.join('\n'), /membership.*removed/i);
  });
});
