import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, buildReply, decide, exitOf, parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { parseIncoming, runReceive } from '../workstream-router/bin/receive.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { fixedPrefixUid as uid, homeEntry, sessionDetail } from '../test-helpers/session-api.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readOnlyProject, snapshotTree } from '../test-helpers/state-snapshots.mjs';

const FAKE_KEY = 'test-key-not-real';
const COMP_A = 'comp-host-alpha';
const COMP_B = 'comp-host-beta';
const MIN = 60 * 1000;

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
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-team-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function homePage(workstreams, { hasMore = false, nextCursor = null } = {}) {
  return { status: 200, json: { workstreams, pagination: { hasMore, nextCursor } } };
}

function computersList(computers = [{ id: COMP_A, name: 'Host Alpha' }]) {
  return { status: 200, json: { computers } };
}

function standardRoutes(ownId, {
  title = 'Project Alpha', access = 'owner', computerId = COMP_A, computers, homeSpec, sessionSpec, computersSpec, extra = {},
} = {}) {
  const compList = computers ?? [{ id: computerId, name: 'Host Alpha' }];
  return {
    'GET /api/v0/sessions/workstreams/home': homeSpec ?? homePage([homeEntry(ownId, { title, access })]),
    [`GET /api/v0/sessions/${ownId}`]: sessionSpec ?? sessionDetail(ownId, { title, computerId }),
    'GET /api/v0/computers': computersSpec ?? computersList(compList),
    ...extra,
  };
}

function makeEnv(tmp, {
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, onFetch, execFile, sleep, restOptions,
} = {}) {
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedFs = {
    stat: async (orig, p, ...r) => (p === defaultProg ? { isFile: () => true } : orig(p, ...r)),
    access: async (orig, p, ...r) => (p === defaultProg ? undefined : orig(p, ...r)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(mergedFs, { stateDir });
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
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(restOptions ? { restOptions } : {}),
  };
  return {
    deps, out, err, clock: clk, stateDir,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    patches: () => recFetch.calls.filter((c) => c.method === 'PATCH'),
    nonGets: () => recFetch.calls.filter((c) => c.method !== 'GET'),
  };
}

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '  model-new    Updated model',
  '',
].join('\n');

const EXPECTED_WAIT_BRIEF = (agentModel) => [
  'You were started by the Workstream Router as a team member. Reply only with READY and wait.',
  'Do not start any work until a router message assigns it. Before your first router call, load the skill `workstream-router`: it shows how to call `wsr` and how to send text. When a message begins with "[wsr/1 ", write it unchanged to a file with a file tool, never through a shell string, run `wsr receive --file <path>` and follow the result. Store message files in the folder printed by `wsr messages` using the first 8 characters of your session id and a random part in the filename; never overwrite an existing file, and use one file per target.',
  `Agent model: right after you start an agent, run \`wsr model set <agentSession> ${agentModel} --force\` once for it. The user chose this model for your agents. If it fails or you did not run it right after the start, leave the agent's model unchanged.`,
].join('\n');

async function writeCatalog(stateDir, templates) {
  await fsp.mkdir(stateDir, { recursive: true });
  await fsp.writeFile(path.join(stateDir, 'catalog.json'), JSON.stringify({ formatVersion: 1, templates }, null, 2) + '\n', 'utf8');
}

async function writeDueOutboxRetry(stateDir, { eventId, targetId, createdAt, attempts }) {
  const { header, body } = buildMessage({ typ: 'MSG', eventId, from: '-', target: targetId, name: 'Main', text: 'due retry text' });
  const ev = {
    formatVersion: FORMAT_VERSION, eventId, typ: 'MSG', kind: 'free', projectId: '-',
    target: { sessionId: targetId, name: 'Peer' }, header, body,
    createdAt, firstAttemptAt: createdAt,
    deadlineAt: new Date(Date.parse(createdAt) + 60 * MIN).toISOString(),
    attempts, state: 'OPEN', endState: null, log: [],
  };
  const oDir = path.join(stateDir, 'outbox');
  await fsp.mkdir(oDir, { recursive: true });
  await fsp.writeFile(path.join(oDir, `${eventId}.json`), JSON.stringify(ev, null, 2) + '\n', 'utf8');
}

async function setupActiveProject(tmp, mainId, {
  title = 'Project Alpha', computerId = COMP_A, clock, templates = [{ id: 'dev', title: 'Backend Dev', text: 'Implement API endpoints.' }],
} = {}) {
  const e = makeEnv(tmp, { routes: standardRoutes(mainId, { title, computerId }), env: { FACTORY_SESSION_ID: mainId }, clock });
  assert.equal(await runCli(['start'], e.deps), EXIT.OK);
  if (templates) await writeCatalog(e.stateDir, templates);
  const proj = await readOnlyProject(e.stateDir);
  return { stateDir: e.stateDir, proj };
}

function makeModelCheckRoutes(targetId, {
  answerModelId = 'model-orch', patchSpec, postSpec, historyFn, onCheck,
} = {}) {
  let checkBody = null;
  let seq = 0;
  return {
    [`PATCH /api/v0/sessions/${targetId}`]: patchSpec ?? { status: 200, json: { ok: true } },
    [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
      const txt = rec.body?.text ?? '';
      if (txt.startsWith('[wsr/1 CHECK ')) {
        checkBody = txt;
        if (onCheck) onCheck(txt, rec);
      }
      return typeof postSpec === 'function' ? postSpec(rec) : (postSpec ?? { status: 200, json: { ok: true } });
    },
    [`GET /api/v0/sessions/${targetId}/messages`]: (rec) => {
      if (historyFn) return historyFn(rec, checkBody);
      seq += 2;
      return {
        status: 200,
        json: {
          messages: [
            { seq: seq, role: 'assistant', modelId: answerModelId, text: 'ok' },
            { seq: seq - 1, role: 'user', text: checkBody },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      };
    },
  };
}

async function writeProjectFile(stateDir, proj) {
  const pDir = path.join(stateDir, 'projects');
  await fsp.mkdir(pDir, { recursive: true });
  await fsp.writeFile(path.join(pDir, `${proj.projectId}.json`), JSON.stringify(proj, null, 2) + '\n', 'utf8');
}

function spawnChildScript(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
      killSignal: 'SIGKILL',
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------
// 1. Options validation (exit 2, 0 writes, 0 POST, foreign retry untouched)
// ---------------------------------------------------------------------------
test('options: invalid flag combinations, unknown template, ambiguous existing, bad text-file exit 2 with 0 writes and foreign retry untouched', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), foreignId = uid(9), evForeign = uid(80);
    const clock = { t: Date.parse('2026-05-01T12:20:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    await writeDueOutboxRetry(stateDir, {
      eventId: evForeign, targetId: foreignId, createdAt: '2026-05-01T12:00:00.000Z',
      attempts: [{ k: 1, at: '2026-05-01T12:00:00.000Z', endpoint: 'messages', class: '404', status: 404, errno: null }],
    });
    const goodFile = path.join(tmp, 'work.txt');
    const emptyFile = path.join(tmp, 'empty.txt');
    const missingFile = path.join(tmp, 'does-not-exist.txt');
    await fsp.writeFile(goodFile, 'Do the task.\n', 'utf8');
    await fsp.writeFile(emptyFile, '\r\n  \t \r\n', 'utf8');
    const before = await snapshotTree(stateDir);

    const cases = [
      ['template without model', ['team', 'add', '--template', 'dev', '--agent-model', 'model-agent']],
      ['template without agent-model', ['team', 'add', '--template', 'dev', '--model', 'model-orch']],
      ['both template and existing', ['team', 'add', '--template', 'dev', '--existing', uid(2), '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', goodFile]],
      ['neither template nor existing', ['team', 'add', '--model', 'model-orch']],
      ['unknown template', ['team', 'add', '--template', 'no-such', '--model', 'model-orch', '--agent-model', 'model-agent']],
      ['existing without text-file', ['team', 'add', '--existing', uid(2), '--model', 'unchanged']],
      ['existing with agent-model', ['team', 'add', '--existing', uid(2), '--model', 'unchanged', '--agent-model', 'model-agent', '--text-file', goodFile]],
      ['text-file unreadable', ['team', 'add', '--existing', uid(2), '--model', 'unchanged', '--text-file', missingFile]],
      ['text-file empty after LF normalization', ['team', 'add', '--existing', uid(2), '--model', 'unchanged', '--text-file', emptyFile]],
      ['existing ambiguous with list', ['team', 'add', '--existing', 'Shared', '--model', 'unchanged', '--text-file', goodFile]],
    ];

    const ambigRoutes = {
      'GET /api/v0/sessions/workstreams/home': homePage([
        homeEntry(uid(2), { title: 'Shared One' }),
        homeEntry(uid(3), { title: 'Shared Two' }),
      ]),
    };

    for (const [label, argv] of cases) {
      const e = makeEnv(tmp, { routes: ambigRoutes, env: { FACTORY_SESSION_ID: mainId }, clock });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, label);
      assert.equal(e.fsMutating.length, 0, `${label}: 0 writes`);
      assert.equal(e.nonGets().length, 0, `${label}: 0 non-GET`);
      if (label === 'existing ambiguous with list') {
        assert.equal(e.calls.length, 1);
        assert.match(e.err.join('\n'), new RegExp(uid(2)));
        assert.match(e.err.join('\n'), new RegExp(uid(3)));
      } else {
        assert.equal(e.calls.length, 0, `${label}: 0 fetch`);
        if (label === 'template without agent-model') {
          assert.equal(e.err.join('\n'), 'usage: team add --template requires --agent-model');
        }
      }
      assert.deepEqual(await snapshotTree(stateDir), before, `${label}: tree unchanged`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. --existing rejected (not owner, host unknown, occupied) + NO_PROJECT
// ---------------------------------------------------------------------------
test('existing rejected: not owner, host unknown, occupied, and caller without active project exit 7 with 0 writes and 0 POST', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), otherMainId = uid(3);
    const { stateDir, proj } = await setupActiveProject(tmp, mainId);
    const workFile = path.join(tmp, 'work.txt');
    await fsp.writeFile(workFile, 'Build feature X.\n', 'utf8');

    // Caller not main of active project -> NO_PROJECT
    {
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: otherMainId } });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /NO_PROJECT/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
    }

    // Not owner -> NOT_OWNED
    {
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, {
        routes: { 'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'shared' })]) },
        env: { FACTORY_SESSION_ID: mainId },
      });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /NOT_OWNED/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
    }

    // Host unknown -> UNKNOWN_HOST
    {
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, {
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: '' }),
        },
        env: { FACTORY_SESSION_ID: mainId },
      });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /UNKNOWN_HOST/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
    }

    // Occupied as active main -> OCCUPIED with project name
    {
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, {
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(mainId, { title: 'Project Alpha', access: 'owner' })]),
          [`GET /api/v0/sessions/${mainId}`]: sessionDetail(mainId, { title: 'Project Alpha', computerId: COMP_A }),
        },
        env: { FACTORY_SESSION_ID: mainId },
      });
      assert.equal(await runCli(['team', 'add', '--existing', mainId, '--model', 'unchanged', '--text-file', workFile], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /OCCUPIED/);
      assert.match(e.err.join('\n'), /Project Alpha/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
    }

    // Occupied by seat in ASSIGNING, ACTIVE, RELEASING -> OCCUPIED with project name
    for (const occState of ['ASSIGNING', 'ACTIVE', 'RELEASING']) {
      const otherProjId = uid(500);
      await writeProjectFile(stateDir, {
        formatVersion: FORMAT_VERSION, projectId: otherProjId, name: 'Other Busy Project', status: 'ACTIVE',
        stateHost: COMP_A, stateDirId: proj.stateDirId,
        main: { roleId: uid(501), sessionId: uid(502) },
        slots: [{ roleId: uid(503), name: 'Busy', source: { kind: 'existing', id: childId }, sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null }, state: occState, events: [] }],
        questions: [], ledger: {},
      });
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, {
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
        },
        env: { FACTORY_SESSION_ID: mainId },
      });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], e.deps), EXIT.REJECTED, occState);
      assert.match(e.err.join('\n'), /OCCUPIED/);
      assert.match(e.err.join('\n'), /Other Busy Project/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
      await fsp.rm(path.join(stateDir, 'projects', `${otherProjId}.json`));
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Pre-check not occupying: DISCARDED or RELEASED in another project passes
// ---------------------------------------------------------------------------
test('pre-check: session in DISCARDED or RELEASED seat of another project does not occupy and team add passes', async () => {
  for (const freeState of ['DISCARDED', 'RELEASED']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2);
      const { stateDir, proj } = await setupActiveProject(tmp, mainId);
      const workFile = path.join(tmp, 'work.txt');
      await fsp.writeFile(workFile, 'Run tests.\n', 'utf8');
      await writeProjectFile(stateDir, {
        formatVersion: FORMAT_VERSION, projectId: uid(600), name: 'Finished Project', status: 'ACTIVE',
        stateHost: COMP_A, stateDirId: proj.stateDirId,
        main: { roleId: uid(601), sessionId: uid(602) },
        slots: [{
          roleId: uid(603), name: 'Old', source: { kind: 'existing', id: childId },
          sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
          state: freeState, events: [],
        }],
        questions: [], ledger: {},
      });
      const e = makeEnv(tmp, {
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Free Child', access: 'owner' })]),
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Free Child', computerId: COMP_B }),
          [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
        },
        env: { FACTORY_SESSION_ID: mainId },
      });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], e.deps), EXIT.OK, freeState);
      assert.equal(e.patches().length, 0);
      assert.equal(e.posts().length, 1);
      const updated = JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', `${proj.projectId}.json`), 'utf8'));
      assert.equal(updated.slots.length, 1);
      assert.equal(updated.slots[0].state, 'ASSIGNING');
      assert.equal(updated.slots[0].hostComputerId, COMP_B);
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Template path end-to-end, waiting assignment, WORK text, save-before-POST, status
// ---------------------------------------------------------------------------
test('template path end-to-end: exact start POST, waiting assignment, PATCH, CHECK, ASSIGN (+50min), save-before-POST, status, ACK -> ACTIVE + planned WORK', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const tplText = 'Build module A.\nRun unit tests.';
      const { stateDir, proj } = await setupActiveProject(mainHome, mainId, {
        title: 'Project Alpha', computerId: COMP_A, clock,
        templates: [{ id: 'dev', title: 'Backend Dev', text: tplText }],
      });

      const diskStatesBeforePost = [];
      let startBody = null;
      let assignBody = null;
      const eAdd = makeEnv(mainHome, {
        clock,
        env: { FACTORY_SESSION_ID: mainId },
        onFetch: async (rec) => {
          if (rec.method === 'POST' && rec.path === `/api/v0/sessions/${childId}/messages` && !rec.body.text.startsWith('[wsr/1 CHECK ')) {
            const p = await readOnlyProject(stateDir);
            diskStatesBeforePost.push({
              seatState: p.slots[0].state,
              evState: p.slots[0].events.at(-1).state,
              evTyp: p.slots[0].events.at(-1).typ,
              attemptAt: p.slots[0].events.at(-1).attempts.at(-1).at,
            });
          }
        },
        routes: {
          'POST /api/v0/sessions/workstreams': (rec) => {
            startBody = rec.body;
            return { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(90) } };
          },
          ...makeModelCheckRoutes(childId, {
            answerModelId: 'model-orch',
            postSpec: (rec) => {
              if (rec.body.text.startsWith('[wsr/1 ASSIGN ')) assignBody = rec.body.text;
              return { status: 200, json: { ok: true } };
            },
          }),
        },
      });

      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], eAdd.deps), EXIT.OK);
      const pAfterAdd = await readOnlyProject(stateDir);
      assert.equal(pAfterAdd.slots.length, 1);
      const seat = pAfterAdd.slots[0];
      const slot8 = seat.roleId.slice(0, 8).toLowerCase();

      // Exact request counts: 1 start POST, 1 PATCH, 1 CHECK POST, 1 GET messages, 1 ASSIGN POST
      assert.equal(eAdd.calls.filter((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams').length, 1);
      assert.equal(eAdd.patches().length, 1);
      assert.equal(eAdd.posts().length, 3);
      assert.deepEqual(Object.keys(startBody).sort(), ['brief', 'target', 'title']);
      assert.deepEqual(startBody.target, { kind: 'computer', computerId: COMP_A });
      assert.equal(startBody.title, `Backend Dev [wsr:${slot8}]`);
      assert.equal(startBody.brief, EXPECTED_WAIT_BRIEF('model-agent'));
      assert.ok(startBody.brief.includes('<agentSession>'));
      assert.equal(startBody.brief.includes(mainId), false);
      assert.equal(startBody.brief.includes(proj.projectId), false);
      assert.equal(startBody.brief.includes(COMP_A), false);

      // Seat record & ASSIGN until (+50min from same clock reading as ATTEMPT(1).at)
      assert.equal(seat.state, 'ASSIGNING');
      assert.equal(seat.sessionId, childId);
      assert.equal(seat.hostComputerId, COMP_A);
      assert.deepEqual(seat.source, { kind: 'template', id: 'dev' });
      assert.deepEqual(seat.models, { orchestrator: 'model-orch', agent: 'model-agent' });
      assert.equal(Object.hasOwn(seat, 'reason'), false);
      assert.equal(seat.events.length, 1);
      const assignEv = seat.events[0];
      assert.equal(assignEv.typ, 'ASSIGN');
      assert.equal(assignEv.kind, 'slot');
      assert.equal(assignEv.state, 'OPEN');
      assert.equal(diskStatesBeforePost.length, 1);
      assert.equal(diskStatesBeforePost[0].seatState, 'ASSIGNING');
      assert.equal(diskStatesBeforePost[0].evState, 'ATTEMPT');
      const expectedUntil = new Date(Date.parse(assignEv.attempts[0].at) + 50 * MIN).toISOString();
      assert.ok(assignBody.includes(`project=Project Alpha mainHost=${COMP_A} until=${expectedUntil}`));
      assert.equal(eAdd.out[0], `team add: seat ${slot8} ASSIGNING session=${childId} name="Backend Dev"`);

      // wsr status lists open slot event with expiry
      const eStatus = makeEnv(mainHome, { env: { FACTORY_SESSION_ID: mainId }, clock });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
      assert.equal(eStatus.out.length, 1);
      assert.match(eStatus.out[0], new RegExp(`^open ${assignEv.eventId} ASSIGN to "Backend Dev": attempts 1/3, expires ${assignEv.deadlineAt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

      // Child host receives real ASSIGN and posts ACK
      let ackText = null;
      const eChild = makeEnv(childHome, {
        clock,
        env: { FACTORY_SESSION_ID: childId },
        routes: {
          [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => { ackText = rec.body.text; return { status: 200, json: { ok: true } }; },
        },
      });
      assert.equal(await runCli(['receive', assignBody], eChild.deps), EXIT.OK);
      assert.ok(ackText.startsWith(`[wsr/1 ACK ref=${assignEv.eventId} `));
      const childSess = JSON.parse(await fsp.readFile(path.join(eChild.stateDir, 'sessions', `${childId}.json`), 'utf8'));
      assert.equal(childSess.membership.mainHost, COMP_A);
      assert.equal(childSess.membership.projectId, proj.projectId);
      assert.equal(childSess.membership.roleId, seat.roleId);

      // Main receives ACK -> ONE atomic write sets ACTIVE and plans WORK
      let projRenames = 0;
      const eAck = makeEnv(mainHome, {
        clock,
        env: { FACTORY_SESSION_ID: mainId },
        fsOverrides: {
          rename: async (orig, src, dst) => {
            if (String(dst).includes(`${path.sep}projects${path.sep}`)) projRenames += 1;
            return orig(src, dst);
          },
        },
      });
      assert.equal(await runCli(['receive', ackText], eAck.deps), EXIT.OK);
      assert.equal(projRenames, 1);
      assert.equal(eAck.posts().length, 0);
      const pAfterAck = await readOnlyProject(stateDir);
      assert.equal(pAfterAck.slots[0].state, 'ACTIVE');
      assert.equal(pAfterAck.slots[0].events.length, 2);
      const workEv = pAfterAck.slots[0].events[1];
      assert.equal(workEv.typ, 'WORK');
      assert.equal(workEv.state, 'PLANNED');
      assert.equal(workEv.attempts.length, 0);
      assert.equal(workEv.body.split('\n').slice(4).join('\n'), tplText);
      assert.equal(workEv.body.includes('model-agent'), false);
      assert.equal(workEv.body.includes('Agent model'), false);
    });
  });
});

test('WORK text with --template and --text-file replaces template text while keeping template source and models.agent', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const customFile = path.join(tmp, 'override.txt');
    await fsp.writeFile(customFile, 'Custom work line 1\r\nCustom work line 2', 'utf8');

    const eAdd = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_B, messageId: uid(91) } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', customFile], eAdd.deps), EXIT.OK);
    const proj = await readOnlyProject(stateDir);
    const seat = proj.slots[0];
    assert.equal(proj.stateHost, COMP_A);
    assert.equal(seat.hostComputerId, COMP_B);
    const assignFirstLine = seat.events[0].body.split('\n').slice(4)[0];
    assert.ok(assignFirstLine.includes(`mainHost=${COMP_A}`));
    assert.equal(assignFirstLine.includes(`mainHost=${COMP_B}`), false);
    assert.deepEqual(seat.source, { kind: 'template', id: 'dev' });
    assert.equal(seat.models.agent, 'model-agent');
    assert.equal(seat.workText, 'Custom work line 1\nCustom work line 2');
    const ack = buildReply({ typ: 'ACK', ref: seat.events[0].eventId, from: childId, target: mainId });
    const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck.deps), EXIT.OK);

    const projAfterAck = await readOnlyProject(stateDir);
    const workEv = projAfterAck.slots[0].events[1];
    assert.equal(workEv.typ, 'WORK');
    assert.equal(workEv.state, 'PLANNED');
    assert.equal(workEv.body.split('\n').slice(4).join('\n'), 'Custom work line 1\nCustom work line 2');
    assert.equal(workEv.body.includes('model-agent'), false);
    const parsedWork = parseIncoming(workEv.body);
    assert.equal(parsedWork.kind, 'msg');
    assert.equal(parsedWork.typ, 'WORK');
    assert.equal(parsedWork.damaged, false);
  });
});

// ---------------------------------------------------------------------------
// 5. ACK after final NACK, idempotent repeated ACK (including after exit 6), write errors in step 1 & step 6
// ---------------------------------------------------------------------------
test('ACK after a final NACK is only logged; the seat stays RELEASED and no WORK is planned', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Task for seat', 'utf8');

    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], e.deps), EXIT.OK);
    const pAfterAdd = await readOnlyProject(stateDir);
    assert.equal(pAfterAdd.slots[0].state, 'ASSIGNING');
    const evId = pAfterAdd.slots[0].events[0].eventId;

    const callsBeforeNack = e.calls.length;
    const postsBeforeNack = e.posts().length;
    const nack = buildReply({ typ: 'NACK', reason: 'OCCUPIED', ref: evId, from: childId, target: mainId });
    assert.equal(await runCli(['receive', nack], e.deps), EXIT.FAIL);
    assert.equal(e.calls.length, callsBeforeNack);
    assert.equal(e.posts().length, postsBeforeNack);

    const pAfterNack = await readOnlyProject(stateDir);
    const seatAfterNack = pAfterNack.slots[0];
    const evAfterNack = seatAfterNack.events[0];
    assert.equal(seatAfterNack.state, 'RELEASED');
    assert.equal(evAfterNack.endState, 'FAILED(REJECTED:OCCUPIED)');
    const eventCountAfterNack = seatAfterNack.events.length;
    const logCountAfterNack = evAfterNack.log.length;
    const expectedExit = exitOf(evAfterNack);

    const callsBeforeAck = e.calls.length;
    const postsBeforeAck = e.posts().length;
    const outBeforeAck = e.out.length;
    const ack = buildReply({ typ: 'ACK', ref: evId, from: childId, target: mainId });
    assert.equal(await runCli(['receive', ack], e.deps), expectedExit);
    assert.equal(e.calls.length, callsBeforeAck);
    assert.equal(e.posts().length, postsBeforeAck);
    const ackOut = e.out.slice(outBeforeAck).join('\n');
    assert.ok(ackOut.includes(evId));
    assert.ok(ackOut.includes(evAfterNack.endState));

    const pAfterAck = await readOnlyProject(stateDir);
    const seatAfterAck = pAfterAck.slots[0];
    const evAfterAck = seatAfterAck.events[0];
    assert.equal(seatAfterAck.state, 'RELEASED');
    assert.equal(seatAfterAck.events.length, eventCountAfterNack);
    assert.equal(seatAfterAck.events.some((ev) => ev.typ === 'WORK'), false);
    assert.equal(evAfterAck.endState, 'FAILED(REJECTED:OCCUPIED)');
    assert.equal(evAfterAck.log.length, logCountAfterNack + 1);
    assert.equal(evAfterAck.log.at(-1).typ, 'ACK');
  });
});

test('repeated ACK is idempotent including after write error (exit 6), and step 1 write error exits 6 with 0 POST', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const workFile = path.join(tmp, 'w.txt');
    await fsp.writeFile(workFile, 'Task text', 'utf8');

    // Step 1 write error (ASSIGNING + ATTEMPT(1)) -> exit 6, 0 POST
    const eFail1 = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
      },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes(`${path.sep}projects${path.sep}`)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], eFail1.deps), EXIT.NOT_WRITABLE);
    assert.equal(eFail1.posts().length, 0);

    // Succeed step 1 normally
    const eOk = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], eOk.deps), EXIT.OK);
    const assignId = (await readOnlyProject(stateDir)).slots[0].events[0].eventId;
    const ack = buildReply({ typ: 'ACK', ref: assignId, from: childId, target: mainId });

    // Step 6 write error on first ACK -> exit 6, seat stays ASSIGNING, no WORK
    const eAckFail = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes(`${path.sep}projects${path.sep}`)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['receive', ack], eAckFail.deps), EXIT.NOT_WRITABLE);
    const pStill = await readOnlyProject(stateDir);
    assert.equal(pStill.slots[0].state, 'ASSIGNING');
    assert.equal(pStill.slots[0].events.length, 1);

    // Repeated ACK succeeds -> ACTIVE + exactly 1 planned WORK
    const eAck1 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck1.deps), EXIT.OK);
    const p1 = await readOnlyProject(stateDir);
    assert.equal(p1.slots[0].state, 'ACTIVE');
    assert.equal(p1.slots[0].events.length, 2);
    const workId = p1.slots[0].events[1].eventId;

    // Third identical ACK -> idempotent, still exactly 1 WORK with same id
    const eAck2 = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck2.deps), EXIT.OK);
    const p2 = await readOnlyProject(stateDir);
    assert.equal(p2.slots[0].events.length, 2);
    assert.equal(p2.slots[0].events[1].eventId, workId);
    assert.equal(p2.slots[0].events[0].log.length, 2);
  });
});

// ---------------------------------------------------------------------------
// 6. Pre-check after CHECK wait: session becomes occupied during wait
// ---------------------------------------------------------------------------
test('pre-check after CHECK wait: session occupied during verifyModel exits 7 OCCUPIED, seat stays MODEL, 0 ASSIGN POST', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    let injected = false;
    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      sleep: async (ms) => {
        clock.t += ms;
        if (!injected) {
          injected = true;
          await writeProjectFile(stateDir, {
            formatVersion: FORMAT_VERSION, projectId: uid(700), name: 'Rival Project', status: 'ACTIVE',
            stateHost: COMP_A, stateDirId: proj.stateDirId,
            main: { roleId: uid(701), sessionId: uid(702) },
            slots: [{ roleId: uid(703), name: 'RivalSeat', source: { kind: 'existing', id: childId }, sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null }, state: 'ACTIVE', events: [] }],
            questions: [], ledger: {},
          });
        }
      },
      routes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(92) } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /OCCUPIED/);
    assert.match(e.err.join('\n'), /Rival Project/);
    const assignPosts = e.posts().filter((c) => c.path === `/api/v0/sessions/${childId}/messages` && c.body.text.startsWith('[wsr/1 ASSIGN '));
    assert.equal(assignPosts.length, 0);
    const cur = JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', `${proj.projectId}.json`), 'utf8'));
    assert.equal(cur.slots[0].state, 'MODEL');
    assert.equal(cur.slots[0].events.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 7. Two mains on two hosts, one child -> 1 ACK, 1 NACK(OCCUPIED) -> second seat RELEASED
// ---------------------------------------------------------------------------
test('two mains on two hosts compete for one child: first gets ACK, second gets NACK(OCCUPIED) -> seat RELEASED, no RELEASE, no POST', async () => {
  await withTempHome(async (main1Home) => {
    await withTempHome(async (main2Home) => {
      await withTempHome(async (childHome) => {
        const main1 = uid(1), main2 = uid(2), childId = uid(3);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const p1 = await setupActiveProject(main1Home, main1, { title: 'Proj One', computerId: COMP_A, clock });
        const p2 = await setupActiveProject(main2Home, main2, { title: 'Proj Two', computerId: COMP_B, clock });
        const wf1 = path.join(main1Home, 'w1.txt'), wf2 = path.join(main2Home, 'w2.txt');
        await fsp.writeFile(wf1, 'Work 1', 'utf8');
        await fsp.writeFile(wf2, 'Work 2', 'utf8');

        let assign1 = null, assign2 = null;
        const routesFor = (cb) => ({
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Shared Child', access: 'owner' })]),
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Shared Child', computerId: COMP_A }),
          [`POST /api/v0/sessions/${childId}/messages`]: (rec) => { cb(rec.body.text); return { status: 200, json: { ok: true } }; },
        });
        const e1 = makeEnv(main1Home, { clock, uuidStart: 100, env: { FACTORY_SESSION_ID: main1 }, routes: routesFor((t) => { assign1 = t; }) });
        const e2 = makeEnv(main2Home, { clock, uuidStart: 200, env: { FACTORY_SESSION_ID: main2 }, routes: routesFor((t) => { assign2 = t; }) });
        assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf1], e1.deps), EXIT.OK);
        assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf2], e2.deps), EXIT.OK);

        const replies = [];
        const childRoutes = {
          [`POST /api/v0/sessions/${main1}/messages`]: (rec) => { replies.push({ to: main1, text: rec.body.text }); return { status: 200, json: { ok: true } }; },
          [`POST /api/v0/sessions/${main2}/messages`]: (rec) => { replies.push({ to: main2, text: rec.body.text }); return { status: 200, json: { ok: true } }; },
        };
        const ec1 = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId }, routes: childRoutes });
        assert.equal(await runCli(['receive', assign1], ec1.deps), EXIT.OK);
        const ec2 = makeEnv(childHome, { clock, env: { FACTORY_SESSION_ID: childId }, routes: childRoutes });
        assert.equal(await runCli(['receive', assign2], ec2.deps), EXIT.FAIL);

        assert.equal(replies.length, 2);
        assert.ok(replies[0].text.startsWith('[wsr/1 ACK '));
        assert.ok(replies[1].text.startsWith('[wsr/1 NACK '));
        assert.match(replies[1].text, /reason=OCCUPIED project=Proj One/);

        const e1Ack = makeEnv(main1Home, { clock, env: { FACTORY_SESSION_ID: main1 } });
        assert.equal(await runCli(['receive', replies[0].text], e1Ack.deps), EXIT.OK);
        assert.equal((await readOnlyProject(p1.stateDir)).slots[0].state, 'ACTIVE');

        const e2Nack = makeEnv(main2Home, { clock, env: { FACTORY_SESSION_ID: main2 } });
        assert.equal(await runCli(['receive', replies[1].text], e2Nack.deps), EXIT.FAIL);
        assert.equal(e2Nack.posts().length, 0);
        const proj2 = await readOnlyProject(p2.stateDir);
        assert.equal(proj2.slots[0].state, 'RELEASED');
        assert.equal(proj2.slots[0].events.length, 1);
        assert.equal(proj2.slots[0].events[0].endState, 'FAILED(REJECTED:OCCUPIED)');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 8. Unclear start (timeout, 500, 201 without sessionId) and rejected start (400, 403)
// ---------------------------------------------------------------------------
test('unclear start (timeout, 500, 201 without sessionId) -> UNCLEAR exit 3 with 1 POST; 400 and 403 -> DISCARDED(START_REFUSED) exit 1', async () => {
  const unclearCases = [
    ['timeout', Object.assign(new Error('aborted'), { name: 'AbortError' })],
    ['500', { status: 500, json: { error: 'boom' } }],
    ['201 without sessionId', { status: 201, json: { computerId: COMP_A, messageId: uid(99) } }],
    ['201 with non-uuid sessionId', { status: 201, json: { sessionId: 'not-a-uuid', computerId: COMP_A, messageId: uid(900) } }],
  ];
  for (const [label, spec] of unclearCases) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1);
      const { stateDir } = await setupActiveProject(tmp, mainId);
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: { 'POST /api/v0/sessions/workstreams': () => spec },
      });
      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.PENDING, label);
      assert.equal(e.posts().length, 1, label);
      assert.equal(e.out.join('\n').includes('läuft'), false, label);
      assert.equal(e.out.join('\n').includes('abgebrochen'), false, label);
      const seat = (await readOnlyProject(stateDir)).slots[0];
      assert.equal(seat.state, 'UNCLEAR', label);
      assert.equal('reason' in seat, false, label);
    });
  }
  for (const status of [400, 403]) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1);
      const { stateDir } = await setupActiveProject(tmp, mainId);
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: { 'POST /api/v0/sessions/workstreams': { status, json: { error: 'rejected' } } },
      });
      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.FAIL, `HTTP ${status}`);
      assert.equal(e.posts().length, 1);
      const seat = (await readOnlyProject(stateDir)).slots[0];
      assert.equal(seat.state, 'DISCARDED');
      assert.equal(seat.reason, 'START_REFUSED');
    });
  }
});

test('start refused for the API key (HTTP 401, key missing at the send) -> original error, exit 1, no open seat, project can be closed', async () => {
  for (const [label, spec, dropKey, code, posts] of [
    ['401', { status: 401, json: { error: 'expired' } }, false, 'AUTH', 1],
    ['no key', { status: 201, json: {} }, true, 'NO_KEY', 0],
  ]) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1);
      const { stateDir } = await setupActiveProject(tmp, mainId);
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: { 'POST /api/v0/sessions/workstreams': () => spec },
      });
      if (dropKey) {
        // The first id is drawn after the preflight, so the key is gone only at the send.
        const { randomUUID } = e.deps;
        e.deps.randomUUID = () => { delete e.deps.env.FACTORY_API_KEY; return randomUUID(); };
      }
      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.FAIL, label);
      assert.equal(e.posts().length, posts, label);
      assert.match(e.err.join('\n'), new RegExp(`^${code}: .*FACTORY_API_KEY`, 'm'), label);
      const seats = (await readOnlyProject(stateDir)).slots;
      assert.deepEqual(seats.map((s) => s.state), ['DISCARDED'], label);
      const close = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['project', 'close'], close.deps), EXIT.OK, label);
    });
  }
});

// ---------------------------------------------------------------------------
// 10. Redaction on start POST, CHECK, ASSIGN, planned WORK, NACK(OCCUPIED) + required io.redact
// ---------------------------------------------------------------------------
test('redaction: API key in project title and sender name never appears in start POST, CHECK, ASSIGN, planned WORK, or NACK(OCCUPIED); stored name stays raw; real mainHost and until preserved; the child refuses the same ASSIGN at its real until', async () => {
  await withTempHome(async (main1Home) => {
    await withTempHome(async (main2Home) => {
      await withTempHome(async (childHome) => {
        const main1 = uid(1), main2 = uid(2), childId = uid(3);
        const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
        const secretName = `Secret-${FAKE_KEY}-Proj`;
        const secretRole = `Role-${FAKE_KEY}`;
        const { stateDir: dir1 } = await setupActiveProject(main1Home, main1, {
          title: secretName, computerId: COMP_A, clock,
          templates: [{ id: 'dev', title: secretRole, text: 'Implement feature safely.' }],
        });
        await setupActiveProject(main2Home, main2, { title: 'Clean Main Two', computerId: COMP_B, clock });

        const allBodies = [];
        let assign1 = null, assign2 = null;
        const e1 = makeEnv(main1Home, {
          clock, env: { FACTORY_SESSION_ID: main1 },
          routes: {
            'POST /api/v0/sessions/workstreams': (rec) => {
              allBodies.push(['start', JSON.stringify(rec.body)]);
              return { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(94) } };
            },
            ...makeModelCheckRoutes(childId, {
              answerModelId: 'model-orch',
              postSpec: (rec) => {
                allBodies.push(['msg1', rec.body.text]);
                if (rec.body.text.startsWith('[wsr/1 ASSIGN ')) assign1 = rec.body.text;
                return { status: 200, json: { ok: true } };
              },
            }),
          },
        });
        assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e1.deps), EXIT.OK);
        // Stored project name and seat name stay raw
        const storedProj = await readOnlyProject(dir1);
        assert.equal(storedProj.name, secretName);
        assert.equal(storedProj.slots[0].name, secretRole);
        const untilMatch = /until=(\S+)/.exec(assign1);
        assert.ok(untilMatch);
        const realUntil = untilMatch[1];
        assert.equal(realUntil, new Date(clock.t + 50 * MIN).toISOString());
        const untilMs = Date.parse(realUntil);

        // Fresh child refuses the same ASSIGN at its exact real until instant
        await withTempHome(async (expiredChildHome) => {
          let expiredNack = null;
          const ecExpired = makeEnv(expiredChildHome, {
            clock: { t: untilMs }, env: { FACTORY_SESSION_ID: childId },
            routes: { [`POST /api/v0/sessions/${main1}/messages`]: (rec) => { expiredNack = rec.body.text; return { status: 200, json: { ok: true } }; } },
          });
          assert.equal(await runCli(['receive', assign1], ecExpired.deps), EXIT.FAIL);
          assert.equal(typeof expiredNack, 'string');
          const parsedNack = parseIncoming(expiredNack);
          assert.equal(parsedNack.kind, 'reply');
          assert.equal(parsedNack.typ, 'NACK');
          assert.equal(parsedNack.reason, 'UNASSIGNED');
          const expiredSessPath = path.join(ecExpired.stateDir, 'sessions', `${childId}.json`);
          const expiredSessExists = await fsp.access(expiredSessPath).then(() => true, () => false);
          assert.equal(expiredSessExists, false);
          allBodies.push(['nack-expired', expiredNack]);
        });

        // Child accepts ASSIGN 1 one millisecond before its real until -> reads real mainHost -> sends ACK
        let ack1 = null;
        const ec1 = makeEnv(childHome, {
          clock: { t: untilMs - 1 }, env: { FACTORY_SESSION_ID: childId },
          routes: { [`POST /api/v0/sessions/${main1}/messages`]: (rec) => { ack1 = rec.body.text; return { status: 200, json: { ok: true } }; } },
        });
        assert.equal(await runCli(['receive', assign1], ec1.deps), EXIT.OK);
        assert.ok(ack1.startsWith('[wsr/1 ACK '));
        const childSess = JSON.parse(await fsp.readFile(path.join(ec1.stateDir, 'sessions', `${childId}.json`), 'utf8'));
        assert.equal(childSess.membership.mainHost, COMP_A);
        assert.equal(childSess.membership.projectName.includes(FAKE_KEY), false);

        // Main 1 receives ACK -> planned WORK is stored redacted; len and sha belong to redacted text
        const e1Ack = makeEnv(main1Home, { clock, env: { FACTORY_SESSION_ID: main1 } });
        assert.equal(await runCli(['receive', ack1], e1Ack.deps), EXIT.OK);
        const projAfterAck = await readOnlyProject(dir1);
        const storedWork = projAfterAck.slots[0].events[1];
        assert.equal(storedWork.typ, 'WORK');
        assert.equal(storedWork.state, 'PLANNED');
        assert.equal(projAfterAck.slots[0].workText, 'Implement feature safely.');
        assert.equal(parseIncoming(storedWork.body).damaged, false);
        allBodies.push(['work', storedWork.body]);

        // Now test NACK(OCCUPIED) when child's stored membership OR active main project has RAW key in name
        childSess.membership.projectName = secretName;
        await fsp.writeFile(path.join(ec1.stateDir, 'sessions', `${childId}.json`), JSON.stringify(childSess, null, 2) + '\n', 'utf8');
        const wf2 = path.join(main2Home, 'w2.txt');
        await fsp.writeFile(wf2, 'Work 2', 'utf8');
        const e2 = makeEnv(main2Home, {
          clock, env: { FACTORY_SESSION_ID: main2 },
          routes: {
            'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
            [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
            [`POST /api/v0/sessions/${childId}/messages`]: (rec) => { assign2 = rec.body.text; return { status: 200, json: { ok: true } }; },
          },
        });
        assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf2], e2.deps), EXIT.OK);
        const ec2 = makeEnv(childHome, {
          clock, env: { FACTORY_SESSION_ID: childId },
          routes: { [`POST /api/v0/sessions/${main2}/messages`]: (rec) => { allBodies.push(['nack-occupied', rec.body.text]); return { status: 200, json: { ok: true } }; } },
        });
        assert.equal(await runCli(['receive', assign2], ec2.deps), EXIT.FAIL);

        // Also test NACK(OCCUPIED) from active main project with raw key in name
        const eMainOccupied = makeEnv(main1Home, {
          clock, env: { FACTORY_SESSION_ID: main1 },
          routes: { [`POST /api/v0/sessions/${main2}/messages`]: (rec) => { allBodies.push(['nack-main-occupied', rec.body.text]); return { status: 200, json: { ok: true } }; } },
        });
        const assignToMain1 = buildMessage({
          typ: 'ASSIGN', eventId: uid(888), projectId: uid(889), from: main2, target: main1, roleId: uid(890),
          name: 'Other', text: `project=Other mainHost=${COMP_B} until=2026-05-01T12:50:00.000Z`,
        }).body;
        assert.equal(await runCli(['receive', assignToMain1], eMainOccupied.deps), EXIT.FAIL);

        assert.equal(allBodies.length, 7); // start, CHECK, ASSIGN, expired NACK, WORK, child NACK(OCCUPIED), main NACK(OCCUPIED)
        for (const [kind, body] of allBodies) {
          assert.equal(body.includes(FAKE_KEY), false, `${kind} leaked API key`);
        }

        // Direct call to runReceive without io.redact must throw, never falling back to raw
        await assert.rejects(
          () => runReceive({ parsed: { kind: 'msg', typ: 'MSG' }, dir: dir1, ownId: main1, rest: {}, deps: e1.deps }, { out: () => {}, err: () => {}, safeText: (s) => s }),
          /redact/,
        );
      });
    });
  });
});

test('start POST brief redacts API key from --agent-model while seat.models.agent stores the raw id', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    let startBrief = null;
    const e = makeEnv(tmp, {
      clock,
      env: { FACTORY_SESSION_ID: mainId },
      execFile: async () => ({
        stdout: [
          'Usage: droid exec [options]',
          '',
          'Available Models:',
          '  model-orch   Orchestrator model',
          `  ${FAKE_KEY}  Agent model`,
          '',
        ].join('\n'),
      }),
      routes: {
        'POST /api/v0/sessions/workstreams': (rec) => {
          startBrief = rec.body.brief;
          return { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(98) } };
        },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', FAKE_KEY], e.deps), EXIT.OK);
    assert.equal(typeof startBrief, 'string');
    assert.equal(startBrief.includes(FAKE_KEY), false);
    assert.equal(startBrief.includes('[REDACTED]'), true);
    const seat = (await readOnlyProject(stateDir)).slots[0];
    assert.equal(seat.models.agent, FAKE_KEY);
  });
});

// ---------------------------------------------------------------------------
// 11. Crash tests (real child processes, unlock --yes + next real command, no manual lock rm)
// ---------------------------------------------------------------------------
const CRASH_ADD_SCRIPT = `
import * as fsp from 'node:fs/promises';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const home = process.env.WSR_HOME;
const mainId = process.env.WSR_MAIN_ID;
const childId = process.env.WSR_CHILD_ID;
const mode = process.env.WSR_MODE;
const argv = JSON.parse(process.env.WSR_ARGV);
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
let seq = Number(process.env.WSR_UUID_START || '400');
let projRenames = 0;
let checkBody = null;
const bin = process.platform === 'win32' ? 'C:\\\\fake-bin' : '/fake-bin';
const prog = path.join(bin, process.platform === 'win32' ? 'droid.exe' : 'droid');
const fs = {
  ...fsp,
  stat: async (p, ...r) => (p === prog ? { isFile: () => true } : fsp.stat(p, ...r)),
  access: async (p, ...r) => (p === prog ? undefined : fsp.access(p, ...r)),
  rename: async (src, dst) => {
    const isProj = String(dst).includes(path.sep + 'projects' + path.sep);
    if (isProj) {
      projRenames += 1;
      if (mode === 'before-rename-' + projRenames) process.exit(9);
    }
    const res = await fsp.rename(src, dst);
    if (isProj && mode === 'after-rename-' + projRenames) process.exit(9);
    return res;
  },
};
const fetch = async (url, init = {}) => {
  const u = new URL(url), m = (init.method || 'GET').toUpperCase(), b = init.body ? JSON.parse(init.body) : undefined;
  let status = 200, json = { ok: true };
  if (m === 'POST' && u.pathname === '/api/v0/sessions/workstreams') {
    if (mode === 'after-start-post') { process.exit(9); }
    status = 201; json = { sessionId: childId, computerId: 'comp-host-alpha', messageId: uid(999) };
  } else if (m === 'GET' && u.pathname === '/api/v0/sessions/workstreams/home') {
    json = { workstreams: [{ sessionId: childId, title: 'Child', status: 'running', access: 'owner', needsActionCount: 0, preview: '', createdAt: '2026-05-01T10:00:00.000Z', updatedAt: '2026-05-01T11:00:00.000Z' }], pagination: { hasMore: false, nextCursor: null } };
  } else if (m === 'GET' && u.pathname === '/api/v0/sessions/' + childId) {
    json = { sessionId: childId, title: 'Child', status: 'running', computerId: 'comp-host-alpha' };
  } else if (m === 'POST' && u.pathname === '/api/v0/sessions/' + childId + '/messages') {
    if (b?.text?.startsWith('[wsr/1 CHECK ')) checkBody = b.text;
  } else if (m === 'GET' && u.pathname === '/api/v0/sessions/' + childId + '/messages') {
    json = { messages: [{ seq: 2, role: 'assistant', modelId: 'model-orch', text: 'ok' }, { seq: 1, role: 'user', text: checkBody }], pagination: { hasMore: false, nextCursor: null } };
  }
  const raw = JSON.stringify(json);
  return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => json };
};
const clk = { t: Date.parse('2026-05-01T12:00:00.000Z') };
const code = await runCli(argv, {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home },
  fs, platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId, PATH: bin },
  fetch, execFile: async () => ({ stdout: 'Available Models:\\n  model-orch\\n  model-agent\\n' }),
  sleep: async (ms) => { clk.t += ms; if (mode === 'during-model-check') process.exit(9); },
  now: () => new Date(clk.t), randomUUID: () => uid(++seq),
  out: (l) => console.log(l), err: (l) => console.error(l),
});
process.exit(code);
`;

test('crash around step 1 (DRAFT rename): file is all old or all new and status restarts cleanly with 0 POST', { timeout: 30000 }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  for (const mode of ['before-rename-1', 'after-rename-1']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2);
      const { stateDir } = await setupActiveProject(tmp, mainId);
      const res = await spawnChildScript(CRASH_ADD_SCRIPT, {
        WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId,
        WSR_MODE: mode,
        WSR_ARGV: JSON.stringify(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent']),
      });
      assert.equal(res.code, 9);
      const proj = await readOnlyProject(stateDir);
      if (mode === 'before-rename-1') {
        assert.equal(proj.slots.length, 0);
      } else {
        assert.equal(proj.slots.length, 1);
        assert.equal(proj.slots[0].state, 'DRAFT');
      }
      const eStatus = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
      assert.equal(eStatus.posts().length, 0);
    });
  }
});

test('crash injection in STARTING, MODEL (during check & after check), ASSIGNING rename, and ACK rename keeps all old or all new with 0 second start POST', { timeout: 60000 }, async () => {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  const tplArgv = JSON.stringify(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent']);

  // Crash around STARTING rename and after start POST -> all old (DRAFT) or all new (STARTING), status restarts with 0 POST
  for (const mode of ['before-rename-2', 'after-rename-2', 'after-start-post']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2);
      const { stateDir, proj } = await setupActiveProject(tmp, mainId);
      const c = await spawnChildScript(CRASH_ADD_SCRIPT, {
        WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId,
        WSR_MODE: mode, WSR_ARGV: tplArgv,
      });
      assert.equal(c.code, 9);
      const seat = (await readOnlyProject(stateDir)).slots[0];
      assert.equal(seat.state, mode === 'before-rename-2' ? 'DRAFT' : 'STARTING');
      const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
      const bytesBefore = await fsp.readFile(projPath);
      const eStatus = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
      assert.equal(eStatus.posts().length, 0);
      assert.equal(eStatus.calls.filter((x) => x.path === '/api/v0/sessions/workstreams').length, 0);
      // status only lists open events; a seat left in DRAFT or STARTING has none and stays untouched on disk
      assert.deepEqual(eStatus.out, ['no open events']);
      assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    });
  }

  // Crash right after MODEL saved (after-rename-3, lock held) and during verifyModel (lock NOT held) -> status restarts with 0 start POST
  for (const mode of ['before-rename-3', 'after-rename-3', 'during-model-check']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2);
      const { stateDir } = await setupActiveProject(tmp, mainId);
      const c = await spawnChildScript(CRASH_ADD_SCRIPT, {
        WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId,
        WSR_MODE: mode, WSR_ARGV: tplArgv,
      });
      assert.equal(c.code, 9);
      const seat = (await readOnlyProject(stateDir)).slots[0];
      assert.equal(seat.state, mode === 'before-rename-3' ? 'STARTING' : 'MODEL');
      const eStatus = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
      assert.equal(eStatus.posts().length, 0);
      assert.equal(eStatus.calls.filter((x) => x.path === '/api/v0/sessions/workstreams').length, 0);
    });
  }

  // Crash around ASSIGNING + ATTEMPT(1) rename (rename 4: before vs after) -> file all old (MODEL) or all new (ASSIGNING + ATTEMPT)
  for (const mode of ['before-rename-4', 'after-rename-4']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2);
      const { stateDir } = await setupActiveProject(tmp, mainId);
      const c = await spawnChildScript(CRASH_ADD_SCRIPT, {
        WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId,
        WSR_MODE: mode, WSR_ARGV: tplArgv,
      });
      assert.equal(c.code, 9);
      const seat = (await readOnlyProject(stateDir)).slots[0];
      if (mode === 'before-rename-4') {
        assert.equal(seat.state, 'MODEL');
        assert.equal(seat.events.length, 0);
      } else {
        assert.equal(seat.state, 'ASSIGNING');
        assert.equal(seat.events.length, 1);
        assert.equal(seat.events[0].state, 'ATTEMPT');
      }
      const eStatus = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['status'], eStatus.deps), EXIT.OK);
      assert.equal(eStatus.posts().length, 0);
    });
  }

  // Crash around ACK rename (ACTIVE + planned WORK: before-rename-1 vs after-rename-1) -> all old or all new
  for (const mode of ['before-rename-1', 'after-rename-1']) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2);
      const { stateDir } = await setupActiveProject(tmp, mainId);
      const wf = path.join(tmp, 'w.txt');
      await fsp.writeFile(wf, 'Task', 'utf8');
      const eAdd = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
          [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
          [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
        },
      });
      assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);
      const assignId = (await readOnlyProject(stateDir)).slots[0].events[0].eventId;
      const ack = buildReply({ typ: 'ACK', ref: assignId, from: childId, target: mainId });

      const c = await spawnChildScript(CRASH_ADD_SCRIPT, {
        WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId,
        WSR_MODE: mode, WSR_ARGV: JSON.stringify(['receive', ack]),
      });
      assert.equal(c.code, 9);
      const seat = (await readOnlyProject(stateDir)).slots[0];
      if (mode === 'before-rename-1') {
        assert.equal(seat.state, 'ASSIGNING');
        assert.equal(seat.events.length, 1);
      } else {
        assert.equal(seat.state, 'ACTIVE');
        assert.equal(seat.events.length, 2);
        assert.equal(seat.events[1].typ, 'WORK');
        assert.equal(seat.events[1].state, 'PLANNED');
      }
      // Repeating real receive command reaches ACTIVE with exactly 1 planned WORK
      const eRecover = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(['receive', ack], eRecover.deps), EXIT.OK);
      const finalSeat = (await readOnlyProject(stateDir)).slots[0];
      assert.equal(finalSeat.state, 'ACTIVE');
      assert.equal(finalSeat.events.filter((ev) => ev.typ === 'WORK').length, 1);
    });
  }
});

// ---------------------------------------------------------------------------
// 12. Two real processes against one HOME: 1 exit 0, 1 exit 7 (OCCUPIED or LOCK_BUSY), 0 POST from loser
// ---------------------------------------------------------------------------
const RACE_CHILD_SCRIPT = `
import * as fsp from 'node:fs/promises';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_CLI_URL);
const home = process.env.WSR_HOME;
const mainId = process.env.WSR_MAIN_ID;
const childId = process.env.WSR_CHILD_ID;
const workFile = process.env.WSR_WORK_FILE;
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
let seq = Number(process.env.WSR_UUID_START);
let posts = 0;
const fetch = async (url, init = {}) => {
  const u = new URL(url), m = (init.method || 'GET').toUpperCase();
  let json = { ok: true };
  if (m === 'POST') posts += 1;
  if (m === 'GET' && u.pathname === '/api/v0/sessions/workstreams/home') {
    json = { workstreams: [{ sessionId: childId, title: 'Child', status: 'running', access: 'owner', needsActionCount: 0, preview: '', createdAt: '2026-05-01T10:00:00.000Z', updatedAt: '2026-05-01T11:00:00.000Z' }], pagination: { hasMore: false, nextCursor: null } };
  } else if (m === 'GET' && u.pathname === '/api/v0/sessions/' + childId) {
    json = { sessionId: childId, title: 'Child', status: 'running', computerId: 'comp-host-alpha' };
  }
  const raw = JSON.stringify(json);
  return { ok: true, status: 200, text: async () => raw, json: async () => json };
};
const err = [];
const code = await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile], {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home },
  fs: fsp, platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: mainId },
  fetch, now: () => new Date('2026-05-01T12:00:00.000Z'), randomUUID: () => uid(++seq),
  out: () => {}, err: (l) => err.push(l),
});
console.log(JSON.stringify({ code, posts, err }));
process.exit(code);
`;

test('two real processes against one HOME: one exits 0, one exits 7 (OCCUPIED or LOCK_BUSY) with 0 POST from loser', { timeout: 30000 }, async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    await setupActiveProject(tmp, mainId);
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Concurrent task', 'utf8');
    const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
    const [r1, r2] = await Promise.all([
      spawnChildScript(RACE_CHILD_SCRIPT, { WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId, WSR_WORK_FILE: wf, WSR_UUID_START: '100' }),
      spawnChildScript(RACE_CHILD_SCRIPT, { WSR_CLI_URL: cliUrl, WSR_HOME: tmp, WSR_MAIN_ID: mainId, WSR_CHILD_ID: childId, WSR_WORK_FILE: wf, WSR_UUID_START: '200' }),
    ]);
    const p1 = JSON.parse(r1.stdout.trim()), p2 = JSON.parse(r2.stdout.trim());
    const winner = p1.code === EXIT.OK ? p1 : p2;
    const loser = p1.code === EXIT.OK ? p2 : p1;
    assert.equal(winner.code, EXIT.OK);
    assert.equal(winner.posts, 1);
    assert.equal(loser.code, EXIT.REJECTED);
    assert.equal(loser.posts, 0);
    assert.match(loser.err.join('\n'), /OCCUPIED|LOCK_BUSY/);
  });
});

// ---------------------------------------------------------------------------
// 13. Existing path with model id
// ---------------------------------------------------------------------------
test('existing path with model id runs PATCH+CHECK then ASSIGN', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Existing task', 'utf8');

    const sentAssigns = [];
    const eAdd = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Worker', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Worker', computerId: COMP_B }),
        ...makeModelCheckRoutes(childId, {
          answerModelId: 'model-orch',
          postSpec: (rec) => {
            if (rec.body.text.startsWith('[wsr/1 ASSIGN ')) sentAssigns.push(rec.body.text);
            return { status: 200, json: { ok: true } };
          },
        }),
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'model-orch', '--text-file', wf, '--force'], eAdd.deps), EXIT.OK);
    assert.equal(eAdd.calls.filter((c) => c.path === '/api/v0/sessions/workstreams').length, 0);
    assert.equal(eAdd.patches().length, 1);
    assert.equal(sentAssigns.length, 1);
    const pAfter = await readOnlyProject(stateDir);
    assert.equal(pAfter.slots[0].state, 'ASSIGNING');
    assert.equal(pAfter.slots[0].hostComputerId, COMP_B);
    assert.equal(pAfter.slots[0].models.orchestrator, 'model-orch');
    assert.equal(pAfter.slots[0].events.length, 1);
  });
});

// ---------------------------------------------------------------------------
// 14. Edge cases: lone surrogates, catalog.json, main occupancy, workText redaction
// ---------------------------------------------------------------------------
test('lone surrogate in template title is replaced by space in start POST title while preserving marker and valid emoji', async () => {
  const cases = [
    ['mixed lone high and low surrogates', 'Backend \uD800Dev 😀\uDC00', (title, s8) => {
      assert.equal(/\p{Cs}/u.test(title), false);
      assert.equal(title, `Backend  Dev 😀 [wsr:${s8}]`);
    }],
    ['only lone surrogate falls back to roleId', '\uD800', (title, s8, roleId) => {
      assert.equal(/\p{Cs}/u.test(title), false);
      assert.equal(title, `${roleId} [wsr:${s8}]`);
    }],
  ];
  for (const [label, tplTitle, check] of cases) {
    await withTempHome(async (tmp) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const { stateDir } = await setupActiveProject(tmp, mainId, {
        clock,
        templates: [{ id: 'dev', title: tplTitle, text: 'Build feature.' }],
      });
      let startTitle = null;
      const e = makeEnv(tmp, {
        clock,
        env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'POST /api/v0/sessions/workstreams': (rec) => {
            startTitle = rec.body.title;
            return { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(95) } };
          },
          ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
        },
      });
      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.OK, label);
      const seat = (await readOnlyProject(stateDir)).slots[0];
      const slot8 = seat.roleId.slice(0, 8).toLowerCase();
      assert.ok(startTitle.endsWith(` [wsr:${slot8}]`), label);
      check(startTitle, slot8, seat.roleId);
    });
  }
});

test('catalog.json strict shape: higher formatVersion exits 5; missing version, non-array templates, items key, bad entries, duplicate id, extra root field exit 2; extra entry fields ignored', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:20:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock, templates: null });
    await writeDueOutboxRetry(stateDir, {
      eventId: uid(80), targetId: uid(81), createdAt: '2026-05-01T12:00:00.000Z',
      attempts: [{ k: 1, at: '2026-05-01T12:00:00.000Z', endpoint: 'messages', class: '404', status: 404, errno: null }],
    });
    const catPath = path.join(stateDir, 'catalog.json');
    const argv = ['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'];

    // Higher formatVersion -> exit 5
    await fsp.writeFile(catPath, JSON.stringify({ formatVersion: 2, templates: [{ id: 'dev', title: 'Dev', text: 'Do work' }] }), 'utf8');
    {
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId }, clock });
      assert.equal(await runCli(argv, e.deps), EXIT.VERSION);
      assert.match(e.err.join('\n'), /FORMATVERSION/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
    }
    await fsp.writeFile(catPath, JSON.stringify({ formatVersion: 2, unexpected: true, templates: [{ id: 'dev', title: 'Dev', text: 'Do work' }] }), 'utf8');
    {
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId }, clock });
      assert.equal(await runCli(argv, e.deps), EXIT.VERSION);
      assert.match(e.err.join('\n'), /FORMATVERSION/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.calls.length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);
    }

    const badCatalogs = [
      ['missing formatVersion', { templates: [{ id: 'dev', title: 'Dev', text: 'Work' }] }, 'formatVersion must be 1'],
      ['formatVersion 0', { formatVersion: 0, templates: [{ id: 'dev', title: 'Dev', text: 'Work' }] }, 'formatVersion must be 1'],
      ['formatVersion string', { formatVersion: '1', templates: [{ id: 'dev', title: 'Dev', text: 'Work' }] }, 'formatVersion must be 1'],
      ['templates not an array (object)', { formatVersion: 1, templates: {} }, 'templates must be an array'],
      ['templates missing', { formatVersion: 1 }, 'templates must be an array'],
      ['items key instead of templates', { formatVersion: 1, items: [{ id: 'dev', title: 'Dev', text: 'Work' }] }, 'templates must be an array'],
      ['entry without string id (missing)', { formatVersion: 1, templates: [{ title: 'Dev', text: 'Work' }] }, 'invalid template entry'],
      ['entry without string id (number)', { formatVersion: 1, templates: [{ id: 1, title: 'Dev', text: 'Work' }] }, 'invalid template entry'],
      ['entry without string title (missing)', { formatVersion: 1, templates: [{ id: 'dev', text: 'Work' }] }, 'invalid template entry'],
      ['entry without string title (number)', { formatVersion: 1, templates: [{ id: 'dev', title: 42, text: 'Work' }] }, 'invalid template entry'],
      ['entry without string text (missing)', { formatVersion: 1, templates: [{ id: 'dev', title: 'Dev' }] }, 'invalid template entry'],
      ['entry without string text (number)', { formatVersion: 1, templates: [{ id: 'dev', title: 'Dev', text: 99 }] }, 'invalid template entry'],
      ['duplicate id (same as requested)', { formatVersion: 1, templates: [
        { id: 'dev', title: 'Dev 1', text: 'Work 1' },
        { id: 'dev', title: 'Dev 2', text: 'Work 2' },
      ] }, 'duplicate template id'],
      ['duplicate id (other entry)', { formatVersion: 1, templates: [
        { id: 'dev', title: 'Dev', text: 'Work' },
        { id: 'qa', title: 'QA 1', text: 'Test 1' },
        { id: 'qa', title: 'QA 2', text: 'Test 2' },
      ] }, 'duplicate template id'],
      ['extra root field', { formatVersion: 1, unexpected: true, templates: [{ id: 'dev', title: 'Dev', text: 'Work' }] }, 'unknown root field'],
    ];

    for (const [label, payload, expectedErr] of badCatalogs) {
      await fsp.writeFile(catPath, JSON.stringify(payload), 'utf8');
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, { env: { FACTORY_SESSION_ID: mainId }, clock });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, label);
      const stderrText = e.err.join('\n');
      assert.ok(stderrText.includes(expectedErr), label);
      assert.equal(stderrText.includes('unknown template'), false, label);
      assert.equal(e.fsMutating.length, 0, `${label}: 0 writes`);
      assert.equal(e.calls.length, 0, `${label}: 0 network`);
      assert.deepEqual(await snapshotTree(stateDir), before, `${label}: state untouched`);
    }

    // Unknown extra fields on an entry are ignored -> valid
    await fsp.writeFile(catPath, JSON.stringify({
      formatVersion: 1,
      templates: [{ id: 'dev', title: 'Dev Extra', text: 'Work with extras', description: 'ignored', tags: ['a', 'b'] }],
    }), 'utf8');
    const eOk = makeEnv(tmp, {
      env: { FACTORY_SESSION_ID: mainId },
      clock,
      routes: {
        [`POST /api/v0/sessions/${uid(81)}/messages`]: { status: 200, json: { ok: true } },
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(96) } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    assert.equal(await runCli(argv, eOk.deps), EXIT.OK);
    const seat = (await readOnlyProject(stateDir)).slots[0];
    assert.equal(seat.name, 'Dev Extra');
    assert.equal(seat.workText, 'Work with extras');
  });
});

test('main occupancy: project of main with status CLOSED does not occupy; PAUSIERT occupies (exit 7 OCCUPIED)', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), otherMainId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    await writeProjectFile(stateDir, {
      formatVersion: FORMAT_VERSION, projectId: uid(650), name: 'Closed Project', status: 'CLOSED',
      stateHost: COMP_A, stateDirId: proj.stateDirId,
      main: { roleId: uid(651), sessionId: otherMainId },
      slots: [], questions: [], ledger: {},
    });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Take over work.', 'utf8');
    const e = makeEnv(tmp, {
      clock,
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(otherMainId, { title: 'Free Main', access: 'owner' })]),
        [`GET /api/v0/sessions/${otherMainId}`]: sessionDetail(otherMainId, { title: 'Free Main', computerId: COMP_A }),
        [`POST /api/v0/sessions/${otherMainId}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--existing', otherMainId, '--model', 'unchanged', '--text-file', wf], e.deps),
      EXIT.OK,
      'CLOSED',
    );
    assert.equal(e.posts().length, 1);
    const updated = JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', `${proj.projectId}.json`), 'utf8'));
    assert.equal(updated.slots.length, 1);
    assert.equal(updated.slots[0].state, 'ASSIGNING');
  });

  await withTempHome(async (tmp) => {
    const mainId = uid(1), otherMainId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    await writeProjectFile(stateDir, {
      formatVersion: FORMAT_VERSION, projectId: uid(650), name: 'Paused Project', status: 'PAUSIERT',
      stateHost: COMP_A, stateDirId: proj.stateDirId,
      main: { roleId: uid(651), sessionId: otherMainId },
      slots: [], questions: [], ledger: {},
    });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Take over work.', 'utf8');
    const before = await snapshotTree(stateDir);
    const e = makeEnv(tmp, {
      clock,
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(otherMainId, { title: 'Paused Main', access: 'owner' })]),
        [`GET /api/v0/sessions/${otherMainId}`]: sessionDetail(otherMainId, { title: 'Paused Main', computerId: COMP_A }),
        [`POST /api/v0/sessions/${otherMainId}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--existing', otherMainId, '--model', 'unchanged', '--text-file', wf], e.deps),
      EXIT.REJECTED,
      'PAUSIERT',
    );
    assert.match(e.err.join('\n'), /OCCUPIED/);
    assert.match(e.err.join('\n'), /Paused Project/);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
    assert.deepEqual(await snapshotTree(stateDir), before);
  });
});

test('workText is stored raw on the seat and redacted before len and sha when the WORK message is built', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const rawWorkText = `Use credential ${FAKE_KEY} only in tests.\nSecond line.`;
    const expectedRedacted = 'Use credential [REDACTED] only in tests.\nSecond line.';
    const { stateDir } = await setupActiveProject(tmp, mainId, {
      clock,
      templates: [{ id: 'dev', title: 'Backend Dev', text: rawWorkText }],
    });

    const eAdd = makeEnv(tmp, {
      clock,
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: childId, computerId: COMP_A, messageId: uid(97) } },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], eAdd.deps), EXIT.OK);

    const projAfterAdd = await readOnlyProject(stateDir);
    assert.equal(projAfterAdd.slots[0].workText, rawWorkText);

    const assignId = projAfterAdd.slots[0].events[0].eventId;
    const ack = buildReply({ typ: 'ACK', ref: assignId, from: childId, target: mainId });
    const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', ack], eAck.deps), EXIT.OK);

    const projAfterAck = await readOnlyProject(stateDir);
    assert.equal(projAfterAck.slots[0].workText, rawWorkText);
    const workEv = projAfterAck.slots[0].events[1];
    assert.equal(workEv.typ, 'WORK');
    assert.equal(workEv.state, 'PLANNED');
    assert.equal(workEv.body.includes(FAKE_KEY), false);
    assert.ok(workEv.body.includes('[REDACTED]'));
    const hdr = parseHeader(workEv.header);
    assert.equal(hdr.len, Buffer.byteLength(expectedRedacted, 'utf8'));
    assert.equal(hdr.sha, createHash('sha256').update(expectedRedacted, 'utf8').digest('hex').slice(0, 16));
    const parsedWork = parseIncoming(workEv.body);
    assert.equal(parsedWork.kind, 'msg');
    assert.equal(parsedWork.typ, 'WORK');
    assert.equal(parsedWork.damaged, false);
  });
});

// ---------------------------------------------------------------------------
// 15. Stored shape & decide, slot events left alone, status listing,
//     team subcommands that are not commands yet
// ---------------------------------------------------------------------------
test('stored shape: ASSIGN and planned WORK have exact keys and timestamps, repeated ACK keeps WORK eventId, decide accepts stored ASSIGN events', async () => {
  const EXPECTED_KEYS = [
    'attempts', 'body', 'createdAt', 'deadlineAt', 'endState', 'eventId',
    'firstAttemptAt', 'header', 'kind', 'log', 'state', 'target', 'typ',
  ];

  // 1. Successful ASSIGN + ACK -> planned WORK + repeated ACK + decide on open successful ASSIGN
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Stored shape task', 'utf8');

    const eAdd = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Worker', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Worker', computerId: COMP_A }),
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);

    const pAfterAdd = await readOnlyProject(stateDir);
    const assignEv = pAfterAdd.slots[0].events[0];
    assert.deepEqual(Object.keys(assignEv).sort(), EXPECTED_KEYS);
    assert.equal(assignEv.typ, 'ASSIGN');
    assert.equal(assignEv.kind, 'slot');
    assert.equal(assignEv.attempts.length, 1);
    assert.equal(assignEv.firstAttemptAt, assignEv.attempts[0].at);
    const t0 = Date.parse(assignEv.attempts[0].at);
    assert.equal(Date.parse(assignEv.deadlineAt) - t0, 60 * MIN);
    const untilMatch = /until=(\S+)/.exec(assignEv.body);
    assert.ok(untilMatch);
    assert.equal(untilMatch[1], new Date(t0 + 50 * MIN).toISOString());
    assert.equal(assignEv.endState, null);
    assert.equal(assignEv.attempts[0].class, 'accepted');

    // decide on stored ASSIGN without endState and with a successful attempt -> action 'history' after deadline
    assert.equal(decide(assignEv, new Date(t0 + 60 * MIN)).action, 'history');

    // ACK -> planned WORK with exact key set
    const ack = buildReply({ typ: 'ACK', ref: assignEv.eventId, from: childId, target: mainId });
    assert.equal(await runCli(['receive', ack], makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
    const pAfterAck = await readOnlyProject(stateDir);
    const workEv = pAfterAck.slots[0].events[1];
    assert.deepEqual(Object.keys(workEv).sort(), EXPECTED_KEYS);
    assert.equal(workEv.typ, 'WORK');
    assert.equal(workEv.kind, 'slot');
    assert.equal(workEv.state, 'PLANNED');
    assert.deepEqual(workEv.attempts, []);
    assert.equal(workEv.firstAttemptAt, null);
    assert.equal(workEv.deadlineAt, null);
    assert.equal(workEv.endState, null);

    // Repeated ACK does not change WORK eventId
    assert.equal(await runCli(['receive', ack], makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } }).deps), EXIT.OK);
    const pAfterAck2 = await readOnlyProject(stateDir);
    assert.equal(pAfterAck2.slots[0].events.length, 2);
    assert.equal(pAfterAck2.slots[0].events[1].eventId, workEv.eventId);
  });

  // 2. Stored ASSIGN after a failed first attempt -> decide returns open, retry, history
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Failed first attempt task', 'utf8');

    const eFail = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Worker', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Worker', computerId: COMP_A }),
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 500, json: { error: 'temporary' } },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eFail.deps), EXIT.OK);
    const failedAssign = (await readOnlyProject(stateDir)).slots[0].events[0];
    assert.deepEqual(Object.keys(failedAssign).sort(), EXPECTED_KEYS);
    assert.equal(failedAssign.kind, 'slot');
    assert.equal(failedAssign.endState, null);
    assert.equal(failedAssign.attempts[0].class, 'unknown');
    const t0 = Date.parse(failedAssign.attempts[0].at);
    assert.equal(decide(failedAssign, new Date(t0 + 5 * MIN)).action, 'open');
    assert.equal(decide(failedAssign, new Date(t0 + 10 * MIN)).action, 'retry');
    assert.equal(decide(failedAssign, new Date(t0 + 60 * MIN)).action, 'history');
  });
});

test('seat events are processed by status, list and send next to a due outbox retry', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), seatSession = uid(2), otherSession = uid(3), foreignSession = uid(4);
    const roleId = uid(10), evRetry = uid(21), evDeadline = uid(22), evWork = uid(23), evOutbox = uid(24);
    const clock = { t: Date.parse('2026-05-01T12:15:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const mRetry = buildMessage({
      typ: 'ASSIGN', eventId: evRetry, projectId: proj.projectId, from: mainId, target: seatSession,
      roleId, name: proj.name, text: `project=${proj.name} mainHost=${COMP_A} until=2026-05-01T12:50:00.000Z`,
    });
    const mDead = buildMessage({
      typ: 'ASSIGN', eventId: evDeadline, projectId: proj.projectId, from: mainId, target: seatSession,
      roleId, name: proj.name, text: `project=${proj.name} mainHost=${COMP_A} until=2026-05-01T10:50:00.000Z`,
    });
    const mWork = buildMessage({
      typ: 'WORK', eventId: evWork, projectId: proj.projectId, from: mainId, target: seatSession,
      roleId, name: proj.name, text: 'planned work body',
    });
    proj.slots.push({
      roleId, name: 'QuietSeat', source: { kind: 'existing', id: seatSession },
      sessionId: seatSession, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ASSIGNING', workText: 'planned work body',
      events: [
        {
          eventId: evRetry, typ: 'ASSIGN', kind: 'slot', target: { sessionId: seatSession, name: 'QuietSeat' },
          header: mRetry.header, body: mRetry.body, createdAt: '2026-05-01T12:00:00.000Z',
          firstAttemptAt: '2026-05-01T12:00:00.000Z', deadlineAt: '2026-05-01T13:00:00.000Z',
          attempts: [{ k: 1, at: '2026-05-01T12:00:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
          state: 'OPEN', endState: null, log: [],
        },
        {
          eventId: evDeadline, typ: 'ASSIGN', kind: 'slot', target: { sessionId: seatSession, name: 'QuietSeat' },
          header: mDead.header, body: mDead.body, createdAt: '2026-05-01T10:00:00.000Z',
          firstAttemptAt: '2026-05-01T10:00:00.000Z', deadlineAt: '2026-05-01T11:00:00.000Z',
          attempts: [{ k: 1, at: '2026-05-01T10:00:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
          state: 'OPEN', endState: null, log: [],
        },
        {
          eventId: evWork, typ: 'WORK', kind: 'slot', target: { sessionId: seatSession, name: 'QuietSeat' },
          header: mWork.header, body: mWork.body, createdAt: '2026-05-01T12:05:00.000Z',
          firstAttemptAt: null, deadlineAt: null, attempts: [], state: 'PLANNED', endState: null, log: [],
        },
      ],
    });
    await writeProjectFile(stateDir, proj);
    await writeDueOutboxRetry(stateDir, {
      eventId: evOutbox, targetId: foreignSession, createdAt: '2026-05-01T12:00:00.000Z',
      attempts: [{ k: 1, at: '2026-05-01T12:00:00.000Z', endpoint: 'messages', class: '404', status: 404, errno: null }],
    });

    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);
    const routes = {
      'GET /api/v0/sessions/workstreams/home': homePage([
        homeEntry(mainId, { title: 'Project Alpha' }),
        homeEntry(otherSession, { title: 'Other Session' }),
      ]),
      [`POST /api/v0/sessions/${seatSession}/messages`]: { status: 200, json: { ok: true } },
      [`GET /api/v0/sessions/${seatSession}/messages`]: {
        status: 200, json: { messages: [{ role: 'user', text: 'unrelated message' }] },
      },
      [`POST /api/v0/sessions/${foreignSession}/messages`]: { status: 200, json: { ok: true } },
      [`POST /api/v0/sessions/${otherSession}/messages`]: { status: 200, json: { ok: true } },
    };

    const eStatus = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eStatus.deps), EXIT.UNPROVEN);
    const eList = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['list'], eList.deps), EXIT.OK);
    const peerFile = path.join(tmp, 'peer-msg.txt');
    await fsp.writeFile(peerFile, 'hello peer', 'utf8');
    const eSend = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['send', otherSession, '--file', peerFile], eSend.deps), EXIT.PENDING);

    const seatPosts = [...eStatus.posts(), ...eList.posts(), ...eSend.posts()]
      .filter((c) => c.path === `/api/v0/sessions/${seatSession}/messages`);
    assert.equal(seatPosts.length, 1);
    assert.equal(seatPosts[0].body.text, mRetry.body);
    assert.equal(seatPosts[0].body.text.split('\n')[0], mRetry.header);
    assert.equal(eList.posts().filter((c) => c.path === `/api/v0/sessions/${seatSession}/messages`).length, 0);
    assert.equal(eSend.posts().filter((c) => c.path === `/api/v0/sessions/${seatSession}/messages`).length, 0);
    const seatGets = eStatus.calls.filter((c) => c.method === 'GET' && c.path === `/api/v0/sessions/${seatSession}/messages`);
    assert.equal(seatGets.length, 1);
    const allPosts = [...eStatus.posts(), ...eList.posts(), ...eSend.posts()];
    assert.equal(allPosts.filter((c) => c.path === `/api/v0/sessions/${foreignSession}/messages`).length, 1);
    assert.equal(allPosts.filter((c) => c.path === `/api/v0/sessions/${otherSession}/messages`).length, 1);
    assert.notDeepEqual(await fsp.readFile(projPath), bytesBefore);
    const after = await readOnlyProject(stateDir);
    assert.equal(after.slots[0].state, 'ASSIGNING');
    assert.equal(after.slots[0].events.find((e) => e.eventId === evDeadline).endState, 'UNVERIFIABLE');
    assert.equal(after.slots[0].events.find((e) => e.eventId === evRetry).attempts.length, 2);
    assert.equal(after.slots[0].events.find((e) => e.eventId === evWork).state, 'PLANNED');
    assert.equal(after.slots[0].events.find((e) => e.eventId === evWork).attempts.length, 0);
  });
});

test('wsr status lists open slot events in both text and --json output', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), roleId = uid(11);
    const evAssign = uid(31), evWork = uid(32), evClosed = uid(33);
    const clock = { t: Date.parse('2026-05-01T12:05:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });

    const mk = (typ, eventId, text) => buildMessage({
      typ, eventId, projectId: proj.projectId, from: mainId, target: childId, roleId, name: proj.name, text,
    });
    const mA = mk('ASSIGN', evAssign, `project=${proj.name} mainHost=${COMP_A} until=2026-05-01T12:50:00.000Z`);
    const mW = mk('WORK', evWork, 'Do the work');
    const mC = mk('ASSIGN', evClosed, `project=${proj.name} mainHost=${COMP_A} until=2026-05-01T11:50:00.000Z`);
    proj.slots.push({
      roleId, name: 'ListedWorker', source: { kind: 'existing', id: childId },
      sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
      state: 'ACTIVE', workText: 'Do the work',
      events: [
        {
          eventId: evAssign, typ: 'ASSIGN', kind: 'slot', target: { sessionId: childId, name: 'ListedWorker' },
          header: mA.header, body: mA.body, createdAt: '2026-05-01T12:00:00.000Z',
          firstAttemptAt: '2026-05-01T12:00:00.000Z', deadlineAt: '2026-05-01T13:00:00.000Z',
          attempts: [{ k: 1, at: '2026-05-01T12:00:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
          state: 'OPEN', endState: null, log: [],
        },
        {
          eventId: evWork, typ: 'WORK', kind: 'slot', target: { sessionId: childId, name: 'ListedWorker' },
          header: mW.header, body: mW.body, createdAt: '2026-05-01T12:01:00.000Z',
          firstAttemptAt: null, deadlineAt: null, attempts: [], state: 'PLANNED', endState: null, log: [],
        },
        {
          eventId: evClosed, typ: 'ASSIGN', kind: 'slot', target: { sessionId: childId, name: 'ListedWorker' },
          header: mC.header, body: mC.body, createdAt: '2026-05-01T11:00:00.000Z',
          firstAttemptAt: '2026-05-01T11:00:00.000Z', deadlineAt: '2026-05-01T12:00:00.000Z',
          attempts: [{ k: 1, at: '2026-05-01T11:00:00.000Z', endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
          state: 'DONE', endState: 'CONFIRMED', log: [],
        },
      ],
    });
    await writeProjectFile(stateDir, proj);

    const routes = { [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } } };
    const eText = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status'], eText.deps), EXIT.OK);
    assert.equal(eText.out.length, 2);
    assert.match(eText.out[0], new RegExp(`^open ${evAssign} ASSIGN to "ListedWorker": attempts 1/3, expires 2026-05-01T13:00:00\\.000Z`));
    assert.match(
      eText.out[1],
      new RegExp(`^open ${evWork} WORK to "ListedWorker": attempts 1/3, expires 2026-05-01T13:05:00\\.000Z, retry after 2026-05-01T12:15:00\\.000Z$`),
    );
    assert.equal(eText.out.join('\n').includes(evClosed), false);

    const eJson = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes });
    assert.equal(await runCli(['status', '--json'], eJson.deps), EXIT.OK);
    const parsed = JSON.parse(eJson.out[0]);
    assert.deepEqual(parsed.events.map((ev) => ev.eventId), [evAssign, evWork]);
    assert.equal(parsed.events[0].state, 'OPEN');
    assert.equal(parsed.events[0].attempts, 1);
    assert.equal(parsed.events[1].state, 'OPEN');
    assert.equal(parsed.events[1].attempts, 1);
  });
});

test('team add output keeps its one-line form in every state and refusal', async () => {
  const assertOneLine = (state, e) => {
    assert.equal(e.out.length, 1);
    assert.match(e.out[0], new RegExp(`^team add: seat [0-9a-f]{8} ${state} session=\\S+ name=".*"$`));
  };

  await withTempHome(async (tmp) => {
    const mainId = uid(1), child1 = uid(2), child2 = uid(3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Task', 'utf8');

    // ASSIGNING (text and --json)
    for (const extraFlag of [[], ['--json']]) {
      await withTempHome(async (t) => {
        await setupActiveProject(t, mainId, { clock });
        const e = makeEnv(t, {
          clock, env: { FACTORY_SESSION_ID: mainId },
          routes: {
            'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: child1, computerId: COMP_A, messageId: uid(901) } },
            ...makeModelCheckRoutes(child1, { answerModelId: 'model-orch' }),
          },
        });
        assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent', ...extraFlag], e.deps), EXIT.OK);
        if (extraFlag.includes('--json')) {
          assert.equal(e.out.length, 1);
          assert.equal(JSON.parse(e.out[0]).state, 'ASSIGNING');
        } else {
          assertOneLine('ASSIGNING', e);
        }
      });
    }

    // MODEL_FAILED (text and --json)
    for (const [extraFlag, cid, msgUid] of [[[], child2, 902], [['--json'], uid(4), 903]]) {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: cid, computerId: COMP_A, messageId: uid(msgUid) } },
          ...makeModelCheckRoutes(cid, { answerModelId: 'wrong-model' }),
        },
      });
      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent', ...extraFlag], e.deps), EXIT.FAIL);
      if (extraFlag.includes('--json')) {
        assert.equal(e.out.length, 1);
        const parsed = JSON.parse(e.out[0]);
        assert.equal(parsed.state, 'MODEL_FAILED');
        assert.equal(parsed.reason, 'MISMATCH');
      } else {
        assertOneLine('MODEL_FAILED', e);
      }
      const seat = (await readOnlyProject(stateDir)).slots.find((s) => s.sessionId === cid);
      assert.ok(seat);
      assert.equal(seat.state, 'MODEL_FAILED');
      assert.equal(seat.reason, 'MISMATCH');
      assert.equal(seat.sessionId, cid);
      assert.equal(seat.hostComputerId, COMP_A);
      assert.equal(seat.events.some((ev) => ev.typ === 'ASSIGN'), false);
      assert.equal(seat.events.length, 0);
      assert.equal(
        e.posts().filter((c) => c.path === `/api/v0/sessions/${cid}/messages` && c.body.text.startsWith('[wsr/1 ASSIGN ')).length,
        0,
      );
    }

    // UNCLEAR
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { 'POST /api/v0/sessions/workstreams': { status: 500, json: { error: 'boom' } } },
      });
      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.PENDING);
      assertOneLine('UNCLEAR', e);
    }

    // DISCARDED
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { 'POST /api/v0/sessions/workstreams': { status: 403, json: { error: 'forbidden' } } },
      });
      assert.equal(await runCli(['team', 'add', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.FAIL);
      assertOneLine('DISCARDED', e);
    }

    // Exit 2 refusals
    for (const argv of [
      ['team', 'add', '--template', 'dev', '--model', 'model-orch'],
      ['team', 'add', '--template', 'missing', '--model', 'model-orch', '--agent-model', 'model-agent'],
      ['team', 'add', '--existing', child1, '--model', 'unchanged'],
    ]) {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE);
      assert.equal(e.out.length, 0);
    }

    // Exit 7 refusals: NO_PROJECT, NOT_OWNED, UNKNOWN_HOST, OCCUPIED
    {
      const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: uid(99) } });
      assert.equal(await runCli(['team', 'add', '--existing', child1, '--model', 'unchanged', '--text-file', wf], e.deps), EXIT.REJECTED);
      assert.equal(e.out.length, 0);
    }
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: { 'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(child1, { access: 'shared' })]) },
      });
      assert.equal(await runCli(['team', 'add', '--existing', child1, '--model', 'unchanged', '--text-file', wf], e.deps), EXIT.REJECTED);
      assert.equal(e.out.length, 0);
    }
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(child1, { access: 'owner' })]),
          [`GET /api/v0/sessions/${child1}`]: sessionDetail(child1, { computerId: '' }),
        },
      });
      assert.equal(await runCli(['team', 'add', '--existing', child1, '--model', 'unchanged', '--text-file', wf], e.deps), EXIT.REJECTED);
      assert.equal(e.out.length, 0);
    }
    {
      const e = makeEnv(tmp, {
        clock, env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(mainId, { access: 'owner' })]),
          [`GET /api/v0/sessions/${mainId}`]: sessionDetail(mainId, { computerId: COMP_A }),
        },
      });
      assert.equal(await runCli(['team', 'add', '--existing', mainId, '--model', 'unchanged', '--text-file', wf], e.deps), EXIT.REJECTED);
      assert.equal(e.out.length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 16. --dry, slot reply routing guards, and locked --existing pre-check
// ---------------------------------------------------------------------------
test('team add --dry sends no POST, PATCH or DELETE and writes nothing', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Dry existing task', 'utf8');
    const before = await snapshotTree(stateDir);

    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['team', 'add', '--dry', '--template', 'dev', '--model', 'model-orch', '--agent-model', 'model-agent'], e.deps), EXIT.OK);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), before);
    assert.ok(e.out.some((l) => l.startsWith('dry:')));

    const existingRoutes = {
      'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
      [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
    };
    for (const modelArg of ['model-orch', 'unchanged']) {
      const eEx = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId }, routes: existingRoutes });
      const dryArgv = ['team', 'add', '--dry', '--existing', childId, '--model', modelArg, '--text-file', wf, ...(modelArg === 'unchanged' ? [] : ['--force'])];
      assert.equal(await runCli(dryArgv, eEx.deps), EXIT.OK, modelArg);
      assert.ok(eEx.calls.length >= 1, modelArg);
      assert.ok(eEx.calls.every((c) => c.method === 'GET'), modelArg);
      assert.equal(eEx.fsMutating.length, 0, modelArg);
      assert.deepEqual(await snapshotTree(stateDir), before, modelArg);
      assert.ok(eEx.out.some((l) => l.startsWith('dry:')), modelArg);
    }
  });
});

test('handleSlotReply ignores ACK whose from is not the seat session: project file byte-identical, unknown ref, exit 0', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2), otherId = uid(9);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Task text', 'utf8');

    const eAdd = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);
    const assignId = JSON.parse(bytesBefore.toString('utf8')).slots[0].events[0].eventId;

    const wrongFromAck = buildReply({ typ: 'ACK', ref: assignId, from: otherId, target: mainId });
    const eAck = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(await runCli(['receive', wrongFromAck], eAck.deps), EXIT.OK);
    assert.deepEqual(eAck.out, [`receive: unknown ref=${assignId}`]);
    assert.equal(eAck.calls.length, 0);
    assert.equal(eAck.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
    const after = await readOnlyProject(stateDir);
    assert.equal(after.slots[0].state, 'ASSIGNING');
    assert.equal(after.slots[0].events.length, 1);
    assert.equal(after.slots[0].events.some((ev) => ev.typ === 'WORK'), false);
    assert.equal(after.slots[0].events[0].log.length, 0);
  });
});

test('handleSlotReply ignores ACK received by a different session B on the same HOME: main A project file byte-identical, unknown ref, exit 0', async () => {
  await withTempHome(async (tmp) => {
    const mainA = uid(1), childId = uid(2), sessionB = uid(3);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainA, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Task text', 'utf8');

    const eAdd = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainA },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
        [`POST /api/v0/sessions/${childId}/messages`]: { status: 200, json: { ok: true } },
      },
    });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', wf], eAdd.deps), EXIT.OK);
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const bytesBefore = await fsp.readFile(projPath);
    const assignId = JSON.parse(bytesBefore.toString('utf8')).slots[0].events[0].eventId;

    const ackForB = buildReply({ typ: 'ACK', ref: assignId, from: childId, target: sessionB });
    const eB = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: sessionB } });
    assert.equal(await runCli(['receive', ackForB], eB.deps), EXIT.OK);
    assert.deepEqual(eB.out, [`receive: unknown ref=${assignId}`]);
    assert.equal(eB.calls.length, 0);
    assert.equal(eB.fsMutating.length, 0);
    assert.deepEqual(await fsp.readFile(projPath), bytesBefore);
  });
});

test('locked pre-check on --existing path catches session occupied after entry check and before first save: exit 7 OCCUPIED, project unchanged, 0 POST', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir, proj } = await setupActiveProject(tmp, mainId, { clock });
    const wf = path.join(tmp, 'w.txt');
    await fsp.writeFile(wf, 'Task for existing seat', 'utf8');
    const projPath = path.join(stateDir, 'projects', `${proj.projectId}.json`);
    const projBytesBefore = await fsp.readFile(projPath);

    const locksDir = path.join(stateDir, 'locks');
    let injected = false;
    const e = makeEnv(tmp, {
      clock, env: { FACTORY_SESSION_ID: mainId },
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!injected && p === locksDir) {
            injected = true;
            await writeProjectFile(stateDir, {
              formatVersion: FORMAT_VERSION, projectId: uid(750), name: 'Rival Existing Project', status: 'ACTIVE',
              stateHost: COMP_A, stateDirId: proj.stateDirId,
              main: { roleId: uid(751), sessionId: uid(752) },
              slots: [{
                roleId: uid(753), name: 'RivalSeat', source: { kind: 'existing', id: childId },
                sessionId: childId, hostComputerId: COMP_A, models: { orchestrator: null, agent: null },
                state: 'ACTIVE', events: [],
              }],
              questions: [], ledger: {},
            });
          }
          return orig(p, ...rest);
        },
      },
      routes: {
        'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child', access: 'owner' })]),
        [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child', computerId: COMP_A }),
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });

    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'model-orch', '--text-file', wf, '--force'], e.deps), EXIT.REJECTED);
    assert.equal(injected, true);
    assert.match(e.err.join('\n'), /OCCUPIED/);
    assert.match(e.err.join('\n'), /Rival Existing Project/);
    assert.equal(e.posts().length, 0);
    assert.equal(e.patches().length, 0);
    assert.deepEqual(await fsp.readFile(projPath), projBytesBefore);
    const after = JSON.parse((await fsp.readFile(projPath)).toString('utf8'));
    assert.equal(after.slots.length, 0);
  });
});
