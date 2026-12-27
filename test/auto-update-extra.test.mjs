import assert from 'node:assert/strict';
import { execFile as nodeExecFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { updaterTest } from './helpers/platform.mjs';
import { writeJson } from '../test-helpers/json-files.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const UPDATER_MODULE_URL = new URL('../workstream-router/updater/auto-update.mjs', import.meta.url);
const UPDATER_MODULE_PATH = fileURLToPath(UPDATER_MODULE_URL);

const DROID_DIR = '.' + 'factory';
const UPDATER_DIR_NAME = '.droid-workstream-router-updater';
const MARKETPLACE_NAME = 'droid-workstream-router@release';
const PLUGIN_ID = `workstream-router@${MARKETPLACE_NAME}`;
const REPO_SLUG = 'example-owner/example-router';
const REPO_URL = `https://github.com/${REPO_SLUG}.git`;
const PLIST_FILENAME = 'com.droid-workstream-router.auto-update.plist';

const INSTALLED_SHA = '111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REMOTE_SHA = '222222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OTHER_SHA = '333333333333cccccccccccccccccccccccccccc';

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readLogLines(home) {
  const logPath = path.join(home, UPDATER_DIR_NAME, 'log.jsonl');
  if (!(await exists(logPath))) return [];
  const raw = await fsp.readFile(logPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function captureStderr(fn) {
  let buf = '';
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    buf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    const cb = rest.find((a) => typeof a === 'function');
    if (cb) cb();
    return true;
  };
  try {
    const result = await fn();
    return { result, stderr: buf };
  } finally {
    process.stderr.write = orig;
  }
}

async function withTempDir(prefix, fn) {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dir = await fsp.realpath(raw);
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function writeText(filePath, text) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, text, 'utf8');
}

function buildSafeChildEnv(home) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() === 'PATH') continue;
    if (k.toUpperCase() === 'FACTORY_API_KEY') continue;
    if (v !== undefined) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.PATH = '';
  return env;
}

function runNodeChild(args, cwd, home) {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      process.execPath,
      args,
      {
        cwd,
        env: buildSafeChildEnv(home),
        timeout: 10_000,
        windowsHide: true,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err && err.killed) {
          reject(new Error(`child process timed out: ${err.message}`));
          return;
        }
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

async function stopChild(child, waitMs = 5_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited
  }
  await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, waitMs);
    timer.unref();
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function parseGitSubcmd(args) {
  let i = 0;
  let hasNonInteractive = false;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '-c') {
      if (args[i + 1] === 'credential.interactive=false') hasNonInteractive = true;
      i += 2;
      continue;
    }
    if (arg === '--git-dir') {
      i += 2;
      continue;
    }
    if (arg.startsWith('--git-dir=')) {
      i += 1;
      continue;
    }
    break;
  }
  return { hasNonInteractive, subcmd: args[i], rest: args.slice(i + 1) };
}

async function createRunFixture(home, { ref = undefined, omitRef = false } = {}) {
  const installDir = path.join(home, 'installs', 'v1');
  const repoDir = path.join(home, UPDATER_DIR_NAME, 'repo.git');
  await writeText(path.join(installDir, 'bin', 'state.mjs'), 'export const FORMAT_VERSION = 8;\n');
  await writeText(path.join(installDir, '.factory-plugin', 'plugin.json'), JSON.stringify({ name: 'workstream-router', version: '2.8.0' }));

  const source = { source: 'github', repo: REPO_SLUG };
  if (!omitRef && ref !== undefined) source.ref = ref;

  await writeJson(path.join(home, DROID_DIR, 'plugins', 'known_marketplaces', 'mp.json'), {
    name: MARKETPLACE_NAME,
    entry: { source, autoUpdate: false },
  });
  await writeJson(path.join(home, DROID_DIR, 'plugins', 'installed_plugins', 'inst.json'), {
    schemaVersion: 1,
    pluginId: PLUGIN_ID,
    entry: { scope: 'user', installPath: installDir, version: INSTALLED_SHA.slice(0, 12) },
  });

  const gitCalls = [];
  const execFile = async (file, args = [], opts = {}) => {
    if (file !== 'git') throw new Error(`unexpected command: ${file}`);
    gitCalls.push({ args: [...args], opts });
    const { subcmd, rest } = parseGitSubcmd(args);
    if (subcmd === 'init') {
      await fsp.mkdir(repoDir, { recursive: true });
      return { stdout: '', stderr: '' };
    }
    if (subcmd === 'fetch') return { stdout: '', stderr: '' };
    if (subcmd === 'rev-parse') return { stdout: `${REMOTE_SHA}\n`, stderr: '' };
    if (subcmd === 'show') {
      const spec = rest[rest.length - 1];
      if (spec === 'FETCH_HEAD:workstream-router/bin/state.mjs') {
        return { stdout: 'export const FORMAT_VERSION = 8;\n', stderr: '' };
      }
      if (spec === 'FETCH_HEAD:workstream-router/.factory-plugin/plugin.json') {
        return { stdout: JSON.stringify({ name: 'workstream-router', version: '2.9.0' }), stderr: '' };
      }
    }
    throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
  };

  const deps = {
    home,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    now: () => new Date(2026, 11, 22, 12, 0),
    execFile,
    env: { PATH: '' },
    selfPath: path.join(installDir, 'updater', 'auto-update.mjs'),
    nodePath: process.execPath,
    uid: 501,
  };

  return { deps, gitCalls };
}

updaterTest('a: every git call carries -c credential.interactive=false', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-a-', async (home) => {
    const fx = await createRunFixture(home, { ref: 'release' });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls.length, 5);
    for (const call of fx.gitCalls) {
      const parsed = parseGitSubcmd(call.args);
      assert.equal(
        parsed.hasNonInteractive,
        true,
        `git ${parsed.subcmd} missing -c credential.interactive=false: ${JSON.stringify(call.args)}`,
      );
    }
  });
});

updaterTest('b: marketplace entry without source.ref fetches release, and custom ref fetches that ref', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-b1-', async (home) => {
    const fx = await createRunFixture(home, { omitRef: true });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    const fetchCall = fx.gitCalls.find((c) => parseGitSubcmd(c.args).subcmd === 'fetch');
    assert.ok(fetchCall, 'expected git fetch call');
    assert.deepEqual(parseGitSubcmd(fetchCall.args).rest.slice(-2), [REPO_URL, 'release']);
  });

  await withTempDir('wsr-extra-b2-', async (home) => {
    const fx = await createRunFixture(home, { ref: 'custom-channel' });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    const fetchCall = fx.gitCalls.find((c) => parseGitSubcmd(c.args).subcmd === 'fetch');
    assert.ok(fetchCall, 'expected git fetch call');
    assert.deepEqual(parseGitSubcmd(fetchCall.args).rest.slice(-2), [REPO_URL, 'custom-channel']);
  });
});

test('c: importing the module runs nothing and writes nothing', async () => {
  const marker = 'IMPORT_COMPLETED_OK';
  await withTempDir('wsr-extra-c-', async (home) => {
    const res = await runNodeChild(
      ['--input-type=module', '-e', `await import(process.argv[1]); process.stdout.write(${JSON.stringify(marker)});`, UPDATER_MODULE_URL.href],
      home,
      home,
    );
    assert.equal(res.code, 0, `import exited with ${res.code}: ${res.stderr}`);
    assert.equal(res.stdout, marker);
    assert.equal(res.stderr, '');
    assert.deepEqual(await fsp.readdir(home), []);
  });
});

updaterTest('d: run as a child process with empty temp HOME/USERPROFILE and empty PATH exits 0 and logs skipped', async () => {
  await withTempDir('wsr-extra-d-bin-', async (binDir) => {
    const scriptCopy = path.join(binDir, 'auto-update.mjs');
    await fsp.copyFile(UPDATER_MODULE_PATH, scriptCopy);

    await withTempDir('wsr-extra-d-home-', async (home) => {
      const res = await runNodeChild([scriptCopy, 'run'], home, home);
      assert.equal(res.code, 0, `run exited with ${res.code}: ${res.stderr}`);

      const lines = await readLogLines(home);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].decision, 'skipped');
      assert.equal(lines[0].reason, 'marketplace entry missing');
      assert.equal(await exists(path.join(home, UPDATER_DIR_NAME, 'config.json')), false);
    });

    await withTempDir('wsr-extra-d-cfg-', async (home) => {
      const configPath = path.join(home, UPDATER_DIR_NAME, 'config.json');
      const initialConfig = `${JSON.stringify({ enabled: true, windowStart: '02:00', windowEnd: '04:00' }, null, 2)}\n`;
      await writeText(configPath, initialConfig);

      const res = await runNodeChild([scriptCopy, 'run'], home, home);
      assert.equal(res.code, 0, `run exited with ${res.code}: ${res.stderr}`);

      const lines = await readLogLines(home);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].decision, 'skipped');
      assert.equal(lines[0].reason, 'marketplace entry missing');
      assert.equal(await fsp.readFile(configPath, 'utf8'), initialConfig);
    });
  });
});

updaterTest('e: paths containing & are escaped in task.xml and in the plist', async () => {
  const { install } = await import(UPDATER_MODULE_URL.href);
  const unescapedAmpRe = /&(?!amp;|lt;|gt;|quot;|apos;)/;

  await withTempDir('wsr-extra-e-', async (baseDir) => {
    const ampHome = path.join(baseDir, 'user & home');
    const selfPath = path.join(ampHome, 'src & dist', 'auto-update.mjs');
    await writeText(selfPath, '// updater\n');

    const winNodePath = 'C:\\Program Files\\R&D\\node.exe';
    const winCode = await install({
      home: ampHome,
      platform: 'win32',
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async () => ({ stdout: '', stderr: '' }),
      env: { PATH: '' },
      selfPath,
      nodePath: winNodePath,
      uid: 501,
    });
    assert.equal(winCode, 0);

    const taskXmlBuf = await fsp.readFile(path.join(ampHome, UPDATER_DIR_NAME, 'task.xml'));
    const taskXml = taskXmlBuf.subarray(2).toString('utf16le');
    assert.equal(unescapedAmpRe.test(taskXml), false, `task.xml contains unescaped &: ${taskXml}`);
    assert.ok(taskXml.includes('<Command>%SystemRoot%\\System32\\conhost.exe</Command>'));
    const argsMatch = taskXml.match(/<Arguments>([\s\S]*?)<\/Arguments>/);
    assert.ok(argsMatch, `task.xml missing <Arguments>: ${taskXml}`);
    assert.ok(argsMatch[1].includes('C:\\Program Files\\R&amp;D\\node.exe'));
    assert.ok(argsMatch[1].includes('user &amp; home'));

    const macNodePath = '/opt/r & d/bin/node';
    const macCode = await install({
      home: ampHome,
      platform: 'darwin',
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async () => ({ stdout: '', stderr: '' }),
      env: { PATH: '/opt/x & y/bin:/usr/bin' },
      selfPath,
      nodePath: macNodePath,
      uid: 501,
    });
    assert.equal(macCode, 0);

    const plist = await fsp.readFile(path.join(ampHome, 'Library', 'LaunchAgents', PLIST_FILENAME), 'utf8');
    assert.equal(unescapedAmpRe.test(plist), false, `plist contains unescaped &: ${plist}`);
    assert.ok(plist.includes('<string>/opt/r &amp; d/bin/node</string>'));
    assert.ok(plist.includes('user &amp; home'));
    assert.ok(plist.includes('/opt/x &amp; y/bin:/usr/bin'));
  });
});

async function createApplyFixture(home, opts = {}) {
  const {
    nowDate = new Date(2026, 11, 22, 3, 15),
    installedStateText = 'export const FORMAT_VERSION = 8;\n',
    installedVersion = '2.8.0',
    installedHex = INSTALLED_SHA.slice(0, 12),
    installedPathOverride = undefined,
    installedUpdaterText = '// installed updater v2.8.0\n',
    initialUpdaterCopyText = '// cached updater v2.8.0\n',
    remoteSha = REMOTE_SHA,
    remoteStateText = 'export const FORMAT_VERSION = 8;\n',
    remotePluginText = JSON.stringify({ name: 'workstream-router', version: '2.9.0' }),
    postApplyStateText = 'export const FORMAT_VERSION = 8;\n',
    postApplyVersion = '2.9.0',
    postApplyHex = undefined,
    postApplyPathOverride = undefined,
    postApplyUpdaterText = '// installed updater v2.9.0\n',
    failSecondDroidAfterWrite = false,
    onGitCall = null,
    sharedDroidCalls = null,
  } = opts;

  const U = path.join(home, UPDATER_DIR_NAME);
  const repoDir = path.join(U, 'repo.git');
  const installDirV1 = path.join(home, 'installs', 'v1');
  const installDirV2 = path.join(home, 'installs', 'v2');
  const mpPath = path.join(home, DROID_DIR, 'plugins', 'known_marketplaces', 'mp.json');
  const instPath = path.join(home, DROID_DIR, 'plugins', 'installed_plugins', 'inst.json');

  await writeText(path.join(installDirV1, 'bin', 'state.mjs'), installedStateText);
  await writeText(path.join(installDirV1, '.factory-plugin', 'plugin.json'), JSON.stringify({ name: 'workstream-router', version: installedVersion }));
  await writeText(path.join(installDirV1, 'updater', 'auto-update.mjs'), installedUpdaterText);
  if (initialUpdaterCopyText !== null) {
    await writeText(path.join(U, 'auto-update.mjs'), initialUpdaterCopyText);
  }

  await writeJson(mpPath, {
    name: MARKETPLACE_NAME,
    entry: { source: { source: 'github', repo: REPO_SLUG, ref: 'release' }, autoUpdate: false },
  });
  await writeJson(instPath, {
    schemaVersion: 1,
    pluginId: PLUGIN_ID,
    entry: { scope: 'user', installPath: installedPathOverride ?? installDirV1, version: installedHex },
  });

  let currentNow = nowDate;
  let currentRemoteSha = remoteSha;
  const gitCalls = [];
  const droidCalls = sharedDroidCalls ?? [];

  const execFile = async (file, args = [], execOpts = {}) => {
    if (file === 'git') {
      const parsed = parseGitSubcmd(args);
      gitCalls.push({ subcmd: parsed.subcmd, args: [...args], opts: execOpts });
      if (onGitCall) await onGitCall({ subcmd: parsed.subcmd, rest: parsed.rest, count: gitCalls.length });
      if (parsed.subcmd === 'init') {
        await fsp.mkdir(repoDir, { recursive: true });
        return { stdout: '', stderr: '' };
      }
      if (parsed.subcmd === 'fetch') return { stdout: '', stderr: '' };
      if (parsed.subcmd === 'rev-parse') return { stdout: `${currentRemoteSha}\n`, stderr: '' };
      if (parsed.subcmd === 'show') {
        const spec = parsed.rest[parsed.rest.length - 1];
        if (spec === 'FETCH_HEAD:workstream-router/bin/state.mjs') return { stdout: remoteStateText, stderr: '' };
        if (spec === 'FETCH_HEAD:workstream-router/.factory-plugin/plugin.json') return { stdout: remotePluginText, stderr: '' };
      }
      throw new Error(`unexpected git args: ${JSON.stringify(args)}`);
    }

    if (file === 'droid') {
      droidCalls.push({ args: [...args], opts: execOpts });
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'update') {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'update') {
        await writeText(path.join(installDirV2, 'bin', 'state.mjs'), postApplyStateText);
        await writeText(path.join(installDirV2, '.factory-plugin', 'plugin.json'), JSON.stringify({ name: 'workstream-router', version: postApplyVersion }));
        await writeText(path.join(installDirV2, 'updater', 'auto-update.mjs'), postApplyUpdaterText);
        await writeJson(instPath, {
          schemaVersion: 1,
          pluginId: PLUGIN_ID,
          entry: {
            scope: 'user',
            installPath: postApplyPathOverride ?? installDirV2,
            version: postApplyHex ?? currentRemoteSha.slice(0, 12),
          },
        });
        if (failSecondDroidAfterWrite) {
          throw new Error('simulated second droid failure after partial install');
        }
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected droid args: ${JSON.stringify(args)}`);
    }

    throw new Error(`unexpected command: ${file} ${JSON.stringify(args)}`);
  };

  const deps = {
    home,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    now: () => new Date(currentNow.getTime()),
    execFile,
    env: { PATH: '' },
    selfPath: path.join(installDirV1, 'updater', 'auto-update.mjs'),
    nodePath: process.execPath,
    uid: 501,
  };

  return {
    U,
    repoDir,
    installDirV1,
    installDirV2,
    mpPath,
    instPath,
    deps,
    gitCalls,
    droidCalls,
    setNow: (d) => { currentNow = d; },
    setRemoteSha: (sha) => { currentRemoteSha = sha; },
  };
}

updaterTest('g: remote sha changes before the second check -> pending without droid call', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-g-', async (home) => {
    let fetchCount = 0;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch') {
          fetchCount += 1;
          if (fetchCount === 2) fx.setRemoteSha(OTHER_SHA);
        }
      },
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'pending');
    assert.equal(logs[0].reason, 'remote changed during run');
  });
});

updaterTest('h: window closes during the git part -> pending outside window without droid call', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-h-', async (home) => {
    const fx = await createApplyFixture(home, {
      nowDate: new Date(2026, 11, 22, 4, 59),
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch') fx.setNow(new Date(2026, 11, 22, 5, 0));
      },
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'pending');
    assert.equal(logs[0].reason, 'outside window');
  });
});

updaterTest('i: disable() called during the git part -> skipped disabled without droid call', async () => {
  const { runOnce, disable } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-i-', async (home) => {
    let disabled = false;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch' && !disabled) {
          disabled = true;
          assert.equal(await disable(fx.deps), 0);
        }
      },
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'skipped');
    assert.equal(logs[0].reason, 'disabled');
  });
});

updaterTest('j: autoUpdate turns true during the git part -> skipped guard bypassed without droid call', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-j-', async (home) => {
    let flipped = false;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch' && !flipped) {
          flipped = true;
          await writeJson(fx.mpPath, {
            name: MARKETPLACE_NAME,
            entry: { source: { source: 'github', repo: REPO_SLUG, ref: 'release' }, autoUpdate: true },
          });
        }
      },
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'skipped');
    assert.equal(logs[0].reason, 'guard bypassed');
  });
});

updaterTest('k: in-place format or version change during the git part -> pending without droid call', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-k-format-', async (home) => {
    let mutated = false;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch' && !mutated) {
          mutated = true;
          await writeText(path.join(fx.installDirV1, 'bin', 'state.mjs'), 'export const FORMAT_VERSION = 9;\n');
        }
      },
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'pending');
    assert.equal(logs[0].reason, 'local state changed during run');
  });

  await withTempDir('wsr-extra-k-version-', async (home) => {
    let mutated = false;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch' && !mutated) {
          mutated = true;
          await writeText(
            path.join(fx.installDirV1, '.factory-plugin', 'plugin.json'),
            JSON.stringify({ name: 'workstream-router', version: '3.0.0' }),
          );
        }
      },
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'pending');
    assert.equal(logs[0].reason, 'local state changed during run');
  });
});

updaterTest('l: a paused run with an aged lock file keeps the lock -> successor does nothing, paused run finishes', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-l-', async (home) => {
    let successorCode = null;
    let successorCalls = 0;
    const fx1 = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd !== 'show' || successorCode !== null) return;
        const lockPath = path.join(fx1.U, 'run.lock');
        const staleDate = new Date(fx1.deps.now().getTime() - 3 * 60 * 60 * 1000);
        await fsp.utimes(lockPath, staleDate, staleDate);
        successorCode = await runOnce({
          ...fx1.deps,
          execFile: async () => {
            successorCalls += 1;
            return { stdout: '', stderr: '' };
          },
        });
        assert.equal((await readLogLines(home)).length, 0);
      },
    });

    assert.equal(await runOnce(fx1.deps), 0);
    assert.equal(successorCode, 0);
    assert.equal(successorCalls, 0);
    assert.equal(fx1.droidCalls.length, 2);
    assert.equal(await exists(path.join(fx1.U, 'run.lock')), false);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
    assert.equal(logs[0].reason, 'updated');
  });
});

updaterTest('m: uninstall while a run holds the lock exits 1 and changes nothing', async () => {
  const { runOnce, uninstall } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-m-', async (home) => {
    const now = new Date();
    const fmt = (mins) => {
      const m = ((mins % 1440) + 1440) % 1440;
      return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    };
    const curMin = now.getHours() * 60 + now.getMinutes();
    const schedulerCalls = [];
    let uninstallOut = null;
    let checked = false;
    const plistPath = path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);

    const fx = await createApplyFixture(home, {
      nowDate: now,
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch' && !checked) {
          checked = true;
          const uninstallDeps = {
            ...fx.deps,
            execFile: async (file, args = [], opts = {}) => {
              schedulerCalls.push({ file, args: [...args], opts });
              return { stdout: '', stderr: '' };
            },
          };
          uninstallOut = await captureStderr(() => uninstall(uninstallDeps));
          assert.equal(await exists(fx.U), true);
          assert.equal(await exists(path.join(fx.U, 'run.lock')), true);
          assert.equal(await exists(path.join(fx.U, 'auto-update.mjs')), true);
          if (fx.deps.platform === 'darwin') {
            assert.equal(await exists(plistPath), true);
          }
        }
      },
    });

    await writeJson(path.join(fx.U, 'config.json'), {
      enabled: true,
      windowStart: fmt(curMin - 30),
      windowEnd: fmt(curMin + 30),
    });
    if (fx.deps.platform === 'darwin') {
      await writeText(plistPath, '<plist/>\n');
    }

    const runCode = await runOnce(fx.deps);
    assert.equal(uninstallOut.result, 1);
    assert.match(uninstallOut.stderr, /try again later/i);
    assert.equal(schedulerCalls.length, 0);
    assert.equal(runCode, 0);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
    assert.equal(logs[0].reason, 'updated');
  });
});

updaterTest('n: U directory disappears during the git part -> no droid call, U is not recreated', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-n-', async (home) => {
    let removed = false;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'show' && !removed) {
          removed = true;
          await fsp.rm(fx.U, { recursive: true, force: true });
        }
      },
    });

    const { result: code, stderr } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(code, 1);
    assert.equal(fx.droidCalls.length, 0);
    assert.equal(await exists(fx.U), false, 'U directory must not be recreated');
    assert.equal(stderr.trim().split(/\r?\n/).filter(Boolean).length, 1);
  });
});

updaterTest('o: two FORMAT_VERSION declarations are unparseable on remote, installed, and post-apply sides', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  const dupState = 'export const FORMAT_VERSION = 8;\nexport const FORMAT_VERSION = 8;\n';

  await withTempDir('wsr-extra-o-remote-', async (home) => {
    const fx = await createApplyFixture(home, { remoteStateText: dupState });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'unparseable remote format');
    assert.equal(logs[0].remoteFormat, null);
  });

  await withTempDir('wsr-extra-o-installed-', async (home) => {
    const fx = await createApplyFixture(home, { installedStateText: dupState });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls.length, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'unparseable installed format');
    assert.equal(logs[0].installedFormat, null);
  });

  await withTempDir('wsr-extra-o-post-', async (home) => {
    const fx = await createApplyFixture(home, { postApplyStateText: dupState });
    const code = await runOnce(fx.deps);
    assert.equal(code, 1);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'alert');
    assert.equal(logs[0].reason, 'post-apply format mismatch: 8->null');
  });
});

updaterTest('p: updater copy is refreshed on the next noop after a failed second droid call', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-p-', async (home) => {
    const fx = await createApplyFixture(home, {
      initialUpdaterCopyText: '// cached v2.8.0\n',
      postApplyUpdaterText: '// installed v2.9.0\n',
      failSecondDroidAfterWrite: true,
    });

    const code1 = await runOnce(fx.deps);
    assert.equal(code1, 1);
    assert.equal(fx.droidCalls.length, 2);
    assert.equal(await fsp.readFile(path.join(fx.U, 'auto-update.mjs'), 'utf8'), '// cached v2.8.0\n');

    const code2 = await runOnce(fx.deps);
    assert.equal(code2, 0);
    assert.equal(fx.droidCalls.length, 2);
    assert.equal(await fsp.readFile(path.join(fx.U, 'auto-update.mjs'), 'utf8'), '// installed v2.9.0\n');

    const logs = await readLogLines(home);
    assert.equal(logs.length, 2);
    assert.equal(logs[0].decision, 'alert');
    assert.match(logs[0].reason, /^droid plugin update failed:/);
    assert.equal(logs[1].decision, 'noop');
    assert.equal(logs[1].reason, 'already at remote commit, updater copy refreshed');
  });
});

updaterTest('q: relative installPath is invalid before and after apply', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-q-before-', async (home) => {
    const fx = await createApplyFixture(home, { installedPathOverride: 'relative/path/v1' });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls.length, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'invalid installed path');
  });

  await withTempDir('wsr-extra-q-after-', async (home) => {
    const fx = await createApplyFixture(home, { postApplyPathOverride: 'relative/path/v2' });
    const code = await runOnce(fx.deps);
    assert.equal(code, 1);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'alert');
    assert.equal(logs[0].reason, 'post-apply installed path invalid');
  });
});

updaterTest('r: oversized invalid remote version is logged as null', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-r-', async (home) => {
    const hugeVersion = `1.0.0-${'x'.repeat(5000)}`;
    const fx = await createApplyFixture(home, {
      remotePluginText: JSON.stringify({ name: 'workstream-router', version: hugeVersion }),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'unparseable remote version');
    assert.equal(logs[0].remote, null);
    assert.equal(logs[0].installed, '2.8.0');
  });
});

updaterTest('s: invalid wsrUpgrade values are blocked as unknown wsrUpgrade value', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  for (const val of ['Manual', true, null, '', 'v2.10.0', '2.10', '2.10.0-rc.1', ' 2.10.0', 2.1, ['2.10.0']]) {
    await withTempDir('wsr-extra-s-', async (home) => {
      const fx = await createApplyFixture(home, {
        remotePluginText: JSON.stringify({ name: 'workstream-router', version: '2.9.0', wsrUpgrade: val }),
      });

      const code = await runOnce(fx.deps);
      assert.equal(code, 0, `expected exit 0 for wsrUpgrade=${JSON.stringify(val)}`);
      assert.equal(fx.droidCalls.length, 0, `expected 0 droid calls for wsrUpgrade=${JSON.stringify(val)}`);
      const logs = await readLogLines(home);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].decision, 'blocked');
      assert.equal(logs[0].reason, 'unknown wsrUpgrade value');
    });
  }
});

updaterTest('t: git error logs redacted stderr when non-empty and falls back to message without stderr', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  const fakeSecret = 'secret-token-for-redaction-test';

  await withTempDir('wsr-extra-t-stderr-', async (home) => {
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch') {
          const err = new Error(`Command failed: git ${'a'.repeat(200)}`);
          err.stderr = `fatal: remote denied for ${fakeSecret}\n`;
          throw err;
        }
      },
    });
    fx.deps.env.FACTORY_API_KEY = fakeSecret;

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'git fetch failed: fatal: remote denied for [REDACTED]');
    assert.equal(logs[0].reason.includes(fakeSecret), false);
  });

  await withTempDir('wsr-extra-t-msg-', async (home) => {
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch') {
          throw new Error('network unreachable');
        }
      },
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'git fetch failed: network unreachable');
  });
});

test('u: disable retries EPERM on Windows rename, fails immediately on other errors or darwin, and writeFileAtomic is not exported', async () => {
  const mod = await import(UPDATER_MODULE_URL.href);
  assert.deepEqual(Object.keys(mod).sort(), ['disable', 'enable', 'install', 'runOnce', 'uninstall']);
  const { disable } = mod;

  await withTempDir('wsr-extra-u-', async (home) => {
    const U = path.join(home, UPDATER_DIR_NAME);
    const configPath = path.join(U, 'config.json');
    const origRename = fs.promises.rename;
    const baseDeps = {
      home,
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async () => { throw new Error('disable must not run processes'); },
      env: { PATH: '' },
      selfPath: path.join(home, 'auto-update.mjs'),
      nodePath: process.execPath,
      uid: 501,
    };

    try {
      let attempts = 0;
      fs.promises.rename = async (src, dst) => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error('file locked'), { code: 'EPERM' });
        return origRename(src, dst);
      };
      syncBuiltinESMExports();

      const okCode = await disable({ ...baseDeps, platform: 'win32' });
      assert.equal(okCode, 0);
      assert.equal(attempts, 2);
      assert.equal(JSON.parse(await fsp.readFile(configPath, 'utf8')).enabled, false);
      assert.deepEqual((await fsp.readdir(U)).filter((n) => n.includes('.tmp.')), []);

      let nonRetryAttempts = 0;
      fs.promises.rename = async () => {
        nonRetryAttempts += 1;
        throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      };
      syncBuiltinESMExports();

      const exdevOut = await captureStderr(() => disable({ ...baseDeps, platform: 'win32' }));
      assert.equal(exdevOut.result, 1);
      assert.equal(nonRetryAttempts, 1);
      assert.deepEqual((await fsp.readdir(U)).filter((n) => n.includes('.tmp.')), []);

      let darwinAttempts = 0;
      fs.promises.rename = async () => {
        darwinAttempts += 1;
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      };
      syncBuiltinESMExports();

      const darwinOut = await captureStderr(() => disable({ ...baseDeps, platform: 'darwin' }));
      assert.equal(darwinOut.result, 1);
      assert.equal(darwinAttempts, 1);
      assert.deepEqual((await fsp.readdir(U)).filter((n) => n.includes('.tmp.')), []);
    } finally {
      fs.promises.rename = origRename;
      syncBuiltinESMExports();
    }
  });
});

updaterTest('v: windows shorter than 60 minutes are skipped while 60 minutes and midnight-crossing 60 minutes are valid', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  for (const [windowStart, windowEnd, nowDate] of [
    ['03:00', '03:59', new Date(2026, 11, 22, 3, 15)],
    ['03:00', '03:00', new Date(2026, 11, 22, 3, 0)],
  ]) {
    await withTempDir('wsr-extra-v-short-', async (home) => {
      const fx = await createApplyFixture(home, { nowDate });
      await writeJson(path.join(fx.U, 'config.json'), { enabled: true, windowStart, windowEnd });

      const code = await runOnce(fx.deps);
      assert.equal(code, 0);
      assert.equal(fx.gitCalls.length, 0);
      assert.equal(fx.droidCalls.length, 0);
      const logs = await readLogLines(home);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].decision, 'skipped');
      assert.equal(logs[0].reason, 'invalid config: window shorter than 60 minutes');
    });
  }

  for (const [windowStart, windowEnd, nowDate] of [
    ['03:00', '04:00', new Date(2026, 11, 22, 3, 30)],
    ['23:30', '00:30', new Date(2026, 11, 22, 0, 15)],
  ]) {
    await withTempDir('wsr-extra-v-valid-', async (home) => {
      const fx = await createApplyFixture(home, { nowDate });
      await writeJson(path.join(fx.U, 'config.json'), { enabled: true, windowStart, windowEnd });

      const code = await runOnce(fx.deps);
      assert.equal(code, 0);
      assert.equal(fx.droidCalls.length, 2);
      const logs = await readLogLines(home);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].decision, 'applied');
      assert.equal(logs[0].reason, 'updated');
    });
  }
});

updaterTest('w: missing source updater file on commit-match noop stays plain noop while other read error alerts', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-w-enoent-', async (home) => {
    const fx = await createApplyFixture(home, {
      remoteSha: INSTALLED_SHA,
      initialUpdaterCopyText: '// keep-existing-copy\n',
    });
    await fsp.rm(path.join(fx.installDirV1, 'updater', 'auto-update.mjs'));

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    assert.equal(await fsp.readFile(path.join(fx.U, 'auto-update.mjs'), 'utf8'), '// keep-existing-copy\n');
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'noop');
    assert.equal(logs[0].reason, 'already at remote commit');
  });

  await withTempDir('wsr-extra-w-eisdir-', async (home) => {
    const fx = await createApplyFixture(home, {
      remoteSha: INSTALLED_SHA,
      initialUpdaterCopyText: '// keep-existing-copy\n',
    });
    const srcPath = path.join(fx.installDirV1, 'updater', 'auto-update.mjs');
    await fsp.rm(srcPath);
    await fsp.mkdir(srcPath);

    const { result: code } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(code, 1);
    assert.equal(fx.droidCalls.length, 0);
    assert.equal(await fsp.readFile(path.join(fx.U, 'auto-update.mjs'), 'utf8'), '// keep-existing-copy\n');
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'alert');
    assert.match(logs[0].reason, /^failed to refresh updater copy:/);
  });
});

updaterTest('x: darwin second install handles loaded job, bootout failure, second bootstrap failure, and held lock', async () => {
  const { install } = await import(UPDATER_MODULE_URL.href);

  const runCase = async ({ bootoutFails = false, secondBootstrapFails = false, holdLock = false }) => {
    await withTempDir('wsr-extra-x-', async (home) => {
      const U = path.join(home, UPDATER_DIR_NAME);
      const selfPath = path.join(home, 'src', 'auto-update.mjs');
      const plistPath = path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);
      const lockPath = path.join(U, 'run.lock');
      await writeText(selfPath, '// updater\n');
      const now = new Date();
      if (holdLock) {
        await writeText(lockPath, `${JSON.stringify({ pid: process.pid, token: 'other-run', at: now.toISOString() })}\n`);
      }

      const calls = [];
      let bootstrapCount = 0;
      const deps = {
        home,
        platform: 'darwin',
        now: () => new Date(now.getTime()),
        execFile: async (file, args = []) => {
          calls.push([file, ...args]);
          if (file === 'launchctl' && args[0] === 'bootstrap') {
            bootstrapCount += 1;
            if (bootstrapCount === 1) throw Object.assign(new Error('already loaded'), { code: 5 });
            if (secondBootstrapFails) throw Object.assign(new Error('bootstrap failed'), { code: 5 });
            return { stdout: '', stderr: '' };
          }
          if (file === 'launchctl' && args[0] === 'bootout') {
            if (bootoutFails) throw Object.assign(new Error('not loaded'), { code: 5 });
            return { stdout: '', stderr: '' };
          }
          throw new Error(`unexpected call: ${file} ${JSON.stringify(args)}`);
        },
        env: { PATH: '' },
        selfPath,
        nodePath: '/usr/local/bin/node',
        uid: 501,
      };

      const { result: code, stderr } = await captureStderr(() => install(deps));
      if (holdLock) {
        assert.equal(code, 1);
        assert.deepEqual(calls, []);
        assert.equal(await exists(path.join(U, 'auto-update.mjs')), false);
        assert.equal(await exists(path.join(U, 'config.json')), false);
        assert.equal(await exists(plistPath), false);
        assert.match(stderr, /in progress|try again later|lock/i);
        assert.equal(await exists(lockPath), true);
        assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'other-run');
        return;
      }

      assert.deepEqual(calls, [
        ['launchctl', 'bootstrap', 'gui/501', plistPath],
        ['launchctl', 'bootout', 'gui/501', plistPath],
        ['launchctl', 'bootstrap', 'gui/501', plistPath],
      ]);
      assert.equal(await exists(lockPath), false, 'run.lock must be released');
      assert.equal(code, secondBootstrapFails ? 1 : 0);
      if (secondBootstrapFails) assert.match(stderr, /launchctl failed/i);
    });
  };

  await runCase({});
  await runCase({ bootoutFails: true });
  await runCase({ secondBootstrapFails: true });
  await runCase({ holdLock: true });
});

updaterTest('y: uninstall verifies job existence on removal failure for both win32 and darwin', async () => {
  const { uninstall } = await import(UPDATER_MODULE_URL.href);

  const runWin = async (mode) => {
    await withTempDir('wsr-extra-y-win-', async (home) => {
      const U = path.join(home, UPDATER_DIR_NAME);
      await writeText(path.join(U, 'auto-update.mjs'), '// updater\n');
      await writeJson(path.join(U, 'config.json'), { enabled: true, windowStart: '03:00', windowEnd: '05:00' });

      const calls = [];
      const deps = {
        home,
        platform: 'win32',
        now: () => new Date(),
        execFile: async (file, args = []) => {
          calls.push([file, ...args]);
          if (file === 'schtasks' && args[0] === '/Delete') {
            throw Object.assign(new Error('delete failed'), { code: 1 });
          }
          if (file === 'schtasks' && args[0] === '/Query') {
            if (mode === 'absent') return { stdout: '"\\other-task","N/A","Ready"\r\n', stderr: '' };
            if (mode === 'present') return { stdout: '"\\droid-workstream-router-auto-update","N/A","Ready"\r\n', stderr: '' };
            throw Object.assign(new Error('query failed'), { code: 1 });
          }
          throw new Error(`unexpected call: ${file} ${JSON.stringify(args)}`);
        },
        env: { PATH: '' },
        selfPath: path.join(U, 'auto-update.mjs'),
        nodePath: process.execPath,
        uid: 501,
      };

      const { result: code } = await captureStderr(() => uninstall(deps));
      assert.deepEqual(calls, [
        ['schtasks', '/Delete', '/TN', 'droid-workstream-router-auto-update', '/F'],
        ['schtasks', '/Query', '/FO', 'CSV', '/NH'],
      ]);
      if (mode === 'absent') {
        assert.equal(code, 0);
        assert.equal(await exists(U), false);
      } else {
        assert.equal(code, 1);
        assert.equal(await exists(U), true);
        assert.equal(await exists(path.join(U, 'auto-update.mjs')), true);
        assert.equal(await exists(path.join(U, 'run.lock')), false);
      }
    });
  };

  const runMac = async (mode) => {
    await withTempDir('wsr-extra-y-mac-', async (home) => {
      const U = path.join(home, UPDATER_DIR_NAME);
      const plistPath = path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);
      await writeText(path.join(U, 'auto-update.mjs'), '// updater\n');
      await writeText(plistPath, '<plist/>\n');

      const calls = [];
      const deps = {
        home,
        platform: 'darwin',
        now: () => new Date(),
        execFile: async (file, args = []) => {
          calls.push([file, ...args]);
          if (file === 'launchctl' && args[0] === 'bootout') {
            throw Object.assign(new Error('bootout failed'), { code: 5 });
          }
          if (file === 'launchctl' && args[0] === 'print') {
            if (mode === 'absent') throw Object.assign(new Error('not found'), { code: 113 });
            if (mode === 'present') return { stdout: 'gui/501/com.droid-workstream-router.auto-update = {}\n', stderr: '' };
            throw Object.assign(new Error('print failed'), { code: 1 });
          }
          throw new Error(`unexpected call: ${file} ${JSON.stringify(args)}`);
        },
        env: { PATH: '' },
        selfPath: path.join(U, 'auto-update.mjs'),
        nodePath: '/usr/local/bin/node',
        uid: 501,
      };

      const { result: code } = await captureStderr(() => uninstall(deps));
      assert.deepEqual(calls, [
        ['launchctl', 'bootout', 'gui/501', plistPath],
        ['launchctl', 'print', 'gui/501/com.droid-workstream-router.auto-update'],
      ]);
      if (mode === 'absent') {
        assert.equal(code, 0);
        assert.equal(await exists(plistPath), false);
        assert.equal(await exists(U), false);
      } else {
        assert.equal(code, 1);
        assert.equal(await exists(plistPath), true);
        assert.equal(await exists(U), true);
        assert.equal(await exists(path.join(U, 'run.lock')), false);
      }
    });
  };

  for (const mode of ['absent', 'present', 'check-fails']) {
    await runWin(mode);
    await runMac(mode);
  }
});

updaterTest('z: darwin install uses a stable node path resolving to the same file and otherwise keeps nodePath', async () => {
  const { install } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-z-', async (home) => {
    const selfPath = path.join(home, 'src', 'auto-update.mjs');
    const plistPath = path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);
    const realNode = path.join(home, 'cellar', 'node');
    const otherNode = path.join(home, 'other', 'node');
    const missingNode = path.join(home, 'missing', 'node');
    await writeText(selfPath, '// updater\n');
    await writeText(realNode, '#!/bin/sh\n');
    await writeText(otherNode, '#!/bin/sh\n');

    const baseDeps = {
      home,
      platform: 'darwin',
      now: () => new Date(),
      execFile: async () => ({ stdout: '', stderr: '' }),
      env: { PATH: '' },
      selfPath,
      nodePath: realNode,
      uid: 501,
    };

    const codeFallback = await install({ ...baseDeps, stableNodePaths: [missingNode, otherNode] });
    assert.equal(codeFallback, 0);
    const plistFallback = await fsp.readFile(plistPath, 'utf8');
    assert.ok(plistFallback.includes(`<string>${realNode}</string>`));

    const sameFileDotPath = `${path.dirname(realNode)}${path.sep}.${path.sep}${path.basename(realNode)}`;
    const codeSameFile = await install({ ...baseDeps, stableNodePaths: [missingNode, sameFileDotPath] });
    assert.equal(codeSameFile, 0);
    const plistSameFile = await fsp.readFile(plistPath, 'utf8');
    assert.ok(plistSameFile.includes(`<string>${sameFileDotPath}</string>`));

    if (process.platform !== 'win32') {
      const stableLink = path.join(home, 'stable', 'node');
      await fsp.mkdir(path.dirname(stableLink), { recursive: true });
      await fsp.symlink(realNode, stableLink);

      const codeStable = await install({ ...baseDeps, stableNodePaths: [missingNode, stableLink] });
      assert.equal(codeStable, 0);
      const plistStable = await fsp.readFile(plistPath, 'utf8');
      assert.ok(plistStable.includes(`<string>${stableLink}</string>`));
      assert.equal(plistStable.includes(`<string>${realNode}</string>`), false);
    }
  });
});

test('aa2: enable and disable leave a broken or unreadable config.json alone and name the reason; disable still works without the file', async () => {
  const { enable, disable } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-aa2-', async (home) => {
    const configPath = path.join(home, UPDATER_DIR_NAME, 'config.json');
    const deps = {
      home, platform: process.platform === 'win32' ? 'win32' : 'darwin', now: () => new Date(), env: { PATH: '' },
      execFile: async () => { throw new Error('unexpected process call'); },
      selfPath: path.join(home, 'auto-update.mjs'), nodePath: process.execPath, uid: 501,
    };
    const custom = '{ "enabled": true, "windowStart": "08:00", "windowEnd": "10:00" }';
    for (const [name, run] of [['enable', enable], ['disable', disable]]) {
      for (const [content, reason] of [
        [`${custom}x`, 'config.json is not valid JSON'],
        ['[]\n', 'config.json is not a valid JSON object'],
        ['{ "windowStart": "04:00", "windowEnd": "04:30" }', 'invalid config: window shorter than 60 minutes'],
        ['{ "windowStart": "25:00" }', 'invalid config: malformed window'],
        ['{ "enabled": "no" }', 'invalid config: enabled must be boolean'],
      ]) {
        await writeText(configPath, content);
        const res = await captureStderr(() => run(deps));
        assert.equal(res.result, 1, `${name} ${content}`);
        assert.equal(res.stderr, `auto-update: ${name} failed: ${reason}\n`);
        assert.equal(await fsp.readFile(configPath, 'utf8'), content);
      }

      await writeText(configPath, custom);
      const origReadFile = fs.promises.readFile;
      fs.promises.readFile = async (p, ...rest) => {
        if (p === configPath) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return origReadFile(p, ...rest);
      };
      syncBuiltinESMExports();
      let res;
      try { res = await captureStderr(() => run(deps)); } finally {
        fs.promises.readFile = origReadFile;
        syncBuiltinESMExports();
      }
      assert.equal(res.result, 1, `${name} EACCES`);
      assert.equal(res.stderr, `auto-update: ${name} failed: config.json cannot be read (EACCES)\n`);
      assert.equal(await fsp.readFile(configPath, 'utf8'), custom);
    }

    await fsp.rm(configPath);
    assert.equal(await disable(deps), 0);
    assert.equal(JSON.parse(await fsp.readFile(configPath, 'utf8')).enabled, false);
  });
});

test('aa: enable after disable keeps custom window, rejects missing or invalid config without writes, and makes no process calls', async () => {
  const { enable, disable } = await import(UPDATER_MODULE_URL.href);
  assert.equal(typeof enable, 'function', 'enable must be exported');

  await withTempDir('wsr-extra-aa-', async (home) => {
    const U = path.join(home, UPDATER_DIR_NAME);
    const configPath = path.join(U, 'config.json');
    let procCalls = 0;
    const deps = {
      home,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      now: () => new Date(),
      execFile: async () => {
        procCalls += 1;
        throw new Error('unexpected process call');
      },
      env: { PATH: '' },
      selfPath: path.join(home, 'auto-update.mjs'),
      nodePath: process.execPath,
      uid: 501,
    };

    const missingOut = await captureStderr(() => enable(deps));
    assert.equal(missingOut.result, 1);
    assert.ok(missingOut.stderr.trim().length > 0);
    assert.equal(await exists(U), false);

    for (const badContent of ['{broken', '[]\n', 'null\n']) {
      await writeText(configPath, badContent);
      const badOut = await captureStderr(() => enable(deps));
      assert.equal(badOut.result, 1);
      assert.ok(badOut.stderr.trim().length > 0);
      assert.equal(await fsp.readFile(configPath, 'utf8'), badContent);
    }

    await writeJson(configPath, { enabled: true, windowStart: '01:00', windowEnd: '03:00' });
    assert.equal(await disable(deps), 0);
    assert.deepEqual(JSON.parse(await fsp.readFile(configPath, 'utf8')), {
      enabled: false,
      windowStart: '01:00',
      windowEnd: '03:00',
    });

    assert.equal(await enable(deps), 0);
    assert.deepEqual(JSON.parse(await fsp.readFile(configPath, 'utf8')), {
      enabled: true,
      windowStart: '01:00',
      windowEnd: '03:00',
    });
    assert.equal(procCalls, 0);
  });
});

test('ab: main module registers stderr error listener before first stderr write and import does not', async () => {
  await withTempDir('wsr-extra-ab-home-', async (home) => {
    await withTempDir('wsr-extra-ab-bin-', async (binDir) => {
      const scriptCopy = path.join(binDir, 'auto-update.mjs');
      const preloadPath = path.join(binDir, 'preload.cjs');
      await fsp.copyFile(UPDATER_MODULE_PATH, scriptCopy);
      await writeText(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "const before = process.stderr.listenerCount('error');",
          'let firstWriteDelta = null;',
          'const origWrite = process.stderr.write.bind(process.stderr);',
          'process.stderr.write = (...args) => {',
          '  if (firstWriteDelta === null) {',
          "    firstWriteDelta = process.stderr.listenerCount('error') - before;",
          '  }',
          '  return origWrite(...args);',
          '};',
          "process.on('exit', () => {",
          "  const exitDelta = process.stderr.listenerCount('error') - before;",
          '  fs.writeSync(1, `FIRST_WRITE_DELTA=${firstWriteDelta}\\nEXIT_DELTA=${exitDelta}\\n`);',
          '});',
          '',
        ].join('\n'),
      );

      const mainRes = await runNodeChild(['-r', preloadPath, scriptCopy, 'unknown-cmd'], home, home);
      assert.equal(mainRes.code, 2);
      assert.equal(mainRes.stdout.trim(), 'FIRST_WRITE_DELTA=1\nEXIT_DELTA=1');
      assert.match(mainRes.stderr, /usage:.*enable/i);
      assert.equal(await exists(path.join(home, UPDATER_DIR_NAME)), false);

      const importRes = await runNodeChild(
        ['-r', preloadPath, '--input-type=module', '-e', 'await import(process.argv[1]);', UPDATER_MODULE_URL.href],
        home,
        home,
      );
      assert.equal(importRes.code, 0, `import failed: ${importRes.stderr}`);
      assert.equal(importRes.stdout.trim(), 'FIRST_WRITE_DELTA=null\nEXIT_DELTA=0');

      const waitPreloadPath = path.join(binDir, 'wait-stderr-closed.cjs');
      await writeText(
        waitPreloadPath,
        [
          "const fs = require('node:fs');",
          "fs.writeSync(1, 'READY\\n');",
          'fs.readFileSync(0);',
          '',
        ].join('\n'),
      );

      const child = spawn(process.execPath, ['-r', waitPreloadPath, scriptCopy, 'unknown-cmd'], {
        cwd: home,
        env: buildSafeChildEnv(home),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child.stdin.on('error', () => {});
      child.stderr.on('error', () => {});

      try {
        const closedResult = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('closed stderr pipe child timed out'));
          }, 10_000);
          let out = '';
          let closedStderr = false;
          child.stdout.on('data', (chunk) => {
            out += chunk.toString('utf8');
            if (!closedStderr && out.includes('READY\n')) {
              closedStderr = true;
              child.stderr.once('close', () => child.stdin.end());
              child.stderr.destroy();
            }
          });
          child.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.once('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });
        assert.equal(closedResult.signal, null);
        assert.equal(closedResult.code, 2);
        assert.equal(await exists(path.join(home, UPDATER_DIR_NAME)), false);
      } finally {
        await stopChild(child);
      }
    });
  });
});

updaterTest('ac: commented strict FORMAT_VERSION plus trailing-comment declaration is unparseable, and real state.mjs matches exported FORMAT_VERSION', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  const { FORMAT_VERSION } = await import(new URL('../workstream-router/bin/state.mjs', import.meta.url).href);
  const maskedState = [
    '/*',
    'export const FORMAT_VERSION = 8;',
    '*/',
    'export const FORMAT_VERSION = 9; // new layout',
    '',
  ].join('\n');

  await withTempDir('wsr-extra-ac-remote-', async (home) => {
    const fx = await createApplyFixture(home, { remoteStateText: maskedState });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'unparseable remote format');
    assert.equal(logs[0].remoteFormat, null);
  });

  await withTempDir('wsr-extra-ac-installed-', async (home) => {
    const fx = await createApplyFixture(home, { installedStateText: maskedState });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls.length, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'unparseable installed format');
    assert.equal(logs[0].installedFormat, null);
  });

  await withTempDir('wsr-extra-ac-post-', async (home) => {
    const fx = await createApplyFixture(home, { postApplyStateText: maskedState });
    const code = await runOnce(fx.deps);
    assert.equal(code, 1);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'alert');
    assert.equal(logs[0].reason, 'post-apply format mismatch: 8->null');
  });

  await withTempDir('wsr-extra-ac-real-state-', async (home) => {
    const realStateText = await fsp.readFile(path.join(REPO_ROOT, 'workstream-router', 'bin', 'state.mjs'), 'utf8');
    const fx = await createApplyFixture(home, {
      installedStateText: realStateText,
      remoteStateText: realStateText,
      remoteSha: INSTALLED_SHA,
    });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].installedFormat, FORMAT_VERSION);
    assert.equal(logs[0].remoteFormat, FORMAT_VERSION);
  });
});

updaterTest('ad: failed fetch deletes U/repo.git while lock is held and next run re-inits; lost lock deletes nothing', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-ad-reset-', async (home) => {
    let failFirstFetch = true;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch' && failFirstFetch) {
          failFirstFetch = false;
          throw new Error('shallow.lock exists');
        }
      },
    });
    await writeText(path.join(fx.repoDir, 'shallow.lock'), 'stale\n');

    const code1 = await runOnce(fx.deps);
    assert.equal(code1, 0);
    assert.equal(fx.droidCalls.length, 0);
    assert.equal(await exists(fx.repoDir), false, 'failed fetch must delete U/repo.git');

    const gitCountAfterRun1 = fx.gitCalls.length;
    const code2 = await runOnce(fx.deps);
    assert.equal(code2, 0);
    const run2GitSubcmds = fx.gitCalls.slice(gitCountAfterRun1).map((c) => c.subcmd);
    assert.equal(run2GitSubcmds[0], 'init', 'next run must call git init after repo.git was deleted');
    assert.equal(await exists(fx.repoDir), true);
    assert.equal(fx.droidCalls.length, 2);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 2);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'git fetch failed: shallow.lock exists');
    assert.equal(logs[1].decision, 'applied');
    assert.equal(logs[1].reason, 'updated');
  });

  await withTempDir('wsr-extra-ad-lost-lock-', async (home) => {
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'fetch') {
          await writeJson(path.join(fx.U, 'run.lock'), { token: 'other-owner' });
          throw new Error('fetch failed after lock loss');
        }
      },
    });
    const markerPath = path.join(fx.repoDir, 'shallow.lock');
    await writeText(markerPath, 'keep\n');

    const { result: code } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(code, 1);
    assert.equal(fx.droidCalls.length, 0);
    assert.equal(await exists(fx.repoDir), true, 'U/repo.git must not be deleted when lock is lost');
    assert.equal(await exists(markerPath), true);
  });
});

test('ae: on Windows main CLI chdirs to System32 while importing the module keeps cwd', async () => {
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  await withTempDir('wsr-extra-ae-home-', async (home) => {
    await withTempDir('wsr-extra-ae-bin-', async (binDir) => {
      const scriptCopy = path.join(binDir, 'auto-update.mjs');
      const preloadPath = path.join(binDir, 'preload.cjs');
      await fsp.copyFile(UPDATER_MODULE_PATH, scriptCopy);
      await writeText(
        preloadPath,
        [
          "const fs = require('node:fs');",
          "process.on('exit', () => {",
          '  fs.writeSync(1, `${process.cwd()}\\n`);',
          '});',
          '',
        ].join('\n'),
      );

      const importRes = await runNodeChild(
        ['-r', preloadPath, '--input-type=module', '-e', 'await import(process.argv[1]);', UPDATER_MODULE_URL.href],
        home,
        home,
      );
      assert.equal(importRes.code, 0, `import failed: ${importRes.stderr}`);
      assert.equal(norm(await fsp.realpath(importRes.stdout.trim())), norm(home));

      const accessPreloadPath = path.join(binDir, 'preload-access.cjs');
      await writeText(
        accessPreloadPath,
        [
          "const fs = require('node:fs');",
          "const { syncBuiltinESMExports } = require('node:module');",
          'let firstAccessCwd = null;',
          "for (const name of ['readFile', 'writeFile', 'mkdir', 'rename', 'stat', 'lstat', 'open', 'access']) {",
          '  const orig = fs.promises[name].bind(fs.promises);',
          '  fs.promises[name] = (...args) => {',
          '    // Ignore Node 18 ESM loader reads, which pass a URL object before module code runs.',
          '    if (firstAccessCwd === null && !(args[0] instanceof URL)) firstAccessCwd = process.cwd();',
          '    return orig(...args);',
          '  };',
          '}',
          'syncBuiltinESMExports();',
          "process.on('exit', () => {",
          '  fs.writeSync(1, `${JSON.stringify({ firstAccessCwd, exitCwd: process.cwd() })}\\n`);',
          '});',
          '',
        ].join('\n'),
      );

      await withTempDir('wsr-extra-ae-disable-', async (disableHome) => {
        const disableRes = await runNodeChild(['-r', accessPreloadPath, scriptCopy, 'disable'], disableHome, disableHome);
        assert.equal(disableRes.code, 0, `disable failed: ${disableRes.stderr}`);
        const recorded = JSON.parse(disableRes.stdout.trim());
        assert.equal(typeof recorded.firstAccessCwd, 'string');
        assert.equal(
          JSON.parse(await fsp.readFile(path.join(disableHome, UPDATER_DIR_NAME, 'config.json'), 'utf8')).enabled,
          false,
        );

        if (process.platform === 'win32') {
          assert.ok(process.env.SystemRoot, 'expected SystemRoot to be set on Windows');
          const expectedSystem32 = await fsp.realpath(path.join(process.env.SystemRoot, 'System32'));
          assert.equal(norm(await fsp.realpath(recorded.firstAccessCwd)), norm(expectedSystem32));
          assert.equal(norm(await fsp.realpath(recorded.exitCwd)), norm(expectedSystem32));
        } else {
          assert.equal(norm(await fsp.realpath(recorded.firstAccessCwd)), norm(disableHome));
        }
      });

      if (process.platform === 'win32') {
        assert.ok(process.env.SystemRoot, 'expected SystemRoot to be set on Windows');
        const expectedSystem32 = await fsp.realpath(path.join(process.env.SystemRoot, 'System32'));
        const mainRes = await runNodeChild(['-r', preloadPath, scriptCopy, 'unknown-cmd'], home, home);
        assert.equal(mainRes.code, 2);
        assert.equal(norm(await fsp.realpath(mainRes.stdout.trim())), norm(expectedSystem32));
        assert.equal(await exists(path.join(home, UPDATER_DIR_NAME)), false);
      }
    });
  });
});

updaterTest('af: every git call carries GCM_INTERACTIVE=never even when env sets another value', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-af-', async (home) => {
    const fx = await createApplyFixture(home);
    fx.deps.env.GCM_INTERACTIVE = 'always';

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls.length, 7);
    for (const call of fx.gitCalls) {
      assert.equal(
        call.opts?.env?.GCM_INTERACTIVE,
        'never',
        `git ${call.subcmd} missing GCM_INTERACTIVE=never`,
      );
    }
  });
});

updaterTest('ag: midnight-crossing window 23:00 to 01:00 is pending at 12:00 and at 01:00 without droid call', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  for (const [hour, minute] of [[12, 0], [1, 0]]) {
    await withTempDir('wsr-extra-ag-', async (home) => {
      const fx = await createApplyFixture(home, {
        nowDate: new Date(2026, 11, 22, hour, minute),
      });
      await writeJson(path.join(fx.U, 'config.json'), {
        enabled: true,
        windowStart: '23:00',
        windowEnd: '01:00',
      });

      const code = await runOnce(fx.deps);
      assert.equal(code, 0);
      assert.equal(fx.droidCalls.length, 0);
      const logs = await readLogLines(home);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].decision, 'pending');
      assert.equal(logs[0].reason, 'outside window');
    });
  }
});

updaterTest('ah: uninstall during a paused run with an aged lock file exits 1, keeps U, makes no scheduler call, and paused run finishes', async () => {
  const { runOnce, uninstall } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-ah-', async (home) => {
    let uninstallOut = null;
    let schedulerCalls = 0;
    const plistPath = path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);

    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd !== 'show' || uninstallOut !== null) return;
        const lockPath = path.join(fx.U, 'run.lock');
        const staleDate = new Date(fx.deps.now().getTime() - 3 * 60 * 60 * 1000);
        await fsp.utimes(lockPath, staleDate, staleDate);
        uninstallOut = await captureStderr(() => uninstall({
          ...fx.deps,
          execFile: async () => {
            schedulerCalls += 1;
            return { stdout: '', stderr: '' };
          },
        }));
        assert.equal(await exists(fx.U), true);
        assert.equal(await exists(lockPath), true);
        if (fx.deps.platform === 'darwin') {
          assert.equal(await exists(plistPath), true);
        }
      },
    });
    if (fx.deps.platform === 'darwin') {
      await writeText(plistPath, '<plist/>\n');
    }

    assert.equal(await runOnce(fx.deps), 0);
    assert.equal(uninstallOut.result, 1);
    assert.match(uninstallOut.stderr, /try again later/i);
    assert.equal(schedulerCalls, 0);
    assert.equal(await exists(fx.U), true);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
    assert.equal(logs[0].reason, 'updated');
  });
});

updaterTest('ai: real child process holding lock blocks while alive; after kill, fresh run.lock blocks and aged run.lock does not', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-ai-', async (home) => {
    const fx = await createApplyFixture(home);
    const lockPath = path.join(fx.U, 'run.lock');
    const childCode = [
      'const keepAlive = setInterval(() => {}, 60_000);',
      'const failsafe = setTimeout(() => { clearInterval(keepAlive); process.exit(1); }, 30_000);',
      'failsafe.unref();',
      'const { runOnce } = await import(process.argv[1]);',
      'const home = process.argv[2];',
      'const code = await runOnce({',
      '  home,',
      "  platform: process.platform === 'win32' ? 'win32' : 'darwin',",
      '  now: () => new Date(),',
      '  execFile: () => {',
      "    process.stdout.write('LOCK_HELD\\n');",
      '    return new Promise(() => {});',
      '  },',
      "  env: { PATH: '' },",
      '  selfPath: process.argv[1],',
      '  nodePath: process.execPath,',
      '  uid: 501,',
      '});',
      'process.stderr.write(`child runOnce returned unexpectedly: ${code}\\n`);',
      'process.exit(1);',
    ].join('\n');

    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, UPDATER_MODULE_URL.href, home], {
      cwd: home,
      env: buildSafeChildEnv(home),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('child did not signal lock readiness in time')), 10_000);
        let out = '';
        let errOut = '';
        child.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          if (out.includes('LOCK_HELD\n')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.stderr.on('data', (chunk) => {
          errOut += chunk.toString('utf8');
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('close', (code, signal) => {
          clearTimeout(timer);
          reject(new Error(`child exited before signaling readiness (code=${code}, signal=${signal}): ${errOut}`));
        });
      });

      assert.equal(await exists(lockPath), true);

      let callsWhileAlive = 0;
      const whileAliveCode = await runOnce({
        ...fx.deps,
        now: () => new Date(),
        execFile: async () => {
          callsWhileAlive += 1;
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(whileAliveCode, 0);
      assert.equal(callsWhileAlive, 0);
      assert.equal((await readLogLines(home)).length, 0);

      // Even with an aged run.lock, the live child's OS lock must still block.
      const staleWhileAlive = new Date(Date.now() - 3 * 60 * 60 * 1000);
      await fsp.utimes(lockPath, staleWhileAlive, staleWhileAlive);
      const agedWhileAliveCode = await runOnce({
        ...fx.deps,
        now: () => new Date(),
        execFile: async () => {
          callsWhileAlive += 1;
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(agedWhileAliveCode, 0);
      assert.equal(callsWhileAlive, 0);
      assert.equal((await readLogLines(home)).length, 0);

      // Restore fresh mtime before killing the child.
      const freshDate = new Date();
      await fsp.utimes(lockPath, freshDate, freshDate);
      await stopChild(child);

      let callsAfterKillFresh = 0;
      const freshAfterKillCode = await runOnce({
        ...fx.deps,
        now: () => new Date(),
        execFile: async () => {
          callsAfterKillFresh += 1;
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(freshAfterKillCode, 0);
      assert.equal(callsAfterKillFresh, 0);
      assert.equal((await readLogLines(home)).length, 0);
      assert.equal(await exists(lockPath), true);

      const staleAfterKill = new Date(Math.min(fx.deps.now().getTime(), Date.now()) - 3 * 60 * 60 * 1000);
      await fsp.utimes(lockPath, staleAfterKill, staleAfterKill);
      assert.equal(await runOnce(fx.deps), 0);
      assert.equal(fx.droidCalls.length, 2);
      assert.equal(await exists(lockPath), false);
      const logs = await readLogLines(home);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].decision, 'applied');
    } finally {
      await stopChild(child);
    }
  });
});

updaterTest('aj: install during a run paused just before updater copy rename exits 1 and writes nothing', async () => {
  const { runOnce, install } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-aj-', async (home) => {
    const fx = await createApplyFixture(home, {
      initialUpdaterCopyText: '// initial-copy\n',
      postApplyUpdaterText: '// applied-copy\n',
    });
    const updaterCopyPath = path.join(fx.U, 'auto-update.mjs');
    const configPath = path.join(fx.U, 'config.json');
    const taskXmlPath = path.join(fx.U, 'task.xml');
    const plistPath = path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);
    const installSelfPath = path.join(home, 'from-install', 'auto-update.mjs');
    await writeText(installSelfPath, '// from-install\n');

    const origRename = fs.promises.rename;
    let intercepted = false;
    let installCalls = 0;
    let winInstallOut = null;
    let macInstallOut = null;

    try {
      fs.promises.rename = async (src, dst) => {
        if (!intercepted && path.resolve(String(dst)) === path.resolve(updaterCopyPath)) {
          intercepted = true;
          assert.equal(await fsp.readFile(updaterCopyPath, 'utf8'), '// initial-copy\n');
          const lockPath = path.join(fx.U, 'run.lock');
          const staleDate = new Date(fx.deps.now().getTime() - 3 * 60 * 60 * 1000);
          await fsp.utimes(lockPath, staleDate, staleDate);

          const installBaseDeps = {
            home,
            now: () => new Date(fx.deps.now().getTime()),
            execFile: async () => {
              installCalls += 1;
              return { stdout: '', stderr: '' };
            },
            env: { PATH: '/usr/bin' },
            selfPath: installSelfPath,
            nodePath: process.execPath,
            uid: 501,
          };

          winInstallOut = await captureStderr(() => install({ ...installBaseDeps, platform: 'win32' }));
          assert.equal(winInstallOut.result, 1);
          assert.match(winInstallOut.stderr, /try again later/i);
          assert.equal(installCalls, 0);
          assert.equal(await fsp.readFile(updaterCopyPath, 'utf8'), '// initial-copy\n');
          assert.equal(await exists(configPath), false);
          assert.equal(await exists(taskXmlPath), false);

          macInstallOut = await captureStderr(() => install({ ...installBaseDeps, platform: 'darwin' }));
          assert.equal(macInstallOut.result, 1);
          assert.match(macInstallOut.stderr, /try again later/i);
          assert.equal(installCalls, 0);
          assert.equal(await fsp.readFile(updaterCopyPath, 'utf8'), '// initial-copy\n');
          assert.equal(await exists(configPath), false);
          assert.equal(await exists(plistPath), false);
        }
        return origRename(src, dst);
      };
      syncBuiltinESMExports();

      assert.equal(await runOnce(fx.deps), 0);
    } finally {
      fs.promises.rename = origRename;
      syncBuiltinESMExports();
    }

    assert.equal(intercepted, true);
    assert.equal(installCalls, 0);
    assert.equal(await fsp.readFile(updaterCopyPath, 'utf8'), '// applied-copy\n');
    assert.equal(await exists(configPath), false);
    assert.equal(await exists(taskXmlPath), false);
    assert.equal(await exists(plistPath), false);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
  });
});

test('ak: macOS lock file is cleaned up after run and uninstall, and symlink at lock path fails closed without modifying symlink or target', { skip: process.platform !== 'darwin' }, async () => {
  const { runOnce, uninstall } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-ak-clean-', async (home) => {
    const osLockPath = path.join(home, `${UPDATER_DIR_NAME}.lock`);
    const fx = await createApplyFixture(home);
    assert.equal(await runOnce(fx.deps), 0);
    await assert.rejects(() => fsp.lstat(osLockPath), { code: 'ENOENT' });

    const uninstallCode = await uninstall({
      ...fx.deps,
      platform: 'darwin',
      execFile: async () => ({ stdout: '', stderr: '' }),
    });
    assert.equal(uninstallCode, 0);
    assert.equal(await exists(fx.U), false);
    await assert.rejects(() => fsp.lstat(osLockPath), { code: 'ENOENT' });
  });

  await withTempDir('wsr-extra-ak-symlink-', async (home) => {
    const osLockPath = path.join(home, `${UPDATER_DIR_NAME}.lock`);
    const targetPath = path.join(home, 'target.txt');
    await writeText(targetPath, 'keep-target-untouched\n');
    await fsp.symlink(targetPath, osLockPath);

    const fx = await createApplyFixture(home);
    const { result: code, stderr } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(code, 1);
    assert.ok(stderr.trim().length > 0);
    assert.equal(fx.gitCalls.length, 0);
    assert.equal(fx.droidCalls.length, 0);
    assert.equal((await fsp.lstat(osLockPath)).isSymbolicLink(), true);
    assert.equal(await fsp.readlink(osLockPath), targetPath);
    assert.equal(await fsp.readFile(targetPath, 'utf8'), 'keep-target-untouched\n');

    const danglingTarget = path.join(home, 'missing-target.txt');
    await fsp.unlink(osLockPath);
    await fsp.symlink(danglingTarget, osLockPath);
    const { result: code2 } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(code2, 1);
    assert.equal((await fsp.lstat(osLockPath)).isSymbolicLink(), true);
    assert.equal(await exists(danglingTarget), false);
  });
});

updaterTest('al: every git, droid, and scheduler call receives positive timeout and SIGKILL, and real SIGTERM-ignoring child is killed via passed options', async () => {
  const { runOnce, install, uninstall } = await import(UPDATER_MODULE_URL.href);

  const assertProcOpts = (label, opts) => {
    assert.ok(opts && typeof opts === 'object', `${label}: missing execFile opts`);
    assert.equal(typeof opts.timeout, 'number', `${label}: timeout must be a number`);
    assert.ok(Number.isFinite(opts.timeout) && opts.timeout > 0, `${label}: timeout must be > 0, got ${opts.timeout}`);
    assert.equal(opts.killSignal, 'SIGKILL', `${label}: expected killSignal SIGKILL, got ${opts.killSignal}`);
  };

  await withTempDir('wsr-extra-al-opts-', async (home) => {
    const fx = await createApplyFixture(home);
    assert.equal(await runOnce(fx.deps), 0);
    assert.equal(fx.gitCalls.length, 7);
    for (const c of fx.gitCalls) assertProcOpts(`git ${c.subcmd}`, c.opts);
    assert.equal(fx.droidCalls.length, 2);
    for (const c of fx.droidCalls) assertProcOpts(`droid ${c.args.join(' ')}`, c.opts);

    const selfPath = path.join(home, 'src', 'auto-update.mjs');
    await writeText(selfPath, '// updater\n');

    const winCalls = [];
    const winDeps = {
      home,
      platform: 'win32',
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async (file, args = [], opts = {}) => {
        winCalls.push({ file, args: [...args], opts });
        if (file === 'schtasks' && args[0] === '/Delete') throw Object.assign(new Error('not found'), { code: 1 });
        if (file === 'schtasks' && args[0] === '/Query') return { stdout: '"\\other","N/A","Ready"\r\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
      env: { PATH: '' },
      selfPath,
      nodePath: process.execPath,
      uid: 501,
    };
    assert.equal(await install(winDeps), 0);
    assert.equal(await uninstall(winDeps), 0);
    assert.deepEqual(winCalls.map((c) => `${c.file} ${c.args[0]}`), [
      'schtasks /Create',
      'schtasks /Delete',
      'schtasks /Query',
    ]);
    for (const c of winCalls) assertProcOpts(`${c.file} ${c.args[0]}`, c.opts);

    const macCalls = [];
    let bootstrapCount = 0;
    const macDeps = {
      home,
      platform: 'darwin',
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async (file, args = [], opts = {}) => {
        macCalls.push({ file, args: [...args], opts });
        if (file === 'launchctl' && args[0] === 'bootstrap') {
          bootstrapCount += 1;
          if (bootstrapCount === 1) throw Object.assign(new Error('already loaded'), { code: 5 });
          return { stdout: '', stderr: '' };
        }
        if (file === 'launchctl' && args[0] === 'bootout') {
          if (bootstrapCount >= 2) throw Object.assign(new Error('bootout failed'), { code: 5 });
          return { stdout: '', stderr: '' };
        }
        if (file === 'launchctl' && args[0] === 'print') {
          throw Object.assign(new Error('missing'), { code: 113 });
        }
        return { stdout: '', stderr: '' };
      },
      env: { PATH: '' },
      selfPath,
      nodePath: '/usr/local/bin/node',
      uid: 501,
    };
    assert.equal(await install(macDeps), 0);
    assert.equal(await uninstall(macDeps), 0);
    assert.deepEqual(macCalls.map((c) => `${c.file} ${c.args[0]}`), [
      'launchctl bootstrap',
      'launchctl bootout',
      'launchctl bootstrap',
      'launchctl bootout',
      'launchctl print',
    ]);
    for (const c of macCalls) assertProcOpts(`${c.file} ${c.args[0]}`, c.opts);
  });

  await withTempDir('wsr-extra-al-kill-', async (home) => {
    const fx = await createApplyFixture(home);
    let capturedErr = null;
    let activeChild = null;

    fx.deps.execFile = (file, args = [], opts = {}) => new Promise((resolve, reject) => {
      assertProcOpts(`${file} ${args[0] ?? ''}`, opts);
      let settled = false;
      const child = nodeExecFile(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 60_000);"],
        {
          ...opts,
          cwd: home,
          env: buildSafeChildEnv(home),
          timeout: 800,
        },
        (err, stdout, stderr) => {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          if (err) {
            capturedErr = err;
            reject(err);
          } else {
            resolve({ stdout, stderr });
          }
        },
      );
      activeChild = child;
      const guard = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error('SIGTERM-ignoring child was not terminated by updater execFile options'));
      }, 6_000);
    });

    try {
      const code = await runOnce(fx.deps);
      assert.equal(code, 0);
      assert.ok(capturedErr, 'expected timed-out child error');
      assert.equal(capturedErr.killed, true);
      assert.equal(capturedErr.signal, 'SIGKILL');
      const logs = await readLogLines(home);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].decision, 'blocked');
    } finally {
      await stopChild(activeChild);
    }
  });
});

updaterTest('am: clock jumping to window end during the final token check prevents droid call and logs pending', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-am-', async (home) => {
    let revParseCount = 0;
    let afterSecondRevParse = false;
    let jumpedClock = false;
    let readClockBeforeFinalTokenCheck = false;

    const fx = await createApplyFixture(home, {
      nowDate: new Date(2026, 11, 22, 4, 59),
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'rev-parse') {
          revParseCount += 1;
          if (revParseCount === 2) afterSecondRevParse = true;
        }
      },
    });
    const lockPath = path.join(fx.U, 'run.lock');
    const baseNow = fx.deps.now;
    fx.deps.now = () => {
      if (afterSecondRevParse && !jumpedClock) {
        readClockBeforeFinalTokenCheck = true;
      }
      return baseNow();
    };

    const origReadFile = fs.promises.readFile;
    try {
      fs.promises.readFile = async (filePath, ...rest) => {
        if (afterSecondRevParse && !jumpedClock && path.resolve(String(filePath)) === path.resolve(lockPath)) {
          jumpedClock = true;
          fx.setNow(new Date(2026, 11, 22, 5, 0));
        }
        return origReadFile(filePath, ...rest);
      };
      syncBuiltinESMExports();

      const code = await runOnce(fx.deps);
      assert.equal(code, 0);
    } finally {
      fs.promises.readFile = origReadFile;
      syncBuiltinESMExports();
    }

    assert.equal(jumpedClock, true, 'expected final run.lock token check after second rev-parse');
    assert.equal(readClockBeforeFinalTokenCheck, false, 'clock must not be read before the final token check');
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'pending');
    assert.equal(logs[0].reason, 'outside window');
  });
});

updaterTest('an: OS lock is released after failing lock acquisition and after lost token so the next command in the same process acquires it', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  // Failing acquisition: non-ENOENT error while unlinking an aged run.lock (directory)
  await withTempDir('wsr-extra-an-unlink-err-', async (home) => {
    const fx = await createApplyFixture(home);
    const lockPath = path.join(fx.U, 'run.lock');
    await fsp.mkdir(lockPath, { recursive: true });
    const staleDate = new Date(fx.deps.now().getTime() - 3 * 60 * 60 * 1000);
    await fsp.utimes(lockPath, staleDate, staleDate);

    const { result: failCode, stderr } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(failCode, 1);
    assert.match(stderr, /lock error/i);
    assert.equal(fx.gitCalls.length, 0);

    await fsp.rmdir(lockPath);
    assert.equal(await runOnce(fx.deps), 0);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
  });

  // Failing acquisition: non-ENOENT stat error on run.lock after OS lock was taken
  await withTempDir('wsr-extra-an-stat-err-', async (home) => {
    const fx = await createApplyFixture(home);
    const lockPath = path.join(fx.U, 'run.lock');
    const origStat = fs.promises.stat;
    let injected = false;
    try {
      fs.promises.stat = async (target, ...rest) => {
        if (!injected && path.resolve(String(target)) === path.resolve(lockPath)) {
          injected = true;
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return origStat(target, ...rest);
      };
      syncBuiltinESMExports();

      const { result: failCode, stderr } = await captureStderr(() => runOnce(fx.deps));
      assert.equal(failCode, 1);
      assert.match(stderr, /lock error/i);
      assert.equal(injected, true);
    } finally {
      fs.promises.stat = origStat;
      syncBuiltinESMExports();
    }

    assert.equal(await runOnce(fx.deps), 0);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
  });

  // Lost token: run.lock removed mid-run
  await withTempDir('wsr-extra-an-lost-deleted-', async (home) => {
    let removed = false;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'show' && !removed) {
          removed = true;
          await fsp.unlink(path.join(fx.U, 'run.lock'));
        }
      },
    });

    const { result: failCode, stderr } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(failCode, 1);
    assert.match(stderr, /lock ownership lost/i);
    assert.equal(fx.droidCalls.length, 0);

    assert.equal(await runOnce(fx.deps), 0);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
  });

  // Lost token: run.lock replaced with foreign token mid-run
  await withTempDir('wsr-extra-an-lost-foreign-', async (home) => {
    let replaced = false;
    const fx = await createApplyFixture(home, {
      onGitCall: async ({ subcmd }) => {
        if (subcmd === 'show' && !replaced) {
          replaced = true;
          await writeJson(path.join(fx.U, 'run.lock'), { token: 'foreign-owner' });
        }
      },
    });
    const lockPath = path.join(fx.U, 'run.lock');

    const { result: failCode, stderr } = await captureStderr(() => runOnce(fx.deps));
    assert.equal(failCode, 1);
    assert.match(stderr, /lock ownership lost/i);
    assert.equal(JSON.parse(await fsp.readFile(lockPath, 'utf8')).token, 'foreign-owner');

    const staleDate = new Date(fx.deps.now().getTime() - 3 * 60 * 60 * 1000);
    await fsp.utimes(lockPath, staleDate, staleDate);
    assert.equal(await runOnce(fx.deps), 0);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
  });
});

updaterTest('ao: skipped release with wsrUpgrade marker newer than installed is blocked without droid call', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-ao-', async (home) => {
    const fx = await createApplyFixture(home, {
      installedVersion: '2.8.0',
      remotePluginText: JSON.stringify({ name: 'workstream-router', version: '2.11.0', wsrUpgrade: '2.10.0' }),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'manual steps since 2.10.0');
  });
});

updaterTest('ap: installed equal to or newer than wsrUpgrade marker applies with two droid calls', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-ap-equal-', async (home) => {
    const fx = await createApplyFixture(home, {
      installedVersion: '2.10.0',
      remotePluginText: JSON.stringify({ name: 'workstream-router', version: '2.11.0', wsrUpgrade: '2.10.0' }),
      postApplyVersion: '2.11.0',
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
    assert.equal(logs[0].reason, 'updated');
  });

  await withTempDir('wsr-extra-ap-newer-', async (home) => {
    const fx = await createApplyFixture(home, {
      installedVersion: '2.11.0',
      remotePluginText: JSON.stringify({ name: 'workstream-router', version: '2.12.0', wsrUpgrade: '2.10.0' }),
      postApplyVersion: '2.12.0',
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'applied');
    assert.equal(logs[0].reason, 'updated');
  });
});

updaterTest('aq: wsrUpgrade version compares numerically so 2.9.0 is blocked by 2.10.0', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);
  await withTempDir('wsr-extra-aq-', async (home) => {
    const fx = await createApplyFixture(home, {
      installedVersion: '2.9.0',
      remotePluginText: JSON.stringify({ name: 'workstream-router', version: '2.10.0', wsrUpgrade: '2.10.0' }),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'manual steps since 2.10.0');
  });
});

updaterTest('ar: wsrUpgrade higher than remote version is blocked, and marker outside window is blocked not pending', async () => {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  await withTempDir('wsr-extra-ar-higher-', async (home) => {
    const fx = await createApplyFixture(home, {
      installedVersion: '2.8.0',
      remotePluginText: JSON.stringify({ name: 'workstream-router', version: '2.9.0', wsrUpgrade: '2.10.0' }),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'manual steps since 2.10.0');
  });

  await withTempDir('wsr-extra-ar-window-', async (home) => {
    const fx = await createApplyFixture(home, {
      nowDate: new Date(2026, 11, 22, 12, 0),
      installedVersion: '2.8.0',
      remotePluginText: JSON.stringify({ name: 'workstream-router', version: '2.10.0', wsrUpgrade: '2.10.0' }),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls.length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'blocked');
    assert.equal(logs[0].reason, 'manual steps since 2.10.0');
  });
});

test('as: real plugin.json has no wsrUpgrade, manual, or a strict x.y.z version', async () => {
  const pluginPath = path.join(REPO_ROOT, 'workstream-router', '.factory-plugin', 'plugin.json');
  const plugin = JSON.parse(await fsp.readFile(pluginPath, 'utf8'));
  if (!Object.prototype.hasOwnProperty.call(plugin, 'wsrUpgrade')) return;
  const val = plugin.wsrUpgrade;
  const isStrictVersion = (v) => {
    if (typeof v !== 'string') return false;
    const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v);
    return m !== null && [Number(m[1]), Number(m[2]), Number(m[3])].every(Number.isSafeInteger);
  };
  assert.equal(
    val === 'manual' || isStrictVersion(val),
    true,
    `invalid wsrUpgrade in plugin.json: ${JSON.stringify(val)}`,
  );
});
