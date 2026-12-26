import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { pathMod } from '../workstream-router/bin/delivery.mjs';
import { writeMainRecord } from './helpers/main-handoff.mjs';
import { isFsWrite } from '../test-helpers/fs-writes.mjs';
import { assertStateInTemp } from '../test-helpers/state-paths.mjs';
import { uid } from '../test-helpers/session-api.mjs';

// Seam tests for main handoff — S14 (plugin text: A7, A12, generic parser walk;
// A8-A11 exact runtime texts are produced and asserted verbatim in S1a, S5b/c, S6a, S7b/f, S10e, S11b, S12a).

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'workstream-router');
const FAKE_KEY = 'test-key-not-real';
const CASE_MS = 25000;

async function withTempHome(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-mh-txt-'));
  const home = path.join(root, 'home');
  await fsp.mkdir(home, { recursive: true });
  try {
    return await fn({ root, home });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(m, 'missing YAML frontmatter');
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const idx = line.indexOf(':');
    assert.ok(idx > 0, `invalid frontmatter line: ${line}`);
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return { fields, body: m[2] };
}

function makeParserOnlyEnv(homeDir) {
  const stateDir = pathMod(process.platform).join(homeDir, STATE_DIR_NAME);
  const calls = [];
  const fsMutating = [];
  const out = [];
  const err = [];
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = async (...args) => {
      if (isFsWrite(name, args)) {
        fsMutating.push({ name, args });
        throw new Error(`parser check must not write (${name})`);
      }
      if (name === 'lstat') {
        throw Object.assign(new Error('stop after parse'), { code: 'EACCES' });
      }
      return fsp[name](...args);
    };
  }
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: wrapped,
    platform: process.platform,
    env: { FACTORY_API_KEY: FAKE_KEY, FACTORY_SESSION_ID: uid(1) },
    fetch: async (url) => {
      calls.push(url);
      throw new Error(`parser check must not reach network (${url})`);
    },
    execFile: async () => ({ stdout: 'Available Models:\n  model-orch (Orchestrator)\n', stderr: '' }),
    sleep: async () => {},
    now: () => new Date('2026-06-01T12:00:00.000Z'),
    randomUUID: () => uid(99),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { deps, out, err, calls, fsMutating, stateDir };
}

function expandCallVariants(headTokens, rawTail, { a7File, d1File }) {
  const stripBrackets = (s) => s.replace(/\[([^\]]+)\]/g, '$1');
  const dropBrackets = (s) => s.replace(/\[[^\]]+\]/g, '');
  const variants = [...new Set([stripBrackets(rawTail), dropBrackets(rawTail)].map((s) => s.trim()))];
  return variants.map((v) => {
    const cleaned = v.replace(/\$\{[^}]+\}/g, '<>').replace(/<[^>]+>/g, '<>');
    const toks = cleaned.split(/\s+/).filter(Boolean);
    const isMain = toks.includes('--main');
    const full = [...headTokens, ...toks];
    return full.map((t, i) => {
      if (t !== '<>') return t;
      const prev = full[i - 1];
      if (prev === '--file') return isMain ? a7File : d1File;
      if (prev === '--to') return uid(3);
      if (prev === '--passcode') return 'handoff-00000001-0000beef';
      if (prev === '--model') return 'model-orch';
      if (prev === 'confirm') return '00000001';
      return 'Worker';
    });
  });
}

async function readPluginTextsAndBins() {
  const docs = [];
  const cmdDir = path.join(PLUGIN_ROOT, 'commands');
  for (const file of (await fsp.readdir(cmdDir)).sort()) {
    docs.push([`commands/${file}`, await fsp.readFile(path.join(cmdDir, file), 'utf8')]);
  }
  docs.push(['SKILL.md', await fsp.readFile(path.join(PLUGIN_ROOT, 'skills', 'workstream-router', 'SKILL.md'), 'utf8')]);
  docs.push(['router-workstream-prompt.md', await fsp.readFile(path.join(PLUGIN_ROOT, 'templates', 'router-workstream-prompt.md'), 'utf8')]);
  docs.push(['README.md', await fsp.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8')]);

  const bins = [];
  const binDir = path.join(PLUGIN_ROOT, 'bin');
  for (const file of (await fsp.readdir(binDir)).filter((f) => f.endsWith('.mjs')).sort()) {
    bins.push([`bin/${file}`, await fsp.readFile(path.join(binDir, file), 'utf8')]);
  }
  return { docs, bins };
}

// ===========================================================================
// S14: Plugin text (A7, A12) and parser walk
// ===========================================================================

test('main handoff S14a: A7 commands/ws-handoff.md frontmatter and --main steps 1-6, generic parser walk of plugin texts & router hints, no bare wsr team show, counter-checks exit 2', { timeout: CASE_MS }, async () => {
  const handoffRaw = await fsp.readFile(path.join(PLUGIN_ROOT, 'commands', 'ws-handoff.md'), 'utf8');
  const { fields, body } = parseFrontmatter(handoffRaw);

  // A7 frontmatter
  assert.equal(
    fields.description,
    'Hand a team seat or the main to a new session started by the router',
    `commands/ws-handoff.md description mismatch: ${fields.description}`,
  );
  assert.equal(
    fields['argument-hint'],
    '<seat> | --main',
    `commands/ws-handoff.md argument-hint mismatch: ${fields['argument-hint']}`,
  );

  // Existing <seat> flow kept (A1)
  assert.equal(body.includes('wsr handoff ask <seat>'), true, 'seat flow must keep wsr handoff ask <seat>');
  assert.equal(body.includes('wsr handoff new <seat>'), true, 'seat flow must keep wsr handoff new <seat>');
  assert.equal(body.includes('wsr handoff abort <seat>'), true, 'seat flow must keep wsr handoff abort <seat>');

  // A7 --main section: key facts of steps 1-6
  assert.equal(body.includes('--main'), true, 'ws-handoff.md must have a --main section');
  // Step 1: update + format 8 + restart + wsr handoff check
  assert.match(body, /format\s+(?:version\s+)?8/i, 'A7 step 1 must require format 8');
  assert.equal(body.includes('`wsr handoff`'), true, 'A7 step 1 must check open handoffs with `wsr handoff`');
  // Step 2: all 8 JSON keys, keine, no invisible characters or key-like parts
  for (const key of ['task', 'status', 'work_state_ref', 'evidence_ref', 'next_step', 'project_rules', 'user_questions', 'approvals']) {
    assert.equal(body.includes(key), true, `A7 step 2 must name record key "${key}"`);
  }
  assert.equal(body.includes('none'), true, 'A7 step 2 must mention "none" when nothing to list');
  // Step 3: model & MODEL_MISSING
  assert.equal(body.includes('MODEL_MISSING'), true, 'A7 step 3 must mention MODEL_MISSING');
  // Step 4: wsr handoff new --main --file + state= + refusal codes
  assert.match(body, /wsr handoff new --main --file/, 'A7 step 4 must show wsr handoff new --main --file');
  for (const code of ['TEAM_REBUILDING', 'HANDOFF_OPEN', 'MAIN_SWITCH_OPEN', 'TOO_MANY_SEATS', 'START_REFUSED']) {
    assert.equal(body.includes(code), true, `A7 step 4 must mention ${code}`);
  }
  // Step 5: stays main until switched + abort --main
  assert.equal(body.includes('wsr handoff abort --main'), true, 'A7 step 5 must show wsr handoff abort --main');
  // Step 6: after switched -> A10 (wsr receive, wsr archive-self)
  assert.equal(body.includes('wsr archive-self'), true, 'A7 step 6 must mention wsr archive-self');

  // No plugin doc or router bin file names `wsr team show` without a seat argument (R1-12)
  const { docs, bins } = await readPluginTextsAndBins();
  const bareTeamShowRe = /(?:^|[^\w-])wsr\s+team\s+show(?:\s*(?:[`'",.;:)\]\r\n]|$))/gm;
  for (const [name, raw] of [...docs, ...bins]) {
    const bare = [...raw.matchAll(bareTeamShowRe)];
    assert.equal(bare.length, 0, `${name} must not mention "wsr team show" without a seat: ${JSON.stringify(bare.map((m) => m[0]))}`);
  }

  // Generic parser walk: every `wsr handoff ... --main ...`, `wsr handoff main-switch ...`, and `wsr team release ...`
  // found across plugin docs and router hint strings must pass the CLI parser with 0 HTTP and 0 writes.
  await withTempHome(async ({ root, home }) => {
    const a7File = path.join(root, 'valid-a7.json');
    await writeMainRecord(a7File);
    const d1File = path.join(root, 'valid-d1.json');
    await fsp.writeFile(d1File, JSON.stringify({
      task: 'A', status: 'B', work_state_ref: 'C', evidence_ref: 'D', next_step: 'E',
    }), 'utf8');

    const extracted = [];
    for (const [name, raw] of [...docs, ...bins]) {
      for (const m of raw.matchAll(/`wsr\s+handoff\s+([^`]*--main[^`]*)`/g)) {
        for (const argv of expandCallVariants(['handoff'], m[1].trim(), { a7File, d1File })) {
          extracted.push([name, argv]);
        }
      }
      for (const m of raw.matchAll(/`wsr\s+handoff\s+main-switch(?:\s+([^`]*))?`/g)) {
        for (const argv of expandCallVariants(['handoff', 'main-switch'], (m[1] ?? '').trim(), { a7File, d1File })) {
          extracted.push([name, argv]);
        }
      }
      for (const m of raw.matchAll(/`wsr\s+team\s+release(?:\s+([^`]*))?`/g)) {
        for (const argv of expandCallVariants(['team', 'release'], (m[1] ?? '').trim(), { a7File, d1File })) {
          extracted.push([name, argv]);
        }
      }
    }

    assert.equal(
      extracted.some(([, argv]) => argv[0] === 'handoff' && argv[1] === 'new' && argv.includes('--main')),
      true,
      'plugin texts must contain a `wsr handoff new --main ...` call',
    );
    assert.equal(
      extracted.some(([, argv]) => argv[0] === 'handoff' && argv[1] === 'abort' && argv.includes('--main')),
      true,
      'plugin texts must contain a `wsr handoff abort --main` call',
    );

    for (const [name, argv] of extracted) {
      const e = makeParserOnlyEnv(home);
      assertStateInTemp(home, argv, e.deps);
      const code = await runCli(argv, e.deps);
      assert.notEqual(code, EXIT.USAGE, `${name}: parser rejected "${argv.join(' ')}": ${e.err.join('\n')}`);
      assert.equal(e.err.join('\n').startsWith('usage:'), false, `${name}: usage error for "${argv.join(' ')}"`);
      assert.equal(e.calls.length, 0, `${name}: 0 HTTP for "${argv.join(' ')}"`);
      assert.equal(e.fsMutating.length, 0, `${name}: 0 writes for "${argv.join(' ')}"`);
    }

    // Counter-checks: handoff ask --main and handoff start ... --main -> exit 2, 0 HTTP, 0 writes
    const badCalls = [
      ['handoff', 'ask', '--main'],
      ['handoff', 'start', '--main'],
      ['handoff', 'start', 'Worker', '--to', uid(3), '--file', a7File, '--passcode', 'handoff-00000001-0000beef', '--main'],
    ];
    for (const argv of badCalls) {
      const e = makeParserOnlyEnv(home);
      const code = await runCli(argv, e.deps);
      assert.equal(code, EXIT.USAGE, `expected exit 2 for "${argv.join(' ')}", got ${code}`);
      assert.equal(e.err.some((l) => l.startsWith('usage:')), true, `expected usage: on stderr for "${argv.join(' ')}"`);
      assert.equal(e.calls.length, 0);
      assert.equal(e.fsMutating.length, 0);
    }
  });
});

test('main handoff S14b: A12 SKILL.md and README.md main-handoff documentation (stage-1)', { timeout: CASE_MS }, async () => {
  const skillRaw = await fsp.readFile(path.join(PLUGIN_ROOT, 'skills', 'workstream-router', 'SKILL.md'), 'utf8');
  const { fields: skillFm, body: skillBody } = parseFrontmatter(skillRaw);

  // SKILL.md description names /ws-handoff --main
  assert.match(skillFm.description, /\/ws-handoff\s+--main/i, `SKILL.md description must name /ws-handoff --main, got: ${skillFm.description}`);

  // SKILL.md commands table lists main handoff commands (stage-1)
  assert.match(skillBody, /wsr handoff new --main --file <path>/, 'SKILL.md must list wsr handoff new --main --file <path>');
  assert.equal(skillBody.includes('wsr handoff abort --main'), true, 'SKILL.md must list wsr handoff abort --main');

  // SKILL.md child guidance: MAIN_SWITCH needs nothing; questions go to new main afterwards
  assert.equal(skillBody.includes('MAIN_SWITCH'), true, 'SKILL.md must explain MAIN_SWITCH for children');

  // SKILL.md main guidance: after switched only wsr receive; archive-self after completion; MAIN_SWITCH_OPEN; did not confirm -> release
  assert.equal(skillBody.includes('MAIN_SWITCH_OPEN'), true, 'SKILL.md must mention MAIN_SWITCH_OPEN');
  assert.equal(skillBody.includes('did not confirm the main change'), true, 'SKILL.md must mention did not confirm the main change');
  assert.match(skillBody, /wsr team release/, 'SKILL.md must mention wsr team release for unconfirmed seats');

  // README.md per A12: /ws-handoff --main, format version 8 + operating condition, rollback, limits 1-3
  const readmeRaw = await fsp.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.equal(readmeRaw.includes('/ws-handoff --main'), true, 'README.md must document /ws-handoff --main');
  assert.match(readmeRaw, /format\s+(?:version\s+)?`?8(?!\d)`?/i, 'README.md must mention format version 8');
  const mainHandoffSection = readmeRaw.split(/^## Main handoff\r?$/m)[1]?.split(/^## /m)[0] ?? '';
  const handoffCondition = 'Do not start a handoff until every machine with a team member has installed the update, uses state format `8`, and has restarted all sessions of the project.';
  assert.equal(mainHandoffSection.includes(handoffCondition), true, 'README.md must state the full operating condition in the main handoff section');
  assert.match(readmeRaw, /rollback|roll back|v2\.4\.0|forward/i, 'README.md must describe the way back / rollback');
  assert.match(readmeRaw, /same (?:host|computer|machine)|other (?:host|computer|machine)/i, 'README.md must note limit 1 (no cross-host main handoff)');
  assert.match(readmeRaw, /older|unconfirmed|NACK|UNKNOWN_TYPE|did not confirm/i, 'README.md must note limit 2 (older child router)');
  assert.match(readmeRaw, /manual|archive/i, 'README.md must note limit 3 (manual archive before completion)');
});

test('main handoff S14c: A12 SKILL.md names wsr handoff main-switch <seat> and passes parser [stage-2]', { timeout: CASE_MS }, async () => {
  const skillRaw = await fsp.readFile(path.join(PLUGIN_ROOT, 'skills', 'workstream-router', 'SKILL.md'), 'utf8');
  assert.match(skillRaw, /`wsr handoff main-switch <seat>`/, 'SKILL.md must document `wsr handoff main-switch <seat>`');
  assert.match(
    skillRaw,
    /did not confirm the main change[\s\S]{0,260}wsr handoff main-switch/i,
    'SKILL.md must link `did not confirm the main change` to `wsr handoff main-switch`',
  );

  await withTempHome(async ({ home }) => {
    const e = makeParserOnlyEnv(home);
    const argv = ['handoff', 'main-switch', 'Worker'];
    assertStateInTemp(home, argv, e.deps);
    const code = await runCli(argv, e.deps);
    assert.notEqual(code, EXIT.USAGE, `parser rejected wsr handoff main-switch: ${e.err.join('\n')}`);
    assert.equal(e.err.join('\n').startsWith('usage:'), false);
    assert.equal(e.calls.length, 0);
    assert.equal(e.fsMutating.length, 0);
  });
});
