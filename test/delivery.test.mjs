import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ATTEMPT_SPACING_MS,
  DEADLINE_MS,
  MAX_ATTEMPTS,
  MAX_DUE_RETRIES,
  applyReply,
  buildMessage,
  decide,
  exitOf,
  recordReply,
} from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import {
  fixedPrefixUid as uid,
  makeFakeFetch,
} from '../test-helpers/session-api.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';

const FAKE_KEY = 'test-key-not-real';
const MIN = 60 * 1000;

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-del-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function makeEnv(tmp, {
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, onFetch, restOptions, readStdin,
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
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(restOptions ? { restOptions } : {}),
    ...(readStdin ? { readStdin } : {}),
  };
  const outboxDir = path.join(tmp, STATE_DIR_NAME, 'outbox');
  return {
    deps, out, err, clock: clk, outboxDir,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    readEvents: async () => {
      const files = (await fsp.readdir(outboxDir)).filter((f) => f.endsWith('.json')).sort();
      return Promise.all(files.map(async (f) => JSON.parse(await fsp.readFile(path.join(outboxDir, f), 'utf8'))));
    },
  };
}

const wsList = (...items) => ({
  'GET /api/v0/sessions/workstreams/home': { status: 200, json: { workstreams: items } },
});

let msgFileSeq = 0;
async function writeMsg(tmp, text) {
  const p = path.join(tmp, `msg-${++msgFileSeq}.txt`);
  await fsp.writeFile(p, text, 'utf8');
  return p;
}

const HEADER_RE = /^\[wsr\/1 MSG e=[0-9a-f-]{36} p=- f=(?:-|[0-9a-f-]{36}) t=[0-9a-f-]{36} r=- len=\d+ sha=[0-9a-f]{16}\]$/;

test('F45 / V4: CRLF vs LF len/sha, Windows path and umlauts survive byte-identical via --file', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1), ownId = uid(2);
    const winPath = ['C:', 'Users', 'x', 'file.txt'].join('\\');
    const lfText = `Prüfung: ${winPath}\nÄpfel & Öl für Übung`;
    const crlfText = lfText.replace(/\n/g, '\r\n');
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Target' }, { sessionId: ownId, title: 'Östliche Führung' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { ok: true } },
    };

    const crlfPath = await writeMsg(tmp, crlfText);
    const lfPath = await writeMsg(tmp, lfText);

    const e1 = makeEnv(tmp, { routes, env: { FACTORY_SESSION_ID: ownId }, uuidStart: 10 });
    assert.equal(await runCli(['send', 'Target', '--file', crlfPath], e1.deps), EXIT.PENDING);

    const e2 = makeEnv(tmp, { routes, env: { FACTORY_SESSION_ID: ownId }, uuidStart: 20 });
    assert.equal(await runCli(['send', targetId, '--file', lfPath], e2.deps), EXIT.PENDING);

    const body1 = e1.posts()[0].body.text;
    const body2 = e2.posts()[0].body.text;
    const [hdr1, , fromLine1, , ...rest1] = body1.split('\n');
    const [hdr2, , fromLine2, , ...rest2] = body2.split('\n');

    assert.match(hdr1, HEADER_RE);
    assert.match(hdr2, HEADER_RE);
    const lenSha = (h) => h.match(/len=\d+ sha=[0-9a-f]{16}/)[0];
    assert.equal(lenSha(hdr1), 'len=54 sha=558cd70a12f882c6');
    assert.equal(lenSha(hdr2), 'len=54 sha=558cd70a12f882c6');
    assert.equal(lenSha(hdr1), lenSha(hdr2));
    assert.ok(hdr1.includes(`f=${ownId} t=${targetId}`));
    assert.equal(fromLine1, 'From "Östliche Führung" (Workstream-Router)');
    assert.equal(fromLine2, 'From "Östliche Führung" (Workstream-Router)');
    assert.equal(rest1.join('\n'), lfText);
    assert.equal(rest2.join('\n'), lfText);
    assert.ok(body1.includes(winPath));
  });
});

test('A6: save-before-POST writes ATTEMPT on disk before fetch and failing rename exits 6 with 0 POSTs', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    let snapshot = null;
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: async () => {
        const files = (await fsp.readdir(path.join(tmp, STATE_DIR_NAME, 'outbox'))).filter((f) => f.endsWith('.json'));
        assert.equal(files.length, 1);
        snapshot = JSON.parse(await fsp.readFile(path.join(tmp, STATE_DIR_NAME, 'outbox', files[0]), 'utf8'));
        return { status: 200, json: { ok: true } };
      },
    };
    const eOk = makeEnv(tmp, { routes });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'hello')], eOk.deps), EXIT.PENDING);
    assert.equal(snapshot.state, 'ATTEMPT');
    assert.equal(snapshot.attempts.length, 1);
    assert.equal(snapshot.attempts[0].k, 1);
    assert.equal(snapshot.attempts[0].class, null);
    assert.equal(Date.parse(snapshot.deadlineAt) - Date.parse(snapshot.firstAttemptAt), DEADLINE_MS);

    const eFail = makeEnv(tmp, {
      routes,
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'blocked')], eFail.deps), EXIT.NOT_WRITABLE);
    assert.equal(eFail.posts().length, 0);
  });
});

test('F26: /messages 405 and 501 fall back to /droid/execute in same attempt with identical body', async () => {
  for (const code of [405, 501]) {
    await withTempHome(async (tmp) => {
      const targetId = uid(1);
      const routes = {
        ...wsList({ sessionId: targetId, title: 'Alpha' }),
        [`POST /api/v0/sessions/${targetId}/messages`]: { status: code, json: { error: 'method not allowed' } },
        'POST /api/v0/droid/execute': { status: 200, json: { ok: true } },
      };
      const e = makeEnv(tmp, { routes });
      assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'fallback test')], e.deps), EXIT.PENDING);
      const posts = e.posts();
      assert.equal(posts.length, 2);
      assert.equal(posts[0].path, `/api/v0/sessions/${targetId}/messages`);
      assert.equal(posts[1].path, '/api/v0/droid/execute');
      assert.equal(posts[1].body.prompt, posts[0].body.text);
      const [ev] = await e.readEvents();
      assert.equal(ev.attempts.length, 1);
      assert.equal(ev.attempts[0].endpoint, 'execute');
      assert.equal(ev.attempts[0].class, 'accepted');
      assert.equal(ev.body, posts[0].body.text);
    });
  }
});

test('F29: 401 -> FAILED(AUTH), 403 -> NO_ACCESS, exit 1, no API key in output or outbox', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const routes401 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 401, json: { error: `bad key ${FAKE_KEY}` } },
    };
    const e401 = makeEnv(tmp, { routes: routes401 });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'secret check')], e401.deps), EXIT.FAIL);
    assert.match(e401.out.join('\n'), /FAILED\(AUTH\)/);
    assert.equal(e401.out.join('\n').includes(FAKE_KEY), false);
    assert.equal(e401.err.join('\n').includes(FAKE_KEY), false);
    const files = await fsp.readdir(e401.outboxDir);
    for (const f of files) {
      const raw = await fsp.readFile(path.join(e401.outboxDir, f), 'utf8');
      assert.equal(raw.includes(FAKE_KEY), false);
      assert.equal(raw.includes('bad key'), false);
    }

    const routes403 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 403, json: { error: 'forbidden' } },
      'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
    };
    const e403 = makeEnv(tmp, { routes: routes403, uuidStart: 200 });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'forbidden check')], e403.deps), EXIT.FAIL);
    assert.match(e403.out.join('\n'), /FAILED\(NO_ACCESS\)/);
  });
});

test('F23 (+N-E3 default): 404 on both paths at t0, +10min, +20min -> TARGET_GONE; +9min does not retry', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Gone' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 404, json: { error: 'not found' } },
      'POST /api/v0/droid/execute': { status: 404, json: { error: 'not found' } },
    };

    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'ping')], e0.deps), EXIT.PENDING);
    assert.equal(e0.posts().length, 2);

    clock.t += 9 * MIN;
    const e9 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e9.deps), EXIT.OK);
    assert.equal(e9.posts().length, 0);
    assert.equal(e9.fsMutating.length, 0);

    clock.t += 1 * MIN; // t0 + 10m
    const e10 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e10.deps), EXIT.OK);
    assert.equal(e10.posts().length, 2);
    assert.match(e10.out.join('\n'), /attempts 2\/3/);

    clock.t += 10 * MIN; // t0 + 20m
    const e20 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e20.deps), EXIT.FAIL);
    assert.equal(e20.posts().length, 2);
    assert.match(e20.out.join('\n'), /FAILED\(TARGET_GONE\)/);
    const [ev] = await e20.readEvents();
    assert.equal(ev.attempts.length, MAX_ATTEMPTS);
    assert.equal(ev.endState, 'FAILED(TARGET_GONE)');
  });
});

test('F28: ECONNREFUSED three times -> retries -> FAILED(OFFLINE)', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    const routes = () => refused();

    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'offline msg')], e0.deps), EXIT.PENDING);
    assert.equal(e0.posts().length, 1);

    clock.t += 10 * MIN;
    const e10 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e10.deps), EXIT.OK);
    assert.equal(e10.posts().length, 1);

    clock.t += 10 * MIN;
    const e20 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e20.deps), EXIT.FAIL);
    assert.equal(e20.posts().length, 1);
    assert.match(e20.out.join('\n'), /FAILED\(OFFLINE\)/);
    const [ev] = await e20.readEvents();
    assert.equal(ev.attempts.length, 3);
    assert.equal(ev.endState, 'FAILED(OFFLINE)');
  });
});

test('F27: timeout after sending -> no retry at +10/+20min; at +60min history decides', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let postedHeader = '';
    const hangOnPost = {
      ...wsList({ sessionId: targetId, title: 'Slow' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
        postedHeader = rec.body.text.split('\n')[0];
        return new Promise((_, reject) => {
          rec.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      },
    };

    const e0 = makeEnv(tmp, { routes: hangOnPost, clock, restOptions: { timeoutMs: 15 } });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'slow msg')], e0.deps), EXIT.PENDING);
    assert.equal(e0.posts().length, 1);

    for (const delta of [10, 10]) {
      clock.t += delta * MIN;
      const e = makeEnv(tmp, { routes: hangOnPost, clock, restOptions: { timeoutMs: 15 } });
      assert.equal(await runCli(['status'], e.deps), EXIT.OK);
      assert.equal(e.posts().length, 0);
      assert.equal(e.fsMutating.length, 0);
    }

    clock.t += 40 * MIN; // t0 + 60m
    const histRoutes = {
      [`GET /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { messages: [{ role: 'user', text: `${postedHeader}\n\nbody` }], pagination: { hasMore: false } } },
    };
    const e60 = makeEnv(tmp, { routes: histRoutes, clock });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);
    assert.equal(e60.posts().length, 0);
    assert.match(e60.out.join('\n'), /PROVEN_IN_HISTORY/);
  });
});

test('F24: 200 without ACK -> open before deadline, PROVEN_IN_HISTORY at >= 60min; ignores assistant & substring', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let hdr = '';
    const sendRoutes = {
      ...wsList({ sessionId: targetId, title: 'TargetA' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
        hdr = rec.body.text.split('\n')[0];
        return { status: 200, json: { ok: true } };
      },
    };

    const e0 = makeEnv(tmp, { routes: sendRoutes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'delivered')], e0.deps), EXIT.PENDING);

    clock.t += 59 * MIN;
    const e59 = makeEnv(tmp, { routes: sendRoutes, clock });
    assert.equal(await runCli(['status'], e59.deps), EXIT.OK);
    assert.match(e59.out.join('\n'), /expires 2026-05-01T13:00:00\.000Z/);

    // At exact deadline t0+60min: assistant & substring must NOT match, the exact user line must
    clock.t += 1 * MIN;
    const histRoutes = {
      [`GET /api/v0/sessions/${targetId}/messages?role=user&limit=50`]: {
        status: 200,
        json: {
          messages: [
            { role: 'assistant', text: hdr },
            { role: 'user', text: `quoted ${hdr} extra` },
            { role: 'user', content: [{ type: 'text', text: `${hdr}\r\n\r\nhello` }] },
          ],
          pagination: { hasMore: true, nextCursor: 'p2' },
        },
      },
    };
    const e60 = makeEnv(tmp, { routes: histRoutes, clock });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);
    assert.equal(e60.posts().length, 0);
    assert.equal(e60.calls.filter((c) => c.path.endsWith('/messages')).length, 1);
    assert.match(e60.out.join('\n'), /PROVEN_IN_HISTORY \(without processing confirmation\)/);
  });

  // Negative check: only assistant or substring -> UNVERIFIABLE
  await withTempHome(async (tmp) => {
    const targetId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    let hdr = '';
    const e0 = makeEnv(tmp, {
      routes: {
        ...wsList({ sessionId: targetId, title: 'TargetB' }),
        [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => { hdr = rec.body.text.split('\n')[0]; return { status: 200, json: {} }; },
      },
      clock,
    });
    await runCli(['send', targetId, '--file', await writeMsg(tmp, 'check')], e0.deps);
    clock.t += 60 * MIN;
    const e60 = makeEnv(tmp, {
      routes: {
        [`GET /api/v0/sessions/${targetId}/messages`]: {
          status: 200,
          json: { messages: [{ role: 'assistant', text: hdr }, { role: 'user', text: `prefix ${hdr}` }], pagination: { hasMore: false } },
        },
      },
      clock,
    });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);
    assert.match(e60.out.join('\n'), /UNVERIFIABLE/);
  });
});

test('F25 / F59a: 200 without ACK, history 403 -> open, then UNVERIFIABLE exit 4, then no change exit 0 and 0 writes', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'SilentTarget' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: {} },
      [`GET /api/v0/sessions/${targetId}/messages`]: { status: 403, json: { error: 'forbidden' } },
    };

    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'hello')], e0.deps), EXIT.PENDING);

    clock.t += 30 * MIN;
    const e1 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e1.deps), EXIT.OK);
    assert.match(e1.out.join('\n'), /open .* "SilentTarget": attempts 1\/3, expires /);

    clock.t += 30 * MIN;
    const e2 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e2.deps), EXIT.UNPROVEN);
    const unprovenLines = e2.out.filter((l) => l.includes('UNVERIFIABLE'));
    assert.equal(unprovenLines.length, 1);
    assert.ok(unprovenLines[0].includes('"SilentTarget"'));
    assert.equal(e2.posts().length, 0);

    // --json keeps stdout parseable and still reports the finalized event (on stderr)
    const t2 = Date.parse('2026-05-01T12:00:00.000Z');
    const clockJ = { t: t2 };
    await withTempHome(async (tmpJ) => {
      const eJ0 = makeEnv(tmpJ, { routes, clock: clockJ });
      await runCli(['send', targetId, '--file', await writeMsg(tmpJ, 'hello')], eJ0.deps);
      clockJ.t += 60 * MIN;
      const eJ = makeEnv(tmpJ, { routes, clock: clockJ });
      assert.equal(await runCli(['status', '--json'], eJ.deps), EXIT.UNPROVEN);
      assert.deepEqual(JSON.parse(eJ.out.join('\n')), { events: [] });
      assert.equal(eJ.err.filter((l) => l.includes('UNVERIFIABLE') && l.includes('"SilentTarget"')).length, 1);
    });

    clock.t += 5 * MIN;
    const e3 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e3.deps), EXIT.OK);
    assert.equal(e3.posts().length, 0);
    assert.equal(e3.fsMutating.length, 0);
    assert.deepEqual(e3.out, ['no open events']);
  });
});

test('F47: sends to 3 targets with one 404 -> 3 events, +10/+20 TARGET_GONE exit 1, +60 finalize exit 4', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(99), id1 = uid(1), id2 = uid(2), id3 = uid(3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList(
        { sessionId: ownId, title: 'Self' },
        { sessionId: id1, title: 'Worker 1' },
        { sessionId: id2, title: 'Worker 2' },
        { sessionId: id3, title: 'Worker 3' },
      ),
      [`POST /api/v0/sessions/${id1}/messages`]: { status: 200, json: {} },
      [`POST /api/v0/sessions/${id2}/messages`]: { status: 404, json: {} },
      [`POST /api/v0/sessions/${id3}/messages`]: { status: 200, json: {} },
      'POST /api/v0/droid/execute': { status: 404, json: {} },
      [`GET /api/v0/sessions/${id1}/messages`]: { status: 403, json: {} },
      [`GET /api/v0/sessions/${id3}/messages`]: { status: 403, json: {} },
    };

    for (const [idx, tid] of [id1, id2, id3].entries()) {
      const e0 = makeEnv(tmp, { routes, clock, env: { FACTORY_SESSION_ID: ownId }, uuidStart: 100 + idx * 10 });
      assert.equal(await runCli(['send', tid, '--file', await writeMsg(tmp, 'sync now')], e0.deps), EXIT.PENDING);
    }
    assert.equal((await makeEnv(tmp, { routes, clock }).readEvents()).length, 3);

    clock.t += 10 * MIN;
    assert.equal(await runCli(['status'], makeEnv(tmp, { routes, clock, env: { FACTORY_SESSION_ID: ownId } }).deps), EXIT.OK);

    clock.t += 10 * MIN;
    const e20 = makeEnv(tmp, { routes, clock, env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['status'], e20.deps), EXIT.FAIL);
    assert.match(e20.out.join('\n'), /Worker 2.*FAILED\(TARGET_GONE\)/);

    clock.t += 40 * MIN;
    const e60 = makeEnv(tmp, { routes, clock, env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);
    const events = await e60.readEvents();
    assert.equal(events.length, 3);
    for (const ev of events) {
      assert.equal(ev.state, 'DONE');
      assert.ok(ev.endState);
    }
  });
});

test('F73: 11 free targets -> 11 POSTs, follow-up after deadline -> 11 UNVERIFIABLE, 0 POSTs, 11 history reads', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const ws = Array.from({ length: 11 }, (_, i) => ({ sessionId: uid(i + 1), title: `Target-${i + 1}` }));
    const routes = {
      ...wsList(...ws),
      '*': (rec) => (rec.method === 'POST' ? { status: 200, json: {} } : { status: 403, json: {} }),
    };
    let totalPosts = 0;
    for (let i = 0; i < ws.length; i += 1) {
      const e0 = makeEnv(tmp, { routes, clock, uuidStart: 100 + i * 10 });
      assert.equal(await runCli(['send', ws[i].sessionId, '--file', await writeMsg(tmp, 'rollout')], e0.deps), EXIT.PENDING);
      totalPosts += e0.posts().length;
    }
    assert.equal(totalPosts, 11);

    clock.t += 60 * MIN;
    const e60 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);
    assert.equal(e60.posts().length, 0);
    const histGets = e60.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/messages'));
    assert.equal(histGets.length, 11);
    assert.equal(e60.out.filter((l) => l.includes('UNVERIFIABLE')).length, 11);
  });
});

test('Retry cap: 12 events with a due retry -> first call performs 10 retries, next call performs remaining 2', async () => {
  for (const planned of [0, 6, 11]) await withTempHome(async (tmp) => {
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const ws = Array.from({ length: 12 }, (_, i) => ({ sessionId: uid(i + 1), title: `Node-${i + 1}` }));
    const routes = {
      ...wsList(...ws),
      '*': { status: 429, json: { error: 'rate limited' } },
    };
    let totalPosts = 0;
    for (let i = 0; i < ws.length; i += 1) {
      const e0 = makeEnv(tmp, { routes, clock, uuidStart: 100 + i * 10 });
      assert.equal(await runCli(['send', ws[i].sessionId, '--file', await writeMsg(tmp, 'burst')], e0.deps), EXIT.PENDING);
      totalPosts += e0.posts().length;
    }
    assert.equal(totalPosts, 12);

    clock.t += 10 * MIN;
    const e1 = makeEnv(tmp, { routes, clock });
    const events = await e1.readEvents();
    const plannedEvs = events.slice(events.length - planned);
    for (const ev of plannedEvs) {
      await fsp.writeFile(
        path.join(e1.outboxDir, `${ev.eventId}.json`),
        JSON.stringify({ ...ev, state: 'PLANNED', catchUp: true, attempts: [], firstAttemptAt: null, deadlineAt: null }, null, 2) + '\n',
        'utf8',
      );
    }
    assert.equal(await runCli(['status'], e1.deps), EXIT.OK);
    assert.equal(e1.posts().length, MAX_DUE_RETRIES);

    const e2 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e2.deps), EXIT.OK);
    assert.equal(e2.posts().length, 2);
    const expected = [...plannedEvs, ...events.slice(0, events.length - planned)]
      .map((ev) => `/api/v0/sessions/${ev.target.sessionId}/messages`);
    assert.deepEqual([...e1.posts(), ...e2.posts()].map((p) => p.path), expected, `planned=${planned}`);
  });
});

test('F46: send --dry performs 0 POST/PATCH/DELETE and 0 mutating fs calls', async () => {
  await withTempHome(async (tmp) => {
    const id1 = uid(1), id2 = uid(2);
    const routes = wsList({ sessionId: id1, title: 'One' }, { sessionId: id2, title: 'Two' });

    const eSend = makeEnv(tmp, { routes });
    assert.equal(await runCli(['send', 'One', '--file', await writeMsg(tmp, 'secret-body-text'), '--dry'], eSend.deps), EXIT.OK);
    assert.equal(eSend.calls.filter((c) => c.method !== 'GET').length, 0);
    assert.equal(eSend.fsMutating.length, 0);
    assert.match(eSend.out.join('\n'), new RegExp(`dry: would send MSG to "One" \\(${id1}\\) len=16 sha=[0-9a-f]{16}`));
    assert.equal(eSend.out.join('\n').includes('secret-body-text'), false);
  });
});

test('F68a: existing event with due retry is listed in send --dry with 0 writes and 0 POSTs', async () => {
  await withTempHome(async (tmp) => {
    const id1 = uid(1), id2 = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: id1, title: 'One' }, { sessionId: id2, title: 'Two' }),
      [`POST /api/v0/sessions/${id1}/messages`]: { status: 429, json: {} },
    };
    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', 'One', '--file', await writeMsg(tmp, 'first')], e0.deps), EXIT.PENDING);

    clock.t += 10 * MIN;
    const eDry = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', 'Two', '--file', await writeMsg(tmp, 'second'), '--dry'], eDry.deps), EXIT.OK);
    assert.equal(eDry.fsMutating.length, 0);
    assert.equal(eDry.posts().length, 0);
    assert.ok(eDry.out.includes('dry: due events: 1'));
    assert.match(eDry.out.join('\n'), /retry e=.* MSG to "One": attempt 2\/3/);
    assert.match(eDry.out.join('\n'), /dry: would send MSG to "Two"/);
  });
});

test('Exit 5: outbox file with formatVersion 3 causes list and send to exit 5 with 0 writes and 0 POSTs', async () => {
  await withTempHome(async (tmp) => {
    const outbox = path.join(tmp, STATE_DIR_NAME, 'outbox');
    await fsp.mkdir(outbox, { recursive: true });
    await fsp.writeFile(path.join(outbox, `${uid(5)}.json`), JSON.stringify({ formatVersion: FORMAT_VERSION + 1, eventId: uid(5) }), 'utf8');

    const routes = wsList({ sessionId: uid(1), title: 'One' });
    const msgPath = await writeMsg(tmp, 'hello');
    for (const argv of [['list'], ['send', uid(1), '--file', msgPath], ['status']]) {
      const e = makeEnv(tmp, { routes });
      assert.equal(await runCli(argv, e.deps), EXIT.VERSION);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
    }
  });
});

test('F22: recordReply and applyReply preserve endState, handle ACK/NACK variants, and reject invalid reason', async () => {
  await withTempHome(async (tmp) => {
    const t0 = new Date('2026-05-01T12:00:00.000Z');
    const base = { formatVersion: FORMAT_VERSION, eventId: uid(1), state: 'OPEN', endState: null, log: [] };

    const acked = recordReply(base, { typ: 'ACK' }, t0);
    assert.equal(acked.state, 'DONE');
    assert.equal(acked.endState, 'CONFIRMED');
    assert.equal(exitOf(acked), EXIT.OK);

    const damaged = recordReply(base, { typ: 'NACK', reason: 'DAMAGED' }, t0);
    assert.equal(damaged.state, 'OPEN');
    assert.equal(damaged.endState, null);
    assert.equal(damaged.log.length, 1);

    const rejected = recordReply(base, { typ: 'NACK', reason: 'OCCUPIED' }, t0);
    assert.equal(rejected.state, 'DONE');
    assert.equal(rejected.endState, 'FAILED(REJECTED:OCCUPIED)');
    assert.equal(exitOf(rejected), EXIT.FAIL);

    for (const endState of ['FAILED(TARGET_GONE)', 'UNVERIFIABLE']) {
      const fin = { ...base, state: 'DONE', endState };
      const after = recordReply(fin, { typ: 'ACK' }, t0);
      assert.equal(after.endState, endState);
      assert.equal(after.log.length, 1);
      assert.equal(after.log[0].typ, 'ACK');
    }

    assert.throws(() => recordReply(base, { typ: 'NACK', reason: 'bad-lower' }, t0), TypeError);
    assert.throws(() => recordReply(base, { typ: 'NACK' }, t0), TypeError);

    // applyReply writes atomically
    const dir = path.join(tmp, STATE_DIR_NAME);
    const e = makeEnv(tmp);
    await fsp.mkdir(e.outboxDir, { recursive: true });
    await fsp.writeFile(path.join(e.outboxDir, `${uid(1)}.json`), JSON.stringify({ ...base, state: 'DONE', endState: 'UNVERIFIABLE' }), 'utf8');
    const updated = await applyReply(dir, uid(1), { typ: 'ACK' }, e.deps);
    assert.equal(updated.endState, 'UNVERIFIABLE');
    assert.equal(updated.log.length, 1);
  });
});

test('decide() slot policy: retries after unknown, accepted, not_sent, 404, not rejected', () => {
  const t0 = Date.parse('2026-05-01T12:00:00.000Z');
  const mk = (cls, status = null) => ({
    kind: 'slot',
    deadlineAt: new Date(t0 + DEADLINE_MS).toISOString(),
    endState: null,
    attempts: [{ k: 1, at: new Date(t0).toISOString(), class: cls, status }],
  });
  for (const cls of ['unknown', 'accepted', 'not_sent', '404']) {
    assert.equal(decide(mk(cls), t0 + ATTEMPT_SPACING_MS, { kind: 'slot' }).action, 'retry', `slot should retry ${cls}`);
  }
  assert.equal(decide(mk('unknown'), t0 + ATTEMPT_SPACING_MS, { kind: 'free' }).action, 'open');
  assert.equal(decide(mk('rejected', 401), t0 + ATTEMPT_SPACING_MS, { kind: 'slot' }).action, 'finalize');
  assert.equal(decide(mk('rejected', 403), t0 + ATTEMPT_SPACING_MS, { kind: 'slot' }).endState, 'FAILED(NO_ACCESS)');
});

test('Output hygiene: ESC, newline, and API key in workstream title are sanitized/redacted and --json parses', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const dirtyTitle = `Bad\x1b[31mTitle\n${FAKE_KEY}`;
    const routes = {
      ...wsList({ sessionId: targetId, title: dirtyTitle }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: {} },
    };
    const RAW_CTRL = /[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/;

    const eHuman = makeEnv(tmp, { routes });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'hygiene')], eHuman.deps), EXIT.PENDING);
    for (const line of eHuman.out) {
      assert.equal(RAW_CTRL.test(line), false);
      assert.equal(line.includes(FAKE_KEY), false);
    }

    const eJson = makeEnv(tmp, { routes, uuidStart: 300 });
    assert.equal(await runCli(['status', '--json'], eJson.deps), EXIT.OK);
    assert.equal(eJson.out.length, 1);
    assert.equal(RAW_CTRL.test(eJson.out[0]), false);
    assert.equal(eJson.out[0].includes(FAKE_KEY), false);
    const parsed = JSON.parse(eJson.out[0]);
    assert.equal(parsed.events.length, 1);
    assert.equal(parsed.events[0].target.name.includes(FAKE_KEY), false);
    assert.equal(parsed.events[0].attempts, 1);

    const eSendJson = makeEnv(tmp, { routes, uuidStart: 400 });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'hygiene'), '--json'], eSendJson.deps), EXIT.PENDING);
    assert.equal(eSendJson.out.length, 1);
    assert.equal(RAW_CTRL.test(eSendJson.out[0]), false);
    assert.equal(eSendJson.out[0].includes(FAKE_KEY), false);
    assert.equal(JSON.parse(eSendJson.out[0]).events.length, 1);
  });
});

test('Edge cases: mixed 404+offline stays open until deadline -> history, crashed ATTEMPT -> unknown, empty text & bad --file -> exit 2', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    let attempt = 0;
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Flaky' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: () => (++attempt === 2 ? refused() : { status: 404, json: {} }),
      'POST /api/v0/droid/execute': { status: 404, json: {} },
      [`GET /api/v0/sessions/${targetId}/messages`]: { status: 403, json: { error: 'forbidden' } },
    };

    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, '   ')], makeEnv(tmp, { routes, clock }).deps), EXIT.USAGE);
    assert.equal(await runCli(['send', targetId, '--file', path.join(tmp, 'missing.txt')], makeEnv(tmp, { routes, clock }).deps), EXIT.USAGE);
    assert.equal(await runCli(['send', 'Flaky', '--file', await writeMsg(tmp, 'hi')], makeEnv(tmp, { routes: wsList({ sessionId: 'not-a-uuid', title: 'Flaky' }), clock }).deps), EXIT.USAGE);

    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'mix')], makeEnv(tmp, { routes, clock }).deps), EXIT.PENDING);
    clock.t += 10 * MIN;
    assert.equal(await runCli(['status'], makeEnv(tmp, { routes, clock }).deps), EXIT.OK);
    clock.t += 10 * MIN;
    const e20 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e20.deps), EXIT.OK);
    assert.match(e20.out.join('\n'), /attempts 3\/3/);
    const [ev20] = await e20.readEvents();
    assert.equal(ev20.state, 'OPEN');
    assert.equal(ev20.endState, null);
    assert.equal(ev20.attempts.length, 3);
    assert.equal(exitOf(ev20), EXIT.PENDING);

    clock.t += 10 * MIN; // +30m: no 4th attempt
    const e30 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e30.deps), EXIT.OK);
    assert.equal(e30.posts().length, 0);

    clock.t += 30 * MIN; // +60m: history check decides
    const e60 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);
    assert.match(e60.out.join('\n'), /UNVERIFIABLE/);
    assert.equal(e60.posts().length, 0);
    assert.equal(e60.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/messages')).length, 1);

    // Crashed ATTEMPT (class: null) counts as unknown -> no retry at +10min, history at +60min
    const t0 = Date.parse('2026-05-01T12:00:00.000Z');
    const crashed = {
      kind: 'free', state: 'ATTEMPT', endState: null,
      deadlineAt: new Date(t0 + DEADLINE_MS).toISOString(),
      attempts: [{ k: 1, at: new Date(t0).toISOString(), class: null }],
    };
    assert.equal(decide(crashed, t0 + 10 * MIN).action, 'open');
    assert.equal(decide(crashed, t0 + 60 * MIN).action, 'history');
  });
});

test('S04-CRED: due retry without FACTORY_API_KEY exits 1, keeps attempts unchanged, retries when key returns', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes429 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: { error: 'rate limited' } },
    };
    const e0 = makeEnv(tmp, { routes: routes429, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'retry me')], e0.deps), EXIT.PENDING);

    clock.t += 10 * MIN;
    const eNoKey = makeEnv(tmp, { routes: routes429, clock, env: { FACTORY_API_KEY: '' } });
    assert.equal(await runCli(['list'], eNoKey.deps), EXIT.FAIL);
    assert.equal(eNoKey.posts().length, 0);
    assert.match(eNoKey.err.join('\n'), /NO_KEY/);
    const [evMid] = await eNoKey.readEvents();
    assert.equal(evMid.state, 'OPEN');
    assert.deepEqual(evMid.attempts.map((a) => a.class), ['not_sent']);

    clock.t += 10 * MIN; // +20m
    const routes200 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { ok: true } },
    };
    const e20 = makeEnv(tmp, { routes: routes200, clock });
    assert.equal(await runCli(['status'], e20.deps), EXIT.OK);
    assert.equal(e20.posts().length, 1);
    const [evAfter] = await e20.readEvents();
    assert.deepEqual(evAfter.attempts.map((a) => a.class), ['not_sent', 'accepted']);
  });
});

test('S04-FALLBACK: fallback classifies 404/403 only when both paths match and stores fallbackFrom', async () => {
  // /messages 403 + execute 404 -> unknown, no retry for free target, never TARGET_GONE even after 3 attempts
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Mixed' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 403, json: { error: 'forbidden' } },
      'POST /api/v0/droid/execute': { status: 404, json: { error: 'not found' } },
    };
    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'mixed check')], e0.deps), EXIT.PENDING);
    const [ev0] = await e0.readEvents();
    assert.equal(ev0.attempts[0].class, 'unknown');
    assert.equal(ev0.attempts[0].status, 404);
    assert.equal(ev0.attempts[0].fallbackFrom, 403);
    assert.equal(ev0.endState, null);

    // Free target does not retry at +10/+20
    for (const delta of [10, 10]) {
      clock.t += delta * MIN;
      const e = makeEnv(tmp, { routes, clock });
      assert.equal(await runCli(['status'], e.deps), EXIT.OK);
      assert.equal(e.posts().length, 0);
    }
    const [evFree] = await e0.readEvents();
    assert.equal(evFree.attempts.length, 1);
    assert.equal(evFree.endState, null);

    // Even if retried 3 times (slot target), 3x (403 + 404) is never TARGET_GONE
    const evPath = path.join(e0.outboxDir, `${evFree.eventId}.json`);
    await fsp.writeFile(evPath, JSON.stringify({ ...evFree, kind: 'slot' }, null, 2) + '\n', 'utf8');
    clock.t = Date.parse('2026-05-01T12:10:00.000Z');
    assert.equal(await runCli(['status'], makeEnv(tmp, { routes, clock }).deps), EXIT.OK);
    clock.t = Date.parse('2026-05-01T12:20:00.000Z');
    const eSlot3 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], eSlot3.deps), EXIT.OK);
    const [evSlot3] = await eSlot3.readEvents();
    assert.equal(evSlot3.attempts.length, 3);
    assert.deepEqual(evSlot3.attempts.map((a) => a.class), ['unknown', 'unknown', 'unknown']);
    assert.deepEqual(evSlot3.attempts.map((a) => a.fallbackFrom), [403, 403, 403]);
    assert.equal(evSlot3.endState, null);
  });

  // /messages 404 + execute 404 -> class 404 with fallbackFrom 404
  await withTempHome(async (tmp) => {
    const targetId = uid(2);
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Gone' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 404, json: {} },
      'POST /api/v0/droid/execute': { status: 404, json: {} },
    };
    const e = makeEnv(tmp, { routes });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'both 404')], e.deps), EXIT.PENDING);
    const [ev] = await e.readEvents();
    assert.equal(ev.attempts[0].class, '404');
    assert.equal(ev.attempts[0].fallbackFrom, 404);
  });

  // /messages 403 + execute 403 -> FAILED(NO_ACCESS)
  await withTempHome(async (tmp) => {
    const targetId = uid(3);
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Denied' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 403, json: {} },
      'POST /api/v0/droid/execute': { status: 403, json: {} },
    };
    const e = makeEnv(tmp, { routes });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'both 403')], e.deps), EXIT.FAIL);
    assert.match(e.out.join('\n'), /FAILED\(NO_ACCESS\)/);
    const [ev] = await e.readEvents();
    assert.equal(ev.attempts[0].class, 'rejected');
    assert.equal(ev.attempts[0].fallbackFrom, 403);
  });
});

test('S04-VERSION: config.json formatVersion 3 exits 5 with 0 writes and 0 POSTs even when retry is due', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: {} },
    };
    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'version check')], e0.deps), EXIT.PENDING);

    await fsp.writeFile(
      path.join(tmp, STATE_DIR_NAME, 'config.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }),
      'utf8',
    );

    clock.t += 10 * MIN;
    const e10 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e10.deps), EXIT.VERSION);
    assert.equal(e10.fsMutating.length, 0);
    assert.equal(e10.posts().length, 0);
    assert.match(e10.err.join('\n'), /FORMATVERSION/);
    const [ev] = await e10.readEvents();
    assert.equal(ev.attempts.length, 1);
  });
});

test('S04-SEPARATOR: -- allows literal --state-dir target while option --state-dir still exits 7', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const routes = {
      ...wsList({ sessionId: targetId, title: '--state-dir' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { ok: true } },
    };

    const f = await writeMsg(tmp, 'literal target');
    const eLit = makeEnv(tmp, { routes });
    assert.equal(await runCli(['send', '--file', f, '--', '--state-dir'], eLit.deps), EXIT.PENDING);
    assert.equal(eLit.posts().length, 1);
    assert.equal(eLit.posts()[0].body.text.endsWith('\n\nliteral target'), true);

    const eOpt = makeEnv(tmp, { routes });
    assert.equal(await runCli(['send', targetId, '--state-dir', 'x', '--file', f], eOpt.deps), EXIT.REJECTED);
    assert.equal(eOpt.posts().length, 0);
    assert.match(eOpt.err.join('\n'), /WRONG_DIRECTORY/);
  });
});

test('S04-PARTIAL-RESULT: target whose result write fails after the POST is reported', async () => {
  const id1 = uid(1);
  const routes = {
    ...wsList({ sessionId: id1, title: 'Alpha' }),
    [`POST /api/v0/sessions/${id1}/messages`]: { status: 200, json: {} },
  };
  const failOnResultRename = () => {
    let outboxRenames = 0;
    return {
      rename: async (orig, src, dst) => {
        if (String(dst).includes('outbox')) {
          outboxRenames += 1;
          if (outboxRenames === 2) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        }
        return orig(src, dst);
      },
    };
  };

  await withTempHome(async (tmp) => {
    const eText = makeEnv(tmp, { routes, fsOverrides: failOnResultRename() });
    assert.equal(await runCli(['send', id1, '--file', await writeMsg(tmp, 'rollout')], eText.deps), EXIT.NOT_WRITABLE);
    const [alphaEv] = await eText.readEvents();
    assert.equal(alphaEv?.state, 'ATTEMPT');
    assert.deepEqual(eText.posts().map((c) => c.path), [`/api/v0/sessions/${id1}/messages`]);
    assert.ok(eText.out.some((l) => l.includes(alphaEv.eventId) && l.includes('"Alpha"') && l.includes('(result not saved)')));
    assert.match(eText.err.join('\n'), /NOT_WRITABLE/);
  });

  await withTempHome(async (tmp) => {
    const eJson = makeEnv(tmp, { routes, fsOverrides: failOnResultRename() });
    assert.equal(await runCli(['send', id1, '--file', await writeMsg(tmp, 'rollout'), '--json'], eJson.deps), EXIT.NOT_WRITABLE);
    const [alphaEv] = await eJson.readEvents();
    assert.equal(alphaEv?.state, 'ATTEMPT');
    assert.deepEqual(eJson.posts().map((c) => c.path), [`/api/v0/sessions/${id1}/messages`]);
    assert.equal(eJson.out.length, 0);
    assert.ok(eJson.err.some((l) => l.includes(alphaEv.eventId) && l.includes('"Alpha"') && l.includes('(result not saved)')));
    assert.match(eJson.err.join('\n'), /NOT_WRITABLE/);
  });
});

test('V1: single double-404 attempt at +60min runs one history read -> UNVERIFIABLE exit 4; zero attempts -> NOT_SENT', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'GoneOnce' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 404, json: {} },
      'POST /api/v0/droid/execute': { status: 404, json: {} },
      [`GET /api/v0/sessions/${targetId}/messages`]: { status: 403, json: {} },
    };

    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'once')], e0.deps), EXIT.PENDING);

    clock.t += 60 * MIN;
    const e60 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);
    assert.equal(e60.posts().length, 0);
    assert.equal(e60.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/messages')).length, 1);
    assert.match(e60.out.join('\n'), /UNVERIFIABLE/);
    const [ev] = await e60.readEvents();
    assert.equal(ev.endState, 'UNVERIFIABLE');

    const zeroAttempt = {
      kind: 'free', state: 'PLANNED', endState: null,
      deadlineAt: new Date(clock.t).toISOString(),
      attempts: [],
    };
    assert.deepEqual(decide(zeroAttempt, clock.t), { action: 'finalize', endState: 'FAILED(NOT_SENT)' });
  });
});

test('V2: fallback matrix (405+403 unknown, 405+404 x3 never TARGET_GONE, 405+401 AUTH, 405+429/ECONNREFUSED not_sent)', async () => {
  // /messages 405 + execute 403 -> unknown, open, no NO_ACCESS, no retry
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'One' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 405, json: {} },
      'POST /api/v0/droid/execute': { status: 403, json: {} },
    };
    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'check')], e0.deps), EXIT.PENDING);
    assert.equal(e0.out.join('\n').includes('NO_ACCESS'), false);
    const [ev] = await e0.readEvents();
    assert.equal(ev.attempts[0].class, 'unknown');
    assert.equal(ev.attempts[0].fallbackFrom, 405);
    assert.equal(ev.attempts[0].status, 403);
    assert.equal(ev.endState, null);

    clock.t += 10 * MIN;
    const e10 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e10.deps), EXIT.OK);
    assert.equal(e10.posts().length, 0);
  });

  // /messages 405 + execute 404 three times -> never TARGET_GONE
  await withTempHome(async (tmp) => {
    const targetId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Two' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 405, json: {} },
      'POST /api/v0/droid/execute': { status: 404, json: {} },
    };
    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'check')], e0.deps), EXIT.PENDING);
    const [ev0] = await e0.readEvents();
    assert.equal(ev0.attempts[0].class, 'unknown');
    assert.equal(ev0.attempts[0].fallbackFrom, 405);
    await fsp.writeFile(path.join(e0.outboxDir, `${ev0.eventId}.json`), JSON.stringify({ ...ev0, kind: 'slot' }, null, 2) + '\n', 'utf8');

    clock.t += 10 * MIN;
    assert.equal(await runCli(['status'], makeEnv(tmp, { routes, clock }).deps), EXIT.OK);
    clock.t += 10 * MIN;
    const e20 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e20.deps), EXIT.OK);
    const [ev20] = await e20.readEvents();
    assert.equal(ev20.attempts.length, 3);
    assert.deepEqual(ev20.attempts.map((a) => a.class), ['unknown', 'unknown', 'unknown']);
    assert.equal(ev20.endState, null);
  });

  // /messages 405 + execute 401 -> AUTH; 405 + 429 -> not_sent; 405 + ECONNREFUSED -> not_sent
  await withTempHome(async (tmp) => {
    const id1 = uid(3), id2 = uid(4), id3 = uid(5);
    const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    const e401 = makeEnv(tmp, {
      routes: {
        ...wsList({ sessionId: id1, title: 'Auth' }),
        [`POST /api/v0/sessions/${id1}/messages`]: { status: 405, json: {} },
        'POST /api/v0/droid/execute': { status: 401, json: {} },
      },
      uuidStart: 10,
    });
    assert.equal(await runCli(['send', id1, '--file', await writeMsg(tmp, 'a')], e401.deps), EXIT.FAIL);
    assert.match(e401.out.join('\n'), /FAILED\(AUTH\)/);

    const e429 = makeEnv(tmp, {
      routes: {
        ...wsList({ sessionId: id2, title: 'Rate' }),
        [`POST /api/v0/sessions/${id2}/messages`]: { status: 405, json: {} },
        'POST /api/v0/droid/execute': { status: 429, json: {} },
      },
      uuidStart: 20,
    });
    assert.equal(await runCli(['send', id2, '--file', await writeMsg(tmp, 'b')], e429.deps), EXIT.PENDING);

    const eNet = makeEnv(tmp, {
      routes: {
        ...wsList({ sessionId: id3, title: 'Net' }),
        [`POST /api/v0/sessions/${id3}/messages`]: { status: 405, json: {} },
        'POST /api/v0/droid/execute': () => refused(),
      },
      uuidStart: 30,
    });
    assert.equal(await runCli(['send', id3, '--file', await writeMsg(tmp, 'c')], eNet.deps), EXIT.PENDING);

    const evs = await eNet.readEvents();
    const byTarget = Object.fromEntries(evs.map((ev) => [ev.target.sessionId, ev]));
    assert.equal(byTarget[id2].attempts[0].class, 'not_sent');
    assert.equal(byTarget[id2].attempts[0].fallbackFrom, 405);
    assert.equal(byTarget[id3].attempts[0].class, 'not_sent');
    assert.equal(byTarget[id3].attempts[0].fallbackFrom, 405);
    assert.equal(byTarget[id3].attempts[0].errno, 'ECONNREFUSED');
  });
});

test('V3: --dry --json outputs one redacted JSON document with 0 writes and 0 POSTs', async () => {
  await withTempHome(async (tmp) => {
    const id1 = uid(1), id2 = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: id1, title: `Alpha ${FAKE_KEY}` }, { sessionId: id2, title: 'Bravo' }),
      [`POST /api/v0/sessions/${id2}/messages`]: { status: 429, json: {} },
    };
    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', id2, '--file', await writeMsg(tmp, 'first')], e0.deps), EXIT.PENDING);

    clock.t += 10 * MIN;
    const eDry = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', id1, '--file', await writeMsg(tmp, 'hello'), '--dry', '--json'], eDry.deps), EXIT.OK);
    assert.equal(eDry.fsMutating.length, 0);
    assert.equal(eDry.posts().length, 0);
    assert.equal(eDry.out.length, 1);
    assert.equal(eDry.out[0].includes(FAKE_KEY), false);
    const doc = JSON.parse(eDry.out[0]);
    assert.equal(doc.dry, true);
    assert.equal(doc.wouldRun, 'send');
    assert.equal(doc.due.length, 1);
    assert.equal(typeof doc.due[0].id, 'string');
    assert.equal(typeof doc.due[0].summary, 'string');
    assert.equal(doc.wouldSend.length, 1);
    assert.equal(doc.wouldSend[0].sessionId, id1);
    assert.equal(doc.wouldSend[0].name, 'Alpha [REDACTED]');
    assert.equal(doc.wouldSend[0].len, 5);
    assert.match(doc.wouldSend[0].sha, /^[0-9a-f]{16}$/);

    const eList = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['list', '--dry', '--json'], eList.deps), EXIT.OK);
    assert.equal(eList.fsMutating.length, 0);
    assert.equal(eList.posts().length, 0);
    assert.equal(eList.out.length, 1);
    const listDoc = JSON.parse(eList.out[0]);
    assert.equal(listDoc.dry, true);
    assert.equal(listDoc.wouldRun, 'list');
    assert.equal(listDoc.due.length, 1);
    assert.equal('wouldSend' in listDoc, false);
  });
});

test('V5: late ACK via applyReply after CLI TARGET_GONE and UNVERIFIABLE preserves endState and logs ACK', async () => {
  await withTempHome(async (tmp) => {
    const id1 = uid(1), id2 = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: id1, title: 'Gone' }, { sessionId: id2, title: 'Silent' }),
      [`POST /api/v0/sessions/${id1}/messages`]: { status: 404, json: {} },
      'POST /api/v0/droid/execute': { status: 404, json: {} },
      [`POST /api/v0/sessions/${id2}/messages`]: { status: 200, json: {} },
      [`GET /api/v0/sessions/${id2}/messages`]: { status: 403, json: {} },
    };

    assert.equal(await runCli(['send', id1, '--file', await writeMsg(tmp, 'gone msg')], makeEnv(tmp, { routes, clock, uuidStart: 10 }).deps), EXIT.PENDING);
    assert.equal(await runCli(['send', id2, '--file', await writeMsg(tmp, 'silent msg')], makeEnv(tmp, { routes, clock, uuidStart: 20 }).deps), EXIT.PENDING);

    clock.t += 10 * MIN;
    assert.equal(await runCli(['status'], makeEnv(tmp, { routes, clock }).deps), EXIT.OK);
    clock.t += 10 * MIN;
    assert.equal(await runCli(['status'], makeEnv(tmp, { routes, clock }).deps), EXIT.FAIL);
    clock.t += 40 * MIN;
    const e60 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], e60.deps), EXIT.UNPROVEN);

    const before = await e60.readEvents();
    const ev1 = before.find((ev) => ev.target.sessionId === id1);
    const ev2 = before.find((ev) => ev.target.sessionId === id2);
    assert.equal(ev1.endState, 'FAILED(TARGET_GONE)');
    assert.equal(ev2.endState, 'UNVERIFIABLE');

    clock.t += 5 * MIN;
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const eReply = makeEnv(tmp, { routes, clock });
    await applyReply(stateDir, ev1.eventId, { typ: 'ACK' }, eReply.deps);
    await applyReply(stateDir, ev2.eventId, { typ: 'ACK' }, eReply.deps);

    const eAfter = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['status'], eAfter.deps), EXIT.OK);
    assert.equal(eAfter.posts().length, 0);
    assert.equal(eAfter.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/messages')).length, 0);
    assert.deepEqual(eAfter.out, ['no open events']);

    const after = await eAfter.readEvents();
    const ev1After = after.find((ev) => ev.eventId === ev1.eventId);
    const ev2After = after.find((ev) => ev.eventId === ev2.eventId);
    assert.equal(ev1After.endState, 'FAILED(TARGET_GONE)');
    assert.equal(ev1After.log.length, 1);
    assert.equal(ev1After.log[0].typ, 'ACK');
    assert.equal(ev2After.endState, 'UNVERIFIABLE');
    assert.equal(ev2After.log.length, 1);
    assert.equal(ev2After.log[0].typ, 'ACK');
  });
});

test('R2-NOKEY: a call without a key writes nothing to the outbox, even when writes would fail', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes429 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: { error: 'rate limited' } },
    };
    const e0 = makeEnv(tmp, { routes: routes429, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'retry me')], e0.deps), EXIT.PENDING);
    const [evBefore] = await e0.readEvents();
    const evFile = path.join(e0.outboxDir, `${evBefore.eventId}.json`);
    const rawBefore = await fsp.readFile(evFile, 'utf8');

    clock.t += ATTEMPT_SPACING_MS;
    let outboxRenames = 0;
    const eNoKey = makeEnv(tmp, {
      routes: routes429,
      clock,
      env: { FACTORY_API_KEY: '' },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) {
            outboxRenames += 1;
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['list'], eNoKey.deps), EXIT.FAIL);
    assert.equal(outboxRenames, 0);
    assert.equal(
      eNoKey.fsMutating.filter(([, p1, p2]) => String(p1 ?? '').includes('outbox') || String(p2 ?? '').includes('outbox')).length,
      0,
    );
    assert.equal(eNoKey.posts().length, 0);
    assert.match(eNoKey.err.join('\n'), /NO_KEY/);
    assert.equal(await fsp.readFile(evFile, 'utf8'), rawBefore);
    const [evMid] = await eNoKey.readEvents();
    assert.equal(evMid.state, evBefore.state);
    assert.deepEqual(evMid.attempts.map((a) => a.class), ['not_sent']);

    clock.t += ATTEMPT_SPACING_MS;
    const routes200 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { ok: true } },
    };
    const eRetry = makeEnv(tmp, { routes: routes200, clock });
    assert.equal(await runCli(['status'], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.posts().length, 1);
    const [evAfter] = await eRetry.readEvents();
    assert.equal(evAfter.attempts.length, 2);
    assert.deepEqual(evAfter.attempts.map((a) => a.class), ['not_sent', 'accepted']);
  });

  // First send without a key attempts zero outbox writes, leaves no event file, exits 1
  await withTempHome(async (tmp) => {
    const targetId = uid(2);
    let outboxRenames = 0;
    const eSend = makeEnv(tmp, {
      routes: wsList({ sessionId: targetId, title: 'Beta' }),
      env: { FACTORY_API_KEY: '' },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) {
            outboxRenames += 1;
            throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'first without key')], eSend.deps), EXIT.FAIL);
    assert.equal(outboxRenames, 0);
    assert.equal(
      eSend.fsMutating.filter(([, p1, p2]) => String(p1 ?? '').includes('outbox') || String(p2 ?? '').includes('outbox')).length,
      0,
    );
    assert.equal(eSend.posts().length, 0);
    assert.match(eSend.err.join('\n'), /NO_KEY/);
    const files = await fsp.readdir(eSend.outboxDir).catch((e) => (e.code === 'ENOENT' ? [] : Promise.reject(e)));
    assert.equal(files.filter((f) => f.endsWith('.json')).length, 0);
  });
});

test('R2-DUE-RESULT: a due retry whose result write fails is reported as result not saved', async () => {
  const failOnNthOutboxRename = (n) => {
    let outboxRenames = 0;
    return {
      rename: async (orig, src, dst) => {
        if (String(dst).includes('outbox')) {
          outboxRenames += 1;
          if (outboxRenames === n) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        }
        return orig(src, dst);
      },
    };
  };

  for (const jsonMode of [false, true]) {
    await withTempHome(async (tmp) => {
      const targetId = uid(1);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const routes429 = {
        ...wsList({ sessionId: targetId, title: 'Alpha' }),
        [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: { error: 'rate limited' } },
      };
      const e0 = makeEnv(tmp, { routes: routes429, clock });
      assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'retry result fail')], e0.deps), EXIT.PENDING);
      const [ev0] = await e0.readEvents();

      clock.t += ATTEMPT_SPACING_MS;
      const routes200 = {
        ...wsList({ sessionId: targetId, title: 'Alpha' }),
        [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { ok: true } },
      };
      const eFail = makeEnv(tmp, { routes: routes200, clock, fsOverrides: failOnNthOutboxRename(2) });
      const argv = jsonMode ? ['status', '--json'] : ['status'];
      assert.equal(await runCli(argv, eFail.deps), EXIT.NOT_WRITABLE);
      assert.equal(eFail.posts().length, 1);
      const [evAfter] = await eFail.readEvents();
      assert.equal(evAfter.state, 'ATTEMPT');
      assert.match(eFail.err.join('\n'), /NOT_WRITABLE/);
      const lines = jsonMode ? eFail.err : eFail.out;
      if (jsonMode) assert.equal(eFail.out.length, 0);
      assert.ok(lines.some((l) => l.includes(ev0.eventId) && l.includes('"Alpha"') && l.includes('(result not saved)')));
    });
  }

  // Deadline event finished and saved first, then a later due retry's result write fails
  for (const jsonMode of [false, true]) {
    await withTempHome(async (tmp) => {
      const id1 = uid(1), id2 = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const routesInit = {
        ...wsList({ sessionId: id1, title: 'DeadlineTarget' }, { sessionId: id2, title: 'RetryTarget' }),
        [`POST /api/v0/sessions/${id1}/messages`]: { status: 200, json: {} },
        [`POST /api/v0/sessions/${id2}/messages`]: { status: 429, json: {} },
      };
      const e1 = makeEnv(tmp, { routes: routesInit, clock, uuidStart: 10 });
      assert.equal(await runCli(['send', id1, '--file', await writeMsg(tmp, 'expires soon')], e1.deps), EXIT.PENDING);

      clock.t += 50 * MIN;
      const e2 = makeEnv(tmp, { routes: routesInit, clock, uuidStart: 20 });
      assert.equal(await runCli(['send', id2, '--file', await writeMsg(tmp, 'needs retry')], e2.deps), EXIT.PENDING);

      const before = await e2.readEvents();
      const deadlineEv = before.find((ev) => ev.target.sessionId === id1);
      const retryEv = before.find((ev) => ev.target.sessionId === id2);

      clock.t += 10 * MIN; // 13:00: id1 hits deadline, id2 is due for retry
      const routesDue = {
        ...wsList({ sessionId: id1, title: 'DeadlineTarget' }, { sessionId: id2, title: 'RetryTarget' }),
        [`GET /api/v0/sessions/${id1}/messages`]: { status: 403, json: {} },
        [`POST /api/v0/sessions/${id2}/messages`]: { status: 200, json: {} },
      };
      // 1st outbox rename saves deadline endState, 2nd saves retry ATTEMPT, 3rd (retry result) fails
      const eFail = makeEnv(tmp, { routes: routesDue, clock, fsOverrides: failOnNthOutboxRename(3) });
      const argv = jsonMode ? ['status', '--json'] : ['status'];
      assert.equal(await runCli(argv, eFail.deps), EXIT.NOT_WRITABLE);
      assert.equal(eFail.posts().length, 1);
      const after = await eFail.readEvents();
      assert.equal(after.find((ev) => ev.eventId === deadlineEv.eventId)?.endState, 'UNVERIFIABLE');
      assert.equal(after.find((ev) => ev.eventId === retryEv.eventId)?.state, 'ATTEMPT');
      assert.match(eFail.err.join('\n'), /NOT_WRITABLE/);
      const lines = jsonMode ? eFail.err : eFail.out;
      if (jsonMode) assert.equal(eFail.out.length, 0);
      assert.ok(lines.some((l) => l.includes(deadlineEv.eventId) && l.includes('"DeadlineTarget"') && l.includes('UNVERIFIABLE') && !l.includes('(result not saved)')));
      assert.ok(lines.some((l) => l.includes(retryEv.eventId) && l.includes('"RetryTarget"') && l.includes('(result not saved)')));
    });
  }
});

test('R2-NOKEY-DEADLINE: a deadline check without a key ends the event as UNVERIFIABLE', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: {} },
    };
    const e0 = makeEnv(tmp, { routes, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'prove me later')], e0.deps), EXIT.PENDING);
    const [ev0] = await e0.readEvents();
    const evFile = path.join(e0.outboxDir, `${ev0.eventId}.json`);

    clock.t += 61 * MIN;
    let outboxRenames = 0;
    const eNoKey1 = makeEnv(tmp, {
      routes,
      clock,
      env: { FACTORY_API_KEY: '' },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes('outbox')) outboxRenames += 1;
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['status'], eNoKey1.deps), EXIT.UNPROVEN);
    assert.equal(eNoKey1.posts().length, 0);
    assert.equal(outboxRenames, 1);
    const [ev1] = await eNoKey1.readEvents();
    assert.equal(ev1.endState, 'UNVERIFIABLE');
    const reportLines = eNoKey1.out.filter((l) => l.includes('UNVERIFIABLE') && l.includes('"Alpha"'));
    assert.equal(reportLines.length, 1);
    const rawAfterFirst = await fsp.readFile(evFile, 'utf8');

    const eNoKey2 = makeEnv(tmp, { routes, clock, env: { FACTORY_API_KEY: '' } });
    assert.equal(await runCli(['status'], eNoKey2.deps), EXIT.OK);
    assert.equal(eNoKey2.posts().length, 0);
    assert.equal(
      eNoKey2.fsMutating.filter(([, p1, p2]) => String(p1 ?? '').includes('outbox') || String(p2 ?? '').includes('outbox')).length,
      0,
    );
    assert.equal(await fsp.readFile(evFile, 'utf8'), rawAfterFirst);
    assert.equal(eNoKey2.out.some((l) => l.includes('UNVERIFIABLE') || l.includes('"Alpha"')), false);
  });
});

test('R3-BADKEY: a key that cannot be sent as a header leaves a due retry untouched', async () => {
  await withTempHome(async (tmp) => {
    const targetId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const routes429 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: { error: 'rate limited' } },
    };
    const e0 = makeEnv(tmp, { routes: routes429, clock });
    assert.equal(await runCli(['send', targetId, '--file', await writeMsg(tmp, 'retry me')], e0.deps), EXIT.PENDING);
    const [ev0] = await e0.readEvents();
    assert.deepEqual(ev0.attempts.map((a) => a.class), ['not_sent']);
    const evFile = path.join(e0.outboxDir, `${ev0.eventId}.json`);
    const rawBefore = await fsp.readFile(evFile, 'utf8');

    clock.t += ATTEMPT_SPACING_MS;
    for (const badKey of ['test-\nonly-key', 'test-\u0000only-key', 'test-\u2603only-key']) {
      const eBad = makeEnv(tmp, { routes: routes429, clock, env: { FACTORY_API_KEY: badKey } });
      assert.equal(await runCli(['status'], eBad.deps), EXIT.FAIL);
      const errText = eBad.err.join('\n');
      assert.match(errText, /NO_KEY/);
      assert.equal(errText.includes('only-key'), false);
      assert.equal(eBad.calls.length, 0);
      assert.equal(
        eBad.fsMutating.filter(([, p1, p2]) => String(p1 ?? '').includes('outbox') || String(p2 ?? '').includes('outbox')).length,
        0,
      );
      assert.equal(await fsp.readFile(evFile, 'utf8'), rawBefore);
    }

    clock.t += ATTEMPT_SPACING_MS;
    const routes200 = {
      ...wsList({ sessionId: targetId, title: 'Alpha' }),
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: { ok: true } },
    };
    const eRetry = makeEnv(tmp, { routes: routes200, clock });
    assert.equal(await runCli(['status'], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.posts().length, 1);
    const [evAfter] = await eRetry.readEvents();
    assert.deepEqual(evAfter.attempts.map((a) => a.class), ['not_sent', 'accepted']);
  });
});
