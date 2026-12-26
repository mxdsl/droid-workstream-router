import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION } from '../workstream-router/bin/state.mjs';
import * as projectMod from '../workstream-router/bin/project.mjs';
import {
  CASE_MS, COMP_MAIN, DAY, HOUR, MIN, REPO_ROOT, T0, assertStateInTemp,
  createActiveProjectWithSeat, exists, isInsideCanonicalDir, isInsideDir,
  makeD1Record, makeEnv, makeMainD1Record, makeSessionRoutes, msgsPath,
  readJson, uid, withTempHome, writeFormat, writeJson, writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';

const NOTICE_BASENAME = 'NOTICE' + '.md';

test('E1 broadcast removed: broadcast --all, --match, and bare broadcast exit 2 with no state dir and zero fetch', { timeout: CASE_MS }, async () => {
  const targetId = uid(2);
  const routes = makeSessionRoutes([
    { id: uid(1), title: 'Self', computerId: COMP_MAIN },
    { id: targetId, title: 'x-worker', computerId: COMP_MAIN },
  ]);
  for (const argsFn of [
    (f) => ['broadcast', '--all', '--file', f],
    (f) => ['broadcast', '--match', 'x', '--file', f],
    (f) => ['broadcast', 'x', '--file', f],
  ]) {
    await withTempHome('wsr-e1-bc-', async (ws) => {
      const msgFile = path.join(ws.workDir, 'msg.txt');
      await fsp.writeFile(msgFile, 'hello all\n', 'utf8');
      const argv = argsFn(msgFile);
      const e = makeEnv(ws.home, { routes });
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2, got ${code}`);
      assert.equal(exists(ws.stateDir), false, `${argv.join(' ')}: must not create state dir`);
      assert.equal(e.calls.length, 0, `${argv.join(' ')}: expected 0 fetch calls`);
    });
  }
});

test('E1 unlock and --yes removed: unlock and unlock --yes exit 2 with no state dir and zero fetch', { timeout: CASE_MS }, async () => {
  for (const argv of [['unlock'], ['unlock', '--yes']]) {
    await withTempHome('wsr-e1-unlock-', async (ws) => {
      const e = makeEnv(ws.home);
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2, got ${code}`);
      assert.equal(exists(ws.stateDir), false, `${argv.join(' ')}: must not create state dir`);
      assert.equal(e.calls.length, 0);
    });
  }
});

test('E1 --from removed: send <target> --file <f> --from x exits 2 with no state dir and zero fetch', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-e1-from-', async (ws) => {
    const targetId = uid(2);
    const msgFile = path.join(ws.workDir, 'msg.txt');
    await fsp.writeFile(msgFile, 'hello\n', 'utf8');
    const routes = makeSessionRoutes([
      { id: uid(1), title: 'Self', computerId: COMP_MAIN },
      { id: targetId, title: 'Target', computerId: COMP_MAIN },
    ]);
    const argv = ['send', targetId, '--file', msgFile, '--from', 'CustomSender'];
    const e = makeEnv(ws.home, { routes });
    assertStateInTemp(ws.home, argv, e.deps);
    const code = await runCli(argv, e.deps);

    assert.equal(code, EXIT.USAGE);
    assert.equal(exists(ws.stateDir), false);
    assert.equal(e.calls.length, 0);
    assert.match(e.err.join('\n'), /unknown option/i);
  });
});

test('E1 removed options rejected on list and status: list --all, list --match x, status --yes exit 2 with no state or fetch (control)', { timeout: CASE_MS }, async () => {
  for (const argv of [['list', '--all'], ['list', '--match', 'x'], ['status', '--yes']]) {
    await withTempHome('wsr-e1-ctrl-', async (ws) => {
      const e = makeEnv(ws.home);
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2`);
      assert.equal(exists(ws.stateDir), false);
      assert.equal(e.calls.length, 0);
      assert.match(e.err.join('\n'), /unknown option/i);
    });
  }
});

test('E2 send rejects inline text with exit 2 and no state dir or fetch', { timeout: CASE_MS }, async () => {
  const targetId = uid(2);
  const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);

  for (const argv of [['send', targetId, 'inline hello'], ['send', targetId, 'two', 'words']]) {
    await withTempHome('wsr-e2-send-', async (ws) => {
      const e = makeEnv(ws.home, { routes, readStdin: async () => 'stdin payload' });
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2, got ${code}`);
      assert.equal(exists(ws.stateDir), false);
      assert.equal(e.calls.length, 0);
    });
  }
});

test('E2 send without --file and --file plus extra text exit 2 with no state dir or fetch (control)', { timeout: CASE_MS }, async () => {
  const targetId = uid(2);
  const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);

  await withTempHome('wsr-e2-ctrl-', async (ws) => {
    const msgFile = path.join(ws.workDir, 'msg.txt');
    await fsp.writeFile(msgFile, 'hello\n', 'utf8');
    for (const argv of [['send', targetId], ['send', targetId, '--file', msgFile, 'extra']]) {
      const e = makeEnv(ws.home, { routes });
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2`);
      assert.equal(exists(ws.stateDir), false);
      assert.equal(e.calls.length, 0);
    }
  });
});

test('E2 send rejects duplicate --file options (--file a --file b and --file=a --file b) with exit 2 and no outbox entry', { timeout: CASE_MS }, async () => {
  const targetId = uid(2);
  const routes = makeSessionRoutes([{ id: targetId, title: 'Target', computerId: COMP_MAIN }]);

  for (const argvFn of [
    (a, b) => ['send', targetId, '--file', a, '--file', b],
    (a, b) => ['send', targetId, `--file=${a}`, '--file', b],
    (a, b) => ['send', targetId, '--file', a, `--file=${b}`],
  ]) {
    await withTempHome('wsr-e2-dupfile-', async (ws) => {
      const fileA = path.join(ws.workDir, 'a.txt');
      const fileB = path.join(ws.workDir, 'b.txt');
      await fsp.writeFile(fileA, 'first message\n', 'utf8');
      await fsp.writeFile(fileB, 'second message\n', 'utf8');
      const argv = argvFn(fileA, fileB);
      const e = makeEnv(ws.home, { routes });
      assertStateInTemp(ws.home, argv, e.deps);
      const code = await runCli(argv, e.deps);

      assert.equal(code, EXIT.USAGE, `${argv.join(' ')}: expected exit 2, got ${code}`);
      assert.equal(exists(path.join(ws.stateDir, 'outbox')), false, `${argv.join(' ')}: must not write outbox entry`);
      assert.equal(e.calls.length, 0);
    });
  }
});

test('E3 pre-existing locks/state directory survives a writing status run', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-e3-lock-', async (ws) => {
    // Omit codeVersion so syncCodeVersion enters withState and acquires the OS lock.
    await writeFormat(ws.stateDir, FORMAT_VERSION, { omitCodeVersion: true });
    const v1LockDir = path.join(ws.stateDir, 'locks', 'state');
    const marker = path.join(v1LockDir, 'keep.txt');
    await fsp.mkdir(v1LockDir, { recursive: true });
    await fsp.writeFile(marker, 'v1-lock-content\n', 'utf8');

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['status'], e.deps);
    const code = await runCli(['status'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    const st = await fsp.lstat(v1LockDir).catch(() => null);
    assert.ok(st && st.isDirectory(), 'pre-existing locks/state directory must survive status');
    assert.equal(await fsp.readFile(marker, 'utf8'), 'v1-lock-content\n');
  });
});

test('E4 free send --file writes projectId "-" into the outbox entry', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-e4-dash-', async (ws) => {
    const targetId = uid(2);
    const msgFile = path.join(ws.workDir, 'msg.txt');
    await fsp.writeFile(msgFile, 'free message\n', 'utf8');
    const routes = makeSessionRoutes([
      { id: uid(1), title: 'Self', computerId: COMP_MAIN },
      { id: targetId, title: 'Target', computerId: COMP_MAIN },
    ]);

    const e = makeEnv(ws.home, { routes });
    const argv = ['send', targetId, '--file', msgFile];
    assertStateInTemp(ws.home, argv, e.deps);
    const code = await runCli(argv, e.deps);

    assert.equal(code, EXIT.PENDING, JSON.stringify(e.err));
    const outboxDir = path.join(ws.stateDir, 'outbox');
    const files = (await fsp.readdir(outboxDir)).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const ev = await readJson(path.join(outboxDir, files[0]));
    assert.equal(ev.projectId, '-', `expected outbox entry projectId "-", got ${JSON.stringify(ev.projectId)}`);
  });
});

test('E4 open outbox entries with invalid projectId end as FAILED(LEGACY_ENTRY) with zero delivery fetch and no read outside state dir', { timeout: CASE_MS }, async () => {
  const cases = [
    { label: 'missing', opts: { hasProjectId: false } },
    { label: 'empty', opts: { hasProjectId: true, projectId: '' } },
    { label: 'number42', opts: { hasProjectId: true, projectId: 42 } },
    { label: 'dotdot', opts: { hasProjectId: true, projectId: '../outside' } },
    { label: 'dotdot-escape', opts: { hasProjectId: true, projectId: '../../outside' } },
    { label: 'nul', opts: { hasProjectId: true, projectId: 'a\u0000b' } },
    { label: 'not-uuid', opts: { hasProjectId: true, projectId: 'not-a-uuid' } },
    {
      label: 'past-24h-deadline',
      opts: {
        hasProjectId: false,
        createdAt: new Date(T0 - 31 * HOUR).toISOString(),
        firstAttemptAt: new Date(T0 - 31 * HOUR).toISOString(),
        deadlineAt: new Date(T0 - 30 * HOUR).toISOString(),
        attempts: [{ k: 1, at: new Date(T0 - 31 * HOUR).toISOString(), endpoint: 'messages', class: 'accepted', status: 200, errno: null }],
      },
    },
  ];

  for (const { label, opts } of cases) {
    await withTempHome(`wsr-e4-${label}-`, async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      // Put a decoy file outside stateDir to verify traversal never touches it.
      const decoy = path.join(ws.home, 'outside.json');
      await writeJson(decoy, { formatVersion: FORMAT_VERSION, secret: 'do-not-read' });

      const evId = uid(501);
      const { filePath } = await writeOutboxEntry(ws.stateDir, {
        eventId: evId,
        targetId: uid(2),
        targetName: 'Peer',
        // Make retry due so a non-LEGACY_ENTRY path would attempt delivery fetch.
        createdAt: new Date(T0 - 20 * MIN).toISOString(),
        firstAttemptAt: new Date(T0 - 20 * MIN).toISOString(),
        deadlineAt: new Date(T0 + 40 * MIN).toISOString(),
        attempts: [{ k: 1, at: new Date(T0 - 20 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
        ...opts,
      });

      const forbiddenReads = [];
      const checkReadPath = (op, p) => {
        const s = String(p ?? '');
        if (!s) return;
        if (s.includes('\u0000') || !(isInsideDir(s, ws.stateDir) || isInsideCanonicalDir(s, ws.stateDir)) || s.toLowerCase().endsWith('outside.json')) {
          forbiddenReads.push(`${op}:${JSON.stringify(s)}`);
        }
      };
      const fsOverrides = {
        readFile: async (orig, p, ...r) => { checkReadPath('readFile', p); return orig(p, ...r); },
        open: async (orig, p, ...r) => { checkReadPath('open', p); return orig(p, ...r); },
        stat: async (orig, p, ...r) => { checkReadPath('stat', p); return orig(p, ...r); },
        lstat: async (orig, p, ...r) => { checkReadPath('lstat', p); return orig(p, ...r); },
      };

      const routes = makeSessionRoutes([{ id: uid(2), title: 'Peer', computerId: COMP_MAIN }]);
      const e = makeEnv(ws.home, { routes, fsOverrides });
      assertStateInTemp(ws.home, ['status'], e.deps);
      const code = await runCli(['status'], e.deps);

      assert.equal(code, EXIT.FAIL, `${label}: expected exit 1, got ${code}; err=${JSON.stringify(e.err)}`);
      assert.equal(e.calls.length, 0, `${label}: expected 0 fetch calls, got ${e.calls.length}`);
      assert.deepEqual(forbiddenReads, [], `${label}: must not read outside stateDir or build path from bad projectId`);
      const after = await readJson(filePath);
      assert.equal(after.state, 'DONE', `${label}: expected state DONE`);
      assert.equal(after.endState, 'FAILED(LEGACY_ENTRY)', `${label}: expected FAILED(LEGACY_ENTRY), got ${after.endState}`);
      assert.equal(
        e.out.some((l) => l.includes(evId) && l.includes('FAILED(LEGACY_ENTRY)')),
        true,
        `${label}: expected reported event line for ${evId}, got stdout=${JSON.stringify(e.out)}`,
      );
    });
  }
});

test('E4 invalid outbox entry does not block processing of a valid neighbour entry', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-e4-neighbour-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const badTarget = uid(2);
    const goodRetryTarget = uid(3);
    const goodFinalTarget = uid(4);
    const badEvId = uid(601);
    const goodRetryEvId = uid(602);
    const goodFinalEvId = uid(603);

    const { filePath: badFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: badEvId,
      hasProjectId: true,
      projectId: 'not-a-uuid',
      targetId: badTarget,
      targetName: 'BadPeer',
      attempts: [{ k: 1, at: new Date(T0 - 20 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    });
    const { filePath: goodRetryFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: goodRetryEvId,
      hasProjectId: true,
      projectId: '-',
      targetId: goodRetryTarget,
      targetName: 'GoodRetryPeer',
      createdAt: new Date(T0 - 20 * MIN).toISOString(),
      firstAttemptAt: new Date(T0 - 20 * MIN).toISOString(),
      deadlineAt: new Date(T0 + 40 * MIN).toISOString(),
      attempts: [{ k: 1, at: new Date(T0 - 20 * MIN).toISOString(), endpoint: 'messages', class: 'not_sent', status: 429, errno: null }],
    });
    const { filePath: goodFinalFile } = await writeOutboxEntry(ws.stateDir, {
      eventId: goodFinalEvId,
      hasProjectId: true,
      projectId: '-',
      targetId: goodFinalTarget,
      targetName: 'GoodFinalPeer',
      createdAt: new Date(T0 - 70 * MIN).toISOString(),
      firstAttemptAt: null,
      deadlineAt: new Date(T0 - 10 * MIN).toISOString(),
      attempts: [],
    });

    const routes = makeSessionRoutes([
      { id: badTarget, title: 'BadPeer', computerId: COMP_MAIN },
      { id: goodRetryTarget, title: 'GoodRetryPeer', computerId: COMP_MAIN },
      { id: goodFinalTarget, title: 'GoodFinalPeer', computerId: COMP_MAIN },
    ]);
    const e = makeEnv(ws.home, { routes });
    assertStateInTemp(ws.home, ['status'], e.deps);
    const code = await runCli(['status'], e.deps);

    assert.equal(code, EXIT.FAIL);

    // Invalid entry alone gets FAILED(LEGACY_ENTRY), 0 POSTs, and the sole LEGACY_ENTRY line.
    const badAfter = await readJson(badFile);
    assert.equal(badAfter.state, 'DONE');
    assert.equal(badAfter.endState, 'FAILED(LEGACY_ENTRY)');
    assert.equal(e.posts().filter((c) => c.path.includes(badTarget)).length, 0, 'zero POST for invalid entry');
    const alteintragLines = e.out.filter((l) => l.includes('LEGACY_ENTRY'));
    assert.equal(alteintragLines.length, 1, `expected exactly 1 LEGACY_ENTRY line, got ${JSON.stringify(alteintragLines)}`);
    assert.equal(alteintragLines[0].includes(badEvId), true, `sole LEGACY_ENTRY line must belong to ${badEvId}`);

    // Valid retried neighbour gets its own open state, 1 POST, and NO LEGACY_ENTRY line.
    const goodRetryAfter = await readJson(goodRetryFile);
    assert.equal(goodRetryAfter.state, 'OPEN');
    assert.equal(goodRetryAfter.endState, null, 'valid retried neighbour must remain open after retry 200');
    assert.equal(goodRetryAfter.attempts.length, 2, 'valid retried neighbour must have been retried');
    assert.equal(e.posts().filter((c) => c.path.includes(goodRetryTarget)).length, 1, 'valid retried neighbour must receive 1 retry POST');
    const retryLines = e.out.filter((l) => l.includes(goodRetryEvId));
    assert.ok(retryLines.length >= 1, `expected status line for ${goodRetryEvId}`);
    assert.equal(retryLines.some((l) => l.includes('LEGACY_ENTRY')), false, 'valid retried neighbour must not get an LEGACY_ENTRY line');

    // Valid expired neighbour gets its own endState (NOT_SENT), 0 POSTs, and NO LEGACY_ENTRY line.
    const goodFinalAfter = await readJson(goodFinalFile);
    assert.equal(goodFinalAfter.state, 'DONE');
    assert.equal(goodFinalAfter.endState, 'FAILED(NOT_SENT)');
    assert.equal(e.posts().filter((c) => c.path.includes(goodFinalTarget)).length, 0);
    const finalLines = e.out.filter((l) => l.includes(goodFinalEvId));
    assert.equal(finalLines.length, 1, `expected 1 report line for ${goodFinalEvId}, got ${JSON.stringify(finalLines)}`);
    assert.equal(finalLines[0].includes('FAILED(NOT_SENT)'), true);
    assert.equal(finalLines[0].includes('LEGACY_ENTRY'), false, 'valid expired neighbour must not get an LEGACY_ENTRY line');
  });
});

test('E4 valid projectId "-", UUID project entry, and HANDOFF_OK entry are not closed as LEGACY_ENTRY (control)', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-e4-ctrl-', async (ws) => {
    const projId = uid(10);
    const remoteProjId = uid(19);
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await writeJson(path.join(ws.stateDir, 'projects', `${projId}.json`), {
      formatVersion: FORMAT_VERSION,
      projectId: projId,
      name: 'ActiveProj',
      status: 'ACTIVE',
      stateHost: COMP_MAIN,
      stateDirId: uid(900),
      main: { roleId: uid(11), sessionId: uid(1) },
      slots: [],
      questions: [],
      ledger: {},
    });

    const recentAt = new Date(T0 - 2 * MIN).toISOString();
    const recentDeadline = new Date(T0 + 58 * MIN).toISOString();
    const recentAttempt = [{ k: 1, at: recentAt, endpoint: 'messages', class: 'accepted', status: 200, errno: null }];

    const { filePath: fDash } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(701),
      hasProjectId: true,
      projectId: '-',
      targetId: uid(2),
      createdAt: recentAt,
      firstAttemptAt: recentAt,
      deadlineAt: recentDeadline,
      attempts: recentAttempt,
    });
    const { filePath: fUuid } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(702),
      typ: 'QUESTION',
      kind: 'slot',
      hasProjectId: true,
      projectId: projId,
      targetId: uid(1),
      createdAt: recentAt,
      firstAttemptAt: recentAt,
      deadlineAt: recentDeadline,
      attempts: recentAttempt,
    });
    const { filePath: fHandoffOk } = await writeOutboxEntry(ws.stateDir, {
      eventId: uid(703),
      typ: 'HANDOFF_OK',
      kind: 'slot',
      hasProjectId: true,
      projectId: remoteProjId,
      targetId: uid(4),
      createdAt: recentAt,
      firstAttemptAt: recentAt,
      deadlineAt: recentDeadline,
      attempts: recentAttempt,
    });

    const e = makeEnv(ws.home);
    assertStateInTemp(ws.home, ['status'], e.deps);
    const code = await runCli(['status'], e.deps);

    assert.equal(code, EXIT.OK, JSON.stringify(e.err));
    assert.equal(e.calls.length, 0);
    for (const [label, file] of [['dash', fDash], ['uuid', fUuid], ['handoff-ok', fHandoffOk]]) {
      const ev = await readJson(file);
      assert.equal(ev.state, 'OPEN', `${label}: must stay OPEN`);
      assert.equal(ev.endState, null, `${label}: must not be closed`);
    }
  });
});

test('E5 catalog notice file does not exist and no tracked file mentions it', { timeout: CASE_MS }, async () => {
  const noticePath = path.join(REPO_ROOT, 'workstream-router', 'catalog', NOTICE_BASENAME);
  assert.equal(fs.existsSync(noticePath), false, `${NOTICE_BASENAME} must be deleted`);

  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const hits = [];
  for (const rel of tracked) {
    const full = path.join(REPO_ROOT, ...rel.split('/'));
    if (!fs.existsSync(full)) continue;
    const raw = await fsp.readFile(full, 'utf8');
    if (raw.includes(NOTICE_BASENAME)) hits.push(rel);
  }
  assert.deepEqual(hits, [], `tracked files still mention ${NOTICE_BASENAME}: ${JSON.stringify(hits)}`);
});

async function collectProjectPromptTexts() {
  const exported = [];
  for (const [name, val] of Object.entries(projectMod)) {
    if (typeof val === 'string' && /(?:BRIEF|PROMPT|TEXT|ASK)/i.test(name)) exported.push(val);
  }
  const sources = await Promise.all(
    ['project.mjs', 'team.mjs', 'handoff.mjs', 'questions.mjs'].map((f) =>
      fsp.readFile(path.join(REPO_ROOT, 'workstream-router', 'bin', f), 'utf8')),
  );
  return { src: sources.join('\n'), exported };
}

test('E6 docs and project.mjs prompts contain no removed commands, options, or format migration', { timeout: CASE_MS }, async () => {
  const cmdDir = path.join(REPO_ROOT, 'workstream-router', 'commands');
  const tplDir = path.join(REPO_ROOT, 'workstream-router', 'templates');
  const cmdFiles = (await fsp.readdir(cmdDir)).filter((f) => f.endsWith('.md')).sort()
    .map((f) => ({ label: `workstream-router/commands/${f}`, full: path.join(cmdDir, f) }));
  const tplFiles = (await fsp.readdir(tplDir)).filter((f) => f.endsWith('.md')).sort()
    .map((f) => ({ label: `workstream-router/templates/${f}`, full: path.join(tplDir, f) }));

  const targets = [
    { label: 'README.md', full: path.join(REPO_ROOT, 'README.md') },
    { label: 'workstream-router/skills/workstream-router/SKILL.md', full: path.join(REPO_ROOT, 'workstream-router', 'skills', 'workstream-router', 'SKILL.md') },
    ...cmdFiles,
    ...tplFiles,
  ];

  const forbidden = [
    { name: 'broadcast', re: /\bbroadcast\b/i },
    { name: '--match', re: /--match\b/ },
    { name: '--from', re: /--from\b/ },
    { name: 'wsr unlock', re: /\bwsr\s+unlock\b/i },
    { name: '--yes', re: /--yes\b/ },
    {
      name: 'format-migration',
      re: /state\s+format\s+steps|2\s*->\s*3|migrat(?:e|ed|ing)\s+state\s+to\s+format|upgrad(?:e|ed|ing)\s+(?:existing\s+)?state(?:\s+to\s+format)?|steps\s+forward\s+to\s+format|Rollout\s*\(format\s*`?4`?\)/i,
    },
  ];

  const violations = [];
  for (const { label, full } of targets) {
    let content = await fsp.readFile(full, 'utf8');
    if (label === 'README.md') {
      // The "Upgrading from 1.0.0" section lists removed V1 commands/options for upgrade guidance.
      content = content.replace(/^## Upgrading from 1\.0\.0\r?\n[\s\S]*?(?=^## |(?![\s\S]))/m, '');
    }
    for (const rule of forbidden) {
      if (rule.re.test(content)) violations.push(`${label}: matched ${rule.name}`);
    }
  }

  const { src, exported } = await collectProjectPromptTexts();
  const promptCorpus = [src, ...exported].join('\n');
  for (const rule of forbidden) {
    if (rule.re.test(promptCorpus)) violations.push(`project.mjs: matched ${rule.name}`);
  }

  assert.deepEqual(violations, [], `forbidden V1 references remain:\n${violations.join('\n')}`);
});

test('E6/T2 exit tables in README and SKILL list exit 8', { timeout: CASE_MS }, async () => {
  const readme = await fsp.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const skill = await fsp.readFile(path.join(REPO_ROOT, 'workstream-router', 'skills', 'workstream-router', 'SKILL.md'), 'utf8');

  const readmeExitSection = readme.slice(readme.indexOf('## Exit codes'));
  assert.match(readmeExitSection, /\|\s*8\s*\|/, 'README exit codes table must list exit 8');
  assert.match(readme, /OUTDATED_FORMAT|exit\s*8|state format/i, 'README must document exit 8');

  const skillExitLine = skill.split(/\r?\n/).find((l) => /^Exit codes:/i.test(l.trim())) ?? '';
  assert.match(skillExitLine, /\b8\b/, `SKILL.md exit codes line must list 8, got: ${skillExitLine}`);
});

const CONCRETE_MESSAGE_FILE_RULES = [
  {
    name: 'first 8 characters of own session id plus a random part',
    re: /first\s+8\s+characters\s+of\s+(?:your|its|the|their|own)\s+session\s+id\b[^.\n]*\brandom\b/i,
    hint: 'e.g. "first 8 characters of your session id and a random part"',
  },
  {
    name: 'never overwrite an existing file',
    re: /never\s+overwrite(?:\s+an?\s+existing\s+file|\s+existing\s+files|\s+files)?/i,
    hint: 'e.g. "never overwrite an existing file"',
  },
  {
    name: 'one file per target',
    re: /\b(?:one|a\s+separate|an?\s+own)\s+(?:new\s+)?file\s+per\s+target\b/i,
    hint: 'e.g. "one file per target"',
  },
];

function assertConcreteMessageRules(label, text) {
  assert.equal(text.includes('wsr messages'), true, `${label} must mention "wsr messages"`);
  for (const rule of CONCRETE_MESSAGE_FILE_RULES) {
    assert.match(text, rule.re, `${label} must state "${rule.name}" (${rule.hint})`);
  }
}

async function captureGeneratedPrompts() {
  const mainId = uid(1), childId = uid(2);
  let teamStartBrief = null;
  let seatHandoffWithAgentBrief = null;
  let seatHandoffWithoutAgentBrief = null;
  let mainHandoffBrief = null;
  let handoffAskText = null;

  // 1) Team member start prompt (with agent model) via team add --template
  await withTempHome('wsr-t1-team-', async (ws) => {
    await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId, childId });
    const taskFile = path.join(ws.workDir, 'task.txt');
    await fsp.writeFile(taskFile, 'Build feature\n', 'utf8');
    const routes = makeSessionRoutes(
      [{ id: mainId, title: 'Main', computerId: COMP_MAIN }],
      {
        'POST /api/v0/sessions/workstreams': (rec) => {
          teamStartBrief = rec.body?.brief ?? null;
          return { status: 500, json: { error: 'capture brief' } };
        },
      },
    );
    const e = makeEnv(ws.home, { routes, withFakeDroid: true, env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', taskFile];
    assertStateInTemp(ws.home, argv, e.deps);
    await runCli(argv, e.deps);
  });

  // 2) Seat handoff start prompt WITH agent model
  await withTempHome('wsr-t1-ho-agent-', async (ws) => {
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId, seatAgentModel: 'model-agent',
    });
    const d1File = path.join(ws.workDir, 'd1.json');
    await writeJson(d1File, makeD1Record());
    const routes = makeSessionRoutes(
      [{ id: mainId, title: 'Main', computerId: COMP_MAIN }],
      {
        'POST /api/v0/sessions/workstreams': (rec) => {
          seatHandoffWithAgentBrief = rec.body?.brief ?? null;
          return { status: 500, json: { error: 'capture brief' } };
        },
      },
    );
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['handoff', 'new', seatName, '--file', d1File, '--passcode', passcode];
    assertStateInTemp(ws.home, argv, e.deps);
    await runCli(argv, e.deps);
  });

  // 3) Seat handoff start prompt WITHOUT agent model (catches WAIT_BRIEF.split('\n').slice(0, 2) truncation)
  await withTempHome('wsr-t1-ho-noagent-', async (ws) => {
    const { seatName, passcode } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId, seatAgentModel: null,
    });
    const d1File = path.join(ws.workDir, 'd1.json');
    await writeJson(d1File, makeD1Record());
    const routes = makeSessionRoutes(
      [{ id: mainId, title: 'Main', computerId: COMP_MAIN }],
      {
        'POST /api/v0/sessions/workstreams': (rec) => {
          seatHandoffWithoutAgentBrief = rec.body?.brief ?? null;
          return { status: 500, json: { error: 'capture brief' } };
        },
      },
    );
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['handoff', 'new', seatName, '--file', d1File, '--passcode', passcode];
    assertStateInTemp(ws.home, argv, e.deps);
    await runCli(argv, e.deps);
  });

  // 4) Main handoff start prompt
  await withTempHome('wsr-t1-ho-main-', async (ws) => {
    await createActiveProjectWithSeat({ stateDir: ws.stateDir, mainId, childId });
    const mainD1File = path.join(ws.workDir, 'main-d1.json');
    await writeJson(mainD1File, makeMainD1Record());
    const routes = makeSessionRoutes(
      [{ id: mainId, title: 'Main', computerId: COMP_MAIN }],
      {
        'POST /api/v0/sessions/workstreams': (rec) => {
          mainHandoffBrief = rec.body?.brief ?? null;
          return { status: 500, json: { error: 'capture brief' } };
        },
      },
    );
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['handoff', 'new', '--main', '--file', mainD1File];
    assertStateInTemp(ws.home, argv, e.deps);
    await runCli(argv, e.deps);
  });

  // 5) Handoff ask order sent to predecessor
  await withTempHome('wsr-t1-ho-ask-', async (ws) => {
    const { seatName } = await createActiveProjectWithSeat({
      stateDir: ws.stateDir, mainId, childId, withAnfrage: false,
    });
    const routes = makeSessionRoutes(
      [
        { id: mainId, title: 'Main', computerId: COMP_MAIN },
        { id: childId, title: 'Worker', computerId: COMP_MAIN },
      ],
      {
        [`POST ${msgsPath(childId)}`]: (rec) => {
          handoffAskText = rec.body?.text ?? null;
          return { status: 200, json: { ok: true } };
        },
      },
    );
    const e = makeEnv(ws.home, { routes, env: { FACTORY_SESSION_ID: mainId } });
    const argv = ['handoff', 'ask', seatName];
    assertStateInTemp(ws.home, argv, e.deps);
    await runCli(argv, e.deps);
  });

  return {
    teamStartBrief,
    seatHandoffWithAgentBrief,
    seatHandoffWithoutAgentBrief,
    mainHandoffBrief,
    handoffAskText,
  };
}

test('T1 docs and project.mjs prompts document wsr messages and message-file discipline', { timeout: CASE_MS }, async () => {
  const docPaths = [
    ['README.md', path.join(REPO_ROOT, 'README.md')],
    ['SKILL.md', path.join(REPO_ROOT, 'workstream-router', 'skills', 'workstream-router', 'SKILL.md')],
    ['commands/ws-handoff.md', path.join(REPO_ROOT, 'workstream-router', 'commands', 'ws-handoff.md')],
    ['commands/team.md', path.join(REPO_ROOT, 'workstream-router', 'commands', 'team.md')],
    ['templates/router-workstream-prompt.md', path.join(REPO_ROOT, 'workstream-router', 'templates', 'router-workstream-prompt.md')],
  ];
  const docs = {};
  for (const [label, full] of docPaths) {
    docs[label] = await fsp.readFile(full, 'utf8');
    assert.equal(docs[label].includes('wsr messages'), true, `${label} must mention "wsr messages"`);
  }

  // Concrete English message-file rules in README.md and SKILL.md
  assertConcreteMessageRules('README.md', docs['README.md']);
  assertConcreteMessageRules('SKILL.md', docs['SKILL.md']);
  assert.match(docs['SKILL.md'], /7\s*(?:days|Tage)/i, 'SKILL.md must mention 7-day retention');

  // commands/ws-handoff.md must mention 7-day retention
  assert.match(docs['commands/ws-handoff.md'], /7\s*(?:days|Tage)/i, 'ws-handoff.md must mention 7-day retention');
});

test('T1 generated project.mjs start prompts (with and without agent model) and handoff ask order include wsr messages and concrete rules', { timeout: CASE_MS }, async () => {
  // Actually generated start prompts (with and without agent model, plus main handoff) and handoff ask order
  const generated = await captureGeneratedPrompts();
  assert.equal(typeof generated.teamStartBrief, 'string', 'expected generated team start prompt');
  assert.equal(typeof generated.seatHandoffWithAgentBrief, 'string', 'expected generated seat handoff prompt (with agent model)');
  assert.equal(typeof generated.seatHandoffWithoutAgentBrief, 'string', 'expected generated seat handoff prompt (without agent model)');
  assert.equal(typeof generated.mainHandoffBrief, 'string', 'expected generated main handoff prompt');
  assert.equal(typeof generated.handoffAskText, 'string', 'expected generated handoff ask order');

  assertConcreteMessageRules('generated team start prompt (with agent model)', generated.teamStartBrief);
  assertConcreteMessageRules('generated seat handoff prompt (with agent model)', generated.seatHandoffWithAgentBrief);
  assertConcreteMessageRules('generated seat handoff prompt (without agent model)', generated.seatHandoffWithoutAgentBrief);
  assertConcreteMessageRules('generated main handoff prompt', generated.mainHandoffBrief);
  assert.equal(
    generated.handoffAskText.includes(`wsr send ${uid(1)} -\``),
    true,
    'generated handoff ask order must show the send command',
  );
});
