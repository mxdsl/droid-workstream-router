import test from 'node:test';
import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMessage, pathMod } from '../workstream-router/bin/delivery.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  fixedPrefixUid as uid, homeEntry, makeFakeFetch,
} from '../test-helpers/session-api.mjs';
import { makeMutationRecordingFs as makeRecordingFs } from '../test-helpers/recording-fs.mjs';
import { readOnlyProject, snapshotTree } from '../test-helpers/state-snapshots.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'workstream-router');
const SHIPPED_CATALOG = path.join(PLUGIN_ROOT, 'catalog', 'templates.json');

const FAKE_KEY = 'test-key-not-real';
const COMP_A = 'comp-host-alpha';

const HELP_MODELS = [
  'Usage: droid exec [options]',
  '',
  'Available Models:',
  '  model-orch   Orchestrator model',
  '  model-agent  Agent model',
  '',
].join('\n');

async function withTempHome(fn) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-cat-'));
  try { return await fn(tmp); } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
}

function standardRoutes(ownId, { title = 'Project Alpha', computerId = COMP_A, extra = {} } = {}) {
  return {
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: { workstreams: [homeEntry(ownId, { title })], pagination: { hasMore: false, nextCursor: null } },
    },
    [`GET /api/v0/sessions/${ownId}`]: {
      status: 200,
      json: { sessionId: ownId, title, status: 'running', computerId },
    },
    'GET /api/v0/computers': {
      status: 200,
      json: { computers: [{ id: computerId, name: 'Host Alpha' }] },
    },
    ...extra,
  };
}

function makeModelCheckRoutes(targetId, { answerModelId = 'model-orch', postSpec } = {}) {
  let checkBody = null;
  let seq = 0;
  return {
    [`PATCH /api/v0/sessions/${targetId}`]: { status: 200, json: { ok: true } },
    [`POST /api/v0/sessions/${targetId}/messages`]: (rec) => {
      const txt = rec.body?.text ?? '';
      if (txt.startsWith('[wsr/1 CHECK ')) checkBody = txt;
      return typeof postSpec === 'function' ? postSpec(rec) : (postSpec ?? { status: 200, json: { ok: true } });
    },
    [`GET /api/v0/sessions/${targetId}/messages`]: () => {
      seq += 2;
      return {
        status: 200,
        json: {
          messages: [
            { seq, role: 'assistant', modelId: answerModelId, text: 'ok' },
            { seq: seq - 1, role: 'user', text: checkBody },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
      };
    },
  };
}

function makeEnv(tmp, {
  routes = {}, env = {}, clock, uuidStart = 100, fsOverrides, execFile, builtinCatalog,
} = {}) {
  const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
  const mergedFs = {
    stat: async (orig, p, ...r) => (p === defaultProg ? { isFile: () => true } : orig(p, ...r)),
    access: async (orig, p, ...r) => (p === defaultProg ? undefined : orig(p, ...r)),
    ...fsOverrides,
  };
  const recFs = makeRecordingFs(mergedFs);
  const recFetch = makeFakeFetch(routes);
  const out = [], err = [];
  const clk = clock ?? { t: Date.parse('2026-05-01T12:00:00.000Z') };
  let seq = uuidStart;
  const execCalls = [];
  const fakeExec = async (...args) => {
    execCalls.push(args);
    if (execFile) return execFile(...args);
    return { stdout: HELP_MODELS };
  };
  const hasPath = Object.keys(env).some((k) => (process.platform === 'win32' ? /^path$/i.test(k) : k === 'PATH'));
  const deps = {
    os: { userInfo: () => ({ homedir: tmp, username: 'test' }), homedir: () => tmp, tmpdir: os.tmpdir },
    fs: recFs.fs,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, ...(hasPath ? {} : { PATH: defaultBin }), ...env },
    fetch: recFetch.fetch,
    execFile: fakeExec,
    sleep: async (ms) => { clk.t += ms; },
    now: () => new Date(clk.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...(builtinCatalog !== undefined ? { builtinCatalog } : {}),
  };
  const stateDir = path.join(tmp, STATE_DIR_NAME);
  return {
    deps, out, err, clock: clk, stateDir, execCalls,
    fsMutating: recFs.mutating, calls: recFetch.calls,
    posts: () => recFetch.calls.filter((c) => c.method === 'POST'),
  };
}

async function setupActiveProject(tmp, mainId, { clock, templates = null } = {}) {
  const e = makeEnv(tmp, { routes: standardRoutes(mainId), env: { FACTORY_SESSION_ID: mainId }, clock });
  assert.equal(await runCli(['start'], e.deps), EXIT.OK);
  if (templates !== null) {
    await fsp.writeFile(
      path.join(e.stateDir, 'catalog.json'),
      JSON.stringify({ formatVersion: 1, templates }, null, 2) + '\n',
      'utf8',
    );
  }
  const proj = await readOnlyProject(e.stateDir);
  return { stateDir: e.stateDir, proj };
}

async function addAndDeliverWork(mainHome, childHome, mainId, childId, argv, clock) {
  let startBody = null;
  let assignBody = null;
  const eAdd = makeEnv(mainHome, {
    clock,
    env: { FACTORY_SESSION_ID: mainId },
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
  const addExit = await runCli(argv, eAdd.deps);
  assert.equal(addExit, EXIT.OK);

  let ackText = null;
  const eChild = makeEnv(childHome, {
    clock,
    env: { FACTORY_SESSION_ID: childId },
    routes: {
      [`POST /api/v0/sessions/${mainId}/messages`]: (rec) => {
        ackText = rec.body.text;
        return { status: 200, json: { ok: true } };
      },
    },
  });
  assert.equal(await runCli(['receive', assignBody], eChild.deps), EXIT.OK);

  const eAck = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
  assert.equal(await runCli(['receive', ackText], eAck.deps), EXIT.OK);

  let workPostBody = null;
  const eWork = makeEnv(mainHome, {
    clock,
    env: { FACTORY_SESSION_ID: mainId },
    routes: {
      [`POST /api/v0/sessions/${childId}/messages`]: (rec) => {
        workPostBody = rec.body.text;
        return { status: 200, json: { ok: true } };
      },
    },
  });
  assert.equal(await runCli(['status'], eWork.deps), EXIT.OK);
  return { startBody, assignBody, workPostBody, stateDir: eAdd.stateDir };
}

function parseFrontmatter(raw) {
  const normalized = raw.replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n/.exec(normalized);
  assert.ok(m, 'missing YAML frontmatter');
  const fields = {};
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { fields, body: normalized.slice(m[0].length) };
}

async function listFilesRecursive(dir) {
  const out = [];
  const walk = async (cur) => {
    const entries = await fsp.readdir(cur, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) await walk(full);
      else out.push(full);
    }
  };
  await walk(dir);
  return out.sort();
}

function extractWsrCommands(text) {
  const found = new Set();
  const multiWordHeads = new Set(['team', 'project', 'host', 'model', 'handoff']);
  const re = /`wsr\s+([^`]+)`/g;
  for (const m of text.matchAll(re)) {
    const tokens = m[1].trim().split(/\s+/);
    const head = tokens[0];
    if (!head || head.startsWith('<') || head.startsWith('$') || head.startsWith('-')) continue;
    if (multiWordHeads.has(head) && tokens[1] && !tokens[1].startsWith('-') && !tokens[1].startsWith('[') && !tokens[1].startsWith('<')) {
      for (const sub of tokens[1].split(/\\?\|/)) {
        found.add(`${head} ${sub}`);
      }
    } else {
      found.add(head);
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// 1. Shipped starter catalog data test
// ---------------------------------------------------------------------------
const CATALOG_DIR = new URL('../workstream-router/catalog/', import.meta.url);
const FIELDS = ['id', 'category', 'title', 'text', 'source'];
const CATEGORIES = new Set(['engineering', 'security', 'data', 'product']);

test('starter catalog: 25 entries with all five fields, unique ids, only custom without text', async () => {
  const data = JSON.parse(await readFile(new URL('templates.json', CATALOG_DIR), 'utf8'));
  assert.deepEqual(Object.keys(data).sort(), ['formatVersion', 'templates']);
  assert.equal(data.formatVersion, 1);
  assert.ok(Array.isArray(data.templates));
  assert.equal(data.templates.length, 25);
  const ids = new Set();
  for (const entry of data.templates) {
    assert.deepEqual(Object.keys(entry).sort(), [...FIELDS].sort(), String(entry.id));
    for (const f of FIELDS) assert.equal(typeof entry[f], 'string', `${entry.id}: ${f}`);
    for (const f of ['id', 'category', 'title', 'source']) {
      assert.ok(entry[f].trim().length > 0, `${entry.id}: ${f} empty`);
    }
    assert.match(entry.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(CATEGORIES.has(entry.category), `${entry.id}: category ${entry.category}`);
    assert.equal(entry.text === '', entry.id === 'custom', `${entry.id}: text`);
    assert.equal(ids.has(entry.id), false, `duplicate id ${entry.id}`);
    ids.add(entry.id);
  }
  assert.ok(ids.has('custom'));
});

test('fresh HOME without catalog.json resolves built-in template and delivers built-in text in POST body', async () => {
  const shipped = JSON.parse(await fsp.readFile(SHIPPED_CATALOG, 'utf8'));
  const expected = shipped.templates.find((t) => t.id === 'core-development-partner');
  assert.ok(expected);

  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const { stateDir } = await setupActiveProject(mainHome, mainId, { clock });
      const hasUserCatalog = await fsp.access(path.join(stateDir, 'catalog.json')).then(() => true, () => false);
      assert.equal(hasUserCatalog, false);

      const { startBody, workPostBody } = await addAndDeliverWork(
        mainHome,
        childHome,
        mainId,
        childId,
        ['team', 'add', '--template', 'core-development-partner', '--model', 'model-orch', '--agent-model', 'model-agent'],
        clock,
      );

      const proj = await readOnlyProject(stateDir);
      const seat = proj.slots[0];
      const slot8 = seat.roleId.slice(0, 8).toLowerCase();
      assert.equal(startBody.title, `${expected.title} [wsr:${slot8}]`);
      assert.deepEqual(seat.source, { kind: 'template', id: 'core-development-partner' });
      assert.equal(seat.workText, expected.text);
      assert.equal(workPostBody.split('\n').slice(4).join('\n'), expected.text);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Fresh directory without Git and without config file: start then team add
// ---------------------------------------------------------------------------
test('fresh directory without git or config file runs start then built-in team add with exit 0', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1), childId = uid(2);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const stateDir = path.join(tmp, STATE_DIR_NAME);
    assert.equal(await fsp.access(path.join(tmp, '.git')).then(() => true, () => false), false);
    assert.equal(await fsp.access(path.join(stateDir, 'config.json')).then(() => true, () => false), false);
    assert.equal(await fsp.access(path.join(stateDir, 'catalog.json')).then(() => true, () => false), false);

    const eStart = makeEnv(tmp, {
      clock,
      routes: standardRoutes(mainId),
      env: { FACTORY_SESSION_ID: mainId },
    });
    assert.equal(await runCli(['start'], eStart.deps), EXIT.OK);
    assert.equal(eStart.execCalls.length, 0);

    const eAdd = makeEnv(tmp, {
      clock,
      env: { FACTORY_SESSION_ID: mainId },
      routes: {
        'POST /api/v0/sessions/workstreams': {
          status: 201,
          json: { sessionId: childId, computerId: COMP_A, messageId: uid(91) },
        },
        ...makeModelCheckRoutes(childId, { answerModelId: 'model-orch' }),
      },
    });
    assert.equal(
      await runCli(['team', 'add', '--template', 'launch', '--model', 'model-orch', '--agent-model', 'model-agent'], eAdd.deps),
      EXIT.OK,
    );
    assert.equal(eAdd.execCalls.some(([cmd]) => /(?:^|[\\/])git(?:\.exe)?$/i.test(String(cmd))), false);
    const proj = await readOnlyProject(stateDir);
    assert.equal(proj.slots.length, 1);
    assert.equal(proj.slots[0].name, 'Launch');
    assert.equal(proj.slots[0].state, 'ASSIGNING');
  });
});

// ---------------------------------------------------------------------------
// 4. User catalog override wins as a whole entry; other built-in ids still work
// ---------------------------------------------------------------------------
test('user catalog.json entry overrides built-in template title and text while other built-in ids still resolve', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2), childId2 = uid(3);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const { stateDir } = await setupActiveProject(mainHome, mainId, {
        clock,
        templates: [{ id: 'migration', title: 'Mig', text: 'Own text' }],
      });

      const { startBody, workPostBody } = await addAndDeliverWork(
        mainHome,
        childHome,
        mainId,
        childId,
        ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
        clock,
      );

      const proj = await readOnlyProject(stateDir);
      const seat = proj.slots[0];
      const slot8 = seat.roleId.slice(0, 8).toLowerCase();
      assert.equal(startBody.title, `Mig [wsr:${slot8}]`);
      assert.equal(seat.name, 'Mig');
      assert.equal(seat.workText, 'Own text');
      assert.equal(workPostBody.split('\n').slice(4).join('\n'), 'Own text');

      // Another built-in id not listed in user catalog.json still resolves from built-in catalog
      const eOther = makeEnv(mainHome, {
        clock,
        uuidStart: 300,
        env: { FACTORY_SESSION_ID: mainId },
        routes: {
          'POST /api/v0/sessions/workstreams': {
            status: 201,
            json: { sessionId: childId2, computerId: COMP_A, messageId: uid(92) },
          },
          ...makeModelCheckRoutes(childId2, { answerModelId: 'model-orch' }),
        },
      });
      assert.equal(
        await runCli(['team', 'add', '--template', 'data-partner', '--model', 'model-orch', '--agent-model', 'model-agent'], eOther.deps),
        EXIT.OK,
      );
      const proj2 = await readOnlyProject(stateDir);
      assert.equal(proj2.slots.length, 2);
      assert.equal(proj2.slots[1].name, 'Data Partner');
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Invalid user catalog.json with a built-in id exits 2 with 0 writes, 0 network
// ---------------------------------------------------------------------------
test('invalid user catalog.json (extra root field) with a built-in id exits 2 with 0 writes and 0 network', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });
    await fsp.writeFile(
      path.join(stateDir, 'catalog.json'),
      JSON.stringify({ formatVersion: 1, extraField: true, templates: [] }),
      'utf8',
    );
    const before = await snapshotTree(stateDir);

    const e = makeEnv(tmp, { clock, env: { FACTORY_SESSION_ID: mainId } });
    assert.equal(
      await runCli(
        ['team', 'add', '--template', 'core-development-partner', '--model', 'model-orch', '--agent-model', 'model-agent'],
        e.deps,
      ),
      EXIT.USAGE,
    );
    assert.match(e.err.join('\n'), /unknown root field/);
    assert.equal(e.fsMutating.length, 0);
    assert.equal(e.calls.length, 0);
    assert.deepEqual(await snapshotTree(stateDir), before);
  });
});

// ---------------------------------------------------------------------------
// 6. custom template without and with --text-file
// ---------------------------------------------------------------------------
test('custom template requires --text-file (exit 2, 0 writes, 0 network) and succeeds with --text-file', async () => {
  await withTempHome(async (mainHome) => {
    await withTempHome(async (childHome) => {
      const mainId = uid(1), childId = uid(2);
      const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
      const { stateDir } = await setupActiveProject(mainHome, mainId, { clock });
      const before = await snapshotTree(stateDir);

      // Without --text-file -> exit 2 with --text-file hint, 0 writes, 0 network
      const eFail = makeEnv(mainHome, { clock, env: { FACTORY_SESSION_ID: mainId } });
      assert.equal(
        await runCli(['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent'], eFail.deps),
        EXIT.USAGE,
      );
      assert.match(eFail.err.join('\n'), /--text-file/);
      assert.equal(eFail.fsMutating.length, 0);
      assert.equal(eFail.calls.length, 0);
      assert.deepEqual(await snapshotTree(stateDir), before);

      // With --text-file -> exit 0 and delivers text from file
      const textFile = path.join(mainHome, 'custom-task.txt');
      await fsp.writeFile(textFile, 'Custom work line one.\nCustom work line two.\n', 'utf8');
      const { startBody, workPostBody } = await addAndDeliverWork(
        mainHome,
        childHome,
        mainId,
        childId,
        ['team', 'add', '--template', 'custom', '--model', 'model-orch', '--agent-model', 'model-agent', '--text-file', textFile],
        clock,
      );

      const proj = await readOnlyProject(stateDir);
      const seat = proj.slots[0];
      const slot8 = seat.roleId.slice(0, 8).toLowerCase();
      assert.equal(startBody.title, `Custom [wsr:${slot8}]`);
      assert.deepEqual(seat.source, { kind: 'template', id: 'custom' });
      assert.equal(seat.workText, 'Custom work line one.\nCustom work line two.\n');
      assert.equal(workPostBody.split('\n').slice(4).join('\n'), 'Custom work line one.\nCustom work line two.\n');
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Invalid, missing, or malformed built-in catalog exits 1 cleanly
// ---------------------------------------------------------------------------
test('injected built-in catalog missing source, missing file, or malformed JSON exits 1 with 0 writes, 0 network, and no path/content leak', async () => {
  await withTempHome(async (tmp) => {
    const mainId = uid(1);
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const { stateDir } = await setupActiveProject(tmp, mainId, { clock });

    const shipped = JSON.parse(await fsp.readFile(SHIPPED_CATALOG, 'utf8'));
    const noSource = structuredClone(shipped);
    delete noSource.templates[2].source;
    const noSourcePath = path.join(tmp, 'builtin-no-source.json');
    await fsp.writeFile(noSourcePath, JSON.stringify(noSource), 'utf8');

    const noCategory = structuredClone(shipped);
    delete noCategory.templates[0].category;
    const noCategoryPath = path.join(tmp, 'builtin-no-category.json');
    await fsp.writeFile(noCategoryPath, JSON.stringify(noCategory), 'utf8');

    const blankSource = structuredClone(shipped);
    blankSource.templates[1].source = '   ';
    const blankSourcePath = path.join(tmp, 'builtin-blank-source.json');
    await fsp.writeFile(blankSourcePath, JSON.stringify(blankSource), 'utf8');

    const missingPath = path.join(tmp, 'builtin-does-not-exist.json');

    const malformedPath = path.join(tmp, 'builtin-malformed.json');
    const secretContent = 'INTERNAL_MARKER_CONTENT_NEVER_LEAK';
    await fsp.writeFile(malformedPath, `{ broken ${secretContent}`, 'utf8');

    const cases = [
      ['entry without source', noSourcePath, null],
      ['entry without category', noCategoryPath, null],
      ['entry with blank source', blankSourcePath, null],
      ['missing built-in file', missingPath, null],
      ['malformed JSON', malformedPath, secretContent],
    ];

    for (const [label, builtinPath, forbiddenContent] of cases) {
      const before = await snapshotTree(stateDir);
      const e = makeEnv(tmp, {
        clock,
        env: { FACTORY_SESSION_ID: mainId },
        builtinCatalog: builtinPath,
      });
      assert.equal(
        await runCli(
          ['team', 'add', '--template', 'core-development-partner', '--model', 'model-orch', '--agent-model', 'model-agent'],
          e.deps,
        ),
        EXIT.FAIL,
        label,
      );
      const errText = e.err.join('\n');
      assert.match(errText, /built-in catalog is invalid/, label);
      assert.equal(errText.includes(builtinPath), false, `${label}: must not leak path`);
      assert.equal(errText.includes(path.basename(builtinPath)), false, `${label}: must not leak filename`);
      if (forbiddenContent) {
        assert.equal(errText.includes(forbiddenContent), false, `${label}: must not leak content`);
      }
      assert.equal(e.fsMutating.length, 0, `${label}: 0 writes`);
      assert.equal(e.calls.length, 0, `${label}: 0 network`);
      assert.deepEqual(await snapshotTree(stateDir), before, `${label}: state tree unchanged`);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Plugin, marketplace, commands, skill, and CLI parser alignment tests
// ---------------------------------------------------------------------------
test('plugin structure: marketplace, plugin manifest, uninstall id, commands, skill, forbidden strings, and CLI parser alignment', async () => {
  const marketplace = JSON.parse(await fsp.readFile(path.join(REPO_ROOT, '.factory-plugin', 'marketplace.json'), 'utf8'));
  const plugin = JSON.parse(await fsp.readFile(path.join(PLUGIN_ROOT, '.factory-plugin', 'plugin.json'), 'utf8'));

  assert.equal(marketplace.name, 'droid-workstream-router');
  assert.equal(Array.isArray(marketplace.plugins), true);
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, 'workstream-router');
  assert.equal(marketplace.plugins[0].source, './workstream-router');
  assert.equal((await fsp.stat(path.resolve(REPO_ROOT, marketplace.plugins[0].source))).isDirectory(), true);
  assert.equal(plugin.name, 'workstream-router');

  const pluginId = `${plugin.name}@${marketplace.name}`;
  assert.equal(pluginId, 'workstream-router@droid-workstream-router');

  // Commands directory holds exact 4 files, each with description frontmatter and no DROID_PLUGIN_ROOT
  const cmdDir = path.join(PLUGIN_ROOT, 'commands');
  const cmdFiles = (await fsp.readdir(cmdDir)).sort();
  assert.deepEqual(cmdFiles, ['start.md', 'team.md', 'ws-handoff.md', 'ws-status.md']);

  const docTexts = [];
  for (const file of cmdFiles) {
    const raw = await fsp.readFile(path.join(cmdDir, file), 'utf8');
    const { fields, body } = parseFrontmatter(raw);
    assert.equal(typeof fields.description, 'string', `${file}: description missing`);
    assert.ok(fields.description.length > 0, `${file}: description empty`);
    if (file === 'ws-handoff.md') {
      assert.equal(fields['argument-hint'], '<seat> | --main', 'ws-handoff.md must set argument-hint: <seat> | --main');
    }
    assert.equal(body.includes('DROID_PLUGIN_ROOT'), false, `${file}: body must not contain DROID_PLUGIN_ROOT`);
    docTexts.push([`commands/${file}`, raw]);
  }

  // SKILL.md frontmatter and required content
  const skillRaw = await fsp.readFile(path.join(PLUGIN_ROOT, 'skills', 'workstream-router', 'SKILL.md'), 'utf8');
  const { fields: skillFm } = parseFrontmatter(skillRaw);
  assert.equal(skillFm.name, 'workstream-router');
  // Droid's skill list cuts long descriptions (seen after about 185 characters). A member that never
  // read the skill recognizes a router message only from what is left, so the trigger comes first.
  const visible = skillFm.description.slice(0, 120);
  assert.ok(visible.includes('message begins with "[wsr/1 "'), `SKILL.md description must start with the message trigger: ${visible}`);
  assert.ok(visible.includes('every turn in a project main'), `SKILL.md description must name the main's turn start early: ${visible}`);
  assert.equal(skillRaw.includes('node "${DROID_PLUGIN_ROOT}/bin/wsr.mjs"'), true);
  assert.equal(skillRaw.includes('wsr status'), true);
  assert.equal(skillRaw.includes('wsr receive'), true);
  assert.equal(skillRaw.includes('| `wsr question -` |'), true, 'SKILL.md shows how a member asks');
  assert.equal(/On Linux and other unsupported/.test(skillRaw), false, 'SKILL.md must not call Linux unsupported');
  // Router messages reach wsr receive only through a file, never a stdin pipe built in a shell
  assert.equal(skillRaw.includes('wsr receive --file <path>'), true, 'SKILL.md shows wsr receive --file <path>');
  assert.equal(/receive -(?!-)|stdin/i.test(skillRaw), false, 'SKILL.md must not offer wsr receive on stdin');
  docTexts.push(['SKILL.md', skillRaw]);

  // Prompt template
  const promptRaw = await fsp.readFile(path.join(PLUGIN_ROOT, 'templates', 'router-workstream-prompt.md'), 'utf8');
  docTexts.push(['router-workstream-prompt.md', promptRaw]);
  assert.equal(promptRaw.includes('wsr receive --file <path>'), true, 'router-workstream-prompt.md shows wsr receive --file <path>');

  // Wait text that team members receive, read from the module source because it is not exported
  const projectSrc = await fsp.readFile(path.join(PLUGIN_ROOT, 'bin', 'project.mjs'), 'utf8');
  const waitSrc = projectSrc.match(/const WAIT_BRIEF = \[[\s\S]*?\]\.join/)?.[0];
  assert.equal(typeof waitSrc, 'string', 'project.mjs defines WAIT_BRIEF');
  assert.equal(waitSrc.includes('wsr receive --file <path>'), true, 'WAIT_BRIEF shows wsr receive --file <path>');

  // Every agent-facing text hands router messages to wsr receive only through a file
  for (const [name, raw] of [...docTexts, ['project.mjs WAIT_BRIEF', waitSrc]]) {
    for (const m of raw.matchAll(/wsr\s+receive\b.{0,17}/g)) {
      assert.equal(m[0].replace(/^wsr\s+receive/, 'wsr receive').startsWith('wsr receive --file <path>'), true, `${name}: wsr receive must use --file <path>, found "${m[0]}"`);
    }
    assert.equal(/receive -(?!-)|stdin/i.test(raw), false, `${name} must not offer wsr receive on stdin`);
  }

  // No file under workstream-router/ mentions ws-msg
  const allPluginFiles = await listFilesRecursive(PLUGIN_ROOT);
  assert.ok(allPluginFiles.length > 0);
  for (const filePath of allPluginFiles) {
    const content = await fsp.readFile(filePath, 'utf8');
    const rel = path.relative(REPO_ROOT, filePath);
    assert.equal(content.includes('ws-msg'), false, `${rel} must not mention ws-msg`);
  }

  // Every wsr <cmd> mentioned in SKILL.md, commands, and prompt template is accepted by the CLI parser
  const sampleMsg = buildMessage({
    typ: 'MSG', eventId: uid(50), from: uid(1), target: uid(2), name: 'Main', text: 'hello',
  }).body;
  const sampleArgv = (sendFile) => ({
    start: ['start'],
    status: ['status'],
    messages: ['messages'],
    receive: ['receive', sampleMsg],
    list: ['list'],
    replies: ['replies', uid(2)],
    send: ['send', uid(2), '--file', sendFile],
    questions: ['questions'],
    question: ['question', 'ready?'],
    answer: ['answer', uid(50), '--source', 'user', 'approved'],
    'team add': ['team', 'add', '--template', 'migration', '--model', 'model-orch', '--agent-model', 'model-agent'],
    'team show': ['team', 'show', 'seat1'],
    'team continue': ['team', 'continue', 'seat1'],
    'team release': ['team', 'release', 'seat1'],
    'team cancel': ['team', 'cancel', 'seat1'],
    'team drop': ['team', 'drop', 'seat1'],
    'model set': ['model', 'set', uid(2), 'model-orch', '--force'],
    'project close': ['project', 'close'],
    uninstall: ['uninstall'],
  });

  const mentioned = new Set();
  for (const [, raw] of docTexts) {
    for (const cmd of extractWsrCommands(raw)) mentioned.add(cmd);
  }
  assert.ok(mentioned.size >= 10, `expected at least 10 wsr commands, found ${mentioned.size}`);

  await withTempHome(async (tmp) => {
    const sendFile = path.join(tmp, 'send-sample.txt');
    await fsp.writeFile(sendFile, 'hello\n', 'utf8');
    const argvMap = sampleArgv(sendFile);
    for (const cmd of [...mentioned].sort()) {
      if (cmd === 'handoff' || cmd.startsWith('handoff ')) continue;
      const argv = argvMap[cmd] ?? cmd.split(' ');
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: uid(1) },
        routes: () => { throw new Error('parser check must not reach network'); },
        fsOverrides: {
          lstat: async () => { throw Object.assign(new Error('stop after parse'), { code: 'EACCES' }); },
        },
      });
      const code = await runCli(argv, e.deps);
      assert.notEqual(code, EXIT.USAGE, `CLI parser rejected "${cmd}": ${e.err.join('\n')}`);
      assert.equal(e.err.join('\n').startsWith('usage:'), false, `CLI parser usage error for "${cmd}"`);
      assert.equal(e.calls.length, 0, `${cmd}: 0 network calls`);
      assert.equal(e.fsMutating.length, 0, `${cmd}: 0 writes`);
    }

    // Every `wsr handoff ...` call in the plugin texts (including `--main` and `mainSwitch`), with all options and a valid D1/A7 file for --file, passes the CLI parser
    const d1File = path.join(tmp, 'valid-d1.json');
    await fsp.writeFile(d1File, JSON.stringify({
      task: 'Catalog parser check',
      status: 'Ready',
      work_state_ref: 'branch feat/catalog commit abc1234',
      evidence_ref: 'node --test green',
      next_step: 'Continue',
    }, null, 2), 'utf8');
    const a7File = path.join(tmp, 'valid-a7.json');
    await fsp.writeFile(a7File, JSON.stringify({
      task: 'Catalog parser check',
      status: 'Ready',
      work_state_ref: 'branch feat/catalog commit abc1234',
      evidence_ref: 'node --test green',
      next_step: 'Continue',
      project_rules: 'Follow repository guidelines.',
      user_questions: 'none',
      approvals: 'none',
    }, null, 2), 'utf8');

    const expandHandoffCall = (rawTail) => {
      const stripBrackets = (s) => s.replace(/\[([^\]]+)\]/g, '$1');
      const dropBrackets = (s) => s.replace(/\[[^\]]+\]/g, '');
      const variants = [...new Set([stripBrackets(rawTail), dropBrackets(rawTail)].map((s) => s.trim()))];
      return variants.map((v) => {
        const toks = v.replace(/<[^>]+>/g, '<>').split(/\s+/).filter(Boolean);
        const isMain = toks.includes('--main');
        return ['handoff', ...toks.map((t, i) => {
          if (t !== '<>') return t;
          const prev = toks[i - 1];
          if (prev === '--file') return isMain ? a7File : d1File;
          if (prev === '--to') return uid(3);
          if (prev === '--passcode') return 'handoff-00000001-0000beef';
          if (prev === '--model') return 'model-orch';
          if (prev === 'confirm') return '00000001';
          return 'Worker';
        })];
      });
    };

    const handoffCalls = [];
    for (const [name, raw] of docTexts) {
      for (const m of raw.matchAll(/`wsr\s+handoff(?:\s+([^`]*))?`/g)) {
        const tail = (m[1] ?? '').trim();
        for (const argv of expandHandoffCall(tail)) handoffCalls.push([name, argv]);
      }
    }
    for (const sub of ['ask', 'new', 'start', 'confirm', 'abort']) {
      assert.ok(
        handoffCalls.some(([, argv]) => argv[1] === sub),
        `plugin texts must document wsr handoff ${sub}`,
      );
    }
    assert.ok(
      handoffCalls.some(([, argv]) => argv[1] === 'new' && argv.includes('--main')),
      'plugin texts must document wsr handoff new --main',
    );
    assert.ok(
      handoffCalls.some(([, argv]) => argv[1] === 'abort' && argv.includes('--main')),
      'plugin texts must document wsr handoff abort --main',
    );
    for (const [name, argv] of handoffCalls) {
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: uid(1) },
        routes: () => { throw new Error('parser check must not reach network'); },
        fsOverrides: {
          lstat: async () => { throw Object.assign(new Error('stop after parse'), { code: 'EACCES' }); },
        },
      });
      const code = await runCli(argv, e.deps);
      assert.notEqual(code, EXIT.USAGE, `${name}: CLI parser rejected "${argv.join(' ')}": ${e.err.join('\n')}`);
      assert.equal(e.err.join('\n').startsWith('usage:'), false, `${name}: CLI parser usage error for "${argv.join(' ')}"`);
      assert.equal(e.calls.length, 0, `${name}: ${argv.join(' ')}: 0 network calls`);
      assert.equal(e.fsMutating.length, 0, `${name}: ${argv.join(' ')}: 0 writes`);
    }

    // Counter-tests: unknown option or unsupported --main on handoff calls must exit 2 without HTTP or writes
    for (const badArgv of [
      ['handoff', 'new', 'Worker', '--file', d1File, '--passcode', 'handoff-00000001-0000beef', '--unknown-option'],
      ['handoff', 'ask', '--main'],
      ['handoff', 'start', '--main'],
      ['handoff', 'start', 'Worker', '--to', uid(3), '--file', a7File, '--passcode', 'handoff-00000001-0000beef', '--main'],
    ]) {
      const eBad = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: uid(1) },
        routes: () => { throw new Error('parser check must not reach network'); },
        fsOverrides: {
          lstat: async () => { throw Object.assign(new Error('stop after parse'), { code: 'EACCES' }); },
        },
      });
      assert.equal(await runCli(badArgv, eBad.deps), EXIT.USAGE, `bad handoff call must exit 2: ${badArgv.join(' ')}`);
      assert.equal(eBad.err.join('\n').startsWith('usage:'), true);
      assert.equal(eBad.calls.length, 0);
      assert.equal(eBad.fsMutating.length, 0);
    }
  });

  // Every full `wsr team add ...` call in the docs, placeholders filled in, passes the CLI parser
  const teamAddCalls = [];
  for (const [name, raw] of docTexts) {
    for (const m of raw.matchAll(/`wsr team add ([^`]*)`/g)) {
      const sample = { '--template': 'migration', '--model': 'model-orch', '--agent-model': 'model-agent', '--existing': uid(2), '--text-file': 'TEXT_FILE' };
      const tokens = m[1].replace(/<[^>]+>/g, '<>').split(/\s+/).filter(Boolean);
      teamAddCalls.push([name, ['team', 'add', ...tokens.map((t, i) => (t === '<>' ? sample[tokens[i - 1]] ?? 'x' : t))]]);
    }
  }
  assert.ok(
    teamAddCalls.some(([name, argv]) => name === 'commands/team.md' && argv.includes('--existing')),
    'commands/team.md shows a full --existing call',
  );
  await withTempHome(async (tmp) => {
    const textFile = path.join(tmp, 'seat.txt');
    await fsp.writeFile(textFile, 'task text', 'utf8');
    for (const [name, call] of teamAddCalls) {
      const argv = call.map((t) => (t === 'TEXT_FILE' ? textFile : t));
      const e = makeEnv(tmp, {
        env: { FACTORY_SESSION_ID: uid(1) },
        routes: () => { throw new Error('parser check must not reach network'); },
        fsOverrides: {
          lstat: async () => { throw Object.assign(new Error('stop after parse'), { code: 'EACCES' }); },
        },
      });
      const code = await runCli(argv, e.deps);
      assert.notEqual(code, EXIT.USAGE, `${name}: CLI parser rejected "${argv.join(' ')}": ${e.err.join('\n')}`);
    }
  });
});
