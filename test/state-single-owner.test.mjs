import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as stateMod from '../workstream-router/bin/state.mjs';
import { maybeUpdateNotice, runUpdateCheck } from '../workstream-router/bin/update-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { FORMAT_VERSION, StateError, syncCodeVersion, updateJson } = stateMod;

async function withTempDir(prefix, fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('S1 Windows transient EPERM/EBUSY rename retry succeeds in background runUpdateCheck while foreground maybeUpdateNotice stays single-attempt', async () => {
  assert.equal(typeof stateMod.writeAuxiliaryJsonAtomic, 'function', 'state.mjs must export writeAuxiliaryJsonAtomic');
  await withTempDir('wsr-sso-uc-', async (root) => {
    const norm = (p) => (process.platform === 'win32' ? String(p) : String(p).replaceAll('\\', '/'));
    const stateDir = path.join(root, '.droid-workstream-router');
    const kmDir = path.join(root, '.' + 'factory', 'plugins', 'known_marketplaces');
    const pluginRoot = path.join(root, 'cache', 'demo-mp-0123456789ab', 'workstream-router', 'abcdef123456');
    await fsp.mkdir(stateDir, { recursive: true });
    await fsp.mkdir(kmDir, { recursive: true });
    await fsp.mkdir(pluginRoot, { recursive: true });
    await fsp.writeFile(
      path.join(stateDir, 'format.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId: '44444444-4444-4444-4444-444444444444' }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(kmDir, 'demo-mp.json'),
      JSON.stringify({ name: 'demo-mp', entry: { source: { source: 'github', repo: 'owner/repo', ref: 'release' } } }),
      'utf8',
    );

    const makeWinFs = (onRename) => ({
      readdir: (p, o) => fsp.readdir(norm(p), o),
      readFile: (p, o) => fsp.readFile(norm(p), o),
      writeFile: (p, d, o) => fsp.writeFile(norm(p), d, o),
      open: (p, f, m) => fsp.open(norm(p), f, m),
      lstat: (p) => fsp.lstat(norm(p)),
      stat: (p) => fsp.stat(norm(p)),
      unlink: (p) => fsp.unlink(norm(p)),
      rename: (src, dst) => onRename(norm(src), norm(dst)),
    });

    // 1) Foreground maybeUpdateNotice: retryRename: false -> single rename attempt on EBUSY.
    let fgAttempts = 0;
    let uuidSeq = 0;
    const baseDeps = {
      os: { userInfo: () => ({ homedir: root }), homedir: () => root },
      env: {},
      platform: 'win32',
      pid: process.pid,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      sleep: async () => {},
      randomUUID: () => `00000000-0000-0000-0000-${String(++uuidSeq).padStart(12, '0')}`,
      execFile: async () => ({ stdout: '', stderr: '' }),
      updateCheck: {
        spawn: () => ({ on() {}, unref() {} }),
        wsrPath: path.join(pluginRoot, 'bin', 'wsr.mjs'),
        pluginRoot,
        version: stateMod.CODE_VERSION ?? '2.6.0',
      },
    };
    const fgNotice = await maybeUpdateNotice(stateDir, {
      ...baseDeps,
      fs: makeWinFs(async () => {
        fgAttempts += 1;
        const e = new Error('busy'); e.code = 'EBUSY'; throw e;
      }),
    });
    assert.equal(fgNotice, null);
    assert.equal(fgAttempts, 1, 'foreground maybeUpdateNotice must not retry EBUSY rename');

    // 2) Background runUpdateCheck: retryRename: true -> retries EPERM + EBUSY and succeeds on 3rd attempt.
    let bgAttempts = 0;
    const exitCode = await runUpdateCheck(['update-check'], {
      ...baseDeps,
      fs: makeWinFs(async (src, dst) => {
        bgAttempts += 1;
        if (bgAttempts === 1) { const e = new Error('busy'); e.code = 'EPERM'; throw e; }
        if (bgAttempts === 2) { const e = new Error('busy'); e.code = 'EBUSY'; throw e; }
        return fsp.rename(src, dst);
      }),
    });
    assert.equal(exitCode, 0);
    assert.equal(bgAttempts, 3, 'background runUpdateCheck must retry EPERM and EBUSY on win32');
    const rec = JSON.parse(await fsp.readFile(path.join(stateDir, 'update-check.demo-mp.json'), 'utf8'));
    assert.equal(rec.v, 1);
    assert.equal(rec.marketplace, 'demo-mp');
    assert.equal(rec.checkedAt, '2026-01-01T00:00:00.000Z');
  });
});

test('S2 writeUninstallMark writes uninstalled.json atomically via temp file + rename and cleans up on error', async () => {
  assert.equal(typeof stateMod.writeUninstallMark, 'function', 'state.mjs must export writeUninstallMark');
  await withTempDir('wsr-sso-uninst-', async (dir) => {
    const writes = [];
    const renames = [];
    const fsWrap = {
      ...fsp,
      writeFile: async (p, data, opts) => {
        writes.push({ p: String(p), opts });
        return fsp.writeFile(p, data, opts);
      },
      rename: async (src, dst) => {
        renames.push({ src: String(src), dst: String(dst) });
        return fsp.rename(src, dst);
      },
    };
    const deps = {
      fs: fsWrap,
      platform: process.platform,
      pid: process.pid,
      randomUUID: () => '11111111-1111-1111-1111-111111111111',
    };

    await stateMod.writeUninstallMark(dir, deps);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].opts?.flag, 'wx');
    assert.match(path.basename(writes[0].p), /^uninstalled\.json\..+\.tmp$/);
    assert.equal(renames.length, 1);
    assert.equal(path.basename(renames[0].dst), 'uninstalled.json');
    const saved = JSON.parse(await fsp.readFile(path.join(dir, 'uninstalled.json'), 'utf8'));
    assert.equal(saved.mark, '11111111-1111-1111-1111-111111111111');

    // Failure during rename removes temp file cleanly.
    const failingDeps = {
      ...deps,
      fs: {
        ...fsp,
        rename: async () => { const e = new Error('boom'); e.code = 'EIO'; throw e; },
      },
    };
    await assert.rejects(() => stateMod.writeUninstallMark(dir, failingDeps), { code: 'EIO' });
    const leftover = (await fsp.readdir(dir)).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(leftover, []);
  });
});

test('S3 forward-compatibility: additive unknown fields survive updateJson and syncCodeVersion; newer formatVersion fails closed with exit 5 and zero writes', async () => {
  await withTempDir('wsr-sso-fwd-', async (home) => {
    const stateDir = path.join(home, '.droid-workstream-router');
    await fsp.mkdir(stateDir, { recursive: true });
    const fmtPath = path.join(stateDir, 'format.json');
    const projPath = path.join(stateDir, 'projects', '22222222-2222-2222-2222-222222222222.json');
    await fsp.mkdir(path.dirname(projPath), { recursive: true });

    await fsp.writeFile(fmtPath, JSON.stringify({
      formatVersion: FORMAT_VERSION,
      stateDirId: '33333333-3333-3333-3333-333333333333',
      codeVersion: '2.0.0',
      futureFlag: 'keep-me',
      futureMeta: { nested: true },
    }), 'utf8');
    await fsp.writeFile(projPath, JSON.stringify({
      formatVersion: FORMAT_VERSION,
      projectId: '22222222-2222-2222-2222-222222222222',
      name: 'Alpha',
      futureExtension: { schema: 'v8-preview' },
    }), 'utf8');

    const deps = {
      ...stateMod.defaultDeps(),
      os: { userInfo: () => ({ homedir: home }), homedir: () => home },
      env: {},
    };

    // updateJson preserves unknown additive fields.
    const updated = await updateJson(projPath, (cur) => ({ ...cur, name: 'Beta' }), deps);
    assert.equal(updated.name, 'Beta');
    assert.deepEqual(updated.futureExtension, { schema: 'v8-preview' });

    // syncCodeVersion preserves unknown additive fields in format.json.
    const fmtBefore = JSON.parse(await fsp.readFile(fmtPath, 'utf8'));
    const synced = await syncCodeVersion([], fmtBefore, deps, { interactive: true });
    assert.equal(synced, true);
    const fmtAfter = JSON.parse(await fsp.readFile(fmtPath, 'utf8'));
    assert.equal(fmtAfter.futureFlag, 'keep-me');
    assert.deepEqual(fmtAfter.futureMeta, { nested: true });

    // Newer formatVersion fails closed with exit 5 and 0 writes.
    const futureRaw = JSON.stringify({
      formatVersion: FORMAT_VERSION + 1,
      stateDirId: '33333333-3333-3333-3333-333333333333',
      futureOnly: 1,
    }) + '\n';
    await fsp.writeFile(fmtPath, futureRaw, 'utf8');
    let writeCalls = 0;
    const guardDeps = {
      ...deps,
      fs: {
        ...fsp,
        open: async (p, flags, ...rest) => {
          if (String(flags).includes('w')) writeCalls += 1;
          return fsp.open(p, flags, ...rest);
        },
        writeFile: async (...args) => { writeCalls += 1; return fsp.writeFile(...args); },
        rename: async (...args) => { writeCalls += 1; return fsp.rename(...args); },
      },
    };
    await assert.rejects(
      () => stateMod.checkState([], guardDeps),
      (err) => err instanceof StateError && err.code === 'FORMATVERSION' && err.exitCode === 5,
    );
    assert.equal(writeCalls, 0, 'future formatVersion must perform zero writes');
    assert.equal(await fsp.readFile(fmtPath, 'utf8'), futureRaw);
  });
});

test('S4 delivery, receive, models, and update-check have no local isProjectLocked or direct projects/sessions/outbox path joins', async () => {
  const binDir = path.join(REPO_ROOT, 'workstream-router', 'bin');
  const targets = ['delivery.mjs', 'receive.mjs', 'models.mjs', 'update-check.mjs'];
  const violations = [];
  for (const name of targets) {
    const src = await fsp.readFile(path.join(binDir, name), 'utf8');
    if (/(?:const|let|var|function)\s+isProjectLocked\b/.test(src)) {
      violations.push(`${name}: defines local isProjectLocked`);
    }
    if (/\.join\([^)]*['"`](?:projects|sessions|outbox)['"`]/.test(src)) {
      violations.push(`${name}: builds direct projects/sessions/outbox path join`);
    }
  }
  assert.deepEqual(violations, [], `state-owner contract violations:\n${violations.join('\n')}`);
});
