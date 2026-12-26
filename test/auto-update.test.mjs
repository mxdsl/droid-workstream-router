import assert from 'node:assert/strict';
import { execFile as nodeExecFile } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { updaterTest } from './helpers/platform.mjs';
import { writeJson } from '../test-helpers/json-files.mjs';

// Seam tests for the optional router plugin auto-updater (U1-U12 + controls).
// Uses temp HOME dirs and fake execFile only; never touches real home, network, git, droid, or OS schedulers.

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const UPDATER_MODULE_URL = new URL('../workstream-router/updater/auto-update.mjs', import.meta.url);
const UPDATER_MODULE_PATH = fileURLToPath(UPDATER_MODULE_URL);
const README_PATH = path.join(REPO_ROOT, 'README.md');

const DROID_DIR = '.' + 'factory';
const UPDATER_DIR_NAME = '.droid-workstream-router-updater';
const MARKETPLACE_NAME = 'droid-workstream-router@release';
const PLUGIN_ID = `workstream-router@${MARKETPLACE_NAME}`;
const REPO_SLUG = 'example-owner/example-router';
const REPO_REF = 'release';
const REPO_URL = `https://github.com/${REPO_SLUG}.git`;
const TASK_NAME = 'droid-workstream-router-auto-update';
const PLIST_FILENAME = 'com.droid-workstream-router.auto-update.plist';
const FAKE_API_KEY = 'test-key-not-real';

const INSTALLED_SHA = '111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const INSTALLED_VER_HEX = INSTALLED_SHA.slice(0, 12);
const REMOTE_SHA = '222222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const REMOTE_VER_HEX = REMOTE_SHA.slice(0, 12);
const OTHER_SHA = '333333333333cccccccccccccccccccccccccccc';

const GERMAN_CHAR_RE = /[\u00e4\u00f6\u00fc\u00c4\u00d6\u00dc\u00df]/;
const LOG_REQUIRED_KEYS = ['at', 'decision', 'reason', 'installed', 'remote', 'installedFormat', 'remoteFormat'];

async function loadUpdater() {
  return import(UPDATER_MODULE_URL.href);
}

async function withTempHome(fn) {
  const raw = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-auto-update-'));
  const home = await fsp.realpath(raw);
  try {
    return await fn(home);
  } finally {
    await fsp.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function samePath(a, b) {
  const ra = path.resolve(String(a));
  const rb = path.resolve(String(b));
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function writeText(filePath, text) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, text, 'utf8');
}

function stateJs(formatVersion, extraPrefix = '') {
  return `${extraPrefix}export const STATE_DIR_NAME = '.droid-workstream-router';\nexport const FORMAT_VERSION = ${formatVersion};\n`;
}

function pluginJson(version, extra = {}) {
  return `${JSON.stringify({ name: 'workstream-router', version, ...extra }, null, 2)}\n`;
}

function updaterDirOf(home) {
  return path.join(home, UPDATER_DIR_NAME);
}

function plistPathOf(home) {
  return path.join(home, 'Library', 'LaunchAgents', PLIST_FILENAME);
}

async function readLogLines(home) {
  const logPath = path.join(updaterDirOf(home), 'log.jsonl');
  if (!(await exists(logPath))) return [];
  const raw = await fsp.readFile(logPath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function assertValidLogEntry(entry, expectedDecision) {
  assert.equal(typeof entry, 'object');
  assert.notEqual(entry, null);
  for (const key of LOG_REQUIRED_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(entry, key), true, `log entry missing key "${key}"`);
  }
  assert.equal(typeof entry.at, 'string', 'log entry "at" must be a string');
  assert.equal(Number.isNaN(Date.parse(entry.at)), false, `log entry "at" is not a valid date: ${entry.at}`);
  assert.equal(entry.decision, expectedDecision);
}

function assertGitEnv(opts) {
  const env = opts?.env;
  assert.ok(env && typeof env === 'object', 'git execFile call must pass opts.env');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0', 'git env must set GIT_TERMINAL_PROMPT=0');
  const hasApiKey = Object.keys(env).some((k) => k.toUpperCase() === 'FACTORY_API_KEY' && env[k] !== undefined);
  assert.equal(hasApiKey, false, 'git env must not contain FACTORY_API_KEY');
}

function parseGitArgs(args) {
  let i = 0;
  let gitDir = null;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '-c') {
      i += 2;
      continue;
    }
    if (arg === '--git-dir') {
      gitDir = args[i + 1];
      i += 2;
      continue;
    }
    if (arg.startsWith('--git-dir=')) {
      gitDir = arg.slice('--git-dir='.length);
      i += 1;
      continue;
    }
    break;
  }
  return { gitDir, subcmd: args[i], rest: args.slice(i + 1) };
}

async function setupFixture(home, opts = {}) {
  const {
    installedFormat = 8,
    installedVersion = '2.8.0',
    installedHex = INSTALLED_VER_HEX,
    installedUpdaterText = '// installed updater v2.8.0\n',
    initialUpdaterCopyText = '// cached updater v2.8.0\n',
    marketplaceAutoUpdate = false,
    includeMarketplace = true,
    includeInstalled = true,
    config = undefined,
    remoteSha = REMOTE_SHA,
    remoteFormat = 8,
    remoteVersion = '2.9.0',
    remotePluginExtra = {},
    remoteStateText = undefined,
    remotePluginText = undefined,
    failFetch = false,
    failFirstDroid = false,
    postApplyFormat = undefined,
    postApplyVersion = undefined,
    postApplyHex = undefined,
    postApplyUpdaterText = '// installed updater v2.9.0\n',
    nowDate = new Date(2026, 11, 22, 3, 30),
    platform = process.platform === 'win32' ? 'win32' : 'darwin',
  } = opts;

  const U = updaterDirOf(home);
  const repoDir = path.join(U, 'repo.git');
  const installDirV1 = path.join(home, 'installs', 'v1');
  const installDirV2 = path.join(home, 'installs', 'v2');
  const installedEntryPath = path.join(home, DROID_DIR, 'plugins', 'installed_plugins', 'plugin-entry.json');
  const marketplaceEntryPath = path.join(home, DROID_DIR, 'plugins', 'known_marketplaces', 'mp-entry.json');

  await writeText(path.join(installDirV1, 'bin', 'state.mjs'), stateJs(installedFormat));
  await writeText(path.join(installDirV1, '.factory-plugin', 'plugin.json'), pluginJson(installedVersion));
  await writeText(path.join(installDirV1, 'updater', 'auto-update.mjs'), installedUpdaterText);

  if (initialUpdaterCopyText !== null) {
    await writeText(path.join(U, 'auto-update.mjs'), initialUpdaterCopyText);
  }

  if (config !== undefined) {
    await writeJson(path.join(U, 'config.json'), config);
  }

  if (includeMarketplace) {
    await writeJson(marketplaceEntryPath, {
      name: MARKETPLACE_NAME,
      entry: {
        source: {
          source: 'github',
          repo: REPO_SLUG,
          ref: REPO_REF,
        },
        autoUpdate: marketplaceAutoUpdate,
      },
    });
  }

  if (includeInstalled) {
    await writeJson(installedEntryPath, {
      schemaVersion: 1,
      pluginId: PLUGIN_ID,
      entry: {
        installPath: installDirV1,
        version: installedHex,
      },
    });
  }

  const effectiveRemoteState = remoteStateText ?? stateJs(remoteFormat);
  const effectiveRemotePlugin = remotePluginText ?? pluginJson(remoteVersion, remotePluginExtra);
  const calls = [];
  let currentNow = nowDate;

  const execFile = async (file, args = [], execOpts = {}) => {
    calls.push({ file, args: [...args], opts: execOpts });

    if (file === 'git') {
      assertGitEnv(execOpts);
      const { gitDir, subcmd, rest } = parseGitArgs(args);

      if (subcmd === 'init') {
        assert.ok(rest.includes('--bare'), `git init must include --bare, got: ${JSON.stringify(args)}`);
        assert.equal(samePath(rest[rest.length - 1], repoDir), true, `git init target mismatch: ${rest[rest.length - 1]}`);
        await fsp.mkdir(repoDir, { recursive: true });
        return { stdout: '', stderr: '' };
      }

      assert.ok(gitDir, `git ${subcmd} must specify --git-dir, got: ${JSON.stringify(args)}`);
      assert.equal(samePath(gitDir, repoDir), true, `git --git-dir mismatch: ${gitDir}`);

      if (subcmd === 'fetch') {
        const hasDepth1 = rest.includes('--depth=1')
          || (rest.includes('--depth') && rest[rest.indexOf('--depth') + 1] === '1');
        assert.equal(hasDepth1, true, `git fetch must pass --depth 1, got: ${JSON.stringify(args)}`);
        assert.deepEqual(rest.slice(-2), [REPO_URL, REPO_REF], `git fetch trailing args mismatch: ${JSON.stringify(args)}`);
        if (failFetch) {
          throw new Error('simulated git fetch failure');
        }
        return { stdout: '', stderr: '' };
      }

      if (subcmd === 'rev-parse') {
        assert.equal(rest[rest.length - 1], 'FETCH_HEAD', `git rev-parse arg mismatch: ${JSON.stringify(args)}`);
        return { stdout: `${remoteSha}\n`, stderr: '' };
      }

      if (subcmd === 'show') {
        const spec = rest[rest.length - 1];
        if (spec === 'FETCH_HEAD:workstream-router/bin/state.mjs') {
          return { stdout: effectiveRemoteState, stderr: '' };
        }
        if (spec === 'FETCH_HEAD:workstream-router/.factory-plugin/plugin.json') {
          return { stdout: effectiveRemotePlugin, stderr: '' };
        }
        throw new Error(`Unexpected git show spec: ${spec}`);
      }

      throw new Error(`Unexpected git subcommand: ${subcmd} (${JSON.stringify(args)})`);
    }

    if (file === 'droid') {
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'update') {
        if (failFirstDroid) {
          throw new Error('simulated droid marketplace update failure');
        }
        return { stdout: 'marketplace updated\n', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'update') {
        const nextFormat = postApplyFormat ?? remoteFormat;
        const nextVersion = postApplyVersion ?? remoteVersion;
        const nextHex = postApplyHex ?? remoteSha.slice(0, 12);
        await writeText(path.join(installDirV2, 'bin', 'state.mjs'), stateJs(nextFormat));
        await writeText(path.join(installDirV2, '.factory-plugin', 'plugin.json'), pluginJson(nextVersion));
        await writeText(path.join(installDirV2, 'updater', 'auto-update.mjs'), postApplyUpdaterText);
        await writeJson(installedEntryPath, {
          schemaVersion: 1,
          pluginId: PLUGIN_ID,
          entry: {
            installPath: installDirV2,
            version: nextHex,
          },
        });
        return { stdout: 'plugin updated\n', stderr: '' };
      }
      throw new Error(`Unexpected droid args: ${JSON.stringify(args)}`);
    }

    throw new Error(`Unexpected execFile command: ${file} ${JSON.stringify(args)}`);
  };

  const deps = {
    home,
    platform,
    now: () => new Date(currentNow.getTime()),
    execFile,
    env: { PATH: process.env.PATH ?? '', FACTORY_API_KEY: FAKE_API_KEY },
    selfPath: path.join(installDirV1, 'updater', 'auto-update.mjs'),
    nodePath: process.execPath,
    uid: 501,
  };

  return {
    U,
    repoDir,
    installDirV1,
    installDirV2,
    calls,
    deps,
    setNow: (d) => { currentNow = d; },
    droidCalls: () => calls.filter((c) => c.file === 'droid'),
    gitCalls: () => calls.filter((c) => c.file === 'git'),
  };
}

function extractMarkdownSection(markdown, heading) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

// --- U1 ---

updaterTest('U1 equal format, newer semver, inside window applies update and refreshes updater copy', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      installedFormat: 8,
      installedVersion: '2.8.0',
      remoteFormat: 8,
      remoteVersion: '2.9.0',
      initialUpdaterCopyText: '// old updater copy\n',
      postApplyUpdaterText: '// refreshed updater v2.9.0\n',
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);

    const droid = fx.droidCalls();
    assert.equal(droid.length, 2, `expected exactly 2 droid calls, got ${droid.length}`);
    assert.deepEqual(droid[0].args, ['plugin', 'marketplace', 'update', MARKETPLACE_NAME]);
    assert.deepEqual(droid[1].args, ['plugin', 'update', PLUGIN_ID]);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'applied');
    assert.equal(logs[0].installedFormat, 8);
    assert.equal(logs[0].remoteFormat, 8);

    const refreshed = await fsp.readFile(path.join(fx.U, 'auto-update.mjs'), 'utf8');
    assert.equal(refreshed, '// refreshed updater v2.9.0\n');
    assert.equal(await exists(path.join(fx.U, 'run.lock')), false, 'run.lock must be released after runOnce');
  });
});

// --- U2 ---

updaterTest('U2 remote format 9 vs installed 8 is blocked with format 8->9', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      installedFormat: 8,
      remoteFormat: 9,
      remoteVersion: '3.0.0',
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'blocked');
    assert.equal(typeof logs[0].reason, 'string');
    assert.ok(logs[0].reason.includes('format 8->9'), `expected reason to contain "format 8->9", got: ${logs[0].reason}`);
    assert.equal(logs[0].installedFormat, 8);
    assert.equal(logs[0].remoteFormat, 9);
  });
});

// --- U3 ---

updaterTest('U3 fetch rejection is blocked without droid call', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      failFetch: true,
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'blocked');
  });
});

updaterTest('U3 remote state.mjs lacking FORMAT_VERSION is blocked without droid call', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      remoteStateText: 'export const STATE_DIR_NAME = ".droid-workstream-router";\n// format constant removed\n',
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'blocked');
  });
});

// --- U4 ---

updaterTest('U4 autoUpdate true is skipped with reason guard bypassed and zero git or droid calls', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      marketplaceAutoUpdate: true,
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls().length, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'skipped');
    assert.equal(typeof logs[0].reason, 'string');
    assert.ok(logs[0].reason.includes('guard bypassed'), `expected reason "guard bypassed", got: ${logs[0].reason}`);
  });
});

updaterTest('U4 config enabled false is skipped with zero git or droid calls', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      config: { enabled: false, windowStart: '03:00', windowEnd: '05:00' },
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls().length, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'skipped');
  });
});

updaterTest('U4 missing marketplace or installed entry is skipped with zero git or droid calls', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, { includeMarketplace: false });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls().length, 0);
    assert.equal(fx.droidCalls().length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'skipped');
  });

  await withTempHome(async (home) => {
    const fx = await setupFixture(home, { includeInstalled: false });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.gitCalls().length, 0);
    assert.equal(fx.droidCalls().length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'skipped');
  });
});

// --- U5 ---

updaterTest('U5 remote state.mjs side-effect code is never imported or evaluated', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const markerPath = path.join(home, 'side-effect-marker.txt');
    const maliciousState = [
      "import fs from 'node:fs';",
      `fs.writeFileSync(${JSON.stringify(markerPath)}, 'executed', 'utf8');`,
      'export const FORMAT_VERSION = 8;',
      '',
    ].join('\n');

    const fx = await setupFixture(home, {
      remoteStateText: maliciousState,
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(await exists(markerPath), false, 'remote state.mjs must never be imported or evaluated');

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'applied');
  });
});

// --- U6 ---

updaterTest('U6 remote sha starting with installed version is noop without droid call', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      installedHex: INSTALLED_VER_HEX,
      remoteSha: INSTALLED_SHA,
      installedVersion: '2.8.0',
      remoteVersion: '2.9.0',
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'noop');
  });
});

updaterTest('U6 remote semver not greater than installed version is noop without droid call', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      installedHex: INSTALLED_VER_HEX,
      remoteSha: REMOTE_SHA,
      installedVersion: '2.8.0',
      remoteVersion: '2.8.0',
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'noop');
  });
});

// --- U7 ---

updaterTest('U7 window 02:59 is pending without droid call', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, { nowDate: new Date(2026, 11, 22, 2, 59) });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'pending');
  });
});

updaterTest('U7 window 03:00 applies update', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, { nowDate: new Date(2026, 11, 22, 3, 0) });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'applied');
  });
});

updaterTest('U7 window 05:00 is pending without droid call', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, { nowDate: new Date(2026, 11, 22, 5, 0) });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'pending');
  });
});

updaterTest('U7 window 23:00 to 01:00 crosses midnight and applies at 00:30', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      config: { enabled: true, windowStart: '23:00', windowEnd: '01:00' },
      nowDate: new Date(2026, 11, 22, 0, 30),
    });
    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 2);
    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'applied');
  });
});

updaterTest('U7 window 10:00 after a missed night stays pending with no catch-up', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      nowDate: new Date(2026, 11, 21, 22, 0),
    });

    const codeBefore = await runOnce(fx.deps);
    assert.equal(codeBefore, 0);
    assert.equal(fx.droidCalls().length, 0);

    // Next morning after the 03:00-05:00 window was missed completely.
    fx.setNow(new Date(2026, 11, 22, 10, 0));
    const codeAfter = await runOnce(fx.deps);
    assert.equal(codeAfter, 0);
    assert.equal(fx.droidCalls().length, 0);

    const initCalls = fx.gitCalls().filter((c) => parseGitArgs(c.args).subcmd === 'init');
    assert.equal(initCalls.length, 1, 'git init --bare should run only when repo.git is missing');

    const logs = await readLogLines(home);
    assert.equal(logs.length, 2);
    assertValidLogEntry(logs[0], 'pending');
    assertValidLogEntry(logs[1], 'pending');
  });
});

// --- U8 ---

updaterTest('U8 fresh lock file exits 0 with zero execFile calls and no log line', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const now = new Date();
    const lockDate = new Date(now.getTime() - 5 * 60 * 1000);
    const fx = await setupFixture(home, { nowDate: now });

    const lockPath = path.join(fx.U, 'run.lock');
    await writeText(lockPath, `${JSON.stringify({ pid: process.pid, at: lockDate.toISOString() })}\n`);
    await fsp.utimes(lockPath, lockDate, lockDate);

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.calls.length, 0);
    assert.deepEqual(await readLogLines(home), []);
    assert.equal(await exists(lockPath), true, 'fresh lock file must remain intact');
  });
});

// --- U9 ---

updaterTest('U9 fake droid installs a release with format 9 -> alert and exit 1', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      installedFormat: 8,
      remoteFormat: 8,
      postApplyFormat: 9,
      initialUpdaterCopyText: '// keep-original-updater\n',
      postApplyUpdaterText: '// should-not-be-copied\n',
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 1);
    assert.equal(fx.droidCalls().length, 2);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'alert');

    const copyText = await fsp.readFile(path.join(fx.U, 'auto-update.mjs'), 'utf8');
    assert.equal(copyText, '// keep-original-updater\n', 'updater copy must not be replaced on alert');
  });
});

updaterTest('U9 first droid call fails -> skips second droid call, logs alert, exits 1', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      failFirstDroid: true,
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 1);
    const droid = fx.droidCalls();
    assert.equal(droid.length, 1, 'second droid call must be skipped when first fails');
    assert.deepEqual(droid[0].args, ['plugin', 'marketplace', 'update', MARKETPLACE_NAME]);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'alert');
  });
});

updaterTest('U9 post-apply installed version not a prefix of checked sha -> alert and exit 1', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      remoteSha: REMOTE_SHA,
      postApplyHex: OTHER_SHA.slice(0, 12),
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 1);
    assert.equal(fx.droidCalls().length, 2);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'alert');
  });
});

// --- U10 ---

updaterTest('U10 install, disable, and uninstall on win32', async () => {
  const { install, disable, uninstall } = await loadUpdater();
  await withTempHome(async (home) => {
    const U = updaterDirOf(home);
    const selfPath = path.join(home, 'src', 'auto-update.mjs');
    const updaterCopyPath = path.join(U, 'auto-update.mjs');
    const taskXmlPath = path.join(U, 'task.xml');
    const configPath = path.join(U, 'config.json');
    const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
    const selfContent = '// self-updater-win32\n';

    await writeText(selfPath, selfContent);

    const calls = [];
    const deps = {
      home,
      platform: 'win32',
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async (file, args = [], opts = {}) => {
        calls.push({ file, args: [...args], opts });
        return { stdout: '', stderr: '' };
      },
      env: { PATH: '' },
      selfPath,
      nodePath,
      uid: 501,
    };

    const installCode = await install(deps);
    assert.equal(installCode, 0);
    assert.equal(await fsp.readFile(updaterCopyPath, 'utf8'), selfContent);

    const cfg = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    assert.deepEqual(cfg, { enabled: true, windowStart: '03:00', windowEnd: '05:00' });

    const rawXml = await fsp.readFile(taskXmlPath);
    assert.ok(rawXml.length >= 2, 'task.xml must not be empty');
    assert.equal(rawXml[0], 0xff, 'task.xml must start with UTF-16LE BOM byte 0xFF');
    assert.equal(rawXml[1], 0xfe, 'task.xml must start with UTF-16LE BOM byte 0xFE');
    const xml = rawXml.subarray(2).toString('utf16le');
    assert.match(xml, /^<\?xml\b[^>]*\bencoding="UTF-16"[^>]*\?>/, 'task.xml declaration must specify encoding="UTF-16"');
    assert.ok(xml.includes('<StartWhenAvailable>true</StartWhenAvailable>'), 'task.xml missing StartWhenAvailable true');
    assert.ok(xml.includes('<Interval>PT1H</Interval>'), 'task.xml missing PT1H interval');
    assert.ok(xml.includes(nodePath), 'task.xml missing nodePath');
    assert.ok(xml.includes(updaterCopyPath), 'task.xml missing updater copy path');
    assert.match(xml, /<Arguments>[\s\S]*\brun\b[\s\S]*<\/Arguments>/, 'task.xml missing run argument');

    const cmdMatch = xml.match(/<Command>([\s\S]*?)<\/Command>/);
    assert.ok(cmdMatch, 'task.xml missing <Command> element');
    assert.equal(cmdMatch[1], '%SystemRoot%\\System32\\conhost.exe', 'task.xml <Command> must hold exactly the conhost path');

    const argsMatch = xml.match(/<Arguments>([\s\S]*?)<\/Arguments>/);
    assert.ok(argsMatch, 'task.xml missing <Arguments> element');
    assert.ok(
      argsMatch[1] === `--headless "${nodePath}" "${updaterCopyPath}" run`
        || argsMatch[1] === `--headless &quot;${nodePath}&quot; &quot;${updaterCopyPath}&quot; run`,
      `task.xml <Arguments> must hold --headless, quoted nodePath and updater copy path, then run, got: ${argsMatch[1]}`,
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'schtasks');
    assert.deepEqual(calls[0].args, ['/Create', '/TN', TASK_NAME, '/XML', taskXmlPath, '/F']);

    calls.length = 0;
    const disableCode = await disable(deps);
    assert.equal(disableCode, 0);
    assert.equal(calls.length, 0, 'disable must make zero execFile calls');
    const disabledCfg = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    assert.equal(disabledCfg.enabled, false);
    assert.equal(disabledCfg.windowStart, '03:00');
    assert.equal(disabledCfg.windowEnd, '05:00');

    calls.length = 0;
    const uninstallCode = await uninstall(deps);
    assert.equal(uninstallCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'schtasks');
    assert.deepEqual(calls[0].args, ['/Delete', '/TN', TASK_NAME, '/F']);
    assert.equal(await exists(U), false, 'uninstall must remove updater directory');
  });
});

updaterTest('U10 install, disable, and uninstall on darwin', async () => {
  const { install, disable, uninstall } = await loadUpdater();
  await withTempHome(async (home) => {
    const U = updaterDirOf(home);
    const selfPath = path.join(home, 'src', 'auto-update.mjs');
    const updaterCopyPath = path.join(U, 'auto-update.mjs');
    const plistPath = plistPathOf(home);
    const configPath = path.join(U, 'config.json');
    const nodePath = '/usr/local/bin/node';
    const uid = 501;
    const selfContent = '// self-updater-darwin\n';

    await writeText(selfPath, selfContent);

    const calls = [];
    const deps = {
      home,
      platform: 'darwin',
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async (file, args = [], opts = {}) => {
        calls.push({ file, args: [...args], opts });
        return { stdout: '', stderr: '' };
      },
      env: { PATH: '/opt/a & b/bin:/usr/bin:/bin' },
      selfPath,
      nodePath,
      uid,
    };

    const installCode = await install(deps);
    assert.equal(installCode, 0);
    assert.equal(await fsp.readFile(updaterCopyPath, 'utf8'), selfContent);

    const cfg = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    assert.deepEqual(cfg, { enabled: true, windowStart: '03:00', windowEnd: '05:00' });

    const plist = await fsp.readFile(plistPath, 'utf8');
    assert.match(plist, /<key>StartInterval<\/key>\s*<integer>3600<\/integer>/, 'plist missing StartInterval 3600');
    const programArgsMatch = plist.match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/);
    assert.ok(programArgsMatch, 'plist missing ProgramArguments array');
    const stringItems = [...programArgsMatch[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1]);
    assert.deepEqual(stringItems, [nodePath, updaterCopyPath, 'run']);

    const envDictMatch = plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/);
    assert.ok(envDictMatch, 'plist missing EnvironmentVariables dict');
    const pathValMatch = envDictMatch[1].match(/<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/);
    assert.ok(pathValMatch, 'plist EnvironmentVariables missing PATH');
    assert.equal(pathValMatch[1], '/opt/a &amp; b/bin:/usr/bin:/bin');

    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'launchctl');
    assert.deepEqual(calls[0].args, ['bootstrap', `gui/${uid}`, plistPath]);

    calls.length = 0;
    const disableCode = await disable(deps);
    assert.equal(disableCode, 0);
    assert.equal(calls.length, 0, 'disable must make zero execFile calls');
    const disabledCfg = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    assert.equal(disabledCfg.enabled, false);
    assert.equal(disabledCfg.windowStart, '03:00');
    assert.equal(disabledCfg.windowEnd, '05:00');

    calls.length = 0;
    const uninstallCode = await uninstall(deps);
    assert.equal(uninstallCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'launchctl');
    assert.deepEqual(calls[0].args, ['bootout', `gui/${uid}`, plistPath]);
    assert.equal(await exists(plistPath), false, 'uninstall must remove LaunchAgent plist');
    assert.equal(await exists(U), false, 'uninstall must remove updater directory');
  });
});

// --- U11 ---

updaterTest('U11 remote plugin.json wsrUpgrade manual is blocked with reason manual', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      installedFormat: 8,
      remoteFormat: 8,
      remoteVersion: '2.9.0',
      remotePluginExtra: { wsrUpgrade: 'manual' },
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'blocked');
    assert.equal(typeof logs[0].reason, 'string');
    assert.ok(logs[0].reason.includes('manual'), `expected reason "manual", got: ${logs[0].reason}`);
  });
});

// --- U12 ---

test('U12 README Releases mentions wsrUpgrade manual and updater module has no German characters', async () => {
  await loadUpdater();

  const updaterSrc = await fsp.readFile(UPDATER_MODULE_PATH, 'utf8');
  assert.equal(
    GERMAN_CHAR_RE.test(updaterSrc),
    false,
    'workstream-router/updater/auto-update.mjs must not contain German characters',
  );

  const readme = await fsp.readFile(README_PATH, 'utf8');
  const releasesSection = extractMarkdownSection(readme, '## Releases');
  assert.ok(releasesSection, 'README.md must contain a "## Releases" section');
  const hasManualLine = releasesSection
    .split('\n')
    .some((line) => line.includes('"wsrUpgrade": "manual"'));
  assert.equal(
    hasManualLine,
    true,
    'README.md "## Releases" section must contain a line with "wsrUpgrade": "manual"',
  );
});

// --- Additional seam tests (stale lock, second droid failure, install preserves config, log rotation) ---

updaterTest('U8 stale lock older than 2 hours does not block and leaves no lock file behind', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const runDate = new Date(2026, 11, 22, 3, 15);
    const staleMs = Math.min(runDate.getTime(), Date.now()) - 3 * 60 * 60 * 1000;
    const staleDate = new Date(staleMs);
    const fx = await setupFixture(home, { nowDate: runDate });

    const lockPath = path.join(fx.U, 'run.lock');
    await writeText(lockPath, `${JSON.stringify({ pid: 999999, at: staleDate.toISOString() })}\n`);
    await fsp.utimes(lockPath, staleDate, staleDate);

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);
    assert.equal(fx.droidCalls().length, 2);
    assert.equal(await exists(lockPath), false, 'stale lock must be cleaned up after runOnce');

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'applied');
  });
});

updaterTest('U9 second droid call fails -> alert, exit 1, updater copy not refreshed', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const fx = await setupFixture(home, {
      initialUpdaterCopyText: '// keep-original-updater\n',
      postApplyUpdaterText: '// should-not-be-copied\n',
      nowDate: new Date(2026, 11, 22, 3, 15),
    });

    const baseExecFile = fx.deps.execFile;
    fx.deps.execFile = async (file, args = [], execOpts = {}) => {
      if (file === 'droid' && args[0] === 'plugin' && args[1] === 'update') {
        fx.calls.push({ file, args: [...args], opts: execOpts });
        throw new Error('simulated droid plugin update failure');
      }
      return baseExecFile(file, args, execOpts);
    };

    const code = await runOnce(fx.deps);
    assert.equal(code, 1);
    const droid = fx.droidCalls();
    assert.equal(droid.length, 2);
    assert.deepEqual(droid[0].args, ['plugin', 'marketplace', 'update', MARKETPLACE_NAME]);
    assert.deepEqual(droid[1].args, ['plugin', 'update', PLUGIN_ID]);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 1);
    assertValidLogEntry(logs[0], 'alert');

    const copyText = await fsp.readFile(path.join(fx.U, 'auto-update.mjs'), 'utf8');
    assert.equal(copyText, '// keep-original-updater\n', 'updater copy must not be refreshed when second droid call fails');
  });
});

updaterTest('U10 install keeps existing config.json unchanged', async () => {
  const { install } = await loadUpdater();
  await withTempHome(async (home) => {
    const U = updaterDirOf(home);
    const selfPath = path.join(home, 'src', 'auto-update.mjs');
    const updaterCopyPath = path.join(U, 'auto-update.mjs');
    const configPath = path.join(U, 'config.json');
    const existingConfig = { enabled: false, windowStart: '22:00', windowEnd: '05:00' };
    const selfContent = '// self-updater-keep-config\n';
    const platform = process.platform === 'win32' ? 'win32' : 'darwin';

    await writeText(selfPath, selfContent);
    await writeJson(configPath, existingConfig);

    const calls = [];
    const deps = {
      home,
      platform,
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async (file, args = [], opts = {}) => {
        calls.push({ file, args: [...args], opts });
        return { stdout: '', stderr: '' };
      },
      env: { PATH: '' },
      selfPath,
      nodePath: process.execPath,
      uid: 501,
    };

    const code = await install(deps);
    assert.equal(code, 0);
    assert.equal(calls.length, 1);
    assert.equal(await fsp.readFile(updaterCopyPath, 'utf8'), selfContent);

    const afterConfig = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    assert.deepEqual(afterConfig, existingConfig, 'install must not overwrite existing config.json');
  });
});

updaterTest('Log rotation caps log.jsonl at 500 lines and keeps the newest run last', async () => {
  const { runOnce } = await loadUpdater();
  await withTempHome(async (home) => {
    const runDate = new Date(2026, 11, 22, 3, 15, 0, 0);
    const fx = await setupFixture(home, { nowDate: runDate });

    const seedBaseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const seedLines = [];
    for (let i = 0; i < 500; i += 1) {
      seedLines.push(JSON.stringify({
        at: new Date(seedBaseMs + i * 60_000).toISOString(),
        decision: 'noop',
        reason: `seed-${i}`,
        installed: '2.8.0',
        remote: '2.8.0',
        installedFormat: 8,
        remoteFormat: 8,
      }));
    }
    await writeText(path.join(fx.U, 'log.jsonl'), `${seedLines.join('\n')}\n`);

    const code = await runOnce(fx.deps);
    assert.equal(code, 0);

    const logs = await readLogLines(home);
    assert.equal(logs.length, 500);
    assert.equal(logs[0].reason, 'seed-1', 'oldest line must be rotated out');
    assert.equal(logs[498].reason, 'seed-499', 'previous newest line must precede the new run');
    assertValidLogEntry(logs[499], 'applied');
    assert.equal(Date.parse(logs[499].at), runDate.getTime(), 'last line must be the new run');
  });
});

// --- More tests (darwin empty PATH, U13 CLI child process) ---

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

function runCliChild(scriptPath, args, home) {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      process.execPath,
      [scriptPath, ...args],
      {
        cwd: home,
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

updaterTest('U10 darwin install omits PATH key when env.PATH is empty', async () => {
  const { install } = await loadUpdater();
  await withTempHome(async (home) => {
    const selfPath = path.join(home, 'src', 'auto-update.mjs');
    const plistPath = plistPathOf(home);
    await writeText(selfPath, '// self-updater-darwin-empty-path\n');

    const code = await install({
      home,
      platform: 'darwin',
      now: () => new Date(2026, 11, 22, 3, 0),
      execFile: async () => ({ stdout: '', stderr: '' }),
      env: { PATH: '' },
      selfPath,
      nodePath: '/usr/local/bin/node',
      uid: 501,
    });
    assert.equal(code, 0);

    const plist = await fsp.readFile(plistPath, 'utf8');
    assert.equal(/<key>PATH<\/key>/.test(plist), false, 'plist must omit PATH key when env.PATH is empty');
  });
});

test('U13 CLI disable exits 0 and writes enabled false to config.json', async () => {
  await loadUpdater();
  await withTempHome(async (home) => {
    const scriptCopy = path.join(home, 'cli-copy', 'auto-update.mjs');
    await fsp.mkdir(path.dirname(scriptCopy), { recursive: true });
    await fsp.copyFile(UPDATER_MODULE_PATH, scriptCopy);

    const res = await runCliChild(scriptCopy, ['disable'], home);
    assert.equal(res.code, 0, `expected exit 0, got ${res.code} (stderr: ${res.stderr})`);

    const cfgPath = path.join(updaterDirOf(home), 'config.json');
    const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
    assert.equal(cfg.enabled, false);
  });
});

test('U13 CLI unknown and missing subcommands exit 2, print usage to stderr, and write nothing', async () => {
  await loadUpdater();
  await withTempHome(async (home) => {
    const scriptCopy = path.join(home, 'cli-copy', 'auto-update.mjs');
    await fsp.mkdir(path.dirname(scriptCopy), { recursive: true });
    await fsp.copyFile(UPDATER_MODULE_PATH, scriptCopy);
    const U = updaterDirOf(home);

    const resUnknown = await runCliChild(scriptCopy, ['unknown-cmd'], home);
    assert.equal(resUnknown.code, 2, `unknown subcommand expected exit 2, got ${resUnknown.code}`);
    assert.match(resUnknown.stderr, /usage/i, `unknown subcommand must print usage to stderr, got: ${resUnknown.stderr}`);
    assert.equal(await exists(U), false, 'unknown subcommand must create nothing under updater directory');

    const resMissing = await runCliChild(scriptCopy, [], home);
    assert.equal(resMissing.code, 2, `missing subcommand expected exit 2, got ${resMissing.code}`);
    assert.match(resMissing.stderr, /usage/i, `missing subcommand must print usage to stderr, got: ${resMissing.stderr}`);
    assert.equal(await exists(U), false, 'missing subcommand must create nothing under updater directory');
  });
});

// --- Controls (must pass on HEAD) ---

test('Control: README Update notices mentions WSR_UPDATE_CHECK=off (control)', async () => {
  const readme = await fsp.readFile(README_PATH, 'utf8');
  const section = extractMarkdownSection(readme, '## Update notices');
  assert.ok(section, 'README.md must contain a "## Update notices" section');
  assert.equal(section.includes('WSR_UPDATE_CHECK=off'), true, 'README.md "## Update notices" must mention WSR_UPDATE_CHECK=off');
});
