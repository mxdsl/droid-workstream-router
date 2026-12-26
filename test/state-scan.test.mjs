import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  CODE_VERSION,
  FORMAT_VERSION,
  STATE_DIR_NAME,
  StateError,
  checkState,
} from '../workstream-router/bin/state.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { isFsWrite } from '../test-helpers/fs-writes.mjs';
import {
  COMP_MAIN,
  MIN,
  T0,
  assertStateInTemp,
  makeEnv,
  snapshotDir,
  stateDirWriteCalls,
  uid,
  withTempHome,
  writeFormat,
  writeJson,
  writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';

const PLATFORMS = [
  ['win32', 'C:\\fake-home'],
  ['darwin', '/fake-home'],
];

const SCAN_DIRS = ['projects', 'outbox', 'sessions'];
const MAX_CONCURRENCY = 8;

function errnoError(code) {
  return Object.assign(new Error(code), { code });
}

async function waitImmediates(turns) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function assertStateError(err, code, exitCode, message) {
  assert.ok(err instanceof StateError, `expected StateError, got ${err}`);
  assert.equal(err.code, code);
  assert.equal(err.exitCode, exitCode);
  if (message !== undefined) assert.equal(err.message, message);
  return true;
}

function validFormatJson() {
  return JSON.stringify({
    formatVersion: FORMAT_VERSION,
    stateDirId: uid(900),
    ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
  });
}

function validConfigJson() {
  return JSON.stringify({
    formatVersion: FORMAT_VERSION,
    hostComputerId: 'host-test',
  });
}

function validProjectJson(id, idx = 0) {
  return JSON.stringify({
    formatVersion: FORMAT_VERSION,
    projectId: id,
    name: `Project-${idx}`,
    status: 'ACTIVE',
  });
}

function validOutboxJson(id, idx = 0) {
  return JSON.stringify({
    formatVersion: FORMAT_VERSION,
    eventId: id,
    typ: 'MSG',
    seq: idx,
  });
}

function validSessionJson(id, idx = 0) {
  return JSON.stringify({
    formatVersion: FORMAT_VERSION,
    sessionId: id,
    membership: null,
    seq: idx,
  });
}

/**
 * In-memory fake fs + os harness for checkState().
 * Each entry in `dirs[sub]` is `{ name, content, turns, error }`.
 * `readdir` returns entry names in the exact order given in `dirs[sub]` (unsorted by default).
 */
function createMemoryStateFs({
  platform,
  home,
  formatContent = validFormatJson(),
  configContent = validConfigJson(),
  dirs = {},
} = {}) {
  const pm = platform === 'win32' ? path.win32 : path.posix;
  const norm = (p) => (platform === 'win32' ? pm.resolve(p).toLowerCase() : pm.resolve(p));
  const stateDir = pm.join(home, STATE_DIR_NAME);
  const stateDirNorm = norm(stateDir);

  const dirNamesMap = new Map();
  const dirSubMap = new Map();
  const fileSpecs = new Map();

  fileSpecs.set(norm(pm.join(stateDir, 'format.json')), {
    dirName: null,
    fileName: 'format.json',
    content: formatContent,
    turns: 0,
    error: null,
  });
  if (configContent !== null) {
    fileSpecs.set(norm(pm.join(stateDir, 'config.json')), {
      dirName: null,
      fileName: 'config.json',
      content: configContent,
      turns: 0,
      error: null,
    });
  }

  for (const sub of SCAN_DIRS) {
    const subPath = pm.join(stateDir, sub);
    const subNorm = norm(subPath);
    dirSubMap.set(subNorm, sub);
    if (!Object.prototype.hasOwnProperty.call(dirs, sub)) continue;
    const entries = dirs[sub];
    dirNamesMap.set(subNorm, entries.map((e) => e.name));
    for (const entry of entries) {
      const fullNorm = norm(pm.join(subPath, entry.name));
      fileSpecs.set(fullNorm, {
        dirName: sub,
        fileName: entry.name,
        content: typeof entry.content === 'string'
          ? entry.content
          : entry.content === undefined
            ? null
            : JSON.stringify(entry.content),
        turns: entry.turns ?? 0,
        error: entry.error ?? null,
      });
    }
  }

  const byDir = Object.fromEntries(SCAN_DIRS.map((sub) => [sub, {
    inFlight: 0,
    maxInFlight: 0,
    started: [],
    finished: [],
  }]));

  const metrics = {
    inFlight: 0,
    maxInFlight: 0,
    totalStarted: 0,
    totalSettled: 0,
    crossDirOverlap: false,
    readdirOrder: [],
    events: [],
    byDir,
  };

  const fakeFs = {
    lstat: async (p) => {
      const n = norm(p);
      if (n === stateDirNorm || dirNamesMap.has(n)) {
        return { isDirectory: () => true, isSymbolicLink: () => false };
      }
      if (fileSpecs.has(n)) {
        return { isDirectory: () => false, isSymbolicLink: () => false };
      }
      throw errnoError('ENOENT');
    },
    readdir: async (p) => {
      const n = norm(p);
      const sub = dirSubMap.get(n) ?? null;
      if (sub) {
        for (const [other, st] of Object.entries(byDir)) {
          if (other !== sub && st.inFlight > 0) metrics.crossDirOverlap = true;
        }
        metrics.readdirOrder.push(sub);
        metrics.events.push({ type: 'readdir', dir: sub, name: null, inFlight: metrics.inFlight });
      }
      if (!dirNamesMap.has(n)) throw errnoError('ENOENT');
      return [...dirNamesMap.get(n)];
    },
    readFile: async (p) => {
      const n = norm(p);
      const spec = fileSpecs.get(n);
      const sub = spec ? spec.dirName : (dirSubMap.get(norm(pm.dirname(p))) ?? null);
      const fileName = spec ? spec.fileName : pm.basename(p);
      const dirStats = sub ? byDir[sub] : null;

      metrics.totalStarted += 1;
      metrics.inFlight += 1;
      if (metrics.inFlight > metrics.maxInFlight) metrics.maxInFlight = metrics.inFlight;
      if (dirStats) {
        for (const [other, st] of Object.entries(byDir)) {
          if (other !== sub && st.inFlight > 0) metrics.crossDirOverlap = true;
        }
        dirStats.inFlight += 1;
        if (dirStats.inFlight > dirStats.maxInFlight) dirStats.maxInFlight = dirStats.inFlight;
        dirStats.started.push(fileName);
      }
      metrics.events.push({ type: 'read-start', dir: sub, name: fileName, inFlight: metrics.inFlight });

      try {
        const turns = spec?.turns ?? 0;
        if (turns > 0) await waitImmediates(turns);
        if (!spec) throw errnoError('ENOENT');
        if (spec.error) throw spec.error;
        return spec.content;
      } finally {
        metrics.inFlight -= 1;
        metrics.totalSettled += 1;
        if (dirStats) {
          dirStats.inFlight -= 1;
          dirStats.finished.push(fileName);
        }
        metrics.events.push({ type: 'read-end', dir: sub, name: fileName, inFlight: metrics.inFlight });
      }
    },
  };

  const deps = {
    os: {
      userInfo: () => ({ homedir: home, username: 'test' }),
      homedir: () => home,
    },
    fs: fakeFs,
    env: {},
    platform,
    pid: 4242,
    now: () => new Date('2026-06-01T12:00:00.000Z'),
    randomUUID: () => uid(999),
    out: () => {},
  };

  return { deps, metrics, stateDir, pm };
}

test('checkState overlaps reads within projects, outbox and sessions with at most 8 in flight and keeps directories sequential', async () => {
  const fileCount = 20;

  for (const [platform, home] of PLATFORMS) {
    const projectEntries = [];
    const outboxEntries = [];
    const sessionEntries = [];

    for (let i = fileCount; i >= 1; i -= 1) {
      const pid = uid(100 + i);
      const oid = uid(200 + i);
      const sid = uid(300 + i);
      projectEntries.push({ name: `${pid}.json`, content: validProjectJson(pid, i), turns: 4 });
      outboxEntries.push({ name: `${oid}.json`, content: validOutboxJson(oid, i), turns: 4 });
      sessionEntries.push({ name: `${sid}.json`, content: validSessionJson(sid, i), turns: 4 });
    }

    const { deps, metrics } = createMemoryStateFs({
      platform,
      home,
      dirs: {
        projects: projectEntries,
        outbox: outboxEntries,
        sessions: sessionEntries,
      },
    });

    const result = await checkState([], deps);
    assert.equal(result.format.formatVersion, FORMAT_VERSION);
    assert.equal(result.outbox.length, fileCount);
    assert.equal(metrics.inFlight, 0, `${platform}: expected 0 reads in flight after completion`);
    assert.equal(metrics.crossDirOverlap, false, `${platform}: directories must not overlap`);
    assert.deepEqual(metrics.readdirOrder, ['projects', 'outbox', 'sessions']);
    assert.ok(
      metrics.maxInFlight <= MAX_CONCURRENCY,
      `${platform}: global maxInFlight ${metrics.maxInFlight} exceeded limit ${MAX_CONCURRENCY}`,
    );

    for (const sub of SCAN_DIRS) {
      const stats = metrics.byDir[sub];
      assert.equal(stats.started.length, fileCount, `${platform} ${sub}: all files must be read`);
      assert.equal(stats.finished.length, fileCount, `${platform} ${sub}: all reads must finish`);
      assert.ok(
        stats.maxInFlight > 1,
        `${platform} ${sub}: expected overlapping reads (maxInFlight > 1), got ${stats.maxInFlight}`,
      );
      assert.ok(
        stats.maxInFlight <= MAX_CONCURRENCY,
        `${platform} ${sub}: maxInFlight ${stats.maxInFlight} exceeded limit ${MAX_CONCURRENCY}`,
      );
    }

    const lastProjectEnd = metrics.events.reduce(
      (acc, ev, idx) => (ev.type === 'read-end' && ev.dir === 'projects' ? idx : acc),
      -1,
    );
    const outboxReaddir = metrics.events.findIndex(
      (ev) => ev.type === 'readdir' && ev.dir === 'outbox',
    );
    const lastOutboxEnd = metrics.events.reduce(
      (acc, ev, idx) => (ev.type === 'read-end' && ev.dir === 'outbox' ? idx : acc),
      -1,
    );
    const sessionsReaddir = metrics.events.findIndex(
      (ev) => ev.type === 'readdir' && ev.dir === 'sessions',
    );

    assert.ok(lastProjectEnd < outboxReaddir, `${platform}: projects/ must finish before outbox/ starts`);
    assert.ok(lastOutboxEnd < sessionsReaddir, `${platform}: outbox/ must finish before sessions/ starts`);
  }
});

test('checkState reports the earliest sorted error regardless of completion order', async () => {
  for (const [platform, home] of PLATFORMS) {
    // 1) Sorted-first wrong formatVersion (slow, exit 5) vs later read error (fast, exit 6).
    {
      const entries = [
        { name: `${uid(1)}.json`, content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }), turns: 6 },
        { name: `${uid(2)}.json`, content: validProjectJson(uid(2), 2), turns: 2 },
        { name: `${uid(3)}.json`, error: errnoError('EACCES'), turns: 1 },
      ];
      for (let i = 4; i <= 12; i += 1) {
        entries.push({ name: `${uid(i)}.json`, content: validProjectJson(uid(i), i), turns: 1 });
      }
      const { deps } = createMemoryStateFs({ platform, home, dirs: { projects: entries.reverse() } });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'FORMATVERSION', 5, 'Unsupported format version'),
      );
    }

    // 2) Reverse: sorted-first read error (slow, exit 6) vs later wrong formatVersion (fast, exit 5).
    {
      const entries = [
        { name: `${uid(1)}.json`, error: errnoError('EACCES'), turns: 6 },
        { name: `${uid(2)}.json`, content: validProjectJson(uid(2), 2), turns: 2 },
        { name: `${uid(3)}.json`, content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }), turns: 1 },
      ];
      for (let i = 4; i <= 12; i += 1) {
        entries.push({ name: `${uid(i)}.json`, content: validProjectJson(uid(i), i), turns: 1 });
      }
      const { deps } = createMemoryStateFs({ platform, home, dirs: { projects: entries.reverse() } });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'NOT_WRITABLE', 6, 'Cannot read state file'),
      );
    }

    // 3) Invalid JSON (slow, exit 5) vs later read error (fast, exit 6) and wrong formatVersion (fast, exit 5).
    {
      const entries = [
        { name: `${uid(1)}.json`, content: '{not-valid-json', turns: 6 },
        { name: `${uid(2)}.json`, error: errnoError('EACCES'), turns: 1 },
        { name: `${uid(3)}.json`, content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }), turns: 1 },
      ];
      const { deps } = createMemoryStateFs({ platform, home, dirs: { outbox: entries.reverse() } });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'FORMATVERSION', 5, 'Invalid JSON in state file'),
      );
    }

    // 4) Non-object JSON root (slow, exit 5) vs later invalid JSON (fast, exit 5) in sessions/.
    {
      const entries = [
        { name: `${uid(1)}.json`, content: '[1, 2, 3]', turns: 6 },
        { name: `${uid(2)}.json`, content: '{broken', turns: 1 },
      ];
      const { deps } = createMemoryStateFs({ platform, home, dirs: { sessions: entries.reverse() } });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'FORMATVERSION', 5, 'State JSON root must be an object'),
      );
    }

    // 5) Sorted-first wrong formatVersion (slow) vs later invalid JSON (fast) in same directory.
    {
      const entries = [
        { name: `${uid(1)}.json`, content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }), turns: 6 },
        { name: `${uid(2)}.json`, content: '{broken', turns: 1 },
      ];
      const { deps } = createMemoryStateFs({ platform, home, dirs: { projects: entries.reverse() } });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'FORMATVERSION', 5, 'Unsupported format version'),
      );
    }

    // 6) Directory order: projects/ failure wins over faster outbox/ and sessions/ failures.
    {
      const { deps, metrics } = createMemoryStateFs({
        platform,
        home,
        dirs: {
          projects: [
            { name: `${uid(1)}.json`, content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }), turns: 6 },
          ],
          outbox: [
            { name: `${uid(2)}.json`, error: errnoError('EACCES'), turns: 1 },
          ],
          sessions: [
            { name: `${uid(3)}.json`, content: '{broken', turns: 1 },
          ],
        },
      });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'FORMATVERSION', 5, 'Unsupported format version'),
      );
      assert.deepEqual(metrics.readdirOrder, ['projects']);
    }

    // 7) Directory order: valid projects/, outbox/ failure wins over faster sessions/ failure.
    {
      const { deps, metrics } = createMemoryStateFs({
        platform,
        home,
        dirs: {
          projects: [
            { name: `${uid(1)}.json`, content: validProjectJson(uid(1), 1), turns: 1 },
          ],
          outbox: [
            { name: `${uid(2)}.json`, error: errnoError('EACCES'), turns: 6 },
          ],
          sessions: [
            { name: `${uid(3)}.json`, content: '{broken', turns: 1 },
          ],
        },
      });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'NOT_WRITABLE', 6, 'Cannot read state file'),
      );
      assert.deepEqual(metrics.readdirOrder, ['projects', 'outbox']);
    }
  }
});

test('checkState returns outbox entries in sorted filename order even when later files finish first', async () => {
  const count = 16;

  for (const [platform, home] of PLATFORMS) {
    const entries = [];
    const expectedIds = [];

    for (let i = 1; i <= count; i += 1) {
      const id = uid(i);
      expectedIds.push(id);
      // Earlier files take more turns so later files deterministically resolve first when overlapped.
      const turns = i <= MAX_CONCURRENCY ? (MAX_CONCURRENCY - i + 4) : (count - i + 1);
      entries.push({ name: `${id}.json`, content: validOutboxJson(id, i), turns });
    }

    // Extra valid non-UUID JSON (must be checked, must not appear in outbox array).
    entries.push({ name: 'extra.json', content: JSON.stringify({ formatVersion: FORMAT_VERSION }), turns: 1 });
    // Vanished outbox file returning ENOENT (must be skipped without breaking order).
    entries.push({ name: `${uid(count + 1)}.json`, error: errnoError('ENOENT'), turns: 1 });
    // Non-JSON file (must not be read).
    entries.push({ name: 'notes.txt', content: 'not json at all', turns: 1 });

    // Reverse directory listing to ensure sorting does not depend on readdir order.
    const { deps, metrics } = createMemoryStateFs({
      platform,
      home,
      dirs: {
        projects: [],
        outbox: [...entries].reverse(),
        sessions: [],
      },
    });

    const res = await checkState([], deps);
    assert.deepEqual(
      res.outbox.map((ev) => ev.eventId),
      expectedIds,
      `${platform}: outbox results must be in sorted filename order`,
    );
    assert.equal(metrics.byDir.outbox.started.includes('extra.json'), true, `${platform}: extra.json must be checked`);
    assert.equal(metrics.byDir.outbox.started.includes('notes.txt'), false, `${platform}: notes.txt must be ignored`);
  }
});

test('checkState checks upper and mixed case JSON extensions in projects, outbox and sessions', async () => {
  for (const [platform, home] of PLATFORMS) {
    // 1) Valid upper/mixed-case files are read in all three directories; non-JSON files are ignored.
    {
      const p1 = `${uid(1)}.JSON`;
      const p2 = 'Mixed.Json';
      const o1 = `${uid(10)}.JSON`;
      const o2 = `${uid(11)}.Json`;
      const o3 = 'EXTRA.JSON';
      const s1 = `${uid(20)}.JSON`;
      const s2 = `${uid(21)}.JsOn`;

      const { deps, metrics } = createMemoryStateFs({
        platform,
        home,
        dirs: {
          projects: [
            { name: p2, content: validProjectJson(uid(2), 2), turns: 2 },
            { name: p1, content: validProjectJson(uid(1), 1), turns: 3 },
            { name: 'README.TXT', content: '{broken', turns: 1 },
          ],
          outbox: [
            { name: o3, content: JSON.stringify({ formatVersion: FORMAT_VERSION }), turns: 1 },
            { name: o2, content: validOutboxJson(uid(11), 2), turns: 1 },
            { name: o1, content: validOutboxJson(uid(10), 1), turns: 4 },
            { name: 'backup.json.tmp', content: '{broken', turns: 1 },
          ],
          sessions: [
            { name: s2, content: validSessionJson(uid(21), 2), turns: 1 },
            { name: s1, content: validSessionJson(uid(20), 1), turns: 3 },
            { name: 'notes.log', content: '{broken', turns: 1 },
          ],
        },
      });

      const res = await checkState([], deps);
      assert.deepEqual(
        res.outbox.map((ev) => ev.eventId),
        [uid(10), uid(11)],
        `${platform}: upper/mixed-case UUID outbox files must be included in sorted order`,
      );
      assert.equal(metrics.byDir.projects.started.includes(p1), true);
      assert.equal(metrics.byDir.projects.started.includes(p2), true);
      assert.equal(metrics.byDir.projects.started.includes('README.TXT'), false);
      assert.equal(metrics.byDir.outbox.started.includes(o1), true);
      assert.equal(metrics.byDir.outbox.started.includes(o2), true);
      assert.equal(metrics.byDir.outbox.started.includes(o3), true);
      assert.equal(metrics.byDir.outbox.started.includes('backup.json.tmp'), false);
      assert.equal(metrics.byDir.sessions.started.includes(s1), true);
      assert.equal(metrics.byDir.sessions.started.includes(s2), true);
      assert.equal(metrics.byDir.sessions.started.includes('notes.log'), false);
    }

    // 2) Bad upper/mixed-case files trigger exit 5 in every directory.
    const badCases = [
      {
        dir: 'projects',
        name: 'X.JSON',
        content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }),
        msg: 'Unsupported format version',
      },
      {
        dir: 'outbox',
        name: `${uid(50)}.Json`,
        content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }),
        msg: 'Unsupported format version',
      },
      {
        dir: 'sessions',
        name: 'BAD.JsOn',
        content: '{invalid-json',
        msg: 'Invalid JSON in state file',
      },
    ];

    for (const c of badCases) {
      const dirs = {
        projects: [{ name: `${uid(1)}.json`, content: validProjectJson(uid(1), 1), turns: 1 }],
        outbox: [{ name: `${uid(2)}.json`, content: validOutboxJson(uid(2), 1), turns: 1 }],
        sessions: [{ name: `${uid(3)}.json`, content: validSessionJson(uid(3), 1), turns: 1 }],
      };
      dirs[c.dir].push({ name: c.name, content: c.content, turns: 1 });

      const { deps } = createMemoryStateFs({ platform, home, dirs });
      await assert.rejects(
        () => checkState([], deps),
        (err) => assertStateError(err, 'FORMATVERSION', 5, c.msg),
      );
    }
  }
});

test('checkState drains all in-flight reads before rejecting and bounds further reads after a failure', async () => {
  for (const [platform, home] of PLATFORMS) {
    // Case A: First file fails fast while peer reads in the initial window are slower.
    {
      const entries = [];
      for (let i = 0; i < 36; i += 1) {
        const id = uid(i + 1);
        if (i === 0) {
          entries.push({ name: `${id}.json`, content: JSON.stringify({ formatVersion: FORMAT_VERSION + 1 }), turns: 1 });
        } else if (i < MAX_CONCURRENCY) {
          entries.push({ name: `${id}.json`, content: validProjectJson(id, i), turns: 6 });
        } else {
          entries.push({ name: `${id}.json`, content: validProjectJson(id, i), turns: 1 });
        }
      }
      const { deps, metrics } = createMemoryStateFs({
        platform,
        home,
        dirs: { projects: [...entries].reverse() },
      });

      let caught = null;
      try {
        await checkState([], deps);
      } catch (err) {
        caught = err;
      }

      assertStateError(caught, 'FORMATVERSION', 5, 'Unsupported format version');
      assert.equal(metrics.inFlight, 0, `${platform} Case A: no read may remain in flight when checkState rejects`);
      assert.equal(metrics.totalSettled, metrics.totalStarted, `${platform} Case A: all started reads must settle`);
      assert.ok(
        metrics.byDir.projects.started.length <= MAX_CONCURRENCY,
        `${platform} Case A: expected bounded reads (<= ${MAX_CONCURRENCY}), got ${metrics.byDir.projects.started.length}`,
      );

      const startedAtReject = metrics.totalStarted;
      const settledAtReject = metrics.totalSettled;
      await waitImmediates(10);
      assert.equal(metrics.totalStarted, startedAtReject, `${platform} Case A: no reads may start after rejection`);
      assert.equal(metrics.totalSettled, settledAtReject, `${platform} Case A: no reads may settle after rejection`);
    }

    // Case B: Mid-window failure at index 3 while indices 0..2 are slower and indices 4..7 finish early.
    {
      const entries = [];
      for (let i = 0; i < 40; i += 1) {
        const id = uid(100 + i);
        if (i < 3) {
          entries.push({ name: `${id}.json`, content: validOutboxJson(id, i), turns: 8 });
        } else if (i === 3) {
          entries.push({ name: `${id}.json`, error: errnoError('EACCES'), turns: 1 });
        } else if (i < MAX_CONCURRENCY) {
          entries.push({ name: `${id}.json`, content: validOutboxJson(id, i), turns: 2 });
        } else {
          entries.push({ name: `${id}.json`, content: validOutboxJson(id, i), turns: 1 });
        }
      }
      const { deps, metrics } = createMemoryStateFs({
        platform,
        home,
        dirs: { outbox: [...entries].reverse() },
      });

      let caught = null;
      try {
        await checkState([], deps);
      } catch (err) {
        caught = err;
      }

      assertStateError(caught, 'NOT_WRITABLE', 6, 'Cannot read state file');
      assert.equal(metrics.inFlight, 0, `${platform} Case B: no read may remain in flight when checkState rejects`);
      assert.equal(metrics.totalSettled, metrics.totalStarted, `${platform} Case B: all started reads must settle`);
      assert.ok(
        metrics.byDir.outbox.started.length <= MAX_CONCURRENCY,
        `${platform} Case B: workers must stop scheduling past a known failure (started=${metrics.byDir.outbox.started.length})`,
      );

      const startedAtReject = metrics.totalStarted;
      const settledAtReject = metrics.totalSettled;
      await waitImmediates(10);
      assert.equal(metrics.totalStarted, startedAtReject, `${platform} Case B: no reads may start after rejection`);
      assert.equal(metrics.totalSettled, settledAtReject, `${platform} Case B: no reads may settle after rejection`);
    }

    // Case C: Failure after the first wave (index 10 of 48) in sessions/.
    {
      const entries = [];
      for (let i = 0; i < 48; i += 1) {
        const id = uid(200 + i);
        if (i < MAX_CONCURRENCY) {
          entries.push({ name: `${id}.json`, content: validSessionJson(id, i), turns: 1 });
        } else if (i < 10) {
          entries.push({ name: `${id}.json`, content: validSessionJson(id, i), turns: 8 });
        } else if (i === 10) {
          entries.push({ name: `${id}.json`, content: '{corrupt', turns: 1 });
        } else if (i < 16) {
          entries.push({ name: `${id}.json`, content: validSessionJson(id, i), turns: 2 });
        } else {
          entries.push({ name: `${id}.json`, content: validSessionJson(id, i), turns: 1 });
        }
      }
      const { deps, metrics } = createMemoryStateFs({
        platform,
        home,
        dirs: { sessions: [...entries].reverse() },
      });

      let caught = null;
      try {
        await checkState([], deps);
      } catch (err) {
        caught = err;
      }

      assertStateError(caught, 'FORMATVERSION', 5, 'Invalid JSON in state file');
      assert.equal(metrics.inFlight, 0, `${platform} Case C: no read may remain in flight when checkState rejects`);
      assert.equal(metrics.totalSettled, metrics.totalStarted, `${platform} Case C: all started reads must settle`);
      assert.ok(
        metrics.byDir.sessions.started.length <= 10 + MAX_CONCURRENCY,
        `${platform} Case C: expected bounded reads (<= ${10 + MAX_CONCURRENCY}), got ${metrics.byDir.sessions.started.length}`,
      );

      const startedAtReject = metrics.totalStarted;
      const settledAtReject = metrics.totalSettled;
      await waitImmediates(10);
      assert.equal(metrics.totalStarted, startedAtReject, `${platform} Case C: no reads may start after rejection`);
      assert.equal(metrics.totalSettled, settledAtReject, `${platform} Case C: no reads may settle after rejection`);
    }
  }
});

// ===========================================================================
// Real CLI level through runCli in temporary HOME
// ===========================================================================

test('CLI status exits 5 with zero writes and zero outbound requests when one of many state files has a newer format', async () => {
  const filesPerDir = 12;

  for (const badDir of SCAN_DIRS) {
    await withTempHome('wsr-state-scan-', async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION, { stateDirId: uid(900) });
      await writeJson(path.join(ws.stateDir, 'config.json'), {
        formatVersion: FORMAT_VERSION,
        hostComputerId: COMP_MAIN,
      });

      for (let i = 1; i <= filesPerDir; i += 1) {
        const projId = uid(100 + i);
        await writeJson(path.join(ws.stateDir, 'projects', `${projId}.json`), {
          formatVersion: badDir === 'projects' && i === 10 ? FORMAT_VERSION + 1 : FORMAT_VERSION,
          projectId: projId,
          name: `Proj-${i}`,
          status: 'ACTIVE',
          stateHost: COMP_MAIN,
          stateDirId: uid(900),
          main: { roleId: uid(500 + i), sessionId: uid(600 + i) },
          slots: [],
          questions: [],
          ledger: {},
        });

        await writeOutboxEntry(ws.stateDir, {
          eventId: uid(200 + i),
          projectId: '-',
          from: uid(1),
          targetId: uid(700 + i),
          text: 'pending delivery check',
          createdAt: new Date(T0 - 25 * MIN).toISOString(),
          firstAttemptAt: new Date(T0 - 25 * MIN).toISOString(),
          deadlineAt: new Date(T0 + 35 * MIN).toISOString(),
          attempts: [{
            k: 1,
            at: new Date(T0 - 20 * MIN).toISOString(),
            endpoint: 'messages',
            class: 'not_sent',
            status: 429,
            errno: null,
          }],
          formatVersion: badDir === 'outbox' && i === 10 ? FORMAT_VERSION + 1 : FORMAT_VERSION,
        });

        const sessId = uid(300 + i);
        await writeJson(path.join(ws.stateDir, 'sessions', `${sessId}.json`), {
          formatVersion: badDir === 'sessions' && i === 10 ? FORMAT_VERSION + 1 : FORMAT_VERSION,
          membership: null,
          ledger: {},
        });
      }

      const before = await snapshotDir(ws.stateDir);
      const e = makeEnv(ws.home, {
        routes: { '*': { status: 200, json: { ok: true } } },
        execFile: async () => { throw new Error('unexpected execFile call'); },
      });

      assertStateInTemp(ws.root, ['status'], e.deps);

      const code = await runCli(['status'], e.deps);
      assert.equal(e.calls.length, 0, `${badDir}: status must send nothing on newer format`);
      assert.equal(code, EXIT.VERSION, `${badDir}: expected exit 5, got ${code}; stderr=${JSON.stringify(e.err)}`);
      assert.deepEqual(e.out, [], `${badDir}: stdout must be empty`);
      assert.equal(
        e.err.some((line) => line.includes('FORMATVERSION') && line.includes('Unsupported format version')),
        true,
        `${badDir}: expected FORMATVERSION stderr message, got ${JSON.stringify(e.err)}`,
      );
      assert.equal(e.execFileCalls.length, 0, `${badDir}: status must invoke no subprocess on newer format`);
      assert.deepEqual(
        stateDirWriteCalls(e.fsCalls, ws.stateDir),
        [],
        `${badDir}: status must perform zero state-dir write operations`,
      );
      const allWriteCalls = e.fsCalls.filter(([name, ...args]) => isFsWrite(name, args));
      assert.deepEqual(allWriteCalls, [], `${badDir}: status must perform zero write operations`);
      assert.deepEqual(await snapshotDir(ws.stateDir), before, `${badDir}: state directory must remain byte-identical`);
    });
  }
});
