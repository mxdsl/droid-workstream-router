import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, buildReply, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { writeHandoffRequest } from './helpers/handoff-request.mjs';
import { makeMutationRecordingFs } from '../test-helpers/recording-fs.mjs';
import '../test-helpers/skip-disk-sync.mjs';

const FAKE_KEY = 'test-key-not-real';
const FAKE_BEARER = 'Bearer secret-token-value-999';
const COMP_A = 'comp-host-alpha';
const COMP_B = 'comp-host-beta';
const MIN = 60 * 1000;
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
const roleUid = (hex8, n = 1) => `${hex8}-0000-4000-8000-${String(n).padStart(12, '0')}`;
// On Windows every text on standard input starts with the check line (send-stdin.test.mjs).
const pipedText = (text) => (process.platform === 'win32' ? `wsr-check: é€漢 \\\\\r\n${text}` : text);
const RAW_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '',
].join('\n');

function makeFakeFetch(routes = {}, onCall) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, headers, body, signal: init.signal };
    calls.push(rec);
    if (onCall) await onCall(rec);
    const key = `${method} ${u.pathname}`;
    const handler = typeof routes === 'function'
      ? routes
      : (routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*']);
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    if (spec instanceof Error) throw spec;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => raw,
      json: async () => JSON.parse(raw),
    };
  };
  return { fetch, calls };
}

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-qr-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function homeEntry(sessionId, overrides = {}) {
  return {
    sessionId,
    title: 'Project Alpha',
    status: 'running',
    access: 'owner',
    needsActionCount: 0,
    preview: 'latest preview',
    createdAt: '2026-05-01T10:00:00.000Z',
    updatedAt: '2026-05-01T11:00:00.000Z',
    ...overrides,
  };
}

function homePage(workstreams, { hasMore = false, nextCursor = null } = {}) {
  return { status: 200, json: { workstreams, pagination: { hasMore, nextCursor } } };
}

function sessionDetail(sessionId, overrides = {}) {
  return {
    status: 200,
    json: { sessionId, title: 'Project Alpha', status: 'running', computerId: COMP_A, ...overrides },
  };
}

function computersList(computers = [{ id: COMP_A, name: 'Host Alpha' }]) {
  return { status: 200, json: { computers } };
}

function standardRoutes(ownId, {
  title = 'Project Alpha', access = 'owner', computerId = COMP_A, computers, extra = {},
} = {}) {
  const compList = computers ?? [{ id: computerId, name: 'Host Alpha' }];
  return {
    'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(ownId, { title, access })]),
    [`GET /api/v0/sessions/${ownId}`]: sessionDetail(ownId, { title, computerId }),
    'GET /api/v0/computers': computersList(compList),
    ...extra,
  };
}

function makeEnv(tmp, {
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, onFetch, readStdin, execFile, sleep, restOptions,
} = {}) {
  const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedFs = {
    stat: async (orig, p, ...r) => (p === defaultProg ? { isFile: () => true } : orig(p, ...r)),
    access: async (orig, p, ...r) => (p === defaultProg ? undefined : orig(p, ...r)),
    ...fsOverrides,
  };
  const recFs = makeMutationRecordingFs(mergedFs);
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [];
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  let seq = uuidStart;
  const fakeExec = execFile ?? (async () => ({ stdout: HELP_MODELS }));
  const fakeSleep = sleep ?? (async (ms) => { clk.t += ms; });
  const hasPath = Object.keys(env).some((k) => (process.platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...(hasPath ? {} : { PATH: defaultBin }), ...env },
    fetch: recFetch.fetch,
    execFile: fakeExec,
    sleep: fakeSleep,
    now: () => new Date(clk.t),
    randomUUID: () => {
      seq += 1;
      return roleUid(seq.toString(16).padStart(8, '0'), seq);
    },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(readStdin ? { readStdin } : {}),
    ...(restOptions ? { restOptions } : {}),
  };
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  return {
    deps, out, err, clock: clk, stateDir,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    deletes: () => recFetch.calls.filter((c) => c.method === 'DELETE'),
  };
}

async function snapshotTree(rootDir) {
  const result = {};
  const walk = async (cur, relBase) => {
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch (e) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        result[rel] = '<dir>';
        await walk(full, rel);
      } else {
        result[rel] = (await fsp.readFile(full)).toString('base64');
      }
    }
  };
  await walk(rootDir, '');
  return result;
}

async function readOnlyProject(stateDir) {
  const pDir = path.join(stateDir, 'projects');
  const files = (await fsp.readdir(pDir)).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 1);
  return JSON.parse(await fsp.readFile(path.join(pDir, files[0]), 'utf8'));
}

async function writeProjectFile(stateDir, proj) {
  const pDir = path.join(stateDir, 'projects');
  await fsp.mkdir(pDir, { recursive: true });
  await fsp.writeFile(path.join(pDir, `${proj.projectId}.json`), JSON.stringify(proj, null, 2) + '\n', 'utf8');
}

async function readSessionFile(stateDir, sessionId) {
  const p = path.join(stateDir, 'sessions', `${sessionId}.json`);
  return JSON.parse(await fsp.readFile(p, 'utf8'));
}

async function readOutboxEvent(stateDir, eventId) {
  return JSON.parse(await fsp.readFile(path.join(stateDir, 'outbox', `${eventId}.json`), 'utf8'));
}

async function setupActiveProject(tmp, mainId, {
  title = 'Project Alpha', computerId = COMP_A, clock, uuidStart = 100,
} = {}) {
  const e = makeEnv(tmp, {
    routes: standardRoutes(mainId, { title, computerId }),
    env: { FACTORY_SESSION_ID: mainId },
    clock,
    uuidStart,
  });
  assert.equal(await runCli(['start'], e.deps), EXIT.OK);
  const proj = await readOnlyProject(e.stateDir);
  return { stateDir: e.stateDir, proj };
}

async function attachChildViaAssign({
  mainHome, childHome, mainId, childId, childTitle, clock, uuidStart = 200, workText = 'Do task.',
}) {
  const wf = path.join(mainHome, `task-${childId}.txt`);
  await fsp.writeFile(wf, workText, 'utf8');
  const sent = [];
  const eAdd = makeEnv(mainHome, {
    clock, uuidStart, env: { FACTORY_SESSION_ID: mainId },
    routes: {
      'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: childTitle })]),
      [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: childTitle, computerId: COMP_B }),
      [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
        sent.push(rec.body.text);
        return { status: 200, json: { ok: true } };
      },
    },
  });
  assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);
  assert.equal(sent.length, 1);

  const replies = [];
  const eChild = makeEnv(childHome, {
    clock, env: { FACTORY_SESSION_ID: childId },
    routes: {
      [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
        replies.push(rec.body.text);
        return { status: 200, json: { ok: true } };
      },
    },
  });
  assert.equal(await runCli(['receive', sent[0]], eChild.deps), EXIT.OK);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /^\[wsr\/1 ACK /);

  const eMainAck = makeEnv(mainHome, { clock, uuidStart: uuidStart + 50, env: { FACTORY_SESSION_ID: mainId } });
  assert.equal(await runCli(['receive', replies[0]], eMainAck.deps), EXIT.OK);
  const proj = await readOnlyProject(path.join(mainHome, STATE_DIR_NAME));
  const seat = proj.slots.find((s) => s.sessionId === childId);
  assert.equal(seat.state, 'ACTIVE');
  // Deliver the planned WORK so later status calls do not send unrelated WORK POSTs
  const eWork = makeEnv(mainHome, {
    clock, env: { FACTORY_SESSION_ID: mainId },
    routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } },
  });
  assert.equal(await runCli(['status'], eWork.deps), EXIT.OK);
  const workEv = (await readOnlyProject(path.join(mainHome, STATE_DIR_NAME)))
    .slots.find((s) => s.sessionId === childId).events.find((ev) => ev.typ === 'WORK');
  const workAck = buildReply({ typ: 'ACK', ref: workEv.eventId, from: childId, target: mainId });
  const eWorkAck = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
  assert.equal(await runCli(['receive', workAck], eWorkAck.deps), EXIT.OK);
  return { seat, proj: await readOnlyProject(path.join(mainHome, STATE_DIR_NAME)) };
}

function makeAssignEvent(proj, { eventId, roleId, sessionId, name, at, deadlineAt, attempts, state = 'OPEN', endState = null }) {
  const until = new Date(Date.parse(at) + 50 * MIN).toISOString();
  const msg = buildMessage({
    typ: 'ASSIGN', eventId, projectId: proj.projectId, from: proj.main.sessionId,
    target: sessionId, roleId, name: proj.name, text: `project=${proj.name} mainHost=${proj.stateHost} until=${until}`,
  });
  return {
    eventId, typ: 'ASSIGN', kind: 'slot', target: { sessionId, name },
    header: msg.header, body: msg.body, createdAt: at, firstAttemptAt: at,
    deadlineAt: deadlineAt === undefined ? new Date(Date.parse(at) + 60 * MIN).toISOString() : deadlineAt,
    attempts: attempts ?? [{ k: 1, at, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state, endState, log: [],
  };
}

const lockExists = (stateDir) => fsp.lstat(path.join(stateDir, 'locks', 'state')).then(() => true, () => false);
const okPost = (id) => ({ [`POST /api/v0/sessions/${id}/messages`]: { status: 200, json: { ok: true } } });

// ---------------------------------------------------------------------------
// 1. Producer -> consumer roundtrip: two children question -> ACK -> questions -> answer -> ACK
// ---------------------------------------------------------------------------
test('questions and answers roundtrip across two children with identical text', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childAHome) => {
      await withTempHome(async (childBHome) => {
        const mainId = uid(1), childA = uid(2), childB = uid(3);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const { stateDir: mainState } = await setupActiveProject(mainHome, mainId, { clock });

        const { seat: seatA } = await attachChildViaAssign({
          mainHome, childHome: childAHome, mainId, childId: childA, childTitle: 'Worker Alpha', clock, uuidStart: 200,
        });
        const { seat: seatB } = await attachChildViaAssign({
          mainHome, childHome: childBHome, mainId, childId: childB, childTitle: 'Worker Beta', clock, uuidStart: 300,
        });

        // Empty questions listing before any question arrives
        const eEmpty = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(['questions'], eEmpty.deps), EXIT.OK);
        assert.deepEqual(eEmpty.out, ['questions: none']);
        assert.equal(eEmpty.fsMutating.length, 0);

        // Both children send the same question text
        const qBodies = [];
        for (const [home, cid, uStart] of [[childAHome, childA, 400], [childBHome, childB, 450]]) {
          clock.t += 1000;
          const eQ = makeEnv(home, {
            clock, uuidStart: uStart, env: { FACTORY_SESSION_ID: cid },
            routes: {
              [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
                qBodies.push({ cid, home, text: rec.body.text });
                return { status: 200, json: { ok: true } };
              },
            },
          });
          assert.equal(await runCli(['question', 'same text\nline two'], eQ.deps), EXIT.PENDING);
          assert.equal(eQ.posts().length, 1);
          assert.match(eQ.out[0], /QUESTION to "Project Alpha": open until /);
        }
        assert.equal(qBodies.length, 2);

        // Main receives both QUESTION messages -> 2 separate entries, 1 ACK each
        const acks = [];
        for (const [idx, item] of qBodies.entries()) {
          clock.t += 1000;
          const eRcv = makeEnv(mainHome, {
            clock, uuidStart: 500 + idx * 10, env: { FACTORY_SESSION_ID: mainId },
            routes: {
              [`POST /api/v0/sessions/${item.cid}/messages`]: (rec) => {
                acks.push({ cid: item.cid, home: item.home, ack: rec.body.text });
                return { status: 200, json: { ok: true } };
              },
            },
          });
          assert.equal(await runCli(['receive', item.text], eRcv.deps), EXIT.OK);
          assert.equal(eRcv.posts().length, 1);
          assert.match(eRcv.out[0], /^receive: QUESTION e=/);
          assert.equal(eRcv.out[1], 'same text');
          assert.equal(eRcv.out[2], 'line two');
        }
        assert.equal(acks.length, 2);

        const projAfterQ = await readOnlyProject(mainState);
        assert.equal(projAfterQ.questions.length, 2);
        assert.notEqual(projAfterQ.questions[0].questionId, projAfterQ.questions[1].questionId);
        assert.equal(projAfterQ.questions[0].childName, 'Worker Alpha');
        assert.equal(projAfterQ.questions[1].childName, 'Worker Beta');
        assert.equal(projAfterQ.questions[0].answer, null);
        assert.equal(projAfterQ.questions[1].answer, null);

        // Each child receives its ACK -> outbox event CONFIRMED
        for (const [idx, item] of acks.entries()) {
          const eChildAck = makeEnv(item.home, { clock, env: { FACTORY_SESSION_ID: item.cid } });
          assert.equal(await runCli(['receive', item.ack], eChildAck.deps), EXIT.OK);
          assert.match(eChildAck.out[0], /CONFIRMED/);
          const outEv = await readOutboxEvent(path.join(item.home, STATE_DIR_NAME), projAfterQ.questions[idx].eventId);
          assert.equal(outEv.endState, 'CONFIRMED');
        }

        // wsr questions shows both in text and --json (read-only)
        const eList = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(['questions'], eList.deps), EXIT.OK);
        assert.equal(eList.fsMutating.length, 0);
        const [q0, q1] = projAfterQ.questions;
        assert.deepEqual(eList.out, [
          `question ${q0.questionId} e=${q0.eventId} seat=${seatA.roleId.slice(0, 8)} OPEN name="Worker Alpha"`,
          '  same text',
          '  line two',
          `question ${q1.questionId} e=${q1.eventId} seat=${seatB.roleId.slice(0, 8)} OPEN name="Worker Beta"`,
          '  same text',
          '  line two',
        ]);

        const eListJson = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(['questions', '--json'], eListJson.deps), EXIT.OK);
        assert.equal(eListJson.fsMutating.length, 0);
        const parsedList = JSON.parse(eListJson.out[0]);
        assert.equal(parsedList.questions.length, 2);
        assert.deepEqual(parsedList.questions.map((x) => ({
          questionId: x.questionId, eventId: x.eventId, slot8: x.slot8,
          roleId: x.roleId, state: x.state, childName: x.childName, text: x.text, answer: x.answer,
        })), [
          {
            questionId: q0.questionId, eventId: q0.eventId, slot8: seatA.roleId.slice(0, 8),
            roleId: seatA.roleId, state: 'OPEN', childName: 'Worker Alpha', text: 'same text\nline two', answer: null,
          },
          {
            questionId: q1.questionId, eventId: q1.eventId, slot8: seatB.roleId.slice(0, 8),
            roleId: seatB.roleId, state: 'OPEN', childName: 'Worker Beta', text: 'same text\nline two', answer: null,
          },
        ]);

        // The user decides one answer applies to both: the main sends it to each child with --source user
        // (one by full id, one by 8-hex prefix) -> 2 ANSWER POSTs
        const ansPosts = [];
        for (const [idx, [qRef, cid, home, src, ansText]] of [
          [q0.questionId.toUpperCase(), childA, childAHome, 'user', 'Use approach A.'],
          [q1.questionId.slice(0, 8), childB, childBHome, 'user', 'Use approach A.'],
        ].entries()) {
          clock.t += 1000;
          const eAns = makeEnv(mainHome, {
            clock, uuidStart: 600 + idx * 10, env: { FACTORY_SESSION_ID: mainId },
            routes: {
              [`POST /api/v0/sessions/${cid}/messages`]: (rec) => {
                ansPosts.push({ cid, home, body: rec.body.text, q: idx === 0 ? q0 : q1, src, ansText });
                return { status: 200, json: { ok: true } };
              },
            },
          });
          assert.equal(await runCli(['answer', qRef, '--source', src, ansText], eAns.deps), EXIT.PENDING);
          assert.equal(eAns.posts().length, 1);
          assert.match(eAns.out[0], new RegExp(`^answer: question=${(idx === 0 ? q0 : q1).questionId} seat=`));
          assert.match(eAns.out[1], /ANSWER to /);
        }
        assert.equal(ansPosts.length, 2);
        assert.ok(ansPosts[0].body.includes(`question=${q0.eventId} source=user\n\nUse approach A.`));
        assert.ok(ansPosts[1].body.includes(`question=${q1.eventId} source=user\n\nUse approach A.`));

        // Each child receives ANSWER -> ACK -> main receives ACK -> ANSWER CONFIRMED
        for (const item of ansPosts) {
          const childAcks = [];
          const eChildAns = makeEnv(item.home, {
            clock, env: { FACTORY_SESSION_ID: item.cid },
            routes: {
              [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
                childAcks.push(rec.body.text);
                return { status: 200, json: { ok: true } };
              },
            },
          });
          assert.equal(await runCli(['receive', item.body], eChildAns.deps), EXIT.OK);
          assert.equal(childAcks.length, 1);
          assert.match(childAcks[0], /^\[wsr\/1 ACK /);

          const eMainAnsAck = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
          assert.equal(await runCli(['receive', childAcks[0]], eMainAnsAck.deps), EXIT.OK);
          assert.match(eMainAnsAck.out[0], /ANSWER to .*CONFIRMED/);
        }

        const projFinal = await readOnlyProject(mainState);
        for (const s of projFinal.slots) {
          const ansEv = s.events.find((e) => e.typ === 'ANSWER');
          assert.equal(ansEv.state, 'DONE');
          assert.equal(ansEv.endState, 'CONFIRMED');
        }
        const eDone = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(['questions'], eDone.deps), EXIT.OK);
        assert.ok(eDone.out.some((l) => l.includes('ANSWERED') && l.includes(q0.questionId)));
        assert.ok(eDone.out.some((l) => l.includes('ANSWERED') && l.includes(q1.questionId)));
        assert.equal(eDone.out.filter((l) => l.startsWith('  answer source=user at=')).length, 2);
      });
    });
  });
});

test('QUESTION names the asking session as sender, not the project', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      await setupActiveProject(mainHome, mainId, { clock });
      await attachChildViaAssign({ mainHome, childHome, mainId, childId, childTitle: 'Worker Alpha', clock });

      const own = `GET /api/v0/sessions/${childId}`;
      const cases = [
        ['title of the own session', { [own]: sessionDetail(childId, { title: 'Worker Alpha' }) }, 'Worker Alpha'],
        ['line breaks and key removed', { [own]: sessionDetail(childId, { title: `Worker\n${FAKE_KEY}` }) }, 'Worker [REDACTED]'],
        ['no title', { [own]: sessionDetail(childId, { title: '' }) }, '-'],
        ['title lookup fails', { [own]: { status: 500, json: { error: 'down' } } }, '-'],
      ];
      let uuidStart = 400;
      for (const [label, routes, sender] of cases) {
        uuidStart += 20;
        const e = makeEnv(childHome, {
          clock, uuidStart, env: { FACTORY_SESSION_ID: childId }, routes: { ...routes, ...okPost(mainId) },
        });
        assert.equal(await runCli(['question', `about ${label}`], e.deps), EXIT.PENDING, label);
        const body = e.posts().map((c) => c.body.text).find((b) => b.endsWith(`about ${label}`));
        assert.ok(body, `${label}: question was sent`);
        assert.equal(body.split('\n')[2], `From "${sender}" (Workstream-Router)`, label);
      }
    });
  });
});

test('"-" next to other text is refused before anything is read or sent', async () => {
  await withTempHome(async (home) => {
    for (const argv of [
      ['question', 'main', '-'],
      ['question', '-', 'main'],
      ['answer', uid(9), '--source', 'user', 'main', '-'],
      ['receive', 'x', '-'],
    ]) {
      const e = makeEnv(home, {
        env: { FACTORY_SESSION_ID: uid(2) },
        readStdin: async () => { throw new Error('standard input was read'); },
      });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, argv.join(' '));
      assert.match(e.err.join('\n'), /^usage: "-" .*"(main|x)"/, argv.join(' '));
      assert.equal(e.calls.length + e.fsMutating.length, 0, argv.join(' '));
    }
  });
});

test('"main" as target means the main of the own project, never a session whose title contains "main"', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2), foreign = uid(3), named = uid(4);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      await setupActiveProject(mainHome, mainId, { clock });
      await attachChildViaAssign({ mainHome, childHome, mainId, childId, childTitle: 'Worker Alpha', clock });
      const run = async (home, target, workstreams) => {
        clock.t += 1000;
        const e = makeEnv(home, {
          clock, uuidStart: 500 + (clock.t / 1000) % 1000, env: { FACTORY_SESSION_ID: childId },
          readStdin: async () => pipedText('hello'),
          routes: { 'GET /api/v0/sessions/workstreams/home': homePage(workstreams), '*': { status: 200, json: { ok: true } } },
        });
        const code = await runCli(['send', target, '-'], e.deps);
        return { code, to: e.posts().filter((c) => c.body.text.endsWith('hello')).map((c) => c.path.split('/')[4]) };
      };
      const builder = homeEntry(foreign, { title: 'Builder Main' }), exact = homeEntry(named, { title: 'Main' });
      for (const target of ['main', 'Main']) {
        assert.deepEqual(await run(childHome, target, [builder]), { code: EXIT.PENDING, to: [mainId] }, target);
        assert.deepEqual(await run(childHome, target, [builder, exact]), { code: EXIT.PENDING, to: [mainId] }, target);
      }

      for (const [cmd, read] of [['status', `/api/v0/sessions/${mainId}`], ['replies', `/api/v0/sessions/${mainId}/messages`]]) {
        const e = makeEnv(childHome, {
          clock, env: { FACTORY_SESSION_ID: childId },
          routes: { 'GET /api/v0/sessions/workstreams/home': homePage([builder]), '*': { status: 200, json: { messages: [] } } },
        });
        assert.equal(await runCli([cmd, 'main'], e.deps), EXIT.OK, cmd);
        assert.ok(e.calls.some((c) => c.method === 'GET' && c.path === read), `${cmd} main reads the own main`);
        assert.equal(e.calls.some((c) => c.path.includes(foreign)), false, `${cmd} main reads a foreign session`);
      }

      await withTempHome(async (freeHome) => {
        assert.deepEqual(await run(freeHome, 'main', [builder]), { code: EXIT.FAIL, to: [] }, 'no project, no exact title');
        assert.deepEqual(await run(freeHome, 'main', [builder, exact]), { code: EXIT.PENDING, to: [named] }, 'no project, exact title');
        assert.deepEqual(await run(freeHome, 'builder', [builder, exact]), { code: EXIT.PENDING, to: [foreign] }, 'other names');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Duplicate QUESTION: one entry, identical ACK re-sent, project bytes unchanged
// ---------------------------------------------------------------------------
test('duplicate QUESTION sends identical stored ACK with zero project mutation; ACK failure replays cleanly', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const { stateDir: mainState, proj } = await setupActiveProject(mainHome, mainId, { clock });
      const { seat } = await attachChildViaAssign({
        mainHome, childHome, mainId, childId, childTitle: 'Worker One', clock,
      });

      const evId = uid(701);
      const qMsg = buildMessage({
        typ: 'QUESTION', eventId: evId, projectId: proj.projectId, from: childId,
        target: mainId, roleId: seat.roleId, name: proj.name, text: 'Need clarification',
      }).body;

      // Damaged QUESTION -> NACK(DAMAGED), 0 entries
      const damaged = qMsg.replace(/sha=[0-9a-f]{16}/, 'sha=0000000000000000');
      const eDmg = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['receive', damaged], eDmg.deps), EXIT.FAIL);
      assert.match(eDmg.posts()[0].body.text, /reason=DAMAGED/);
      assert.equal((await readOnlyProject(mainState)).questions.length, 0);

      // First intact receive with failing ACK POST -> saved, exit 1, error line advises replay
      const eFailAck = makeEnv(mainHome, {
        clock, uuidStart: 800, env: { FACTORY_SESSION_ID: mainId },
        routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 500, json: { error: 'boom' } } },
      });
      assert.equal(await runCli(['receive', qMsg], eFailAck.deps), EXIT.FAIL);
      assert.match(eFailAck.err[0], /receive: reply was not sent .*; run the same receive again to send the stored reply/);
      const projPath = path.join(mainState, 'projects', `${proj.projectId}.json`);
      const bytesAfterFirst = await fsp.readFile(projPath);
      const savedQ = (await readOnlyProject(mainState)).questions;
      assert.equal(savedQ.length, 1);

      // Second receive (replay): outputs already accepted, sends exact stored ACK, project bytes unchanged
      const eDup1 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['receive', qMsg], eDup1.deps), EXIT.OK);
      assert.deepEqual(eDup1.out, [`receive: e=${evId} already accepted`]);
      assert.equal(eDup1.posts().length, 1);
      assert.equal(eDup1.posts()[0].body.text, savedQ[0].ack);
      assert.equal(eDup1.fsMutating.length, 0);
      assert.deepEqual(await fsp.readFile(projPath), bytesAfterFirst);

      // Third receive: again identical ACK, still 1 entry, project bytes unchanged
      const eDup2 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['receive', qMsg], eDup2.deps), EXIT.OK);
      assert.equal(eDup2.posts()[0].body.text, savedQ[0].ack);
      assert.equal((await readOnlyProject(mainState)).questions.length, 1);
      assert.deepEqual(await fsp.readFile(projPath), bytesAfterFirst);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Answer validation, --source forms, --file/stdin, second answer, unknown/ambiguous, non-main
// ---------------------------------------------------------------------------
test('answer validates --source, rejects second answer and bad ids, supports --file and stdin, requires main', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(3);
    const roleId = roleUid('a1b2c3d4', 1);
    const q1Id = roleUid('deadbeef', 1), q2Id = roleUid('deadbeef', 2), q3Id = roleUid('cafebabe', 3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });

    proj.slots.push({
      roleId, name: 'Builder', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    proj.questions = [
      {
        questionId: q1Id, eventId: uid(901), roleId, childName: 'Builder', sessionId: childId,
        text: 'First?', receivedAt: '2026-05-01T12:01:00.000Z', ack: 'ack1', answer: null,
      },
      {
        questionId: q2Id, eventId: uid(902), roleId, childName: 'Builder', sessionId: childId,
        text: 'Second?', receivedAt: '2026-05-01T12:02:00.000Z', ack: 'ack2', answer: null,
      },
      {
        questionId: q3Id, eventId: uid(903), roleId, childName: 'Builder', sessionId: childId,
        text: 'Third?', receivedAt: '2026-05-01T12:03:00.000Z', ack: 'ack3', answer: null,
      },
    ];
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const snapBefore = await fsp.readFile(projPath);

    // Missing or empty --source -> exit 2
    for (const argv of [
      ['answer', q1Id, 'yes'],
      ['answer', q1Id, '--source=', 'yes'],
      ['answer', q1Id, '--source', '', 'yes'],
    ]) {
      const e = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, argv.join(' '));
      assert.match(e.err[0], /answer requires --source/);
      assert.equal(e.posts().length, 0);
    }

    // Invalid --source values -> exit 2
    for (const bad of ['nutzer', 'rule:', 'task:', 'rule:   ', 'task:  ', 'user:extra', 'other:1']) {
      const e = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['answer', q1Id, '--source', bad, 'yes'], e.deps), EXIT.USAGE, bad);
      assert.match(e.err[0], /invalid --source/);
      assert.equal(e.posts().length, 0);
    }

    // Unknown and ambiguous questionId -> exit 2
    const eUnk = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['answer', '12345678', '--source', 'user', 'yes'], eUnk.deps), EXIT.USAGE);
    assert.match(eUnk.err[0], /unknown question: 12345678/);
    assert.ok(eUnk.err[0].includes(`  - ${q1Id} OPEN Builder`));
    assert.ok(eUnk.err[0].includes(`  - ${q2Id} OPEN Builder`));

    const eAmb = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['answer', 'deadbeef', '--source', 'user', 'yes'], eAmb.deps), EXIT.USAGE);
    assert.ok(eAmb.err[0].includes(`  - ${q1Id} OPEN Builder`));
    assert.ok(eAmb.err[0].includes(`  - ${q2Id} OPEN Builder`));

    // Outside the main -> exit 7 NO_PROJECT for questions and answer
    for (const argv of [['questions'], ['answer', q1Id, '--source', 'user', 'yes']]) {
      const eOut = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: otherId } });
      assert.equal(await runCli(argv, eOut.deps), EXIT.REJECTED, argv.join(' '));
      assert.match(eOut.err[0], /^NO_PROJECT:/);
      assert.equal(eOut.posts().length, 0);
    }
    assert.deepEqual(await fsp.readFile(projPath), snapBefore);

    // Answer q1 via --file with task:<id>, q2 via stdin with rule:<id>
    const ansFile = path.join(mainHome, 'ans.txt');
    await fsp.writeFile(ansFile, 'From file answer.', 'utf8');
    const eA1 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', q1Id, '--source', 'task:spec-2', '--file', ansFile], eA1.deps), EXIT.PENDING);
    assert.ok(eA1.posts()[0].body.text.includes('source=task:spec-2\n\nFrom file answer.'));

    const bytesAfterA1 = await fsp.readFile(projPath);
    // Second answer on q1 -> exit 7 ANSWERED, 0 POST, bytes unchanged
    const eDupA1 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', q1Id, '--source', 'user', 'again'], eDupA1.deps), EXIT.REJECTED);
    assert.match(eDupA1.err[0], /^ANSWERED: Question is already answered/);
    assert.equal(eDupA1.posts().length, 0);
    assert.equal(eDupA1.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesAfterA1);

    // Answer q2 via stdin
    const eA2 = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId),
      readStdin: async () => pipedText('From stdin answer.'),
    });
    assert.equal(await runCli(['answer', q2Id, '--source', 'rule:sec-1', '-'], eA2.deps), EXIT.PENDING);
    assert.ok(eA2.posts()[0].body.text.includes('source=rule:sec-1\n\nFrom stdin answer.'));

    // Seat not ACTIVE -> exit 7 INVALID_STATE on q3
    const pCur = await readOnlyProject(stateDir);
    pCur.slots[0].state = 'RELEASED';
    await writeProjectFile(stateDir, pCur);
    const eBadSeat = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', q3Id, '--source', 'user', 'late'], eBadSeat.deps), EXIT.REJECTED);
    assert.match(eBadSeat.err[0], /^INVALID_STATE: Seat is RELEASED; answer requires ACTIVE/);
    assert.equal(eBadSeat.posts().length, 0);
  });
});

// ---------------------------------------------------------------------------
// 4. QUESTION from released/unknown/wrong-sender child -> NACK(UNASSIGNED) -> child detaches
// ---------------------------------------------------------------------------
test('QUESTION from RELEASED seat, unknown roleId, wrong sender, or to non-main sends NACK(UNASSIGNED) and detaches child', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      await withTempHome(async (nonMainHome) => {
        const mainId = uid(1), childId = uid(2), otherId = uid(3);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const { stateDir: mainState, proj } = await setupActiveProject(mainHome, mainId, { clock });
        const { seat } = await attachChildViaAssign({
          mainHome, childHome, mainId, childId, childTitle: 'Released Child', clock,
        });

        // Wrong roleId and wrong f while seat is still ACTIVE -> NACK(UNASSIGNED), 0 questions
        const badRoleMsg = buildMessage({
          typ: 'QUESTION', eventId: uid(710), projectId: proj.projectId, from: childId,
          target: mainId, roleId: uid(999), name: proj.name, text: 'bad role',
        }).body;
        const badFromMsg = buildMessage({
          typ: 'QUESTION', eventId: uid(711), projectId: proj.projectId, from: otherId,
          target: mainId, roleId: seat.roleId, name: proj.name, text: 'bad from',
        }).body;
        for (const [body, sender] of [[badRoleMsg, childId], [badFromMsg, otherId]]) {
          const e = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(sender) });
          assert.equal(await runCli(['receive', body], e.deps), EXIT.FAIL);
          assert.match(e.posts()[0].body.text, /reason=UNASSIGNED/);
        }
        assert.equal((await readOnlyProject(mainState)).questions.length, 0);

        // Main marks seat RELEASED (child does not know yet)
        const pMut = await readOnlyProject(mainState);
        pMut.slots[0].state = 'RELEASED';
        await writeProjectFile(mainState, pMut);

        // Child sends QUESTION via real CLI
        let qPosted = null;
        const eChildQ = makeEnv(childHome, {
          clock, uuidStart: 720, env: { FACTORY_SESSION_ID: childId },
          routes: {
            [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
              qPosted = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['question', 'am I still attached?'], eChildQ.deps), EXIT.PENDING);
        assert.ok(qPosted);

        // Main receives QUESTION for RELEASED seat -> NACK(UNASSIGNED), no entry
        let nackBody = null;
        const eMainNack = makeEnv(mainHome, {
          clock, env: { FACTORY_SESSION_ID: mainId },
          routes: {
            [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
              nackBody = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['receive', qPosted], eMainNack.deps), EXIT.FAIL);
        assert.match(nackBody, /reason=UNASSIGNED/);
        assert.equal((await readOnlyProject(mainState)).questions.length, 0);

        // Child receives NACK(UNASSIGNED) -> membership removed and user line printed
        const eChildNack = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId } });
        assert.equal(await runCli(['receive', nackBody], eChildNack.deps), EXIT.FAIL);
        assert.ok(eChildNack.out.some((l) => l.includes('project membership') && l.includes('removed (UNASSIGNED)')));
        const childSess = await readSessionFile(path.join(childHome, STATE_DIR_NAME), childId);
        assert.equal(childSess.membership, null);

        // Subsequent wsr question -> exit 7 NO_MAIN
        const eNoMain = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId } });
        assert.equal(await runCli(['question', 'hello?'], eNoMain.deps), EXIT.REJECTED);
        assert.match(eNoMain.err[0], /^NO_MAIN: This session has no main/);
        assert.equal(eNoMain.posts().length, 0);

        // Missing session id on wsr question -> exit 7 NO_SESSION
        const eNoSess = makeEnv(childHome, { clock, env: {} });
        assert.equal(await runCli(['question', 'hello?'], eNoSess.deps), EXIT.REJECTED);
        assert.match(eNoSess.err[0], /^NO_SESSION:/);

        // Target without an active project (non-main) -> NACK(UNASSIGNED)
        const toNonMain = buildMessage({
          typ: 'QUESTION', eventId: uid(730), projectId: proj.projectId, from: childId,
          target: otherId, roleId: seat.roleId, name: proj.name, text: 'wrong host',
        }).body;
        const eNonMain = makeEnv(nonMainHome, { clock, env: { FACTORY_SESSION_ID: otherId }, routes: okPost(childId) });
        assert.equal(await runCli(['receive', toNonMain], eNonMain.deps), EXIT.FAIL);
        assert.match(eNonMain.posts()[0].body.text, /reason=UNASSIGNED/);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 5. team release <name> and <slot8>: ACTIVE -> RELEASING -> child receive -> ACK -> RELEASED
// ---------------------------------------------------------------------------
test('team release by name and by slot8 releases child without deleting session and transitions to RELEASED on ACK', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childAHome) => {
      await withTempHome(async (childBHome) => {
        const mainId = uid(1), childA = uid(2), childB = uid(3);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const { stateDir: mainState, proj } = await setupActiveProject(mainHome, mainId, { clock });

        const { seat: seatA } = await attachChildViaAssign({
          mainHome, childHome: childAHome, mainId, childId: childA, childTitle: 'Seat One', clock, uuidStart: 200,
        });
        const { seat: seatB } = await attachChildViaAssign({
          mainHome, childHome: childBHome, mainId, childId: childB, childTitle: 'Seat Two', clock, uuidStart: 300,
        });

        // Release Seat One by name
        let relBodyA = null;
        const eRelA = makeEnv(mainHome, {
          clock, uuidStart: 400, env: { FACTORY_SESSION_ID: mainId },
          routes: {
            [`POST /api/v0/sessions/${childA}/messages`]: (rec) => {
              relBodyA = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['team', 'release', 'Seat One'], eRelA.deps), EXIT.OK);
        assert.equal(eRelA.deletes().length, 0);
        assert.equal(eRelA.patches().length, 0);
        assert.equal(eRelA.posts().length, 1);
        assert.equal(eRelA.out[0], `team release: seat ${seatA.roleId.slice(0, 8)} RELEASING session=${childA} name="Seat One"`);
        assert.match(eRelA.out[1], /RELEASE to "Seat One": open until /);
        assert.ok(relBodyA.includes(`p=${proj.projectId} f=${mainId} t=${childA} r=${seatA.roleId}`));
        assert.ok(relBodyA.endsWith('\n\nproject=Project Alpha'));

        // Child A receives RELEASE -> membership cleared, ACK sent
        let ackA = null;
        const eChildA = makeEnv(childAHome, {
          clock, env: { FACTORY_SESSION_ID: childA },
          routes: {
            [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
              ackA = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['receive', relBodyA], eChildA.deps), EXIT.OK);
        assert.equal((await readSessionFile(path.join(childAHome, STATE_DIR_NAME), childA)).membership, null);
        assert.match(ackA, /^\[wsr\/1 ACK /);

        // Main receives ACK -> Seat One RELEASED
        const eMainAckA = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(['receive', ackA], eMainAckA.deps), EXIT.OK);
        const afterA = (await readOnlyProject(mainState)).slots.find((s) => s.roleId === seatA.roleId);
        assert.equal(afterA.state, 'RELEASED');
        assert.equal(afterA.events.find((e) => e.typ === 'RELEASE').endState, 'CONFIRMED');

        // Release Seat Two by slot8 with --json
        let relBodyB = null;
        const slot8B = seatB.roleId.slice(0, 8);
        const eRelB = makeEnv(mainHome, {
          clock, uuidStart: 450, env: { FACTORY_SESSION_ID: mainId },
          routes: {
            [`POST /api/v0/sessions/${childB}/messages`]: (rec) => {
              relBodyB = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['team', 'release', slot8B, '--json'], eRelB.deps), EXIT.OK);
        assert.equal(eRelB.deletes().length, 0);
        assert.deepEqual(JSON.parse(eRelB.out[0]), {
          slot8: slot8B, roleId: seatB.roleId, state: 'RELEASING', sessionId: childB, name: 'Seat Two',
        });
        assert.ok(relBodyB.includes(`r=${seatB.roleId}`));
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 6. team release refusals: unknown, ambiguous, ASSIGNING, RELEASING, RELEASED
// ---------------------------------------------------------------------------
test('team release refuses unknown/ambiguous names and non-ACTIVE states with zero writes', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });

    const rAssigning = roleUid('11111111', 1), rReleasing = roleUid('22222222', 2), rReleased = roleUid('33333333', 3);
    const rDup1 = roleUid('44444444', 4), rDup2 = roleUid('55555555', 5);
    const aEv = makeAssignEvent(proj, { eventId: uid(301), roleId: rAssigning, sessionId: uid(11), name: 'Assigning', at: t0 });
    proj.slots.push(
      {
        roleId: rAssigning, name: 'Assigning', source: { kind: 'existing', id: uid(11) },
        sessionId: uid(11), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w', events: [aEv],
      },
      {
        roleId: rReleasing, name: 'Releasing', source: { kind: 'existing', id: uid(12) },
        sessionId: uid(12), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'RELEASING', workText: 'w', events: [],
      },
      {
        roleId: rReleased, name: 'Released', source: { kind: 'existing', id: uid(13) },
        sessionId: uid(13), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'RELEASED', workText: 'w', events: [],
      },
      {
        roleId: rDup1, name: 'Twin', source: { kind: 'existing', id: uid(14) },
        sessionId: uid(14), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
      {
        roleId: rDup2, name: 'Twin', source: { kind: 'existing', id: uid(15) },
        sessionId: uid(15), hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      },
    );
    await writeProjectFile(stateDir, proj);
    const before = await snapshotTree(stateDir);

    const eUnk = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'release', 'NoSuchSeat'], eUnk.deps), EXIT.USAGE);
    assert.match(eUnk.err[0], /unknown seat: NoSuchSeat/);
    assert.ok(eUnk.err[0].includes('  - 44444444 ACTIVE Twin'));
    assert.ok(eUnk.err[0].includes('  - 55555555 ACTIVE Twin'));

    const eAmb = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'release', 'Twin'], eAmb.deps), EXIT.USAGE);
    assert.ok(eAmb.err[0].includes('  - 44444444 ACTIVE Twin'));
    assert.ok(eAmb.err[0].includes('  - 55555555 ACTIVE Twin'));

    const eAssigning = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'release', 'Assigning'], eAssigning.deps), EXIT.REJECTED);
    assert.match(eAssigning.err[0], new RegExp(`INVALID_STATE: seat is being assigned; the assignment expires at ${aEv.deadlineAt}`));

    const eReleasing = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'release', 'Releasing'], eReleasing.deps), EXIT.REJECTED);
    assert.match(eReleasing.err[0], /INVALID_STATE: seat is already being released/);

    const eReleased = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'release', 'Released'], eReleased.deps), EXIT.REJECTED);
    assert.match(eReleased.err[0], /INVALID_STATE: Seat is RELEASED; release requires ACTIVE/);

    assert.deepEqual(await snapshotTree(stateDir), before);
  });
});

// ---------------------------------------------------------------------------
// 7. RELEASE ends FAILED (403 and deadline) -> RELEASED; child occupied until detach
// ---------------------------------------------------------------------------
test('RELEASE ending via 403 or deadline sets seat RELEASED; child rejects project Q until detach', async () => {
  await withTempHome(async (mainPHome) => {
    await withTempHome(async (childAHome) => {
      await withTempHome(async (childBHome) => {
        const mainP = uid(1), childA = uid(2), childB = uid(3), mainQ = uid(4), projQ = uid(5), roleQ = uid(6);
        const t0 = '2026-05-01T12:00:00.000Z';
        const clock = { t: Date.parse(t0) };
        const { stateDir: mainPState } = await setupActiveProject(mainPHome, mainP, { title: 'Project P', clock });

        const { seat: seatA } = await attachChildViaAssign({
          mainHome: mainPHome, childHome: childAHome, mainId: mainP, childId: childA, childTitle: 'Seat 403', clock, uuidStart: 200,
        });
        const { seat: seatB } = await attachChildViaAssign({
          mainHome: mainPHome, childHome: childBHome, mainId: mainP, childId: childB, childTitle: 'Seat Deadline', clock, uuidStart: 300,
        });

        // Case A: 403 on both /messages and /droid/execute -> FAILED(NO_ACCESS), RELEASED at once, exit 1
        const e403 = makeEnv(mainPHome, {
          clock, env: { FACTORY_SESSION_ID: mainP },
          routes: {
            [`POST /api/v0/sessions/${childA}/messages`]: { status: 403, json: { error: 'denied' } },
            'POST /api/v0/droid/execute': { status: 403, json: { error: 'denied' } },
          },
        });
        assert.equal(await runCli(['team', 'release', 'Seat 403'], e403.deps), EXIT.FAIL);
        assert.match(e403.out[0], /^team release: seat .* RELEASED /);
        assert.match(e403.out[1], /FAILED\(NO_ACCESS\)/);
        const pAfter403 = await readOnlyProject(mainPState);
        assert.equal(pAfter403.slots.find((s) => s.roleId === seatA.roleId).state, 'RELEASED');

        // Case B: 200 without ACK, retries at +10/+20, deadline at +60 with 403 history -> UNVERIFIABLE, RELEASED
        const eStartB = makeEnv(mainPHome, { clock, env: { FACTORY_SESSION_ID: mainP }, routes: okPost(childB) });
        assert.equal(await runCli(['team', 'release', 'Seat Deadline'], eStartB.deps), EXIT.OK);
        assert.equal((await readOnlyProject(mainPState)).slots.find((s) => s.roleId === seatB.roleId).state, 'RELEASING');

        clock.t = Date.parse(t0) + 60 * MIN;
        const eDeadB = makeEnv(mainPHome, {
          clock, env: { FACTORY_SESSION_ID: mainP },
          routes: { [`GET /api/v0/sessions/${childB}/messages`]: { status: 403, json: { error: 'forbidden' } } },
        });
        assert.equal(await runCli(['status'], eDeadB.deps), EXIT.UNPROVEN);
        const afterDeadB = (await readOnlyProject(mainPState)).slots.find((s) => s.roleId === seatB.roleId);
        assert.equal(afterDeadB.state, 'RELEASED');
        assert.equal(afterDeadB.events.find((e) => e.typ === 'RELEASE').endState, 'UNVERIFIABLE');

        // Child A still has membership to Project P -> ASSIGN from Project Q gets NACK(OCCUPIED) with Project P
        const assignQ = buildMessage({
          typ: 'ASSIGN', eventId: uid(777), projectId: projQ, from: mainQ, target: childA, roleId: roleQ,
          name: 'Project Q', text: `project=Project Q mainHost=${COMP_B} until=${new Date(clock.t + 50 * MIN).toISOString()}`,
        }).body;
        const eOccupied = makeEnv(childAHome, { clock, env: { FACTORY_SESSION_ID: childA }, routes: okPost(mainQ) });
        assert.equal(await runCli(['receive', assignQ], eOccupied.deps), EXIT.FAIL);
        assert.match(eOccupied.posts()[0].body.text, /reason=OCCUPIED project=Project P/);

        // After wsr detach, the same ASSIGN from Q is accepted
        const eDet = makeEnv(childAHome, { clock, env: { FACTORY_SESSION_ID: childA } });
        assert.equal(await runCli(['detach'], eDet.deps), EXIT.OK);
        const eAcceptQ = makeEnv(childAHome, { clock, env: { FACTORY_SESSION_ID: childA }, routes: okPost(mainQ) });
        assert.equal(await runCli(['receive', assignQ], eAcceptQ.deps), EXIT.OK);
        assert.match(eAcceptQ.posts()[0].body.text, /^\[wsr\/1 ACK /);
        assert.equal((await readSessionFile(path.join(childAHome, STATE_DIR_NAME), childA)).membership.projectId, projQ);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 8a. Early-ended ASSIGN stays ASSIGNING until +60 min, then RELEASING + RELEASE; final NACK -> RELEASED
// ---------------------------------------------------------------------------
test('early-ended ASSIGN waits until exact +60 min deadline for RELEASE; final NACK goes directly to RELEASED', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childA = uid(2), childB = uid(3), childC = uid(4);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });

    // Seat A: team add gets 403 on first ASSIGN -> FAILED(NO_ACCESS), stays ASSIGNING
    const wf = path.join(mainHome, 'w.txt');
    await fsp.writeFile(wf, 'task', 'utf8');
    const eAddA = makeEnv(mainHome, {
      clock, uuidStart: 200, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childA, { title: 'DeniedSeat' })]),
        [`GET /api/v0/sessions/${childA}`]: sessionDetail(childA, { title: 'DeniedSeat', computerId: COMP_B }),
        [`POST /api/v0/sessions/${childA}/messages`]: { status: 403, json: { error: 'denied' } },
        'POST /api/v0/droid/execute': { status: 403, json: { error: 'denied' } },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childA, '--model', 'unchanged', '--text-file', wf], eAddA.deps), EXIT.OK);
    const p0 = await readOnlyProject(stateDir);
    assert.equal(p0.slots[0].state, 'ASSIGNING');
    assert.equal(p0.slots[0].events[0].endState, 'FAILED(NO_ACCESS)');

    // Seat B: ended ASSIGN without deadlineAt (must fall back to firstAttemptAt + 60 min)
    const rB = roleUid('bbbbbbbb', 2);
    p0.slots.push({
      roleId: rB, name: 'NoDeadlineSeat', source: { kind: 'existing', id: childB },
      sessionId: childB, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ASSIGNING', workText: 'w',
      events: [makeAssignEvent(p0, {
        eventId: uid(250), roleId: rB, sessionId: childB, name: 'NoDeadlineSeat',
        at: t0, deadlineAt: null, state: 'DONE', endState: 'FAILED(OFFLINE)',
      })],
    });
    // Seat C: open ASSIGN that receives a final NACK -> RELEASED at once, never RELEASE
    const rC = roleUid('cccccccc', 3), evC = uid(260);
    p0.slots.push({
      roleId: rC, name: 'NackedSeat', source: { kind: 'existing', id: childC },
      sessionId: childC, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ASSIGNING', workText: 'w',
      events: [makeAssignEvent(p0, { eventId: evC, roleId: rC, sessionId: childC, name: 'NackedSeat', at: t0 })],
    });
    await writeProjectFile(stateDir, p0);

    // Deliver final NACK to Seat C -> RELEASED immediately
    const nackC = buildReply({ typ: 'NACK', ref: evC, from: childC, target: mainId, reason: 'OCCUPIED', projectName: 'Other' });
    const eNackC = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', nackC], eNackC.deps), EXIT.FAIL);
    assert.equal((await readOnlyProject(stateDir)).slots.find((s) => s.roleId === rC).state, 'RELEASED');

    // At +59 min: Seat A and B stay ASSIGNING, 0 POSTs, 0 writes
    clock.t = Date.parse(t0) + 59 * MIN;
    const e59 = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['status'], e59.deps), EXIT.OK);
    assert.equal(e59.posts().length, 0);
    assert.equal(e59.fsMutating.length, 0);
    const p59 = await readOnlyProject(stateDir);
    assert.equal(p59.slots[0].state, 'ASSIGNING');
    assert.equal(p59.slots[1].state, 'ASSIGNING');

    // At +60 min: Seat A and B transition to RELEASING and send RELEASE POSTs; Seat C gets NO RELEASE
    clock.t = Date.parse(t0) + 60 * MIN;
    const e60 = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['status'], e60.deps), EXIT.OK);
    assert.equal(e60.posts().length, 2);
    assert.ok(e60.posts().every((c) => c.body.text.startsWith('[wsr/1 RELEASE ')));
    assert.equal(e60.posts().some((c) => c.path.includes(childC)), false);
    const p60 = await readOnlyProject(stateDir);
    assert.equal(p60.slots[0].state, 'RELEASING');
    assert.equal(p60.slots[1].state, 'RELEASING');
    assert.equal(p60.slots[2].state, 'RELEASED');
    assert.equal(p60.slots[2].events.some((e) => e.typ === 'RELEASE'), false);
  });
});

// ---------------------------------------------------------------------------
// 8. Lost ACK on ASSIGN -> +60 min status -> history + RELEASING + RELEASE -> child cleared -> Q accepted
// ---------------------------------------------------------------------------
test('lost ACK on ASSIGN transitions to RELEASING and sends RELEASE at +60 min, freeing child for project Q', async () => {
  await withTempHome(async (mainPHome) => {
    await withTempHome(async (childHome) => {
      const mainP = uid(1), childId = uid(2), mainQ = uid(3), projQ = uid(4), roleQ = uid(5);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir: mainPState } = await setupActiveProject(mainPHome, mainP, { title: 'Project P', clock });

      // Main P sends ASSIGN via team add --existing
      const wf = path.join(mainPHome, 'w.txt');
      await fsp.writeFile(wf, 'task', 'utf8');
      let assignBody = null;
      const eAdd = makeEnv(mainPHome, {
        clock, uuidStart: 200, env: { FACTORY_SESSION_ID: mainP },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Worker' })]),
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Worker', computerId: COMP_B }),
          [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
            assignBody = rec.body.text;
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);

      // Child accepts ASSIGN (has membership to P), ACK is lost
      const eChildAccept = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainP) });
      assert.equal(await runCli(['receive', assignBody], eChildAccept.deps), EXIT.OK);
      assert.equal((await readSessionFile(path.join(childHome, STATE_DIR_NAME), childId)).membership.projectName, 'Project P');

      // Main clock to +60 min -> real wsr status runs history check, sets RELEASING, sends RELEASE in same call
      clock.t = Date.parse(t0) + 60 * MIN;
      let releaseBody = null;
      const eStatus = makeEnv(mainPHome, {
        clock, env: { FACTORY_SESSION_ID: mainP },
        routes: {
          [`GET /api/v0/sessions/${childId}/messages`]: {
            status: 200, json: { messages: [{ role: 'user', text: assignBody }] },
          },
          [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
            releaseBody = rec.body.text;
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.UNPROVEN);
      assert.equal(eStatus.calls.filter((c) => c.method === 'GET').length, 1);
      assert.equal(eStatus.posts().length, 1);
      assert.match(releaseBody, /^\[wsr\/1 RELEASE /);
      const pMid = await readOnlyProject(mainPState);
      assert.equal(pMid.slots[0].state, 'RELEASING');
      assert.equal(pMid.slots[0].events[0].endState, 'PROVEN_IN_HISTORY');

      // Child receives RELEASE -> membership cleared, ACK -> main receives ACK -> RELEASED
      let relAck = null;
      const eChildRel = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`POST /api/v0/sessions/${mainP}/messages`]: (rec) => {
            relAck = rec.body.text;
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['receive', releaseBody], eChildRel.deps), EXIT.OK);
      assert.equal((await readSessionFile(path.join(childHome, STATE_DIR_NAME), childId)).membership, null);

      const eMainAck = makeEnv(mainPHome, { clock, env: { FACTORY_SESSION_ID: mainP } });
      assert.equal(await runCli(['receive', relAck], eMainAck.deps), EXIT.OK);
      assert.equal((await readOnlyProject(mainPState)).slots[0].state, 'RELEASED');

      // New ASSIGN from Q into child is accepted
      const assignQ = buildMessage({
        typ: 'ASSIGN', eventId: uid(888), projectId: projQ, from: mainQ, target: childId, roleId: roleQ,
        name: 'Project Q', text: `project=Project Q mainHost=${COMP_B} until=${new Date(clock.t + 50 * MIN).toISOString()}`,
      }).body;
      const eAcceptQ = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainQ) });
      assert.equal(await runCli(['receive', assignQ], eAcceptQ.deps), EXIT.OK);
      assert.equal((await readSessionFile(path.join(childHome, STATE_DIR_NAME), childId)).membership.projectId, projQ);
    });
  });
});

// ---------------------------------------------------------------------------
// 9. RELEASE arrives before late ASSIGN at exact until (plus until - 1s control)
// ---------------------------------------------------------------------------
test('RELEASE before late ASSIGN at exact until leaves child free and sets main seat RELEASED; until - 1s control accepts', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      await withTempHome(async (controlHome) => {
        const mainId = uid(1), childId = uid(2);
        const t0 = '2026-05-01T12:00:00.000Z';
        const untilMs = Date.parse(t0) + 50 * MIN;
        const mainClock = { t: Date.parse(t0) };
        const { stateDir: mainState } = await setupActiveProject(mainHome, mainId, { clock: mainClock });

        // Main sends ASSIGN (not delivered yet)
        const wf = path.join(mainHome, 'w.txt');
        await fsp.writeFile(wf, 'task', 'utf8');
        let assignBody = null;
        const eAdd = makeEnv(mainHome, {
          clock: mainClock, uuidStart: 200, env: { FACTORY_SESSION_ID: mainId },
          routes: {
            'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'LateChild' })]),
            [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'LateChild', computerId: COMP_B }),
            [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
              assignBody = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);
        assert.ok(assignBody.includes(`until=${new Date(untilMs).toISOString()}`), assignBody);

        // Control case: child clock at until - 1s with no prior RELEASE accepts the ASSIGN
        const eCtrl = makeEnv(controlHome, {
          clock: { t: untilMs - 1000 }, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainId),
        });
        assert.equal(await runCli(['receive', assignBody], eCtrl.deps), EXIT.OK);
        assert.match(eCtrl.posts()[0].body.text, /^\[wsr\/1 ACK /);

        // Main at +60 min sends RELEASE
        mainClock.t = Date.parse(t0) + 60 * MIN;
        let releaseBody = null;
        const eRel = makeEnv(mainHome, {
          clock: mainClock, env: { FACTORY_SESSION_ID: mainId },
          routes: {
            [`GET /api/v0/sessions/${childId}/messages`]: { status: 200, json: { messages: [] } },
            [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
              releaseBody = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['status'], eRel.deps), EXIT.UNPROVEN);
        assert.ok(releaseBody);

        // Child at exact until: RELEASE -> NACK(UNASSIGNED), no write; then late ASSIGN -> NACK, still free
        const childClock = { t: untilMs };
        let nackRel = null, nackAssign = null;
        const eChildRel = makeEnv(childHome, {
          clock: childClock, env: { FACTORY_SESSION_ID: childId },
          routes: {
            [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
              nackRel = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['receive', releaseBody], eChildRel.deps), EXIT.FAIL);
        assert.match(nackRel, /reason=UNASSIGNED/);
        assert.equal(eChildRel.fsMutating.length, 0);

        const eChildAssign = makeEnv(childHome, {
          clock: childClock, env: { FACTORY_SESSION_ID: childId },
          routes: {
            [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
              nackAssign = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['receive', assignBody], eChildAssign.deps), EXIT.FAIL);
        assert.match(nackAssign, /reason=UNASSIGNED/);
        assert.equal(eChildAssign.fsMutating.length, 0);

        // Feed both NACKs into main receive -> seat RELEASED
        const eMainN1 = makeEnv(mainHome, { clock: mainClock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(['receive', nackRel], eMainN1.deps), EXIT.FAIL);
        const eMainN2 = makeEnv(mainHome, { clock: mainClock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(['receive', nackAssign], eMainN2.deps), EXIT.UNPROVEN);
        assert.equal((await readOnlyProject(mainState)).slots[0].state, 'RELEASED');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 10. Child detached from P and joined Q; old RELEASE from P leaves Q bytes unchanged
// ---------------------------------------------------------------------------
test('old RELEASE from project P after child detached and joined Q leaves Q session byte-identical and frees P seat', async () => {
  await withTempHome(async (mainPHome) => {
    await withTempHome(async (mainQHome) => {
      await withTempHome(async (childHome) => {
        const mainP = uid(1), mainQ = uid(2), childId = uid(3);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const { stateDir: mainPState } = await setupActiveProject(mainPHome, mainP, { title: 'Project P', clock, uuidStart: 100 });
        await setupActiveProject(mainQHome, mainQ, { title: 'Project Q', clock, uuidStart: 150 });

        await attachChildViaAssign({
          mainHome: mainPHome, childHome, mainId: mainP, childId, childTitle: 'Shared Child', clock, uuidStart: 200,
        });

        // Child detaches from P and joins Q via real ASSIGN flow
        const eDet = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId } });
        assert.equal(await runCli(['detach'], eDet.deps), EXIT.OK);
        await attachChildViaAssign({
          mainHome: mainQHome, childHome, mainId: mainQ, childId, childTitle: 'Shared Child', clock, uuidStart: 300,
        });

        const childSessPath = path.join(childHome, STATE_DIR_NAME, 'sessions', `${childId}.json`);
        const qBytesBefore = await fsp.readFile(childSessPath);

        // Main P releases the seat -> sends RELEASE
        let relP = null;
        const eRelP = makeEnv(mainPHome, {
          clock, env: { FACTORY_SESSION_ID: mainP },
          routes: {
            [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
              relP = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['team', 'release', 'Shared Child'], eRelP.deps), EXIT.OK);

        // Child receives old RELEASE from P -> NACK(UNASSIGNED), Q membership byte-identical
        let nackP = null;
        const eChildOld = makeEnv(childHome, {
          clock, env: { FACTORY_SESSION_ID: childId },
          routes: {
            [`POST /api/v0/sessions/${mainP}/messages`]: (rec) => {
              nackP = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['receive', relP], eChildOld.deps), EXIT.FAIL);
        assert.match(nackP, /reason=UNASSIGNED/);
        assert.equal(eChildOld.fsMutating.length, 0);
        assert.deepEqual(await fsp.readFile(childSessPath), qBytesBefore);

        // Main P receives NACK -> seat RELEASED
        const eMainPNack = makeEnv(mainPHome, { clock, env: { FACTORY_SESSION_ID: mainP } });
        assert.equal(await runCli(['receive', nackP], eMainPNack.deps), EXIT.FAIL);
        assert.equal((await readOnlyProject(mainPState)).slots[0].state, 'RELEASED');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 11. Retries (+10/+20, no 4th at +30) and deadlines (+60) for RELEASE, ANSWER, and QUESTION
// ---------------------------------------------------------------------------
test('RELEASE, ANSWER, and QUESTION retry at +10 and +20 with identical body, no 4th, and finish at +60 deadline', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childA = uid(2), childB = uid(3);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir: mainState } = await setupActiveProject(mainHome, mainId, { clock });
      const { seat: seatA } = await attachChildViaAssign({
        mainHome, childHome, mainId, childId: childA, childTitle: 'AnsChild', clock, uuidStart: 200,
      });
      // Seed second active seat B for RELEASE lifecycle
      const pSeed = await readOnlyProject(mainState);
      const rB = roleUid('b0b0b0b0', 9);
      pSeed.slots.push({
        roleId: rB, name: 'RelChild', source: { kind: 'existing', id: childB },
        sessionId: childB, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ACTIVE', workText: 'w', events: [],
      });
      const qId = roleUid('1234abcd', 1);
      pSeed.questions.push({
        questionId: qId, eventId: uid(555), roleId: seatA.roleId, childName: 'AnsChild',
        sessionId: childA, text: 'q?', receivedAt: t0, ack: 'ack', answer: null,
      });
      await writeProjectFile(mainState, pSeed);

      // Start ANSWER on seatA, RELEASE on seatB, QUESTION on childHome
      let ansBody = null, relBody = null, qBody = null;
      const eAns = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { [`POST /api/v0/sessions/${childA}/messages`]: (r) => { ansBody = r.body.text; return { status: 200, json: { ok: true } }; } },
      });
      assert.equal(await runCli(['answer', qId, '--source', 'user', 'answer body'], eAns.deps), EXIT.PENDING);

      const eRel = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { [`POST /api/v0/sessions/${childB}/messages`]: (r) => { relBody = r.body.text; return { status: 200, json: { ok: true } }; } },
      });
      assert.equal(await runCli(['team', 'release', 'RelChild'], eRel.deps), EXIT.OK);

      const eQ = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childA },
        routes: { [`POST /api/v0/sessions/${mainId}/messages`]: (r) => { qBody = r.body.text; return { status: 200, json: { ok: true } }; } },
      });
      assert.equal(await runCli(['question', 'child question'], eQ.deps), EXIT.PENDING);

      const mainRoutes = {
        [`POST /api/v0/sessions/${childA}/messages`]: { status: 200, json: { ok: true } },
        [`POST /api/v0/sessions/${childB}/messages`]: { status: 200, json: { ok: true } },
        [`GET /api/v0/sessions/${childA}/messages`]: { status: 200, json: { messages: [{ role: 'user', text: ansBody }] } },
        [`GET /api/v0/sessions/${childB}/messages`]: { status: 200, json: { messages: [] } },
      };
      const childRoutes = {
        [`POST /api/v0/sessions/${mainId}/messages`]: { status: 200, json: { ok: true } },
        [`GET /api/v0/sessions/${mainId}/messages`]: { status: 200, json: { messages: [{ role: 'user', text: qBody }] } },
      };

      // +10 min and +20 min: exact identical body retries
      for (const offset of [10, 20]) {
        clock.t = Date.parse(t0) + offset * MIN;
        const eM = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: mainRoutes });
        assert.equal(await runCli(['status'], eM.deps), EXIT.OK);
        assert.equal(eM.posts().length, 2);
        assert.equal(eM.posts().find((c) => c.path.includes(childA)).body.text, ansBody);
        assert.equal(eM.posts().find((c) => c.path.includes(childB)).body.text, relBody);

        const eC = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childA }, routes: childRoutes });
        assert.equal(await runCli(['status'], eC.deps), EXIT.OK);
        assert.equal(eC.posts().length, 1);
        assert.equal(eC.posts()[0].body.text, qBody);
      }

      // +30 min: no 4th attempt
      clock.t = Date.parse(t0) + 30 * MIN;
      const eM30 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: mainRoutes });
      assert.equal(await runCli(['status'], eM30.deps), EXIT.OK);
      assert.equal(eM30.posts().length, 0);
      const eC30 = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childA }, routes: childRoutes });
      assert.equal(await runCli(['status'], eC30.deps), EXIT.OK);
      assert.equal(eC30.posts().length, 0);

      // +60 min: deadlines finalize ANSWER (seat stays ACTIVE), RELEASE (seat becomes RELEASED), and QUESTION
      clock.t = Date.parse(t0) + 60 * MIN;
      const eM60 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: mainRoutes });
      assert.equal(await runCli(['status'], eM60.deps), EXIT.UNPROVEN);
      assert.equal(eM60.posts().length, 0);
      const pEnd = await readOnlyProject(mainState);
      assert.equal(pEnd.slots[0].state, 'ACTIVE');
      assert.equal(pEnd.slots[0].events.find((e) => e.typ === 'ANSWER').endState, 'PROVEN_IN_HISTORY');
      assert.equal(pEnd.slots[1].state, 'RELEASED');
      assert.equal(pEnd.slots[1].events.find((e) => e.typ === 'RELEASE').endState, 'UNVERIFIABLE');

      const eC60 = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childA }, routes: childRoutes });
      assert.equal(await runCli(['status'], eC60.deps), EXIT.UNPROVEN);
      assert.equal(eC60.posts().length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// 12. Crash injection around every new save-before-send step
// ---------------------------------------------------------------------------
test('crash injection around team release, answer, F54 release, main question save, and child question outbox', async () => {
  // (a) team release pre-send crash
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2), roleId = roleUid('aaaaaaaa', 1);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });
    proj.slots.push({
      roleId, name: 'CrashRel', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    let crashed = false;
    const eCrash = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId),
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst === projFile) { crashed = true; throw new Error('crash after release pre-save'); }
        },
      },
    });
    assert.equal(await runCli(['team', 'release', 'CrashRel'], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    assert.equal(await lockExists(stateDir), false);
    const mid = (await readOnlyProject(stateDir)).slots[0];
    assert.equal(mid.state, 'RELEASING');
    assert.equal(mid.events[0].state, 'ATTEMPT');
    const relEvId = mid.events[0].eventId;

    // Immediate status: 0 POSTs; +10 min retries same eventId once
    const eSoon = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['status'], eSoon.deps), EXIT.OK);
    assert.equal(eSoon.posts().length, 0);

    clock.t += 10 * MIN;
    const eRetry = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['status'], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.posts().length, 1);
    assert.ok(eRetry.posts()[0].body.text.includes(`e=${relEvId}`));

    // ACK finalizes -> never sent again
    const ack = buildReply({ typ: 'ACK', ref: relEvId, from: childId, target: mainId });
    assert.equal(await runCli(['receive', ack], makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
    clock.t += 15 * MIN;
    const eFinal = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['status'], eFinal.deps), EXIT.OK);
    assert.equal(eFinal.posts().length, 0);
  });

  // (b) answer pre-send crash
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2), roleId = roleUid('bbbbbbbb', 1), qId = roleUid('cccccccc', 1);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });
    proj.slots.push({
      roleId, name: 'CrashAns', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    proj.questions.push({
      questionId: qId, eventId: uid(401), roleId, childName: 'CrashAns',
      sessionId: childId, text: 'q?', receivedAt: t0, ack: 'ack', answer: null,
    });
    await writeProjectFile(stateDir, proj);
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    let crashed = false;
    const eCrash = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId),
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst === projFile) { crashed = true; throw new Error('crash after answer pre-save'); }
        },
      },
    });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'done'], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    const mid = await readOnlyProject(stateDir);
    assert.ok(mid.questions[0].answer);
    const ansEvId = mid.questions[0].answer.eventId;
    assert.equal(mid.slots[0].events[0].eventId, ansEvId);
    assert.equal(mid.slots[0].events[0].state, 'ATTEMPT');

    // Second answer refused as ANSWERED; +10 min retries same ANSWER eventId
    const eDup = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'done'], eDup.deps), EXIT.REJECTED);
    assert.equal(eDup.posts().length, 0);

    clock.t += 10 * MIN;
    const eRetry = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['status'], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.posts().length, 1);
    assert.ok(eRetry.posts()[0].body.text.includes(`e=${ansEvId}`));
  });

  // (c) F54 RELEASE crash after RELEASING+PLANNED save AND after ATTEMPT pre-send save
  for (const crashOnSaveNum of [1, 2]) {
    await withTempHome(async (mainHome) => {
      const mainId = uid(1), childId = uid(2), roleId = roleUid('dddddddd', 1);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });
      proj.slots.push({
        roleId, name: 'CrashAutoRel', source: { kind: 'existing', id: childId },
        sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(proj, {
          eventId: uid(410), roleId, sessionId: childId, name: 'CrashAutoRel',
          at: t0, state: 'DONE', endState: 'FAILED(NO_ACCESS)',
        })],
      });
      await writeProjectFile(stateDir, proj);
      clock.t = Date.parse(t0) + 60 * MIN;
      const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      let saves = 0;
      const eCrash = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId),
        fsOverrides: {
          rename: async (orig, src, dst) => {
            await orig(src, dst);
            if (dst === projFile) {
              saves += 1;
              if (saves === crashOnSaveNum) throw new Error(`crash on save ${crashOnSaveNum}`);
            }
          },
        },
      });
      assert.equal(await runCli(['status'], eCrash.deps), EXIT.NOT_WRITABLE);
      assert.equal(eCrash.posts().length, 0);
      const midRel = (await readOnlyProject(stateDir)).slots[0].events.find((e) => e.typ === 'RELEASE');
      assert.ok(midRel);
      assert.equal(midRel.state, crashOnSaveNum === 1 ? 'PLANNED' : 'ATTEMPT');

      if (crashOnSaveNum === 2) clock.t += 10 * MIN;
      const eRep = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['status'], eRep.deps), EXIT.OK);
      assert.equal(eRep.posts().length, 1);
      assert.ok(eRep.posts()[0].body.text.includes(`e=${midRel.eventId}`));
    });
  }

  // (d) Main's question save before ACK
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2), roleId = roleUid('eeeeeeee', 1), qEvId = uid(420);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });
    proj.slots.push({
      roleId, name: 'CrashQ', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);
    const qBody = buildMessage({
      typ: 'QUESTION', eventId: qEvId, projectId: proj.projectId, from: childId,
      target: mainId, roleId, name: proj.name, text: 'saved before ack?',
    }).body;
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    let crashed = false;
    const eCrash = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId),
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst === projFile) { crashed = true; throw new Error('crash after question save'); }
        },
      },
    });
    assert.equal(await runCli(['receive', qBody], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    assert.equal((await readOnlyProject(stateDir)).questions.length, 1);

    const eReplay = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['receive', qBody], eReplay.deps), EXIT.OK);
    assert.deepEqual(eReplay.out, [`receive: e=${qEvId} already accepted`]);
    assert.equal(eReplay.posts().length, 1);
    assert.equal((await readOnlyProject(stateDir)).questions.length, 1);
  });

  // (e) Child's question outbox write crash
  await withTempHome(async (childHome) => {
    const mainId = uid(1), childId = uid(2), projId = uid(3), roleId = roleUid('ffffffff', 1);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const stateDir = path.join(childHome, STATE_DIR_NAME);
    await fsp.mkdir(path.join(stateDir, 'sessions'), { recursive: true });
    await fsp.writeFile(path.join(stateDir, 'sessions', `${childId}.json`), JSON.stringify({
      formatVersion: FORMAT_VERSION,
      membership: { projectId: projId, roleId, mainSessionId: mainId, mainHost: COMP_A, projectName: 'Alpha' },
      ledger: {},
    }), 'utf8');

    let crashed = false;
    const eCrash = makeEnv(childHome, {
      clock, uuidStart: 500, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainId),
      fsOverrides: {
        rename: async (orig, src, dst) => {
          await orig(src, dst);
          if (!crashed && dst.includes('outbox')) { crashed = true; throw new Error('crash after outbox pre-save'); }
        },
      },
    });
    assert.equal(await runCli(['question', 'will recover'], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    const files = await fsp.readdir(path.join(stateDir, 'outbox'));
    assert.equal(files.length, 1);
    const qEvId = files[0].slice(0, -5);

    clock.t += 10 * MIN;
    const eRetry = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainId) });
    assert.equal(await runCli(['status'], eRetry.deps), EXIT.OK);
    assert.equal(eRetry.posts().length, 1);
    assert.ok(eRetry.posts()[0].body.text.includes(`e=${qEvId}`));

    const ack = buildReply({ typ: 'ACK', ref: qEvId, from: mainId, target: childId });
    assert.equal(await runCli(['receive', ack], makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId } }).deps), EXIT.OK);
    clock.t += 15 * MIN;
    const eDone = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainId) });
    assert.equal(await runCli(['status'], eDone.deps), EXIT.OK);
    assert.equal(eDone.posts().length, 0);
  });
});

// ---------------------------------------------------------------------------
// 13. --dry with due RELEASE (F54 + unsent PLANNED + retry) and due ANSWER retry, plus --dry on new commands
// ---------------------------------------------------------------------------
test('dry lists due F54 release, unsent RELEASE, RELEASE retry, and ANSWER retry with 0 writes and 0 HTTP', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), s1 = uid(2), s2 = uid(3), s3 = uid(4), s4 = uid(5);
      const r1 = roleUid('1111aaaa', 1), r2 = roleUid('2222bbbb', 2), r3 = roleUid('3333cccc', 3), r4 = roleUid('4444dddd', 4);
      const evUn = uid(601), evRelR = uid(602), evAnsR = uid(603), qId = roleUid('5555eeee', 5);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) + 60 * MIN };
      const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock: { t: Date.parse(t0) } });

      const relMsgUn = buildMessage({
        typ: 'RELEASE', eventId: evUn, projectId: proj.projectId, from: mainId, target: s2, roleId: r2,
        name: proj.name, text: `project=${proj.name}`,
      });
      const relMsgR = buildMessage({
        typ: 'RELEASE', eventId: evRelR, projectId: proj.projectId, from: mainId, target: s3, roleId: r3,
        name: proj.name, text: `project=${proj.name}`,
      });
      const ansMsgR = buildMessage({
        typ: 'ANSWER', eventId: evAnsR, projectId: proj.projectId, from: mainId, target: s4, roleId: r4,
        name: proj.name, text: `question=${uid(900)} source=user\n\nok`,
      });
      const retryAt = new Date(Date.parse(t0) + 45 * MIN).toISOString();
      const retryDead = new Date(Date.parse(t0) + 105 * MIN).toISOString();
      proj.slots.push(
        {
          roleId: r1, name: 'AutoRelSeat', source: { kind: 'existing', id: s1 },
          sessionId: s1, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ASSIGNING', workText: 'w',
          events: [makeAssignEvent(proj, {
            eventId: uid(600), roleId: r1, sessionId: s1, name: 'AutoRelSeat',
            at: t0, state: 'DONE', endState: 'FAILED(NO_ACCESS)',
          })],
        },
        {
          roleId: r2, name: 'PlannedRelSeat', source: { kind: 'existing', id: s2 },
          sessionId: s2, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'RELEASING', workText: 'w',
          events: [{
            eventId: evUn, typ: 'RELEASE', kind: 'slot', target: { sessionId: s2, name: 'PlannedRelSeat' },
            header: relMsgUn.header, body: relMsgUn.body, createdAt: retryAt,
            firstAttemptAt: null, deadlineAt: null, attempts: [], state: 'PLANNED', endState: null, log: [],
          }],
        },
        {
          roleId: r3, name: 'RetryRelSeat', source: { kind: 'existing', id: s3 },
          sessionId: s3, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'RELEASING', workText: 'w',
          events: [{
            eventId: evRelR, typ: 'RELEASE', kind: 'slot', target: { sessionId: s3, name: 'RetryRelSeat' },
            header: relMsgR.header, body: relMsgR.body, createdAt: retryAt, firstAttemptAt: retryAt, deadlineAt: retryDead,
            attempts: [{ k: 1, at: retryAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
            state: 'OPEN', endState: null, log: [],
          }],
        },
        {
          roleId: r4, name: 'RetryAnsSeat', source: { kind: 'existing', id: s4 },
          sessionId: s4, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ACTIVE', workText: 'w',
          events: [{
            eventId: evAnsR, typ: 'ANSWER', kind: 'slot', target: { sessionId: s4, name: 'RetryAnsSeat' },
            header: ansMsgR.header, body: ansMsgR.body, createdAt: retryAt, firstAttemptAt: retryAt, deadlineAt: retryDead,
            attempts: [{ k: 1, at: retryAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
            state: 'OPEN', endState: null, log: [],
          }],
        },
      );
      proj.questions.push({
        questionId: qId, eventId: uid(610), roleId: r4, childName: 'RetryAnsSeat',
        sessionId: s4, text: 'open q', receivedAt: t0, ack: 'ack', answer: null,
      });
      await writeProjectFile(stateDir, proj);
      const beforeMain = await snapshotTree(stateDir);

      for (const argv of [
        ['status', '--dry'],
        ['questions', '--dry'],
        ['answer', qId, '--source', 'user', 'ans', '--dry'],
        ['team', 'release', 'RetryAnsSeat', '--dry'],
      ]) {
        const e = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(argv, e.deps), EXIT.OK, argv.join(' '));
        assert.equal(e.posts().length, 0);
        assert.equal(e.patches().length, 0);
        assert.equal(e.deletes().length, 0);
        assert.equal(e.fsMutating.length, 0);
        assert.ok(e.out.includes('release seat 1111aaaa: ASSIGN ended FAILED(NO_ACCESS)'), e.out.join('\n'));
        assert.ok(e.out.includes(`send e=${evUn} RELEASE to "PlannedRelSeat": attempt 1/3`), e.out.join('\n'));
        assert.ok(e.out.includes(`retry e=${evRelR} RELEASE to "RetryRelSeat": attempt 2/3`), e.out.join('\n'));
        assert.ok(e.out.includes(`retry e=${evAnsR} ANSWER to "RetryAnsSeat": attempt 2/3`), e.out.join('\n'));
      }
      assert.deepEqual(await snapshotTree(stateDir), beforeMain);

      // Child question --dry
      const cState = path.join(childHome, STATE_DIR_NAME);
      await fsp.mkdir(path.join(cState, 'sessions'), { recursive: true });
      await fsp.writeFile(path.join(cState, 'sessions', `${s4}.json`), JSON.stringify({
        formatVersion: FORMAT_VERSION,
        membership: { projectId: proj.projectId, roleId: r4, mainSessionId: mainId, mainHost: COMP_A, projectName: proj.name },
        ledger: {},
      }), 'utf8');
      const beforeChild = await snapshotTree(cState);
      const eChildDry = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: s4 } });
      assert.equal(await runCli(['question', 'dry q', '--dry'], eChildDry.deps), EXIT.OK);
      assert.equal(eChildDry.posts().length, 0);
      assert.equal(eChildDry.fsMutating.length, 0);
      assert.ok(eChildDry.out.includes('dry: would run question'));
      assert.deepEqual(await snapshotTree(cState), beforeChild);
    });
  });
});

// ---------------------------------------------------------------------------
// 14. Redaction: API key and Bearer token never leak into stdout, stderr, or POST bodies
// ---------------------------------------------------------------------------
test('redaction: API key and Bearer token in question, answer, child name, and project name never leak', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const secretProj = `Proj ${FAKE_KEY} ${FAKE_BEARER}`;
      const secretChild = `Child ${FAKE_KEY} ${FAKE_BEARER}\x07`;
      const { proj } = await setupActiveProject(mainHome, mainId, { title: secretProj, clock });
      const { seat } = await attachChildViaAssign({
        mainHome, childHome, mainId, childId, childTitle: secretChild, clock,
      });

      const assertClean = (envObj, label) => {
        for (const line of [...envObj.out, ...envObj.err]) {
          assert.equal(line.includes(FAKE_KEY), false, `${label} leaked key in output`);
          assert.equal(line.includes('secret-token-value-999'), false, `${label} leaked bearer in output`);
          assert.equal(RAW_CTRL_RE.test(line), false, `${label} leaked raw control char`);
        }
        for (const post of envObj.posts()) {
          const raw = JSON.stringify(post.body);
          assert.equal(raw.includes(FAKE_KEY), false, `${label} leaked key in POST`);
          assert.equal(raw.includes('secret-token-value-999'), false, `${label} leaked bearer in POST`);
        }
      };

      // Child question with secrets
      let qBody = null;
      const eQ = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: { [`POST /api/v0/sessions/${mainId}/messages`]: (r) => { qBody = r.body.text; return { status: 200, json: { ok: true } }; } },
      });
      assert.equal(await runCli(['question', `Help ${FAKE_KEY} ${FAKE_BEARER}`], eQ.deps), EXIT.PENDING);
      assertClean(eQ, 'question');

      // Main receive QUESTION (with raw secrets injected into text as well to verify output redaction)
      const rawQ = buildMessage({
        typ: 'QUESTION', eventId: uid(950), projectId: proj.projectId, from: childId,
        target: mainId, roleId: seat.roleId, name: 'Child', text: `Secret ${FAKE_KEY} ${FAKE_BEARER}`,
      }).body;
      const eRcv = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['receive', rawQ], eRcv.deps), EXIT.OK);
      assertClean(eRcv, 'receive QUESTION');
      const eRcv2 = makeEnv(mainHome, { clock, uuidStart: 200, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['receive', qBody], eRcv2.deps), EXIT.OK);
      assertClean(eRcv2, 'receive redacted QUESTION');

      // wsr questions text and --json
      for (const argv of [['questions'], ['questions', '--json']]) {
        const eQs = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
        assert.equal(await runCli(argv, eQs.deps), EXIT.OK);
        assertClean(eQs, argv.join(' '));
      }

      // wsr answer with secrets
      const qId = (await readOnlyProject(path.join(mainHome, STATE_DIR_NAME))).questions[0].questionId;
      const eAns = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['answer', qId, '--source', `rule:${FAKE_KEY}`, `Reply ${FAKE_KEY} ${FAKE_BEARER}`], eAns.deps), EXIT.PENDING);
      assertClean(eAns, 'answer');

      // wsr team release with secrets in project name and child name
      const eRel = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['team', 'release', seat.roleId.slice(0, 8)], eRel.deps), EXIT.OK);
      assertClean(eRel, 'team release');
      const eRelJson = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['team', 'release', seat.roleId.slice(0, 8), '--json'], eRelJson.deps), EXIT.REJECTED);
      assertClean(eRelJson, 'team release refusal');
    });
  });
});

// ---------------------------------------------------------------------------
// 15. question --file / stdin and auto-RELEASE bypasses the 10-retry cap
// ---------------------------------------------------------------------------
test('question supports --file and stdin; deadline auto-RELEASE is not blocked by the 10-retry cap', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir: mainState, proj } = await setupActiveProject(mainHome, mainId, { clock });
      await attachChildViaAssign({
        mainHome, childHome, mainId, childId, childTitle: 'InputChild', clock, uuidStart: 200,
      });

      const qf = path.join(childHome, 'q.txt');
      await fsp.writeFile(qf, 'Question from file', 'utf8');
      const eFile = makeEnv(childHome, { clock, uuidStart: 300, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainId) });
      assert.equal(await runCli(['question', '--file', qf], eFile.deps), EXIT.PENDING);
      assert.ok(eFile.posts()[0].body.text.endsWith('\n\nQuestion from file'));

      const eStdin = makeEnv(childHome, {
        clock, uuidStart: 350, env: { FACTORY_SESSION_ID: childId }, routes: okPost(mainId),
        readStdin: async () => pipedText('Question from stdin'),
      });
      assert.equal(await runCli(['question', '-'], eStdin.deps), EXIT.PENDING);
      assert.ok(eStdin.posts()[0].body.text.endsWith('\n\nQuestion from stdin'));

      // Seed 10 due ASSIGN retries + 1 ended ASSIGN at +60 min -> all 10 retries AND the auto-RELEASE send
      const pCur = await readOnlyProject(mainState);
      const retryAt = new Date(Date.parse(t0) + 50 * MIN).toISOString();
      for (let i = 0; i < 10; i += 1) {
        const sid = uid(500 + i), rid = roleUid(`aa00000${i}`, i + 1);
        pCur.slots.push({
          roleId: rid, name: `Retry-${i}`, source: { kind: 'existing', id: sid },
          sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: 'ASSIGNING', workText: 'w',
          events: [makeAssignEvent(pCur, { eventId: uid(600 + i), roleId: rid, sessionId: sid, name: `Retry-${i}`, at: retryAt })],
        });
      }
      const autoSid = uid(599), autoRid = roleUid('bb000001', 99);
      pCur.slots.push({
        roleId: autoRid, name: 'AutoRelCap', source: { kind: 'existing', id: autoSid },
        sessionId: autoSid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
        state: 'ASSIGNING', workText: 'w',
        events: [makeAssignEvent(pCur, {
          eventId: uid(699), roleId: autoRid, sessionId: autoSid, name: 'AutoRelCap',
          at: t0, state: 'DONE', endState: 'FAILED(NO_ACCESS)',
        })],
      });
      await writeProjectFile(mainState, pCur);

      clock.t = Date.parse(t0) + 60 * MIN;
      const eCap = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { '*': { status: 200, json: { ok: true } } },
      });
      assert.equal(await runCli(['status'], eCap.deps), EXIT.OK);
      assert.equal(eCap.posts().filter((c) => c.body.text.startsWith('[wsr/1 ASSIGN ')).length, 10);
      assert.equal(eCap.posts().filter((c) => c.body.text.startsWith('[wsr/1 RELEASE ')).length, 1);
    });
  });
});

// ---------------------------------------------------------------------------
// 17. Pins from wrong variants: project id check, seat state guards, key check, ordering
// ---------------------------------------------------------------------------
function seatEvent(proj, typ, { eventId, roleId, sessionId, name, at, attempts = [] }) {
  const msg = buildMessage({
    typ, eventId, projectId: proj.projectId, from: proj.main.sessionId,
    target: sessionId, roleId, name: proj.name, text: `project=${proj.name}`,
  });
  return {
    eventId, typ, kind: 'slot', target: { sessionId, name },
    header: msg.header, body: msg.body, createdAt: at,
    firstAttemptAt: attempts.length ? at : null,
    deadlineAt: attempts.length ? new Date(Date.parse(at) + 60 * MIN).toISOString() : null,
    attempts, state: attempts.length ? 'OPEN' : 'PLANNED', endState: null, log: [],
  };
}

test('QUESTION naming another project id is refused with NACK(UNASSIGNED) and stores nothing; the own project id is accepted', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2), roleId = roleUid('abab0001', 1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });
    proj.slots.push({
      roleId, name: 'Asker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const before = await fsp.readFile(projFile);
    const q = buildMessage({
      typ: 'QUESTION', eventId: uid(430), projectId: uid(999), from: childId,
      target: mainId, roleId, name: proj.name, text: 'wrong project?',
    }).body;
    const e = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    await runCli(['receive', q], e.deps);
    assert.equal(e.posts().length, 1);
    assert.match(e.posts()[0].body.text, /^\[wsr\/1 NACK /);
    assert.match(e.posts()[0].body.text, /reason=UNASSIGNED/);
    assert.deepEqual(await fsp.readFile(projFile), before);

    // Control: the same question with the own project id is stored and acknowledged.
    const qOk = buildMessage({
      typ: 'QUESTION', eventId: uid(431), projectId: proj.projectId, from: childId,
      target: mainId, roleId, name: proj.name, text: 'right project?',
    }).body;
    const eOk = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['receive', qOk], eOk.deps), EXIT.OK);
    assert.equal(eOk.posts().length, 1);
    assert.match(eOk.posts()[0].body.text, /^\[wsr\/1 ACK /);
    const stored = JSON.parse(await fsp.readFile(projFile, 'utf8')).questions;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].text, 'right project?');
  });
});

test('seat state guard: unsent RELEASE and due ANSWER retry are sent only for seats in RELEASING/ACTIVE', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), s1 = uid(2), s2 = uid(3), s3 = uid(4), s4 = uid(5), s5 = uid(6);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    const sent = [{ k: 1, at: t0, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];
    const seat = (n, sid, state, ev) => ({
      roleId: uid(10 + n), name: `Seat${n}`, source: { kind: 'existing', id: sid },
      sessionId: sid, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state, workText: 'w', events: [ev],
    });
    proj.slots.push(
      seat(1, s1, 'RELEASED', seatEvent(proj, 'RELEASE', { eventId: uid(31), roleId: uid(11), sessionId: s1, name: 'Seat1', at: t0 })),
      seat(2, s2, 'RELEASING', seatEvent(proj, 'ANSWER', { eventId: uid(32), roleId: uid(12), sessionId: s2, name: 'Seat2', at: t0, attempts: sent })),
      seat(3, s3, 'RELEASED', seatEvent(proj, 'ANSWER', { eventId: uid(33), roleId: uid(13), sessionId: s3, name: 'Seat3', at: t0, attempts: sent })),
      // Controls: the same events on seats in the right state are due and sent.
      seat(4, s4, 'RELEASING', seatEvent(proj, 'RELEASE', { eventId: uid(34), roleId: uid(14), sessionId: s4, name: 'Seat4', at: t0 })),
      seat(5, s5, 'ACTIVE', seatEvent(proj, 'ANSWER', { eventId: uid(35), roleId: uid(15), sessionId: s5, name: 'Seat5', at: t0, attempts: sent })),
    );
    await writeProjectFile(stateDir, proj);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const guardedBefore = JSON.stringify(proj.slots.slice(-5, -2));
    clock.t = Date.parse(t0) + 10 * MIN;
    const routes = { '*': { status: 200, json: { ok: true } } };

    const eDry = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status', '--dry', '--json'], eDry.deps), EXIT.OK);
    assert.equal(JSON.parse(eDry.out[0]).due.length, 2);

    const eStatus = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
    const posted = eStatus.posts();
    assert.equal(posted.length, 2);
    assert.ok(posted.some((c) => c.path.includes(s4) && c.body.text.startsWith('[wsr/1 RELEASE ')));
    assert.ok(posted.some((c) => c.path.includes(s5) && c.body.text.startsWith('[wsr/1 ANSWER ')));
    for (const sid of [s1, s2, s3]) assert.equal(posted.some((c) => c.path.includes(sid)), false);
    const after = JSON.parse(await fsp.readFile(projPath, 'utf8'));
    assert.equal(JSON.stringify(after.slots.slice(-5, -2)), guardedBefore);
  });
});

test('team release and question without the needed key or membership write nothing', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2), roleId = roleUid('abab0002', 1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });
    proj.slots.push({
      roleId, name: 'KeyLess', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    await writeProjectFile(stateDir, proj);
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const before = await fsp.readFile(projFile);
    const e = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId, FACTORY_API_KEY: '' }, routes: okPost(childId) });
    assert.equal(await runCli(['team', 'release', 'KeyLess'], e.deps), EXIT.FAIL);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projFile), before);
  });
  await withTempHome(async (childHome) => {
    const childId = uid(2);
    const e = makeEnv(childHome, { env: { FACTORY_SESSION_ID: childId }, routes: okPost(uid(1)) });
    assert.equal(await runCli(['question', 'anyone there?'], e.deps), EXIT.REJECTED);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
  });
});

test('questions lists by receivedAt then questionId and strips control characters from stored text', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2), roleId = roleUid('abab0003', 1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock });
    proj.slots.push({
      roleId, name: 'Order', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'w', events: [],
    });
    const entry = (qid, ev, at, text) => ({
      questionId: qid, eventId: ev, roleId, childName: 'Order', sessionId: childId,
      text, receivedAt: at, ack: 'ack', answer: null,
    });
    const qLate = roleUid('0a0a0001', 1), qEarlyB = roleUid('bbbb0001', 1), qEarlyA = roleUid('aaaa0001', 1);
    proj.questions.push(
      entry(qLate, uid(441), '2026-05-01T12:05:00.000Z', 'late'),
      entry(qEarlyB, uid(442), '2026-05-01T12:01:00.000Z', 'early b'),
      entry(qEarlyA, uid(443), '2026-05-01T12:01:00.000Z', 'early a\u001b[31m red'),
    );
    await writeProjectFile(stateDir, proj);

    const e = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['questions'], e.deps), EXIT.OK);
    const heads = e.out.filter((l) => l.startsWith('question '));
    assert.deepEqual(heads.map((l) => l.split(' ')[1]), [qEarlyA, qEarlyB, qLate]);
    assert.ok(e.out.every((l) => !RAW_CTRL_RE.test(l)), e.out.join('\n'));

    const eJ = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['questions', '--json'], eJ.deps), EXIT.OK);
    assert.deepEqual(JSON.parse(eJ.out[0]).questions.map((q) => q.questionId), [qEarlyA, qEarlyB, qLate]);
  });
});

// ---------------------------------------------------------------------------
// 18. Rejected first-attempt answer release & lock boundaries
// ---------------------------------------------------------------------------
async function setupOpenQuestionProject(mainHome, { mainId = uid(1), childId = uid(2), roleId = roleUid('cc010001', 1), qId = roleUid('dd010001', 1), clock } = {}) {
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  const { stateDir, proj } = await setupActiveProject(mainHome, mainId, { clock: clk });
  proj.slots.push({
    roleId, name: 'Worker', source: { kind: 'existing', id: childId },
    sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
    state: 'ACTIVE', workText: 'w', events: [],
  });
  proj.questions.push({
    questionId: qId, eventId: uid(480), roleId, childName: 'Worker', sessionId: childId,
    text: 'Which way?', receivedAt: new Date(clk.t).toISOString(), ack: 'ack', answer: null,
  });
  await writeProjectFile(stateDir, proj);
  const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
  const messagesDir = path.join(stateDir, 'messages');
  await fsp.mkdir(messagesDir, { recursive: true });
  return { stateDir, proj, projPath, messagesDir, mainId, childId, roleId, qId, clock: clk };
}

for (const [label, expectedEndState, rejectRoutes, expectedPosts] of [
  [
    '401 FAILED(AUTH)',
    'FAILED(AUTH)',
    (childId) => ({ [`POST /api/v0/sessions/${childId}/messages`]: { status: 401, json: { error: 'unauthorized' } } }),
    1,
  ],
  [
    '403 FAILED(NO_ACCESS)',
    'FAILED(NO_ACCESS)',
    (childId) => ({
      [`POST /api/v0/sessions/${childId}/messages`]: { status: 403, json: { error: 'forbidden' } },
      'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
    }),
    2,
  ],
]) {
  test(`answer releases question on first-attempt ${label}, keeps --file, and allows a single clean retry`, async () => {
    await withTempHome(async (mainHome) => {
      const { stateDir, projPath, messagesDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
      const ansFile = path.join(messagesDir, 'ans-retry.txt');
      await fsp.writeFile(ansFile, 'Go with option B.\n', 'utf8');
      const preProj = await readOnlyProject(stateDir);

      let storedBeforeSend = null;
      let projRenames = 0;
      const eRej = makeEnv(mainHome, {
        clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
        routes: rejectRoutes(childId),
        onFetch: async (rec) => {
          if (rec.method === 'POST' && storedBeforeSend === null) {
            const mid = await readOnlyProject(stateDir);
            storedBeforeSend = {
              answer: mid.questions[0].answer,
              events: mid.slots[0].events.map((e) => ({ typ: e.typ, state: e.state })),
            };
          }
        },
        fsOverrides: {
          rename: async (orig, src, dst) => {
            if (dst === projPath) projRenames += 1;
            return orig(src, dst);
          },
        },
      });
      const code1 = await runCli(['answer', qId, '--source', 'user', '--file', ansFile], eRej.deps);
      assert.equal(code1, EXIT.FAIL, `expected exit 1, err=${JSON.stringify(eRej.err)}`);
      assert.equal(eRej.posts().length, expectedPosts);
      assert.ok(eRej.out.some((l) => l.includes(expectedEndState)), eRej.out.join('\n'));
      // Saved before sending, then restored to pre-command state in one write.
      assert.ok(storedBeforeSend?.answer, 'answer must be saved before sending');
      assert.deepEqual(storedBeforeSend.events, [{ typ: 'ANSWER', state: 'ATTEMPT' }]);
      assert.equal(projRenames, 2, 'expected pre-send write + single post-send restore write');
      assert.deepEqual(await readOnlyProject(stateDir), preProj, 'project must return to pre-command state');
      assert.equal(await fsp.access(ansFile).then(() => true, () => false), true, '--file must be kept');

      // wsr questions shows OPEN again
      const eQs = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['questions'], eQs.deps), EXIT.OK);
      assert.ok(eQs.out.some((l) => l.includes(qId) && l.includes(' OPEN ')), eQs.out.join('\n'));

      // Answering again succeeds, sends exactly once more, and removes --file
      const eOk = makeEnv(mainHome, { clock, uuidStart: 700, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      const code2 = await runCli(['answer', qId, '--source', 'user', '--file', ansFile], eOk.deps);
      assert.equal(code2, EXIT.PENDING, `expected exit 3, err=${JSON.stringify(eOk.err)}`);
      assert.equal(eOk.posts().length, 1, 'second answer must send exactly once');
      assert.ok(eOk.posts()[0].body.text.includes('Go with option B.'));
      assert.equal(await fsp.access(ansFile).then(() => true, () => false), false, '--file must be removed after accepted answer');
      const finalProj = await readOnlyProject(stateDir);
      assert.ok(finalProj.questions[0].answer);
      assert.equal(finalProj.slots[0].events.length, 1);
      assert.equal(finalProj.slots[0].events[0].typ, 'ANSWER');
      assert.equal(finalProj.slots[0].events[0].eventId, finalProj.questions[0].answer.eventId);
    });
  });
}

test('rejected answer during open seat handoff is dropped so handoff confirm sends only the accepted answer to successor', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      await withTempHome(async (succHome) => {
        const mainId = uid(1), childId = uid(2), succId = uid(3);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const { stateDir: mainState } = await setupActiveProject(mainHome, mainId, { clock });
        const { seat } = await attachChildViaAssign({
          mainHome, childHome, mainId, childId, childTitle: 'Worker One', clock, uuidStart: 200,
        });

        // Child asks a question; main receives it
        let qBody = null;
        const eChildQ = makeEnv(childHome, {
          clock, uuidStart: 260, env: { FACTORY_SESSION_ID: childId },
          routes: {
            [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
              qBody = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          },
        });
        assert.equal(await runCli(['question', 'How should I proceed?'], eChildQ.deps), EXIT.PENDING);
        const eRecvQ = makeEnv(mainHome, { clock, uuidStart: 270, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
        assert.equal(await runCli(['receive', qBody], eRecvQ.deps), EXIT.OK);
        const qId = (await readOnlyProject(mainState)).questions[0].questionId;

        // Open a seat handoff to succId and advance it to RECORD before answering
        const recFile = path.join(mainHome, 'handoff-d1.json');
        await fsp.writeFile(recFile, JSON.stringify({
          task: 'Finish work', status: 'In progress', work_state_ref: 'branch:feat/q',
          evidence_ref: 'check:1', next_step: 'Apply answer',
        }, null, 2), 'utf8');
        const kw = await writeHandoffRequest({ stateDir: mainState, seat: seat.roleId });
        const handoffRoutes = {
          'GET /api/v0/computers': computersList([{ id: COMP_A, name: 'Host Alpha' }, { id: COMP_B, name: 'Host Beta' }]),
          'GET /api/v0/sessions/workstreams/home': homePage([
            homeEntry(mainId, { title: 'Project Alpha' }),
            homeEntry(childId, { title: 'Worker One' }),
            homeEntry(succId, { title: 'Successor One' }),
          ]),
          [`GET /api/v0/sessions/${succId}`]: sessionDetail(succId, { title: 'Successor One', computerId: COMP_B }),
          ...okPost(mainId),
          ...okPost(childId),
          ...okPost(succId),
        };
        const eStart = makeEnv(mainHome, { clock, uuidStart: 300, env: { FACTORY_SESSION_ID: mainId }, routes: handoffRoutes });
        assert.equal(
          await runCli(['handoff', 'start', seat.name, '--to', succId, '--file', recFile, '--passcode', kw], eStart.deps),
          EXIT.PENDING,
          JSON.stringify(eStart.err),
        );
        const offerBody = eStart.posts().find((p) => p.path === `/api/v0/sessions/${succId}/messages`).body.text;
        const handoffId = (await readOnlyProject(mainState)).handoffs[0].handoffId;

        const eSuccOffer = makeEnv(succHome, { clock, uuidStart: 320, env: { FACTORY_SESSION_ID: succId }, routes: handoffRoutes });
        assert.equal(await runCli(['receive', offerBody], eSuccOffer.deps), EXIT.OK);
        const eMainOfferAck = makeEnv(mainHome, { clock, uuidStart: 340, env: { FACTORY_SESSION_ID: mainId }, routes: handoffRoutes });
        assert.equal(await runCli(['receive', eSuccOffer.posts()[0].body.text], eMainOfferAck.deps), EXIT.OK);
        const dataBody = eMainOfferAck.posts().find((p) => p.path === `/api/v0/sessions/${succId}/messages`).body.text;
        const eSuccData = makeEnv(succHome, { clock, uuidStart: 360, env: { FACTORY_SESSION_ID: succId }, routes: handoffRoutes });
        assert.equal(await runCli(['receive', dataBody], eSuccData.deps), EXIT.OK);
        const eMainDataAck = makeEnv(mainHome, { clock, uuidStart: 380, env: { FACTORY_SESSION_ID: mainId }, routes: handoffRoutes });
        assert.equal(await runCli(['receive', eSuccData.posts()[0].body.text], eMainDataAck.deps), EXIT.OK);
        assert.equal((await readOnlyProject(mainState)).handoffs[0].state, 'RECORD');

        // 1) First answer while handoff is open is rejected with 401
        const eAnsRej = makeEnv(mainHome, {
          clock, uuidStart: 400, env: { FACTORY_SESSION_ID: mainId },
          routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 401, json: { error: 'bad key' } } },
        });
        assert.equal(await runCli(['answer', qId, '--source', 'user', 'REJECTED-SECRET-ANSWER'], eAnsRej.deps), EXIT.FAIL);
        assert.ok(eAnsRej.out.some((l) => l.includes('FAILED(AUTH)')));
        assert.equal((await readOnlyProject(mainState)).questions[0].answer, null);

        // 2) Second answer succeeds
        const eAnsOk = makeEnv(mainHome, {
          clock, uuidStart: 420, env: { FACTORY_SESSION_ID: mainId },
          routes: okPost(childId),
        });
        assert.equal(await runCli(['answer', qId, '--source', 'user', 'ACCEPTED-FINAL-ANSWER'], eAnsOk.deps), EXIT.PENDING);

        // 3) Successor confirms handoff; main switches seat and copies post-request events
        const eConf = makeEnv(succHome, { clock, uuidStart: 440, env: { FACTORY_SESSION_ID: succId }, routes: handoffRoutes });
        assert.equal(await runCli(['handoff', 'confirm', handoffId.slice(0, 8)], eConf.deps), EXIT.PENDING);
        const okBody = eConf.posts().find((p) => p.path === `/api/v0/sessions/${mainId}/messages`).body.text;

        const eSwitch = makeEnv(mainHome, { clock, uuidStart: 460, env: { FACTORY_SESSION_ID: mainId }, routes: handoffRoutes });
        assert.equal(await runCli(['receive', okBody], eSwitch.deps), EXIT.OK, JSON.stringify(eSwitch.err));

        const postsToSucc = eSwitch.posts().filter((p) => p.path === `/api/v0/sessions/${succId}/messages`);
        const answerPostsToSucc = postsToSucc.filter((p) => parseHeader(p.body.text.split('\n')[0])?.typ === 'ANSWER');
        assert.equal(answerPostsToSucc.length, 1, `successor must receive exactly 1 ANSWER copy, got ${answerPostsToSucc.length}`);
        assert.equal(answerPostsToSucc[0].body.text.includes('ACCEPTED-FINAL-ANSWER'), true);
        for (const p of postsToSucc) {
          assert.equal(p.body.text.includes('REJECTED-SECRET-ANSWER'), false, 'successor must never receive rejected answer text');
        }
        const switchedSeat = (await readOnlyProject(mainState)).slots.find((s) => s.roleId === seat.roleId);
        const succCopyEvents = switchedSeat.events.filter((ev) => ev.typ === 'ANSWER' && ev.target?.sessionId === succId);
        assert.equal(succCopyEvents.length, 1);
        assert.equal(switchedSeat.events.some((ev) => String(ev.body ?? '').includes('REJECTED-SECRET-ANSWER')), false);
      });
    });
  });
});

test('answer stays locked after unclear first outcome', async () => {
  await withTempHome(async (mainHome) => {
    const { stateDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
    const e1 = makeEnv(mainHome, {
      clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 500, json: { error: 'upstream error' } } },
    });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'First answer'], e1.deps), EXIT.PENDING);
    assert.ok((await readOnlyProject(stateDir)).questions[0].answer);

    const e2 = makeEnv(mainHome, { clock, uuidStart: 620, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Second answer'], e2.deps), EXIT.REJECTED);
    assert.match(e2.err[0], /^ANSWERED:/);
    assert.equal(e2.posts().length, 0);
  });
});

test('answer stays locked when the write that records the send result fails', async () => {
  await withTempHome(async (mainHome) => {
    const { stateDir, projPath, messagesDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
    const ansFile = path.join(messagesDir, 'ans-write-fail.txt');
    await fsp.writeFile(ansFile, 'Must stay locked on result write failure.\n', 'utf8');

    let renames = 0;
    const eFail = makeEnv(mainHome, {
      clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 401, json: { error: 'unauthorized' } } },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (dst === projPath) {
            renames += 1;
            if (renames === 2) throw Object.assign(new Error('disk full'), { code: 'EIO' });
          }
          return orig(src, dst);
        },
      },
    });
    const code = await runCli(['answer', qId, '--source', 'user', '--file', ansFile], eFail.deps);
    assert.equal(code, EXIT.NOT_WRITABLE);
    assert.equal(eFail.posts().length, 1);
    assert.equal(await fsp.access(ansFile).then(() => true, () => false), true, '--file must be kept when write fails');

    const mid = await readOnlyProject(stateDir);
    assert.ok(mid.questions[0].answer, 'answer must stay locked on disk when result write fails');
    assert.equal(mid.slots[0].events.length, 1);
    assert.equal(mid.slots[0].events[0].state, 'ATTEMPT');

    const e2 = makeEnv(mainHome, { clock, uuidStart: 620, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Retry'], e2.deps), EXIT.REJECTED);
    assert.match(e2.err[0], /^ANSWERED:/);
    assert.equal(e2.posts().length, 0);
  });
});

test('answer stays locked when held for unconfirmed main switch', async () => {
  await withTempHome(async (mainHome) => {
    const prevMainId = uid(99);
    const { stateDir, proj, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
    proj.slots[0].mainSwitch = {
      handoffId: uid(490), eventId: uid(491), from: prevMainId, to: childId, newMain: mainId, status: 'OPEN', reported: false,
    };
    await writeProjectFile(stateDir, proj);

    const e1 = makeEnv(mainHome, { clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Held answer'], e1.deps), EXIT.PENDING);
    assert.equal(e1.posts().length, 0);
    assert.ok(e1.out.some((l) => l.includes('waits until seat')), e1.out.join('\n'));
    assert.ok((await readOnlyProject(stateDir)).questions[0].answer);

    const e2 = makeEnv(mainHome, { clock, uuidStart: 620, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Second answer'], e2.deps), EXIT.REJECTED);
    assert.match(e2.err[0], /^ANSWERED:/);
    assert.equal(e2.posts().length, 0);
  });
});

test('answer stays locked after deadline expiry, FAILED(DEADLINE), or FAILED(OFFLINE) following an unclear attempt', async () => {
  // 1) Unclear first attempt -> +60 min deadline history check -> UNVERIFIABLE -> stays locked
  await withTempHome(async (mainHome) => {
    const { stateDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
    const e1 = makeEnv(mainHome, {
      clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 500, json: { error: 'boom' } } },
    });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Unclear then expired'], e1.deps), EXIT.PENDING);

    clock.t += 60 * MIN;
    const eExp = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`GET /api/v0/sessions/${childId}/messages`]: { status: 200, json: { messages: [] } } },
    });
    assert.equal(await runCli(['status'], eExp.deps), EXIT.UNPROVEN);
    assert.equal((await readOnlyProject(stateDir)).slots[0].events[0].endState, 'UNVERIFIABLE');

    const e2 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Again'], e2.deps), EXIT.REJECTED);
    assert.match(e2.err[0], /^ANSWERED:/);
    assert.equal(e2.posts().length, 0);
  });

  // 2) ANSWER event ended in FAILED(DEADLINE) after an unclear attempt -> stays locked
  await withTempHome(async (mainHome) => {
    const { stateDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
    const e1 = makeEnv(mainHome, {
      clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 500, json: { error: 'boom' } } },
    });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Unclear then deadline'], e1.deps), EXIT.PENDING);
    const pCur = await readOnlyProject(stateDir);
    pCur.slots[0].events[0].state = 'DONE';
    pCur.slots[0].events[0].endState = 'FAILED(DEADLINE)';
    await writeProjectFile(stateDir, pCur);

    const e2 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Again'], e2.deps), EXIT.REJECTED);
    assert.match(e2.err[0], /^ANSWERED:/);
    assert.equal(e2.posts().length, 0);
  });

  // 3) 3 attempts of 429 -> FAILED(OFFLINE) (exit 1) -> stays locked
  await withTempHome(async (mainHome) => {
    const { stateDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
    const r429 = { [`POST /api/v0/sessions/${childId}/messages`]: { status: 429, json: { error: 'rate limit' } } };
    const e1 = makeEnv(mainHome, { clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId }, routes: r429 });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Rate limited'], e1.deps), EXIT.PENDING);
    clock.t += 10 * MIN;
    assert.equal(await runCli(['status'], makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: r429 }).deps), EXIT.OK);
    clock.t += 10 * MIN;
    const e3 = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: r429 });
    assert.equal(await runCli(['status'], e3.deps), EXIT.FAIL);
    assert.equal((await readOnlyProject(stateDir)).slots[0].events[0].endState, 'FAILED(OFFLINE)');

    const eAgain = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Again'], eAgain.deps), EXIT.REJECTED);
    assert.match(eAgain.err[0], /^ANSWERED:/);
    assert.equal(eAgain.posts().length, 0);
  });
});

for (const [label, expectedEndState, retryRoutes] of [
  [
    'AUTH (401)',
    'FAILED(AUTH)',
    (childId) => ({ [`POST /api/v0/sessions/${childId}/messages`]: { status: 401, json: { error: 'unauthorized' } } }),
  ],
  [
    'NO_ACCESS (403)',
    'FAILED(NO_ACCESS)',
    (childId) => ({
      [`POST /api/v0/sessions/${childId}/messages`]: { status: 403, json: { error: 'forbidden' } },
      'POST /api/v0/droid/execute': { status: 403, json: { error: 'forbidden' } },
    }),
  ],
]) {
  test(`answer stays locked when a later retry after an unclear first attempt ends in ${label}`, async () => {
    await withTempHome(async (mainHome) => {
      const { stateDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
      // Attempt 1: unclear (HTTP 500)
      const e1 = makeEnv(mainHome, {
        clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
        routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 500, json: { error: 'unclear' } } },
      });
      assert.equal(await runCli(['answer', qId, '--source', 'user', 'Maybe arrived'], e1.deps), EXIT.PENDING);

      // Attempt 2 (+10 min): rejected with 401 or 403+403
      clock.t += 10 * MIN;
      const eRetry = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: retryRoutes(childId),
      });
      assert.equal(await runCli(['status'], eRetry.deps), EXIT.FAIL);
      assert.ok(eRetry.out.some((l) => l.includes(expectedEndState)), eRetry.out.join('\n'));
      const projAfter = await readOnlyProject(stateDir);
      assert.ok(projAfter.questions[0].answer, 'answer must stay stored after later-attempt rejection');
      assert.equal(projAfter.slots[0].events[0].endState, expectedEndState);

      // Second answer must be refused with exit 7 ANSWERED
      const eAgain = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: okPost(childId) });
      assert.equal(await runCli(['answer', qId, '--source', 'user', 'Duplicate'], eAgain.deps), EXIT.REJECTED);
      assert.match(eAgain.err[0], /^ANSWERED:/);
      assert.equal(eAgain.posts().length, 0);
    });
  });
}

test('concurrent project write between prepareAnswer and locked runAnswer survives a rejected 401 answer', async () => {
  await withTempHome(async (mainHome) => {
    const { stateDir, projPath, mainId, childId, roleId, qId, clock } = await setupOpenQuestionProject(mainHome);
    const q2Id = roleUid('dd010002', 2);
    const locksDir = path.join(stateDir, 'locks');
    let injected = false;
    const eRej = makeEnv(mainHome, {
      clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 401, json: { error: 'unauthorized' } } },
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          // Fires when lockMain acquires the state lock, after prepareAnswer's unlocked read and before runAnswer's locked read.
          if (!injected && p === locksDir) {
            injected = true;
            const cur = JSON.parse(await fsp.readFile(projPath, 'utf8'));
            cur.questions.push({
              questionId: q2Id, eventId: uid(481), roleId, childName: 'Worker', sessionId: childId,
              text: 'Concurrent second question?', receivedAt: new Date(clock.t + 1000).toISOString(), ack: 'ack2', answer: null,
            });
            await fsp.writeFile(projPath, `${JSON.stringify(cur, null, 2)}\n`, 'utf8');
          }
          return orig(p, ...rest);
        },
      },
    });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Rejected'], eRej.deps), EXIT.FAIL);
    assert.equal(injected, true, 'test seam must inject the concurrent write before lockMain reads the project');
    assert.ok(eRej.out.some((l) => l.includes('FAILED(AUTH)')), eRej.out.join('\n'));

    const after = await readOnlyProject(stateDir);
    assert.deepEqual(after.questions.map((q) => ({ id: q.questionId, answer: q.answer })), [
      { id: qId, answer: null },
      { id: q2Id, answer: null },
    ]);
    assert.deepEqual(after.slots[0].events, []);
  });
});

test('answer --json on first-attempt 401 exits 1 with FAILED(AUTH) event and does not report question answered', async () => {
  await withTempHome(async (mainHome) => {
    const { stateDir, mainId, childId, qId, clock } = await setupOpenQuestionProject(mainHome);
    const e = makeEnv(mainHome, {
      clock, uuidStart: 600, env: { FACTORY_SESSION_ID: mainId },
      routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 401, json: { error: 'unauthorized' } } },
    });
    assert.equal(await runCli(['answer', qId, '--source', 'user', 'Rejected', '--json'], e.deps), EXIT.FAIL);
    assert.equal(e.out.length, 1);
    const payload = JSON.parse(e.out[0]);
    assert.equal(payload.questionId, qId);
    assert.equal(payload.event.endState, 'FAILED(AUTH)');
    assert.equal(e.out[0].includes('ANSWERED'), false);
    assert.equal(e.err.join('\n').includes('ANSWERED'), false);
    assert.equal('answeredAt' in payload, false);
    assert.equal((await readOnlyProject(stateDir)).questions[0].answer, null);

    const eQs = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['questions', '--json'], eQs.deps), EXIT.OK);
    const qState = JSON.parse(eQs.out[0]).questions[0];
    assert.equal(qState.state, 'OPEN');
    assert.equal(qState.answer, null);
  });
});
