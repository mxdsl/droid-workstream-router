import assert from 'node:assert/strict';
import { execFile as nodeExecFile } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { updaterTest } from './helpers/platform.mjs';

// Real-git integration tests for the auto-updater's bare fetch cache (<home>/<updater dir>/repo.git).
// Uses local file:// source repos and real git (no network); fakes every droid call.

const execFileP = promisify(nodeExecFile);
const UPDATER_MODULE_URL = new URL('../workstream-router/updater/auto-update.mjs', import.meta.url);

const DROID_DIR = '.' + 'factory';
const UPDATER_DIR_NAME = '.droid-workstream-router-updater';
const MARKETPLACE_NAME = 'droid-workstream-router@release';
const PLUGIN_ID = `workstream-router@${MARKETPLACE_NAME}`;
const REPO_SLUG = 'example-owner/example-router';
const REPO_URL = `https://github.com/${REPO_SLUG}.git`;
const MAX_BUFFER = 16 * 1024 * 1024;

const GIT_OPTS_WITH_VALUE = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env',
]);

async function exists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function writeText(filePath, text) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, text, 'utf8');
}

async function writeJson(filePath, obj) {
  await writeText(filePath, `${JSON.stringify(obj, null, 2)}\n`);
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

function buildIsolatedEnv(home, emptyConfigPath, { withIdentity = false } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      upper.startsWith('GIT_')
      || upper === 'FACTORY_API_KEY'
      || upper === 'HOME'
      || upper === 'USERPROFILE'
      || upper === 'XDG_CONFIG_HOME'
      || upper === 'GCM_INTERACTIVE'
    ) {
      continue;
    }
    env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = emptyConfigPath;
  env.GIT_CONFIG_SYSTEM = emptyConfigPath;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  if (withIdentity) {
    env.GIT_AUTHOR_NAME = 'Test Author';
    env.GIT_AUTHOR_EMAIL = 'test@example.com';
    env.GIT_COMMITTER_NAME = 'Test Committer';
    env.GIT_COMMITTER_EMAIL = 'test@example.com';
  }
  return env;
}

function findGitSubcommand(args) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (GIT_OPTS_WITH_VALUE.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      i += 1;
      continue;
    }
    return arg;
  }
  return null;
}

async function readPackObjectCount(tracePath) {
  let buf;
  try {
    buf = await fsp.readFile(tracePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }
  if (buf.length === 0) return 0;
  assert.ok(buf.length >= 12, `unexpected short GIT_TRACE_PACKFILE (${buf.length} bytes)`);
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'PACK', 'GIT_TRACE_PACKFILE must start with PACK');
  return buf.readUInt32BE(8);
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

async function listRefs(repoDir, gitEnv, prefix = '') {
  const args = ['--git-dir', repoDir, 'for-each-ref', '--format=%(refname) %(objectname)'];
  if (prefix) args.push(prefix);
  const { stdout } = await execFileP('git', args, { env: gitEnv, windowsHide: true, maxBuffer: MAX_BUFFER });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, oid] = line.split(' ');
      return { name, oid: oid.toLowerCase() };
    });
}

async function createSourceRepo(srcDir, gitEnv) {
  await fsp.mkdir(srcDir, { recursive: true });
  const git = (args) => execFileP('git', args, { cwd: srcDir, env: gitEnv, windowsHide: true, maxBuffer: MAX_BUFFER });

  await git(['-c', 'init.defaultBranch=main', 'init']);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main']);

  async function commitRelease({ version, format = 8, updaterText = `// updater ${version}\n`, message = `release ${version}` }) {
    await writeText(
      path.join(srcDir, 'workstream-router', 'bin', 'state.mjs'),
      `export const STATE_DIR_NAME = '.droid-workstream-router';\nexport const FORMAT_VERSION = ${format};\n`,
    );
    await writeText(
      path.join(srcDir, 'workstream-router', '.factory-plugin', 'plugin.json'),
      `${JSON.stringify({ name: 'workstream-router', version }, null, 2)}\n`,
    );
    await writeText(
      path.join(srcDir, 'workstream-router', 'updater', 'auto-update.mjs'),
      updaterText,
    );
    await git(['add', '-A']);
    await git(['commit', '-m', message]);
    const { stdout } = await git(['rev-parse', 'HEAD']);
    return stdout.trim().toLowerCase();
  }

  async function revParse(rev) {
    const { stdout } = await git(['rev-parse', rev]);
    return stdout.trim().toLowerCase();
  }

  async function showFile(rev, relPath) {
    const { stdout } = await git(['show', `${rev}:${relPath}`]);
    return stdout;
  }

  return {
    dir: srcDir,
    url: pathToFileURL(srcDir).href,
    git,
    commitRelease,
    revParse,
    showFile,
  };
}

async function createCacheFixture(rootDir, { ref = 'release', initialVersion = '2.8.0', initialFormat = 8 } = {}) {
  const { runOnce } = await import(UPDATER_MODULE_URL.href);

  const home = path.join(rootDir, 'home');
  const srcDir = path.join(rootDir, 'source-repo');
  const traceDir = path.join(rootDir, 'pack-traces');
  const emptyConfigPath = path.join(rootDir, 'empty.gitconfig');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(traceDir, { recursive: true });
  await fsp.writeFile(emptyConfigPath, '', 'utf8');

  const updaterEnv = buildIsolatedEnv(home, emptyConfigPath, { withIdentity: false });
  const helperGitEnv = buildIsolatedEnv(home, emptyConfigPath, { withIdentity: true });
  const src = await createSourceRepo(srcDir, helperGitEnv);

  const c1 = await src.commitRelease({ version: initialVersion, format: initialFormat });

  const U = path.join(home, UPDATER_DIR_NAME);
  const repoDir = path.join(U, 'repo.git');
  const mpPath = path.join(home, DROID_DIR, 'plugins', 'known_marketplaces', 'mp.json');
  const instPath = path.join(home, DROID_DIR, 'plugins', 'installed_plugins', 'inst.json');

  let installSeq = 0;
  async function installCommit(commitSha) {
    installSeq += 1;
    const installDir = path.join(home, 'installs', `v${installSeq}-${commitSha.slice(0, 12)}`);
    const stateText = await src.showFile(commitSha, 'workstream-router/bin/state.mjs');
    const pluginText = await src.showFile(commitSha, 'workstream-router/.factory-plugin/plugin.json');
    const updaterText = await src.showFile(commitSha, 'workstream-router/updater/auto-update.mjs');
    await writeText(path.join(installDir, 'bin', 'state.mjs'), stateText);
    await writeText(path.join(installDir, '.factory-plugin', 'plugin.json'), pluginText);
    await writeText(path.join(installDir, 'updater', 'auto-update.mjs'), updaterText);
    await writeJson(instPath, {
      schemaVersion: 1,
      pluginId: PLUGIN_ID,
      entry: { scope: 'user', installPath: installDir, version: commitSha.slice(0, 12) },
    });
    return { installDir, updaterText };
  }

  const initialInstall = await installCommit(c1);
  await writeText(path.join(U, 'auto-update.mjs'), initialInstall.updaterText);

  async function setMarketplaceRef(nextRef) {
    await writeJson(mpPath, {
      name: MARKETPLACE_NAME,
      entry: { source: { source: 'github', repo: REPO_SLUG, ref: nextRef }, autoUpdate: false },
    });
  }
  await setMarketplaceRef(ref);

  let traceSeq = 0;
  let initCount = 0;
  const fetchEvents = [];
  const droidCalls = [];

  const execFile = async (file, args = [], execOpts = {}) => {
    if (file === 'git') {
      const rewrittenArgs = args.map((a) => (a === REPO_URL ? src.url : a));
      const subcmd = findGitSubcommand(rewrittenArgs);
      if (subcmd === 'init') initCount += 1;

      if (subcmd === 'fetch') {
        traceSeq += 1;
        const tracePath = path.join(traceDir, `pack-${traceSeq}.pack`);
        const fetchOpts = {
          ...execOpts,
          env: { ...execOpts.env, GIT_TRACE_PACKFILE: tracePath },
        };
        try {
          return await execFileP('git', rewrittenArgs, fetchOpts);
        } finally {
          const objects = await readPackObjectCount(tracePath);
          fetchEvents.push({ objects, tracePath });
        }
      }

      return execFileP('git', rewrittenArgs, execOpts);
    }

    if (file === 'droid') {
      droidCalls.push({ args: [...args], opts: execOpts });
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'update') {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'update') {
        const mpObj = JSON.parse(await fsp.readFile(mpPath, 'utf8'));
        const pinnedRef = mpObj.entry.source.ref ?? 'release';
        const targetCommit = await src.revParse(`${pinnedRef}^{commit}`);
        await installCommit(targetCommit);
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected droid args: ${JSON.stringify(args)}`);
    }

    throw new Error(`unexpected command: ${file} ${JSON.stringify(args)}`);
  };

  const deps = {
    home,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    now: () => new Date(2026, 11, 22, 3, 15),
    execFile,
    env: updaterEnv,
    selfPath: path.join(initialInstall.installDir, 'updater', 'auto-update.mjs'),
    nodePath: process.execPath,
    uid: 501,
  };

  async function run() {
    const fetchStart = fetchEvents.length;
    const droidStart = droidCalls.length;
    const initStart = initCount;
    const code = await runOnce(deps);
    const fetches = fetchEvents.slice(fetchStart);
    const droids = droidCalls.slice(droidStart);
    const inits = initCount - initStart;
    const logs = await readLogLines(home);
    const log = logs[logs.length - 1] ?? null;
    const objectsTransferred = fetches.reduce((sum, ev) => sum + ev.objects, 0);
    return { code, fetches, objectsTransferred, droids, inits, log, logs };
  }

  async function readInstalledEntry() {
    return JSON.parse(await fsp.readFile(instPath, 'utf8')).entry;
  }

  async function listUpdaterRefs() {
    const refs = await listRefs(repoDir, helperGitEnv, 'refs/updater');
    return refs.filter((r) => r.name.startsWith('refs/updater/'));
  }

  async function listAllCacheRefs() {
    return listRefs(repoDir, helperGitEnv);
  }

  return {
    home,
    U,
    repoDir,
    src,
    c1,
    helperGitEnv,
    setMarketplaceRef,
    run,
    readInstalledEntry,
    listUpdaterRefs,
    listAllCacheRefs,
  };
}

updaterTest('1: branch unchanged -> second run receives no objects and cache keeps a refs/updater/ ref', async () => {
  await withTempDir('wsr-cache-1-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'release' });
    await fx.src.git(['branch', 'release', fx.c1]);

    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.log?.reason, 'already at remote commit');
    assert.equal(r1.droids.length, 0);
    assert.ok(r1.fetches.length >= 1, 'first run must fetch');
    assert.ok(r1.objectsTransferred > 0, 'first run on empty cache should transfer objects');

    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.log?.decision, 'noop');
    assert.equal(r2.log?.reason, 'already at remote commit');
    assert.equal(r2.droids.length, 0);
    assert.ok(r2.fetches.length >= 1, 'second run must still check remote');
    assert.equal(r2.objectsTransferred, 0, 'unchanged second run should transfer 0 objects');

    const kept = await fx.listUpdaterRefs();
    assert.ok(kept.length >= 1, 'cache must keep at least one ref under refs/updater/');
    assert.ok(kept.some((r) => r.oid === fx.c1), `kept refs/updater/ ref should point to ${fx.c1}`);
  });
});

updaterTest('2: branch update -> installs a new commit and a force-pushed commit', async () => {
  await withTempDir('wsr-cache-2-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'release' });
    await fx.src.git(['checkout', '-b', 'release', fx.c1]);

    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.droids.length, 0);

    const c2 = await fx.src.commitRelease({ version: '2.9.0' });
    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.log?.decision, 'applied');
    assert.equal(r2.log?.remote, '2.9.0');
    assert.deepEqual(
      r2.droids.map((d) => d.args),
      [
        ['plugin', 'marketplace', 'update', MARKETPLACE_NAME],
        ['plugin', 'update', PLUGIN_ID],
      ],
    );
    assert.equal((await fx.readInstalledEntry()).version, c2.slice(0, 12));

    // Force-push release to a diverging commit whose ancestor is c1 (not c2).
    await fx.src.git(['reset', '--hard', fx.c1]);
    const c3 = await fx.src.commitRelease({ version: '2.10.0', message: 'force-pushed 2.10.0' });
    const r3 = await fx.run();
    assert.equal(r3.code, 0);
    assert.equal(r3.log?.decision, 'applied');
    assert.equal(r3.log?.remote, '2.10.0');
    assert.equal(r3.droids.length, 2);
    assert.equal((await fx.readInstalledEntry()).version, c3.slice(0, 12));
  });
});

updaterTest('3a: lightweight tag unchanged -> second run receives no objects and cache keeps a refs/updater/ ref', async () => {
  await withTempDir('wsr-cache-3a-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'v-light' });
    await fx.src.git(['tag', 'v-light', fx.c1]);

    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.log?.reason, 'already at remote commit');
    assert.equal(r1.droids.length, 0);
    assert.ok(r1.objectsTransferred > 0, 'first run on empty cache should transfer objects');

    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.log?.decision, 'noop');
    assert.equal(r2.log?.reason, 'already at remote commit');
    assert.equal(r2.droids.length, 0);
    assert.ok(r2.fetches.length >= 1);
    assert.equal(r2.objectsTransferred, 0, 'unchanged second run on lightweight tag should transfer 0 objects');

    const kept = await fx.listUpdaterRefs();
    assert.ok(kept.length >= 1, 'cache must keep at least one ref under refs/updater/');
    assert.ok(kept.some((r) => r.oid === fx.c1), `kept refs/updater/ ref should point to ${fx.c1}`);
  });
});

updaterTest('3b: lightweight tag moved -> installs new commit (fast-forward and non-fast-forward)', async () => {
  await withTempDir('wsr-cache-3b-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'v-light' });
    await fx.src.git(['tag', 'v-light', fx.c1]);

    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.droids.length, 0);

    const c2 = await fx.src.commitRelease({ version: '2.9.0' });
    await fx.src.git(['tag', '-f', 'v-light', c2]);
    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.log?.decision, 'applied');
    assert.equal(r2.log?.remote, '2.9.0');
    assert.equal(r2.droids.length, 2);
    assert.equal((await fx.readInstalledEntry()).version, c2.slice(0, 12));

    await fx.src.git(['reset', '--hard', fx.c1]);
    const c3 = await fx.src.commitRelease({ version: '2.10.0', message: 'diverged tag target' });
    await fx.src.git(['tag', '-f', 'v-light', c3]);
    const r3 = await fx.run();
    assert.equal(r3.code, 0);
    assert.equal(r3.log?.decision, 'applied');
    assert.equal(r3.log?.remote, '2.10.0');
    assert.equal(r3.droids.length, 2);
    assert.equal((await fx.readInstalledEntry()).version, c3.slice(0, 12));
  });
});

updaterTest('3c: annotated tag unchanged -> second run receives at most the tag object, keeps refs/updater/ ref and the same decision', async () => {
  await withTempDir('wsr-cache-3c-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'v-annot' });
    await fx.src.git(['tag', '-a', 'v-annot', '-m', 'release 2.8.0', fx.c1]);
    const t1 = await fx.src.revParse('refs/tags/v-annot');
    assert.notEqual(t1, fx.c1, 'annotated tag object sha must differ from commit sha');

    // FETCH_HEAD resolves to tag object t1 (!= commit c1), so noop falls through to semver check.
    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.log?.reason, 'remote version not newer');
    assert.equal(r1.droids.length, 0);
    assert.ok(r1.objectsTransferred > 0, 'first run on empty cache should transfer objects');

    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.log?.decision, 'noop');
    assert.equal(r2.log?.reason, 'remote version not newer');
    assert.equal(r2.droids.length, 0);
    assert.ok(r2.fetches.length >= 1);
    // git sends an annotated tag object again on a shallow fetch; the commit and its tree must not follow.
    assert.ok(r2.objectsTransferred <= 1, `unchanged second run on annotated tag transferred ${r2.objectsTransferred} objects`);

    const kept = await fx.listUpdaterRefs();
    assert.ok(kept.length >= 1, 'cache must keep at least one ref under refs/updater/');
    assert.ok(
      kept.some((r) => r.oid === t1 || r.oid === fx.c1),
      `kept refs/updater/ ref should reference tag ${t1} or commit ${fx.c1}`,
    );
  });
});

updaterTest('3d: annotated tag moved -> FETCH_HEAD stays the tag object, so post-apply reports a mismatch', async () => {
  await withTempDir('wsr-cache-3d-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'v-annot' });
    await fx.src.git(['tag', '-a', 'v-annot', '-m', 'release 2.8.0', fx.c1]);

    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.log?.reason, 'remote version not newer');
    assert.equal(r1.droids.length, 0);

    const c2 = await fx.src.commitRelease({ version: '2.9.0' });
    await fx.src.git(['tag', '-f', '-a', 'v-annot', '-m', 'release 2.9.0', c2]);
    const t2 = await fx.src.revParse('refs/tags/v-annot');
    assert.notEqual(t2, c2, 'moved annotated tag object sha must differ from commit sha');

    // FETCH_HEAD is tag object t2 while droid installs commit c2 (postHex = c2.slice(0, 12)),
    // so post-apply reports alert / post-apply version mismatch after running both droid calls.
    const r2 = await fx.run();
    assert.equal(r2.code, 1);
    assert.equal(r2.droids.length, 2);
    assert.equal(r2.log?.decision, 'alert');
    assert.equal(r2.log?.reason, `post-apply version mismatch: ${c2.slice(0, 12)}`);
    assert.equal(r2.log?.remote, '2.9.0');
    assert.equal((await fx.readInstalledEntry()).version, c2.slice(0, 12));
  });
});

updaterTest('4: existing ref-less cache keeps working and afterwards transfers no objects with a kept refs/updater/ ref', async () => {
  await withTempDir('wsr-cache-4-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'release' });
    await fx.src.git(['branch', 'release', fx.c1]);

    // A cache created without any local ref: bare init + shallow fetch.
    await execFileP('git', ['init', '--bare', fx.repoDir], { env: fx.helperGitEnv, windowsHide: true });
    await execFileP('git', ['--git-dir', fx.repoDir, 'fetch', '--depth', '1', fx.src.url, 'release'], {
      env: fx.helperGitEnv,
      windowsHide: true,
    });
    assert.deepEqual(await fx.listAllCacheRefs(), [], 'pre-existing cache must start with no refs');

    const sentinelPath = path.join(fx.repoDir, 'cache-sentinel');
    await writeText(sentinelPath, 'keep\n');

    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.inits, 0, 'existing cache should be reused without git init');
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.log?.reason, 'already at remote commit');
    assert.equal(r1.droids.length, 0);
    assert.equal(await exists(sentinelPath), true, 'existing cache should not be deleted');

    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.inits, 0);
    assert.equal(r2.log?.decision, 'noop');
    assert.equal(r2.log?.reason, 'already at remote commit');
    assert.equal(r2.droids.length, 0);
    assert.ok(r2.fetches.length >= 1);
    assert.equal(r2.objectsTransferred, 0, 'run after warming ref-less cache should transfer 0 objects');
    assert.equal(await exists(sentinelPath), true);

    const kept = await fx.listUpdaterRefs();
    assert.ok(kept.length >= 1, 'cache must keep at least one ref under refs/updater/');
    assert.ok(kept.some((r) => r.oid === fx.c1), `kept refs/updater/ ref should point to ${fx.c1}`);
  });
});

updaterTest('5: pinned ref changes from a to a/b -> not blocked by previously kept ref and cache is not deleted', async () => {
  await withTempDir('wsr-cache-5-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'a' });
    await fx.src.git(['branch', 'a', fx.c1]);

    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'noop');
    assert.equal(r1.droids.length, 0);

    const sentinelPath = path.join(fx.repoDir, 'cache-sentinel');
    await writeText(sentinelPath, 'keep\n');

    // Delete old branch a and create a/b on a new commit (HEAD stays on main).
    await fx.src.git(['branch', '-D', 'a']);
    await fx.src.git(['checkout', '-b', 'a/b', fx.c1]);
    const c2 = await fx.src.commitRelease({ version: '2.9.0' });
    await fx.src.git(['checkout', 'main']);
    await fx.setMarketplaceRef('a/b');

    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.inits, 0, 'cache must not be re-initialized on ref change a -> a/b');
    assert.equal(await exists(sentinelPath), true, 'cache must not be deleted on ref change a -> a/b');
    assert.equal(r2.log?.decision, 'applied');
    assert.equal(r2.log?.remote, '2.9.0');
    assert.equal(r2.droids.length, 2);
    assert.equal((await fx.readInstalledEntry()).version, c2.slice(0, 12));
  });
});

updaterTest('6: branch and tag with the same name -> chooses the tag', async () => {
  await withTempDir('wsr-cache-6-', async (root) => {
    const fx = await createCacheFixture(root, { ref: 'dual' });

    const cTag = await fx.src.commitRelease({ version: '2.9.0', message: 'tag target 2.9.0' });
    await fx.src.git(['tag', 'dual', cTag]);

    await fx.src.git(['reset', '--hard', fx.c1]);
    await fx.src.git(['checkout', '-b', 'dual', fx.c1]);
    const cBranch = await fx.src.commitRelease({ version: '2.10.0', message: 'branch target 2.10.0' });
    assert.notEqual(cTag, cBranch);

    // Git resolves an ambiguous short refspec by favoring refs/tags/<name> over refs/heads/<name>.
    const r1 = await fx.run();
    assert.equal(r1.code, 0);
    assert.equal(r1.log?.decision, 'applied');
    assert.equal(r1.log?.remote, '2.9.0');
    assert.equal(r1.droids.length, 2);
    assert.equal((await fx.readInstalledEntry()).version, cTag.slice(0, 12));

    const r2 = await fx.run();
    assert.equal(r2.code, 0);
    assert.equal(r2.log?.decision, 'noop');
    assert.equal(r2.log?.reason, 'already at remote commit');
    assert.equal(r2.log?.remote, '2.9.0');
    assert.equal(r2.droids.length, 0);
  });
});
