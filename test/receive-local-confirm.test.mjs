import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, buildReply, parseHeader } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME, acquireLock } from '../workstream-router/bin/state.mjs';
import {
  fixedPrefixUid as uid, makeFakeFetch,
} from '../test-helpers/session-api.mjs';

const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;
const hasSegment = (p, seg) => String(p).split(/[\\/]/).includes(seg);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeWrappedFs(overrides = {}) {
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = (...args) => {
      if (overrides[name]) return overrides[name]((...a) => fsp[name](...a), ...args);
      return fsp[name](...args);
    };
  }
  return wrapped;
}

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-local-confirm-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function makeEnv(tmp, {
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, onFetch, outHook, lockWaitMs, lockPollMs,
} = {}) {
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [];
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: makeWrappedFs(fsOverrides),
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...env },
    fetch: recFetch.fetch,
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => (outHook ? outHook(l, out) : out.push(l)),
    err: (l) => err.push(l),
    ...(lockWaitMs !== undefined ? { lockWaitMs } : {}),
    ...(lockPollMs !== undefined ? { lockPollMs } : {}),
  };
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  const outboxFile = (id) => path.join(stateDir, 'outbox', `${id}.json`);
  const sessionFile = (id) => path.join(stateDir, 'sessions', `${id}.json`);
  const posts = () => recFetch.calls.filter((c) => c.method === 'POST');
  const ackPosts = () => posts().filter((c) => typeof c.body?.text === 'string' && parseHeader(c.body.text.split('\n')[0])?.typ === 'ACK');
  return {
    deps, out, err, clock: clk, stateDir, outboxFile, sessionFile,
    calls: recFetch.calls, posts, ackPosts,
    readOutbox: async (id) => JSON.parse(await fsp.readFile(outboxFile(id), 'utf8')),
    readSession: async (id) => JSON.parse(await fsp.readFile(sessionFile(id), 'utf8')),
  };
}

const okPost = (id) => ({ [`POST /api/v0/sessions/${id}/messages`]: { status: 200, json: { ok: true } } });

let msgSeq = 0;
async function sendMessage(tmp, {
  senderId, receiverId, text = 'hello local confirm', clock, uuidStart = 100, postRoute, fsOverrides,
}) {
  const msgPath = path.join(tmp, `msg-${++msgSeq}.txt`);
  await fsp.writeFile(msgPath, text, 'utf8');
  const routes = {
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: [
          { sessionId: senderId, title: 'Sender' },
          { sessionId: receiverId, title: 'Receiver' },
        ],
      },
    },
    [`POST /api/v0/sessions/${receiverId}/messages`]: postRoute ?? { status: 200, json: { ok: true } },
  };
  const env = makeEnv(tmp, { routes, env: { FACTORY_SESSION_ID: senderId }, clock, uuidStart, fsOverrides });
  const exit = await runCli(['send', receiverId, '--file', msgPath], env.deps);
  const body = env.posts()[0]?.body?.text;
  assert.ok(typeof body === 'string' && body.length > 0, 'send must post a message body');
  const hdr = parseHeader(body.split('\n')[0]);
  assert.ok(hdr && hdr.kind === 'msg', 'posted message must have a valid header');
  return { exit, env, body, eventId: hdr.eventId, evPath: env.outboxFile(hdr.eventId) };
}

test('shared folder settles MSG to CONFIRMED with no ACK and sender status shows nothing open', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'hello shared', clock });
    assert.equal(sent.exit, EXIT.PENDING);

    const eRecv = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', sent.body], eRecv.deps), EXIT.OK);
    assert.equal(eRecv.ackPosts().length, 0);
    assert.equal(eRecv.posts().length, 0);
    assert.ok(eRecv.out.includes('hello shared'));

    const rec = await eRecv.readOutbox(sent.eventId);
    assert.equal(rec.state, 'DONE');
    assert.equal(rec.endState, 'CONFIRMED');
    assert.equal(rec.log.length, 1);
    assert.equal(rec.log[0].typ, 'ACK');
    assert.equal((await eRecv.readSession(receiverId)).ledger[sent.eventId].typ, 'MSG');

    const eStatus = makeEnv(tmp, { env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
    assert.equal(eStatus.posts().length, 0);
    assert.deepEqual(eStatus.out, ['no open events']);
  });
});

test('separate folders post ACK as today and leave sender record unchanged', async () => {
  await withTempHome(async (senderHome) => {
    await withTempHome(async (receiverHome) => {
      const senderId = uid(1), receiverId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const sent = await sendMessage(senderHome, { senderId, receiverId, text: 'hello separate', clock });
      assert.equal(sent.exit, EXIT.PENDING);
      const beforeBytes = await fsp.readFile(sent.evPath);

      const eRecv = makeEnv(receiverHome, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
      assert.equal(await runCli(['receive', sent.body], eRecv.deps), EXIT.OK);
      assert.equal(eRecv.ackPosts().length, 1);
      assert.equal(eRecv.posts().length, 1);
      assert.equal(eRecv.posts()[0].path, `/api/v0/sessions/${senderId}/messages`);
      assert.equal(eRecv.posts()[0].body.text, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));

      assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
      const rec = await sent.env.readOutbox(sent.eventId);
      assert.equal(rec.state, 'OPEN');
      assert.equal(rec.endState, null);
    });
  });
});

test('receive started while send holds the state lock settles to CONFIRMED and is not overwritten by send', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const recvAtLock = deferred();
    let recvPromise = null;

    const eRecv = makeEnv(tmp, {
      routes: okPost(senderId),
      env: { FACTORY_SESSION_ID: receiverId },
      clock,
      lockPollMs: 10,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (path.basename(String(p)) === 'locks') recvAtLock.resolve();
          return orig(p, ...rest);
        },
      },
    });

    const sent = await sendMessage(tmp, {
      senderId,
      receiverId,
      text: 'during send lock',
      clock,
      postRoute: async (rec) => {
        recvPromise = runCli(['receive', rec.body.text], eRecv.deps);
        recvPromise.then(() => recvAtLock.resolve(), (err) => recvAtLock.reject(err));
        await recvAtLock.promise;
        // Let acquireLock observe the held lock before send writes its post-POST result and releases.
        await new Promise((r) => setTimeout(r, 25));
        return { status: 200, json: { ok: true } };
      },
    });
    const recvExit = await recvPromise;

    assert.equal(sent.exit, EXIT.PENDING);
    assert.equal(recvExit, EXIT.OK);
    assert.equal(eRecv.ackPosts().length, 0);
    assert.equal(eRecv.posts().length, 0);

    const rec = await eRecv.readOutbox(sent.eventId);
    assert.equal(rec.state, 'DONE');
    assert.equal(rec.endState, 'CONFIRMED');
    assert.equal(rec.attempts.length, 1);
    assert.equal(rec.attempts[0].class, 'accepted');
    assert.equal(rec.log.length, 1);
    assert.equal(rec.log[0].typ, 'ACK');
  });
});

test('unclear send result after connection reset settles to CONFIRMED with no later retry on tick or status', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, {
      senderId,
      receiverId,
      text: 'connection reset delivery',
      clock,
      postRoute: () => Object.assign(
        new TypeError('fetch failed'),
        { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) },
      ),
    });
    assert.equal(sent.exit, EXIT.PENDING);
    const recBefore = await sent.env.readOutbox(sent.eventId);
    assert.equal(recBefore.state, 'OPEN');
    assert.equal(recBefore.endState, null);
    assert.equal(recBefore.attempts[0].class, 'unknown');
    assert.equal(recBefore.attempts[0].errno, 'ECONNRESET');

    const eRecv = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', sent.body], eRecv.deps), EXIT.OK);
    assert.equal(eRecv.ackPosts().length, 0);
    assert.equal(eRecv.posts().length, 0);

    const recAfter = await eRecv.readOutbox(sent.eventId);
    assert.equal(recAfter.state, 'DONE');
    assert.equal(recAfter.endState, 'CONFIRMED');

    clock.t += 10 * MIN;
    const eTick10 = makeEnv(tmp, { routes: okPost(receiverId), env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['tick'], eTick10.deps), EXIT.OK);
    assert.equal(eTick10.posts().length, 0);

    const eStatus10 = makeEnv(tmp, { routes: okPost(receiverId), env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['status'], eStatus10.deps), EXIT.OK);
    assert.equal(eStatus10.posts().length, 0);
    assert.deepEqual(eStatus10.out, ['no open events']);

    clock.t += 60 * MIN;
    const eTick70 = makeEnv(tmp, { routes: okPost(receiverId), env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['tick'], eTick70.deps), EXIT.OK);
    assert.equal(eTick70.calls.length, 0);

    const eStatus70 = makeEnv(tmp, { routes: okPost(receiverId), env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['status'], eStatus70.deps), EXIT.OK);
    assert.equal(eStatus70.calls.length, 0);
    assert.deepEqual(eStatus70.out, ['no open events']);
    assert.equal((await eStatus70.readOutbox(sent.eventId)).endState, 'CONFIRMED');
  });
});

test('unwritable sender outbox record falls back to posting ACK without marking CONFIRMED', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'unwritable outbox', clock });
    const beforeBytes = await fsp.readFile(sent.evPath);

    const eRecv = makeEnv(tmp, {
      routes: okPost(senderId),
      env: { FACTORY_SESSION_ID: receiverId },
      clock,
      fsOverrides: {
        open: async (orig, p, flags, ...rest) => {
          if (flags === 'wx' && hasSegment(p, 'outbox')) {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          }
          return orig(p, flags, ...rest);
        },
      },
    });
    assert.equal(await runCli(['receive', sent.body], eRecv.deps), EXIT.OK);
    assert.equal(eRecv.ackPosts().length, 1);
    assert.equal(eRecv.posts().length, 1);
    assert.equal(eRecv.posts()[0].body.text, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));

    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
    const rec = await eRecv.readOutbox(sent.eventId);
    assert.equal(rec.state, 'OPEN');
    assert.equal(rec.endState, null);
  });
});

test('crash while printing first message line after ledger entry then repeat receive posts the ACK that confirms the record', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'first line\nsecond line', clock });

    let outCalls = 0;
    const eCrash = makeEnv(tmp, {
      routes: okPost(senderId),
      env: { FACTORY_SESSION_ID: receiverId },
      clock,
      outHook: (line, out) => {
        outCalls += 1;
        if (outCalls === 2) throw new Error('stdout failed on first message line');
        out.push(line);
      },
    });
    assert.equal(await runCli(['receive', sent.body], eCrash.deps), EXIT.FAIL);
    assert.equal(eCrash.ackPosts().length, 0);
    assert.equal(eCrash.posts().length, 0);
    assert.equal((await eCrash.readSession(receiverId)).ledger[sent.eventId].typ, 'MSG');
    const recMid = await eCrash.readOutbox(sent.eventId);
    assert.equal(recMid.state, 'OPEN');
    assert.equal(recMid.endState, null);
    assert.equal(recMid.log.length, 0);

    const eRepeat = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', sent.body], eRepeat.deps), EXIT.OK);
    assert.ok(eRepeat.out.some((l) => l.includes('already accepted')));
    assert.equal(eRepeat.out.some((l) => l.includes('first line')), false);
    assert.equal(eRepeat.posts().length, 1);
    const ackBody = eRepeat.posts()[0].body.text;
    assert.equal(ackBody, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));
    const recRepeat = await eRepeat.readOutbox(sent.eventId);
    assert.equal(recRepeat.state, 'OPEN');
    assert.equal(recRepeat.endState, null);

    const eSender = makeEnv(tmp, { env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['receive', ackBody], eSender.deps), EXIT.OK);
    const recAfter = await eSender.readOutbox(sent.eventId);
    assert.equal(recAfter.state, 'DONE');
    assert.equal(recAfter.endState, 'CONFIRMED');
    assert.equal(recAfter.log.length, 1);
    assert.equal(recAfter.log[0].typ, 'ACK');
  });
});

test('receive after deadline once sender ended record posts ACK, leaves record untouched, and lets sender log it', async (t) => {
  const cases = [
    {
      name: 'UNVERIFIABLE',
      expectedEndState: 'UNVERIFIABLE',
      historySpec: () => ({ status: 403, json: { error: 'forbidden' } }),
      testRepeat: true,
    },
    {
      name: 'PROVEN_IN_HISTORY',
      expectedEndState: 'PROVEN_IN_HISTORY',
      historySpec: (sentHeader) => ({
        status: 200,
        json: {
          messages: [{ role: 'user', text: `${sentHeader}\n\nbody` }],
          pagination: { hasMore: false },
        },
      }),
      testRepeat: false,
    },
  ];

  for (const c of cases) {
    await t.test(c.name, async () => {
      await withTempHome(async (tmp) => {
        const senderId = uid(1), receiverId = uid(2);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const sent = await sendMessage(tmp, { senderId, receiverId, text: `late receipt ${c.name}`, clock });
        const sentHeader = sent.body.split('\n')[0];

        clock.t += 60 * MIN;
        const eEnd = makeEnv(tmp, {
          routes: { [`GET /api/v0/sessions/${receiverId}/messages`]: c.historySpec(sentHeader) },
          env: { FACTORY_SESSION_ID: senderId },
          clock,
        });
        assert.equal(await runCli(['status'], eEnd.deps), EXIT.UNPROVEN);
        const recEnded = await eEnd.readOutbox(sent.eventId);
        assert.equal(recEnded.state, 'DONE');
        assert.equal(recEnded.endState, c.expectedEndState);
        assert.equal(recEnded.log.length, 0);
        const beforeBytes = await fsp.readFile(sent.evPath);

        clock.t += 5 * MIN;
        let lockCount = 0;
        const eRecv = makeEnv(tmp, {
          routes: okPost(senderId),
          env: { FACTORY_SESSION_ID: receiverId },
          clock,
          fsOverrides: {
            lstat: async (orig, p, ...rest) => {
              if (path.basename(String(p)) === 'locks') lockCount += 1;
              return orig(p, ...rest);
            },
          },
        });
        assert.equal(await runCli(['receive', sent.body], eRecv.deps), EXIT.OK);
        assert.equal(lockCount, 1);
        assert.equal(eRecv.ackPosts().length, 1);
        assert.equal(eRecv.posts().length, 1);
        const ackBody = eRecv.posts()[0].body.text;
        assert.equal(ackBody, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));
        assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
        const recAfterRecv = await eRecv.readOutbox(sent.eventId);
        assert.equal(recAfterRecv.state, 'DONE');
        assert.equal(recAfterRecv.endState, c.expectedEndState);

        const eSenderAck = makeEnv(tmp, { env: { FACTORY_SESSION_ID: senderId }, clock });
        assert.equal(await runCli(['receive', ackBody], eSenderAck.deps), EXIT.UNPROVEN);
        assert.equal(eSenderAck.posts().length, 0);
        const recAfterAck = await eSenderAck.readOutbox(sent.eventId);
        assert.equal(recAfterAck.state, 'DONE');
        assert.equal(recAfterAck.endState, c.expectedEndState);
        assert.equal(recAfterAck.log.length, 1);
        assert.equal(recAfterAck.log[0].typ, 'ACK');
        assert.equal(recAfterAck.log[0].at, new Date(clock.t).toISOString());

        if (c.testRepeat) {
          const afterAckBytes = await fsp.readFile(sent.evPath);
          let repeatLocks = 0;
          const eRepeat = makeEnv(tmp, {
            routes: okPost(senderId),
            env: { FACTORY_SESSION_ID: receiverId },
            clock,
            fsOverrides: {
              lstat: async (orig, p, ...rest) => {
                if (path.basename(String(p)) === 'locks') repeatLocks += 1;
                return orig(p, ...rest);
              },
            },
          });
          assert.equal(await runCli(['receive', sent.body], eRepeat.deps), EXIT.OK);
          assert.equal(repeatLocks, 0);
          assert.ok(eRepeat.out.some((l) => l.includes('already accepted')));
          assert.equal(eRepeat.ackPosts().length, 1);
          assert.equal(eRepeat.posts().length, 1);
          assert.equal(eRepeat.posts()[0].body.text, ackBody);
          assert.deepEqual(await fsp.readFile(sent.evPath), afterAckBytes);
          const recAfterRepeat = await eRepeat.readOutbox(sent.eventId);
          assert.equal(recAfterRepeat.endState, c.expectedEndState);
          assert.equal(recAfterRepeat.log.length, 1);
        }
      });
    });
  }
});

test('damaged message posts NACK as today and leaves sender record unconfirmed', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'intact payload', clock });
    const beforeBytes = await fsp.readFile(sent.evPath);

    const damaged = sent.body.replace(/sha=[0-9a-f]{16}/, 'sha=0000000000000000');
    assert.notEqual(damaged, sent.body);

    const eRecv = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', damaged], eRecv.deps), EXIT.FAIL);
    assert.equal(eRecv.ackPosts().length, 0);
    assert.equal(eRecv.posts().length, 1);
    assert.equal(eRecv.posts()[0].body.text, buildReply({ typ: 'NACK', ref: sent.eventId, from: receiverId, target: senderId, reason: 'DAMAGED' }));

    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
    const rec = await eRecv.readOutbox(sent.eventId);
    assert.equal(rec.state, 'OPEN');
    assert.equal(rec.endState, null);
  });
});

test('mismatched sender record fields post ACK and leave record byte-identical', async (t) => {
  const senderId = uid(1), receiverId = uid(2), otherId = uid(3);
  const cases = [
    {
      name: 'type mismatch',
      mutate: (rec) => ({ ...rec, typ: 'WORK', header: rec.header.replace('[wsr/1 MSG ', '[wsr/1 WORK ') }),
    },
    {
      name: 'target mismatch',
      mutate: (rec) => ({
        ...rec,
        target: { ...rec.target, sessionId: otherId },
        header: rec.header.replace(` t=${receiverId} `, ` t=${otherId} `),
      }),
    },
    {
      name: 'sender mismatch',
      mutate: (rec) => ({ ...rec, header: rec.header.replace(` f=${senderId} `, ` f=${otherId} `) }),
    },
    {
      name: 'length mismatch',
      mutate: (rec) => ({ ...rec, header: rec.header.replace(/ len=(\d+) /, (_, n) => ` len=${Number(n) + 1} `) }),
    },
    {
      name: 'checksum mismatch',
      mutate: (rec) => ({
        ...rec,
        header: rec.header.replace(/ sha=([0-9a-f]{16})\]$/, (_, s) => ` sha=${s === '0'.repeat(16) ? '1'.repeat(16) : '0'.repeat(16)}]`),
      }),
    },
    {
      name: 'event id mismatch',
      mutate: (rec) => ({
        ...rec,
        eventId: otherId,
        header: rec.header.replace(` e=${rec.eventId} `, ` e=${otherId} `),
      }),
    },
    {
      name: 'format version mismatch',
      mutate: (rec) => ({ ...rec, formatVersion: FORMAT_VERSION + 1 }),
      // checkState rejects pre-existing foreign formatVersion with exit 5 before receive runs;
      // edit the record on presentation to test the format-version guard inside receive itself.
      applyOnOut: true,
    },
  ];

  for (const c of cases) {
    await t.test(c.name, async () => {
      await withTempHome(async (tmp) => {
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const sent = await sendMessage(tmp, { senderId, receiverId, text: `payload for ${c.name}`, clock });
        const origRaw = await fsp.readFile(sent.evPath, 'utf8');
        const mutatedRaw = `${JSON.stringify(c.mutate(JSON.parse(origRaw)), null, 2)}\n`;
        assert.notEqual(mutatedRaw, origRaw);

        let beforeBytes = null;
        let edited = false;
        let locksAfterEdit = 0;
        if (!c.applyOnOut) {
          await fsp.writeFile(sent.evPath, mutatedRaw, 'utf8');
          beforeBytes = await fsp.readFile(sent.evPath);
        }

        const eRecv = makeEnv(tmp, {
          routes: okPost(senderId),
          env: { FACTORY_SESSION_ID: receiverId },
          clock,
          ...(c.applyOnOut ? {
            fsOverrides: {
              lstat: async (orig, p, ...rest) => {
                if (edited && path.basename(String(p)) === 'locks') locksAfterEdit += 1;
                return orig(p, ...rest);
              },
            },
            outHook: (line, out) => {
              if (!edited) {
                edited = true;
                fs.writeFileSync(sent.evPath, mutatedRaw, 'utf8');
                beforeBytes = fs.readFileSync(sent.evPath);
              }
              out.push(line);
            },
          } : {}),
        });
        assert.equal(await runCli(['receive', sent.body], eRecv.deps), EXIT.OK);
        if (c.applyOnOut) assert.equal(locksAfterEdit, 0);
        assert.equal(eRecv.ackPosts().length, 1);
        assert.equal(eRecv.posts().length, 1);
        assert.equal(eRecv.posts()[0].body.text, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));
        assert.ok(beforeBytes !== null);
        assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
        const recAfter = JSON.parse((await fsp.readFile(sent.evPath)).toString('utf8'));
        assert.equal(recAfter.state, 'OPEN');
        assert.equal(recAfter.endState, null);
      });
    });
  }
});

test('non-MSG type in shared folder still posts ACK and leaves matching record untouched', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2), projId = uid(3), roleId = uid(4);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'seed record', clock });

    const until = new Date(clock.t + 50 * MIN).toISOString();
    const assign = buildMessage({
      typ: 'ASSIGN',
      eventId: sent.eventId,
      projectId: projId,
      from: senderId,
      target: receiverId,
      roleId,
      name: 'Main',
      text: `project=Alpha mainHost=host-A until=${until}`,
    });
    const orig = await sent.env.readOutbox(sent.eventId);
    await fsp.writeFile(
      sent.evPath,
      `${JSON.stringify({ ...orig, typ: 'ASSIGN', header: assign.header, body: assign.body }, null, 2)}\n`,
      'utf8',
    );
    const beforeBytes = await fsp.readFile(sent.evPath);

    const eRecv = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', assign.body], eRecv.deps), EXIT.OK);
    assert.equal(eRecv.ackPosts().length, 1);
    assert.equal(eRecv.posts().length, 1);
    assert.equal(eRecv.posts()[0].body.text, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));
    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
    const recAfter = await eRecv.readOutbox(sent.eventId);
    assert.equal(recAfter.state, 'OPEN');
    assert.equal(recAfter.endState, null);
  });
});

test('repeated receive whose ledger entry is not MSG posts ACK and leaves record byte-identical', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2), projId = uid(3), roleId = uid(4);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'ledger type check', clock });
    const beforeBytes = await fsp.readFile(sent.evPath);

    const until = new Date(clock.t + 50 * MIN).toISOString();
    const assign = buildMessage({
      typ: 'ASSIGN',
      eventId: sent.eventId,
      projectId: projId,
      from: senderId,
      target: receiverId,
      roleId,
      name: 'Main',
      text: `project=Alpha mainHost=host-A until=${until}`,
    });
    const eAssign = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', assign.body], eAssign.deps), EXIT.OK);
    assert.equal(eAssign.ackPosts().length, 1);
    assert.equal((await eAssign.readSession(receiverId)).ledger[sent.eventId].typ, 'ASSIGN');
    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);

    const eDup = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', sent.body], eDup.deps), EXIT.OK);
    assert.ok(eDup.out.some((l) => l.includes('already accepted')));
    assert.equal(eDup.ackPosts().length, 1);
    assert.equal(eDup.posts().length, 1);
    assert.equal(eDup.posts()[0].body.text, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));
    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
    const recAfter = await eDup.readOutbox(sent.eventId);
    assert.equal(recAfter.state, 'OPEN');
    assert.equal(recAfter.endState, null);
  });
});

test('repeated event ID from another sender sends the stored ACK and confirms nothing', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2), firstSenderId = uid(3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'never accepted', clock });
    const beforeBytes = await fsp.readFile(sent.evPath);

    const first = buildMessage({
      typ: 'MSG', eventId: sent.eventId, from: firstSenderId, target: receiverId, name: 'First', text: 'accepted first',
    }).body;
    const eFirst = makeEnv(tmp, { routes: okPost(firstSenderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', first], eFirst.deps), EXIT.OK);
    assert.equal(eFirst.ackPosts().length, 1);
    const storedAck = eFirst.posts()[0].body.text;
    assert.equal(storedAck, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: firstSenderId }));

    const eDup = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', sent.body], eDup.deps), EXIT.OK);
    assert.equal(eDup.posts().length, 1);
    assert.equal(eDup.posts()[0].path, `/api/v0/sessions/${senderId}/messages`);
    assert.equal(eDup.posts()[0].body.text, storedAck);
    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);

    const eSender = makeEnv(tmp, { env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['receive', storedAck], eSender.deps), EXIT.REJECTED);
    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
  });
});

test('repeat with different text found before the lock sends the stored ACK and confirms nothing', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'second text', clock });
    const beforeBytes = await fsp.readFile(sent.evPath);
    const first = buildMessage({
      typ: 'MSG', eventId: sent.eventId, from: senderId, target: receiverId, name: 'Sender', text: 'first text',
    }).body;
    const storedAck = buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId });

    const eFirst = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', first], eFirst.deps), EXIT.OK);
    assert.ok(eFirst.out.includes('first text'));

    const eDup = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', sent.body], eDup.deps), EXIT.OK);
    assert.equal(eDup.out.includes('second text'), false);
    assert.equal(eDup.posts().length, 1);
    assert.equal(eDup.posts()[0].body.text, storedAck);
    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
  });
});

test('repeat with different text found under the lock sends the stored ACK and confirms nothing', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'second text', clock });
    const beforeBytes = await fsp.readFile(sent.evPath);
    const first = buildMessage({
      typ: 'MSG', eventId: sent.eventId, from: senderId, target: receiverId, name: 'Sender', text: 'first text',
    }).body;
    const storedAck = buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId });

    const secondAtLock = deferred();
    let pSecond = null;
    const eSecond = makeEnv(tmp, {
      routes: okPost(senderId),
      env: { FACTORY_SESSION_ID: receiverId },
      clock,
      lockPollMs: 10,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (path.basename(String(p)) === 'locks') secondAtLock.resolve();
          return orig(p, ...rest);
        },
      },
    });
    const eFirst = makeEnv(tmp, {
      routes: okPost(senderId),
      env: { FACTORY_SESSION_ID: receiverId },
      clock,
      lockPollMs: 10,
      fsOverrides: {
        open: async (orig, p, flags, ...rest) => {
          if (!pSecond && flags === 'wx' && hasSegment(p, 'sessions')) {
            // The ledger is not written yet, so the second receive only finds the repeat under the lock.
            pSecond = runCli(['receive', sent.body], eSecond.deps);
            pSecond.then(() => secondAtLock.resolve(), (err) => secondAtLock.reject(err));
            await secondAtLock.promise;
          }
          return orig(p, flags, ...rest);
        },
      },
    });

    assert.equal(await runCli(['receive', first], eFirst.deps), EXIT.OK);
    assert.equal(await pSecond, EXIT.OK);
    assert.ok(eFirst.out.includes('first text'));
    assert.equal(eSecond.out.includes('second text'), false);
    assert.equal(eSecond.posts().length, 1);
    assert.equal(eSecond.posts()[0].body.text, storedAck);
    assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
  });
});
test('two concurrent receive runs where the repeat found under the lock posts the ACK and the record stays CONFIRMED', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'concurrent receive', clock });

    const r2AtLock = deferred();
    let p2 = null;
    let startedSecond = false;

    const e2 = makeEnv(tmp, {
      routes: okPost(senderId),
      env: { FACTORY_SESSION_ID: receiverId },
      clock,
      lockPollMs: 10,
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (path.basename(String(p)) === 'locks') r2AtLock.resolve();
          return orig(p, ...rest);
        },
      },
    });

    const e1 = makeEnv(tmp, {
      routes: okPost(senderId),
      env: { FACTORY_SESSION_ID: receiverId },
      clock,
      lockPollMs: 10,
      fsOverrides: {
        open: async (orig, p, flags, ...rest) => {
          if (!startedSecond && flags === 'wx' && hasSegment(p, 'sessions')) {
            startedSecond = true;
            // Start the second receive before the ledger file exists so it passes the pre-lock check
            // and only finds the duplicate once it acquires the lock after this write finishes.
            p2 = runCli(['receive', sent.body], e2.deps);
            p2.then(() => r2AtLock.resolve(), (err) => r2AtLock.reject(err));
            await r2AtLock.promise;
          }
          return orig(p, flags, ...rest);
        },
      },
    });

    const exit1 = await runCli(['receive', sent.body], e1.deps);
    const exit2 = await p2;

    assert.equal(exit1, EXIT.OK);
    assert.equal(exit2, EXIT.OK);
    assert.ok(e1.out.includes('concurrent receive'));
    assert.ok(e2.out.some((l) => l.includes('already accepted')));
    assert.equal(e2.out.includes('concurrent receive'), false);
    assert.equal(e1.ackPosts().length, 0);
    assert.equal(e1.posts().length, 0);
    assert.equal(e2.posts().length, 1);
    const ackBody = e2.posts()[0].body.text;
    assert.equal(ackBody, buildReply({ typ: 'ACK', ref: sent.eventId, from: receiverId, target: senderId }));

    const rec = await e1.readOutbox(sent.eventId);
    assert.equal(rec.state, 'DONE');
    assert.equal(rec.endState, 'CONFIRMED');
    assert.equal(rec.log.length, 1);

    const eSender = makeEnv(tmp, { env: { FACTORY_SESSION_ID: senderId }, clock });
    assert.equal(await runCli(['receive', ackBody], eSender.deps), EXIT.OK);
    const recAfter = await eSender.readOutbox(sent.eventId);
    assert.equal(recAfter.endState, 'CONFIRMED');
    assert.equal(recAfter.log.length, 2);
    assert.ok(recAfter.log.every((entry) => entry.typ === 'ACK'));
  });
});

test('non-matching record on repeat path posts ACK without waiting for a held state lock', async () => {
  await withTempHome(async (tmp) => {
    const senderId = uid(1), receiverId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const sent = await sendMessage(tmp, { senderId, receiverId, text: 'mismatch under lock', clock });

    const orig = await sent.env.readOutbox(sent.eventId);
    const edited = { ...orig, header: orig.header.replace(/ len=(\d+) /, (_, n) => ` len=${Number(n) + 1} `) };
    await fsp.writeFile(sent.evPath, `${JSON.stringify(edited, null, 2)}\n`, 'utf8');
    const beforeBytes = await fsp.readFile(sent.evPath);

    const eFirst = makeEnv(tmp, { routes: okPost(senderId), env: { FACTORY_SESSION_ID: receiverId }, clock });
    assert.equal(await runCli(['receive', sent.body], eFirst.deps), EXIT.OK);
    assert.equal(eFirst.ackPosts().length, 1);

    const holder = await acquireLock(eFirst.stateDir, makeEnv(tmp, { clock }).deps);
    try {
      let triedLock = false;
      const eRepeat = makeEnv(tmp, {
        routes: okPost(senderId),
        env: { FACTORY_SESSION_ID: receiverId },
        clock,
        lockWaitMs: 200,
        lockPollMs: 10,
        fsOverrides: {
          lstat: async (origFn, p, ...rest) => {
            if (path.basename(String(p)) === 'locks') triedLock = true;
            return origFn(p, ...rest);
          },
        },
      });
      const exit = await runCli(['receive', sent.body], eRepeat.deps);

      assert.equal(exit, EXIT.OK);
      assert.equal(triedLock, false);
      assert.ok(eRepeat.out.some((l) => l.includes('already accepted')));
      assert.equal(eRepeat.ackPosts().length, 1);
      assert.equal(eRepeat.posts().length, 1);
      assert.deepEqual(await fsp.readFile(sent.evPath), beforeBytes);
      const recAfter = await eRepeat.readOutbox(sent.eventId);
      assert.equal(recAfter.state, 'OPEN');
      assert.equal(recAfter.endState, null);
    } finally {
      await holder.release();
    }
  });
});
