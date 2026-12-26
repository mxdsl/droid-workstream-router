import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { pathMod } from '../workstream-router/bin/delivery.mjs';
import { CODE_VERSION, FORMAT_VERSION, STATE_DIR_NAME, resolveStateDir } from '../workstream-router/bin/state.mjs';
import { writeJson } from '../test-helpers/json-files.mjs';
import { uid } from '../test-helpers/session-api.mjs';

const CASE_MS = 20000;
const T0 = Date.parse('2026-06-15T12:00:00.000Z');
const COMP_MAIN = 'comp-main-order-r3';
const MODEL_HELP_OUT = 'Usage: droid exec [options]\n\nAvailable Models:\n  model-orch   Orchestrator model\n';

async function withTempWorkspace(fn) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-order-r3-'));
  const mainHome = path.join(root, 'main-home');
  const workDir = path.join(root, 'work');
  await fsp.mkdir(mainHome, { recursive: true });
  await fsp.mkdir(workDir, { recursive: true });
  try {
    return await fn({ root, mainHome, workDir });
  } finally {
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
}

function makeEnv(homeDir, { env = {}, clock = { t: T0 }, uuidStart = 100 } = {}) {
  const defaultBin = process.platform === 'win32' ? 'C:\\fake-bin' : '/fake-bin';
  const defaultProg = pathMod(process.platform).join(defaultBin, process.platform === 'win32' ? 'droid.exe' : 'droid');
  const wrappedFs = {
    ...fsp,
    stat: async (p, ...rest) => (p === defaultProg ? { isFile: () => true } : fsp.stat(p, ...rest)),
    access: async (p, ...rest) => (p === defaultProg ? undefined : fsp.access(p, ...rest)),
  };
  const calls = [];
  const out = [];
  const err = [];
  let seq = uuidStart;
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET' });
    return { ok: true, status: 200, text: async () => '{"ok":true}', json: async () => ({ ok: true }) };
  };
  const deps = {
    os: { userInfo: () => ({ homedir: homeDir, username: 'test' }), homedir: () => homeDir, tmpdir: os.tmpdir },
    fs: wrappedFs,
    platform: process.platform,
    env: { PATH: defaultBin, ...env },
    fetch,
    execFile: async () => ({ stdout: MODEL_HELP_OUT, stderr: '' }),
    sleep: async (ms) => { clock.t += ms; },
    now: () => new Date(clock.t),
    randomUUID: () => uid(++seq),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { deps, calls, out, err };
}

async function setupProject(ws, formatVersion = FORMAT_VERSION) {
  const mainId = uid(1);
  const nonMainId = uid(2);
  const projectId = uid(10);
  const mainRoleId = uid(11);
  const stateDir = pathMod(process.platform).join(ws.mainHome, STATE_DIR_NAME);
  const formatFile = path.join(stateDir, 'format.json');
  const projFile = path.join(stateDir, 'projects', `${projectId}.json`);
  const atIso = new Date(T0).toISOString();

  await writeJson(formatFile, {
    formatVersion,
    stateDirId: uid(90),
    createdAt: atIso,
    updatedAt: atIso,
    ...(CODE_VERSION ? { codeVersion: CODE_VERSION } : {}),
  });
  await writeJson(path.join(stateDir, 'config.json'), {
    formatVersion,
    hostComputerId: COMP_MAIN,
  });
  await writeJson(projFile, {
    formatVersion,
    projectId,
    name: 'OrderProj',
    status: 'ACTIVE',
    stateHost: COMP_MAIN,
    createdAt: atIso,
    main: {
      sessionId: mainId,
      roleId: mainRoleId,
      models: { orchestrator: 'model-orch' },
    },
    slots: [],
    questions: [],
    handoffs: [],
  });
  return { mainId, nonMainId, stateDir, formatFile, projFile };
}

test(`R3 ORDER: other S11a commands (handoff abort --main, project close, questions, archive-self) reject locally on format ${FORMAT_VERSION} without writes`, { timeout: CASE_MS }, async () => {
  const cases = [
    { label: 'handoff abort --main (non-main)', argv: ['handoff', 'abort', '--main'], useMain: false, codeRe: /^NO_PROJECT:/m },
    { label: 'project close (non-main)', argv: ['project', 'close'], useMain: false, codeRe: /^NO_PROJECT:/m },
    { label: 'questions (non-main)', argv: ['questions'], useMain: false, codeRe: /^NO_PROJECT:/m },
    { label: 'archive-self (active main, no key)', argv: ['archive-self'], useMain: true, apiKey: '', codeRe: /^ACTIVE_ROLE:/m },
  ];

  for (const sc of cases) {
    for (const dry of [true, false]) {
      await withTempWorkspace(async (ws) => {
        const { mainId, nonMainId, formatFile, projFile } = await setupProject(ws, FORMAT_VERSION);
        const fmtBefore = await fsp.readFile(formatFile);
        const projBefore = await fsp.readFile(projFile);
        const argv = [...sc.argv, ...(dry ? ['--dry'] : [])];
        const e = makeEnv(ws.mainHome, {
          env: { FACTORY_SESSION_ID: sc.useMain ? mainId : nonMainId, FACTORY_API_KEY: sc.apiKey ?? 'test-key-not-real' },
        });
        assert.ok(path.resolve(resolveStateDir(argv, e.deps)).toLowerCase().startsWith(path.resolve(ws.root).toLowerCase()));
        const code = await runCli(argv, e.deps);

        assert.equal(code, EXIT.REJECTED, `${sc.label} (dry=${dry}): expected exit 7, got ${code}: out=${JSON.stringify(e.out)} err=${JSON.stringify(e.err)}`);
        assert.match(e.err.join('\n'), sc.codeRe);
        assert.equal(e.calls.length, 0);
        assert.deepEqual(await fsp.readFile(formatFile), fmtBefore, `${sc.label} (dry=${dry}): format.json must stay byte-identical`);
        assert.deepEqual(await fsp.readFile(projFile), projBefore, `${sc.label} (dry=${dry}): project file must stay byte-identical`);
      });
    }
  }
});
