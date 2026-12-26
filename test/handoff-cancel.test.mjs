import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply, pathMod } from '../workstream-router/bin/delivery.mjs';
import {
  inspectClosingWork,
  processClosingCompletion,
  processClosingWork,
} from '../workstream-router/bin/project.mjs';
import { teamManageCommand } from '../workstream-router/bin/team.mjs';
import { handoffNewCommand, listHandoffEntries } from '../workstream-router/bin/handoff.mjs';
import { createRest } from '../workstream-router/bin/rest.mjs';
import { OS_LOCK } from './helpers/platform.mjs';
import { normPath } from '../test-helpers/state-paths.mjs';
import { fixedPrefixUid as uid, msgsPath } from '../test-helpers/session-api.mjs';

// Seam tests for handoff cancellation on closing projects, released seats, and invalid slot replies.

const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const MIN = 60 * 1000;
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT = 'comp-seat';

const hexUid = (prefix, n) => [prefix, '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');

function assertStateInTemp(tmp, argv, deps) {
  const r = normPath(resolveStateDir(argv, deps));
  const d = normPath(tmp);
  assert.equal(r === d || r.startsWith(d + path.sep), true, `state dir ${r} outside temp ${d}`);
}

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-hcancel-'));
  const mainHome = path.join(root, 'home main');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeFakeFetch(routes = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, body };
    calls.push(rec);
    const key = `${method} ${u.pathname}`;
    const handler = routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*'];
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return { ok: status >= 200 && status < 300, status, text: async () => raw, json: async () => JSON.parse(raw) };
  };
  return { fetch, calls };
}

function makeRecordingFs(stateDir) {
  const projWrites = [];
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = async (...args) => {
      if (name === 'rename' && args.length >= 2) {
        const dst = normPath(args[1]);
        const sd = normPath(stateDir);
        if (dst.startsWith(sd + path.sep)) {
          const rel = path.relative(stateDir, String(args[1])).replace(/\\/g, '/');
          if (rel.startsWith('projects/') && rel.endsWith('.json')) {
            try {
              const snap = JSON.parse(await fsp.readFile(String(args[0]), 'utf8'));
              projWrites.push({ rel, snap });
            } catch {}
          }
        }
      }
      return fsp[name](...args);
    };
  }
  return { fs: wrapped, projWrites };
}

function makeEnv(homeDir, { routes = {}, env = {}, platform = process.platform, clock, uuidStart = 500 } = {}) {
  const stateDir = pathMod(platform).join(homeDir, STATE_DIR_NAME);
  const recFs = makeRecordingFs(stateDir);
  const recFetch = makeFakeFetch(routes);
  const out = [];
  const err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: recFs.fs,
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
    deps,
    stateDir,
    out,
    err,
    clk,
    calls: recFetch.calls,
    projWrites: recFs.projWrites,
  };
}

// Virtual in-memory FS supporting both POSIX ('darwin') and Win32 ('win32') path fixtures on any host OS.
function makeVirtualFs(platform) {
  const pm = pathMod(platform);
  const files = new Map();
  const dirs = new Set();
  const norm = (p) => {
    const resolved = pm.resolve(String(p));
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const ensureDir = (d) => {
    let cur = norm(d);
    while (cur && !dirs.has(cur)) {
      dirs.add(cur);
      const parent = norm(pm.dirname(cur));
      if (parent === cur) break;
      cur = parent;
    }
  };
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });

  const seedJson = (filePath, obj) => {
    ensureDir(pm.dirname(filePath));
    files.set(norm(filePath), JSON.stringify(obj));
  };
  const seedText = (filePath, text) => {
    ensureDir(pm.dirname(filePath));
    files.set(norm(filePath), String(text));
  };
  const readJson = (filePath) => {
    const raw = files.get(norm(filePath));
    return raw === undefined ? null : JSON.parse(raw);
  };

  let tmpSeq = 0;
  const statEntry = async (p) => {
    const k = norm(p);
    if (dirs.has(k)) return { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
    if (files.has(k)) return { isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true };
    throw enoent(p);
  };
  const vfs = {
    lstat: statEntry,
    stat: statEntry,
    access: async (p) => {
      const k = norm(p);
      if (!dirs.has(k) && !files.has(k)) throw enoent(p);
    },
    realpath: async (p) => {
      const k = norm(p);
      if (dirs.has(k) || files.has(k)) return pm.resolve(String(p));
      throw enoent(p);
    },
    mkdir: async (p, opts) => {
      const k = norm(p);
      if (dirs.has(k)) {
        if (opts?.recursive) return undefined;
        throw Object.assign(new Error(`EEXIST: ${p}`), { code: 'EEXIST' });
      }
      if (!opts?.recursive && !dirs.has(norm(pm.dirname(k)))) throw enoent(p);
      ensureDir(p);
      return undefined;
    },
    mkdtemp: async (prefix) => {
      const dir = `${prefix}${++tmpSeq}`;
      ensureDir(dir);
      return dir;
    },
    readFile: async (p) => {
      const k = norm(p);
      if (!files.has(k)) throw enoent(p);
      return files.get(k);
    },
    writeFile: async (p, content) => {
      ensureDir(pm.dirname(p));
      files.set(norm(p), String(content));
    },
    open: async (p) => {
      const k = norm(p);
      ensureDir(pm.dirname(p));
      if (!files.has(k)) files.set(k, '');
      return {
        writeFile: async (data) => { files.set(k, String(data)); },
        sync: async () => {},
        stat: async () => ({
          size: files.get(k)?.length ?? 0,
          uid: typeof process.getuid === 'function' ? process.getuid() : 0,
          mode: 0o100600,
        }),
        close: async () => {},
      };
    },
    rename: async (src, dst) => {
      const sk = norm(src);
      const dk = norm(dst);
      if (!files.has(sk)) throw enoent(src);
      ensureDir(pm.dirname(dst));
      files.set(dk, files.get(sk));
      files.delete(sk);
    },
    rm: async (p) => {
      const k = norm(p);
      files.delete(k);
      dirs.delete(k);
    },
    readdir: async (p) => {
      const dirKey = norm(p);
      if (!dirs.has(dirKey)) throw enoent(p);
      const sep = platform === 'win32' ? '\\' : '/';
      const prefix = dirKey.endsWith(sep) ? dirKey : dirKey + sep;
      const names = new Set();
      for (const k of [...files.keys(), ...dirs]) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest) continue;
        const first = rest.split(sep)[0];
        if (first) names.add(first);
      }
      return [...names].sort();
    },
  };

  return { vfs, seedJson, seedText, readJson };
}

async function seedStateDir(stateDir, project) {
  await fsp.mkdir(path.join(stateDir, 'projects'), { recursive: true });
  await fsp.writeFile(path.join(stateDir, 'format.json'), JSON.stringify({
    formatVersion: FORMAT_VERSION,
    stateDirId: uid(9000),
    ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
  }));
  await fsp.writeFile(path.join(stateDir, 'config.json'), JSON.stringify({
    formatVersion: FORMAT_VERSION,
    hostComputerId: COMP_MAIN,
  }));
  await fsp.writeFile(path.join(stateDir, 'projects', `${project.projectId}.json`), JSON.stringify(project));
}

async function readProjFile(stateDir, projectId) {
  return JSON.parse(await fsp.readFile(path.join(stateDir, 'projects', `${projectId}.json`), 'utf8'));
}

function makeSlotEv({ typ, eventId, projectId, mainId, roleId, targetId, seatName, handoffId, text, endState = null }) {
  const { header, body } = buildMessage({
    typ,
    eventId,
    projectId,
    from: mainId,
    target: targetId,
    roleId,
    name: 'Demo Project',
    text,
  });
  return {
    eventId,
    typ,
    kind: 'slot',
    target: { sessionId: targetId, name: seatName },
    ...(handoffId ? { handoffId } : {}),
    header,
    body,
    createdAt: new Date(T0).toISOString(),
    firstAttemptAt: new Date(T0).toISOString(),
    deadlineAt: new Date(T0 + 60 * MIN).toISOString(),
    attempts: [{ k: 1, at: new Date(T0).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
    state: endState ? 'DONE' : 'OPEN',
    endState,
    log: [],
  };
}

function makeHandoff({
  handoffId, roleId, nr = 1, from, to, state = 'OFFER', reason = null,
  started = true, predecessorRelease = null, archive = null,
}) {
  return {
    handoffId,
    roleId,
    nr,
    from,
    fromHost: COMP_SEAT,
    to,
    toHost: COMP_SEAT,
    state,
    reason,
    started,
    startOpen: false,
    createdAt: new Date(T0).toISOString(),
    until: new Date(T0 + 50 * MIN).toISOString(),
    record: {
      handoff_id: handoffId,
      nr,
      project: uid(10),
      role: roleId,
      predecessor: from,
      successor: to,
      open_questions: [],
    },
    ...(predecessorRelease ? { predecessorRelease } : {}),
    ...(archive ? { archive } : {}),
  };
}

function makeBaseProject({
  projectId = uid(10),
  mainId = uid(11),
  status = 'OPEN',
  closing = undefined,
  closedReason = undefined,
  slots = [],
  handoffs = [],
} = {}) {
  return {
    formatVersion: FORMAT_VERSION,
    projectId,
    name: 'Demo Project',
    status,
    stateHost: COMP_MAIN,
    main: { sessionId: mainId, hostComputerId: COMP_MAIN },
    ...(closing ? { closing } : {}),
    ...(closedReason ? { closedReason } : {}),
    slots,
    handoffs,
    questions: [],
    ledger: {},
  };
}

test('1a. handleSlotReply ACK on closing or closed project -> DISCARDED/CLOSING, no HANDOFF_DATA, preserves metadata', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async ({ root, mainHome }) => {
    const projectId = uid(10);
    const mainId = uid(11);
    const roleId = uid(12);
    const fromId = uid(13);
    const succId = uid(14);
    const handoffId = uid(15);
    const offerEvId = uid(16);

    const cases = [
      {
        label: 'closing project',
        status: 'OPEN',
        closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0 + MIN).toISOString() },
      },
      {
        label: 'closed project',
        status: 'CLOSED',
        closing: undefined,
      },
    ];

    for (const c of cases) {
      const home = path.join(mainHome, c.label.replace(/\s+/g, '-'));
      await fsp.mkdir(home, { recursive: true });
      const offerEv = makeSlotEv({
        typ: 'HANDOFF',
        eventId: offerEvId,
        projectId,
        mainId,
        roleId,
        targetId: succId,
        seatName: 'Builder',
        handoffId,
        text: `handoff=${handoffId} seq=1`,
      });
      const h = makeHandoff({ handoffId, roleId, from: fromId, to: succId, state: 'OFFER', started: true });
      const proj = makeBaseProject({
        projectId,
        mainId,
        status: c.status,
        closing: c.closing,
        slots: [{
          roleId,
          name: 'Builder',
          sessionId: fromId,
          hostComputerId: COMP_SEAT,
          state: 'ACTIVE',
          events: [offerEv],
        }],
        handoffs: [h],
      });

      const env = makeEnv(home, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: { '*': { status: 200, json: { ok: true } } },
        clock: { t: T0 + 2 * MIN },
      });
      await seedStateDir(env.stateDir, proj);

      const ackFile = path.join(root, `ack-${c.label.replace(/\s+/g, '-')}.txt`);
      await fsp.writeFile(ackFile, buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId }), 'utf8');

      const argv = ['receive', '--file', ackFile];
      assertStateInTemp(root, argv, env.deps);
      const code = await runCli(argv, env.deps);
      assert.equal(code, EXIT.OK, `${c.label}: receive should exit OK`);

      const saved = await readProjFile(env.stateDir, projectId);
      const savedH = saved.handoffs.find((x) => x.handoffId === handoffId);
      assert.equal(savedH.state, 'DISCARDED', `${c.label}: handoff must be DISCARDED`);
      assert.equal(savedH.reason, 'CLOSING', `${c.label}: handoff reason must be CLOSING`);
      assert.equal(savedH.started, true, `${c.label}: started metadata must be preserved`);
      assert.equal(savedH.to, succId, `${c.label}: to metadata must be preserved`);
      assert.equal(
        listHandoffEntries(saved, T0 + 2 * MIN).some((x) => x.handoffId === handoffId),
        true,
        `${c.label}: listHandoffEntries must still surface started successor`,
      );
      const savedSeat = saved.slots.find((s) => s.roleId === roleId);
      assert.equal(
        savedSeat.events.some((e) => e.typ === 'HANDOFF_DATA'),
        false,
        `${c.label}: must not create HANDOFF_DATA event`,
      );
      assert.equal(env.calls.length, 0, `${c.label}: must not make any REST call`);
    }
  });
});

test('1b. handleSlotReply ACK on non-ACTIVE, mismatched, or missing seat -> DISCARDED/SEAT_CHANGED, no HANDOFF_DATA', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async ({ root, mainHome }) => {
    const projectId = uid(20);
    const mainId = uid(21);
    const roleId = uid(22);
    const otherRoleId = uid(29);
    const fromId = uid(23);
    const otherSessId = uid(24);
    const succId = uid(25);
    const handoffId = uid(26);
    const offerEvId = uid(27);

    const cases = [
      {
        label: 'seat-non-active',
        slots: [{
          roleId,
          name: 'Builder',
          sessionId: fromId,
          hostComputerId: COMP_SEAT,
          state: 'RELEASING',
          events: [makeSlotEv({
            typ: 'HANDOFF', eventId: offerEvId, projectId, mainId, roleId,
            targetId: succId, seatName: 'Builder', handoffId, text: `handoff=${handoffId} seq=1`,
          })],
        }],
        hRoleId: roleId,
      },
      {
        label: 'seat-owner-mismatch',
        slots: [{
          roleId,
          name: 'Builder',
          sessionId: otherSessId,
          hostComputerId: COMP_SEAT,
          state: 'ACTIVE',
          events: [makeSlotEv({
            typ: 'HANDOFF', eventId: offerEvId, projectId, mainId, roleId,
            targetId: succId, seatName: 'Builder', handoffId, text: `handoff=${handoffId} seq=1`,
          })],
        }],
        hRoleId: roleId,
      },
      {
        label: 'seat-missing',
        slots: [{
          roleId: otherRoleId,
          name: 'Other',
          sessionId: fromId,
          hostComputerId: COMP_SEAT,
          state: 'ACTIVE',
          events: [makeSlotEv({
            typ: 'HANDOFF', eventId: offerEvId, projectId, mainId, roleId: otherRoleId,
            targetId: succId, seatName: 'Other', handoffId, text: `handoff=${handoffId} seq=1`,
          })],
        }],
        hRoleId: roleId,
      },
    ];

    for (const c of cases) {
      const home = path.join(mainHome, c.label);
      await fsp.mkdir(home, { recursive: true });
      const h = makeHandoff({ handoffId, roleId: c.hRoleId, from: fromId, to: succId, state: 'OFFER', started: true });
      const proj = makeBaseProject({ projectId, mainId, slots: c.slots, handoffs: [h] });

      const env = makeEnv(home, {
        env: { FACTORY_SESSION_ID: mainId },
        routes: { '*': { status: 200, json: { ok: true } } },
        clock: { t: T0 + 2 * MIN },
      });
      await seedStateDir(env.stateDir, proj);

      const ackFile = path.join(root, `ack-${c.label}.txt`);
      await fsp.writeFile(ackFile, buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId }), 'utf8');

      const argv = ['receive', '--file', ackFile];
      assertStateInTemp(root, argv, env.deps);
      const code = await runCli(argv, env.deps);
      assert.equal(code, EXIT.OK, `${c.label}: receive should exit OK`);

      const saved = await readProjFile(env.stateDir, projectId);
      const savedH = saved.handoffs.find((x) => x.handoffId === handoffId);
      assert.equal(savedH.state, 'DISCARDED', `${c.label}: handoff must be DISCARDED`);
      assert.equal(savedH.reason, 'SEAT_CHANGED', `${c.label}: handoff reason must be SEAT_CHANGED`);
      assert.equal(savedH.started, true, `${c.label}: started metadata must be preserved`);
      assert.equal(savedH.to, succId, `${c.label}: to metadata must be preserved`);
      assert.equal(
        saved.slots.some((s) => (s.events ?? []).some((e) => e.typ === 'HANDOFF_DATA')),
        false,
        `${c.label}: must not create HANDOFF_DATA event`,
      );
      assert.equal(env.calls.length, 0, `${c.label}: must not send HANDOFF_DATA REST call`);
    }
  });
});

test('2. team release on ACTIVE seat with open handoff -> DISCARDED/SEAT_CHANGED + ended HANDOFF & HANDOFF_DATA events before RELEASE send', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async ({ root, mainHome }) => {
    const projectId = uid(30);
    const mainId = uid(31);
    const roleA = hexUid('aaaa0001', 32);
    const roleB = hexUid('bbbb0002', 33);
    const fromA = uid(34);
    const fromB = uid(35);
    const succA = uid(36);
    const succB = uid(37);
    const handoffA = uid(38);
    const handoffB = uid(39);
    const offerEvA = uid(40);
    const dataEvA = uid(41);
    const offerEvB = uid(42);

    const proj = makeBaseProject({
      projectId,
      mainId,
      slots: [
        {
          roleId: roleA,
          name: 'Alpha',
          sessionId: fromA,
          hostComputerId: COMP_SEAT,
          state: 'ACTIVE',
          events: [
            makeSlotEv({
              typ: 'HANDOFF', eventId: offerEvA, projectId, mainId, roleId: roleA,
              targetId: succA, seatName: 'Alpha', handoffId: handoffA, text: `handoff=${handoffA} seq=1`,
            }),
            makeSlotEv({
              typ: 'HANDOFF_DATA', eventId: dataEvA, projectId, mainId, roleId: roleA,
              targetId: succA, seatName: 'Alpha', handoffId: handoffA, text: `handoff=${handoffA} seq=1\n\n{}`,
            }),
          ],
        },
        {
          roleId: roleB,
          name: 'Beta',
          sessionId: fromB,
          hostComputerId: COMP_SEAT,
          state: 'ACTIVE',
          events: [
            makeSlotEv({
              typ: 'HANDOFF', eventId: offerEvB, projectId, mainId, roleId: roleB,
              targetId: succB, seatName: 'Beta', handoffId: handoffB, text: `handoff=${handoffB} seq=1`,
            }),
          ],
        },
      ],
      handoffs: [
        makeHandoff({ handoffId: handoffA, roleId: roleA, from: fromA, to: succA, state: 'RECORD', started: true }),
        makeHandoff({ handoffId: handoffB, roleId: roleB, from: fromB, to: succB, state: 'OFFER', started: true }),
      ],
    });

    const env = makeEnv(mainHome, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        [`POST ${msgsPath(fromA)}`]: { status: 200, json: { ok: true } },
      },
      clock: { t: T0 + 3 * MIN },
    });
    await seedStateDir(env.stateDir, proj);

    const argv = ['team', 'release', 'Alpha'];
    assertStateInTemp(root, argv, env.deps);
    const code = await runCli(argv, env.deps);
    assert.equal(code, EXIT.OK, `team release should exit OK (err=${JSON.stringify(env.err)})`);

    // First write under project lock (before RELEASE REST send) must already cancel the handoff and its events.
    assert.equal(env.projWrites.length >= 1, true, 'expected at least one project write');
    const firstSnap = env.projWrites[0].snap;
    const firstHA = firstSnap.handoffs.find((x) => x.handoffId === handoffA);
    assert.equal(firstHA.state, 'DISCARDED', 'first write must mark handoff DISCARDED');
    assert.equal(firstHA.reason, 'SEAT_CHANGED', 'first write must set reason SEAT_CHANGED');
    const firstSeatA = firstSnap.slots.find((s) => s.roleId === roleA);
    assert.equal(
      firstSeatA.events.find((e) => e.eventId === offerEvA).endState,
      'FAILED(RELEASED)',
      'first write must end open HANDOFF event',
    );
    assert.equal(
      firstSeatA.events.find((e) => e.eventId === dataEvA).endState,
      'FAILED(RELEASED)',
      'first write must end open HANDOFF_DATA event',
    );

    // Final persisted state checks.
    const saved = await readProjFile(env.stateDir, projectId);
    const savedHA = saved.handoffs.find((x) => x.handoffId === handoffA);
    const savedHB = saved.handoffs.find((x) => x.handoffId === handoffB);
    assert.equal(savedHA.state, 'DISCARDED');
    assert.equal(savedHA.reason, 'SEAT_CHANGED');
    assert.equal(savedHA.started, true, 'started metadata must be preserved');
    assert.equal(savedHA.to, succA, 'to metadata must be preserved');
    assert.equal(
      listHandoffEntries(saved, T0 + 3 * MIN).some((x) => x.handoffId === handoffA),
      true,
      'listHandoffEntries must still surface started discarded successor after team release',
    );

    const savedSeatA = saved.slots.find((s) => s.roleId === roleA);
    assert.equal(savedSeatA.state, 'RELEASING');
    for (const evId of [offerEvA, dataEvA]) {
      const ev = savedSeatA.events.find((e) => e.eventId === evId);
      assert.equal(ev.state, 'DONE');
      assert.equal(ev.endState, 'FAILED(RELEASED)');
    }
    assert.equal(savedSeatA.events.some((e) => e.typ === 'RELEASE'), true, 'RELEASE event must be queued');

    // Other seat's open handoff and event must remain untouched.
    assert.equal(savedHB.state, 'OFFER', 'unrelated seat handoff must stay open');
    const savedSeatB = saved.slots.find((s) => s.roleId === roleB);
    assert.equal(savedSeatB.events.find((e) => e.eventId === offerEvB).endState, null);
  });
});

test('3a. inspectClosingWork, processClosingWork, and processClosingCompletion cancel open handoffs and preserve SWITCHED archive finalization', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async ({ root, mainHome }) => {
    const projectId = uid(50);
    const mainId = uid(51);
    const roleA = uid(52);
    const roleB = uid(53);
    const fromA = uid(54);
    const fromB = uid(55);
    const succA = uid(56);
    const succB = uid(57);
    const handoffOpen = uid(58);
    const handoffSwitched = uid(59);
    const offerEvA = uid(60);
    const dataEvA = uid(61);
    const entEvB = uid(62);

    const proj = makeBaseProject({
      projectId,
      mainId,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
      slots: [
        {
          roleId: roleA,
          name: 'Alpha',
          sessionId: fromA,
          hostComputerId: COMP_SEAT,
          state: 'ACTIVE',
          events: [
            makeSlotEv({
              typ: 'HANDOFF', eventId: offerEvA, projectId, mainId, roleId: roleA,
              targetId: succA, seatName: 'Alpha', handoffId: handoffOpen, text: `handoff=${handoffOpen} seq=1`,
            }),
            makeSlotEv({
              typ: 'HANDOFF_DATA', eventId: dataEvA, projectId, mainId, roleId: roleA,
              targetId: succA, seatName: 'Alpha', handoffId: handoffOpen, text: `handoff=${handoffOpen} seq=1\n\n{}`,
            }),
          ],
        },
        {
          roleId: roleB,
          name: 'Beta',
          sessionId: succB,
          hostComputerId: COMP_SEAT,
          state: 'RELEASED',
          events: [
            makeSlotEv({
              typ: 'PREDECESSOR_RELEASE', eventId: entEvB, projectId, mainId, roleId: roleB,
              targetId: fromB, seatName: 'Beta', handoffId: handoffSwitched, text: 'release',
              endState: 'CONFIRMED',
            }),
          ],
        },
      ],
      handoffs: [
        makeHandoff({ handoffId: handoffOpen, roleId: roleA, from: fromA, to: succA, state: 'RECORD', started: true }),
        makeHandoff({
          handoffId: handoffSwitched, roleId: roleB, from: fromB, to: succB, state: 'SWITCHED',
          started: true, predecessorRelease: entEvB,
        }),
      ],
    });

    const env = makeEnv(mainHome, {
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        [`POST ${msgsPath(fromA)}`]: { status: 200, json: { ok: true } },
      },
      clock: { t: T0 + 5 * MIN },
    });
    await seedStateDir(env.stateDir, proj);

    const rest = createRest({ fetch: env.deps.fetch, env: env.deps.env });
    const ctx = { argv: ['tick'], dir: env.stateDir, deps: env.deps, rest };
    assertStateInTemp(root, ctx.argv, env.deps);

    const plan = await inspectClosingWork(ctx);
    assert.equal(plan.needsPrep, true);

    await processClosingWork(ctx);
    const afterWork = await readProjFile(env.stateDir, projectId);
    const hOpenAfterWork = afterWork.handoffs.find((x) => x.handoffId === handoffOpen);
    assert.equal(hOpenAfterWork.state, 'DISCARDED');
    assert.equal(hOpenAfterWork.reason, 'CLOSING');
    assert.equal(hOpenAfterWork.started, true);
    assert.equal(hOpenAfterWork.to, succA);

    const seatAAfterWork = afterWork.slots.find((s) => s.roleId === roleA);
    assert.equal(seatAAfterWork.events.find((e) => e.eventId === offerEvA).endState, 'FAILED(CLOSING)');
    assert.equal(seatAAfterWork.events.find((e) => e.eventId === dataEvA).endState, 'FAILED(CLOSING)');
    assert.equal(seatAAfterWork.state, 'RELEASING');
    const relEv = seatAAfterWork.events.find((e) => e.typ === 'RELEASE');
    assert.ok(relEv, 'RELEASE event must be queued and sent');

    // Deliver ACK for RELEASE so seat transitions to RELEASED, then complete closing.
    const relAckFile = path.join(root, 'rel-ack.txt');
    await fsp.writeFile(relAckFile, buildReply({ typ: 'ACK', ref: relEv.eventId, from: fromA, target: mainId }), 'utf8');
    assert.equal(await runCli(['receive', '--file', relAckFile], env.deps), EXIT.OK);

    await processClosingCompletion(ctx);
    const closed = await readProjFile(env.stateDir, projectId);
    assert.equal(closed.status, 'CLOSED');
    const openStates = new Set(['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']);
    assert.equal(closed.handoffs.filter((h) => openStates.has(h.state)).length, 0, '0 open handoffs when CLOSED');

    const switchedH = closed.handoffs.find((x) => x.handoffId === handoffSwitched);
    assert.equal(switchedH.state, 'SWITCHED');
    assert.equal(switchedH.archive?.status, 'UNCHECKABLE', 'SWITCHED archival finalization rules must remain intact');

    assert.equal(
      listHandoffEntries(closed, T0 + 5 * MIN).some((x) => x.handoffId === handoffOpen),
      true,
      'listHandoffEntries must still surface started discarded successor after closing',
    );
  });
});

test('3b. closing project with already-RELEASED seats and open handoffs: inspectClosingWork detects it, and direct processClosingCompletion guarantees 0 open handoffs', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async ({ root, mainHome }) => {
    const projectId = uid(70);
    const mainId = uid(71);
    const roleId = uid(72);
    const fromId = uid(73);
    const succ1 = uid(74);
    const succ2 = uid(75);
    const h1 = uid(76);
    const h2 = uid(77);
    const ev1 = uid(78);

    const makeProj = () => makeBaseProject({
      projectId,
      mainId,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
      slots: [{
        roleId,
        name: 'Builder',
        sessionId: fromId,
        hostComputerId: COMP_SEAT,
        state: 'RELEASED',
        events: [
          makeSlotEv({
            typ: 'HANDOFF', eventId: ev1, projectId, mainId, roleId,
            targetId: succ1, seatName: 'Builder', handoffId: h1, text: `handoff=${h1} seq=1`,
          }),
        ],
      }],
      handoffs: [
        makeHandoff({ handoffId: h1, roleId, seq: 1, from: fromId, to: succ1, state: 'OFFER', started: true }),
        makeHandoff({ handoffId: h2, roleId, seq: 2, from: fromId, to: succ2, state: 'STARTING', started: true }),
      ],
    });

    // Subcase A: inspectClosingWork + processClosingWork when no seat is ACTIVE/MODEL/MODEL_FAILED.
    const homeA = path.join(mainHome, 'sub-a');
    await fsp.mkdir(homeA, { recursive: true });
    const envA = makeEnv(homeA, { clock: { t: T0 + 4 * MIN } });
    await seedStateDir(envA.stateDir, makeProj());
    const restA = createRest({ fetch: envA.deps.fetch, env: envA.deps.env });
    const ctxA = { argv: ['tick'], dir: envA.stateDir, deps: envA.deps, rest: restA };
    assertStateInTemp(root, ctxA.argv, envA.deps);

    const planA = await inspectClosingWork(ctxA);
    assert.equal(planA.needsPrep, true, 'inspectClosingWork must flag needsPrep for open handoffs even when seats are RELEASED');
    await processClosingWork(ctxA);
    const afterWorkA = await readProjFile(envA.stateDir, projectId);
    for (const hid of [h1, h2]) {
      const hh = afterWorkA.handoffs.find((x) => x.handoffId === hid);
      assert.equal(hh.state, 'DISCARDED');
      assert.equal(hh.reason, 'CLOSING');
      assert.equal(hh.started, true);
    }
    assert.equal(afterWorkA.slots[0].events[0].endState, 'FAILED(CLOSING)');

    // Subcase B: direct processClosingCompletion without processClosingWork still guarantees 0 open handoffs.
    const homeB = path.join(mainHome, 'sub-b');
    await fsp.mkdir(homeB, { recursive: true });
    const envB = makeEnv(homeB, { clock: { t: T0 + 4 * MIN } });
    await seedStateDir(envB.stateDir, makeProj());
    const ctxB = { argv: ['tick'], dir: envB.stateDir, deps: envB.deps };
    assertStateInTemp(root, ctxB.argv, envB.deps);

    await processClosingCompletion(ctxB);
    const closedB = await readProjFile(envB.stateDir, projectId);
    assert.equal(closedB.status, 'CLOSED');
    const openStates = new Set(['STARTING', 'UNCLEAR', 'MODEL', 'OFFER', 'RECORD']);
    assert.equal(closedB.handoffs.filter((h) => openStates.has(h.state)).length, 0, 'direct completion must leave 0 open handoffs');
    assert.equal(closedB.handoffs.find((x) => x.handoffId === h1).reason, 'CLOSING');
    assert.equal(closedB.handoffs.find((x) => x.handoffId === h2).reason, 'CLOSING');
    assert.equal(closedB.handoffs.find((x) => x.handoffId === h1).to, succ1);
    assert.equal(closedB.slots[0].events[0].endState, 'FAILED(CLOSING)');
  });
});

test('4. macOS and Windows path fixtures: inspectClosingWork & virtual-FS cancellation parity', { timeout: CASE_MS }, async () => {
  const projectId = uid(80);
  const mainId = uid(81);
  const roleId = uid(82);
  const fromId = uid(83);
  const succId = uid(84);
  const handoffId = uid(85);
  const offerEvId = uid(86);

  const fixtures = [
    { platform: 'darwin', home: '/Users/alice/work home' },
    { platform: 'win32', home: 'C:\\Users\\alice\\work home' },
  ];

  for (const fx of fixtures) {
    const pm = pathMod(fx.platform);
    const { vfs, seedJson, readJson } = makeVirtualFs(fx.platform);
    const stateDir = pm.join(fx.home, STATE_DIR_NAME);
    const projFile = pm.join(stateDir, 'projects', `${projectId}.json`);
    const offerEv = makeSlotEv({
      typ: 'HANDOFF', eventId: offerEvId, projectId, mainId, roleId,
      targetId: succId, seatName: 'Builder', handoffId, text: `handoff=${handoffId} seq=1`,
    });
    const proj = makeBaseProject({
      projectId,
      mainId,
      closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
      slots: [{
        roleId,
        name: 'Builder',
        sessionId: fromId,
        hostComputerId: COMP_SEAT,
        state: 'RELEASED',
        events: [offerEv],
      }],
      handoffs: [
        makeHandoff({ handoffId, roleId, from: fromId, to: succId, state: 'OFFER', started: true }),
      ],
    });
    seedJson(pm.join(stateDir, 'format.json'), {
      formatVersion: FORMAT_VERSION,
      stateDirId: uid(9001),
      ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
    });
    seedJson(pm.join(stateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });
    seedJson(projFile, proj);

    const deps = {
      os: { userInfo: () => ({ homedir: fx.home, username: 'alice' }), homedir: () => fx.home },
      fs: vfs,
      platform: fx.platform,
      env: { FACTORY_API_KEY: FAKE_KEY },
      now: () => new Date(T0 + 5 * MIN),
      randomUUID: () => uid(888),
      out: () => {},
      err: () => {},
    };
    assert.equal(resolveStateDir([], deps), stateDir, `${fx.platform}: stateDir resolution`);

    const ctx = { argv: ['tick'], dir: stateDir, deps };
    const plan = await inspectClosingWork(ctx);
    assert.equal(plan.needsPrep, true, `${fx.platform}: inspectClosingWork must detect open handoff`);
    assert.equal(plan.needsComplete, true, `${fx.platform}: inspectClosingWork must see completion ready`);

    // Read-only seat-release preflight also handles paths purely as data on both macOS and Windows fixtures.
    const { vfs: prepVfs, seedJson: prepSeedJson } = makeVirtualFs(fx.platform);
    const prepStateDir = pm.join(fx.home, STATE_DIR_NAME);
    const prepRoleId = hexUid('cccc0003', 87);
    const prepProj = makeBaseProject({
      projectId: uid(88),
      mainId,
      slots: [{
        roleId: prepRoleId,
        name: 'Alpha',
        sessionId: fromId,
        hostComputerId: COMP_SEAT,
        state: 'ACTIVE',
        events: [makeSlotEv({
          typ: 'HANDOFF', eventId: offerEvId, projectId: uid(88), mainId, roleId: prepRoleId,
          targetId: succId, seatName: 'Alpha', handoffId, text: `handoff=${handoffId} seq=1`,
        })],
      }],
      handoffs: [
        makeHandoff({ handoffId, roleId: prepRoleId, from: fromId, to: succId, state: 'OFFER', started: true }),
      ],
    });
    prepSeedJson(pm.join(prepStateDir, 'format.json'), {
      formatVersion: FORMAT_VERSION,
      stateDirId: uid(9002),
      ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
    });
    prepSeedJson(pm.join(prepStateDir, 'config.json'), {
      formatVersion: FORMAT_VERSION,
      hostComputerId: COMP_MAIN,
    });
    prepSeedJson(pm.join(prepStateDir, 'projects', `${uid(88)}.json`), prepProj);
    const prepDeps = { ...deps, fs: prepVfs, env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_SESSION_ID: mainId } };
    const prepRest = createRest({ fetch: makeFakeFetch().fetch, env: prepDeps.env });
    const prepared = await teamManageCommand(
      { dir: prepStateDir, cmd: 'team release', opts: { seat: 'Alpha' }, rest: prepRest, deps: prepDeps },
      { ownId: mainId, key: FAKE_KEY, dry: true },
    );
    assert.equal(prepared.seat.roleId, prepRoleId, `${fx.platform}: prepareTeamManage resolves ACTIVE seat with open handoff`);

    // Locked state mutations in state.mjs (tryOsLock) invoke native OS lock primitives that cannot be mocked
    // across platforms (process.getuid() on darwin and Windows named pipes \\.\pipe\... on win32), so locked
    // mutation seams run on the matching native OS; CI runs both macos-latest and windows-latest to cover both fixtures.
    if (fx.platform === process.platform) {
      // (a) Closing mutation: processClosingWork + processClosingCompletion
      await processClosingWork(ctx);
      await processClosingCompletion(ctx);
      const saved = readJson(projFile);
      assert.equal(saved.status, 'CLOSED', `${fx.platform}: project must close`);
      const h = saved.handoffs.find((x) => x.handoffId === handoffId);
      assert.equal(h.state, 'DISCARDED', `${fx.platform}: handoff must be DISCARDED`);
      assert.equal(h.reason, 'CLOSING', `${fx.platform}: handoff reason must be CLOSING`);
      assert.equal(h.started, true, `${fx.platform}: started preserved`);
      assert.equal(h.to, succId, `${fx.platform}: to preserved`);
      assert.equal(saved.slots[0].events[0].endState, 'FAILED(CLOSING)', `${fx.platform}: event ended`);

      const seedVirtualProj = (vObj, projObj) => {
        vObj.seedJson(pm.join(stateDir, 'format.json'), {
          formatVersion: FORMAT_VERSION,
          stateDirId: uid(9003),
          ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
        });
        vObj.seedJson(pm.join(stateDir, 'config.json'), {
          formatVersion: FORMAT_VERSION,
          hostComputerId: COMP_MAIN,
        });
        vObj.seedJson(pm.join(stateDir, 'projects', `${projObj.projectId}.json`), projObj);
      };

      // (b) ACK rejection on closing project -> DISCARDED/CLOSING, no HANDOFF_DATA, 0 REST calls
      {
        const vAck = makeVirtualFs(fx.platform);
        const ackFetch = makeFakeFetch({ '*': { status: 200, json: { ok: true } } });
        const ackProj = makeBaseProject({
          projectId,
          mainId,
          closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() },
          slots: [{
            roleId,
            name: 'Builder',
            sessionId: fromId,
            hostComputerId: COMP_SEAT,
            state: 'ACTIVE',
            events: [makeSlotEv({
              typ: 'HANDOFF', eventId: offerEvId, projectId, mainId, roleId,
              targetId: succId, seatName: 'Builder', handoffId, text: `handoff=${handoffId} seq=1`,
            })],
          }],
          handoffs: [makeHandoff({ handoffId, roleId, from: fromId, to: succId, state: 'OFFER', started: true })],
        });
        seedVirtualProj(vAck, ackProj);
        const ackPath = pm.join(fx.home, 'ack-closing.txt');
        vAck.seedText(ackPath, buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId }));
        const ackDeps = {
          ...deps,
          fs: vAck.vfs,
          env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_SESSION_ID: mainId },
          fetch: ackFetch.fetch,
        };
        assert.equal(await runCli(['receive', '--file', ackPath], ackDeps), EXIT.OK, `${fx.platform}: closing ACK receive exit OK`);
        const afterAck = vAck.readJson(projFile);
        const hAck = afterAck.handoffs.find((x) => x.handoffId === handoffId);
        assert.equal(hAck.state, 'DISCARDED', `${fx.platform}: closing ACK must discard handoff`);
        assert.equal(hAck.reason, 'CLOSING', `${fx.platform}: closing ACK reason must be CLOSING`);
        assert.equal(hAck.started, true, `${fx.platform}: closing ACK preserves started`);
        assert.equal(hAck.to, succId, `${fx.platform}: closing ACK preserves to`);
        assert.equal(afterAck.slots[0].events.some((e) => e.typ === 'HANDOFF_DATA'), false, `${fx.platform}: closing ACK creates no HANDOFF_DATA`);
        assert.equal(ackFetch.calls.length, 0, `${fx.platform}: closing ACK makes 0 REST calls`);
      }

      // (c) ACK rejection on non-ACTIVE seat -> DISCARDED/SEAT_CHANGED, no HANDOFF_DATA, 0 REST calls
      {
        const vSeat = makeVirtualFs(fx.platform);
        const seatFetch = makeFakeFetch({ '*': { status: 200, json: { ok: true } } });
        const seatProj = makeBaseProject({
          projectId,
          mainId,
          slots: [{
            roleId,
            name: 'Builder',
            sessionId: fromId,
            hostComputerId: COMP_SEAT,
            state: 'RELEASING',
            events: [makeSlotEv({
              typ: 'HANDOFF', eventId: offerEvId, projectId, mainId, roleId,
              targetId: succId, seatName: 'Builder', handoffId, text: `handoff=${handoffId} seq=1`,
            })],
          }],
          handoffs: [makeHandoff({ handoffId, roleId, from: fromId, to: succId, state: 'OFFER', started: true })],
        });
        seedVirtualProj(vSeat, seatProj);
        const ackPath = pm.join(fx.home, 'ack-seat.txt');
        vSeat.seedText(ackPath, buildReply({ typ: 'ACK', ref: offerEvId, from: succId, target: mainId }));
        const seatDeps = {
          ...deps,
          fs: vSeat.vfs,
          env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_SESSION_ID: mainId },
          fetch: seatFetch.fetch,
        };
        assert.equal(await runCli(['receive', '--file', ackPath], seatDeps), EXIT.OK, `${fx.platform}: non-ACTIVE ACK receive exit OK`);
        const afterSeat = vSeat.readJson(projFile);
        const hSeat = afterSeat.handoffs.find((x) => x.handoffId === handoffId);
        assert.equal(hSeat.state, 'DISCARDED', `${fx.platform}: non-ACTIVE ACK must discard handoff`);
        assert.equal(hSeat.reason, 'SEAT_CHANGED', `${fx.platform}: non-ACTIVE ACK reason must be SEAT_CHANGED`);
        assert.equal(hSeat.started, true, `${fx.platform}: non-ACTIVE ACK preserves started`);
        assert.equal(hSeat.to, succId, `${fx.platform}: non-ACTIVE ACK preserves to`);
        assert.equal(afterSeat.slots[0].events.some((e) => e.typ === 'HANDOFF_DATA'), false, `${fx.platform}: non-ACTIVE ACK creates no HANDOFF_DATA`);
        assert.equal(seatFetch.calls.length, 0, `${fx.platform}: non-ACTIVE ACK makes 0 REST calls`);
      }

      // (d) Seat release on ACTIVE seat with open handoff -> DISCARDED/SEAT_CHANGED + ended HANDOFF/HANDOFF_DATA
      {
        const vRel = makeVirtualFs(fx.platform);
        const relFetch = makeFakeFetch({ [`POST ${msgsPath(fromId)}`]: { status: 200, json: { ok: true } } });
        const dataEvId = uid(89);
        const relProj = makeBaseProject({
          projectId,
          mainId,
          slots: [{
            roleId: prepRoleId,
            name: 'Alpha',
            sessionId: fromId,
            hostComputerId: COMP_SEAT,
            state: 'ACTIVE',
            events: [
              makeSlotEv({
                typ: 'HANDOFF', eventId: offerEvId, projectId, mainId, roleId: prepRoleId,
                targetId: succId, seatName: 'Alpha', handoffId, text: `handoff=${handoffId} seq=1`,
              }),
              makeSlotEv({
                typ: 'HANDOFF_DATA', eventId: dataEvId, projectId, mainId, roleId: prepRoleId,
                targetId: succId, seatName: 'Alpha', handoffId, text: `handoff=${handoffId} seq=1\n\n{}`,
              }),
            ],
          }],
          handoffs: [makeHandoff({ handoffId, roleId: prepRoleId, from: fromId, to: succId, state: 'RECORD', started: true })],
        });
        seedVirtualProj(vRel, relProj);
        let relSeq = 890;
        const relDeps = {
          ...deps,
          fs: vRel.vfs,
          env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_SESSION_ID: mainId },
          fetch: relFetch.fetch,
          randomUUID: () => uid(++relSeq),
        };
        assert.equal(await runCli(['team', 'release', 'Alpha'], relDeps), EXIT.OK, `${fx.platform}: team release exit OK`);
        const afterRel = vRel.readJson(projFile);
        const hRel = afterRel.handoffs.find((x) => x.handoffId === handoffId);
        assert.equal(hRel.state, 'DISCARDED', `${fx.platform}: team release must discard handoff`);
        assert.equal(hRel.reason, 'SEAT_CHANGED', `${fx.platform}: team release reason must be SEAT_CHANGED`);
        assert.equal(hRel.started, true, `${fx.platform}: team release preserves started`);
        assert.equal(hRel.to, succId, `${fx.platform}: team release preserves to`);
        const relSeat = afterRel.slots.find((s) => s.roleId === prepRoleId);
        assert.equal(relSeat.state, 'RELEASING', `${fx.platform}: team release transitions seat to RELEASING`);
        assert.equal(relSeat.events.find((e) => e.eventId === offerEvId).endState, 'FAILED(RELEASED)', `${fx.platform}: team release ends HANDOFF`);
        assert.equal(relSeat.events.find((e) => e.eventId === dataEvId).endState, 'FAILED(RELEASED)', `${fx.platform}: team release ends HANDOFF_DATA`);
        assert.equal(relSeat.events.some((e) => e.typ === 'RELEASE'), true, `${fx.platform}: team release queues RELEASE`);
      }
    }
  }
});

test('5. wsr project close guarantees no open handoff survives when CLOSED while preserving SWITCHED archive finalization', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async ({ root, mainHome }) => {
    const projectId = uid(90);
    const mainId = uid(91);
    const roleA = uid(92);
    const roleB = uid(93);
    const fromA = uid(94);
    const fromB = uid(95);
    const succA = uid(96);
    const succB = uid(97);
    const hOpen = uid(98);
    const hSwitched = uid(99);
    const entEvB = uid(100);
    const offerEvA = uid(101);
    const dataEvA = uid(102);

    const proj = makeBaseProject({
      projectId,
      mainId,
      slots: [
        {
          roleId: roleA,
          name: 'Alpha',
          sessionId: fromA,
          hostComputerId: COMP_SEAT,
          state: 'RELEASED',
          events: [
            makeSlotEv({
              typ: 'HANDOFF', eventId: offerEvA, projectId, mainId, roleId: roleA,
              targetId: succA, seatName: 'Alpha', handoffId: hOpen, text: `handoff=${hOpen} seq=1`,
            }),
            makeSlotEv({
              typ: 'HANDOFF_DATA', eventId: dataEvA, projectId, mainId, roleId: roleA,
              targetId: succA, seatName: 'Alpha', handoffId: hOpen, text: `handoff=${hOpen} seq=1\n\n{}`,
            }),
          ],
        },
        {
          roleId: roleB,
          name: 'Beta',
          sessionId: succB,
          hostComputerId: COMP_SEAT,
          state: 'RELEASED',
          events: [
            makeSlotEv({
              typ: 'PREDECESSOR_RELEASE', eventId: entEvB, projectId, mainId, roleId: roleB,
              targetId: fromB, seatName: 'Beta', handoffId: hSwitched, text: 'release',
              endState: 'FAILED(DEADLINE)',
            }),
          ],
        },
      ],
      handoffs: [
        makeHandoff({ handoffId: hOpen, roleId: roleA, from: fromA, to: succA, state: 'OFFER', started: true }),
        makeHandoff({
          handoffId: hSwitched, roleId: roleB, from: fromB, to: succB, state: 'SWITCHED',
          started: true, predecessorRelease: entEvB,
        }),
      ],
    });

    const env = makeEnv(mainHome, {
      env: { FACTORY_SESSION_ID: mainId },
      clock: { t: T0 + 6 * MIN },
    });
    await seedStateDir(env.stateDir, proj);

    const argv = ['project', 'close'];
    assertStateInTemp(root, argv, env.deps);
    const code = await runCli(argv, env.deps);
    assert.equal(code, EXIT.OK, `project close should exit OK (err=${JSON.stringify(env.err)})`);

    const closed = await readProjFile(env.stateDir, projectId);
    assert.equal(closed.status, 'CLOSED');
    const savedOpen = closed.handoffs.find((x) => x.handoffId === hOpen);
    assert.equal(savedOpen.state, 'DISCARDED');
    assert.equal(savedOpen.reason, 'CLOSING');
    assert.equal(savedOpen.started, true);
    assert.equal(savedOpen.to, succA);
    const savedSeatA = closed.slots.find((s) => s.roleId === roleA);
    for (const evId of [offerEvA, dataEvA]) {
      const ev = savedSeatA.events.find((e) => e.eventId === evId);
      assert.equal(ev.state, 'DONE');
      assert.equal(ev.endState, 'FAILED(CLOSING)');
    }
    const savedSwitched = closed.handoffs.find((x) => x.handoffId === hSwitched);
    assert.equal(savedSwitched.state, 'SWITCHED');
    assert.equal(savedSwitched.archive?.status, 'NOT_RELEASED');
  });
});

test('6. stale runHandoffNew after handoff moved to SWITCHED throws HANDOFF_CONTINUED and does not overwrite with DISCARDED', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async ({ root, mainHome }) => {
    const projectId = uid(110);
    const mainId = uid(111);
    const roleId = hexUid('dddd0004', 112);
    const fromId = uid(113);
    const succId = uid(114);
    const handoffId = uid(115);
    const requestEvId = uid(116);
    const model = 'model-orch';

    const cases = [
      { label: 'switched-seat', markClosing: false },
      { label: 'switched-and-closing', markClosing: true },
    ];

    for (const c of cases) {
      const home = path.join(mainHome, c.label);
      await fsp.mkdir(home, { recursive: true });
      const proj = makeBaseProject({
        projectId,
        mainId,
        slots: [{
          roleId,
          name: 'Alpha',
          sessionId: fromId,
          hostComputerId: COMP_SEAT,
          models: { orchestrator: model, agent: null },
          state: 'ACTIVE',
          request: {
            passcode: 'kw1234',
            from: fromId,
            eventId: requestEvId,
            at: new Date(T0).toISOString(),
            beforeStart: [],
            openAtStart: [],
          },
          events: [],
        }],
        handoffs: [{
          ...makeHandoff({ handoffId, roleId, from: fromId, to: succId, state: 'MODEL', started: true }),
          attempt: 1,
          model,
          startHost: COMP_SEAT,
        }],
      });

      const stateDir = pathMod(process.platform).join(home, STATE_DIR_NAME);
      const projPath = path.join(stateDir, 'projects', `${projectId}.json`);
      let mutated = false;
      let checkEvId = null;

      const env = makeEnv(home, {
        env: { FACTORY_SESSION_ID: mainId },
        clock: { t: T0 + 2 * MIN },
        routes: {
          [`PATCH /api/v0/sessions/${succId}`]: { status: 200, json: { ok: true } },
          [`POST ${msgsPath(succId)}`]: (rec) => {
            const hdr = String(rec.body?.text ?? '').split('\n')[0];
            const m = /\be=([^\s\]]+)/.exec(hdr);
            if (m) checkEvId = m[1];
            return { status: 200, json: { ok: true } };
          },
          [`GET ${msgsPath(succId)}?limit=50`]: async () => {
            if (!mutated) {
              mutated = true;
              const disk = JSON.parse(await fsp.readFile(projPath, 'utf8'));
              disk.handoffs[0] = {
                ...disk.handoffs[0],
                state: 'SWITCHED',
                reason: null,
                switchedAt: new Date(T0 + 3 * MIN).toISOString(),
              };
              disk.slots[0] = {
                ...disk.slots[0],
                sessionId: succId,
                predecessors: [fromId],
              };
              if (c.markClosing) {
                disk.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0 + 3 * MIN).toISOString() };
              }
              await fsp.writeFile(projPath, JSON.stringify(disk));
            }
            return {
              status: 200,
              json: {
                messages: checkEvId
                  ? [{ role: 'assistant', text: `CHECK_OK ref=${checkEvId} model=${model}` }]
                  : [],
              },
            };
          },
        },
      });
      await seedStateDir(env.stateDir, proj);
      assertStateInTemp(root, ['handoff', 'new', 'Alpha'], env.deps);

      const rest = createRest({ fetch: env.deps.fetch, env: env.deps.env });
      const ctx = {
        argv: ['handoff', 'new', 'Alpha', '--replace'],
        dir: env.stateDir,
        opts: { seat: 'Alpha', passcode: 'kw1234', replace: true, file: path.join(root, 'rec.json') },
        model,
        rest,
        deps: env.deps,
        handoff: { proj, seat: proj.slots[0] },
        handoffRecord: {
          task: 'a',
          status: 's',
          work_state_ref: 'ref',
          evidence_ref: 'proof',
          next_step: 'next',
        },
      };

      await assert.rejects(
        async () => (await handoffNewCommand(ctx, { ownId: mainId, model, handoffRecord: ctx.handoffRecord, key: FAKE_KEY })).commit(),
        (err) => err?.code === 'HANDOFF_CONTINUED',
        `${c.label}: stale handoffNewCommand must fail with HANDOFF_CONTINUED`,
      );
      assert.equal(mutated, true, `${c.label}: SWITCHED mutation hook must have fired`);

      const saved = await readProjFile(env.stateDir, projectId);
      const savedH = saved.handoffs.find((x) => x.handoffId === handoffId);
      assert.equal(savedH.state, 'SWITCHED', `${c.label}: SWITCHED handoff must not be overwritten with DISCARDED`);
      assert.equal(savedH.reason, null, `${c.label}: SWITCHED handoff reason must remain null`);
      assert.equal(saved.slots[0].sessionId, succId, `${c.label}: switched seat sessionId must remain intact`);
    }
  });
});

test('7. rejected HANDOFF_OK with open HANDOFF_DATA in main and seat paths -> after project ends and >60 simulated minutes pass, wsr status does not exit 4 (UNVERIFIABLE)', { timeout: CASE_MS }, async (t) => {
  const cases = [
    {
      label: 'main CLOSING (project closing -> completed)',
      kind: 'main',
      reason: 'CLOSING',
      expectedEndState: 'FAILED(CLOSING)',
      status: 'ACTIVE',
      closing: true,
      seatState: 'RELEASED',
      closeMode: 'completeClosing',
    },
    {
      label: 'main CLOSING (project already CLOSED)',
      kind: 'main',
      reason: 'CLOSING',
      expectedEndState: 'FAILED(CLOSING)',
      status: 'CLOSED',
      seatState: 'RELEASED',
      closeMode: 'alreadyClosed',
    },
    {
      label: 'main SEAT_CHANGED (seat in RELEASING -> project close)',
      kind: 'main',
      reason: 'SEAT_CHANGED',
      expectedEndState: 'FAILED(RELEASED)',
      status: 'ACTIVE',
      seatState: 'RELEASING',
      closeMode: 'releaseAndClose',
    },
    {
      label: 'main MAIN_CHANGED (under-lock switch -> project close)',
      kind: 'main',
      reason: 'MAIN_CHANGED',
      expectedEndState: 'FAILED(SWITCHED)',
      status: 'ACTIVE',
      seatState: 'RELEASED',
      viaLockBreakpoint: true,
      closeMode: 'closeAsNewMain',
    },
    {
      label: 'seat CLOSING (project closing -> completed)',
      kind: 'seat',
      reason: 'CLOSING',
      expectedEndState: 'FAILED(CLOSING)',
      status: 'ACTIVE',
      closing: true,
      seatState: 'RELEASED',
      closeMode: 'completeClosing',
    },
    {
      label: 'seat SEAT_CHANGED (seat in RELEASING -> project close)',
      kind: 'seat',
      reason: 'SEAT_CHANGED',
      expectedEndState: 'FAILED(RELEASED)',
      status: 'ACTIVE',
      seatState: 'RELEASING',
      closeMode: 'releaseAndClose',
    },
    {
      label: 'seat SEAT_CHANGED (seat belongs to another session -> project close)',
      kind: 'seat',
      reason: 'SEAT_CHANGED',
      expectedEndState: 'FAILED(RELEASED)',
      status: 'ACTIVE',
      seatState: 'ACTIVE',
      otherSeatSession: true,
      closeMode: 'releaseAndClose',
    },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    await t.test(c.label, { skip: c.viaLockBreakpoint && !OS_LOCK && 'requires an OS lock' }, async () => {
      await withTempWorkspace(async ({ root, mainHome }) => {
        const projectId = uid(200 + i * 10);
        const mainId = uid(201 + i * 10);
        const mainRoleId = uid(202 + i * 10);
        const seatRoleId = uid(203 + i * 10);
        const seatFromId = uid(204 + i * 10);
        const succId = uid(205 + i * 10);
        const handoffId = uid(206 + i * 10);
        const dataEvId = uid(207 + i * 10);
        const okEvId = uid(208 + i * 10);
        const altSessionId = uid(209 + i * 10);

        const isMain = c.kind === 'main';
        const roleId = isMain ? mainRoleId : seatRoleId;
        const fromId = isMain ? mainId : seatFromId;
        const openDataEv = makeSlotEv({
          typ: 'HANDOFF_DATA',
          eventId: dataEvId,
          projectId,
          mainId,
          roleId,
          targetId: succId,
          seatName: isMain ? 'main' : 'Builder',
          handoffId,
          text: `handoff=${handoffId} seq=1\n\n{}`,
          endState: null,
        });
        const handoffEntry = {
          ...makeHandoff({ handoffId, roleId, from: fromId, to: succId, state: 'RECORD', started: true }),
          seq: 1,
          ...(isMain ? { kind: 'main' } : {}),
        };

        const proj = {
          ...makeBaseProject({
            projectId,
            mainId,
            status: c.status,
            ...(c.closing ? { closing: { reason: 'MAIN_ARCHIVED', mainSessionId: mainId, at: new Date(T0).toISOString() } } : {}),
            slots: [{
              roleId: seatRoleId,
              name: 'Builder',
              sessionId: c.otherSeatSession ? altSessionId : seatFromId,
              hostComputerId: COMP_SEAT,
              state: c.seatState,
              events: isMain ? [] : [openDataEv],
            }],
            handoffs: [handoffEntry],
          }),
          main: { roleId: mainRoleId, sessionId: mainId, hostComputerId: COMP_MAIN },
          ...(c.status === 'CLOSED' ? { closedAt: new Date(T0).toISOString() } : {}),
          ...(isMain ? { mainEvents: [openDataEv] } : {}),
        };

        const clock = { t: T0 + 2 * MIN };
        const routes = {
          [`POST ${msgsPath(succId)}`]: { status: 200, json: { ok: true } },
          [`GET ${msgsPath(succId)}`]: { status: 200, json: { messages: [] } },
        };
        const recvEnv = makeEnv(mainHome, {
          routes,
          env: { FACTORY_SESSION_ID: mainId },
          clock,
          uuidStart: 600 + i * 10,
        });
        await seedStateDir(recvEnv.stateDir, proj);

        const okFile = path.join(root, `ok-${i}.txt`);
        await fsp.writeFile(okFile, buildMessage({
          typ: 'HANDOFF_OK',
          eventId: okEvId,
          projectId,
          from: succId,
          target: mainId,
          roleId,
          name: 'Demo Project',
          text: `handoff=${handoffId} seq=1`,
        }).body, 'utf8');

        let recvDeps = recvEnv.deps;
        let lockFired = false;
        if (c.viaLockBreakpoint) {
          const locksPath = path.join(recvEnv.stateDir, 'locks');
          const projPath = path.join(recvEnv.stateDir, 'projects', `${projectId}.json`);
          const baseFs = recvEnv.deps.fs;
          recvDeps = {
            ...recvEnv.deps,
            fs: {
              ...baseFs,
              lstat: async (p, ...rest) => {
                if (!lockFired && normPath(p) === normPath(locksPath)) {
                  lockFired = true;
                  const cur = JSON.parse(await fsp.readFile(projPath, 'utf8'));
                  cur.main.sessionId = altSessionId;
                  cur.main.predecessors = [...(cur.main.predecessors ?? []), mainId];
                  await fsp.writeFile(projPath, JSON.stringify(cur));
                }
                return baseFs.lstat(p, ...rest);
              },
            },
          };
        }

        const recvArgv = ['receive', '--file', okFile];
        assertStateInTemp(root, recvArgv, recvDeps);
        const recvCode = await runCli(recvArgv, recvDeps);
        if (c.viaLockBreakpoint) assert.equal(lockFired, true, `${c.label}: lock breakpoint must fire`);
        assert.equal(recvCode, EXIT.FAIL, `${c.label}: rejected HANDOFF_OK must exit 1`);

        const afterRecv = await readProjFile(recvEnv.stateDir, projectId);
        const hAfterRecv = afterRecv.handoffs.find((x) => x.handoffId === handoffId);
        assert.equal(hAfterRecv.state, 'DISCARDED');
        assert.equal(hAfterRecv.reason, c.reason);

        // End the project if not already CLOSED
        clock.t = T0 + 3 * MIN;
        if (c.closeMode === 'completeClosing') {
          const closeEnv = makeEnv(mainHome, { routes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 700 + i });
          await processClosingCompletion({ argv: ['tick'], dir: closeEnv.stateDir, deps: closeEnv.deps });
        } else if (c.closeMode === 'releaseAndClose' || c.closeMode === 'closeAsNewMain') {
          const projPath = path.join(recvEnv.stateDir, 'projects', `${projectId}.json`);
          const cur = await readProjFile(recvEnv.stateDir, projectId);
          cur.slots[0].state = 'RELEASED';
          await fsp.writeFile(projPath, JSON.stringify(cur));
          const closeOwner = c.closeMode === 'closeAsNewMain' ? altSessionId : mainId;
          const closeEnv = makeEnv(mainHome, { routes, env: { FACTORY_SESSION_ID: closeOwner }, clock, uuidStart: 700 + i });
          assertStateInTemp(root, ['project', 'close'], closeEnv.deps);
          assert.equal(await runCli(['project', 'close'], closeEnv.deps), EXIT.OK, JSON.stringify(closeEnv.err));
        }

        const closedProj = await readProjFile(recvEnv.stateDir, projectId);
        assert.equal(closedProj.status, 'CLOSED', `${c.label}: project must be CLOSED before status check`);

        // Advance >60 simulated minutes past HANDOFF_DATA deadline and run wsr status
        clock.t = T0 + 61 * MIN;
        const statusEnv = makeEnv(mainHome, {
          routes,
          env: { FACTORY_SESSION_ID: c.closeMode === 'closeAsNewMain' ? altSessionId : mainId },
          clock,
          uuidStart: 800 + i,
        });
        assertStateInTemp(root, ['status'], statusEnv.deps);
        const statusCode = await runCli(['status'], statusEnv.deps);
        assert.notEqual(
          statusCode,
          EXIT.UNPROVEN,
          `${c.label}: wsr status >60m after close must not exit 4 (UNVERIFIABLE); out=${JSON.stringify(statusEnv.out)}`,
        );
        assert.equal(statusCode, EXIT.OK, `${c.label}: expected exit 0 from wsr status, got ${statusCode}`);
        assert.equal(
          statusEnv.out.join('\n').includes('UNVERIFIABLE'),
          false,
          `${c.label}: wsr status must not report UNVERIFIABLE: ${statusEnv.out.join('\n')}`,
        );
        assert.equal(statusEnv.calls.length, 0, `${c.label}: wsr status must make 0 REST calls`);

        const finalProj = await readProjFile(recvEnv.stateDir, projectId);
        const finalEv = isMain
          ? finalProj.mainEvents.find((e) => e.eventId === dataEvId)
          : finalProj.slots.find((s) => s.roleId === seatRoleId).events.find((e) => e.eventId === dataEvId);
        assert.equal(finalEv?.state, 'DONE');
        assert.equal(finalEv?.endState, c.expectedEndState);
      });
    });
  }
});
