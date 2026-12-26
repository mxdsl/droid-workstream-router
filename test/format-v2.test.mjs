import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as stateMod from '../workstream-router/bin/state.mjs';
import { buildMessage, buildReply } from '../workstream-router/bin/delivery.mjs';
import { lookupTemplate } from '../workstream-router/bin/team.mjs';
import { EXIT } from '../workstream-router/bin/wsr.mjs';
import { DEFAULT_CLI_URL, runInProcess, startChild } from '../test-helpers/tick-driver.mjs';
import { fixedPrefixUid as uid } from '../test-helpers/session-api.mjs';
import { snapshotBytes } from '../test-helpers/state-snapshots.mjs';

// Seam tests for format version 2: fresh v2 state, strict rejection of unsupported/broken
// versions (including 1 and 3), older code meeting v2 state, and one-time update notices.
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_URL = DEFAULT_CLI_URL;
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const CASE_MS = 60000;
const NOTICE_RE = /updated.*restart/i;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const live = new Set();

function startWsr(root, home, argv, {
  cliUrl = CLI_URL, now = T0, routes = {}, ownId = '', uuidStart = 900, lockWaitMs, noKey = false,
  fakeDroid = false, outboxReadDelayMs = 0,
} = {}) {
  return startChild(root, home, argv, {
    live, cliUrl, now, routes, ownId, uuidStart, lockWaitMs, noKey,
    fakeDroid, trackOutboxReads: true, outboxReadDelayMs,
  });
}

const spawnWsr = (root, home, argv, opts) => startWsr(root, home, argv, opts).done;
function runWsr(root, home, argv, opts = {}) {
  const cliUrl = opts.cliUrl ?? CLI_URL;
  const cmd = argv[0];
  if (cliUrl === CLI_URL && (cmd === 'tick' || cmd === 'status')) {
    return runInProcess(home, argv, {
      now: T0,
      trackOutboxReads: true,
      ...opts,
    });
  }
  return spawnWsr(root, home, argv, opts);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (r) => JSON.stringify({
  code: r.code, signal: r.signal, result: r.result,
  stdout: r.stdout.slice(0, 400), stderr: r.stderr.slice(0, 400), calls: r.calls.length,
});

async function withRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-fmt2-'));
  try {
    return await fn(root);
  } finally {
    for (const c of live) { try { c.kill('SIGKILL'); } catch {} }
    await sleep(50);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const newHome = (root, name) => {
  const home = path.join(root, name);
  fs.mkdirSync(home, { recursive: true });
  return home;
};

const stateDirOf = (home) => path.join(home, stateMod.STATE_DIR_NAME);

function writeFileRel(stateDir, rel, content) {
  const full = path.join(stateDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const raw = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
  fs.writeFileSync(full, raw, 'utf8');
  return full;
}

function readFormatJson(home) {
  return JSON.parse(fs.readFileSync(path.join(stateDirOf(home), 'format.json'), 'utf8'));
}

function noticeLines(text) {
  return text.split(/\r?\n/).filter((l) => NOTICE_RE.test(l));
}

function copyPluginCli(root, name, manifestOverride) {
  const srcRoot = path.join(REPO_ROOT, 'workstream-router');
  const destRoot = path.join(root, `plugin-${name}`, 'workstream-router');
  for (const sub of ['bin', 'catalog', '.factory-plugin']) {
    fs.cpSync(path.join(srcRoot, sub), path.join(destRoot, sub), { recursive: true });
  }
  const manifestPath = path.join(destRoot, '.factory-plugin', 'plugin.json');
  if (manifestOverride === null) {
    fs.rmSync(manifestPath, { force: true });
  } else if (typeof manifestOverride === 'string') {
    fs.writeFileSync(manifestPath, manifestOverride, 'utf8');
  } else if (manifestOverride && typeof manifestOverride === 'object') {
    const base = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const next = { ...base, ...manifestOverride };
    for (const [k, v] of Object.entries(manifestOverride)) {
      if (v === undefined) delete next[k];
    }
    fs.writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  }
  return pathToFileURL(path.join(destRoot, 'bin', 'wsr.mjs')).href;
}

const COMPUTERS_ROUTE = {
  'GET /api/v0/computers': { status: 200, json: [{ computerId: 'computer-a', name: 'computer-a' }] },
};

// ---------------------------------------------------------------------------
// 1. Normal case (formatVersion 2)
// ---------------------------------------------------------------------------

test('state.mjs exports FORMAT_VERSION >= 2, readCodeVersion(), and runtime CODE_VERSION from plugin.json', async () => {
  assert.equal(Number.isInteger(stateMod.FORMAT_VERSION) && stateMod.FORMAT_VERSION >= 2, true, 'FORMAT_VERSION must be an integer >= 2');
  assert.equal(typeof stateMod.readCodeVersion, 'function', 'readCodeVersion must be exported');
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'workstream-router', '.factory-plugin', 'plugin.json'), 'utf8'));
  assert.equal(typeof stateMod.CODE_VERSION, 'string');
  assert.match(stateMod.CODE_VERSION, SEMVER_RE);
  assert.equal(stateMod.CODE_VERSION, manifest.version, 'CODE_VERSION must be read from plugin.json at runtime');

  await withRoot(async (root) => {
    const validPath = path.join(root, 'valid.json');
    fs.writeFileSync(validPath, JSON.stringify({ version: '2.10.3' }), 'utf8');
    assert.equal(stateMod.readCodeVersion(validPath), '2.10.3');

    assert.equal(stateMod.readCodeVersion(path.join(root, 'missing.json')), null);

    const invalidPayloads = [
      '{broken',
      '[]',
      JSON.stringify({}),
      JSON.stringify({ version: null }),
      JSON.stringify({ version: 200 }),
      JSON.stringify({ version: '' }),
      JSON.stringify({ version: '2.0' }),
      JSON.stringify({ version: 'v2.0.0' }),
      JSON.stringify({ version: '2.0.0-rc.1' }),
    ];
    for (let i = 0; i < invalidPayloads.length; i += 1) {
      const p = path.join(root, `bad-${i}.json`);
      fs.writeFileSync(p, invalidPayloads[i], 'utf8');
      assert.equal(stateMod.readCodeVersion(p), null, `expected null for payload ${invalidPayloads[i]}`);
    }
  });
});

test('fresh state via host set creates formatVersion 2 format.json with stateDirId and codeVersion, 0 notices', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = newHome(root, 'fresh');
    const r = await runWsr(root, home, ['host', 'set', 'computer-a'], { routes: COMPUTERS_ROUTE });
    assert.equal(r.code, EXIT.OK, show(r));
    assert.equal(r.stderr, '', `expected 0 stderr output: ${show(r)}`);
    assert.equal(noticeLines(r.stderr).length, 0);

    const fmt = readFormatJson(home);
    assert.equal(fmt.formatVersion, stateMod.FORMAT_VERSION);
    assert.match(fmt.stateDirId, UUID_RE);
    assert.equal(typeof fmt.codeVersion, 'string');
    assert.match(fmt.codeVersion, SEMVER_RE);
    assert.equal(fmt.codeVersion, stateMod.CODE_VERSION);
    assert.equal(fmt.switchNotice, undefined);

    const cfg = JSON.parse(fs.readFileSync(path.join(stateDirOf(home), 'config.json'), 'utf8'));
    assert.equal(cfg.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(cfg.hostComputerId, 'computer-a');
  });
});

test('status and tick on valid formatVersion 2 state exit 0, 0 writes, 0 notices, and catalog.json v1 is accepted', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = newHome(root, 'valid-v2');
    const sdir = stateDirOf(home);
    const codeVer = typeof stateMod.CODE_VERSION === 'string' && stateMod.CODE_VERSION ? stateMod.CODE_VERSION : '2.0.0';
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(1), codeVersion: codeVer });
    writeFileRel(sdir, 'config.json', { formatVersion: stateMod.FORMAT_VERSION, hostComputerId: 'computer-a' });
    writeFileRel(sdir, 'catalog.json', {
      formatVersion: 1,
      templates: [{ id: 'custom-role', title: 'Custom Role', text: 'Do focused work.' }],
    });
    writeFileRel(sdir, `sessions/${uid(2)}.json`, { formatVersion: stateMod.FORMAT_VERSION, membership: null, ledger: {} });
    writeFileRel(sdir, `projects/${uid(3)}.json`, {
      formatVersion: stateMod.FORMAT_VERSION, projectId: uid(3), name: 'Alpha', status: 'ACTIVE',
      stateHost: 'computer-a', stateDirId: uid(1),
      main: { roleId: uid(4), sessionId: uid(2) }, slots: [], questions: [], ledger: {},
    });

    const before = snapshotBytes(sdir);

    const rs = await runWsr(root, home, ['status']);
    assert.equal(rs.code, EXIT.OK, show(rs));
    assert.equal(rs.stderr, '', show(rs));
    assert.equal(rs.result?.writes, 0, show(rs));
    assert.deepEqual(rs.calls, []);
    assert.deepEqual(snapshotBytes(sdir), before);

    const rt = await runWsr(root, home, ['tick']);
    assert.equal(rt.code, EXIT.OK, show(rt));
    assert.equal(rt.stdout, '', show(rt));
    assert.equal(rt.stderr, '', show(rt));
    assert.equal(rt.result?.writes, 0, show(rt));
    assert.deepEqual(rt.calls, []);
    assert.deepEqual(snapshotBytes(sdir), before);

    // catalog.json keeps formatVersion: 1 and must remain accepted by lookupTemplate.
    const tpl = await lookupTemplate(sdir, 'custom-role', { fs: fsp, platform: process.platform });
    assert.equal(tpl.id, 'custom-role');
    assert.equal(tpl.title, 'Custom Role');
    assert.deepEqual(snapshotBytes(sdir), before);
  });
});

// ---------------------------------------------------------------------------
// 2. Broken input & unsupported versions (including 1 and 3)
// ---------------------------------------------------------------------------

test('unsupported or corrupt format.json exits 5 (FORMATVERSION), tick silent, byte-identical, 0 REST, no backup-v1', { timeout: CASE_MS }, async () => {
  const cases = [
    ['formatVersion 1', { formatVersion: 1, stateDirId: uid(10) }],
    ['formatVersion 3', { formatVersion: stateMod.FORMAT_VERSION + 1, stateDirId: uid(11) }],
    ['formatVersion 99', { formatVersion: 99, stateDirId: uid(12) }],
    ['formatVersion string "2"', { formatVersion: '2', stateDirId: uid(13) }],
    ['formatVersion float 1.5', { formatVersion: 1.5, stateDirId: uid(14) }],
    ['missing stateDirId', { formatVersion: stateMod.FORMAT_VERSION }],
    ['broken JSON', '{not valid json'],
    ['JSON array', '[]'],
  ];

  await withRoot(async (root) => {
    for (let i = 0; i < cases.length; i += 1) {
      const [label, payload] = cases[i];
      const home = newHome(root, `bad-fmt-${i}`);
      const sdir = stateDirOf(home);
      writeFileRel(sdir, 'format.json', payload);
      const before = snapshotBytes(sdir);

      const rs = await runWsr(root, home, ['status']);
      assert.equal(rs.code, EXIT.VERSION, `${label} status: ${show(rs)}`);
      assert.match(rs.stderr, /^FORMATVERSION:/m, `${label} status stderr: ${show(rs)}`);
      assert.equal(rs.result?.writes, 0, `${label} status writes: ${show(rs)}`);
      assert.deepEqual(rs.calls, [], `${label} status REST calls`);
      assert.deepEqual(snapshotBytes(sdir), before, `${label} status mutated state`);
      assert.equal(fs.existsSync(path.join(sdir, 'backup-v1')), false, `${label}: backup-v1 must not exist`);

      const rt = await runWsr(root, home, ['tick']);
      assert.equal(rt.code, EXIT.VERSION, `${label} tick: ${show(rt)}`);
      assert.equal(rt.stdout, '', `${label} tick stdout: ${show(rt)}`);
      assert.equal(rt.stderr, '', `${label} tick stderr: ${show(rt)}`);
      assert.equal(rt.result?.writes, 0, `${label} tick writes: ${show(rt)}`);
      assert.deepEqual(rt.calls, [], `${label} tick REST calls`);
      assert.deepEqual(snapshotBytes(sdir), before, `${label} tick mutated state`);
      assert.equal(fs.existsSync(path.join(sdir, 'backup-v1')), false, `${label}: backup-v1 must not exist`);
    }
  });
});

test('formatVersion 2 state with bad projects, outbox, sessions, or config file exits 5, tick silent, byte-identical, 0 REST', { timeout: CASE_MS }, async () => {
  const codeVer = typeof stateMod.CODE_VERSION === 'string' && stateMod.CODE_VERSION ? stateMod.CODE_VERSION : '2.0.0';
  const badVariants = [
    ['v1', (base) => ({ ...base, formatVersion: 1 })],
    ['v3', (base) => ({ ...base, formatVersion: stateMod.FORMAT_VERSION + 1 })],
    ['v99', (base) => ({ ...base, formatVersion: 99 })],
    ['broken-json', () => '{broken'],
  ];
  const targets = [
    ['projects', `projects/${uid(21)}.json`, { projectId: uid(21), name: 'P', status: 'ACTIVE', slots: [] }],
    ['outbox', `outbox/${uid(22)}.json`, { eventId: uid(22), typ: 'MSG', state: 'OPEN', endState: null, attempts: [] }],
    ['sessions', `sessions/${uid(23)}.json`, { membership: null, ledger: {} }],
    ['config', 'config.json', { hostComputerId: 'computer-a' }],
  ];

  await withRoot(async (root) => {
    let idx = 0;
    for (const [kind, rel, base] of targets) {
      for (const [vLabel, makePayload] of badVariants) {
        idx += 1;
        const label = `${kind}:${vLabel}`;
        const home = newHome(root, `bad-file-${idx}`);
        const sdir = stateDirOf(home);
        writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(20), codeVersion: codeVer });
        writeFileRel(sdir, rel, makePayload(base));
        const before = snapshotBytes(sdir);

        const rs = await runWsr(root, home, ['status']);
        assert.equal(rs.code, EXIT.VERSION, `${label} status: ${show(rs)}`);
        assert.match(rs.stderr, /FORMATVERSION/, `${label} status stderr: ${show(rs)}`);
        assert.equal(rs.result?.writes, 0, `${label} status writes: ${show(rs)}`);
        assert.deepEqual(rs.calls, [], `${label} status REST calls`);
        assert.deepEqual(snapshotBytes(sdir), before, `${label} status mutated state`);
        assert.equal(fs.existsSync(path.join(sdir, 'backup-v1')), false);

        const rt = await runWsr(root, home, ['tick']);
        assert.equal(rt.code, EXIT.VERSION, `${label} tick: ${show(rt)}`);
        assert.equal(rt.stdout, '', `${label} tick stdout: ${show(rt)}`);
        assert.equal(rt.stderr, '', `${label} tick stderr: ${show(rt)}`);
        assert.equal(rt.result?.writes, 0, `${label} tick writes: ${show(rt)}`);
        assert.deepEqual(rt.calls, [], `${label} tick REST calls`);
        assert.deepEqual(snapshotBytes(sdir), before, `${label} tick mutated state`);
        assert.equal(fs.existsSync(path.join(sdir, 'backup-v1')), false);
      }
    }
  });
});

test('next format version (FORMAT_VERSION + 1) with closing project and receive of ACK, status, tick exits 5, 0 WORK, 0 REST, byte-identical', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const nextVer = stateMod.FORMAT_VERSION + 1;
    const home = newHome(root, 'next-ver-closing');
    const sdir = stateDirOf(home);
    const projId = uid(30);
    const mainRole = uid(31);
    const mainId = uid(32);
    const childRole = uid(33);
    const childId = uid(34);
    const assignEventId = uid(35);
    const assignMsg = buildMessage({
      typ: 'ASSIGN', eventId: assignEventId, projectId: projId, from: mainId,
      target: childId, roleId: childRole, name: 'ClosingProj',
      text: 'project=ClosingProj mainHost=computer-a until=2026-06-01T12:50:00.000Z',
    });

    writeFileRel(sdir, 'format.json', { formatVersion: nextVer, stateDirId: uid(36), codeVersion: '3.0.0' });
    writeFileRel(sdir, `projects/${projId}.json`, {
      formatVersion: nextVer,
      projectId: projId,
      name: 'ClosingProj',
      status: 'CLOSING',
      stateHost: 'computer-a',
      stateDirId: uid(36),
      main: { roleId: mainRole, sessionId: mainId },
      slots: [{
        roleId: childRole,
        name: 'Worker',
        sessionId: childId,
        hostComputerId: 'computer-a',
        state: 'ASSIGNING',
        workText: 'do not start this work',
        events: [{
          eventId: assignEventId,
          typ: 'ASSIGN',
          kind: 'slot',
          target: { sessionId: childId, name: 'Worker' },
          header: assignMsg.header,
          body: assignMsg.body,
          createdAt: new Date(T0).toISOString(),
          firstAttemptAt: new Date(T0).toISOString(),
          deadlineAt: new Date(T0 + 3600000).toISOString(),
          attempts: [{ k: 1, at: new Date(T0).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
          state: 'OPEN',
          endState: null,
          log: [],
        }],
      }],
      questions: [],
      ledger: {},
    });

    writeFileRel(sdir, `projects/${uid(37)}.json`, {
      formatVersion: nextVer, projectId: uid(37), name: 'ActiveProj', status: 'ACTIVE', stateHost: 'computer-a',
      stateDirId: uid(36), main: { roleId: uid(38), sessionId: uid(39) }, slots: [], questions: [], ledger: {},
    });
    writeFileRel(sdir, `outbox/${uid(40)}.json`, {
      formatVersion: nextVer, eventId: uid(40), typ: 'MSG', kind: 'free', target: { sessionId: childId, name: 'Worker' },
      header: '[wsr/1 MSG]', body: 'done', createdAt: new Date(T0).toISOString(), attempts: [], state: 'DONE', endState: 'CONFIRMED', log: [],
    });
    writeFileRel(sdir, `sessions/${childId}.json`, { formatVersion: nextVer, membership: null, ledger: {} });

    const before = snapshotBytes(sdir);
    const ackText = buildReply({ typ: 'ACK', ref: assignEventId, from: childId, target: mainId });
    const r = await runWsr(root, home, ['receive', ackText], { ownId: mainId });

    assert.equal(r.code, EXIT.VERSION, show(r));
    assert.match(r.stderr, /FORMATVERSION/, show(r));
    assert.equal(r.result?.writes, 0, show(r));
    assert.deepEqual(r.calls, [], 'must make 0 REST calls');
    assert.deepEqual(snapshotBytes(sdir), before, 'state must remain byte-identical');
    const proj = JSON.parse(fs.readFileSync(path.join(sdir, 'projects', `${projId}.json`), 'utf8'));
    const workEvents = proj.slots[0].events.filter((e) => e.typ === 'WORK');
    assert.equal(workEvents.length, 0, 'must not create any WORK event');

    const rs = await runWsr(root, home, ['status']);
    assert.equal(rs.code, EXIT.VERSION, `status: ${show(rs)}`);
    assert.match(rs.stderr, /^FORMATVERSION:/m, `status stderr: ${show(rs)}`);
    assert.equal(rs.result?.writes, 0, `status writes: ${show(rs)}`);
    assert.deepEqual(rs.calls, [], 'status must make 0 REST calls');
    assert.deepEqual(snapshotBytes(sdir), before, 'status must leave state byte-identical');

    const rt = await runWsr(root, home, ['tick']);
    assert.equal(rt.code, EXIT.VERSION, `tick: ${show(rt)}`);
    assert.equal(rt.stdout, '', `tick stdout: ${show(rt)}`);
    assert.equal(rt.stderr, '', `tick stderr: ${show(rt)}`);
    assert.equal(rt.result?.writes, 0, `tick writes: ${show(rt)}`);
    assert.deepEqual(rt.calls, [], 'tick must make 0 REST calls');
    assert.deepEqual(snapshotBytes(sdir), before, 'tick must leave state byte-identical');
  });
});

// ---------------------------------------------------------------------------
// 4. One-time update notice (O1)
// ---------------------------------------------------------------------------

test('O1: dry runs do not write/notify; tick updates codeVersion and sets switchNotice silently; next interactive command prints notice once on stderr', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = newHome(root, 'o1-tick-then-status');
    const sdir = stateDirOf(home);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(40), codeVersion: '1.0.0' });
    const beforeDry = snapshotBytes(sdir);

    // 1) status --dry --json and status --dry: exit 0, byte-identical, 0 notices
    const dryJson = await runWsr(root, home, ['status', '--dry', '--json']);
    assert.equal(dryJson.code, EXIT.OK, show(dryJson));
    assert.equal(dryJson.stderr, '', show(dryJson));
    assert.equal(dryJson.result?.writes, 0, show(dryJson));
    assert.doesNotThrow(() => JSON.parse(dryJson.stdout), `dry --json stdout must be valid JSON: ${show(dryJson)}`);
    assert.equal(noticeLines(dryJson.stdout + dryJson.stderr).length, 0);
    assert.deepEqual(snapshotBytes(sdir), beforeDry);

    const dryText = await runWsr(root, home, ['status', '--dry']);
    assert.equal(dryText.code, EXIT.OK, show(dryText));
    assert.equal(dryText.stderr, '', show(dryText));
    assert.equal(dryText.result?.writes, 0, show(dryText));
    assert.equal(noticeLines(dryText.stdout + dryText.stderr).length, 0);
    assert.deepEqual(snapshotBytes(sdir), beforeDry);

    // 2) First tick: exit 0, completely silent, updates codeVersion and sets switchNotice: true
    const t1 = await runWsr(root, home, ['tick']);
    assert.equal(t1.code, EXIT.OK, show(t1));
    assert.equal(t1.stdout + t1.stderr, '', `first tick must be silent: ${show(t1)}`);
    const afterT1 = readFormatJson(home);
    assert.equal(afterT1.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(afterT1.stateDirId, uid(40));
    assert.equal(afterT1.codeVersion, stateMod.CODE_VERSION);
    assert.notEqual(afterT1.codeVersion, '1.0.0');
    assert.equal(afterT1.switchNotice, true);

    // 3) Second tick: exit 0, silent
    const t2 = await runWsr(root, home, ['tick']);
    assert.equal(t2.code, EXIT.OK, show(t2));
    assert.equal(t2.stdout + t2.stderr, '', `second tick must be silent: ${show(t2)}`);
    assert.equal(readFormatJson(home).switchNotice, true);

    // 4) First interactive command (status --json): pure valid JSON on stdout, 1 notice on stderr, switchNotice cleared
    const s1 = await runWsr(root, home, ['status', '--json']);
    assert.equal(s1.code, EXIT.OK, show(s1));
    const parsedOut = JSON.parse(s1.stdout);
    assert.deepEqual(parsedOut, { events: [] });
    assert.equal(noticeLines(s1.stdout).length, 0, 'notice must never go to stdout');
    assert.equal(noticeLines(s1.stderr).length, 1, `expected 1 notice on stderr: ${show(s1)}`);
    const afterS1 = readFormatJson(home);
    assert.equal(afterS1.codeVersion, stateMod.CODE_VERSION);
    assert.equal(Object.prototype.hasOwnProperty.call(afterS1, 'switchNotice'), false, 'switchNotice must be cleared');

    // 5) Second status: exit 0, 0 notice lines
    const s2 = await runWsr(root, home, ['status']);
    assert.equal(s2.code, EXIT.OK, show(s2));
    assert.equal(noticeLines(s2.stdout + s2.stderr).length, 0, show(s2));
    assert.equal(s2.stderr, '', show(s2));
  });
});

test('O1: interactive status directly on outdated codeVersion prints notice once on stderr and updates codeVersion', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = newHome(root, 'o1-direct-status');
    const sdir = stateDirOf(home);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(41), codeVersion: '1.0.0' });

    const s1 = await runWsr(root, home, ['status']);
    assert.equal(s1.code, EXIT.OK, show(s1));
    assert.equal(noticeLines(s1.stdout).length, 0, 'notice must not appear on stdout');
    assert.equal(noticeLines(s1.stderr).length, 1, `expected 1 notice on stderr: ${show(s1)}`);
    const fmt = readFormatJson(home);
    assert.equal(fmt.codeVersion, stateMod.CODE_VERSION);
    assert.equal(Object.prototype.hasOwnProperty.call(fmt, 'switchNotice'), false);

    const s2 = await runWsr(root, home, ['status']);
    assert.equal(s2.code, EXIT.OK, show(s2));
    assert.equal(noticeLines(s2.stdout + s2.stderr).length, 0, show(s2));
    assert.equal(s2.stderr, '', show(s2));
  });
});

test('O1: missing or unreadable codeVersion in format.json is treated as 0.0.0 and healed forward to CODE_VERSION', { timeout: CASE_MS }, async () => {
  const variants = [
    ['missing', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(42) }],
    ['number 123', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(43), codeVersion: 123 }],
    ['empty string', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(44), codeVersion: '' }],
    ['non-semver string', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(45), codeVersion: 'bad' }],
    ['null', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(46), codeVersion: null }],
  ];

  await withRoot(async (root) => {
    // 1) Interactive status heals every missing/unreadable variant forward, prints 1 notice on stderr, then stays quiet.
    for (let i = 0; i < variants.length; i += 1) {
      const [label, payload] = variants[i];
      const home = newHome(root, `o1-heal-status-${i}`);
      const sdir = stateDirOf(home);
      writeFileRel(sdir, 'format.json', payload);
      const beforeDry = snapshotBytes(sdir);

      const dry = await runWsr(root, home, ['status', '--dry']);
      assert.equal(dry.code, EXIT.OK, `${label} dry: ${show(dry)}`);
      assert.equal(dry.stderr, '', `${label} dry stderr: ${show(dry)}`);
      assert.equal(dry.result?.writes, 0, `${label} dry writes: ${show(dry)}`);
      assert.deepEqual(snapshotBytes(sdir), beforeDry, `${label} dry mutated state`);

      const rs1 = await runWsr(root, home, ['status']);
      assert.equal(rs1.code, EXIT.OK, `${label} status #1: ${show(rs1)}`);
      assert.equal(noticeLines(rs1.stdout).length, 0, `${label} notice on stdout`);
      assert.equal(noticeLines(rs1.stderr).length, 1, `${label} expected 1 notice on stderr: ${show(rs1)}`);
      const fmt1 = readFormatJson(home);
      assert.equal(fmt1.formatVersion, stateMod.FORMAT_VERSION);
      assert.equal(fmt1.stateDirId, payload.stateDirId);
      assert.equal(fmt1.codeVersion, stateMod.CODE_VERSION);
      assert.equal(Object.prototype.hasOwnProperty.call(fmt1, 'switchNotice'), false);

      const snapHealed = snapshotBytes(sdir);
      const rs2 = await runWsr(root, home, ['status']);
      assert.equal(rs2.code, EXIT.OK, `${label} status #2: ${show(rs2)}`);
      assert.equal(rs2.stderr, '', `${label} status #2 stderr: ${show(rs2)}`);
      assert.equal(rs2.result?.writes, 0, `${label} status #2 writes: ${show(rs2)}`);
      assert.deepEqual(snapshotBytes(sdir), snapHealed);
    }

    // 2) Silent tick heals missing/unreadable codeVersion forward and sets switchNotice: true for next interactive status.
    for (const [tag, payload] of [['missing', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(47) }], ['bad', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(48), codeVersion: 'bad' }]]) {
      const home = newHome(root, `o1-heal-tick-${tag}`);
      const sdir = stateDirOf(home);
      writeFileRel(sdir, 'format.json', payload);

      const rt = await runWsr(root, home, ['tick']);
      assert.equal(rt.code, EXIT.OK, `${tag} tick: ${show(rt)}`);
      assert.equal(rt.stdout + rt.stderr, '', `${tag} tick must be silent: ${show(rt)}`);
      const fmtT = readFormatJson(home);
      assert.equal(fmtT.formatVersion, stateMod.FORMAT_VERSION);
      assert.equal(fmtT.stateDirId, payload.stateDirId);
      assert.equal(fmtT.codeVersion, stateMod.CODE_VERSION);
      assert.equal(fmtT.switchNotice, true);

      const rs = await runWsr(root, home, ['status']);
      assert.equal(rs.code, EXIT.OK, `${tag} post-tick status: ${show(rs)}`);
      assert.equal(noticeLines(rs.stdout).length, 0);
      assert.equal(noticeLines(rs.stderr).length, 1, `${tag} expected 1 notice: ${show(rs)}`);
      const fmtS = readFormatJson(home);
      assert.equal(fmtS.formatVersion, stateMod.FORMAT_VERSION);
      assert.equal(fmtS.codeVersion, stateMod.CODE_VERSION);
      assert.equal(Object.prototype.hasOwnProperty.call(fmtS, 'switchNotice'), false);
    }
  });
});

test('v5 runtime manifest: bumping plugin.json version to 2.1.0 against 2.0.0 state updates codeVersion and notifies once', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const cli210 = copyPluginCli(root, 'v210', { version: '2.1.0' });
    const home = newHome(root, 'manifest-bump');
    const sdir = stateDirOf(home);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(60), codeVersion: '2.0.0' });

    const r1 = await runWsr(root, home, ['status'], { cliUrl: cli210 });
    assert.equal(r1.code, EXIT.OK, show(r1));
    assert.equal(noticeLines(r1.stdout).length, 0, 'notice must not appear on stdout');
    assert.equal(noticeLines(r1.stderr).length, 1, `expected 1 notice on stderr: ${show(r1)}`);
    const fmt = readFormatJson(home);
    assert.equal(fmt.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(fmt.stateDirId, uid(60));
    assert.equal(fmt.codeVersion, '2.1.0');
    assert.equal(Object.prototype.hasOwnProperty.call(fmt, 'switchNotice'), false);

    const beforeSecond = snapshotBytes(sdir);
    const r2 = await runWsr(root, home, ['status'], { cliUrl: cli210 });
    assert.equal(r2.code, EXIT.OK, show(r2));
    assert.equal(r2.stderr, '', show(r2));
    assert.equal(r2.result?.writes, 0, show(r2));
    assert.deepEqual(snapshotBytes(sdir), beforeSecond);
  });
});

test('v5 missing or broken plugin.json never fails host set, status, or tick and skips codeVersion handling', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const variants = [
      ['deleted', copyPluginCli(root, 'manifest-deleted', null)],
      ['broken-json', copyPluginCli(root, 'manifest-broken', '{broken')],
      ['invalid-semver', copyPluginCli(root, 'manifest-bad-ver', { version: 'not-a-semver' })],
    ];

    for (const [label, cliUrl] of variants) {
      // 1) Fresh state: host set succeeds, format.json omits codeVersion; status & tick succeed with 0 writes and 0 notices.
      const freshHome = newHome(root, `no-manifest-fresh-${label}`);
      const rHost = await runWsr(root, freshHome, ['host', 'set', 'computer-a'], { cliUrl, routes: COMPUTERS_ROUTE });
      assert.equal(rHost.code, EXIT.OK, `${label} host set: ${show(rHost)}`);
      assert.equal(rHost.stderr, '', `${label} host set stderr: ${show(rHost)}`);
      const fmtFresh = readFormatJson(freshHome);
      assert.equal(fmtFresh.formatVersion, stateMod.FORMAT_VERSION);
      assert.match(fmtFresh.stateDirId, UUID_RE);
      assert.equal(Object.prototype.hasOwnProperty.call(fmtFresh, 'codeVersion'), false, `${label}: fresh format.json must omit codeVersion when manifest version is null`);
      assert.equal(Object.prototype.hasOwnProperty.call(fmtFresh, 'switchNotice'), false);

      const snapFresh = snapshotBytes(stateDirOf(freshHome));
      const rStatus = await runWsr(root, freshHome, ['status'], { cliUrl });
      assert.equal(rStatus.code, EXIT.OK, `${label} status: ${show(rStatus)}`);
      assert.equal(rStatus.stderr, '', `${label} status stderr: ${show(rStatus)}`);
      assert.equal(rStatus.result?.writes, 0, `${label} status writes: ${show(rStatus)}`);
      assert.deepEqual(snapshotBytes(stateDirOf(freshHome)), snapFresh);

      const rTick = await runWsr(root, freshHome, ['tick'], { cliUrl });
      assert.equal(rTick.code, EXIT.OK, `${label} tick: ${show(rTick)}`);
      assert.equal(rTick.stdout + rTick.stderr, '', `${label} tick output: ${show(rTick)}`);
      assert.equal(rTick.result?.writes, 0, `${label} tick writes: ${show(rTick)}`);
      assert.deepEqual(snapshotBytes(stateDirOf(freshHome)), snapFresh);

      // 2) Existing state with older codeVersion and pending switchNotice: untouched, 0 writes, 0 notices.
      const existingHome = newHome(root, `no-manifest-existing-${label}`);
      const sdir = stateDirOf(existingHome);
      writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(61), codeVersion: '1.0.0', switchNotice: true });
      const snapExisting = snapshotBytes(sdir);

      const rTick2 = await runWsr(root, existingHome, ['tick'], { cliUrl });
      assert.equal(rTick2.code, EXIT.OK, `${label} existing tick: ${show(rTick2)}`);
      assert.equal(rTick2.stdout + rTick2.stderr, '', `${label} existing tick output: ${show(rTick2)}`);
      assert.equal(rTick2.result?.writes, 0, `${label} existing tick writes: ${show(rTick2)}`);
      assert.deepEqual(snapshotBytes(sdir), snapExisting);

      const rStatus2 = await runWsr(root, existingHome, ['status'], { cliUrl });
      assert.equal(rStatus2.code, EXIT.OK, `${label} existing status: ${show(rStatus2)}`);
      assert.equal(rStatus2.stderr, '', `${label} existing status stderr: ${show(rStatus2)}`);
      assert.equal(rStatus2.result?.writes, 0, `${label} existing status writes: ${show(rStatus2)}`);
      assert.deepEqual(snapshotBytes(sdir), snapExisting);
    }
  });
});

test('v5 forward-only codeVersion: alternating neu (2.1.0) -> alt (1.5.0) -> neu (2.1.0) preserves higher version and switchNotice and notifies once', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const neuCli = copyPluginCli(root, 'neu-210', { version: '2.1.0' });
    const altCli = copyPluginCli(root, 'alt-150', { version: '1.5.0' });
    const home = newHome(root, 'alt-neu-alt');
    const sdir = stateDirOf(home);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(62), codeVersion: '1.0.0' });

    // 1) neu (2.1.0) runs tick: updates codeVersion to 2.1.0, sets switchNotice: true, 0 stderr.
    const tNeu = await runWsr(root, home, ['tick'], { cliUrl: neuCli });
    assert.equal(tNeu.code, EXIT.OK, show(tNeu));
    assert.equal(tNeu.stdout + tNeu.stderr, '', show(tNeu));
    const fmtAfterNeuTick = readFormatJson(home);
    assert.equal(fmtAfterNeuTick.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(fmtAfterNeuTick.codeVersion, '2.1.0');
    assert.equal(fmtAfterNeuTick.switchNotice, true);

    const snapBeforeAlt = snapshotBytes(sdir);

    // 2) alt (1.5.0) runs tick and then status: codeVersion stays 2.1.0, switchNotice stays true, 0 writes, 0 notices.
    const tAlt = await runWsr(root, home, ['tick'], { cliUrl: altCli });
    assert.equal(tAlt.code, EXIT.OK, show(tAlt));
    assert.equal(tAlt.stdout + tAlt.stderr, '', show(tAlt));
    assert.equal(tAlt.result?.writes, 0, show(tAlt));
    assert.deepEqual(snapshotBytes(sdir), snapBeforeAlt);

    const sAlt = await runWsr(root, home, ['status'], { cliUrl: altCli });
    assert.equal(sAlt.code, EXIT.OK, show(sAlt));
    assert.equal(sAlt.stderr, '', show(sAlt));
    assert.equal(noticeLines(sAlt.stdout + sAlt.stderr).length, 0, show(sAlt));
    assert.equal(sAlt.result?.writes, 0, show(sAlt));
    assert.deepEqual(snapshotBytes(sdir), snapBeforeAlt);
    assert.equal(readFormatJson(home).codeVersion, '2.1.0');
    assert.equal(readFormatJson(home).switchNotice, true);

    // 3) neu (2.1.0) runs status: prints UPDATE_NOTICE exactly once on stderr, clears switchNotice, codeVersion stays 2.1.0.
    const sNeu1 = await runWsr(root, home, ['status'], { cliUrl: neuCli });
    assert.equal(sNeu1.code, EXIT.OK, show(sNeu1));
    assert.equal(noticeLines(sNeu1.stdout).length, 0, 'notice must not go to stdout');
    assert.equal(noticeLines(sNeu1.stderr).length, 1, `expected 1 notice on stderr: ${show(sNeu1)}`);
    const fmtAfterNeuStatus = readFormatJson(home);
    assert.equal(fmtAfterNeuStatus.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(fmtAfterNeuStatus.codeVersion, '2.1.0');
    assert.equal(Object.prototype.hasOwnProperty.call(fmtAfterNeuStatus, 'switchNotice'), false, 'switchNotice must be cleared');

    // 4) neu (2.1.0) runs status again: 0 notices, 0 writes, codeVersion stays 2.1.0.
    const snapDone = snapshotBytes(sdir);
    const sNeu2 = await runWsr(root, home, ['status'], { cliUrl: neuCli });
    assert.equal(sNeu2.code, EXIT.OK, show(sNeu2));
    assert.equal(sNeu2.stderr, '', show(sNeu2));
    assert.equal(noticeLines(sNeu2.stdout + sNeu2.stderr).length, 0, show(sNeu2));
    assert.equal(sNeu2.result?.writes, 0, show(sNeu2));
    assert.deepEqual(snapshotBytes(sdir), snapDone);
    assert.equal(readFormatJson(home).codeVersion, '2.1.0');
  });
});

test('v5 semver numeric ordering: 2.0.10 > 2.0.2 (upgrades forward, never downgrades back)', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const cli202 = copyPluginCli(root, 'v202', { version: '2.0.2' });
    const cli2010 = copyPluginCli(root, 'v2010', { version: '2.0.10' });
    const home = newHome(root, 'semver-numeric');
    const sdir = stateDirOf(home);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(63), codeVersion: '2.0.2' });

    // 2.0.10 > 2.0.2: status updates codeVersion to 2.0.10 and prints notice once.
    const up = await runWsr(root, home, ['status'], { cliUrl: cli2010 });
    assert.equal(up.code, EXIT.OK, show(up));
    assert.equal(noticeLines(up.stdout).length, 0);
    assert.equal(noticeLines(up.stderr).length, 1, `expected 1 notice for 2.0.2 -> 2.0.10: ${show(up)}`);
    const fmtUp = readFormatJson(home);
    assert.equal(fmtUp.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(fmtUp.codeVersion, '2.0.10');
    assert.equal(Object.prototype.hasOwnProperty.call(fmtUp, 'switchNotice'), false);

    // 2.0.2 < 2.0.10: tick and status must leave 2.0.10 untouched with 0 writes and 0 notices.
    const snap = snapshotBytes(sdir);
    const downTick = await runWsr(root, home, ['tick'], { cliUrl: cli202 });
    assert.equal(downTick.code, EXIT.OK, show(downTick));
    assert.equal(downTick.stdout + downTick.stderr, '', show(downTick));
    assert.equal(downTick.result?.writes, 0, show(downTick));
    assert.deepEqual(snapshotBytes(sdir), snap);

    const downStatus = await runWsr(root, home, ['status'], { cliUrl: cli202 });
    assert.equal(downStatus.code, EXIT.OK, show(downStatus));
    assert.equal(downStatus.stderr, '', show(downStatus));
    assert.equal(downStatus.result?.writes, 0, show(downStatus));
    assert.deepEqual(snapshotBytes(sdir), snap);
  });
});

// ---------------------------------------------------------------------------
// 5. Concurrency / re-entry
// ---------------------------------------------------------------------------

test('O1 concurrency: 3 concurrent calls (status, tick, status) print update notice at most once', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const home = newHome(root, 'o1-concurrent');
    const sdir = stateDirOf(home);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(50), codeVersion: '1.0.0' });

    const p1 = startWsr(root, home, ['status']);
    const p2 = startWsr(root, home, ['tick']);
    const p3 = startWsr(root, home, ['status']);
    const [r1, rt, r3] = await Promise.all([p1.done, p2.done, p3.done]);

    assert.equal(r1.code, EXIT.OK, `status #1: ${show(r1)}`);
    assert.equal(r3.code, EXIT.OK, `status #2: ${show(r3)}`);
    assert.ok(rt.code === EXIT.OK || rt.code === EXIT.REJECTED, `tick must exit 0 or 7: ${show(rt)}`);
    assert.equal(rt.stdout + rt.stderr, '', `tick must remain silent: ${show(rt)}`);
    assert.equal(noticeLines(r1.stdout).length, 0);
    assert.equal(noticeLines(r3.stdout).length, 0);

    const concurrentNotices = noticeLines(r1.stderr).length + noticeLines(r3.stderr).length + noticeLines(rt.stderr).length;
    assert.ok(concurrentNotices <= 1, `notice printed ${concurrentNotices} times across concurrent runs`);

    const fmtAfter = readFormatJson(home);
    if (fmtAfter.codeVersion === stateMod.CODE_VERSION && !fmtAfter.switchNotice) {
      assert.equal(concurrentNotices, 1, 'notice was cleared without being printed');
      const follow = await spawnWsr(root, home, ['status']);
      assert.equal(follow.code, EXIT.OK, show(follow));
      assert.equal(noticeLines(follow.stdout + follow.stderr).length, 0, 'follow-up must not repeat notice');
    } else {
      // If both status calls deferred while tick held the lock, the notice must still be delivered once on next status.
      assert.equal(concurrentNotices, 0);
      const follow = await spawnWsr(root, home, ['status']);
      assert.equal(follow.code, EXIT.OK, show(follow));
      assert.equal(noticeLines(follow.stderr).length, 1, `deferred notice must be printed once: ${show(follow)}`);
      const follow2 = await spawnWsr(root, home, ['status']);
      assert.equal(follow2.code, EXIT.OK, show(follow2));
      assert.equal(noticeLines(follow2.stdout + follow2.stderr).length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. v6 full format gate, unlock gate, pre-delivery codeVersion sync, strict semver
// ---------------------------------------------------------------------------

const DUE_RETRY_NOW = T0 + 15 * 60 * 1000;

function makeDueOutboxRetry(eventId, targetId, atMs = T0) {
  const msg = buildMessage({
    typ: 'MSG', eventId, projectId: '-', from: '-', target: targetId, roleId: '-', name: 'Sender', text: 'pending retry',
  });
  const at = new Date(atMs).toISOString();
  return {
    formatVersion: stateMod.FORMAT_VERSION,
    eventId,
    typ: 'MSG',
    kind: 'free',
    projectId: '-',
    target: { sessionId: targetId, name: 'Target' },
    header: msg.header,
    body: msg.body,
    createdAt: at,
    firstAttemptAt: at,
    deadlineAt: new Date(atMs + 60 * 60 * 1000).toISOString(),
    attempts: [{ k: 1, at, endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    state: 'OPEN',
    endState: null,
    log: [],
  };
}

test('v6 full gate: due outbox retry (429) with corrupt projects/*.json exits 5 with 0 writes and 0 REST on tick, status, and host set', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const codeVer = typeof stateMod.CODE_VERSION === 'string' && stateMod.CODE_VERSION ? stateMod.CODE_VERSION : '2.0.0';
    const home = newHome(root, 'v6-due-corrupt-proj');
    const sdir = stateDirOf(home);
    const eventId = uid(71);
    const targetId = uid(72);
    const projId = uid(73);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(70), codeVersion: codeVer });
    writeFileRel(sdir, 'config.json', { formatVersion: stateMod.FORMAT_VERSION, hostComputerId: 'computer-a' });
    writeFileRel(sdir, `outbox/${eventId}.json`, makeDueOutboxRetry(eventId, targetId, T0));
    writeFileRel(sdir, `projects/${projId}.json`, '{corrupt project json');

    const before = snapshotBytes(sdir);
    const routes = {
      ...COMPUTERS_ROUTE,
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: {} },
    };

    const rt = await runWsr(root, home, ['tick'], { now: DUE_RETRY_NOW, routes });
    assert.equal(rt.code, EXIT.VERSION, `tick: ${show(rt)}`);
    assert.equal(rt.stdout, '', `tick stdout: ${show(rt)}`);
    assert.equal(rt.stderr, '', `tick stderr: ${show(rt)}`);
    assert.equal(rt.result?.writes, 0, `tick writes: ${show(rt)}`);
    assert.deepEqual(rt.calls, [], 'tick must make 0 REST calls');
    assert.deepEqual(snapshotBytes(sdir), before, 'tick must leave state byte-identical');

    const rs = await runWsr(root, home, ['status'], { now: DUE_RETRY_NOW, routes });
    assert.equal(rs.code, EXIT.VERSION, `status: ${show(rs)}`);
    assert.match(rs.stderr, /FORMATVERSION/, `status stderr: ${show(rs)}`);
    assert.equal(rs.result?.writes, 0, `status writes: ${show(rs)}`);
    assert.deepEqual(rs.calls, [], 'status must make 0 REST calls');
    assert.deepEqual(snapshotBytes(sdir), before, 'status must leave state byte-identical');

    const rh = await runWsr(root, home, ['host', 'set', 'computer-a'], { now: DUE_RETRY_NOW, routes });
    assert.equal(rh.code, EXIT.VERSION, `host set: ${show(rh)}`);
    assert.match(rh.stderr, /FORMATVERSION/, `host set stderr: ${show(rh)}`);
    assert.equal(rh.result?.writes, 0, `host set writes: ${show(rh)}`);
    assert.deepEqual(rh.calls, [], 'host set must make 0 REST calls (0 GET)');
    assert.deepEqual(snapshotBytes(sdir), before, 'host set must leave state byte-identical');
  });
});

test('v6 full gate: due outbox retry (429) with formatVersion 3 projects/*.json exits 5 with 0 writes and 0 REST on tick, status, and host set; bad/v3 sessions/*.json blocks host set; stateDirId required only in format.json', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const codeVer = typeof stateMod.CODE_VERSION === 'string' && stateMod.CODE_VERSION ? stateMod.CODE_VERSION : '2.0.0';

    // 1) Due outbox retry (429) + formatVersion 3 projects/*.json
    const home = newHome(root, 'v6-due-v3-proj');
    const sdir = stateDirOf(home);
    const eventId = uid(75);
    const targetId = uid(76);
    const projId = uid(77);
    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(74), codeVersion: codeVer });
    writeFileRel(sdir, 'config.json', { formatVersion: stateMod.FORMAT_VERSION, hostComputerId: 'computer-a' });
    writeFileRel(sdir, `outbox/${eventId}.json`, makeDueOutboxRetry(eventId, targetId, T0));
    writeFileRel(sdir, `projects/${projId}.json`, {
      formatVersion: stateMod.FORMAT_VERSION + 1, projectId: projId, name: 'Future', status: 'ACTIVE', slots: [],
    });

    const before = snapshotBytes(sdir);
    const routes = {
      ...COMPUTERS_ROUTE,
      [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: {} },
    };

    const rt = await runWsr(root, home, ['tick'], { now: DUE_RETRY_NOW, routes });
    assert.equal(rt.code, EXIT.VERSION, `tick: ${show(rt)}`);
    assert.equal(rt.stdout, '', `tick stdout: ${show(rt)}`);
    assert.equal(rt.stderr, '', `tick stderr: ${show(rt)}`);
    assert.equal(rt.result?.writes, 0, `tick writes: ${show(rt)}`);
    assert.deepEqual(rt.calls, [], 'tick must make 0 REST calls');
    assert.deepEqual(snapshotBytes(sdir), before, 'tick must leave state byte-identical');

    const rs = await runWsr(root, home, ['status'], { now: DUE_RETRY_NOW, routes });
    assert.equal(rs.code, EXIT.VERSION, `status: ${show(rs)}`);
    assert.match(rs.stderr, /FORMATVERSION/, `status stderr: ${show(rs)}`);
    assert.equal(rs.result?.writes, 0, `status writes: ${show(rs)}`);
    assert.deepEqual(rs.calls, [], 'status must make 0 REST calls');
    assert.deepEqual(snapshotBytes(sdir), before, 'status must leave state byte-identical');

    const rh = await runWsr(root, home, ['host', 'set', 'computer-a'], { now: DUE_RETRY_NOW, routes });
    assert.equal(rh.code, EXIT.VERSION, `host set: ${show(rh)}`);
    assert.match(rh.stderr, /FORMATVERSION/, `host set stderr: ${show(rh)}`);
    assert.equal(rh.result?.writes, 0, `host set writes: ${show(rh)}`);
    assert.deepEqual(rh.calls, [], 'host set must make 0 REST calls (0 GET)');
    assert.deepEqual(snapshotBytes(sdir), before, 'host set must leave state byte-identical');

    // 2) Bad/Format-3 sessions/*.json on host set -> Exit 5, 0 writes, 0 REST calls (0 GET)
    const badSessions = [
      ['corrupt', '{broken session json'],
      ['v3', { formatVersion: stateMod.FORMAT_VERSION + 1, membership: null, ledger: {} }],
    ];
    for (const [label, payload] of badSessions) {
      const sHome = newHome(root, `v6-bad-session-host-${label}`);
      const sState = stateDirOf(sHome);
      writeFileRel(sState, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(78), codeVersion: codeVer });
      writeFileRel(sState, `sessions/${uid(79)}.json`, payload);
      const snap = snapshotBytes(sState);

      const r = await runWsr(root, sHome, ['host', 'set', 'computer-a'], { routes: COMPUTERS_ROUTE });
      assert.equal(r.code, EXIT.VERSION, `sessions:${label} host set: ${show(r)}`);
      assert.match(r.stderr, /FORMATVERSION/, `sessions:${label} host set stderr: ${show(r)}`);
      assert.equal(r.result?.writes, 0, `sessions:${label} host set writes: ${show(r)}`);
      assert.deepEqual(r.calls, [], `sessions:${label} host set must make 0 REST calls (0 GET)`);
      assert.deepEqual(snapshotBytes(sState), snap, `sessions:${label} host set mutated state`);
    }

    // 3) stateDirId is required ONLY in format.json (omitting it in config/projects/outbox/sessions is accepted)
    const noIdHome = newHome(root, 'v6-statedirid-format-only');
    const noIdDir = stateDirOf(noIdHome);
    writeFileRel(noIdDir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(80), codeVersion: codeVer });
    writeFileRel(noIdDir, 'config.json', { formatVersion: stateMod.FORMAT_VERSION, hostComputerId: 'computer-a' });
    writeFileRel(noIdDir, `sessions/${uid(81)}.json`, { formatVersion: stateMod.FORMAT_VERSION, membership: null, ledger: {} });
    writeFileRel(noIdDir, `projects/${uid(82)}.json`, {
      formatVersion: stateMod.FORMAT_VERSION, projectId: uid(82), name: 'NoStateDirId', status: 'ACTIVE',
      stateHost: 'computer-a', main: { roleId: uid(83), sessionId: uid(81) }, slots: [], questions: [], ledger: {},
    });
    writeFileRel(noIdDir, `outbox/${uid(84)}.json`, {
      formatVersion: stateMod.FORMAT_VERSION, eventId: uid(84), typ: 'MSG', kind: 'free',
      target: { sessionId: uid(85), name: 'Done' }, header: '[wsr/1 MSG]', body: 'done',
      createdAt: new Date(T0).toISOString(), firstAttemptAt: new Date(T0).toISOString(),
      deadlineAt: new Date(T0 + 3600000).toISOString(), attempts: [], state: 'DONE', endState: 'CONFIRMED', log: [],
    });
    const noIdSnap = snapshotBytes(noIdDir);

    const okStatus = await runWsr(root, noIdHome, ['status']);
    assert.equal(okStatus.code, EXIT.OK, show(okStatus));
    assert.equal(okStatus.stderr, '', show(okStatus));
    assert.equal(okStatus.result?.writes, 0, show(okStatus));
    assert.deepEqual(snapshotBytes(noIdDir), noIdSnap);

    const okTick = await runWsr(root, noIdHome, ['tick']);
    assert.equal(okTick.code, EXIT.OK, show(okTick));
    assert.equal(okTick.stdout + okTick.stderr, '', show(okTick));
    assert.equal(okTick.result?.writes, 0, show(okTick));
    assert.deepEqual(snapshotBytes(noIdDir), noIdSnap);
  });
});

test('v6 pre-delivery codeVersion sync: due outbox retry with missing FACTORY_API_KEY and outdated codeVersion still updates locally and prints UPDATE_NOTICE on status', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    // 1) tick: Exit 1 (NO_KEY, silent stderr), 0 REST, codeVersion updated to CODE_VERSION and switchNotice: true written locally
    const tickHome = newHome(root, 'v6-nokey-tick');
    const tickDir = stateDirOf(tickHome);
    const ev1 = uid(101);
    const tgt1 = uid(102);
    writeFileRel(tickDir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(100), codeVersion: '1.0.0' });
    writeFileRel(tickDir, `outbox/${ev1}.json`, makeDueOutboxRetry(ev1, tgt1, T0));
    const outboxBefore1 = fs.readFileSync(path.join(tickDir, 'outbox', `${ev1}.json`), 'utf8');

    const rt = await runWsr(root, tickHome, ['tick'], {
      now: DUE_RETRY_NOW,
      noKey: true,
      routes: { [`POST /api/v0/sessions/${tgt1}/messages`]: { status: 200, json: {} } },
    });
    assert.equal(rt.code, EXIT.FAIL, `tick: ${show(rt)}`);
    assert.equal(rt.stdout, '', `tick stdout must be silent: ${show(rt)}`);
    assert.equal(rt.stderr, '', `tick stderr must be silent: ${show(rt)}`);
    assert.deepEqual(rt.calls, [], 'tick must make 0 REST calls without key');
    const fmtTick = readFormatJson(tickHome);
    assert.equal(fmtTick.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(fmtTick.stateDirId, uid(100));
    assert.equal(fmtTick.codeVersion, stateMod.CODE_VERSION);
    assert.equal(fmtTick.switchNotice, true);
    assert.equal(fs.readFileSync(path.join(tickDir, 'outbox', `${ev1}.json`), 'utf8'), outboxBefore1, 'outbox event must remain untouched without key');

    // 2) status: Exit 1 (NO_KEY), 0 REST, codeVersion updated to CODE_VERSION and UPDATE_NOTICE printed on stderr
    const statusHome = newHome(root, 'v6-nokey-status');
    const statusDir = stateDirOf(statusHome);
    const ev2 = uid(104);
    const tgt2 = uid(105);
    writeFileRel(statusDir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(103), codeVersion: '1.0.0' });
    writeFileRel(statusDir, `outbox/${ev2}.json`, makeDueOutboxRetry(ev2, tgt2, T0));
    const outboxBefore2 = fs.readFileSync(path.join(statusDir, 'outbox', `${ev2}.json`), 'utf8');

    const rs = await runWsr(root, statusHome, ['status'], {
      now: DUE_RETRY_NOW,
      noKey: true,
      routes: { [`POST /api/v0/sessions/${tgt2}/messages`]: { status: 200, json: {} } },
    });
    assert.equal(rs.code, EXIT.FAIL, `status: ${show(rs)}`);
    assert.deepEqual(rs.calls, [], 'status must make 0 REST calls without key');
    assert.equal(noticeLines(rs.stdout).length, 0, 'notice must not appear on stdout');
    assert.equal(noticeLines(rs.stderr).length, 1, `expected 1 UPDATE_NOTICE on stderr: ${show(rs)}`);
    assert.match(rs.stderr, /NO_KEY/, `expected NO_KEY on stderr: ${show(rs)}`);
    const fmtStatus = readFormatJson(statusHome);
    assert.equal(fmtStatus.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(fmtStatus.stateDirId, uid(103));
    assert.equal(fmtStatus.codeVersion, stateMod.CODE_VERSION);
    assert.equal(Object.prototype.hasOwnProperty.call(fmtStatus, 'switchNotice'), false, 'switchNotice must not be left set');
    assert.equal(fs.readFileSync(path.join(statusDir, 'outbox', `${ev2}.json`), 'utf8'), outboxBefore2, 'outbox event must remain untouched without key');

    // Follow-up status without key does not repeat UPDATE_NOTICE
    const rs2 = await runWsr(root, statusHome, ['status'], { now: DUE_RETRY_NOW, noKey: true });
    assert.equal(rs2.code, EXIT.FAIL, `status #2: ${show(rs2)}`);
    assert.equal(noticeLines(rs2.stdout + rs2.stderr).length, 0, `notice must not repeat: ${show(rs2)}`);
    assert.match(rs2.stderr, /NO_KEY/);
  });
});

test('v6 strict semver: leading zeros are rejected in format.json (healed to CODE_VERSION with 1 notice) and in plugin.json (treated as null, exit 0)', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    // 1) readCodeVersion() rejects leading zeros and accepts strict X.Y.Z
    for (const bad of ['02.0.0', '2.00.0', '2.0.01']) {
      const p = path.join(root, `lead-${bad}.json`);
      fs.writeFileSync(p, JSON.stringify({ version: bad }), 'utf8');
      assert.equal(stateMod.readCodeVersion(p), null, `readCodeVersion must reject "${bad}"`);
    }
    const zeroPath = path.join(root, 'valid-zero.json');
    fs.writeFileSync(zeroPath, JSON.stringify({ version: '0.0.0' }), 'utf8');
    assert.equal(stateMod.readCodeVersion(zeroPath), '0.0.0');

    // 2) format.json with leading-zero codeVersion ("02.0.0", "2.00.0", "2.0.01") is treated as 0.0.0, healed to CODE_VERSION, notice once
    for (const [idx, badVer] of ['02.0.0', '2.00.0', '2.0.01'].entries()) {
      const home = newHome(root, `v6-lead-fmt-${idx}`);
      const sdir = stateDirOf(home);
      writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(110 + idx), codeVersion: badVer });

      const s1 = await runWsr(root, home, ['status']);
      assert.equal(s1.code, EXIT.OK, `${badVer} status #1: ${show(s1)}`);
      assert.equal(noticeLines(s1.stdout).length, 0, `${badVer}: notice must not go to stdout`);
      assert.equal(noticeLines(s1.stderr).length, 1, `${badVer}: expected 1 notice on stderr: ${show(s1)}`);
      const fmt1 = readFormatJson(home);
      assert.equal(fmt1.formatVersion, stateMod.FORMAT_VERSION);
      assert.equal(fmt1.stateDirId, uid(110 + idx));
      assert.equal(fmt1.codeVersion, stateMod.CODE_VERSION);
      assert.equal(Object.prototype.hasOwnProperty.call(fmt1, 'switchNotice'), false);

      const snap = snapshotBytes(sdir);
      const s2 = await runWsr(root, home, ['status']);
      assert.equal(s2.code, EXIT.OK, `${badVer} status #2: ${show(s2)}`);
      assert.equal(s2.stderr, '', `${badVer} status #2 stderr: ${show(s2)}`);
      assert.equal(s2.result?.writes, 0, `${badVer} status #2 writes: ${show(s2)}`);
      assert.deepEqual(snapshotBytes(sdir), snap);
    }

    // 3) plugin.json with "02.0.0" is treated as null and never fails commands (exit 0, skips codeVersion handling)
    const cliLead = copyPluginCli(root, 'manifest-lead-zero', { version: '02.0.0' });
    const freshHome = newHome(root, 'v6-lead-plugin-fresh');
    const rHost = await runWsr(root, freshHome, ['host', 'set', 'computer-a'], { cliUrl: cliLead, routes: COMPUTERS_ROUTE });
    assert.equal(rHost.code, EXIT.OK, show(rHost));
    assert.equal(rHost.stderr, '', show(rHost));
    const fmtFresh = readFormatJson(freshHome);
    assert.equal(fmtFresh.formatVersion, stateMod.FORMAT_VERSION);
    assert.equal(Object.prototype.hasOwnProperty.call(fmtFresh, 'codeVersion'), false, 'leading-zero plugin.json must omit codeVersion');

    const snapFresh = snapshotBytes(stateDirOf(freshHome));
    const rStatus = await runWsr(root, freshHome, ['status'], { cliUrl: cliLead });
    assert.equal(rStatus.code, EXIT.OK, show(rStatus));
    assert.equal(rStatus.stderr, '', show(rStatus));
    assert.equal(rStatus.result?.writes, 0, show(rStatus));
    assert.deepEqual(snapshotBytes(stateDirOf(freshHome)), snapFresh);

    const rTick = await runWsr(root, freshHome, ['tick'], { cliUrl: cliLead });
    assert.equal(rTick.code, EXIT.OK, show(rTick));
    assert.equal(rTick.stdout + rTick.stderr, '', show(rTick));
    assert.equal(rTick.result?.writes, 0, show(rTick));
    assert.deepEqual(snapshotBytes(stateDirOf(freshHome)), snapFresh);

    const existingHome = newHome(root, 'v6-lead-plugin-existing');
    const existingDir = stateDirOf(existingHome);
    writeFileRel(existingDir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(115), codeVersion: '1.0.0', switchNotice: true });
    const snapExisting = snapshotBytes(existingDir);

    const rStatusEx = await runWsr(root, existingHome, ['status'], { cliUrl: cliLead });
    assert.equal(rStatusEx.code, EXIT.OK, show(rStatusEx));
    assert.equal(rStatusEx.stderr, '', show(rStatusEx));
    assert.equal(rStatusEx.result?.writes, 0, show(rStatusEx));
    assert.deepEqual(snapshotBytes(existingDir), snapExisting);
  });
});

// ---------------------------------------------------------------------------
// 7. v7 case-insensitive .json gate, pre-sync catalog check, single full scan
// ---------------------------------------------------------------------------

test('v7 case-insensitive .json: uppercase .JSON in outbox/ or sessions/ blocks tick (with due 429 retry) and start with exit 5, 0 writes, 0 REST, byte-identical', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const codeVer = typeof stateMod.CODE_VERSION === 'string' && stateMod.CODE_VERSION ? stateMod.CODE_VERSION : '2.0.0';
    const cases = [
      ['outbox:corrupt.JSON', 'outbox/corrupt.JSON', '{corrupt uppercase json'],
      ['outbox:v3.JSON', 'outbox/v3.JSON', {
        formatVersion: stateMod.FORMAT_VERSION + 1, eventId: uid(120), typ: 'MSG', state: 'OPEN', endState: null, attempts: [],
      }],
      ['sessions:corrupt.JSON', 'sessions/corrupt.JSON', '{corrupt uppercase session'],
      ['sessions:v3.JSON', 'sessions/v3.JSON', { formatVersion: stateMod.FORMAT_VERSION + 1, membership: null, ledger: {} }],
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const [label, badRel, badPayload] = cases[i];
      const home = newHome(root, `v7-upper-json-${i}`);
      const sdir = stateDirOf(home);
      const eventId = uid(121 + i * 3);
      const targetId = uid(122 + i * 3);
      const mainId = uid(123 + i * 3);

      writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId: uid(150 + i), codeVersion: codeVer });
      writeFileRel(sdir, 'config.json', { formatVersion: stateMod.FORMAT_VERSION, hostComputerId: 'computer-a' });
      writeFileRel(sdir, `outbox/${eventId}.json`, makeDueOutboxRetry(eventId, targetId, T0));
      writeFileRel(sdir, badRel, badPayload);

      const before = snapshotBytes(sdir);
      const routes = {
        ...COMPUTERS_ROUTE,
        'GET /api/v0/sessions/workstreams/home': {
          status: 200,
          json: {
            workstreams: [{ sessionId: mainId, title: 'StartProj', status: 'running', access: 'owner' }],
            pagination: { hasMore: false, nextCursor: null },
          },
        },
        [`GET /api/v0/sessions/${mainId}`]: {
          status: 200,
          json: { sessionId: mainId, title: 'StartProj', status: 'running', computerId: 'computer-a' },
        },
        [`POST /api/v0/sessions/${targetId}/messages`]: { status: 200, json: {} },
      };

      const rt = await runWsr(root, home, ['tick'], { now: DUE_RETRY_NOW, routes });
      assert.equal(rt.code, EXIT.VERSION, `${label} tick: ${show(rt)}`);
      assert.equal(rt.stdout, '', `${label} tick stdout: ${show(rt)}`);
      assert.equal(rt.stderr, '', `${label} tick stderr: ${show(rt)}`);
      assert.equal(rt.result?.writes, 0, `${label} tick writes: ${show(rt)}`);
      assert.deepEqual(rt.calls, [], `${label} tick must make 0 REST calls`);
      assert.deepEqual(snapshotBytes(sdir), before, `${label} tick must leave state byte-identical`);

      const rs = await runWsr(root, home, ['start'], { now: DUE_RETRY_NOW, ownId: mainId, routes });
      assert.equal(rs.code, EXIT.VERSION, `${label} start: ${show(rs)}`);
      assert.match(rs.stderr, /FORMATVERSION/, `${label} start stderr: ${show(rs)}`);
      assert.equal(rs.result?.writes, 0, `${label} start writes: ${show(rs)}`);
      assert.deepEqual(rs.calls, [], `${label} start must make 0 REST calls`);
      assert.deepEqual(snapshotBytes(sdir), before, `${label} start must leave state byte-identical`);
    }
  });
});

test('v7 catalog check before codeVersion sync: team add --template with foreign-versioned catalog.json exits 5 with 0 writes, 0 REST, and leaves outdated codeVersion for next status', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    for (const [idx, badVer] of [2, 99].entries()) {
      const home = newHome(root, `v7-catalog-v${badVer}`);
      const sdir = stateDirOf(home);
      const stateDirId = uid(160 + idx);
      const projId = uid(165 + idx);
      const mainRole = uid(170 + idx);
      const mainId = uid(175 + idx);

      writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId, codeVersion: '1.0.0' });
      writeFileRel(sdir, 'config.json', { formatVersion: stateMod.FORMAT_VERSION, hostComputerId: 'computer-a' });
      writeFileRel(sdir, `projects/${projId}.json`, {
        formatVersion: stateMod.FORMAT_VERSION,
        projectId: projId,
        name: 'CatProj',
        status: 'ACTIVE',
        stateHost: 'computer-a',
        stateDirId,
        main: { roleId: mainRole, sessionId: mainId },
        slots: [],
        questions: [],
        ledger: {},
      });
      writeFileRel(sdir, 'catalog.json', {
        formatVersion: badVer,
        templates: [{ id: 'custom-role', title: 'Custom Role', text: 'Do focused work.' }],
      });

      const before = snapshotBytes(sdir);
      const r = await runWsr(
        root,
        home,
        ['team', 'add', '--template', 'core-development-partner', '--model', 'model-a', '--agent-model', 'model-a'],
        {
          ownId: mainId,
          fakeDroid: true,
          routes: { '*': { status: 200, json: {} } },
        },
      );

      assert.equal(r.code, EXIT.VERSION, `catalog v${badVer}: ${show(r)}`);
      assert.match(r.stderr, /FORMATVERSION/, `catalog v${badVer} stderr: ${show(r)}`);
      assert.equal(noticeLines(r.stdout + r.stderr).length, 0, `catalog v${badVer} must not emit update notice: ${show(r)}`);
      assert.equal(r.result?.writes, 0, `catalog v${badVer} writes: ${show(r)}`);
      assert.deepEqual(r.calls, [], `catalog v${badVer} must make 0 REST calls`);
      assert.deepEqual(snapshotBytes(sdir), before, `catalog v${badVer} must leave state byte-identical`);

      const fmtAfterReject = readFormatJson(home);
      assert.equal(fmtAfterReject.codeVersion, '1.0.0', `catalog v${badVer}: codeVersion must stay 1.0.0`);
      assert.equal(Object.prototype.hasOwnProperty.call(fmtAfterReject, 'switchNotice'), false, `catalog v${badVer}: switchNotice must not be set`);

      // After removing the invalid catalog.json, the next status prints UPDATE_NOTICE once on stderr and updates codeVersion.
      fs.rmSync(path.join(sdir, 'catalog.json'));
      const rs1 = await runWsr(root, home, ['status']);
      assert.equal(rs1.code, EXIT.OK, `catalog v${badVer} follow-up status #1: ${show(rs1)}`);
      assert.equal(noticeLines(rs1.stdout).length, 0, `catalog v${badVer}: notice must not go to stdout`);
      assert.equal(noticeLines(rs1.stderr).length, 1, `catalog v${badVer}: expected 1 UPDATE_NOTICE on stderr: ${show(rs1)}`);
      const fmtUpdated = readFormatJson(home);
      assert.equal(fmtUpdated.codeVersion, stateMod.CODE_VERSION);
      assert.notEqual(fmtUpdated.codeVersion, '1.0.0');
      assert.equal(Object.prototype.hasOwnProperty.call(fmtUpdated, 'switchNotice'), false);

      const rs2 = await runWsr(root, home, ['status']);
      assert.equal(rs2.code, EXIT.OK, `catalog v${badVer} follow-up status #2: ${show(rs2)}`);
      assert.equal(rs2.stderr, '', `catalog v${badVer} follow-up status #2 stderr: ${show(rs2)}`);
      assert.equal(rs2.result?.writes, 0, `catalog v${badVer} follow-up status #2 writes: ${show(rs2)}`);
    }
  });
});

test('v7 full scan once per command: tick with 12 restart seats, 200 completed outbox entries, and 10ms per outbox read notices main once in first tick with <= 200 outbox reads', { timeout: CASE_MS }, async () => {
  await withRoot(async (root) => {
    const codeVer = typeof stateMod.CODE_VERSION === 'string' && stateMod.CODE_VERSION ? stateMod.CODE_VERSION : '2.0.0';
    const home = newHome(root, 'v7-single-full-scan');
    const sdir = stateDirOf(home);
    const stateDirId = uid(180);
    const projId = uid(181);
    const mainRole = uid(182);
    const mainId = uid(183);
    const unclearRole = uid(212);

    writeFileRel(sdir, 'format.json', { formatVersion: stateMod.FORMAT_VERSION, stateDirId, codeVersion: codeVer });
    writeFileRel(sdir, 'config.json', { formatVersion: stateMod.FORMAT_VERSION, hostComputerId: 'computer-a' });

    const slots = [];
    for (let i = 1; i <= 11; i += 1) {
      slots.push({
        roleId: uid(200 + i),
        name: `ModelSeat-${i}`,
        source: { kind: 'existing', id: uid(220 + i) },
        sessionId: uid(220 + i),
        hostComputerId: 'computer-a',
        models: { orchestrator: 'model-a', agent: null },
        state: 'MODEL',
        workText: `task ${i}`,
        events: [],
      });
    }
    slots.push({
      roleId: unclearRole,
      name: 'UnclearSeat',
      source: { kind: 'template', id: 'core-development-partner' },
      sessionId: null,
      hostComputerId: null,
      models: { orchestrator: 'model-a', agent: 'model-a' },
      state: 'UNCLEAR',
      workText: 'unclear task',
      events: [],
    });

    writeFileRel(sdir, `projects/${projId}.json`, {
      formatVersion: stateMod.FORMAT_VERSION,
      projectId: projId,
      name: 'RestartScaleProj',
      status: 'ACTIVE',
      stateHost: 'computer-a',
      stateDirId,
      main: { roleId: mainRole, sessionId: mainId },
      slots,
      questions: [],
      ledger: {},
    });

    const createdAt = new Date(T0).toISOString();
    const deadlineAt = new Date(T0 + 60 * 60 * 1000).toISOString();
    const doneTarget = uid(299);
    for (let i = 1; i <= 200; i += 1) {
      const evId = uid(300 + i);
      writeFileRel(sdir, `outbox/${evId}.json`, {
        formatVersion: stateMod.FORMAT_VERSION,
        eventId: evId,
        typ: 'MSG',
        kind: 'free',
        target: { sessionId: doneTarget, name: 'Done' },
        header: `[wsr/1 MSG e=${evId}]`,
        body: 'done',
        createdAt,
        firstAttemptAt: createdAt,
        deadlineAt,
        attempts: [{ k: 1, at: createdAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
        state: 'DONE',
        endState: 'CONFIRMED',
        log: [],
      });
    }

    const rt = await runWsr(root, home, ['tick'], {
      now: T0 + 60 * 1000,
      outboxReadDelayMs: 10,
      routes: {
        [`POST /api/v0/sessions/${mainId}/messages`]: { status: 200, json: { ok: true } },
      },
    });

    assert.equal(rt.code, EXIT.OK, show(rt));
    assert.equal(rt.stdout, '', `tick stdout must be empty: ${show(rt)}`);
    assert.equal(rt.stderr, '', `tick stderr must be empty: ${show(rt)}`);

    const mainPosts = rt.calls.filter((c) => c.method === 'POST' && c.path === `/api/v0/sessions/${mainId}/messages`);
    assert.equal(mainPosts.length, 1, `expected exactly 1 notice POST to main in first tick: ${show(rt)}`);
    assert.equal(rt.calls.length, 1, `expected only the 1 notice POST: ${show(rt)}`);

    const projAfter = JSON.parse(fs.readFileSync(path.join(sdir, 'projects', `${projId}.json`), 'utf8'));
    const unclearAfter = projAfter.slots.find((s) => s.roleId === unclearRole);
    assert.equal(typeof unclearAfter?.noticeAt, 'string', 'noticeAt must be set on UNCLEAR seat in first tick');
    assert.equal(Number.isFinite(Date.parse(unclearAfter.noticeAt)), true, `invalid noticeAt: ${unclearAfter?.noticeAt}`);

    assert.ok(
      rt.result?.outboxReads <= 200,
      `expected <= 200 outbox file reads per tick (at most once per file), got ${rt.result?.outboxReads}`,
    );
    assert.ok(
      rt.result?.maxPerFileOutboxReads <= 1,
      `expected each outbox file read at most once, got max ${rt.result?.maxPerFileOutboxReads}`,
    );
  });
});
