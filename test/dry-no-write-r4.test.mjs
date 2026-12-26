import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { buildMessage } from '../workstream-router/bin/delivery.mjs';
import { FORMAT_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { DEFAULT_MAIN_RECORD, openMainByHand } from './helpers/main-handoff.mjs';
import { MAY_WRITE_FS_METHODS, isFsWrite } from '../test-helpers/fs-writes.mjs';
import { writeJson } from '../test-helpers/json-files.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';
import { uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 60000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const MIN = 60 * 1000;
const at = (min) => new Date(T0 + min * MIN).toISOString();
const COMP_A = 'comp-dry-r4';
const MODEL_ARGS = ['--model', 'model-orch'];

async function writeState(stateDir, state) {
  await writeJson(path.join(stateDir, 'format.json'), { formatVersion: FORMAT_VERSION, stateDirId: uid(1), codeVersion: '1.0.0' });
  await writeJson(path.join(stateDir, 'config.json'), state.config);
  if (state.project) await writeJson(path.join(stateDir, 'projects', `${state.project.projectId}.json`), state.project);
  for (const [id, rec] of Object.entries(state.sessions)) await writeJson(path.join(stateDir, 'sessions', `${id}.json`), rec);
  for (const [id, rec] of Object.entries(state.outbox)) await writeJson(path.join(stateDir, 'outbox', `${id}.json`), rec);
}

async function snapshotTree(dir) {
  const out = new Map();
  async function walk(cur, rel) {
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch (e) { if (e?.code === 'ENOENT') return; throw e; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const key = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        out.set(`${key}/`, null);
        await walk(full, key);
      } else if (ent.isFile()) out.set(key, await fsp.readFile(full));
    }
  }
  await walk(dir, '');
  return out;
}

function assertTreeIdentical(before, after, label) {
  assert.deepEqual([...after.keys()], [...before.keys()], `${label}: state file set changed`);
  for (const [k, buf] of before.entries()) assert.deepEqual(after.get(k), buf, `${label}: ${k} was modified by --dry`);
}

function makeEnv(home, { routes = {}, env = {}, writeCounter }) {
  const binDir = path.join(home, 'fake-bin');
  const droidBin = path.join(binDir, process.platform === 'win32' ? 'droid.exe' : 'droid');
  const norm = (p) => (process.platform === 'win32' ? path.resolve(String(p)).toLowerCase() : path.resolve(String(p)));
  const droidNorm = norm(droidBin);
  const out = [], err = [];
  let seq = 100;
  const noteWrite = (op, p) => writeCounter.push(`${op}:${String(p)}`);

  const wrappedFs = {
    ...fsp,
    stat: async (p, ...a) => (norm(p) === droidNorm
      ? { isFile: () => true, isDirectory: () => false, mtimeMs: 1700000000000, size: 1234 }
      : fsp.stat(p, ...a)),
    access: async (p, ...a) => (norm(p) === droidNorm ? undefined : fsp.access(p, ...a)),
  };
  for (const op of MAY_WRITE_FS_METHODS) {
    wrappedFs[op] = async (p, ...a) => {
      if (isFsWrite(op, [p, ...a])) noteWrite(op, p);
      return fsp[op](p, ...a);
    };
  }

  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method ?? 'GET').toUpperCase();
    if (method !== 'GET') writeCounter.push(`${method} ${u.pathname}`);
    const raw = JSON.stringify(routes[u.pathname] ?? { ok: true });
    return { ok: true, status: 200, text: async () => raw, json: async () => JSON.parse(raw) };
  };

  const deps = {
    os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: os.tmpdir },
    fs: wrappedFs,
    platform: process.platform,
    env: { FACTORY_API_KEY: 'fk-' + 'dryr4'.repeat(8), PATH: binDir, ...env },
    fetch,
    execFile: async () => ({ stdout: 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n', stderr: '' }),
    sleep: async () => {},
    now: () => new Date(T0),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    updateCheck: installedRouter(home),
  };
  return { deps, out, err };
}

test('R4 item 1: --dry never writes on ANY wsr command that accepts --dry (state stays byte-identical)', { timeout: CASE_MS }, async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-dry-r4-'));
  try {
    const home = path.join(root, 'home');
    const stateDir = path.join(home, STATE_DIR_NAME);
    const work = path.join(root, 'work');
    await fsp.mkdir(work, { recursive: true });

    const pid = uid(10), mainId = uid(11), seat0Role = uid(20), seat0Sess = uid(21), seat1Role = uid(22), resolveId = uid(24);
    const succId = uid(30), otherId = uid(31), qId = uid(40), hSeatId = uid(50), hSeatEvId = uid(51), hSuccId = uid(52), outboxEvId = uid(60);
    const kw = `handoff-${seat0Role.slice(0, 8)}-abcd1234`;
    const hSeatAt = at(-55), hSeatUntil = at(-5);

    const hSeatMsg = buildMessage({ typ: 'HANDOFF', eventId: hSeatEvId, projectId: pid, from: mainId, target: succId, roleId: seat0Role, name: 'DryR4Proj',
      text: `project=DryR4Proj mainHost=${COMP_A} until=${hSeatUntil} handoff=${hSeatId} seq=1` });
    const outboxMsg = buildMessage({ typ: 'MSG', eventId: outboxEvId, projectId: '-', from: mainId, target: otherId, roleId: '-', name: 'Main', text: 'hi' });

    // Base state keeps an expired OFFER handoff on Seat0 so handoff start/new would write without a dry guard.
    const baseState = () => ({
      config: { formatVersion: FORMAT_VERSION, hostComputerId: COMP_A },
      project: {
        formatVersion: FORMAT_VERSION, projectId: pid, name: 'DryR4Proj', status: 'ACTIVE', stateHost: COMP_A,
        main: { roleId: uid(12), sessionId: mainId, models: { orchestrator: 'model-orch' }, handoffSeq: 0 },
        slots: [
          {
            roleId: seat0Role, name: 'Seat0', sessionId: seat0Sess, hostComputerId: COMP_A, state: 'ACTIVE',
            models: { orchestrator: 'model-orch', agent: 'model-orch' }, handoffSeq: 1,
            request: { passcode: kw, from: seat0Sess, eventId: uid(49), at: at(-60), beforeStart: [], openAtStart: [] },
            events: [{
              eventId: hSeatEvId, typ: 'HANDOFF', kind: 'slot', target: { sessionId: succId, name: 'Succ' }, handoffId: hSeatId,
              header: hSeatMsg.header, body: hSeatMsg.body, createdAt: hSeatAt, firstAttemptAt: hSeatAt, deadlineAt: at(5),
              attempts: [{ k: 1, at: hSeatAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
              state: 'OPEN', endState: null, log: [],
            }],
          },
          {
            roleId: seat1Role, name: 'Seat1', sessionId: uid(23), hostComputerId: COMP_A, state: 'MODEL',
            models: { orchestrator: 'model-orch', agent: 'model-orch' }, events: [],
          },
        ],
        handoffs: [{
          handoffId: hSeatId, seq: 1, roleId: seat0Role, from: seat0Sess, to: succId, toHost: COMP_A, until: hSeatUntil,
          record: null, openAtStart: [], beforeStart: [], state: 'OFFER', reason: null, createdAt: hSeatAt, switchedAt: null,
        }],
        questions: [{
          questionId: qId, eventId: uid(41), roleId: seat0Role, sessionId: seat0Sess, childName: 'Seat0',
          text: 'Open question', receivedAt: at(-10), answer: null,
        }],
        createdAt: at(-90),
      },
      sessions: {
        [seat0Sess]: {
          formatVersion: FORMAT_VERSION, sessionId: seat0Sess,
          membership: { projectId: pid, roleId: seat0Role, mainSessionId: mainId, mainHost: COMP_A, projectName: 'DryR4Proj' },
        },
        [succId]: {
          formatVersion: FORMAT_VERSION, sessionId: succId,
          handoff: {
            handoffId: hSuccId, seq: 1, projectId: pid, projectName: 'DryR4Proj', roleId: seat0Role,
            mainSessionId: mainId, mainHost: COMP_A, until: at(30), phase: 'RECORD',
          },
        },
      },
      outbox: {
        [outboxEvId]: {
          formatVersion: FORMAT_VERSION, eventId: outboxEvId, typ: 'MSG', kind: 'free', projectId: '-',
          target: { sessionId: otherId, name: 'Other' }, header: outboxMsg.header, body: outboxMsg.body,
          attempts: [], createdAt: at(-2), deadlineAt: at(58), endState: null,
        },
      },
    });

    const clearSeatHandoff = (s) => { s.project.handoffs = []; s.project.slots[0].events = []; };
    const mainHandoffReady = (s) => { clearSeatHandoff(s); s.project.slots = [s.project.slots[0]]; };
    const setSeat1 = (state) => (s) => { s.project.slots[1].state = state; s.project.slots[1].sessionId = null; };

    const mainRecFile = path.join(work, 'main-rec.json');
    const badRecFile = path.join(work, 'bad-rec.json');
    const seatRecFile = path.join(work, 'seat-rec.json');
    const txtFile = path.join(work, 'task.txt');
    const msgFile = path.join(work, 'msg.txt');
    await writeJson(mainRecFile, DEFAULT_MAIN_RECORD);
    await writeJson(badRecFile, { task: 'only one key' });
    await writeJson(seatRecFile, {
      task: 'Deliver seat milestone', status: 'Ready for handoff',
      work_state_ref: 'branch:work/seat-r4', evidence_ref: 'tests:pass', next_step: 'Continue verification',
    });
    await fsp.writeFile(txtFile, 'Starter text for dry run\n', 'utf8');
    await fsp.writeFile(msgFile, buildMessage({ typ: 'MSG', eventId: uid(70), projectId: '-',
      from: otherId, target: mainId, roleId: '-', name: 'Other', text: 'Ping' }).body, 'utf8');

    const resolveTitle = `Seat1 [wsr:${seat1Role.slice(0, 8)}]`;
    const routes = {
      '/api/v0/computers': { computers: [{ id: COMP_A }] },
      '/api/v0/sessions/workstreams/home': {
        workstreams: [
          { sessionId: mainId, title: 'Main', status: 'running', computerId: COMP_A, access: 'owner' },
          { sessionId: seat0Sess, title: 'Seat0', status: 'running', computerId: COMP_A, access: 'owner' },
          { sessionId: otherId, title: 'Other', status: 'idle', computerId: COMP_A, access: 'owner' },
          { sessionId: resolveId, title: resolveTitle, status: 'idle', computerId: COMP_A, access: 'owner' },
        ],
        pagination: { hasMore: false, nextCursor: null },
      },
      [`/api/v0/sessions/${otherId}`]: { sessionId: otherId, title: 'Other', status: 'idle', computerId: COMP_A },
      [`/api/v0/sessions/${otherId}/messages`]: { messages: [], pagination: { hasMore: false, nextCursor: null } },
      [`/api/v0/sessions/${resolveId}`]: { sessionId: resolveId, title: resolveTitle, status: 'idle', computerId: COMP_A },
    };

    const mainNewArgv = (file) => ['handoff', 'new', '--main', '--file', file, ...MODEL_ARGS];
    const teamExistingArgv = ['team', 'add', '--existing', otherId, '--text-file', txtFile, ...MODEL_ARGS];

    const cases = [
      { argv: ['list'], runs: 'list' },
      { argv: ['status'], runs: 'status' },
      { argv: ['status', '--json'], runs: 'status' },
      { argv: ['status', otherId], runs: 'status' },
      { argv: ['replies', otherId], runs: 'replies' },
      { argv: ['host', 'set', COMP_A], runs: 'host set' },
      { argv: ['model', 'set', mainId, 'model-orch'], runs: 'model set' },
      { argv: ['model', 'set', seat0Sess, 'model-orch', '--force'], runs: 'model set' },
      { argv: ['send', otherId, '--file', msgFile], runs: 'send' },
      { argv: ['send', otherId, '--file', msgFile, '--json'], runs: 'send' },
      { argv: ['receive', '--file', msgFile], runs: 'receive' },
      { argv: ['detach'], session: seat0Sess, runs: 'detach' },
      { argv: ['archive-self'], session: otherId, runs: 'archive-self' },
      { argv: ['project', 'close'], runs: 'project close' },
      { argv: ['start'], session: otherId, runs: 'start' },
      { argv: ['team', 'add', '--template', 'custom', '--text-file', txtFile, ...MODEL_ARGS, '--agent-model', 'model-orch'], runs: 'team add' },
      { argv: [...teamExistingArgv, '--force'], runs: 'team add' },
      { argv: ['team', 'show', 'Seat0'], runs: 'team show' },
      { argv: ['team', 'drop', 'Seat1'], runs: 'team drop' },
      { argv: ['team', 'continue', 'Seat1', '--force'], runs: 'team continue' },
      { argv: ['team', 'release', 'Seat0'], runs: 'team release' },
      { argv: ['handoff'], runs: 'handoff' },
      { argv: ['handoff', 'abort', 'Seat0'], runs: 'handoff abort' },
      { argv: ['handoff', 'new', 'Seat0', '--file', seatRecFile, '--passcode', kw, ...MODEL_ARGS], runs: 'handoff new' },
      { argv: ['handoff', 'start', 'Seat0', '--to', otherId, '--file', seatRecFile, '--passcode', kw], runs: 'handoff start' },
      { argv: ['handoff', 'confirm', hSuccId.slice(0, 8)], session: succId, runs: 'handoff confirm' },
      { argv: ['question', 'Need input'], session: seat0Sess, runs: 'question' },
      { argv: ['questions'], runs: 'questions' },
      { argv: ['answer', qId.slice(0, 8), '--source', 'user', 'Done'], runs: 'answer' },
      {
        argv: ['uninstall'], change: (s) => { s.project = null; s.sessions = {}; },
        runs: 'droid plugin uninstall workstream-router@droid-workstream-router --scope user',
      },
      { argv: ['team', 'resolve', 'Seat1', '--session', resolveId], change: setSeat1('STARTING'), runs: 'team resolve' },
      { argv: ['team', 'cancel', 'Seat1'], change: setSeat1('DRAFT'), runs: 'team cancel' },
      { argv: ['handoff', 'ask', 'Seat0'], change: clearSeatHandoff, runs: 'handoff ask' },
      { argv: mainNewArgv(mainRecFile), change: mainHandoffReady, runs: 'handoff new' },
      { argv: ['handoff', 'abort', '--main'], prepare: () => openMainByHand({ stateDir, projectId: pid, state: 'UNCLEAR', at: T0 - MIN }), runs: 'handoff abort' },
      {
        argv: ['handoff', 'main-switch', 'Seat0'], runs: 'handoff main-switch',
        change: (s) => {
          s.project.slots[0].mainSwitch = {
            handoffId: uid(80), eventId: uid(81), from: uid(82), to: seat0Sess, newMain: mainId, status: 'FAILED(DEADLINE)', reported: false,
          };
        },
      },
      { argv: ['messages'], messages: true },
      { argv: ['model', 'set', seat0Sess, 'model-orch'], fails: [EXIT.REJECTED, 'REQUIRES_FORCE'] },
      { argv: teamExistingArgv, fails: [EXIT.REJECTED, 'REQUIRES_FORCE'] },
      { argv: ['team', 'continue', 'Seat1'], fails: [EXIT.REJECTED, 'REQUIRES_FORCE'] },
      { argv: ['receive', 'not a wsr msg'], fails: [EXIT.USAGE, 'invalid wsr message'] },
      { argv: ['archive-self'], fails: [EXIT.REJECTED, 'ACTIVE_ROLE'] },
      { argv: ['archive-self'], session: seat0Sess, fails: [EXIT.REJECTED, 'ACTIVE_ROLE'] },
      { argv: ['project', 'close'], session: otherId, fails: [EXIT.REJECTED, 'NO_PROJECT'] },
      { argv: ['uninstall'], fails: [EXIT.REJECTED, 'ACTIVE: '] },
      { argv: mainNewArgv(badRecFile), fails: [EXIT.USAGE, 'invalid handoff record'] },
      { argv: mainNewArgv(mainRecFile), label: 'NO_KEY', env: { FACTORY_API_KEY: '' }, change: mainHandoffReady, fails: [EXIT.FAIL, 'NO_KEY'] },
    ];

    for (const c of cases) {
      await fsp.rm(home, { recursive: true, force: true });
      const state = baseState();
      c.change?.(state);
      await writeState(stateDir, state);
      if (c.prepare) await c.prepare();

      installedRouter(home); // part of the snapshot, so that makeEnv rewrites the same file
      const before = await snapshotTree(root);
      const writes = [];
      const e = makeEnv(home, {
        routes,
        env: { FACTORY_SESSION_ID: c.session ?? mainId, ...c.env },
        writeCounter: writes,
      });
      const code = await runCli([...c.argv, '--dry'], e.deps);
      const label = c.label ? `${c.argv.join(' ')} (${c.label})` : c.argv.join(' ');
      const msg = `${label} [code=${code} stdout=${JSON.stringify(e.out)} stderr=${JSON.stringify(e.err)}]`;

      assert.equal(code, c.fails?.[0] ?? EXIT.OK, msg);
      if (c.fails) {
        assert.ok(e.err.join('\n').includes(c.fails[1]), `${msg}: expected stderr to contain "${c.fails[1]}"`);
      } else if (c.argv.includes('--json')) {
        const parsed = JSON.parse(e.out.join('\n'));
        assert.equal(parsed.dry, true, `${msg}: expected dry === true`);
        assert.equal(parsed.wouldRun, c.runs, `${msg}: expected wouldRun === ${c.runs}`);
      } else if (c.messages) {
        assert.deepEqual(e.out, [path.join(stateDir, 'messages')], `${msg}: expected messages folder`);
      } else if (c.runs === 'send') {
        assert.ok(e.out.some((l) => l.startsWith('dry: would send MSG to')), `${msg}: expected dry send line`);
      } else {
        assert.ok(e.out.includes(`dry: would run ${c.runs}`), `${msg}: expected "dry: would run ${c.runs}"`);
      }

      assert.deepEqual(writes, [], `${msg}: --dry must perform 0 writes, got ${JSON.stringify(writes)}`);
      assertTreeIdentical(before, await snapshotTree(root), msg);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
