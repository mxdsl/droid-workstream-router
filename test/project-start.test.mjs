import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMessage, buildReply } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { fixedPrefixUid as uid, homeEntry, sessionDetail } from '../test-helpers/session-api.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { snapshotTree } from '../test-helpers/state-snapshots.mjs';

const FAKE_KEY = 'test-key-not-real';
const COMP_A = 'comp-host-alpha';
const COMP_B = 'comp-host-beta';
const MIN = 60 * 1000;
const RAW_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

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
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-start-'));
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
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, onFetch, execFile,
} = {}) {
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  const recFs = makeRecordingFs(fsOverrides, { stateDir });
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
    ...(execFile ? { execFile } : {}),
  };
  return {
    deps, out, err, clock: clk, stateDir,
    fsAll: recFs.all, fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
    nonGets: () => recFetch.calls.filter((c) => c.method !== 'GET'),
  };
}

async function listProjectFiles(stateDir) {
  const pDir = path.join(stateDir, 'projects');
  try { return (await fsp.readdir(pDir)).filter((f) => f.endsWith('.json')).sort(); } catch (e) {
    if (e?.code === 'ENOENT') return [];
    throw e;
  }
}

async function writeDueOutboxRetry(stateDir, { eventId, targetId, createdAt, attempts }) {
  const { header, body } = buildMessage({
    typ: 'MSG', eventId, from: '-', target: targetId, name: 'Main', text: 'due retry text',
  });
  const ev = {
    formatVersion: FORMAT_VERSION,
    eventId,
    typ: 'MSG',
    kind: 'free',
    projectId: '-',
    target: { sessionId: targetId, name: 'Peer' },
    header,
    body,
    createdAt,
    firstAttemptAt: createdAt,
    deadlineAt: new Date(Date.parse(createdAt) + 60 * MIN).toISOString(),
    attempts,
    state: 'OPEN',
    endState: null,
    log: [],
  };
  const oDir = path.join(stateDir, 'outbox');
  await fsp.mkdir(oDir, { recursive: true });
  const file = path.join(oDir, `${eventId}.json`);
  await fsp.writeFile(file, `${JSON.stringify(ev, null, 2)}\n`, 'utf8');
  return file;
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('1: first start in own workstream without git writes config before project file with exact schema', async () => {
  await withTempHome(async (tmp) => {
    const noGitCwd = path.join(tmp, 'work-no-git');
    await fsp.mkdir(noGitCwd, { recursive: true });
    const ownId = uid(1);
    const e = makeEnv(tmp, { routes: standardRoutes(ownId, { title: 'My First Project' }), env: { FACTORY_SESSION_ID: ownId } });
    const prevCwd = process.cwd();
    process.chdir(noGitCwd);
    let code;
    try { code = await runCli(['start'], e.deps); } finally { process.chdir(prevCwd); }

    assert.equal(code, EXIT.OK);
    assert.equal(e.out.length, 1);
    assert.equal(e.err.length, 0);
    assert.equal(e.nonGets().length, 0);

    const homeCalls = e.calls.filter((c) => c.path === '/api/v0/sessions/workstreams/home');
    assert.equal(homeCalls.length, 1);
    assert.equal(new URLSearchParams(homeCalls[0].query).get('limit'), '50');
    assert.equal(new URLSearchParams(homeCalls[0].query).has('cursor'), false);

    const cfg = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'config.json'), 'utf8'));
    assert.equal(cfg.formatVersion, FORMAT_VERSION);
    assert.equal(cfg.hostComputerId, COMP_A);
    const fmt = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'format.json'), 'utf8'));

    const files = await listProjectFiles(e.stateDir);
    assert.equal(files.length, 1);
    const proj = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'projects', files[0]), 'utf8'));
    assert.deepEqual(Object.keys(proj), [
      'formatVersion', 'projectId', 'name', 'status', 'stateHost', 'stateDirId', 'main', 'slots', 'questions', 'ledger',
    ]);
    assert.deepEqual(Object.keys(proj.main), ['roleId', 'sessionId']);
    assert.equal(proj.formatVersion, FORMAT_VERSION);
    assert.equal(files[0], `${proj.projectId}.json`);
    assert.equal(proj.name, 'My First Project');
    assert.equal(proj.status, 'ACTIVE');
    assert.equal(proj.stateHost, cfg.hostComputerId);
    assert.equal(proj.stateDirId, fmt.stateDirId);
    assert.equal(proj.main.sessionId, ownId);
    const uuidV4Re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    assert.match(proj.projectId, uuidV4Re);
    assert.match(proj.main.roleId, uuidV4Re);
    assert.notEqual(proj.main.roleId, proj.projectId);
    assert.notEqual(proj.main.roleId, proj.main.sessionId);
    assert.deepEqual(proj.slots, []);
    assert.deepEqual(proj.questions, []);
    assert.deepEqual(proj.ledger, {});
    assert.equal(e.out[0], `start: project ${proj.projectId} main roleId=${proj.main.roleId} name="My First Project"`);

    const renames = e.fsMutating.filter(([op]) => op === 'rename').map(([, , dst]) => String(dst));
    const cfgIdx = renames.findIndex((p) => p.endsWith('config.json'));
    const projIdx = renames.findIndex((p) => p.endsWith(`${proj.projectId}.json`));
    assert.ok(cfgIdx >= 0 && projIdx > cfgIdx, `expected config.json rename before project rename: ${renames.join(', ')}`);
    await assert.rejects(() => fsp.lstat(path.join(e.stateDir, 'locks', 'state')));
  });
});

test('2: second start call is byte-identical with zero mutating fs calls even if title changed', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const e1 = makeEnv(tmp, { routes: standardRoutes(ownId, { title: 'Original Name' }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e1.deps), EXIT.OK);
    const firstStdout = Buffer.from(e1.out.join('\n'), 'utf8');
    const [projFile] = await listProjectFiles(e1.stateDir);
    const projBytes = await fsp.readFile(path.join(e1.stateDir, 'projects', projFile));
    const treeBefore = await snapshotTree(e1.stateDir);

    const e2 = makeEnv(tmp, { routes: standardRoutes(ownId, { title: 'Original Name' }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e2.deps), EXIT.OK);
    assert.deepEqual(Buffer.from(e2.out.join('\n'), 'utf8'), firstStdout);
    assert.equal(e2.fsMutating.length, 0);
    assert.equal(e2.posts().length, 0);
    assert.deepEqual(await listProjectFiles(e1.stateDir), [projFile]);
    assert.deepEqual(await fsp.readFile(path.join(e1.stateDir, 'projects', projFile)), projBytes);
    assert.deepEqual(await snapshotTree(e1.stateDir), treeBefore);

    const e3 = makeEnv(tmp, { routes: standardRoutes(ownId, { title: 'Renamed On Service' }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e3.deps), EXIT.OK);
    assert.deepEqual(Buffer.from(e3.out.join('\n'), 'utf8'), firstStdout);
    assert.equal(e3.fsMutating.length, 0);
    assert.equal(e3.posts().length, 0);
    assert.deepEqual(await snapshotTree(e1.stateDir), treeBefore);
  });
});

test('3: host set first then start leaves config.json bytes unchanged and uses stored host', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const eHost = makeEnv(tmp, { routes: standardRoutes(ownId, { computerId: COMP_A }) });
    assert.equal(await runCli(['host', 'set', COMP_A], eHost.deps), EXIT.OK);
    const cfgPath = path.join(eHost.stateDir, 'config.json');
    const cfgBefore = await fsp.readFile(cfgPath);

    const eStart = makeEnv(tmp, { routes: standardRoutes(ownId, { computerId: COMP_A }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);
    assert.equal(eStart.fsMutating.filter(([op, , dst]) => op === 'rename' && String(dst).endsWith('config.json')).length, 0);
    assert.deepEqual(await fsp.readFile(cfgPath), cfgBefore);
    const [projFile] = await listProjectFiles(eStart.stateDir);
    const proj = JSON.parse(await fsp.readFile(path.join(eStart.stateDir, 'projects', projFile), 'utf8'));
    assert.equal(proj.stateHost, COMP_A);
  });
});

test('4: start --json outputs one line with exact keys projectId, name, roleId, status', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const e = makeEnv(tmp, { routes: standardRoutes(ownId, { title: 'Json Project' }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start', '--json'], e.deps), EXIT.OK);
    assert.equal(e.out.length, 1);
    const parsed = JSON.parse(e.out[0]);
    assert.deepEqual(Object.keys(parsed), ['projectId', 'name', 'roleId', 'status']);
    const [projFile] = await listProjectFiles(e.stateDir);
    const proj = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'projects', projFile), 'utf8'));
    assert.deepEqual(parsed, { projectId: proj.projectId, name: 'Json Project', roleId: proj.main.roleId, status: 'ACTIVE' });
  });
});

test('5a: member workstream rejects with NOT_OWNED, zero writes and zero POSTs', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const e = makeEnv(tmp, { routes: standardRoutes(ownId, { access: 'member' }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /NOT_OWNED/);
    assert.equal(e.out.length, 0);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
  });
});

test('5b: member workstream with due outbox retry rejects with NOT_OWNED and leaves outbox byte-identical', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1), peerId = uid(2), evId = uid(30);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const evPath = await writeDueOutboxRetry(stateDir, {
      eventId: evId,
      targetId: peerId,
      createdAt: '2026-05-01T12:00:00.000Z',
      attempts: [{ k: 1, at: '2026-05-01T12:00:00.000Z', endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    });
    const beforeBytes = await fsp.readFile(evPath);

    clock.t += 10 * MIN;
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, { access: 'member', extra: { [`POST /api/v0/sessions/${peerId}/messages`]: { status: 200, json: { ok: true } } } }),
      env: { FACTORY_SESSION_ID: ownId },
      clock,
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /NOT_OWNED/);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
    assert.deepEqual(await fsp.readFile(evPath), beforeBytes);

    const eOwner = makeEnv(tmp, {
      routes: standardRoutes(ownId, { access: 'owner', extra: { [`POST /api/v0/sessions/${peerId}/messages`]: { status: 200, json: { ok: true } } } }),
      env: { FACTORY_SESSION_ID: ownId },
      clock,
    });
    assert.equal(await runCli(['start'], eOwner.deps), EXIT.OK);
    const posts = eOwner.posts();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, `/api/v0/sessions/${peerId}/messages`);
  });
});

for (const [label, makeHomeSpec, expectedHomeCalls] of [
  ['unknown access value', (ownId) => homePage([homeEntry(ownId, { access: 'viewer' })])],
  ['missing access field', (ownId) => {
    const entry = homeEntry(ownId);
    delete entry.access;
    return homePage([entry]);
  }],
  ['non-string access field', (ownId) => homePage([homeEntry(ownId, { access: 123 })])],
  ['two own entries with owner and member', (ownId) => homePage([
    homeEntry(ownId, { access: 'owner' }),
    homeEntry(ownId, { access: 'member' }),
  ])],
  ['no own entry and hasMore false', () => homePage([homeEntry(uid(99))], { hasMore: false, nextCursor: null }), 1],
  ['hasMore true with nextCursor null', () => homePage([homeEntry(uid(99))], { hasMore: true, nextCursor: null }), 1],
  ['own entry with hasMore true and nextCursor null', (ownId) => homePage([homeEntry(ownId)], { hasMore: true, nextCursor: null }), 1],
  ['hasMore string with nextCursor set', (ownId) => ({ status: 200, json: { workstreams: [homeEntry(ownId)], pagination: { hasMore: 'yes', nextCursor: 'tok' } } })],
  ['hasMore missing', (ownId) => ({ status: 200, json: { workstreams: [homeEntry(ownId)], pagination: { nextCursor: null } } })],
  ['workstreams not an array', () => ({ status: 200, json: { workstreams: {}, pagination: { hasMore: false, nextCursor: null } } })],
  ['pagination missing', (ownId) => ({ status: 200, json: { workstreams: [homeEntry(ownId)] } })],
  ['answer is an array', (ownId) => ({ status: 200, json: [homeEntry(ownId)] })],
]) {
  test(`6: unusable ownership answer rejected with NOT_OWNED (${label})`, async () => {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const e = makeEnv(tmp, {
        routes: standardRoutes(ownId, { homeSpec: makeHomeSpec(ownId) }),
        env: { FACTORY_SESSION_ID: ownId },
      });
      assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /NOT_OWNED/);
      if (expectedHomeCalls !== undefined) {
        assert.equal(e.calls.filter((c) => c.path === '/api/v0/sessions/workstreams/home').length, expectedHomeCalls);
      }
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
    });
  });
}

test('6: own entry missing on all 10 home pages stops after 10 paged requests with NOT_OWNED', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const seenCursors = [];
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, {
        homeSpec: (rec) => {
          const qs = new URLSearchParams(rec.query);
          assert.equal(qs.get('limit'), '50');
          seenCursors.push(qs.get('cursor'));
          const pageNum = seenCursors.length;
          return homePage([homeEntry(uid(500 + pageNum))], { hasMore: true, nextCursor: `cur-${pageNum}` });
        },
      }),
      env: { FACTORY_SESSION_ID: ownId },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /NOT_OWNED/);
    assert.equal(seenCursors.length, 10);
    assert.deepEqual(seenCursors, [null, 'cur-1', 'cur-2', 'cur-3', 'cur-4', 'cur-5', 'cur-6', 'cur-7', 'cur-8', 'cur-9']);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
  });
});

test('7a: own entry on page 2 succeeds with 2 home requests using first page cursor', async () => {
  await withTempHome(async (tmp) => {
    const ownId = `abcdef01-0000-4000-8000-${'1'.padStart(12, '0')}`;
    let page = 0;
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, {
        homeSpec: (rec) => {
          page += 1;
          const qs = new URLSearchParams(rec.query);
          assert.equal(qs.get('limit'), '50');
          if (page === 1) {
            assert.equal(qs.has('cursor'), false);
            return homePage([homeEntry(uid(2))], { hasMore: true, nextCursor: 'page-2-tok' });
          }
          assert.equal(qs.get('cursor'), 'page-2-tok');
          return homePage([homeEntry(ownId.toUpperCase(), { title: 'Found On Page Two' })], { hasMore: true, nextCursor: 'page-3-tok' });
        },
      }),
      env: { FACTORY_SESSION_ID: ownId },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.OK);
    const homeCalls = e.calls.filter((c) => c.path === '/api/v0/sessions/workstreams/home');
    assert.equal(homeCalls.length, 2);
    assert.match(e.out[0], /^start: project \S+ main roleId=\S+ name="Found On Page Two"$/);
  });
});

test('7b: two own entries on one page both owner succeeds using first title', async () => {
  await withTempHome(async (tmp) => {
    const ownId = `abcdef01-0000-4000-8000-${'1'.padStart(12, '0')}`;
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, {
        homeSpec: homePage([
          homeEntry(ownId, { title: 'First Owner Entry', access: 'owner' }),
          homeEntry(ownId.toUpperCase(), { title: 'Second Owner Entry', access: 'owner' }),
        ]),
      }),
      env: { FACTORY_SESSION_ID: ownId },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.OK);
    assert.match(e.out[0], /^start: project \S+ main roleId=\S+ name="First Owner Entry"$/);
  });
});

test('7c: two own entries with lower-case owner and upper-case member rejects with NOT_OWNED', async () => {
  await withTempHome(async (tmp) => {
    const ownId = `abcdef01-0000-4000-8000-${'1'.padStart(12, '0')}`;
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, {
        homeSpec: homePage([
          homeEntry(ownId, { title: 'First Owner Entry', access: 'owner' }),
          homeEntry(ownId.toUpperCase(), { title: 'Second Member Entry', access: 'member' }),
        ]),
      }),
      env: { FACTORY_SESSION_ID: ownId },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /NOT_OWNED/);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
  });
});

test('8a: stored host differing from own computerId rejects with WRONG_HOST and zero writes', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(stateDir, { recursive: true });
    const cfgPath = path.join(stateDir, 'config.json');
    const cfgRaw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: COMP_B }, null, 2) + '\n', 'utf8');
    await fsp.writeFile(cfgPath, cfgRaw);

    const e = makeEnv(tmp, { routes: standardRoutes(ownId, { computerId: COMP_A }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /WRONG_HOST/);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
    assert.deepEqual(await fsp.readFile(cfgPath), cfgRaw);
  });
});

test('8b: session detail missing, empty, blank, or non-string computerId rejects with UNKNOWN_HOST', async () => {
  const shapes = [
    { sessionId: uid(1), title: 'P', status: 'running' },
    { sessionId: uid(1), title: 'P', status: 'running', computerId: '' },
    { sessionId: uid(1), title: 'P', status: 'running', computerId: '   ' },
    { sessionId: uid(1), title: 'P', status: 'running', computerId: 42 },
  ];
  for (const json of shapes) {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const e = makeEnv(tmp, {
        routes: standardRoutes(ownId, { sessionSpec: { status: 200, json } }),
        env: { FACTORY_SESSION_ID: ownId },
      });
      assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /UNKNOWN_HOST/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
      await assert.rejects(() => fsp.access(path.join(e.stateDir, 'config.json')));
    });
  }
});

test('8c: computer list with 0 or 2 matches rejects with UNKNOWN_HOST and host set hint', async () => {
  for (const computers of [[], [{ id: COMP_A, name: 'A1' }, { id: COMP_A, name: 'A2' }]]) {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const e = makeEnv(tmp, {
        routes: standardRoutes(ownId, { computerId: COMP_A, computers }),
        env: { FACTORY_SESSION_ID: ownId },
      });
      assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
      const errText = e.err.join('\n');
      assert.match(errText, /UNKNOWN_HOST/);
      assert.ok(errText.includes('run: wsr host set <computerId>'));
      assert.equal(errText.includes(COMP_A), false);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
      await assert.rejects(() => fsp.access(path.join(e.stateDir, 'config.json')));
    });
  }
});

test('8d: stored host values empty string, null, or number reject with WRONG_HOST and zero writes', async () => {
  for (const hostComputerId of ['', null, 7]) {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      await fsp.mkdir(stateDir, { recursive: true });
      const cfgPath = path.join(stateDir, 'config.json');
      const cfgRaw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId }, null, 2) + '\n', 'utf8');
      await fsp.writeFile(cfgPath, cfgRaw);

      const e = makeEnv(tmp, { routes: standardRoutes(ownId, { computerId: COMP_A }), env: { FACTORY_SESSION_ID: ownId } });
      assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /WRONG_HOST/);
      assert.equal(e.fsMutating.length, 0);
      assert.equal(e.posts().length, 0);
      assert.deepEqual(await fsp.readFile(cfgPath), cfgRaw);
    });
  }
});

test('8e: non-string computerId is rejected even when the computer list holds the same value', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, {
        sessionSpec: { status: 200, json: { sessionId: ownId, title: 'P', status: 'running', computerId: 42 } },
        computers: [{ id: 42, name: 'Numeric' }],
      }),
      env: { FACTORY_SESSION_ID: ownId },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /UNKNOWN_HOST/);
    assert.equal(e.fsMutating.length, 0);
    assert.deepEqual(await listProjectFiles(e.stateDir), []);
  });
});

test('9: existing membership in sessions file rejects with ALREADY_MEMBER and zero writes', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const sDir = path.join(tmp, STATE_DIR_NAME, 'sessions');
    await fsp.mkdir(sDir, { recursive: true });
    await fsp.writeFile(path.join(sDir, `${ownId}.json`), JSON.stringify({
      formatVersion: FORMAT_VERSION,
      membership: { projectId: uid(9), roleId: uid(10), mainSessionId: uid(2), mainHost: COMP_A, projectName: 'Other' },
      ledger: {},
    }), 'utf8');

    const e = makeEnv(tmp, { routes: standardRoutes(ownId), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /ALREADY_MEMBER/);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.posts().length, 0);
  });
});

test('10: missing or malformed FACTORY_SESSION_ID rejects with NO_SESSION and zero fetch calls', async () => {
  for (const env of [{}, { FACTORY_SESSION_ID: 'not-a-uuid' }]) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, { routes: standardRoutes(uid(1)), env });
      assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
      assert.match(e.err.join('\n'), /NO_SESSION/);
      assert.equal(e.calls.length, 0);
      assert.equal(e.fsMutating.length, 0);
    });
  }
});

test('11: preconditions are evaluated in order ownership -> host -> membership', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await fsp.mkdir(path.join(stateDir, 'sessions'), { recursive: true });
    await fsp.writeFile(path.join(stateDir, 'config.json'), JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: COMP_B }), 'utf8');
    await fsp.writeFile(path.join(stateDir, 'sessions', `${ownId}.json`), JSON.stringify({
      formatVersion: FORMAT_VERSION,
      membership: { projectId: uid(9), roleId: uid(10), mainSessionId: uid(2), mainHost: COMP_B, projectName: 'Other' },
      ledger: {},
    }), 'utf8');

    const e1 = makeEnv(tmp, { routes: standardRoutes(ownId, { access: 'member', computerId: COMP_A }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e1.deps), EXIT.REJECTED);
    assert.match(e1.err.join('\n'), /NOT_OWNED/);

    const e2 = makeEnv(tmp, { routes: standardRoutes(ownId, { access: 'owner', computerId: COMP_A }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e2.deps), EXIT.REJECTED);
    assert.match(e2.err.join('\n'), /WRONG_HOST/);

    const e3 = makeEnv(tmp, { routes: standardRoutes(ownId, { access: 'owner', computerId: COMP_B }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e3.deps), EXIT.REJECTED);
    assert.match(e3.err.join('\n'), /ALREADY_MEMBER/);
  });
});

test('12: valid start with due retry processes retry first and prints its report before start line', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1), peerId = uid(2), evId = uid(31);
    const clock = { t: Date.parse('2026-05-01T12:20:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    await writeDueOutboxRetry(stateDir, {
      eventId: evId,
      targetId: peerId,
      createdAt: '2026-05-01T12:00:00.000Z',
      attempts: [
        { k: 1, at: '2026-05-01T12:00:00.000Z', endpoint: 'messages', class: 'not_sent', status: 429, errno: null },
        { k: 2, at: '2026-05-01T12:10:00.000Z', endpoint: 'messages', class: 'not_sent', status: 429, errno: null },
      ],
    });
    const order = [];
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, {
        extra: { [`POST /api/v0/sessions/${peerId}/messages`]: { status: 429, json: { error: 'still busy' } } },
      }),
      env: { FACTORY_SESSION_ID: ownId },
      clock,
      onFetch: (rec) => { if (rec.method === 'POST') order.push('retry-post'); },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes(`${path.sep}projects${path.sep}`)) order.push('project-rename');
          return orig(src, dst);
        },
      },
    });
    const code = await runCli(['start'], e.deps);
    assert.equal(code, EXIT.FAIL);
    assert.equal(e.posts().length, 1);
    assert.deepEqual(order, ['retry-post', 'project-rename']);
    assert.equal(e.out.length, 2);
    assert.match(e.out[0], new RegExp(`^${evId} MSG .*FAILED\\(OFFLINE\\)`));
    assert.match(e.out[1], /^start: project \S+ main roleId=\S+ name="Project Alpha"$/);
    assert.equal((await listProjectFiles(e.stateDir)).length, 1);
  });
});

test('13: start --dry runs preconditions without writing and rejects member', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const eOk = makeEnv(tmp, { routes: standardRoutes(ownId), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start', '--dry'], eOk.deps), EXIT.OK);
    assert.ok(eOk.calls.length >= 3);
    assert.ok(eOk.out.includes('dry: would run start'));
    assert.equal(eOk.fsMutating.length, 0);
    await assert.rejects(() => fsp.access(path.join(eOk.stateDir, 'config.json')));

    const eRej = makeEnv(tmp, { routes: standardRoutes(ownId, { access: 'member' }), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start', '--dry'], eRej.deps), EXIT.REJECTED);
    assert.match(eRej.err.join('\n'), /NOT_OWNED/);
    assert.equal(eRej.fsMutating.length, 0);
  });
});

test('14: usage errors for extra arg or unsupported option exit 2 with zero fetch calls', async () => {
  for (const argv of [['start', 'extra'], ['start', '--limit', '3']]) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, { routes: standardRoutes(uid(1)), env: { FACTORY_SESSION_ID: uid(1) } });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE);
      assert.equal(e.calls.length, 0);
      assert.equal(e.fsMutating.length, 0);
    });
  }
});

test('15: read failures on home, session detail, computers, or missing key keep RestError exit code and write nothing', async () => {
  const ownId = uid(1);
  const cases = [
    { routes: standardRoutes(ownId, { homeSpec: { status: 500, json: { error: 'boom' } } }), env: { FACTORY_SESSION_ID: ownId }, codeRe: /HTTP/ },
    { routes: standardRoutes(ownId, { sessionSpec: { status: 500, json: { error: 'boom' } } }), env: { FACTORY_SESSION_ID: ownId }, codeRe: /HTTP/ },
    { routes: standardRoutes(ownId, { computersSpec: { status: 500, json: { error: 'boom' } } }), env: { FACTORY_SESSION_ID: ownId }, codeRe: /HTTP/ },
    { routes: standardRoutes(ownId), env: { FACTORY_SESSION_ID: ownId, FACTORY_API_KEY: '' }, codeRe: /NO_KEY/ },
  ];
  for (const c of cases) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, { routes: c.routes, env: c.env });
      assert.equal(await runCli(['start'], e.deps), EXIT.FAIL);
      assert.match(e.err.join('\n'), c.codeRe);
      assert.equal(e.fsMutating.length, 0);
    });
  }
});

test('16a: rename error on config.json exits 6 with no config, no project, no success line, lock released', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId),
      env: { FACTORY_SESSION_ID: ownId },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).endsWith('config.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.NOT_WRITABLE);
    assert.equal(e.out.length, 0);
    await assert.rejects(() => fsp.access(path.join(e.stateDir, 'config.json')));
    assert.deepEqual(await listProjectFiles(e.stateDir), []);
    await assert.rejects(() => fsp.lstat(path.join(e.stateDir, 'locks', 'state')));
  });
});

test('16b: rename error on project file exits 6 keeping config, next start completes leaving config byte-identical', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const e1 = makeEnv(tmp, {
      routes: standardRoutes(ownId),
      env: { FACTORY_SESSION_ID: ownId },
      fsOverrides: {
        rename: async (orig, src, dst) => {
          if (String(dst).includes(`${path.sep}projects${path.sep}`)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          return orig(src, dst);
        },
      },
    });
    assert.equal(await runCli(['start'], e1.deps), EXIT.NOT_WRITABLE);
    assert.equal(e1.out.length, 0);
    const cfgPath = path.join(e1.stateDir, 'config.json');
    const cfgBytes = await fsp.readFile(cfgPath);
    assert.equal(JSON.parse(cfgBytes.toString('utf8')).hostComputerId, COMP_A);
    assert.deepEqual(await listProjectFiles(e1.stateDir), []);
    await assert.rejects(() => fsp.lstat(path.join(e1.stateDir, 'locks', 'state')));

    const e2 = makeEnv(tmp, { routes: standardRoutes(ownId), env: { FACTORY_SESSION_ID: ownId } });
    assert.equal(await runCli(['start'], e2.deps), EXIT.OK);
    assert.equal(e2.fsMutating.filter(([op, , dst]) => op === 'rename' && String(dst).endsWith('config.json')).length, 0);
    assert.equal((await listProjectFiles(e2.stateDir)).length, 1);
    assert.deepEqual(await fsp.readFile(cfgPath), cfgBytes);
  });
});

const CRASH_CHILD_SCRIPT = `
import * as fsp from 'node:fs/promises';
import path from 'node:path';
const { runCli } = await import(process.env.WSR_TEST_CLI_URL);
const home = process.env.WSR_TEST_HOME;
const ownId = process.env.WSR_TEST_OWN_ID;
const compId = process.env.WSR_TEST_COMP_ID;
const mode = process.env.WSR_TEST_MODE;
const uid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
let seq = 400;
const fs = {
  ...fsp,
  rename: async (src, dst) => {
    const isConfig = String(dst).endsWith('config.json');
    const isProj = String(dst).includes(path.sep + 'projects' + path.sep);
    if (mode === 'before-config' && isConfig) process.exit(9);
    if (mode === 'before-project' && isProj) process.exit(9);
    const res = await fsp.rename(src, dst);
    if (mode === 'after-config' && isConfig) process.exit(9);
    if (mode === 'after-project' && isProj) process.exit(9);
    return res;
  },
};
const fetch = async (url) => {
  const u = new URL(url);
  let json;
  if (u.pathname === '/api/v0/sessions/workstreams/home') {
    json = {
      workstreams: [{ sessionId: ownId, title: 'Crash Proj', status: 'running', access: 'owner', needsActionCount: 0, preview: '', createdAt: '2026-05-01T10:00:00.000Z', updatedAt: '2026-05-01T11:00:00.000Z' }],
      pagination: { hasMore: false, nextCursor: null },
    };
  } else if (u.pathname === '/api/v0/sessions/' + ownId) {
    json = { sessionId: ownId, title: 'Crash Proj', status: 'running', computerId: compId };
  } else {
    json = { computers: [{ id: compId, name: 'Host' }] };
  }
  const raw = JSON.stringify(json);
  return { ok: true, status: 200, text: async () => raw, json: async () => json };
};
await runCli(['start'], {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home },
  fs,
  platform: process.platform,
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: ownId },
  fetch,
  now: () => new Date('2026-05-01T12:00:00.000Z'),
  randomUUID: () => uid(++seq),
  out: () => {},
  err: () => {},
});
`;

function runCrashChild(home, ownId, mode) {
  const cliUrl = new URL('../workstream-router/bin/wsr.mjs', import.meta.url).href;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', CRASH_CHILD_SCRIPT], {
      env: { ...process.env, WSR_TEST_CLI_URL: cliUrl, WSR_TEST_HOME: home, WSR_TEST_OWN_ID: ownId, WSR_TEST_COMP_ID: COMP_A, WSR_TEST_MODE: mode },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
      killSignal: 'SIGKILL',
    });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
}

for (const mode of ['before-config', 'after-config', 'before-project', 'after-project']) {
  test(`16c: crash ${mode} leaves no OS lock; next start recovers cleanly without unlock`, { timeout: 30000 }, async () => {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const stateDir = path.join(tmp, STATE_DIR_NAME);
      const crash = await runCrashChild(tmp, ownId, mode);
      assert.equal(crash.code, 9);
      await assert.rejects(() => fsp.lstat(path.join(stateDir, 'locks', 'state')));

      const cfgPath = path.join(stateDir, 'config.json');
      const hadCfg = await fsp.access(cfgPath).then(() => true, () => false);
      const cfgBefore = hadCfg ? await fsp.readFile(cfgPath) : null;
      const beforeProjs = await listProjectFiles(stateDir);
      const beforeProjId = beforeProjs.length
        ? JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', beforeProjs[0]), 'utf8')).projectId
        : null;

      const eNext = makeEnv(tmp, { routes: standardRoutes(ownId, { title: 'Crash Proj' }), env: { FACTORY_SESSION_ID: ownId } });
      assert.equal(await runCli(['start'], eNext.deps), EXIT.OK);
      const afterProjs = await listProjectFiles(stateDir);
      assert.equal(afterProjs.length, 1);
      const proj = JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', afterProjs[0]), 'utf8'));
      assert.equal(proj.stateHost, COMP_A);
      if (hadCfg) assert.deepEqual(await fsp.readFile(cfgPath), cfgBefore);
      if (beforeProjId) assert.equal(proj.projectId, beforeProjId);
    });
  });
}

test('17: host stored by another call between precondition and lock rejects with WRONG_HOST', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const locksDir = path.join(stateDir, 'locks');
    const lockPath = path.join(locksDir, 'state');
    const cfgPath = path.join(stateDir, 'config.json');
    const otherCfg = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, hostComputerId: COMP_B }, null, 2) + '\n', 'utf8');
    let injected = false;

    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, { computerId: COMP_A }),
      env: { FACTORY_SESSION_ID: ownId },
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!injected && p === locksDir) {
            injected = true;
            await fsp.mkdir(stateDir, { recursive: true });
            await fsp.writeFile(cfgPath, otherCfg);
          }
          return orig(p, ...rest);
        },
      },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /WRONG_HOST/);
    assert.deepEqual(await fsp.readFile(cfgPath), otherCfg);
    assert.deepEqual(await listProjectFiles(stateDir), []);
    await assert.rejects(() => fsp.lstat(lockPath));
  });
});

test('17b: session membership appearing between precondition and lock rejects with ALREADY_MEMBER', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const locksDir = path.join(stateDir, 'locks');
    const lockPath = path.join(locksDir, 'state');
    const sessDir = path.join(stateDir, 'sessions');
    let injected = false;

    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, { computerId: COMP_A }),
      env: { FACTORY_SESSION_ID: ownId },
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!injected && p === locksDir) {
            injected = true;
            await fsp.mkdir(sessDir, { recursive: true });
            await fsp.writeFile(path.join(sessDir, `${ownId}.json`), JSON.stringify({
              formatVersion: FORMAT_VERSION,
              membership: { projectId: uid(9), roleId: uid(10), mainSessionId: uid(2), mainHost: COMP_A, projectName: 'Other' },
              ledger: {},
            }), 'utf8');
          }
          return orig(p, ...rest);
        },
      },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.REJECTED);
    assert.match(e.err.join('\n'), /ALREADY_MEMBER/);
    await assert.rejects(() => fsp.access(path.join(stateDir, 'config.json')));
    assert.deepEqual(await listProjectFiles(stateDir), []);
    await assert.rejects(() => fsp.lstat(lockPath));
  });
});

test('17c: active main project appearing between precondition and lock returns it without writing config', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1), existingProjId = uid(70), existingRoleId = uid(71), stateDirId = uid(72);
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    const locksDir = path.join(stateDir, 'locks');
    const lockPath = path.join(locksDir, 'state');
    const projDir = path.join(stateDir, 'projects');
    const existingProj = {
      formatVersion: FORMAT_VERSION,
      projectId: existingProjId,
      name: 'Raced Active Project',
      status: 'ACTIVE',
      stateHost: COMP_A,
      stateDirId,
      main: { roleId: existingRoleId, sessionId: ownId },
      slots: [],
      questions: [],
      ledger: {},
    };
    let injected = false;

    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, { title: 'Fresh Service Title', computerId: COMP_A }),
      env: { FACTORY_SESSION_ID: ownId },
      fsOverrides: {
        lstat: async (orig, p, ...rest) => {
          if (!injected && p === locksDir) {
            injected = true;
            await fsp.mkdir(projDir, { recursive: true });
            await fsp.writeFile(path.join(projDir, `${existingProjId}.json`), JSON.stringify(existingProj, null, 2) + '\n', 'utf8');
          }
          return orig(p, ...rest);
        },
      },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.OK);
    assert.equal(e.out.length, 1);
    assert.equal(e.out[0], `start: project ${existingProjId} main roleId=${existingRoleId} name="Raced Active Project"`);
    await assert.rejects(() => fsp.access(path.join(stateDir, 'config.json')));
    assert.deepEqual(await listProjectFiles(stateDir), [`${existingProjId}.json`]);
    await assert.rejects(() => fsp.lstat(lockPath));
  });
});

test('18: project file written by start causes receive of ASSIGN to answer NACK(OCCUPIED) with project name', async () => {
  await withTempHome(async (tmp) => {
    const ownId = uid(1), otherMain = uid(2), otherProj = uid(3), otherRole = uid(4), evId = uid(50);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const eStart = makeEnv(tmp, {
      routes: standardRoutes(ownId, { title: 'Main Active Project' }),
      env: { FACTORY_SESSION_ID: ownId },
      clock,
    });
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);

    const assign = buildMessage({
      typ: 'ASSIGN', eventId: evId, projectId: otherProj, from: otherMain, target: ownId, roleId: otherRole,
      name: 'Other Main', text: `project=Foreign mainHost=${COMP_B} until=2026-05-01T12:50:00.000Z`,
    }).body;
    const eRecv = makeEnv(tmp, {
      routes: { [`POST /api/v0/sessions/${otherMain}/messages`]: { status: 200, json: { ok: true } } },
      env: { FACTORY_SESSION_ID: ownId },
      clock,
    });
    assert.equal(await runCli(['receive', assign], eRecv.deps), EXIT.FAIL);
    assert.equal(eRecv.posts().length, 1);
    assert.equal(
      eRecv.posts()[0].body.text,
      buildReply({ typ: 'NACK', ref: evId, from: ownId, target: otherMain, reason: 'OCCUPIED', projectName: 'Main Active Project' }),
    );
  });
});

test('19: name cleaning replaces tab/newline/control chars, cuts surrogate pairs at 80 code points, falls back to projectId, keeps double spaces', async () => {
  const cases = [
    {
      title: '  One\tTwo\nThree\x1bFour  ',
      check: (proj) => assert.equal(proj.name, 'One Two Three Four'),
    },
    {
      title: '🚀'.repeat(90),
      check: (proj) => {
        assert.equal(Array.from(proj.name).length, 80);
        assert.equal(hasLoneSurrogate(proj.name), false);
      },
    },
    {
      title: '',
      check: (proj) => assert.equal(proj.name, proj.projectId),
    },
    {
      title: '     ',
      check: (proj) => assert.equal(proj.name, proj.projectId),
    },
    {
      title: undefined,
      check: (proj) => assert.equal(proj.name, proj.projectId),
    },
    {
      title: 'Alpha  Beta   Gamma',
      check: (proj) => assert.equal(proj.name, 'Alpha  Beta   Gamma'),
    },
    {
      title: 'A\r\nB',
      check: (proj) => assert.equal(proj.name, 'A  B'),
    },
    {
      title: '   ' + 'x'.repeat(80),
      check: (proj) => assert.equal(proj.name, 'x'.repeat(80)),
    },
    {
      title: 'a'.repeat(79) + ' ' + 'b'.repeat(5),
      check: (proj) => assert.equal(proj.name, 'a'.repeat(79)),
    },
  ];
  for (const c of cases) {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const entry = homeEntry(ownId);
      if (c.title === undefined) delete entry.title;
      else entry.title = c.title;
      const e = makeEnv(tmp, {
        routes: standardRoutes(ownId, { homeSpec: homePage([entry]) }),
        env: { FACTORY_SESSION_ID: ownId },
      });
      assert.equal(await runCli(['start'], e.deps), EXIT.OK);
      const [projFile] = await listProjectFiles(e.stateDir);
      const proj = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'projects', projFile), 'utf8'));
      c.check(proj);
    });
  }
});

test('19b: ids come before the name in the text line, a title with a quote cannot put another id first', async () => {
  const titles = [
    `Alpha" ${uid(999)} main roleId=fake-role "`,
    `Alpha" main roleId=${uid(998)} "`,
  ];
  for (const title of titles) {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const e1 = makeEnv(tmp, {
        routes: standardRoutes(ownId, { title }),
        env: { FACTORY_SESSION_ID: ownId },
      });
      assert.equal(await runCli(['start'], e1.deps), EXIT.OK);
      assert.equal(e1.out.length, 1);

      const files = await listProjectFiles(e1.stateDir);
      assert.equal(files.length, 1);
      const projPath = path.join(e1.stateDir, 'projects', files[0]);
      const projBytes = await fsp.readFile(projPath);
      const proj = JSON.parse(projBytes.toString('utf8'));
      assert.equal(files[0].slice(0, -'.json'.length), proj.projectId);

      const idMatch = e1.out[0].match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
      assert.ok(idMatch);
      assert.equal(idMatch[0], proj.projectId);

      const roleMatch = e1.out[0].match(/roleId=(\S+)/);
      assert.ok(roleMatch);
      assert.equal(roleMatch[1], proj.main.roleId);

      assert.equal(proj.name, title);
      assert.equal(e1.out[0], `start: project ${proj.projectId} main roleId=${proj.main.roleId} name="${proj.name}"`);

      const e2 = makeEnv(tmp, {
        routes: standardRoutes(ownId, { title }),
        env: { FACTORY_SESSION_ID: ownId },
      });
      assert.equal(await runCli(['start'], e2.deps), EXIT.OK);
      assert.equal(e2.out.length, 1);
      assert.equal(e2.out[0], e1.out[0]);
      assert.deepEqual(await listProjectFiles(e1.stateDir), files);
      assert.deepEqual(await fsp.readFile(projPath), projBytes);
    });
  }
});

test('19c: start --json keeps projectId, roleId and stored name unchanged for a title with a quote', async () => {
  const titles = [
    `Alpha" ${uid(999)} main roleId=fake-role "`,
    `Alpha" main roleId=${uid(998)} "`,
  ];
  for (const title of titles) {
    await withTempHome(async (tmp) => {
      const ownId = uid(1);
      const e = makeEnv(tmp, {
        routes: standardRoutes(ownId, { title }),
        env: { FACTORY_SESSION_ID: ownId },
      });
      assert.equal(await runCli(['start', '--json'], e.deps), EXIT.OK);
      assert.equal(e.out.length, 1);
      const parsed = JSON.parse(e.out[0]);
      const files = await listProjectFiles(e.stateDir);
      assert.equal(files.length, 1);
      const proj = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'projects', files[0]), 'utf8'));
      assert.equal(proj.name, title);
      assert.equal(parsed.projectId, proj.projectId);
      assert.equal(parsed.roleId, proj.main.roleId);
      assert.equal(parsed.name, proj.name);
    });
  }
});

test('21: hostile service text with API key or escape sequences never reaches stdout or stderr unfiltered', async () => {
  const ownId = uid(1);
  const hostile = `evil-${FAKE_KEY}-\x1b[31mred`;
  const assertClean = (e) => {
    for (const line of [...e.out, ...e.err]) {
      assert.equal(line.includes(FAKE_KEY), false);
      assert.equal(line.includes('\x1b'), false);
      assert.equal(RAW_CTRL_RE.test(line), false);
    }
  };

  // Hostile title in text and --json output
  for (const argv of [['start'], ['start', '--json']]) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, { routes: standardRoutes(ownId, { title: hostile }), env: { FACTORY_SESSION_ID: ownId } });
      assert.equal(await runCli(argv, e.deps), EXIT.OK);
      assertClean(e);
    });
  }

  // Hostile computerId (accepted and rejected)
  for (const computers of [[{ id: hostile, name: 'H' }], []]) {
    await withTempHome(async (tmp) => {
      const e = makeEnv(tmp, { routes: standardRoutes(ownId, { computerId: hostile, computers }), env: { FACTORY_SESSION_ID: ownId } });
      await runCli(['start'], e.deps);
      assertClean(e);
    });
  }

  // Hostile error body from service
  await withTempHome(async (tmp) => {
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId, { homeSpec: { status: 500, json: { message: hostile } } }),
      env: { FACTORY_SESSION_ID: ownId },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.FAIL);
    assertClean(e);
  });
});

test('22: project.mjs imports only node: or local bin modules and start never calls execFile', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const src = await fsp.readFile(path.join(root, 'workstream-router', 'bin', 'project.mjs'), 'utf8');
  assert.equal(src.includes('child_process'), false);
  const binFiles = new Set((await fsp.readdir(path.join(root, 'workstream-router', 'bin'))).map((f) => `./${f}`));
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of src.matchAll(importRe)) {
    const spec = m[1] || m[2];
    assert.ok(spec.startsWith('node:') || binFiles.has(spec), `disallowed import "${spec}" in project.mjs`);
  }

  await withTempHome(async (tmp) => {
    const ownId = uid(1);
    let execCalled = 0;
    const e = makeEnv(tmp, {
      routes: standardRoutes(ownId),
      env: { FACTORY_SESSION_ID: ownId },
      execFile: async () => { execCalled += 1; throw new Error('execFile must not be called'); },
    });
    assert.equal(await runCli(['start'], e.deps), EXIT.OK);
    assert.equal(execCalled, 0);
  });
});

const FAKE_HOST = 'comp-host-fake';
const FAKE_UNTIL = '2099-01-01T00:00:00.000Z';
const FAKE_FIELDS = `mainHost=${FAKE_HOST} until=${FAKE_UNTIL}`;
const CHAIN_T0 = Date.parse('2026-05-01T12:00:00.000Z');
const REAL_UNTIL = '2026-05-01T12:50:00.000Z';
const ASSIGN_HDR_RE = /^\[wsr\/1 ASSIGN e=(\S+) p=(\S+) f=(\S+) t=(\S+) r=(\S+) len=(\d+) sha=([0-9a-f]{16})\]$/;

// Real entry points only: start on the main home, then team add --existing; the child gets the
// exact ASSIGN text the main posted.
async function assignFromTitle(mainHome, title, mainId, childId) {
  const clock = { t: CHAIN_T0 };
  const eStart = makeEnv(mainHome, {
    routes: standardRoutes(mainId, { title, computerId: COMP_A }),
    env: { FACTORY_SESSION_ID: mainId },
    clock,
  });
  assert.equal(await runCli(['start'], eStart.deps), EXIT.OK, eStart.err.join('\n'));
  const [projFile] = await listProjectFiles(eStart.stateDir);
  const proj = JSON.parse(await fsp.readFile(path.join(eStart.stateDir, 'projects', projFile), 'utf8'));

  const workFile = path.join(mainHome, 'work.txt');
  await fsp.writeFile(workFile, 'Seat task.\n', 'utf8');
  const sent = [];
  const eAdd = makeEnv(mainHome, {
    routes: {
      'GET /api/v0/sessions/workstreams/home': homePage([homeEntry(childId, { title: 'Child Seat' })]),
      [`GET /api/v0/sessions/${childId}`]: sessionDetail(childId, { title: 'Child Seat', computerId: COMP_B }),
      [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
        sent.push(rec.body.text);
        return { status: 200, json: { ok: true } };
      },
    },
    env: { FACTORY_SESSION_ID: mainId },
    clock,
    uuidStart: 200,
  });
  const argv = ['team', 'add', '--existing', childId, '--model', 'unchanged', '--text-file', workFile];
  assert.equal(await runCli(argv, eAdd.deps), EXIT.OK, eAdd.err.join('\n'));
  assert.equal(sent.length, 1);
  const lines = sent[0].split('\n');
  const hdr = ASSIGN_HDR_RE.exec(lines[0]);
  assert.ok(hdr, `not an ASSIGN header: ${lines[0]}`);
  assert.equal(lines[1], '');
  assert.equal(lines[3], '');
  return { proj, body: sent[0], eventId: hdr[1], roleId: hdr[5], text: lines.slice(4).join('\n') };
}

async function receiveAt(childHome, body, t, childId, mainId) {
  const e = makeEnv(childHome, {
    routes: { [`POST /api/v0/sessions/${mainId}/messages`]: { status: 200, json: { ok: true } } },
    env: { FACTORY_SESSION_ID: childId },
    clock: { t },
    uuidStart: 300,
  });
  const code = await runCli(['receive', body], e.deps);
  return { e, code };
}

async function assertChildGetsRealFields(title, expectedName) {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const a = await assignFromTitle(mainHome, title, mainId, childId);
      const name = typeof expectedName === 'function' ? expectedName(a.proj) : expectedName;
      assert.equal(a.proj.name, name);
      assert.equal(a.text, `project=${name} mainHost=${COMP_A} until=${REAL_UNTIL}`);

      const { e, code } = await receiveAt(childHome, a.body, CHAIN_T0 + 49 * MIN, childId, mainId);
      assert.equal(code, EXIT.OK, e.err.join('\n'));
      assert.equal(e.posts().length, 1);
      assert.equal(e.posts()[0].body.text, buildReply({ typ: 'ACK', ref: a.eventId, from: childId, target: mainId }));
      const sess = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'sessions', `${childId}.json`), 'utf8'));
      assert.deepEqual(sess.membership, {
        projectId: a.proj.projectId, roleId: a.roleId, mainSessionId: mainId, mainHost: COMP_A, projectName: name,
      });
      assert.equal(RAW_CTRL_RE.test(sess.membership.projectName), false);
      assert.ok(Array.from(sess.membership.projectName).length <= 80);
    });
  });
}

const CHAIN_CASES = {
  '23a': ['plain title with mainHost= and until=', [
    ['fields after a word', `Alpha ${FAKE_FIELDS}`, `Alpha ${FAKE_FIELDS}`],
    ['fields only', FAKE_FIELDS, FAKE_FIELDS],
    ['mainHost= only at the end', `Alpha mainHost=${FAKE_HOST}`, `Alpha mainHost=${FAKE_HOST}`],
    ['until= only at the end', `Alpha until=${FAKE_UNTIL}`, `Alpha until=${FAKE_UNTIL}`],
    ['whole fake field line', `Alpha project=Evil ${FAKE_FIELDS}`, `Alpha project=Evil ${FAKE_FIELDS}`],
  ]],
  '23b': ['control, format and separator characters before and after the fields', [
    ['LF', `Alpha\n${FAKE_FIELDS}`, `Alpha ${FAKE_FIELDS}`],
    ['CRLF and tab', `Alpha\r\nmainHost=${FAKE_HOST}\tuntil=${FAKE_UNTIL}`, `Alpha  mainHost=${FAKE_HOST} until=${FAKE_UNTIL}`],
    ['line and paragraph separator', `Alpha\u2028mainHost=${FAKE_HOST}\u2029until=${FAKE_UNTIL}`, `Alpha ${FAKE_FIELDS}`],
    ['format characters', `Alpha\u200bmainHost=${FAKE_HOST}\u202euntil=${FAKE_UNTIL}\ufeff`, `Alpha ${FAKE_FIELDS}`],
    ['more format characters', `Alpha\u2066mainHost=${FAKE_HOST}\u00aduntil=${FAKE_UNTIL}\u061c\u2069`, `Alpha ${FAKE_FIELDS}`],
    ['ZWJ and ZWNJ stay', `Team \u{1F469}\u200D\u{1F4BB} a\u200Cb ${FAKE_FIELDS}`, `Team \u{1F469}\u200D\u{1F4BB} a\u200Cb ${FAKE_FIELDS}`],
    ['ESC, NUL, NEL and DEL', `\x1b[31mAlpha\x00mainHost=${FAKE_HOST}\x85until=${FAKE_UNTIL}\x7f`, `[31mAlpha ${FAKE_FIELDS}`],
    ...[['LF', '\n'], ['CR', '\r'], ['NEL', '\x85'], ['U+2028', '\u2028'], ['U+2029', '\u2029']].map(([label, br]) => [
      `${label} after the fields`, `Alpha ${FAKE_FIELDS}${br}Rest`, `Alpha ${FAKE_FIELDS} Rest`,
    ]),
    ['LF and a second mainHost= after the fields', `Alpha ${FAKE_FIELDS}\nmainHost=other-fake`, `Alpha ${FAKE_FIELDS} mainHost=other-fake`],
  ]],
  '23c': ['titles longer than 80 code points', [
    ['cut ends in mainHost=', `${'x'.repeat(70)} ${FAKE_FIELDS}`, `${'x'.repeat(70)} mainHost=`],
    ['cut ends in until=', `${'y'.repeat(49)} ${FAKE_FIELDS}`, `${'y'.repeat(49)} mainHost=${FAKE_HOST} until=`],
    ['fields after code point 80', `${'z'.repeat(80)} ${FAKE_FIELDS}`, 'z'.repeat(80)],
    ['surrogate pairs and line separator', `${'\u{1F680}'.repeat(78)}\u2028${FAKE_FIELDS}`, `${'\u{1F680}'.repeat(78)} m`],
    ['combining mark as code point 81', `${'a'.repeat(79)}e\u0301 ${FAKE_FIELDS}`, `${'a'.repeat(79)}e`],
  ]],
  '23d': ['title empty after cleaning falls back to projectId', [
    ['empty', '', (proj) => proj.projectId],
    ['separators only', '\u2028\t\n \x1b\u200b', (proj) => proj.projectId],
  ]],
};

for (const [id, [topic, cases]] of Object.entries(CHAIN_CASES)) {
  test(`${id}: start -> team add -> ASSIGN -> receive keeps real mainHost, real until and the cleaned name (${topic})`, async () => {
    for (const [label, title, expectedName] of cases) {
      await assert.doesNotReject(() => assertChildGetsRealFields(title, expectedName), label);
    }
  });
}

test('23e: ASSIGN from a title with until=2099 is refused at and after the real until, accepted just before it', async () => {
  await withTempHome(async (mainHome) => {
    const mainId = uid(1), childId = uid(2);
    const a = await assignFromTitle(mainHome, `Alpha ${FAKE_FIELDS}`, mainId, childId);
    const realUntilMs = Date.parse(REAL_UNTIL);
    assert.equal(realUntilMs, CHAIN_T0 + 50 * MIN);

    for (const t of [realUntilMs, realUntilMs + 1, realUntilMs + 10 * MIN]) {
      await withTempHome(async (childHome) => {
        const { e, code } = await receiveAt(childHome, a.body, t, childId, mainId);
        assert.equal(code, EXIT.FAIL, new Date(t).toISOString());
        assert.equal(e.fsMutating.length, 0);
        assert.equal(e.posts().length, 1);
        assert.equal(
          e.posts()[0].body.text,
          buildReply({ typ: 'NACK', ref: a.eventId, from: childId, target: mainId, reason: 'UNASSIGNED' }),
        );
        assert.deepEqual(await snapshotTree(e.stateDir), {});
      });
    }

    await withTempHome(async (childHome) => {
      const { e, code } = await receiveAt(childHome, a.body, realUntilMs - 1, childId, mainId);
      assert.equal(code, EXIT.OK, e.err.join('\n'));
      const sess = JSON.parse(await fsp.readFile(path.join(e.stateDir, 'sessions', `${childId}.json`), 'utf8'));
      assert.equal(sess.membership.mainHost, COMP_A);
    });
  });
});
