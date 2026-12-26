import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, buildReply, pathMod } from '../workstream-router/bin/delivery.mjs';
import { hasMissingHandoffOk } from '../workstream-router/bin/handoff.mjs';
import { RestError } from '../workstream-router/bin/rest.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME, StateError, acquireLock } from '../workstream-router/bin/state.mjs';
import {
  fixedPrefixUid as uid, makeFakeFetch, sessionDetail,
} from '../test-helpers/session-api.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readOnlyProject, snapshotTree } from '../test-helpers/state-snapshots.mjs';
import '../test-helpers/skip-disk-sync.mjs';

const FAKE_KEY = 'test-key-not-real';
const FAKE_BEARER = 'Bearer secret-token-value-999';
const COMP_A = 'comp-host-alpha';
const COMP_B = 'comp-host-beta';
const MIN = 60 * 1000;
const roleUid = (hex8, n = 1) => `${hex8}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RAW_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const UNINSTALL_ARGS = [
  'plugin', 'uninstall', 'workstream-router@droid-workstream-router', '--scope', 'user',
];

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-wrong  Wrong model',
  '',
].join('\n');

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-lc-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function homeEntry(sessionId, overrides = {}) {
  return {
    sessionId, title: 'Project Alpha', status: 'running', access: 'owner',
    needsActionCount: 0, preview: 'latest preview',
    createdAt: '2026-05-01T10:00:00.000Z', updatedAt: '2026-05-01T11:00:00.000Z',
    ...overrides,
  };
}

function homePage(workstreams, { hasMore = false, nextCursor = null } = {}) {
  return { status: 200, json: { workstreams, pagination: { hasMore, nextCursor } } };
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

const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
const defaultProg = pathMod(process.platform).join(
  defaultBin,
  process.platform === 'win32' ? 'droid.exe' : 'droid',
);

function makeEnv(tmp, {
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, onFetch, execFile, sleep, restOptions,
  includeDefaultProg = true, lockWaitMs,
} = {}) {
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  const mergedFs = {
    ...(includeDefaultProg ? {
      stat: async (orig, p, ...r) => (p === defaultProg ? { isFile: () => true } : orig(p, ...r)),
      access: async (orig, p, ...r) => (p === defaultProg ? undefined : orig(p, ...r)),
    } : {}),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(mergedFs, { stateDir });
  const recFetch = makeFakeFetch(routes, onFetch);
  const out = [], err = [], execCalls = [];
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  let seq = uuidStart;
  const fakeExec = async (cmd, args, opts) => {
    execCalls.push({ cmd, args, opts });
    if (execFile) return execFile(cmd, args, opts);
    return { stdout: HELP_MODELS, stderr: '' };
  };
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
    updateCheck: installedRouter(tmp),
    ...(restOptions ? { restOptions } : {}),
    ...(lockWaitMs !== undefined ? { lockWaitMs } : {}),
  };
  return {
    deps, out, err, clock: clk, stateDir, execCalls,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    deletes: () => recFetch.calls.filter((c) => c.method === 'DELETE'),
  };
}

async function writeProjectFile(stateDir, proj) {
  const pDir = path.join(stateDir, 'projects');
  await fsp.mkdir(pDir, { recursive: true });
  await fsp.writeFile(path.join(pDir, `${proj.projectId}.json`), JSON.stringify(proj, null, 2) + '\n', 'utf8');
}

async function writeOutboxEvent(stateDir, ev) {
  const oDir = path.join(stateDir, 'outbox');
  await fsp.mkdir(oDir, { recursive: true });
  await fsp.writeFile(path.join(oDir, `${ev.eventId}.json`), JSON.stringify(ev, null, 2) + '\n', 'utf8');
}

async function setupActiveProject(tmp, mainId, {
  title = 'Project Alpha', computerId = COMP_A, clock, uuidStart = 100,
} = {}) {
  const e = makeEnv(tmp, {
    routes: standardRoutes(mainId, { title, computerId }),
    env: { FACTORY_SESSION_ID: mainId },
    clock, uuidStart,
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
  assert.equal(
    await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps),
    EXIT.OK,
  );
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
  const sharedHome = childHome === mainHome;
  if (sharedHome) {
    assert.deepEqual(replies, [], 'shared state folder: no receipt is posted');
  } else {
    const eMainAck = makeEnv(mainHome, { clock, uuidStart: uuidStart + 50, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', replies[0]], eMainAck.deps), EXIT.OK);
  }
  const eWork = makeEnv(mainHome, {
    clock, env: { FACTORY_SESSION_ID: mainId },
    routes: { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } },
  });
  assert.equal(await runCli(['status'], eWork.deps), EXIT.OK);
  const projDir = path.join(mainHome, STATE_DIR_NAME);
  const workEv = (await readOnlyProject(projDir))
    .slots.find((s) => s.sessionId === childId).events.find((ev) => ev.typ === 'WORK');
  if (sharedHome) {
    assert.equal(workEv.endState, 'CONFIRMED');
  } else {
    const workAck = buildReply({ typ: 'ACK', ref: workEv.eventId, from: childId, target: mainId });
    assert.equal(await runCli(['receive', workAck], makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
  }
  const proj = await readOnlyProject(projDir);
  const seat = proj.slots.find((s) => s.sessionId === childId);
  if (sharedHome) assert.equal(seat.state, 'ACTIVE');
  return { seat, proj };
}

function makeSlotEv(proj, {
  typ = 'ASSIGN', eventId, roleId, sessionId, name, at, deadlineAt, attempts, state = 'OPEN', endState = null,
}) {
  const until = new Date(Date.parse(at) + 50 * MIN).toISOString();
  const text = typ === 'ASSIGN' ? `project=${proj.name} mainHost=${proj.stateHost} until=${until}` : `project=${proj.name}`;
  const msg = buildMessage({
    typ, eventId, projectId: proj.projectId, from: proj.main.sessionId,
    target: sessionId, roleId, name: proj.name, text,
  });
  return {
    eventId, typ, kind: 'slot', target: { sessionId, name },
    header: msg.header, body: msg.body, createdAt: at, firstAttemptAt: at,
    deadlineAt: deadlineAt === undefined ? new Date(Date.parse(at) + 60 * MIN).toISOString() : deadlineAt,
    attempts: attempts ?? [{ k: 1, at, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state, endState, log: [],
  };
}

function makeOutboxRetryEv(eventId, targetId, targetName, at) {
  const msg = buildMessage({ typ: 'MSG', eventId, target: targetId, name: 'Sender', text: 'hello' });
  return {
    formatVersion: FORMAT_VERSION, eventId, typ: 'MSG', kind: 'free', projectId: '-',
    target: { sessionId: targetId, name: targetName },
    header: msg.header, body: msg.body, createdAt: at, firstAttemptAt: at,
    deadlineAt: new Date(Date.parse(at) + 60 * MIN).toISOString(),
    attempts: [{ k: 1, at, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    state: 'OPEN', endState: null, log: [],
  };
}

const okPost = (id) => ({ [`POST /api/v0/sessions/${id}/messages`]: { status: 200, json: { ok: true } } });

// ---------------------------------------------------------------------------
// 0. CLI argument parsing for archive-self, project close, uninstall
// ---------------------------------------------------------------------------
test('parseArgs rejects extra positionals and unknown options for archive-self, project close, uninstall', async () => {
  await withTempHome(async (tmp) => {
    const id = uid(1);
    const badArgvs = [
      ['archive-self', id],
      ['archive-self', '--yes'],
      ['archive-self', '--all'],
      ['project'],
      ['project', 'open'],
      ['project', 'close', 'extra'],
      ['project', 'close', '--yes'],
      ['project', 'close', '--limit', '5'],
      ['uninstall', 'extra'],
      ['uninstall', '--yes'],
      ['uninstall', '--all'],
    ];
    for (const argv of badArgvs) {
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: id } });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, argv.join(' '));
      assert.equal(e.calls.length, 0);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.execCalls.length, 0);
    }

    const archiveRoutes = {
      [`GET /api/v0/sessions/${id}`]: sessionDetail(id, { computerId: COMP_A }),
      [`DELETE /api/v0/sessions/${id}?computerId=${COMP_A}`]: { status: 204, text: '' },
      [`GET /api/v0/sessions/${id}?computerId=${COMP_A}`]: { status: 404, json: { error: 'gone' } },
    };
    const validCases = [
      {
        argv: ['archive-self'],
        expected: EXIT.OK,
        check: (e) => assert.equal(e.out[0], `archive-self: archived ${id}`),
      },
      {
        argv: ['archive-self', '--dry'],
        expected: EXIT.OK,
        check: (e) => assert.ok(e.out.includes('dry: would run archive-self')),
      },
      {
        argv: ['archive-self', '--json'],
        expected: EXIT.OK,
        check: (e) => assert.deepEqual(JSON.parse(e.out[0]), { archived: true, sessionId: id, already: false }),
      },
      {
        argv: ['project', 'close'],
        expected: EXIT.REJECTED,
        check: (e) => assert.match(e.err[0], /^NO_PROJECT:/),
      },
      {
        argv: ['project', 'close', '--dry'],
        expected: EXIT.REJECTED,
        check: (e) => assert.match(e.err[0], /^NO_PROJECT:/),
      },
      {
        argv: ['project', 'close', '--json'],
        expected: EXIT.REJECTED,
        check: (e) => assert.match(e.err[0], /^NO_PROJECT:/),
      },
      {
        argv: ['uninstall'],
        expected: EXIT.OK,
        check: (e) => {
          assert.equal(e.execCalls.length, 1);
          assert.ok(e.out.includes(`uninstall: done; state folder kept: ${e.stateDir}`));
        },
      },
      {
        argv: ['uninstall', '--dry'],
        expected: EXIT.OK,
        check: (e) => {
          assert.equal(e.execCalls.length, 0);
          assert.ok(e.out.includes(`dry: would run droid ${UNINSTALL_ARGS.join(' ')}`));
        },
      },
      {
        argv: ['uninstall', '--json'],
        expected: EXIT.OK,
        check: (e) => {
          assert.equal(e.execCalls.length, 1);
          assert.deepEqual(JSON.parse(e.out[0]), { uninstalled: true, stateDir: e.stateDir });
        },
      },
    ];
    for (const { argv, expected, check } of validCases) {
      await withTempHome(async (caseHome) => {
        const e = makeEnv(caseHome, {
          env: { FACTORY_SESSION_ID: id },
          routes: archiveRoutes,
          execFile: async () => ({ stdout: '', stderr: '' }),
        });
        const code = await runCli(argv, e.deps);
        assert.notEqual(code, EXIT.USAGE, argv.join(' '));
        assert.equal(code, expected, argv.join(' '));
        for (const line of e.err.flatMap((s) => s.split('\n'))) {
          assert.ok(!line.startsWith('usage:'), `${argv.join(' ')}: unexpected usage stderr: ${line}`);
        }
        check(e);
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 1. archive-self preconditions, confirmation matrix, dry-run, closed project
// ---------------------------------------------------------------------------
test('archive-self checks roles, host, DELETE/GET confirmation, dry-run, and only deletes own id', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2), freeId = uid(3);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const { stateDir: mainState } = await setupActiveProject(mainHome, mainId, { title: 'MainProj', clock });
      await attachChildViaAssign({
        mainHome, childHome, mainId, childId, childTitle: 'Worker', clock,
      });
      const childState = path.join(childHome, STATE_DIR_NAME);

      // Active main -> exit 7 ACTIVE_ROLE, 0 requests, bytes unchanged
      const snapMainBefore = await snapshotTree(mainState);
      const eMain = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['archive-self'], eMain.deps), EXIT.REJECTED);
      assert.match(eMain.err[0], /ACTIVE_ROLE: Session is the main of active project "MainProj"; run: wsr project close/);
      assert.equal(eMain.calls.length, 0);
      assert.equal(eMain.fsMutating.length, 0);
      assert.deepEqual(await snapshotTree(mainState), snapMainBefore);

      // Assigned child (membership) -> exit 7 ACTIVE_ROLE, 0 requests, bytes unchanged
      const snapChildBefore = await snapshotTree(childState);
      const eChild = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId } });
      assert.equal(await runCli(['archive-self'], eChild.deps), EXIT.REJECTED);
      assert.match(eChild.err[0], /ACTIVE_ROLE: Session is a member of project "MainProj"; wait for the release or run: wsr detach/);
      assert.equal(eChild.calls.length, 0);
      assert.equal(eChild.fsMutating.length, 0);
      assert.deepEqual(await snapshotTree(childState), snapChildBefore);

      // Missing / invalid FACTORY_SESSION_ID -> exit 7 NO_SESSION, 0 requests
      for (const badId of [undefined, '', 'not-a-uuid']) {
        const eBad = makeEnv(childHome, { clock, env: badId === undefined ? {} : { FACTORY_SESSION_ID: badId } });
        assert.equal(await runCli(['archive-self'], eBad.deps), EXIT.REJECTED);
        assert.match(eBad.err[0], /^NO_SESSION:/);
        assert.equal(eBad.calls.length, 0);
      }

      // Release child via real team release + receive RELEASE -> membership cleared
      let relBody = null;
      const eRel = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
            relBody = rec.body.text;
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['team', 'release', 'Worker'], eRel.deps), EXIT.OK);
      let relAck = null;
      const eChildRel = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
            relAck = rec.body.text;
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['receive', relBody], eChildRel.deps), EXIT.OK);
      assert.equal(await runCli(['receive', relAck], makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);

      // Stored host differs -> exit 7 WRONG_HOST, 0 DELETE
      await fsp.writeFile(
        path.join(childState, 'config.json'),
        JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: COMP_A }, null, 2) + '\n',
        'utf8',
      );
      const eWrongHost = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: { [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }) },
      });
      assert.equal(await runCli(['archive-self'], eWrongHost.deps), EXIT.REJECTED);
      assert.match(eWrongHost.err[0], /WRONG_HOST: Stored host does not match session host/);
      assert.equal(eWrongHost.deletes().length, 0);

      // Fix stored host to COMP_B
      await fsp.writeFile(
        path.join(childState, 'config.json'),
        JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: COMP_B }, null, 2) + '\n',
        'utf8',
      );

      // --dry on archive-self -> 0 DELETE, 0 writes
      const snapChildDry = await snapshotTree(childState);
      const eDry = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: { [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }) },
      });
      assert.equal(await runCli(['archive-self', '--dry'], eDry.deps), EXIT.OK);
      assert.equal(eDry.deletes().length, 0);
      assert.equal(eDry.fsMutating.length, 0);
      assert.ok(eDry.out.includes('dry: would run archive-self'));
      assert.deepEqual(await snapshotTree(childState), snapChildDry);

      const assertOnlyOwnDeletes = (calls, expectedId) => {
        for (const c of calls.filter((x) => x.method === 'DELETE')) {
          assert.equal(c.path, `/api/v0/sessions/${expectedId}`);
          assert.ok(!c.url.includes(mainId) || expectedId === mainId);
        }
      };

      // Released child: DELETE 204 + GET 404 -> exit 0
      const eOk = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 204, text: '' },
          [`GET /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 404, json: { error: 'gone' } },
        },
      });
      assert.equal(await runCli(['archive-self'], eOk.deps), EXIT.OK);
      assert.equal(eOk.out[0], `archive-self: archived ${childId}`);
      assert.equal(eOk.deletes().length, 1);
      assertOnlyOwnDeletes(eOk.calls, childId);

      // DELETE 404 + GET 404 -> exit 0 already archived (and --json)
      const eAlready = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 404, json: { error: 'not found' } },
          [`GET /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 404, json: { error: 'not found' } },
        },
      });
      assert.equal(await runCli(['archive-self'], eAlready.deps), EXIT.OK);
      assert.equal(eAlready.out[0], `archive-self: already archived ${childId}`);
      assertOnlyOwnDeletes(eAlready.calls, childId);

      const eAlreadyJson = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 404, json: { error: 'not found' } },
          [`GET /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 404, json: { error: 'not found' } },
        },
      });
      assert.equal(await runCli(['archive-self', '--json'], eAlreadyJson.deps), EXIT.OK);
      assert.deepEqual(JSON.parse(eAlreadyJson.out[0]), { archived: true, sessionId: childId, already: true });

      // DELETE 500 -> exit 1 manual-archive hint naming ownId, 0 further GET after DELETE
      const e500 = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 500, json: { error: 'boom' } },
          [`GET /api/v0/sessions/${childId}?computerId=${COMP_B}`]: () => {
            throw new Error('must not call GET after DELETE 500');
          },
        },
      });
      assert.equal(await runCli(['archive-self'], e500.deps), EXIT.FAIL);
      assert.match(
        e500.err[0],
        new RegExp(`^archive-self: archiving not confirmed \\(.*500.*\\); archive this session manually in the Factory app: ${childId}$`),
      );
      assert.equal(e500.calls.filter((c) => c.method === 'GET' && c.query.includes('computerId')).length, 0);
      assertOnlyOwnDeletes(e500.calls, childId);

      // DELETE 204 + GET 200 -> exit 1 hint (session still present)
      const eStill = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${childId}?computerId=${COMP_B}`]: { status: 204, text: '' },
          [`GET /api/v0/sessions/${childId}?computerId=${COMP_B}`]: sessionDetail(childId, { computerId: COMP_B }),
        },
      });
      assert.equal(await runCli(['archive-self', '--json'], eStill.deps), EXIT.FAIL);
      assert.deepEqual(JSON.parse(eStill.out[0]), { archived: false, sessionId: childId, already: false });
      assert.match(
        eStill.err[0],
        new RegExp(`^archive-self: archiving not confirmed \\(session still present\\); archive this session manually in the Factory app: ${childId}$`),
      );
      assertOnlyOwnDeletes(eStill.calls, childId);

      // Timeout and network error on DELETE -> exit 1 hint, 0 GET after DELETE
      const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
      const eTimeout = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${childId}?computerId=${COMP_B}`]: abortErr,
        },
      });
      assert.equal(await runCli(['archive-self'], eTimeout.deps), EXIT.FAIL);
      assert.match(eTimeout.err[0], new RegExp(`timed out.*${childId}`));
      assert.equal(eTimeout.calls.filter((c) => c.method === 'GET').length, 1);

      const netErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      const eNet = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${childId}?computerId=${COMP_B}`]: netErr,
        },
      });
      assert.equal(await runCli(['archive-self'], eNet.deps), EXIT.FAIL);
      assert.match(eNet.err[0], new RegExp(`Network error.*${childId}`));
      assert.equal(eNet.calls.filter((c) => c.method === 'GET').length, 1);

      // Fresh session with no membership file at all -> exit 0
      const eFree = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: freeId },
        routes: {
          [`GET /api/v0/sessions/${freeId}`]: sessionDetail(freeId, { computerId: COMP_B }),
          [`DELETE /api/v0/sessions/${freeId}?computerId=${COMP_B}`]: { status: 200, json: { ok: true } },
          [`GET /api/v0/sessions/${freeId}?computerId=${COMP_B}`]: { status: 404, json: { error: 'gone' } },
        },
      });
      assert.equal(await runCli(['archive-self'], eFree.deps), EXIT.OK);
      assert.equal(eFree.out[0], `archive-self: archived ${freeId}`);
      assertOnlyOwnDeletes(eFree.calls, freeId);

      // Close main project -> main of CLOSED project may archive (exit 0)
      assert.equal(await runCli(['project', 'close'], makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
      const eMainClosed = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          [`GET /api/v0/sessions/${mainId}`]: sessionDetail(mainId, { computerId: COMP_A }),
          [`DELETE /api/v0/sessions/${mainId}?computerId=${COMP_A}`]: { status: 204, text: '' },
          [`GET /api/v0/sessions/${mainId}?computerId=${COMP_A}`]: { status: 404, json: { error: 'gone' } },
        },
      });
      assert.equal(await runCli(['archive-self'], eMainClosed.deps), EXIT.OK);
      assert.equal(eMainClosed.out[0], `archive-self: archived ${mainId}`);
      assertOnlyOwnDeletes(eMainClosed.calls, mainId);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. project close: ACTIVE blocking -> release -> close -> team show / start + all seat states
// ---------------------------------------------------------------------------
test('project close blocks on open seats, lists every state in text and json, closes when clean, allows new start', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const t0 = '2026-05-01T12:00:00.000Z';
      const clock = { t: Date.parse(t0) };
      const { stateDir, proj: initialProj } = await setupActiveProject(mainHome, mainId, { title: 'CloseProj', clock });
      await attachChildViaAssign({ mainHome, childHome, mainId, childId, childTitle: 'AlphaSeat', clock });

      // Close with ACTIVE child -> exit 7 OPEN_SEATS, list with wsr team release, bytes unchanged
      const beforeBlock = await snapshotTree(stateDir);
      const eBlk = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['project', 'close'], eBlk.deps), EXIT.REJECTED);
      assert.equal(eBlk.out[0], 'close: project "CloseProj" has 1 open seats');
      assert.match(eBlk.out[1], /^close: seat [0-9a-f]{8} ACTIVE name="AlphaSeat": run: wsr team release AlphaSeat$/);
      assert.match(eBlk.err[0], /^OPEN_SEATS: Project has open seats$/);
      assert.deepEqual(await snapshotTree(stateDir), beforeBlock);

      // Release -> child receives RELEASE -> main receives ACK -> RELEASED
      let relBody = null;
      const eRel = makeEnv(mainHome, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
            relBody = rec.body.text;
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['team', 'release', 'AlphaSeat'], eRel.deps), EXIT.OK);
      let ackBody = null;
      const eCh = makeEnv(childHome, {
        clock, env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
            ackBody = rec.body.text;
            return { status: 200, json: { ok: true } };
          },
        },
      });
      assert.equal(await runCli(['receive', relBody], eCh.deps), EXIT.OK);
      assert.equal(await runCli(['receive', ackBody], makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);

      // Close -> exit 0, status CLOSED, file kept
      const eClose = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK);
      assert.equal(eClose.out[0], 'close: project "CloseProj" closed');
      const closedProj = await readOnlyProject(stateDir);
      assert.equal(closedProj.status, 'CLOSED');
      assert.equal(closedProj.closedAt, new Date(clock.t).toISOString());

      // team show after close -> exit 7 NO_PROJECT
      const eShow = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['team', 'show', 'AlphaSeat'], eShow.deps), EXIT.REJECTED);
      assert.match(eShow.err[0], /^NO_PROJECT:/);

      // wsr start creates a new project
      const eStart2 = makeEnv(mainHome, {
        clock, uuidStart: 500, env: { FACTORY_SESSION_ID: mainId },
        routes: standardRoutes(mainId, { title: 'SecondProj' }),
      });
      assert.equal(await runCli(['start'], eStart2.deps), EXIT.OK);
      const files = (await fsp.readdir(path.join(stateDir, 'projects'))).filter((f) => f.endsWith('.json')).sort();
      assert.equal(files.length, 2);
      const allProjs = await Promise.all(
        files.map(async (f) => JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', f), 'utf8'))),
      );
      const p2 = allProjs.find((p) => p.projectId !== initialProj.projectId);
      assert.equal(p2.status, 'ACTIVE');
      assert.equal(p2.name, 'SecondProj');

      // Seed every seat state (blocking + non-blocking) on SecondProj and verify text & --json
      const dlAssignOpen = new Date(clock.t + 60 * MIN).toISOString();
      const dlAssignEnded = new Date(clock.t + 60 * MIN).toISOString();
      const dlReleaseOpen = new Date(clock.t + 60 * MIN).toISOString();
      p2.slots = [
        { roleId: roleUid('11111111', 1), name: 'SStarting', state: 'STARTING', sessionId: null, events: [] },
        { roleId: roleUid('22222222', 2), name: 'SUnclear', state: 'UNCLEAR', sessionId: null, events: [] },
        { roleId: roleUid('33333333', 3), name: 'SModel', state: 'MODEL', sessionId: uid(30), events: [] },
        { roleId: roleUid('44444444', 4), name: 'SMFail', state: 'MODEL_FAILED', sessionId: uid(31), events: [] },
        { roleId: roleUid('55555555', 5), name: 'SActive', state: 'ACTIVE', sessionId: uid(32), events: [] },
        {
          roleId: roleUid('66666666', 6), name: 'SAssignOpen', state: 'ASSIGNING', sessionId: uid(33),
          events: [makeSlotEv(p2, {
            typ: 'ASSIGN', eventId: uid(601), roleId: roleUid('66666666', 6),
            sessionId: uid(33), name: 'SAssignOpen', at: t0, deadlineAt: dlAssignOpen,
          })],
        },
        {
          roleId: roleUid('77777777', 7), name: 'SAssignEnd', state: 'ASSIGNING', sessionId: uid(34),
          events: [makeSlotEv(p2, {
            typ: 'ASSIGN', eventId: uid(602), roleId: roleUid('77777777', 7),
            sessionId: uid(34), name: 'SAssignEnd', at: t0, deadlineAt: null,
            state: 'DONE', endState: 'FAILED(NO_ACCESS)',
          })],
        },
        {
          roleId: roleUid('88888888', 8), name: 'SReleaseOpen', state: 'RELEASING', sessionId: uid(35),
          events: [makeSlotEv(p2, {
            typ: 'RELEASE', eventId: uid(603), roleId: roleUid('88888888', 8),
            sessionId: uid(35), name: 'SReleaseOpen', at: t0, deadlineAt: dlReleaseOpen,
          })],
        },
        { roleId: roleUid('99999999', 9), name: 'SReleaseNone', state: 'RELEASING', sessionId: uid(36), events: [] },
        // Non-blocking states:
        { roleId: roleUid('aaaaaaaa', 10), name: 'SDraft', state: 'DRAFT', sessionId: null, events: [] },
        { roleId: roleUid('bbbbbbbb', 11), name: 'SDiscarded', state: 'DISCARDED', sessionId: null, events: [] },
        { roleId: roleUid('cccccccc', 12), name: 'SReleased', state: 'RELEASED', sessionId: uid(37), events: [] },
      ];
      await writeProjectFile(stateDir, p2);

      const eAllTxt = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['project', 'close'], eAllTxt.deps), EXIT.REJECTED);
      assert.deepEqual(eAllTxt.out, [
        'close: project "SecondProj" has 9 open seats',
        'close: seat 11111111 UNCLEAR name="SStarting": run: wsr team drop SStarting',
        'close: seat 22222222 UNCLEAR name="SUnclear": run: wsr team drop SUnclear',
        'close: seat 33333333 MODEL name="SModel": run: wsr team continue SModel --force (ask the user first) or wsr team drop SModel',
        'close: seat 44444444 MODEL_FAILED name="SMFail": run: wsr team continue SMFail --force (ask the user first) or wsr team drop SMFail',
        'close: seat 55555555 ACTIVE name="SActive": run: wsr team release SActive',
        `close: seat 66666666 ASSIGNING name="SAssignOpen": assignment expires at ${dlAssignOpen}`,
        `close: seat 77777777 ASSIGNING name="SAssignEnd": release starts at ${dlAssignEnded}`,
        `close: seat 88888888 RELEASING name="SReleaseOpen": release expires at ${dlReleaseOpen}`,
        'close: seat 99999999 RELEASING name="SReleaseNone": release not yet sent',
      ]);

      const eAllJson = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['project', 'close', '--json'], eAllJson.deps), EXIT.REJECTED);
      const parsed = JSON.parse(eAllJson.out[0]);
      assert.equal(parsed.closed, false);
      assert.equal(parsed.projectId, p2.projectId);
      assert.equal(parsed.seats.length, 9);
      assert.deepEqual(parsed.seats.map((s) => s.slot8), [
        '11111111', '22222222', '33333333', '44444444', '55555555',
        '66666666', '77777777', '88888888', '99999999',
      ]);
      assert.equal(parsed.seats[5].deadlineAt, dlAssignOpen);
      assert.equal(parsed.seats[6].deadlineAt, dlAssignEnded);
      assert.equal(parsed.seats[7].deadlineAt, dlReleaseOpen);
      assert.equal(parsed.seats[8].deadlineAt, null);

      // Keep only DRAFT, DISCARDED, RELEASED -> closes cleanly with --json
      p2.slots = p2.slots.slice(9);
      await writeProjectFile(stateDir, p2);
      const eCloseJson = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['project', 'close', '--json'], eCloseJson.deps), EXIT.OK);
      assert.deepEqual(JSON.parse(eCloseJson.out[0]), { closed: true, projectId: p2.projectId });
    });
  });
});

// ---------------------------------------------------------------------------
// 3. E2E rollback: start -> team add wrong model -> team drop -> close -> uninstall
// ---------------------------------------------------------------------------
test('e2e rollback: wrong model -> drop -> close -> uninstall calls droid once with clean env', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { title: 'RollbackProj', clock });
    await fsp.writeFile(
      path.join(stateDir, 'catalog.json'),
      JSON.stringify({
        formatVersion: 1,
        templates: [{ id: 'worker', title: 'WorkerSeat', text: 'Work instructions' }],
      }) + '\n',
      'utf8',
    );

    // team add with model check staying wrong -> MODEL_FAILED, 0 ASSIGN/WORK
    let checkHeader = null;
    const eAdd = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A } },
        [`PATCH /api/v0/sessions/${childId}`]: { status: 200, json: { ok: true } },
        [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
          checkHeader = rec.body.text.split('\n')[0];
          return { status: 200, json: { ok: true } };
        },
        [`GET /api/v0/sessions/${childId}/messages`]: () => ({
          status: 200,
          json: {
            messages: [
              { role: 'user', seq: 1, text: checkHeader },
              { role: 'assistant', seq: 2, text: 'ok', modelId: 'model-wrong' },
            ],
            pagination: { hasMore: false },
          },
        }),
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--template', 'worker', '--model', 'model-orch', '--agent-model', 'model-agent'], eAdd.deps),
      EXIT.FAIL,
    );
    const pAfterAdd = await readOnlyProject(stateDir);
    assert.equal(pAfterAdd.slots[0].state, 'MODEL_FAILED');
    const msgPosts = eAdd.posts().filter((c) => c.path.includes('/messages'));
    assert.equal(msgPosts.length, 1);
    assert.match(msgPosts[0].body.text, /^\[wsr\/1 CHECK /);

    // team drop -> DISCARDED
    const eDrop = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'drop', 'WorkerSeat'], eDrop.deps), EXIT.OK);
    assert.equal((await readOnlyProject(stateDir)).slots[0].state, 'DISCARDED');

    // project close -> exit 0
    const eClose = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK);

    // uninstall -> execFile called once with absolute droid path, exact args, windowsHide, no FACTORY_API_KEY (any case)
    const eUn = makeEnv(tmp, {
      clock,
      env: { FACTORY_API_KEY: FAKE_KEY, factory_api_key: 'lower-secret', OTHER_VAR: 'keep-me' },
      execFile: async () => ({ stdout: 'uninstalled ok\n', stderr: '' }),
    });
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.OK);
    assert.equal(eUn.execCalls.length, 1);
    const call = eUn.execCalls[0];
    assert.equal(call.cmd, defaultProg);
    assert.deepEqual(call.args, UNINSTALL_ARGS);
    assert.equal(call.opts.windowsHide, true);
    assert.equal(call.opts.timeout, 120000);
    assert.equal(call.opts.maxBuffer, 4194304);
    assert.equal(
      Object.keys(call.opts.env).some((k) => /^FACTORY_API_KEY$/i.test(k)),
      false,
    );
    assert.equal(call.opts.env.OTHER_VAR, 'keep-me');
    assert.ok(eUn.out.includes('uninstalled ok'));
    assert.ok(eUn.out.some((l) => l === `uninstall: done; state folder kept: ${stateDir}`));
    assert.ok((await fsp.stat(stateDir)).isDirectory());
  });
});

// ---------------------------------------------------------------------------
// 4. Lost ASSIGN ACK -> close at +61 min -> RELEASING + RELEASE -> close before deadline -> close at RELEASE deadline
// ---------------------------------------------------------------------------
test('lost ASSIGN ACK resolved across project close calls without duplicate final sends', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir } = await setupActiveProject(mainHome, mainId, { title: 'LostAckProj', clock });

    const wf = path.join(mainHome, 'w.txt');
    await fsp.writeFile(wf, 'task', 'utf8');
    let assignText = null;
    const eAdd = makeEnv(mainHome, {
      clock, uuidStart: 200, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'GhostChild' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'GhostChild', computerId: COMP_B }),
        [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
          assignText = rec.body.text;
          return { status: 200, json: { ok: true } };
        },
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps),
      EXIT.OK,
    );

    // No call in between; jump to first attempt + 61 min -> first follow-up is project close
    clock.t = Date.parse(t0) + 61 * MIN;
    const eClose1 = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        [`GET /api/v0/sessions/${childId}/messages`]: {
          status: 200, json: { messages: [{ role: 'user', text: assignText }] },
        },
        ...okPost(childId),
      },
    });
    assert.equal(await runCli(['project', 'close'], eClose1.deps), EXIT.REJECTED);
    assert.equal(eClose1.posts().length, 1);
    assert.match(eClose1.posts()[0].body.text, /^\[wsr\/1 RELEASE /);
    const p1 = await readOnlyProject(stateDir);
    assert.equal(p1.slots[0].state, 'RELEASING');
    const relEv = p1.slots[0].events.find((e) => e.typ === 'RELEASE');
    assert.ok(relEv.deadlineAt);
    assert.ok(eClose1.out.some((l) => l.includes(`RELEASING name="GhostChild": release expires at ${relEv.deadlineAt}`)));

    // Call close again before the RELEASE deadline (+5 min) -> exit 7, 0 POST of final event
    clock.t = Date.parse(t0) + 66 * MIN;
    const eClose2 = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eClose2.deps), EXIT.REJECTED);
    assert.equal(eClose2.posts().length, 0);

    // Advance clock to RELEASE deadline -> one close finishes RELEASE, RELEASED, CLOSED, exit 0
    clock.t = Date.parse(relEv.deadlineAt);
    const eClose3 = makeEnv(mainHome, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        [`GET /api/v0/sessions/${childId}/messages`]: { status: 403, json: { error: 'denied' } },
      },
    });
    assert.equal(await runCli(['project', 'close'], eClose3.deps), EXIT.OK);
    assert.equal(eClose3.posts().length, 0);
    const p3 = await readOnlyProject(stateDir);
    assert.equal(p3.slots[0].state, 'RELEASED');
    assert.equal(p3.status, 'CLOSED');
    assert.ok(eClose3.out.includes('close: project "LostAckProj" closed'));
  });
});

// ---------------------------------------------------------------------------
// 5. Crash after saving MODEL (EIO on next rename) -> team drop -> close without unlock
// ---------------------------------------------------------------------------
test('crash in MODEL before CHECK result recovers via team drop and project close without unlock', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { title: 'CrashModelProj', clock });
    await fsp.writeFile(
      path.join(stateDir, 'catalog.json'),
      JSON.stringify({
        formatVersion: 1,
        templates: [{ id: 'dev', title: 'DevSeat', text: 'Build it' }],
      }) + '\n',
      'utf8',
    );

    // Inject EIO on the first rename after MODEL is saved (project.mjs:386)
    let started = false;
    let renamesAfterStart = 0;
    const eCrash = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': () => {
          started = true;
          return { status: 201, json: { sessionId: childId, computerId: COMP_A } };
        },
      },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (started) {
            renamesAfterStart += 1;
            if (renamesAfterStart === 2) {
              throw Object.assign(new Error('simulated crash'), { code: 'EIO' });
            }
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], eCrash.deps),
      EXIT.NOT_WRITABLE,
    );
    assert.equal((await readOnlyProject(stateDir)).slots[0].state, 'MODEL');

    // No lock left behind -> team drop -> project close exit 0 directly without unlock
    assert.equal(await runCli(['team', 'drop', 'DevSeat'], makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
    assert.equal(await runCli(['project', 'close'], makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
    assert.equal((await readOnlyProject(stateDir)).status, 'CLOSED');
  });
});

// ---------------------------------------------------------------------------
// 6. Held OS lock blocks close with 0 writes -> release enables close -> uninstall
// ---------------------------------------------------------------------------
test('held OS lock blocks close with 0 writes; releasing it enables close and uninstall', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { title: 'LockProj', clock });

    const holder = await acquireLock(stateDir, {
      fs: fsp, platform: process.platform, randomUUID: () => uid(999),
    });
    try {
      const snapBefore = await snapshotTree(stateDir);

      const eLocked = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, lockWaitMs: 500 });
      assert.equal(await runCli(['project', 'close'], eLocked.deps), EXIT.REJECTED);
      assert.match(eLocked.err[0], /^LOCK_BUSY:/);
      assert.equal(eLocked.fsMutating.length, 0);
      assert.deepEqual(await snapshotTree(stateDir), snapBefore);
    } finally {
      await holder.release();
    }

    assert.equal(await runCli(['project', 'close'], makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);

    const eUn = makeEnv(tmp, { clock, execFile: async () => ({ stdout: '', stderr: '' }) });
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.OK);
    assert.equal(eUn.execCalls.length, 1);
  });
});

// ---------------------------------------------------------------------------
// 7. uninstall: active project, active membership, open outbox, non-zero droid, missing/relative PATH
// ---------------------------------------------------------------------------
test('uninstall blocks on active project/membership, runs with free outbox, handles droid errors and PATH rules', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), targetId = uid(9);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { title: 'ActiveProj', clock });

    // Active project -> exit 7 ACTIVE, 0 execFile
    const eActProj = makeEnv(tmp, { clock });
    assert.equal(await runCli(['uninstall'], eActProj.deps), EXIT.REJECTED);
    assert.equal(
      eActProj.out[0],
      `uninstall: project "ActiveProj" (${proj.projectId.slice(0, 8)}) is active: run wsr project close in its main session`,
    );
    assert.match(eActProj.err[0], /^ACTIVE: Active project or membership on this host$/);
    assert.equal(eActProj.execCalls.length, 0);

    // Also verify --json blocker output
    const eActJson = makeEnv(tmp, { clock });
    assert.equal(await runCli(['uninstall', '--json'], eActJson.deps), EXIT.REJECTED);
    const blkJson = JSON.parse(eActJson.out[0]);
    assert.equal(blkJson.uninstalled, false);
    assert.equal(blkJson.projects.length, 1);
    assert.equal(blkJson.projects[0].projectId, proj.projectId);
    assert.equal(eActJson.execCalls.length, 0);

    // Close project, add active membership session file -> exit 7 ACTIVE, 0 execFile
    assert.equal(await runCli(['project', 'close'], makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
    await fsp.mkdir(path.join(stateDir, 'sessions'), { recursive: true });
    const sessPath = path.join(stateDir, 'sessions', `${childId}.json`);
    await fsp.writeFile(
      sessPath,
      JSON.stringify({
        formatVersion: FORMAT_VERSION,
        membership: {
          projectId: proj.projectId, roleId: roleUid('abcd1234', 1),
          mainSessionId: mainId, mainHost: COMP_A, projectName: 'MemberProj',
        },
        ledger: {},
      }) + '\n',
      'utf8',
    );
    const eActMem = makeEnv(tmp, { clock });
    assert.equal(await runCli(['uninstall'], eActMem.deps), EXIT.REJECTED);
    assert.equal(
      eActMem.out[0],
      `uninstall: session ${childId.slice(0, 8)} is a member of "MemberProj": wait for the release or run wsr detach in that session`,
    );
    assert.match(eActMem.err[0], /^ACTIVE:/);
    assert.equal(eActMem.execCalls.length, 0);

    // Clear membership and seed a due free outbox event -> due event processed AND execFile runs once
    await fsp.writeFile(
      sessPath,
      JSON.stringify({ formatVersion: FORMAT_VERSION, membership: null, ledger: {} }) + '\n',
      'utf8',
    );
    await writeOutboxEvent(stateDir, makeOutboxRetryEv(uid(50), targetId, 'FreeTarget', t0));
    clock.t = Date.parse(t0) + 15 * MIN;
    const eOutbox = makeEnv(tmp, {
      clock,
      routes: okPost(targetId),
      execFile: async () => ({ stdout: 'plugin removed\n', stderr: '' }),
    });
    assert.equal(await runCli(['uninstall'], eOutbox.deps), EXIT.OK);
    assert.equal(eOutbox.posts().length, 1);
    assert.equal(eOutbox.execCalls.length, 1);
    assert.ok(eOutbox.out.includes('plugin removed'));

    // droid ends non-zero -> exit 1 with its output passed through
    const eFail = makeEnv(tmp, {
      clock,
      execFile: async () => {
        const err = new Error('failed');
        err.code = 2;
        err.stdout = 'partial stdout\n';
        err.stderr = 'fatal stderr\n';
        throw err;
      },
    });
    assert.equal(await runCli(['uninstall'], eFail.deps), EXIT.FAIL);
    assert.ok(eFail.out.includes('partial stdout'));
    assert.ok(eFail.err.includes('fatal stderr'));
    assert.ok(eFail.err.includes('uninstall: droid plugin uninstall failed (exit 2)'));
    assert.ok((await fsp.stat(stateDir)).isDirectory());

    // droid not in PATH, even when droid(.exe) exists in cwd / relative PATH entry -> exit 1, 0 execFile
    const relDir = path.join(tmp, 'rel-bin');
    await fsp.mkdir(relDir, { recursive: true });
    const binName = process.platform === 'win32' ? 'droid.exe' : 'droid';
    await fsp.writeFile(path.join(relDir, binName), 'fake', 'utf8');
    await fsp.writeFile(path.join(tmp, binName), 'fake', 'utf8');
    const sep = process.platform === 'win32' ? ';' : ':';
    const eNoPath = makeEnv(tmp, {
      clock,
      includeDefaultProg: false,
      env: { PATH: `.${sep}rel-bin${sep}${path.join(tmp, 'empty-abs')}` },
    });
    assert.equal(await runCli(['uninstall'], eNoPath.deps), EXIT.FAIL);
    assert.equal(eNoPath.err[0], 'uninstall: droid program not found in PATH');
    assert.equal(eNoPath.execCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 8. Retry cap: close processes all 12 due seat retries, status only 10; outbox stays capped at 10
// ---------------------------------------------------------------------------
test('project close processes all 12 due seat retries while status processes 10 and outbox retries stay capped at 10', async () => {
  const seed12SeatRetries = async (tmp, mainId, t0) => {
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { title: 'CapProj', clock });
    proj.slots = [];
    for (let i = 1; i <= 12; i += 1) {
      const rid = roleUid(i.toString(16).padStart(8, '0'), i);
      const sid = uid(100 + i);
      proj.slots.push({
        roleId: rid, name: `Seat${i}`, state: 'ACTIVE', sessionId: sid, hostComputerId: COMP_A,
        models: { orchestrator: null, agent: null }, workText: 'w',
        events: [makeSlotEv(proj, {
          typ: 'WORK', eventId: uid(200 + i), roleId: rid, sessionId: sid, name: `Seat${i}`, at: t0,
        })],
      });
    }
    await writeProjectFile(stateDir, proj);
    return { stateDir, proj };
  };

  const t0 = '2026-05-01T12:00:00.000Z';

  // Part A: wsr status processes only 10 of 12 due seat retries
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    await seed12SeatRetries(tmp, mainId, t0);
    const clock = { t: Date.parse(t0) + 15 * MIN };
    const eStatus = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
    assert.equal(eStatus.posts().length, 10);
  });

  // Part B: wsr project close processes ALL 12 due seat retries in one call
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    await seed12SeatRetries(tmp, mainId, t0);
    const clock = { t: Date.parse(t0) + 15 * MIN };
    const eClose = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.REJECTED);
    assert.equal(eClose.posts().length, 12);
  });

  // Part C: 12 due OUTBOX retries (free targets) -> project close processes only 10
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const clock = { t: Date.parse(t0) };
    const { stateDir } = await setupActiveProject(tmp, mainId, { title: 'OutboxCapProj', clock });
    for (let i = 1; i <= 12; i += 1) {
      await writeOutboxEvent(stateDir, makeOutboxRetryEv(uid(300 + i), uid(400 + i), `Free${i}`, t0));
    }
    clock.t = Date.parse(t0) + 15 * MIN;
    const eClose = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK);
    assert.equal(eClose.posts().length, 10);
  });
});

// ---------------------------------------------------------------------------
// 9. --dry for project close and uninstall with due events: 0 network/exec/writes, due lines shown
// ---------------------------------------------------------------------------
test('dry-run for project close and uninstall lists due events with 0 writes, 0 network writes, and 0 execFile', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { title: 'DryProj', clock });
    // Seed 12 due slot retries + 1 due outbox retry
    proj.slots = [];
    for (let i = 1; i <= 12; i += 1) {
      const rid = roleUid(i.toString(16).padStart(8, '0'), i);
      const sid = uid(100 + i);
      proj.slots.push({
        roleId: rid, name: `DrySeat${i}`, state: 'ACTIVE', sessionId: sid, hostComputerId: COMP_A,
        models: { orchestrator: null, agent: null }, workText: 'w',
        events: [makeSlotEv(proj, {
          typ: 'WORK', eventId: uid(200 + i), roleId: rid, sessionId: sid, name: `DrySeat${i}`, at: t0,
        })],
      });
    }
    await writeProjectFile(stateDir, proj);
    await writeOutboxEvent(stateDir, makeOutboxRetryEv(uid(900), uid(901), 'DryOutbox', t0));

    clock.t = Date.parse(t0) + 15 * MIN;
    const snapCloseBefore = await snapshotTree(stateDir);
    const eCloseDry = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close', '--dry'], eCloseDry.deps), EXIT.OK);
    assert.equal(eCloseDry.posts().length, 0);
    assert.equal(eCloseDry.patches().length, 0);
    assert.equal(eCloseDry.deletes().length, 0);
    assert.equal(eCloseDry.execCalls.length, 0);
    assert.equal(eCloseDry.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), snapCloseBefore);
    // 1 outbox + all 12 slot retries (unlimited budget) = 13 due events
    assert.equal(eCloseDry.out[0], 'dry: due events: 13');
    assert.equal(eCloseDry.out.at(-1), 'dry: would run project close');

    // Close project (clear slots first) to test uninstall --dry with the due outbox event
    proj.slots = [];
    proj.status = 'CLOSED';
    await writeProjectFile(stateDir, proj);
    const snapUnBefore = await snapshotTree(stateDir);
    const eUnDry = makeEnv(tmp, { clock });
    assert.equal(await runCli(['uninstall', '--dry'], eUnDry.deps), EXIT.OK);
    assert.equal(eUnDry.posts().length, 0);
    assert.equal(eUnDry.patches().length, 0);
    assert.equal(eUnDry.deletes().length, 0);
    assert.equal(eUnDry.execCalls.length, 0);
    assert.equal(eUnDry.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), snapUnBefore);
    assert.equal(eUnDry.out[0], 'dry: due events: 1');
    assert.match(eUnDry.out[1], /DryOutbox/);
    assert.equal(
      eUnDry.out.at(-1),
      'dry: would run droid plugin uninstall workstream-router@droid-workstream-router --scope user',
    );
  });
});

// ---------------------------------------------------------------------------
// 10. Crash injection around close: project rename failure + crash after RELEASE save before POST
// ---------------------------------------------------------------------------
test('crash injection during close write and after RELEASE save before POST recovers cleanly', async () => {
  // Part A: rename of project file throws during close write -> exit 6, still active, next close succeeds
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { title: 'CrashClose', clock });
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const eFail = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (dst === projFile) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['project', 'close'], eFail.deps), EXIT.NOT_WRITABLE);
    assert.equal((await readOnlyProject(stateDir)).status, 'ACTIVE');

    const eOk = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close'], eOk.deps), EXIT.OK);
    assert.equal((await readOnlyProject(stateDir)).status, 'CLOSED');
  });

  // Part B: crash after RELEASE save (PLANNED) before its POST -> next close sends RELEASE once, never ASSIGN
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { title: 'CrashRelProj', clock });
    const rid = roleUid('deadbeef', 1);
    proj.slots = [{
      roleId: rid, name: 'CrashSeat', state: 'ASSIGNING', sessionId: childId, hostComputerId: COMP_B,
      models: { orchestrator: null, agent: null }, workText: 'w',
      events: [makeSlotEv(proj, {
        typ: 'ASSIGN', eventId: uid(701), roleId: rid, sessionId: childId, name: 'CrashSeat', at: t0,
      })],
    }];
    await writeProjectFile(stateDir, proj);
    const projFile = path.join(stateDir, 'projects', `${proj.projectId}.json`);

    // At +61 min: rename 1 saves ASSIGN DONE, rename 2 saves RELEASING+RELEASE(PLANNED), rename 3 (ATTEMPT) crashes!
    clock.t = Date.parse(t0) + 61 * MIN;
    let projRenames = 0;
    const eCrash = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        [`GET /api/v0/sessions/${childId}/messages`]: { status: 403, json: { error: 'denied' } },
        ...okPost(childId),
      },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (dst === projFile) {
            projRenames += 1;
            if (projRenames === 3) throw Object.assign(new Error('crash before POST'), { code: 'EIO' });
          }
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['project', 'close'], eCrash.deps), EXIT.NOT_WRITABLE);
    assert.equal(eCrash.posts().length, 0);
    const mid = await readOnlyProject(stateDir);
    assert.equal(mid.slots[0].state, 'RELEASING');
    assert.equal(mid.slots[0].events.find((e) => e.typ === 'ASSIGN').endState, 'UNVERIFIABLE');
    assert.equal(mid.slots[0].events.find((e) => e.typ === 'RELEASE').attempts.length, 0);

    // Next close sends RELEASE exactly once, never sends the final ASSIGN
    const eNext = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: okPost(childId),
    });
    assert.equal(await runCli(['project', 'close'], eNext.deps), EXIT.REJECTED);
    assert.equal(eNext.posts().length, 1);
    assert.match(eNext.posts()[0].body.text, /^\[wsr\/1 RELEASE /);
  });
});

// ---------------------------------------------------------------------------
// 11. Redaction across archive-self, project close, and uninstall
// ---------------------------------------------------------------------------
test('redacts API key, bearer token, and unsafe control chars in project name, seat name, and droid output', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const dirtyProj = `Proj ${FAKE_KEY} ${FAKE_BEARER}`;
    const dirtySeat = `Seat ${FAKE_KEY} ${FAKE_BEARER}`;
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { title: dirtyProj, clock });
    proj.slots = [{
      roleId: roleUid('cafebabe', 1), name: dirtySeat, state: 'ACTIVE',
      sessionId: childId, hostComputerId: COMP_A, events: [],
    }];
    await writeProjectFile(stateDir, proj);

    const assertClean = (e, label) => {
      const combined = [...e.out, ...e.err].join('\n');
      assert.equal(combined.includes(FAKE_KEY), false, `${label}: leaked key`);
      assert.equal(combined.includes('secret-token-value-999'), false, `${label}: leaked bearer`);
      for (const l of [...e.out, ...e.err]) {
        assert.equal(RAW_CTRL_RE.test(l), false, `${label}: raw control char`);
      }
    };

    // archive-self refused (dirty project name)
    const eArch = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['archive-self'], eArch.deps), EXIT.REJECTED);
    assertClean(eArch, 'archive-self');

    // project close open seats (text and --json)
    const eClTxt = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close'], eClTxt.deps), EXIT.REJECTED);
    assertClean(eClTxt, 'close text');

    const eClJson = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close', '--json'], eClJson.deps), EXIT.REJECTED);
    assertClean(eClJson, 'close json');
    JSON.parse(eClJson.out[0]);

    // uninstall refused (dirty project name)
    const eUnBlk = makeEnv(tmp, { clock });
    assert.equal(await runCli(['uninstall'], eUnBlk.deps), EXIT.REJECTED);
    assertClean(eUnBlk, 'uninstall blocked');

    // Close project (dirty name in closed message)
    proj.slots = [];
    await writeProjectFile(stateDir, proj);
    const eClOk = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['project', 'close'], eClOk.deps), EXIT.OK);
    assertClean(eClOk, 'close ok');

    // uninstall with dirty droid stdout and stderr (success and failure)
    const eUnOk = makeEnv(tmp, {
      clock,
      execFile: async () => ({
        stdout: `ok \x1b[31m${FAKE_KEY} ${FAKE_BEARER}\n`,
        stderr: `warn \x1b[33m${FAKE_KEY} ${FAKE_BEARER}\n`,
      }),
    });
    assert.equal(await runCli(['uninstall'], eUnOk.deps), EXIT.OK);
    assertClean(eUnOk, 'uninstall ok');

    const eUnErr = makeEnv(tmp, {
      clock,
      execFile: async () => {
        const err = new Error(`boom ${FAKE_KEY}`);
        err.code = 1;
        err.stdout = `out ${FAKE_KEY} ${FAKE_BEARER}\n`;
        err.stderr = `err \x1b[31m${FAKE_KEY} ${FAKE_BEARER}\n`;
        throw err;
      },
    });
    assert.equal(await runCli(['uninstall'], eUnErr.deps), EXIT.FAIL);
    assertClean(eUnErr, 'uninstall err');
  });
});

// ---------------------------------------------------------------------------
// 12. uninstall processes all 12 due free outbox retries (200, 500, 401, RestError, StateError)
// ---------------------------------------------------------------------------
test('uninstall processes all 12 due free outbox retries regardless of 200/500/RestError, stops on StateError', async () => {
  const seed12FreeViaSend = async (tmp, t0) => {
    const clock = { t: Date.parse(t0) };
    for (let i = 1; i <= 12; i += 1) {
      const targetId = uid(700 + i);
      const eSend = makeEnv(tmp, {
        clock, uuidStart: 800 + i * 10,
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(targetId, { title: `FreeTarget${i}` })]),
          [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: { error: 'rate limit' } },
        },
      });
      const msgFile = path.join(tmp, `seed-free-${i}.txt`);
      await fsp.writeFile(msgFile, `hello ${i}\n`, 'utf8');
      assert.equal(await runCli(['send', targetId, '--file', msgFile], eSend.deps), EXIT.PENDING);
    }
    clock.t = Date.parse(t0) + 10 * MIN;
    return clock;
  };

  const t0 = '2026-05-01T12:00:00.000Z';

  // Case A: 12 due free outbox retries -> all 12 retry POSTs in one uninstall call, spawn once, exit 0
  await withTempHome(async (tmp) => {
    const clock = await seed12FreeViaSend(tmp, t0);
    const eUn = makeEnv(tmp, {
      clock,
      routes: { '*': { status: 200, json: { ok: true } } },
      execFile: async () => ({ stdout: 'removed\n', stderr: '' }),
    });
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.OK);
    assert.equal(eUn.posts().length, 12);
    assert.equal(eUn.execCalls.length, 1);
  });

  // Case B: every retry POST fails 500 -> all 12 retry POSTs, spawn still runs once, exit 0
  await withTempHome(async (tmp) => {
    const clock = await seed12FreeViaSend(tmp, t0);
    const eUn = makeEnv(tmp, {
      clock,
      routes: { '*': { status: 500, json: { error: 'server error' } } },
      execFile: async () => ({ stdout: 'removed\n', stderr: '' }),
    });
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.OK);
    assert.equal(eUn.posts().length, 12);
    assert.equal(eUn.execCalls.length, 1);
  });

  // Case C: every retry POST returns 401 -> 12 retry POSTs, reports emitted, spawn runs once, exit 0
  await withTempHome(async (tmp) => {
    const clock = await seed12FreeViaSend(tmp, t0);
    const eUn = makeEnv(tmp, {
      clock,
      routes: { '*': { status: 401, json: { error: 'unauthorized' } } },
      execFile: async () => ({ stdout: 'removed\n', stderr: '' }),
    });
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.OK);
    assert.equal(eUn.posts().length, 12);
    assert.equal(eUn.out.filter((l) => l.includes('FAILED(AUTH)')).length, 12);
    assert.equal(eUn.execCalls.length, 1);
  });

  // Case D: a pass throws RestError with partial reports -> partial lines reported, spawn still runs, exit 0
  await withTempHome(async (tmp) => {
    const clock = await seed12FreeViaSend(tmp, t0);
    const partialRep = {
      eventId: uid(999), typ: 'MSG', target: { sessionId: uid(701), name: 'FreeTarget1' },
      endState: 'FAILED(AUTH)', exit: 1, deadlineAt: new Date(clock.t + 50 * MIN).toISOString(),
    };
    const eUn = makeEnv(tmp, {
      clock,
      execFile: async () => ({ stdout: 'removed\n', stderr: '' }),
    });
    eUn.deps.processDue = async () => {
      const err = new RestError('NETWORK', 1, 'network down');
      err.reports = [partialRep];
      throw err;
    };
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.OK);
    assert.ok(eUn.out.some((l) => l.includes(partialRep.eventId) && l.includes('FAILED(AUTH)')));
    assert.equal(eUn.execCalls.length, 1);
  });

  // Case E: StateError (exit 5 FORMATVERSION) during outbox scan stops uninstall with 0 spawn
  await withTempHome(async (tmp) => {
    const clock = await seed12FreeViaSend(tmp, t0);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const oDir = path.join(stateDir, 'outbox');
    const files = (await fsp.readdir(oDir)).filter((f) => f.endsWith('.json')).sort();
    const badPath = path.join(oDir, files[0]);
    const badData = JSON.parse(await fsp.readFile(badPath, 'utf8'));
    badData.formatVersion = 999;
    await fsp.writeFile(badPath, JSON.stringify(badData, null, 2) + '\n', 'utf8');
    const eUn = makeEnv(tmp, {
      clock,
      execFile: async () => ({ stdout: 'removed\n', stderr: '' }),
    });
    assert.equal(await runCli(['uninstall'], eUn.deps), EXIT.VERSION);
    assert.equal(eUn.execCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 13. project close budget: own project unlimited, other project in same HOME shares 10 - outbox
// ---------------------------------------------------------------------------
test('project close gives unlimited budget only to its own project while other project shares 10 minus outbox', async () => {
  const t0 = '2026-05-01T12:00:00.000Z';
  const seedSlots = (proj, baseHex, targetBase) => {
    proj.slots = [];
    for (let i = 1; i <= 12; i += 1) {
      const rid = roleUid((baseHex + i).toString(16).padStart(8, '0'), baseHex + i);
      const sid = uid(targetBase + i);
      proj.slots.push({
        roleId: rid, name: `Seat_${baseHex}_${i}`, state: 'ACTIVE', sessionId: sid, hostComputerId: COMP_A,
        models: { orchestrator: null, agent: null }, workText: 'w',
        events: [makeSlotEv(proj, {
          typ: 'WORK', eventId: uid(targetBase + 100 + i), roleId: rid, sessionId: sid,
          name: `Seat_${baseHex}_${i}`, at: t0,
        })],
      });
    }
  };
  const setupTwoProjects = async (tmp, { ownHas12 = false, outboxCount = 0 } = {}) => {
    const mainA = uid(1), mainB = uid(2);
    const clock = { t: Date.parse(t0) };
    const eA = makeEnv(tmp, {
      routes: standardRoutes(mainA, { title: 'ProjA' }),
      env: { FACTORY_SESSION_ID: mainA }, clock, uuidStart: 100,
    });
    assert.equal(await runCli(['start'], eA.deps), EXIT.OK);
    const eB = makeEnv(tmp, {
      routes: standardRoutes(mainB, { title: 'ProjB' }),
      env: { FACTORY_SESSION_ID: mainB }, clock, uuidStart: 200,
    });
    assert.equal(await runCli(['start'], eB.deps), EXIT.OK);
    const pDir = path.join(eA.stateDir, 'projects');
    const files = (await fsp.readdir(pDir)).filter((f) => f.endsWith('.json')).sort();
    const projs = await Promise.all(files.map(async (f) => JSON.parse(await fsp.readFile(path.join(pDir, f), 'utf8'))));
    const projA = projs.find((p) => p.main.sessionId === mainA);
    const projB = projs.find((p) => p.main.sessionId === mainB);
    if (ownHas12) seedSlots(projA, 0x100, 1000);
    seedSlots(projB, 0x200, 2000);
    await writeProjectFile(eA.stateDir, projA);
    await writeProjectFile(eA.stateDir, projB);
    for (let i = 1; i <= outboxCount; i += 1) {
      await writeOutboxEvent(eA.stateDir, makeOutboxRetryEv(uid(3000 + i), uid(3100 + i), `Out${i}`, t0));
    }
    clock.t = Date.parse(t0) + 15 * MIN;
    return { mainA, mainB, stateDir: eA.stateDir, clock };
  };

  // Part A: Other project has 12 due seat retries, 0 outbox -> close of ProjA sends at most 10 for ProjB
  await withTempHome(async (tmp) => {
    const { mainA, clock } = await setupTwoProjects(tmp, { ownHas12: false, outboxCount: 0 });
    const eClose = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainA },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK);
    assert.equal(eClose.posts().length, 10);
  });

  // Part B: Other project has 12 due seat retries + 3 due outbox retries -> 3 outbox + 7 ProjB = 10
  await withTempHome(async (tmp) => {
    const { mainA, clock } = await setupTwoProjects(tmp, { ownHas12: false, outboxCount: 3 });
    const eClose = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainA },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.OK);
    const outboxPosts = eClose.posts().filter((c) => c.path.includes('0000000031'));
    const projBPosts = eClose.posts().filter((c) => c.path.includes('0000000020'));
    assert.equal(outboxPosts.length, 3);
    assert.equal(projBPosts.length, 7);
    assert.equal(eClose.posts().length, 10);
  });

  // Part C: Own project has 12 + other project has 12 + 3 outbox -> dry lists 22, close sends 3 + 12 + 7 = 22
  await withTempHome(async (tmp) => {
    const { mainA, stateDir, clock } = await setupTwoProjects(tmp, { ownHas12: true, outboxCount: 3 });
    const snap = await snapshotTree(stateDir);
    const eDry = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainA } });
    assert.equal(await runCli(['project', 'close', '--dry'], eDry.deps), EXIT.OK);
    assert.equal(eDry.out[0], 'dry: due events: 22');
    assert.equal(eDry.posts().length, 0);
    assert.deepEqual(await snapshotTree(stateDir), snap);

    const eClose = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainA },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eClose.deps), EXIT.REJECTED);
    const outboxPosts = eClose.posts().filter((c) => c.path.includes('0000000031'));
    const projAPosts = eClose.posts().filter((c) => c.path.includes('0000000010'));
    const projBPosts = eClose.posts().filter((c) => c.path.includes('0000000020'));
    assert.equal(outboxPosts.length, 3);
    assert.equal(projAPosts.length, 12);
    assert.equal(projBPosts.length, 7);
    assert.equal(eClose.posts().length, 22);
  });
});

// ---------------------------------------------------------------------------
// 14. --dry uninstall with 12 due outbox retries lists 12 retry lines, 0 POST, 0 spawn, 0 writes
// ---------------------------------------------------------------------------
test('dry-run uninstall with 12 due outbox retries lists all 12 retry lines with 0 POST, 0 spawn, 0 writes', async () => {
  await withTempHome(async (tmp) => {
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    for (let i = 1; i <= 12; i += 1) {
      const targetId = uid(900 + i);
      const eSend = makeEnv(tmp, {
        clock, uuidStart: 950 + i * 10,
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(targetId, { title: `DryFree${i}` })]),
          [`POST /api/v0/sessions/${targetId}/messages`]: { status: 429, json: { error: 'rate limit' } },
        },
      });
      const msgFile = path.join(tmp, `dry-free-${i}.txt`);
      await fsp.writeFile(msgFile, `dry msg ${i}\n`, 'utf8');
      assert.equal(await runCli(['send', targetId, '--file', msgFile], eSend.deps), EXIT.PENDING);
    }
    clock.t = Date.parse(t0) + 10 * MIN;
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const snapBefore = await snapshotTree(stateDir);

    const eDry = makeEnv(tmp, { clock });
    assert.equal(await runCli(['uninstall', '--dry'], eDry.deps), EXIT.OK);
    assert.equal(eDry.posts().length, 0);
    assert.equal(eDry.execCalls.length, 0);
    assert.equal(eDry.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), snapBefore);
    assert.equal(eDry.out[0], 'dry: due events: 12');
    assert.equal(eDry.out.filter((l) => l.startsWith('retry e=')).length, 12);
    assert.equal(
      eDry.out.at(-1),
      'dry: would run droid plugin uninstall workstream-router@droid-workstream-router --scope user',
    );

    const eDryJson = makeEnv(tmp, { clock });
    assert.equal(await runCli(['uninstall', '--dry', '--json'], eDryJson.deps), EXIT.OK);
    assert.equal(eDryJson.posts().length, 0);
    assert.equal(eDryJson.execCalls.length, 0);
    assert.equal(eDryJson.fsMutating.length, 0);
    const payload = JSON.parse(eDryJson.out[0]);
    assert.equal(payload.dry, true);
    assert.equal(payload.due.length, 12);
  });
});

// ---------------------------------------------------------------------------
// 15. archive-self race: membership or main project created after precondition GET
// ---------------------------------------------------------------------------
test('archive-self re-checks membership and main project under lock and refuses with 0 DELETE', async () => {
  // Case A: concurrent receive writes membership during precondition detail GET
  await withTempHome(async (tmp) => {
    const ownId = uid(11), mainId = uid(1), projId = uid(101);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const lockPath = path.join(stateDir, 'locks', 'state');
    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: ownId },
      routes: {
        [`GET /api/v0/sessions/${ownId}`]: async (rec) => {
          assert.equal(rec.query, '');
          await fsp.mkdir(path.join(stateDir, 'sessions'), { recursive: true });
          await fsp.writeFile(
            path.join(stateDir, 'sessions', `${ownId}.json`),
            JSON.stringify({
              formatVersion: FORMAT_VERSION,
              membership: {
                projectId: projId, roleId: roleUid('abcd1234', 1),
                mainSessionId: mainId, mainHost: COMP_A, projectName: 'RaceMemberProj',
              },
              ledger: {},
            }) + '\n',
            'utf8',
          );
          return sessionDetail(ownId, { computerId: COMP_A });
        },
        [`DELETE /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: { status: 204, text: '' },
      },
    });
    assert.equal(await runCli(['archive-self'], e.deps), EXIT.REJECTED);
    assert.equal(
      e.err[0],
      'ACTIVE_ROLE: Session is a member of project "RaceMemberProj"; wait for the release or run: wsr detach',
    );
    assert.equal(e.deletes().length, 0);
    assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);
  });

  // Case B: concurrent start writes active main project during precondition detail GET
  await withTempHome(async (tmp) => {
    const ownId = uid(12), projId = uid(102);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const lockPath = path.join(stateDir, 'locks', 'state');
    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: ownId },
      routes: {
        [`GET /api/v0/sessions/${ownId}`]: async (rec) => {
          assert.equal(rec.query, '');
          await writeProjectFile(stateDir, {
            formatVersion: FORMAT_VERSION, projectId: projId, name: 'RaceMainProj',
            status: 'ACTIVE', stateHost: COMP_A,
            main: { sessionId: ownId, roleId: roleUid('12345678', 1) },
            slots: [], questions: [],
          });
          return sessionDetail(ownId, { computerId: COMP_A });
        },
        [`DELETE /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: { status: 204, text: '' },
      },
    });
    assert.equal(await runCli(['archive-self'], e.deps), EXIT.REJECTED);
    assert.equal(
      e.err[0],
      'ACTIVE_ROLE: Session is the main of active project "RaceMainProj"; run: wsr project close',
    );
    assert.equal(e.deletes().length, 0);
    assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);
  });
});

// ---------------------------------------------------------------------------
// 16. archive-self holds state lock during DELETE and releases it afterwards
// ---------------------------------------------------------------------------
test('archive-self holds locks/state during DELETE and confirm GET and releases it after', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(13);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const probeLockHeld = async () => {
      try {
        const l = await acquireLock(stateDir, {
          fs: fsp, platform: process.platform, randomUUID: () => uid(998), lockWaitMs: 0,
        });
        await l.release();
        return false;
      } catch (err) {
        return err instanceof StateError && err.code === 'LOCK_BUSY' && err.exitCode === 7;
      }
    };
    let lockAtDelete = false;
    let lockAtConfirmGet = false;
    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: ownId },
      routes: {
        [`GET /api/v0/sessions/${ownId}`]: sessionDetail(ownId, { computerId: COMP_A }),
        [`DELETE /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: async () => {
          lockAtDelete = await probeLockHeld();
          return { status: 204, text: '' };
        },
        [`GET /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: async () => {
          lockAtConfirmGet = await probeLockHeld();
          return { status: 404, json: { error: 'gone' } };
        },
      },
    });
    assert.equal(await runCli(['archive-self'], e.deps), EXIT.OK);
    assert.equal(lockAtDelete, true);
    assert.equal(lockAtConfirmGet, true);
    const afterLock = await acquireLock(stateDir, {
      fs: fsp, platform: process.platform, randomUUID: () => uid(999), lockWaitMs: 0,
    });
    await afterLock.release();
  });
});

// ---------------------------------------------------------------------------
// 17. uninstall race: active project written after prepare blocks spawn under lock
// ---------------------------------------------------------------------------
test('uninstall re-checks blockers under lock when an active project appears after prepare', async () => {
  await withTempHome(async (tmp) => {
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) + 15 * MIN };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const lockPath = path.join(stateDir, 'locks', 'state');
    const projId = uid(601);
    await writeOutboxEvent(stateDir, makeOutboxRetryEv(uid(501), uid(502), 'FreePeer', t0));
    let injected = false;
    const e = makeEnv(tmp, {
      clock,
      execFile: async () => ({ stdout: 'removed\n', stderr: '' }),
    });
    e.deps.processDue = async () => {
      if (!injected) {
        injected = true;
        await writeProjectFile(stateDir, {
          formatVersion: FORMAT_VERSION, projectId: projId, name: 'LateProj',
          status: 'ACTIVE', stateHost: COMP_A,
          main: { sessionId: uid(1), roleId: roleUid('87654321', 1) },
          slots: [], questions: [],
        });
      }
      return [];
    };
    assert.equal(await runCli(['uninstall'], e.deps), EXIT.REJECTED);
    assert.equal(injected, true);
    assert.equal(
      e.out[0],
      `uninstall: project "LateProj" (${projId.slice(0, 8)}) is active: run wsr project close in its main session`,
    );
    assert.match(e.err[0], /^ACTIVE: Active project or membership on this host$/);
    assert.equal(e.execCalls.length, 0);
    assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);
  });
});

// ---------------------------------------------------------------------------
// 18. uninstall holds state lock during execFile and releases it afterwards
// ---------------------------------------------------------------------------
test('uninstall holds locks/state during execFile and releases it after', async () => {
  await withTempHome(async (tmp) => {
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    let lockDuringExec = false;
    const e = makeEnv(tmp, {
      clock,
      execFile: async () => {
        try {
          const l = await acquireLock(stateDir, {
            fs: fsp, platform: process.platform, randomUUID: () => uid(998), lockWaitMs: 0,
          });
          await l.release();
          lockDuringExec = false;
        } catch (err) {
          lockDuringExec = err instanceof StateError && err.code === 'LOCK_BUSY' && err.exitCode === 7;
        }
        return { stdout: 'uninstalled\n', stderr: '' };
      },
    });
    assert.equal(await runCli(['uninstall'], e.deps), EXIT.OK);
    assert.equal(e.execCalls.length, 1);
    assert.equal(lockDuringExec, true);
    const afterLock = await acquireLock(stateDir, {
      fs: fsp, platform: process.platform, randomUUID: () => uid(999), lockWaitMs: 0,
    });
    await afterLock.release();
  });
});

// ---------------------------------------------------------------------------
// 19. archive-self: DELETE 204 followed by confirmation GET 500 or timeout
// ---------------------------------------------------------------------------
test('archive-self exits 1 with manual-archive hint when confirmation GET returns 500 or times out', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(14);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const lockPath = path.join(stateDir, 'locks', 'state');

    // DELETE 204, then detail GET with computerId answers 500 -> exit 1 with hint naming HTTP 500
    const e500 = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: ownId },
      routes: {
        [`GET /api/v0/sessions/${ownId}`]: sessionDetail(ownId, { computerId: COMP_A }),
        [`DELETE /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: { status: 204, text: '' },
        [`GET /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: { status: 500, json: { error: 'backend failed' } },
      },
    });
    assert.equal(await runCli(['archive-self'], e500.deps), EXIT.FAIL);
    assert.match(
      e500.err[0],
      new RegExp(`^archive-self: archiving not confirmed \\(HTTP 500 .*\\); archive this session manually in the Factory app: ${ownId}$`),
    );
    assert.equal(e500.deletes().length, 1);
    assert.equal(e500.calls.filter((c) => c.method === 'GET' && c.query === `?computerId=${COMP_A}`).length, 1);
    assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);

    // DELETE 204, then detail GET with computerId times out -> exit 1 with hint
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const eTimeout = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: ownId },
      routes: {
        [`GET /api/v0/sessions/${ownId}`]: sessionDetail(ownId, { computerId: COMP_A }),
        [`DELETE /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: { status: 204, text: '' },
        [`GET /api/v0/sessions/${ownId}?computerId=${COMP_A}`]: abortErr,
      },
    });
    assert.equal(await runCli(['archive-self'], eTimeout.deps), EXIT.FAIL);
    assert.match(
      eTimeout.err[0],
      new RegExp(`^archive-self: archiving not confirmed \\(Request timed out on GET .*\\); archive this session manually in the Factory app: ${ownId}$`),
    );
    assert.equal(eTimeout.deletes().length, 1);
    assert.equal(eTimeout.calls.filter((c) => c.method === 'GET' && c.query === `?computerId=${COMP_A}`).length, 1);
    assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);
  });
});

// ---------------------------------------------------------------------------
// 20. project close from a non-main session (member of active project, or no project at all)
// ---------------------------------------------------------------------------
test('project close rejects member session and session without project with NO_PROJECT and no changes or REST calls', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), freeId = uid(3);
    const t0 = '2026-05-01T12:00:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir } = await setupActiveProject(tmp, mainId, { title: 'MemberCloseProj', clock });
    const { proj } = await attachChildViaAssign({
      mainHome: tmp, childHome: tmp, mainId, childId, childTitle: 'MemberSeat', clock,
    });
    const childSess = JSON.parse(
      await fsp.readFile(path.join(stateDir, 'sessions', `${childId}.json`), 'utf8'),
    );
    assert.equal(childSess.membership?.projectId, proj.projectId);

    // Seed a due seat retry so any seat processing would issue a REST POST
    const dueEv = makeSlotEv(proj, {
      typ: 'WORK', eventId: uid(801), roleId: proj.slots[0].roleId,
      sessionId: childId, name: 'MemberSeat', at: t0,
    });
    proj.slots[0].events.push(dueEv);
    await writeProjectFile(stateDir, proj);
    clock.t = Date.parse(t0) + 15 * MIN;

    const snapBefore = await snapshotTree(stateDir);

    // (a) Session is a member (not main) of an active project
    const eMember = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: childId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eMember.deps), EXIT.REJECTED);
    assert.match(eMember.err[0], /^NO_PROJECT:/);
    assert.equal(eMember.out.length, 0);
    assert.equal(eMember.calls.length, 0);
    assert.equal(eMember.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), snapBefore);
    const afterMember = await readOnlyProject(stateDir);
    assert.equal(afterMember.status, 'ACTIVE');
    assert.equal('closedAt' in afterMember, false);

    // (b) Session has no project at all (while another session owns an active project)
    const eFree = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: freeId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eFree.deps), EXIT.REJECTED);
    assert.match(eFree.err[0], /^NO_PROJECT:/);
    assert.equal(eFree.out.length, 0);
    assert.equal(eFree.calls.length, 0);
    assert.equal(eFree.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), snapBefore);
    const afterFree = await readOnlyProject(stateDir);
    assert.equal(afterFree.status, 'ACTIVE');
    assert.equal('closedAt' in afterFree, false);
  });

  // (b) Session has no project at all in a fresh home with no project files
  await withTempHome(async (emptyTmp) => {
    const freeId = uid(4);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(emptyTmp, STATE_DIR_NAME);
    const snapBefore = await snapshotTree(stateDir);
    const eEmpty = makeEnv(emptyTmp, {
      clock, env: { FACTORY_SESSION_ID: freeId },
      routes: { '*': { status: 200, json: { ok: true } } },
    });
    assert.equal(await runCli(['project', 'close'], eEmpty.deps), EXIT.REJECTED);
    assert.match(eEmpty.err[0], /^NO_PROJECT:/);
    assert.equal(eEmpty.out.length, 0);
    assert.equal(eEmpty.calls.length, 0);
    assert.equal(eEmpty.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), snapBefore);
  });
});

// ---------------------------------------------------------------------------
// 21. project close race: project already closed when the lock is taken
// ---------------------------------------------------------------------------
test('project close re-checks project status under lock and keeps original closedAt without rewriting', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const t0 = '2026-05-01T12:00:00.000Z';
    const firstClosedAt = '2026-05-01T12:03:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { title: 'RaceCloseProj', clock });
    const lockPath = path.join(stateDir, 'locks', 'state');

    // Advance clock past firstClosedAt so a second write would overwrite closedAt
    clock.t = Date.parse(t0) + 10 * MIN;
    let injected = false;
    let snapAfterRace = null;
    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    // Hook runs after requireMain succeeds and right before runProjectClose takes the lock
    e.deps.processDueSlots = async () => {
      if (!injected) {
        injected = true;
        await writeProjectFile(stateDir, {
          ...proj,
          status: 'CLOSED',
          closedAt: firstClosedAt,
        });
        snapAfterRace = await snapshotTree(stateDir);
      }
      return [];
    };

    assert.equal(await runCli(['project', 'close'], e.deps), EXIT.REJECTED);
    assert.equal(injected, true);
    assert.equal(e.err[0], 'NO_PROJECT: Project is no longer active');
    assert.equal(e.out.length, 0);
    const after = await readOnlyProject(stateDir);
    assert.equal(after.status, 'CLOSED');
    assert.equal(after.closedAt, firstClosedAt);
    assert.notEqual(after.closedAt, new Date(clock.t).toISOString());
    assert.deepEqual(await snapshotTree(stateDir), snapAfterRace);
    const projMutations = e.fsMutating.filter(([, ...args]) =>
      args.some((a) => typeof a === 'string' && (a.includes(`${path.sep}projects`) || a.includes('/projects'))),
    );
    assert.equal(projMutations.length, 0);
    assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);
  });
});

// ---------------------------------------------------------------------------
// 22. team add race: project closed between its two locks
// ---------------------------------------------------------------------------
test('team add does not start a seat when the project is closed between its two locks', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const t0 = '2026-05-01T12:00:00.000Z';
    const injectedClosedAt = '2026-05-01T12:04:00.000Z';
    const clock = { t: Date.parse(t0) };
    const { stateDir } = await setupActiveProject(tmp, mainId, { title: 'RaceAddProj', clock });
    const locksDir = path.join(stateDir, 'locks');
    const lockPath = path.join(locksDir, 'state');

    await fsp.writeFile(
      path.join(stateDir, 'catalog.json'),
      JSON.stringify({
        formatVersion: 1,
        templates: [{ id: 'dev', title: 'Backend Dev', text: 'Implement API.' }],
      }, null, 2) + '\n',
      'utf8',
    );

    let lockAcquires = 0;
    let hookRuns = 0;
    let createWorkstreamCalls = 0;
    const eAdd = makeEnv(tmp, {
      clock,
      env: { FACTORY_SESSION_ID: mainId },
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (p === locksDir) {
            lockAcquires += 1;
            if (lockAcquires === 2) {
              hookRuns += 1;
              assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);
              const cur = await readOnlyProject(stateDir);
              assert.equal(cur.status, 'ACTIVE');
              assert.equal(cur.slots.length, 1);
              assert.equal(cur.slots[0].state, 'DRAFT');
              await writeProjectFile(stateDir, {
                ...cur,
                status: 'CLOSED',
                closedAt: injectedClosedAt,
              });
            }
          }
          return orig(p, ...rest);
        },
      },
      routes: {
        'POST /api/v0/sessions/workstreams': () => {
          createWorkstreamCalls += 1;
          return { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(90) } };
        },
      },
    });

    const code = await runCli(
      ['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'],
      eAdd.deps,
    );
    assert.equal(createWorkstreamCalls, 0, 'createWorkstream must not be called');
    assert.equal(eAdd.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 0);
    assert.equal(code, EXIT.REJECTED);
    assert.equal(eAdd.err[0], 'NO_PROJECT: Project is no longer active');
    assert.equal(hookRuns, 1);

    const after = await readOnlyProject(stateDir);
    assert.equal(after.status, 'CLOSED');
    assert.equal(after.closedAt, injectedClosedAt);
    assert.equal(after.slots.length, 1);
    assert.equal(after.slots[0].state, 'DRAFT');
    assert.equal(after.slots[0].sessionId, null);
    assert.equal(await fsp.lstat(lockPath).then(() => true, () => false), false);

    const eUninstall = makeEnv(tmp, {
      clock,
      execFile: async () => ({ stdout: 'uninstalled\n', stderr: '' }),
    });
    assert.equal(await runCli(['uninstall'], eUninstall.deps), EXIT.OK);
    assert.equal(eUninstall.execCalls.length, 1);
    assert.equal(createWorkstreamCalls, 0);
  });
});

// ---------------------------------------------------------------------------
// 23. tick looks for a handoff confirmation at the platform-native outbox path
// ---------------------------------------------------------------------------
test('tick looks for a handoff confirmation at the platform-native outbox path on win32 and darwin', async () => {
  const sessionId = uid(701);
  const evId = uid(702);
  for (const { platform, dir } of [
    { platform: 'win32', dir: 'C:\\Users\\alice\\.droid-workstream-router' },
    { platform: 'darwin', dir: '/Users/alice/.droid-workstream-router' },
  ]) {
    const pm = platform === 'win32' ? path.win32 : path.posix;
    const outboxPath = pm.join(dir, 'outbox', `${evId}.json`);
    const files = new Map([
      [pm.join(dir, 'sessions', `${sessionId}.json`), { formatVersion: FORMAT_VERSION, sessionId, handoff: { phase: 'CONFIRMED', ok: [evId] } }],
      [outboxPath, { formatVersion: FORMAT_VERSION, eventId: evId }],
    ]);
    const readPaths = [];
    const fs = {
      readdir: async (p) => (p === pm.join(dir, 'sessions') ? [`${sessionId}.json`] : []),
      readFile: async (p) => {
        readPaths.push(p);
        if (files.has(p)) return JSON.stringify(files.get(p));
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      },
    };
    const ctx = { dir, deps: { fs, platform, now: () => new Date('2026-05-01T12:00:00.000Z') } };
    assert.equal(await hasMissingHandoffOk(ctx), false, platform);
    assert.equal(readPaths.at(-1), outboxPath, platform);
    files.delete(outboxPath);
    assert.equal(await hasMissingHandoffOk(ctx), true, platform);
  }
});

// ---------------------------------------------------------------------------
// 24. uninstall propagates accumulated outboxRetriesUsed across passes into processDueSlots
// ---------------------------------------------------------------------------
test('uninstall propagates outboxRetriesUsed across passes, zero-due, RestError, and stubbed processDue', async () => {
  const t0 = '2026-05-01T12:00:00.000Z';
  const testPlatform = process.platform === 'win32' ? 'win32' : 'darwin';

  // Case A: zero due outbox items -> 0; due retry or saved first send blocked by NO_KEY -> 1 with 0 POSTs
  for (const [kind, want] of [['none', 0], ['retry', 1], ['planned', 1]]) await withTempHome(async (tmp) => {
    const clock = { t: Date.parse(t0) + 15 * MIN };
    if (kind !== 'none') {
      const base = makeOutboxRetryEv(uid(705), uid(706), 'NoKeyPeer', t0);
      const ev = kind === 'planned'
        ? { ...base, state: 'PLANNED', catchUp: true, attempts: [], firstAttemptAt: null, deadlineAt: null } : base;
      await writeOutboxEvent(path.join(tmp, STATE_DIR_NAME), ev);
    }
    let seenRetries = Symbol('unset');
    const e = makeEnv(tmp, {
      clock,
      ...(kind !== 'none' ? { env: { FACTORY_API_KEY: '' } } : {}),
      execFile: async () => ({ stdout: 'uninstalled\n', stderr: '' }),
    });
    e.deps.platform = testPlatform;
    e.deps.processDueSlots = async (ctx) => {
      seenRetries = ctx.outboxRetriesUsed;
      return [];
    };
    assert.equal(await runCli(['uninstall'], e.deps), EXIT.OK);
    assert.equal(e.posts().length, 0);
    assert.equal(seenRetries, want);
  });

  // Case B: 12 due outbox retries across 2 passes (10 + 2) -> ctx.outboxRetriesUsed is 12
  await withTempHome(async (tmp) => {
    const clock = { t: Date.parse(t0) + 15 * MIN };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    for (let i = 1; i <= 12; i += 1) {
      await writeOutboxEvent(stateDir, makeOutboxRetryEv(uid(710 + i), uid(750 + i), `Peer${i}`, t0));
    }
    let seenRetries = Symbol('unset');
    const e = makeEnv(tmp, {
      clock,
      routes: { '*': { status: 200, json: { ok: true } } },
      execFile: async () => ({ stdout: 'uninstalled\n', stderr: '' }),
    });
    e.deps.platform = testPlatform;
    e.deps.processDueSlots = async (ctx) => {
      seenRetries = ctx.outboxRetriesUsed;
      return [];
    };
    assert.equal(await runCli(['uninstall'], e.deps), EXIT.OK);
    assert.equal(e.posts().length, 12);
    assert.equal(seenRetries, 12);
  });

  // Case C: mid-pass RestError after 3 retries -> accumulates 3 and keeps RestError handling
  await withTempHome(async (tmp) => {
    const clock = { t: Date.parse(t0) + 15 * MIN };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await writeOutboxEvent(stateDir, makeOutboxRetryEv(uid(781), uid(782), 'ErrPeer', t0));
    let seenRetries = Symbol('unset');
    const e = makeEnv(tmp, {
      clock,
      execFile: async () => ({ stdout: 'uninstalled\n', stderr: '' }),
    });
    e.deps.platform = testPlatform;
    e.deps.processDue = async (passCtx) => {
      passCtx.outboxRetriesUsed = 3;
      throw new RestError('REST_AUTH', 'unauthorized', 401);
    };
    e.deps.processDueSlots = async (ctx) => {
      seenRetries = ctx.outboxRetriesUsed;
      return [];
    };
    assert.equal(await runCli(['uninstall'], e.deps), EXIT.OK);
    assert.equal(seenRetries, 3);
    assert.ok(e.err.some((l) => l.includes('REST_AUTH: unauthorized')));
  });

  // Case D: stubbed processDue that does not set outboxRetriesUsed -> accumulates 0 (numeric)
  await withTempHome(async (tmp) => {
    const clock = { t: Date.parse(t0) + 15 * MIN };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await writeOutboxEvent(stateDir, makeOutboxRetryEv(uid(791), uid(792), 'StubPeer', t0));
    let seenRetries = Symbol('unset');
    const e = makeEnv(tmp, {
      clock,
      execFile: async () => ({ stdout: 'uninstalled\n', stderr: '' }),
    });
    e.deps.platform = testPlatform;
    e.deps.processDue = async () => [];
    e.deps.processDueSlots = async (ctx) => {
      seenRetries = ctx.outboxRetriesUsed;
      return [];
    };
    assert.equal(await runCli(['uninstall'], e.deps), EXIT.OK);
    assert.equal(seenRetries, 0);
  });
});
