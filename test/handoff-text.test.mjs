import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { parseHeader, pathMod } from '../workstream-router/bin/delivery.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import { fixedPrefixUid as uid, makeFakeFetch, msgsPath, sessPath } from '../test-helpers/session-api.mjs';

// Seam tests for child handoff — S12 (plugin text content: A1, A2, A3, A6).

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN_ROOT = path.join(REPO_ROOT, 'workstream-router');
const FAKE_KEY = 'test-key-not-real';
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const CASE_MS = 25000;
const COMP_MAIN = 'comp-main';
const COMP_SEAT = 'comp-seat';

const A3_EXTRA_LINE = 'If the router shows a handoff record, check that you can reach work_state_ref, name the next step and open questions in your chat, then run the confirm command it shows.';
const expectedA6 = (kw, mainId) => [
  `passcode=${kw}`,
  '',
  `The main asks you to hand this role to a new session. Save your work where a new session can reach it. Then send one message with \`wsr send ${mainId} -\`, as the workstream-router skill shows: first line \`passcode=${kw}\`, then exactly one JSON object with exactly task, status, work_state_ref, evidence_ref, next_step, without invisible characters or key-like parts. Do not start new work for this role afterwards.`,
].join('\n');

const headerTyp = (text) => parseHeader(String(text ?? '').split('\n')[0])?.typ ?? null;

function parseFrontmatter(raw) {
  const norm = raw.replace(/\r\n/g, '\n');
  const m = norm.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(m, 'missing YAML frontmatter');
  const fields = {};
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { fields, body: m[2] };
}

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-htext-'));
  const mainHome = path.join(root, 'home-main');
  const childHome = path.join(root, 'home-child');
  const workDir = path.join(root, 'work');
  await Promise.all([
    fsp.mkdir(mainHome, { recursive: true }),
    fsp.mkdir(childHome, { recursive: true }),
    fsp.mkdir(workDir, { recursive: true }),
  ]);
  try {
    return await fn({ root, mainHome, childHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeEnv(homeDir, { routes = {}, env = {}, platform = process.platform, clock, uuidStart = 100 } = {}) {
  const defaultBin = platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(platform).join(defaultBin, platform === 'win32' ? 'droid.exe' : 'droid');
  const wrappedFs = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrappedFs[name] = async (...args) => {
      if (name === 'stat' && args[0] === defaultProg) return { isFile: () => true };
      if (name === 'access' && args[0] === defaultProg) return undefined;
      return fsp[name](...args);
    };
  }
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const clk = clock ?? { t: T0 };
  let seq = uuidStart;
  const hasPathKey = Object.keys(env).some((k) => (platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: wrappedFs,
    platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...(!hasPathKey ? { PATH: defaultBin } : {}), ...env },
    fetch: recFetch.fetch,
    execFile: async () => ({ stdout: 'Available Models:\n  model-orch\n  model-agent\n', stderr: '' }),
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { deps, out, err, calls: recFetch.calls, posts: () => recFetch.calls.filter((c) => c.method === 'POST') };
}

function extractBodyText(postBodyText) {
  const lines = String(postBodyText ?? '').replace(/\r\n/g, '\n').split('\n');
  const hdr = parseHeader(lines[0]);
  assert.ok(hdr, `expected valid [wsr/1 ...] header, got: ${lines[0]}`);
  return { hdr, text: lines.slice(4).join('\n') };
}

function assertEveryHandoffStartHasKennwort(fileName, content) {
  const matches = [...content.matchAll(/`wsr\s+handoff\s+start\b([^`]*)`/g)];
  assert.ok(matches.length >= 1, `${fileName} must mention wsr handoff start`);
  for (const m of matches) {
    assert.ok(
      m[1].includes('--passcode'),
      `${fileName}: every wsr handoff start must include --passcode, found: ${m[0]}`,
    );
  }
}

// ============================================================================
// S12: Plugin text (A1, A2, A3, A6)
// ============================================================================

test('child handoff S12a: commands/ws-handoff.md (A1) has frontmatter, no DROID_PLUGIN_ROOT, and required A1 content facts incl. restart with wsr detach for every predecessor line except archived (catches M6)', async () => {
  const handoffPath = path.join(PLUGIN_ROOT, 'commands', 'ws-handoff.md');
  let raw;
  try {
    raw = await fsp.readFile(handoffPath, 'utf8');
  } catch (e) {
    assert.fail(`workstream-router/commands/ws-handoff.md is missing (${e.code})`);
  }

  const { fields, body } = parseFrontmatter(raw);
  assert.equal(typeof fields.description, 'string', 'ws-handoff.md: description frontmatter required');
  assert.ok(fields.description.length > 0, 'ws-handoff.md: description must be non-empty');
  assert.equal(typeof fields['argument-hint'], 'string', 'ws-handoff.md: argument-hint frontmatter required');
  assert.ok(fields['argument-hint'].includes('<seat>'), 'ws-handoff.md: argument-hint must name <seat>');
  assert.equal(body.includes('DROID_PLUGIN_ROOT'), false, 'ws-handoff.md must not contain DROID_PLUGIN_ROOT');

  // Required commands and keywords from spec S12 / A1
  assert.ok(body.includes('wsr team show <seat>'), 'A1 must name `wsr team show <seat>`');
  assert.ok(body.includes('wsr handoff ask <seat>'), 'A1 must name `wsr handoff ask <seat>`');
  assert.ok(body.includes('passcode='), 'A1 must name the passcode= line');
  assert.ok(body.includes('--passcode'), 'A1 must name --passcode');
  assert.ok(body.includes('wsr receive --file <path>'), 'A1 must name `wsr receive --file <path>`');
  assert.ok(body.includes('state=') && body.includes('DISCARDED'), 'A1 must document the state= line with DISCARDED');
  assert.match(body, /state=DISCARDED|DISCARDED/i);

  // Operating condition (every computer updated / migrated before handoff)
  assert.match(
    body,
    /(every|all)\s+(computer|machine|host)s?.*(updat|upgrad|migrat|format)|(updat|upgrad|migrat|format).*(every|all)\s+(computer|machine|host)s?/is,
    'A1 must state the operating condition that all computers are updated/migrated first',
  );

  // Rule for two different answers with the same passcode: pick neither and ask again
  assert.match(
    body,
    /two\s+(different\s+)?(answers|replies|messages)[\s\S]{0,200}(neither|do not (pick|choose|use)|none)[\s\S]{0,200}ask\s+again|two\s+(different\s+)?(answers|replies|messages)[\s\S]{0,200}ask\s+again/i,
    'A1 must state the rule to pick neither of two different answers with the same passcode and ask again',
  );

  // Restart with wsr detach for every predecessor line except archived — specifically covering could not be checked (catches M6!)
  assert.ok(body.includes('predecessor'), 'A1 must mention predecessor report lines');
  assert.ok(body.includes('archived'), 'A1 must name archived as the only exception');
  assert.ok(body.includes('wsr detach'), 'A1 must mention wsr detach for restart recovery');
  assert.ok(body.includes('wsr archive-self'), 'A1 must mention wsr archive-self for restart recovery');
  assert.match(
    body,
    /could not be checked/i,
    'A1 must explicitly cover `could not be checked` in the restart/wsr detach recovery guidance (M6)',
  );
  assert.match(
    body,
    /(other than|except)\s+`?archived`?[\s\S]{0,300}restart[\s\S]{0,300}wsr detach|could not be checked[\s\S]{0,300}restart[\s\S]{0,300}wsr detach|restart[\s\S]{0,300}wsr detach[\s\S]{0,300}could not be checked/i,
    'A1 must connect `could not be checked` / every non-archived predecessor line to restarting the predecessor session and running `wsr detach` (M6)',
  );

  // Every wsr handoff start in A1 carries --passcode
  assertEveryHandoffStartHasKennwort('commands/ws-handoff.md', raw);
});

test('child handoff S12b: SKILL.md (A2) documents /ws-handoff, ask/new/abort/start commands with --passcode, and child handoff rules', async () => {
  const skillPath = path.join(PLUGIN_ROOT, 'skills', 'workstream-router', 'SKILL.md');
  const raw = await fsp.readFile(skillPath, 'utf8');
  const { fields, body } = parseFrontmatter(raw);

  assert.ok(fields.description.includes('/ws-handoff'), 'SKILL.md frontmatter description must mention /ws-handoff');
  assert.ok(body.includes('wsr handoff ask'), 'SKILL.md must document wsr handoff ask');
  assert.ok(body.includes('wsr handoff new'), 'SKILL.md must document wsr handoff new');
  assert.ok(body.includes('wsr handoff abort'), 'SKILL.md must document wsr handoff abort');
  assertEveryHandoffStartHasKennwort('SKILL.md', raw);

  assert.ok(body.includes('passcode='), 'SKILL.md child section must mention passcode=');
  assert.ok(body.includes('wsr archive-self'), 'SKILL.md child section must mention wsr archive-self');
  assert.ok(body.includes('work_state_ref'), 'SKILL.md child section must mention work_state_ref');
  assert.ok(body.includes('confirm'), 'SKILL.md child section must mention confirm');
  assert.match(body, /exit\s*5/i, 'SKILL.md child section must mention exit 5 restart');
});

test('child handoff S12c: live wsr handoff ask sends exact A6 text in WORK and wsr handoff new sends A3 extra line + wsr receive --file <path> in createWorkstream brief', { timeout: CASE_MS }, async () => {
  await withTempWorkspace(async (ws) => {
    const clock = { t: T0 };
    const mainId = uid(1), childId = uid(2), succId = uid(3);
    let checkText = null;
    const baseRoutes = {
      'GET /api/v0/computers': { status: 200, json: { computers: [{ computerId: COMP_MAIN }, { computerId: COMP_SEAT }] } },
      'GET /api/v0/sessions/workstreams/home': {
        status: 200,
        json: {
          workstreams: [
            { sessionId: mainId, title: 'TextProj', access: 'owner', status: 'idle', computerId: COMP_MAIN },
            { sessionId: childId, title: 'Worker', access: 'owner', status: 'idle', computerId: COMP_SEAT },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      },
      'GET /api/v0/sessions/workstreams': { status: 200, json: { sessions: [], pagination: { hasMore: false, nextCursor: null } } },
      [`GET ${sessPath(mainId)}`]: { status: 200, json: { sessionId: mainId, title: 'TextProj', computerId: COMP_MAIN, status: 'idle' } },
      [`GET ${sessPath(childId)}`]: { status: 200, json: { sessionId: childId, title: 'Worker', computerId: COMP_SEAT, status: 'idle' } },
      [`PATCH ${sessPath(childId)}`]: { status: 200, json: { ok: true } },
      [`POST ${msgsPath(childId)}`]: (rec) => {
        if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) checkText = rec.body.text;
        return { status: 200, json: { ok: true } };
      },
      [`GET ${msgsPath(childId)}`]: () => ({
        status: 200,
        json: {
          messages: checkText
            ? [{ role: 'user', seq: 1, text: checkText }, { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' }]
            : [],
          pagination: { hasMore: false, nextCursor: null },
        },
      }),
      [`POST ${msgsPath(mainId)}`]: { status: 200, json: { ok: true } },
    };

    // Real start + team add -> ACTIVE
    const eStart = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 100 });
    assertStateInTemp(ws.root, ['start'], eStart.deps);
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);
    const wf = path.join(ws.workDir, 'task.txt');
    await fsp.writeFile(wf, 'Initial work', 'utf8');
    const eAdd = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 120 });
    assert.equal(await runCli(['team', 'add', '--existing', childId, '--model', 'model-orch', '--text-file', wf, '--force'], eAdd.deps), EXIT.OK);
    const asPost = eAdd.posts().find((c) => headerTyp(c.body.text) === 'ASSIGN');
    const msgF1 = path.join(ws.workDir, 'm1.txt');
    await fsp.writeFile(msgF1, asPost.body.text, 'utf8');
    const eC1 = makeEnv(ws.childHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: childId }, clock, uuidStart: 140 });
    assert.equal(await runCli(['receive', '--file', msgF1], eC1.deps), EXIT.OK);
    const msgF2 = path.join(ws.workDir, 'm2.txt');
    await fsp.writeFile(msgF2, eC1.posts()[0].body.text, 'utf8');
    assert.equal(await runCli(['receive', '--file', msgF2], makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 160 }).deps), EXIT.OK);
    // Main sends the queued initial WORK via status, like setupActiveProject in handoff-new.test.mjs
    await runCli(['status'], makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 180 }).deps);

    // 1) wsr handoff ask -> exact A6 text in WORK
    const eAsk = makeEnv(ws.mainHome, { routes: baseRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 300 });
    assertStateInTemp(ws.root, ['handoff', 'ask', 'Worker'], eAsk.deps);
    assert.equal(await runCli(['handoff', 'ask', 'Worker'], eAsk.deps), EXIT.PENDING, `handoff ask failed: ${JSON.stringify(eAsk.err)}`);
    const kwMatch = eAsk.out.join('\n').match(/\bpasscode=(handoff-[0-9a-f]{8}-[0-9a-f]{8})\b/i);
    assert.ok(kwMatch);
    const kw = kwMatch[1];
    const askPost = eAsk.posts().find((c) => c.path === msgsPath(childId) && headerTyp(c.body.text) === 'WORK');
    assert.ok(askPost);
    assert.equal(extractBodyText(askPost.body.text).text, expectedA6(kw, mainId), 'handoff ask WORK body must match exact A6 text');

    // 2) wsr handoff new -> createWorkstream brief contains wsr receive --file <path> and A3 extra line
    const recFile = path.join(ws.workDir, 'rec.json');
    await fsp.writeFile(recFile, JSON.stringify({
      task: 'Check A3 brief',
      status: 'Ready',
      work_state_ref: 'branch feat/a3 commit 1111111',
      evidence_ref: 'node --test green',
      next_step: 'Verify brief',
    }), 'utf8');
    let succCheck = null;
    const newRoutes = {
      ...baseRoutes,
      'POST /api/v0/sessions/workstreams': { status: 201, json: { sessionId: succId, computerId: COMP_SEAT } },
      [`PATCH ${sessPath(succId)}`]: { status: 200, json: { ok: true } },
      [`POST ${msgsPath(succId)}`]: (rec) => {
        if (typeof rec.body?.text === 'string' && rec.body.text.startsWith('[wsr/1 CHECK ')) succCheck = rec.body.text;
        return { status: 200, json: { ok: true } };
      },
      [`GET ${msgsPath(succId)}`]: () => ({
        status: 200,
        json: {
          messages: succCheck
            ? [{ role: 'user', seq: 1, text: succCheck }, { role: 'assistant', seq: 2, modelId: 'model-orch', text: 'ok' }]
            : [],
          pagination: { hasMore: false, nextCursor: null },
        },
      }),
    };
    const eNew = makeEnv(ws.mainHome, { routes: newRoutes, env: { FACTORY_SESSION_ID: mainId }, clock, uuidStart: 320 });
    assert.equal(await runCli(['handoff', 'new', 'Worker', '--file', recFile, '--passcode', kw], eNew.deps), EXIT.PENDING);
    const createCall = eNew.calls.find((c) => c.method === 'POST' && c.path === '/api/v0/sessions/workstreams');
    assert.ok(createCall);
    assert.equal(createCall.body.brief.includes('wsr receive --file <path>'), true, 'A3 brief must contain `wsr receive --file <path>`');
    assert.equal(createCall.body.brief.includes(A3_EXTRA_LINE), true, 'A3 brief must contain the exact A3 extra line');
  });
});
