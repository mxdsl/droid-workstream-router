import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { OS_LOCK } from './helpers/platform.mjs';
import { isFsWrite } from '../test-helpers/fs-writes.mjs';

const stateUrl = new URL('../workstream-router/bin/state.mjs', import.meta.url);
const {
  STATE_DIR_NAME,
  FORMAT_VERSION,
  CODE_VERSION,
  UNINSTALL_MARK,
  StateError,
  resolveStateDir,
  checkState,
  scanProjectRecords,
  scanSessionRecords,
  scanOutboxRecords,
  writeJsonAtomic,
  updateJson,
  acquireLock,
  withState,
  syncCodeVersion,
} = await import(stateUrl);


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fakeOs(home, overrides = {}) {
  return {
    userInfo: () => ({ homedir: home, username: 'u' }),
    homedir: () => home,
    ...overrides,
  };
}

function recordingFs(inject = {}, { stateDir = null, platform = process.platform } = {}) {
  const writes = [];
  const darwinLocksDir = platform === 'darwin' && stateDir !== null ? path.posix.join(stateDir, 'locks') : null;
  const darwinLockFile = darwinLocksDir !== null ? path.posix.join(darwinLocksDir, 'state.lck') : null;
  const isDarwinLockStep = (name, args) => darwinLocksDir !== null && (
    (name === 'mkdir' && args[0] === darwinLocksDir)
    || (name === 'open' && args[0] === darwinLockFile)
  );
  const wrap = (name) => async (...args) => {
    if (isFsWrite(name, args) && !isDarwinLockStep(name, args)) {
      writes.push([name, ...args]);
    }
    const real = (...rArgs) => fsp[name](...(rArgs.length ? rArgs : args));
    const res = inject[name] ? await inject[name](args, real) : await real();
    if (name === 'open' && res) {
      return {
        writeFile: (...hArgs) => {
          const hReal = () => res.writeFile(...hArgs);
          return inject.handleWriteFile ? inject.handleWriteFile(hArgs, hReal) : hReal();
        },
        sync: (...hArgs) => {
          const hReal = () => res.sync(...hArgs);
          return inject.handleSync ? inject.handleSync(hArgs, hReal) : hReal();
        },
        stat: (...hArgs) => {
          const hReal = () => res.stat(...hArgs);
          return inject.handleStat ? inject.handleStat(hArgs, hReal) : hReal();
        },
        close: (...hArgs) => {
          const hReal = () => res.close(...hArgs);
          return inject.handleClose ? inject.handleClose(hArgs, hReal) : hReal();
        },
      };
    }
    return res;
  };
  return {
    writes,
    fs: {
      lstat: wrap('lstat'),
      realpath: wrap('realpath'),
      readFile: wrap('readFile'),
      mkdir: wrap('mkdir'),
      mkdtemp: wrap('mkdtemp'),
      open: wrap('open'),
      rename: wrap('rename'),
      rm: wrap('rm'),
      readdir: wrap('readdir'),
    },
  };
}

function mkDeps(home, extra = {}) {
  const { inject, ...rest } = extra;
  const platform = rest.platform ?? process.platform;
  const stateDir = (platform === 'win32' ? path.win32 : path.posix).join(home, STATE_DIR_NAME);
  const rec = recordingFs(inject, { stateDir, platform });
  const lines = [];
  const deps = {
    os: fakeOs(home),
    fs: rec.fs,
    env: {},
    platform: process.platform,
    pid: 4242,
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    randomUUID: crypto.randomUUID,
    out: (line) => lines.push(line),
    ...rest,
  };
  return { deps, writes: rec.writes, lines };
}

function errnoError(code) {
  return Object.assign(new Error(code), { code });
}

function snapshot(dir) {
  const result = {};
  if (!fs.existsSync(dir)) return result;
  const walk = (cur, relBase) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        result[rel] = '<dir>';
        walk(full, rel);
      } else {
        result[rel] = fs.readFileSync(full).toString('base64');
      }
    }
  };
  walk(dir, '');
  return result;
}

async function withTempRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-state-'));
  try {
    return await fn(root, path.join(root, 'home'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function assertStateError(err, code, exitCode) {
  assert.ok(err instanceof StateError, `expected StateError, got ${err}`);
  assert.equal(err.code, code);
  assert.equal(err.exitCode, exitCode);
  return true;
}

function childEnvWithHome(fakeHome, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (upper === 'HOME' || upper === 'USERPROFILE' || upper === 'WSR_STATE_DIR') continue;
    env[k] = v;
  }
  return { ...env, HOME: fakeHome, USERPROFILE: fakeHome, ...extra };
}

function preCreateLock(stateDir, meta) {
  const lockDir = path.join(stateDir, 'locks', 'state');
  fs.mkdirSync(lockDir, { recursive: true });
  if (meta !== null) {
    fs.writeFileSync(path.join(lockDir, 'lock.json'), JSON.stringify(meta) + '\n', 'utf8');
  }
  return lockDir;
}

test('N-E11 os.userInfo().homedir is independent of HOME and USERPROFILE', async (t) => {
  await withTempRoot(async (root) => {
    const fake = path.join(root, 'other-home');
    const parentUserInfoHome = os.userInfo().homedir;
    const script = "const os = require('node:os'); console.log(JSON.stringify({ userInfoHome: os.userInfo().homedir, homedir: os.homedir() }));";
    const out = execFileSync(process.execPath, ['-e', script], {
      env: childEnvWithHome(fake),
      encoding: 'utf8',
    });
    const { userInfoHome, homedir } = JSON.parse(out.trim());
    t.diagnostic(
      `platform=${process.platform} parentUserInfo=${parentUserInfoHome} override=${fake} childUserInfo=${userInfoHome} childHomedir=${homedir}`,
    );
    assert.equal(userInfoHome, parentUserInfoHome);
    assert.equal(homedir, fake);
  });
});

test('N-E11/F60 real os with overridden HOME/USERPROFILE gives WRONG_DIRECTORY', async () => {
  await withTempRoot(async (root) => {
    const fake = path.join(root, 'other-home');
    const script = [
      "import * as nodeOs from 'node:os';",
      'const { resolveStateDir } = await import(process.env.WSR_TEST_STATE_URL);',
      'try {',
      '  resolveStateDir([], { os: nodeOs, env: process.env, platform: process.platform });',
      '  console.log(JSON.stringify({ ok: true }));',
      '} catch (err) {',
      '  console.log(JSON.stringify({ code: err.code, exitCode: err.exitCode }));',
      '}',
    ].join('\n');
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: childEnvWithHome(fake, { WSR_TEST_STATE_URL: stateUrl.href }),
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(out.trim()), { code: 'WRONG_DIRECTORY', exitCode: 7 });

    const resolved = resolveStateDir([], { os, env: {}, platform: process.platform });
    assert.equal(resolved, path.join(os.userInfo().homedir, STATE_DIR_NAME));
  });
});

test('F06 WSR_STATE_DIR set rejects with WRONG_DIRECTORY', async () => {
  await withTempRoot(async (root, home) => {
    for (const val of [path.join(root, 'custom-state'), '']) {
      const { deps, writes } = mkDeps(home, { env: { WSR_STATE_DIR: val } });
      let called = false;
      await assert.rejects(
        () => withState([], deps, () => { called = true; }),
        (err) => assertStateError(err, 'WRONG_DIRECTORY', 7),
      );
      assert.equal(writes.length, 0);
      assert.equal(called, false);
      assert.equal(fs.existsSync(home), false);
    }
  });
});

test('F06 --state-dir rejects with WRONG_DIRECTORY', async () => {
  await withTempRoot(async (_root, home) => {
    for (const argv of [['--state-dir', 'x'], ['--state-dir=x']]) {
      const { deps, writes } = mkDeps(home);
      let called = false;
      await assert.rejects(
        () => withState(argv, deps, () => { called = true; }),
        (err) => assertStateError(err, 'WRONG_DIRECTORY', 7),
      );
      assert.equal(writes.length, 0);
      assert.equal(called, false);
      assert.equal(fs.existsSync(home), false);
    }
  });
});

test('F06/F60 deviating os.homedir() rejects with WRONG_DIRECTORY', async () => {
  await withTempRoot(async (root, home) => {
    const variants = [
      fakeOs(home, { homedir: () => path.join(root, 'different-home') }),
      fakeOs(home, { homedir: () => { throw errnoError('EACCES'); } }),
    ];
    for (const osFake of variants) {
      const { deps, writes } = mkDeps(home, { os: osFake });
      let called = false;
      await assert.rejects(
        () => withState([], deps, () => { called = true; }),
        (err) => assertStateError(err, 'WRONG_DIRECTORY', 7),
      );
      assert.equal(writes.length, 0);
      assert.equal(called, false);
      assert.equal(fs.existsSync(home), false);
    }
  });
});

test('F06 os.userInfo() failure rejects with WRONG_DIRECTORY', async () => {
  await withTempRoot(async (_root, home) => {
    const variants = [
      fakeOs(home, { userInfo: () => { throw errnoError('ENOENT'); } }),
      fakeOs(home, { userInfo: () => ({ homedir: '', username: 'u' }) }),
    ];
    for (const osFake of variants) {
      const { deps, writes } = mkDeps(home, { os: osFake });
      let called = false;
      await assert.rejects(
        () => withState([], deps, () => { called = true; }),
        (err) => assertStateError(err, 'WRONG_DIRECTORY', 7),
      );
      assert.equal(writes.length, 0);
      assert.equal(called, false);
      assert.equal(fs.existsSync(home), false);
    }
  });
});

test('F06 state dir that is not a directory rejects', async () => {
  await withTempRoot(async (_root, home) => {
    fs.mkdirSync(home, { recursive: true });
    const statePath = path.join(home, STATE_DIR_NAME);
    fs.writeFileSync(statePath, 'regular-file-content', 'utf8');
    const before = snapshot(home);
    const { deps, writes } = mkDeps(home);
    let called = false;
    await assert.rejects(
      () => withState([], deps, () => { called = true; }),
      (err) => assertStateError(err, 'WRONG_DIRECTORY', 7),
    );
    assert.equal(writes.length, 0);
    assert.equal(called, false);
    assert.deepEqual(snapshot(home), before);
  });
});

test('A11 fresh state creates format.json with formatVersion 2 and stateDirId', async () => {
  await withTempRoot(async (_root, home) => {
    const { deps } = mkDeps(home);
    let firstCtx = null;
    await withState([], deps, (ctx) => {
      firstCtx = { dir: ctx.dir, format: ctx.format };
    });
    const stateDir = path.join(home, STATE_DIR_NAME);
    assert.equal(firstCtx.dir, stateDir);
    assert.equal(firstCtx.format.formatVersion, FORMAT_VERSION);
    assert.match(firstCtx.format.stateDirId, UUID_RE);

    const formatPath = path.join(stateDir, 'format.json');
    const rawFirst = fs.readFileSync(formatPath);
    const parsed = JSON.parse(rawFirst.toString('utf8'));
    assert.deepEqual(Object.keys(parsed).sort(), ['codeVersion', 'formatVersion', 'stateDirId']);
    assert.equal(parsed.formatVersion, FORMAT_VERSION);
    assert.equal(parsed.codeVersion, CODE_VERSION);
    assert.equal(parsed.stateDirId, firstCtx.format.stateDirId);
    assert.equal(fs.existsSync(path.join(stateDir, 'locks', 'state')), false);

    const { deps: deps2 } = mkDeps(home);
    let secondFormat = null;
    await withState([], deps2, ({ format }) => {
      secondFormat = format;
    });
    assert.equal(secondFormat.stateDirId, firstCtx.format.stateDirId);
    assert.deepEqual(fs.readFileSync(formatPath), rawFirst);
  });
});

test('F07 formatVersion 3 exits 5 byte-identical with zero writes', async () => {
  await withTempRoot(async (_root, home) => {
    const stateDir = path.join(home, STATE_DIR_NAME);
    fs.mkdirSync(stateDir, { recursive: true });
    const exactBytes = JSON.stringify({ formatVersion: FORMAT_VERSION + 1, stateDirId: crypto.randomUUID(), future: true });
    fs.writeFileSync(path.join(stateDir, 'format.json'), exactBytes, 'utf8');
    const before = snapshot(stateDir);

    const { deps, writes } = mkDeps(home);
    let called = false;
    await assert.rejects(
      () => withState([], deps, () => { called = true; }),
      (err) => assertStateError(err, 'FORMATVERSION', 5),
    );
    assert.equal(writes.length, 0);
    assert.equal(called, false);
    assert.deepEqual(snapshot(stateDir), before);

    const { deps: deps2, writes: writes2 } = mkDeps(home);
    await assert.rejects(
      () => checkState([], deps2),
      (err) => assertStateError(err, 'FORMATVERSION', 5),
    );
    assert.equal(writes2.length, 0);
    assert.deepEqual(snapshot(stateDir), before);
  });
});

test('F07 corrupt format.json is never rewritten', async () => {
  await withTempRoot(async (_root, home) => {
    const stateDir = path.join(home, STATE_DIR_NAME);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'format.json'), '{not json', 'utf8');
    const before = snapshot(stateDir);

    const { deps, writes } = mkDeps(home);
    let called = false;
    await assert.rejects(
      () => withState([], deps, () => { called = true; }),
      (err) => assertStateError(err, 'FORMATVERSION', 5),
    );
    assert.equal(writes.length, 0);
    assert.equal(called, false);
    assert.deepEqual(snapshot(stateDir), before);
  });
});

test('F08 unknown field x2 is preserved', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const fileP = path.join(projectsDir, 'P.json');
    fs.writeFileSync(fileP, JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P', x2: { keep: [1, 2] } }), 'utf8');

    const { deps } = mkDeps(home);
    const next = await updateJson(fileP, (o) => ({ ...o, name: 'n' }), deps);
    assert.deepEqual(next.x2, { keep: [1, 2] });
    assert.equal(next.name, 'n');
    const onDisk = JSON.parse(fs.readFileSync(fileP, 'utf8'));
    assert.deepEqual(onDisk.x2, { keep: [1, 2] });
    assert.equal(onDisk.name, 'n');

    const fileV2 = path.join(projectsDir, 'V2.json');
    fs.writeFileSync(fileV2, JSON.stringify({ formatVersion: FORMAT_VERSION + 1, projectId: 'V2', x2: { keep: true } }), 'utf8');
    const before = snapshot(projectsDir);
    const { deps: deps2, writes: writes2 } = mkDeps(home);
    await assert.rejects(
      () => updateJson(fileV2, (o) => ({ ...o, name: 'bad' }), deps2),
      (err) => assertStateError(err, 'FORMATVERSION', 5),
    );
    assert.equal(writes2.length, 0);
    assert.deepEqual(snapshot(projectsDir), before);
  });
});

test('F48 EACCES and ENOSPC on write exit 6 and leave the target unchanged', async () => {
  await withTempRoot(async (_root, home) => {
    const targetDir = path.join(home, STATE_DIR_NAME);
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, 'data.json');
    const oldBytes = Buffer.from('{"state":"old"}\n', 'utf8');
    fs.writeFileSync(target, oldBytes);

    for (const code of ['EACCES', 'ENOSPC']) {
      const { deps } = mkDeps(home, {
        inject: {
          open: (args, real) => (String(args[0]).endsWith('.tmp') ? Promise.reject(errnoError(code)) : real()),
        },
      });
      await assert.rejects(
        () => writeJsonAtomic(target, { state: 'new' }, deps),
        (err) => assertStateError(err, 'NOT_WRITABLE', 6),
      );
      assert.deepEqual(fs.readFileSync(target), oldBytes);
      assert.deepEqual(fs.readdirSync(targetDir).filter((n) => n.endsWith('.tmp')), []);
    }

    const { deps: depsWriteFail } = mkDeps(home, {
      inject: {
        handleWriteFile: () => Promise.reject(errnoError('ENOSPC')),
      },
    });
    await assert.rejects(
      () => writeJsonAtomic(target, { state: 'partial' }, depsWriteFail),
      (err) => assertStateError(err, 'NOT_WRITABLE', 6),
    );
    assert.deepEqual(fs.readFileSync(target), oldBytes);
    assert.deepEqual(fs.readdirSync(targetDir).filter((n) => n.endsWith('.tmp')), []);
  });
});

test('a failing disk sync exits 6 and leaves the target unchanged', async () => {
  await withTempRoot(async (_root, home) => {
    const targetDir = path.join(home, STATE_DIR_NAME);
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, 'data.json');
    const oldBytes = Buffer.from('{"state":"old"}\n', 'utf8');
    fs.writeFileSync(target, oldBytes);

    const { deps } = mkDeps(home, {
      inject: {
        handleSync: () => Promise.reject(errnoError('EIO')),
      },
    });
    await assert.rejects(
      () => writeJsonAtomic(target, { state: 'new' }, deps),
      (err) => assertStateError(err, 'NOT_WRITABLE', 6),
    );
    assert.deepEqual(fs.readFileSync(target), oldBytes);
    assert.deepEqual(fs.readdirSync(targetDir).filter((n) => n.endsWith('.tmp')), []);
  });
});

test('F57 crash at rename leaves the old file, completed rename gives the new file', async () => {
  await withTempRoot(async (_root, home) => {
    const targetDir = path.join(home, STATE_DIR_NAME);
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, 'state.json');
    const oldBytes = Buffer.from('{"version":"old"}\n', 'utf8');
    fs.writeFileSync(target, oldBytes);

    const { deps: crashDeps } = mkDeps(home, {
      inject: {
        rename: () => Promise.reject(errnoError('EIO')),
      },
    });
    await assert.rejects(
      () => writeJsonAtomic(target, { version: 'new' }, crashDeps),
      (err) => assertStateError(err, 'NOT_WRITABLE', 6),
    );
    assert.deepEqual(fs.readFileSync(target), oldBytes);
    assert.deepEqual(fs.readdirSync(targetDir).filter((n) => n.endsWith('.tmp')), []);

    const order = [];
    const { deps: okDeps } = mkDeps(home, {
      inject: {
        open: (args, real) => {
          if (args[1] === 'wx') order.push('open-wx');
          return real();
        },
        handleWriteFile: (_args, real) => {
          order.push('writeFile');
          return real();
        },
        handleSync: (_args, real) => {
          order.push('sync');
          return real();
        },
        handleClose: (_args, real) => {
          order.push('close');
          return real();
        },
        rename: (_args, real) => {
          order.push('rename');
          return real();
        },
      },
    });
    await writeJsonAtomic(target, { version: 'new' }, okDeps);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { version: 'new' });
    assert.deepEqual(order.slice(0, 5), ['open-wx', 'writeFile', 'sync', 'close', 'rename']);
  });
});

test('F44 lock held by an OS holder rejects LOCK_BUSY with zero writes', async () => {
  await withTempRoot(async (_root, home) => {
    const stateDir = path.join(home, STATE_DIR_NAME);
    const { deps: holderDeps } = mkDeps(home, { pid: 1 });
    const holder = await acquireLock(stateDir, holderDeps);
    try {
      const before = snapshot(stateDir);
      const { deps, writes } = mkDeps(home, { pid: 2, lockWaitMs: 500 });
      let called = false;
      await assert.rejects(
        () => withState([], deps, () => { called = true; }),
        (err) => assertStateError(err, 'LOCK_BUSY', 7),
      );
      assert.equal(called, false);
      assert.equal(writes.length, 0);
      assert.deepEqual(snapshot(stateDir), before);
    } finally {
      await holder.release();
    }
  });
});

test('F44/F75 leftover V1 lock with a dead pid does not block and stays untouched', async () => {
  await withTempRoot(async (_root, home) => {
    const stateDir = path.join(home, STATE_DIR_NAME);
    const lockDir = preCreateLock(stateDir, { pid: 999999, startedAt: '2026-01-02T03:04:05.000Z' });
    const { deps } = mkDeps(home);
    let called = false;
    await withState([], deps, () => { called = true; });
    assert.equal(called, true);
    assert.equal(fs.existsSync(lockDir), true);
    assert.equal(fs.existsSync(path.join(stateDir, 'format.json')), true);
  });
});

test('F44 empty or metadata-less V1 lock directory does not block and stays untouched', async () => {
  await withTempRoot(async (_root, home) => {
    const stateDir = path.join(home, STATE_DIR_NAME);
    const lockDir = preCreateLock(stateDir, null);
    const { deps } = mkDeps(home);
    let called = false;
    await withState([], deps, () => { called = true; });
    assert.equal(called, true);
    assert.equal(fs.existsSync(lockDir), true);
  });
});

test('A6 checkState performs zero writes', async () => {
  await withTempRoot(async (_root, home) => {
    const { deps: deps1, writes: writes1 } = mkDeps(home);
    const res1 = await checkState([], deps1);
    assert.equal(res1.dir, path.join(home, STATE_DIR_NAME));
    assert.equal(res1.format, null);
    assert.equal(writes1.length, 0);
    assert.equal(fs.existsSync(home), false);

    const { deps: initDeps } = mkDeps(home);
    await withState([], initDeps, () => {});
    const stateDir = path.join(home, STATE_DIR_NAME);
    const before = snapshot(stateDir);

    const { deps: deps2, writes: writes2 } = mkDeps(home);
    const res2 = await checkState([], deps2);
    assert.equal(res2.dir, stateDir);
    assert.equal(res2.format.formatVersion, FORMAT_VERSION);
    assert.match(res2.format.stateDirId, UUID_RE);
    assert.equal(writes2.length, 0);
    assert.deepEqual(snapshot(stateDir), before);
  });
});

test('F08 updateJson rejects a mutator result that is not an object without writing', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    const raw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P' }), 'utf8');
    fs.writeFileSync(file, raw);
    const { deps, writes } = mkDeps(home);
    await assert.rejects(() => updateJson(file, () => undefined, deps), TypeError);
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(writes.filter(([op]) => op === 'open' || op === 'rename'), []);
    assert.equal(writes.length, 0);
  });
});

test('F08 updateJson keeps x2 when the mutator returns a fresh object', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    fs.writeFileSync(file, JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P', x2: { keep: [1, 2] } }), 'utf8');

    const { deps } = mkDeps(home);
    const next = await updateJson(file, ({ formatVersion, projectId }) => ({ formatVersion, projectId, name: 'n' }), deps);
    assert.deepEqual(next.x2, { keep: [1, 2] });
    assert.equal(next.name, 'n');
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(onDisk.x2, { keep: [1, 2] });
    assert.equal(onDisk.name, 'n');
    assert.equal(onDisk.formatVersion, FORMAT_VERSION);
  });
});

test('F08 updateJson can delete a known field with undefined', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    fs.writeFileSync(file, JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P', old: 1, x2: true }), 'utf8');

    const { deps } = mkDeps(home);
    await updateJson(file, () => ({ old: undefined }), deps);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal('old' in onDisk, false);
    assert.equal(onDisk.x2, true);
    assert.equal(onDisk.projectId, 'P');
    assert.equal(onDisk.formatVersion, FORMAT_VERSION);
  });
});

test('A11 updateJson creates a new file with formatVersion 2', async () => {
  await withTempRoot(async (_root, home) => {
    const file = path.join(home, STATE_DIR_NAME, 'projects', 'new.json');
    const { deps } = mkDeps(home);
    const created = await updateJson(file, (o) => ({ name: 'example', wasNull: o === null }), deps);
    assert.equal(created.formatVersion, FORMAT_VERSION);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onDisk.formatVersion, FORMAT_VERSION);
    assert.equal(onDisk.name, 'example');
    assert.equal(onDisk.wasNull, true);
  });
});

test('A11 updateJson rejects a mutator that sets another formatVersion without writing', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    const raw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P' }), 'utf8');
    fs.writeFileSync(file, raw);

    const { deps, writes } = mkDeps(home);
    await assert.rejects(
      () => updateJson(file, (o) => ({ ...o, formatVersion: FORMAT_VERSION + 1 }), deps),
      TypeError,
    );
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.equal(writes.length, 0);
  });
});

test('F44 acquireLock on a held lock performs zero writes', async () => {
  await withTempRoot(async (_root, home) => {
    const stateDir = path.join(home, STATE_DIR_NAME);
    const { deps: depsA } = mkDeps(home, { pid: 1 });
    const lockA = await acquireLock(stateDir, depsA);

    const before = snapshot(stateDir);
    const { deps: depsB, writes: writesB } = mkDeps(home, { pid: 2, lockWaitMs: 500 });
    await assert.rejects(
      () => acquireLock(stateDir, depsB),
      (err) => assertStateError(err, 'LOCK_BUSY', 7),
    );
    assert.equal(writesB.length, 0);
    assert.deepEqual(snapshot(stateDir), before);

    assert.equal(await lockA.release(), true);
  });
});

test('F07 updateJson rejects an existing file without formatVersion byte-identical', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    const raw = Buffer.from(JSON.stringify({ projectId: 'P', x2: 1 }), 'utf8');
    fs.writeFileSync(file, raw);
    const before = snapshot(projectsDir);

    const { deps, writes } = mkDeps(home);
    let called = false;
    await assert.rejects(
      () => updateJson(file, (o) => { called = true; return { ...o, name: 'n' }; }, deps),
      (err) => assertStateError(err, 'FORMATVERSION', 5),
    );
    assert.equal(called, false);
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(snapshot(projectsDir), before);
    assert.equal(writes.length, 0);
  });
});

test('F08 updateJson rejects a Map mutator result without writing', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    const raw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P' }), 'utf8');
    fs.writeFileSync(file, raw);
    const before = snapshot(projectsDir);

    const { deps, writes } = mkDeps(home);
    await assert.rejects(
      () => updateJson(file, () => new Map([['added', 'x']]), deps),
      TypeError,
    );
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(snapshot(projectsDir), before);
    assert.equal(writes.length, 0);
  });
});

test('A11 updateJson checks the serialized record', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    const raw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P' }), 'utf8');
    fs.writeFileSync(file, raw);
    const before = snapshot(projectsDir);

    const { deps, writes } = mkDeps(home);
    await assert.rejects(
      () => updateJson(file, () => ({ toJSON() { return { formatVersion: FORMAT_VERSION + 1 }; } }), deps),
      TypeError,
    );
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(snapshot(projectsDir), before);
    assert.equal(writes.length, 0);
  });
});

const CHILD_SCRIPT = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';

const mode = process.env.WSR_TEST_MODE;
if (mode === 'stall') {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}

const { STATE_DIR_NAME, withState } = await import(process.env.WSR_TEST_STATE_URL);
const H = process.env.WSR_TEST_HOME;
const sync = process.env.WSR_TEST_SYNC;
const mark = process.env.WSR_TEST_MARK;
const stateDir = path.join(H, STATE_DIR_NAME);
const locksDir = path.join(stateDir, 'locks');

async function arriveAndWait(syncDir) {
  fs.writeFileSync(path.join(syncDir, 'arrived-' + process.pid), '');
  const deadline = Date.now() + 20000;
  while (fs.readdirSync(syncDir).filter((n) => n.startsWith('arrived-')).length < 2) {
    if (Date.now() > deadline) process.exit(3);
    await new Promise((r) => setImmediate(r));
  }
}

let seenLocksLstat = false;

const wrappedFs = {
  ...fsp,
  lstat: async (p, ...rest) => {
    if (!seenLocksLstat && p === locksDir && mode === 'race') {
      seenLocksLstat = true;
      await arriveAndWait(sync);
    }
    return fsp.lstat(p, ...rest);
  },
};

const deps = {
  os: { userInfo: () => ({ homedir: H }), homedir: () => H },
  fs: wrappedFs,
  env: {},
  platform: process.platform,
  pid: process.pid,
  now: () => new Date(),
  randomUUID: crypto.randomUUID,
  out: () => {},
};

if (mode === 'race') {
  try {
    let overlap = false;
    await withState([], deps, async () => {
      const activeFile = path.join(sync, 'active');
      try {
        fs.writeFileSync(activeFile, String(process.pid), { flag: 'wx' });
      } catch (e) {
        if (e && e.code === 'EEXIST') overlap = true;
        else throw e;
      }
      fs.writeFileSync(path.join(mark, 'called-' + process.pid), '');
      await new Promise((r) => setTimeout(r, 150));
      if (!overlap) fs.rmSync(activeFile, { force: true });
    });
    console.log(JSON.stringify({ ok: true, overlap }));
  } catch (err) {
    console.log(JSON.stringify({ code: err.code, exitCode: err.exitCode }));
  }
  process.exitCode = 0;
} else {
  await withState([], deps, async () => {});
}
`;

function runChild(home, mode, extra = {}, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT], {
      env: childEnvWithHome(home, {
        WSR_TEST_STATE_URL: stateUrl.href,
        WSR_TEST_HOME: home,
        WSR_TEST_MODE: mode,
        ...extra,
      }),
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout }));
  });
}

test('F75 two processes against the same HOME: both succeed sequentially', { timeout: 60000 }, async () => {
  await withTempRoot(async (root, home) => {
    fs.mkdirSync(home, { recursive: true });
    const stateDir = path.join(home, STATE_DIR_NAME);
    const lockPath = path.join(stateDir, 'locks', 'state');

    for (let i = 0; i < 3; i += 1) {
      const syncDir = path.join(root, `sync-${i}`);
      const markDir = path.join(root, `mark-${i}`);
      fs.mkdirSync(syncDir, { recursive: true });
      fs.mkdirSync(markDir, { recursive: true });
      const extra = { WSR_TEST_SYNC: syncDir, WSR_TEST_MARK: markDir };
      const [r1, r2] = await Promise.all([
        runChild(home, 'race', extra),
        runChild(home, 'race', extra),
      ]);

      assert.equal(r1.code, 0);
      assert.equal(r2.code, 0);
      const results = [JSON.parse(r1.stdout.trim()), JSON.parse(r2.stdout.trim())];
      assert.deepEqual(results, [
        { ok: true, overlap: false },
        { ok: true, overlap: false },
      ]);
      const called = fs.readdirSync(markDir).filter((n) => n.startsWith('called-'));
      assert.equal(called.length, 2);
      assert.equal(fs.existsSync(lockPath), false);
    }

    const formatPath = path.join(stateDir, 'format.json');
    assert.equal(fs.existsSync(formatPath), true);
    const format = JSON.parse(fs.readFileSync(formatPath, 'utf8'));
    assert.equal(format.formatVersion, FORMAT_VERSION);
  });
});

test('F75 a stalled child is killed by its own timeout', { timeout: 20000 }, async () => {
  await withTempRoot(async (_root, home) => {
    const res = await runChild(home, 'stall', {}, { timeoutMs: 1000 });
    assert.equal(res.signal, 'SIGKILL');
    assert.equal(res.code, null);
  });
});

test('F08 updateJson rejects a mutator result with its own toJSON', async () => {
  await withTempRoot(async (_root, home) => {
    const projectsDir = path.join(home, STATE_DIR_NAME, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const file = path.join(projectsDir, 'P.json');
    const raw = Buffer.from(JSON.stringify({ formatVersion: FORMAT_VERSION, projectId: 'P', x2: 42 }), 'utf8');
    fs.writeFileSync(file, raw);

    const { deps, writes } = mkDeps(home);
    await assert.rejects(
      () => updateJson(
        file,
        () => ({
          name: 'renamed',
          toJSON() {
            const { formatVersion, projectId, name } = this;
            return { formatVersion, projectId, name };
          },
        }),
        deps,
      ),
      TypeError,
    );
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.equal(writes.length, 0);
  });
});

// ===========================================================================
// Seam tests: withState uninstall mark guard & upgradeState/syncCodeVersion
// missing-directory guards (darwin & win32 paths)
// ===========================================================================

function createVirtualStateFs({ platform, home, initialFiles = {}, onEvent = () => {} }) {
  const pm = platform === 'win32' ? path.win32 : path.posix;
  const norm = (p) => (platform === 'win32' ? pm.resolve(p).toLowerCase() : pm.resolve(p));
  const stateDir = pm.join(home, STATE_DIR_NAME);
  const dirs = new Set([norm(home), norm(stateDir)]);
  const files = new Map();
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = pm.join(stateDir, rel);
    let cur = pm.dirname(full);
    while (cur && !dirs.has(norm(cur))) {
      dirs.add(norm(cur));
      const parent = pm.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    files.set(norm(full), typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  }
  const writes = [];
  const mkdirCalls = [];
  const stateDirNorm = norm(stateDir);
  const locksDirNorm = norm(pm.join(stateDir, 'locks'));
  const lockFileNorm = norm(pm.join(stateDir, 'locks', 'state.lck'));

  const removeStateDir = () => {
    const prefix = stateDirNorm + (platform === 'win32' ? '\\' : '/');
    for (const d of [...dirs]) {
      if (d === stateDirNorm || d.startsWith(prefix)) dirs.delete(d);
    }
    for (const f of [...files.keys()]) {
      if (f.startsWith(prefix)) files.delete(f);
    }
  };

  const setFile = (rel, content) => {
    const full = pm.join(stateDir, rel);
    files.set(norm(full), typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  };

  const hasDir = (p) => dirs.has(norm(p));
  const hasFile = (p) => files.has(norm(p));

  const vfs = {
    lstat: async (p) => {
      await onEvent('lstat', p);
      const n = norm(p);
      if (dirs.has(n)) return { isDirectory: () => true, isSymbolicLink: () => false };
      if (files.has(n)) return { isDirectory: () => false, isSymbolicLink: () => false };
      throw errnoError('ENOENT');
    },
    realpath: async (p) => {
      await onEvent('realpath', p);
      const n = norm(p);
      if (dirs.has(n) || files.has(n)) return p;
      throw errnoError('ENOENT');
    },
    readFile: async (p) => {
      await onEvent('readFile', p);
      const n = norm(p);
      if (!files.has(n)) throw errnoError('ENOENT');
      return files.get(n);
    },
    readdir: async (p) => {
      await onEvent('readdir', p);
      const n = norm(p);
      if (!dirs.has(n)) throw errnoError('ENOENT');
      const sep = platform === 'win32' ? '\\' : '/';
      const prefix = n.endsWith(sep) ? n : n + sep;
      const names = new Set();
      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        if (!rest.includes(sep)) names.add(rest);
      }
      return [...names];
    },
    mkdir: async (p, opts) => {
      await onEvent('mkdir', p, opts);
      mkdirCalls.push({ p, opts });
      const n = norm(p);
      if (n !== locksDirNorm) writes.push(['mkdir', p, opts]);
      if (dirs.has(n)) {
        if (opts?.recursive) return undefined;
        throw errnoError('EEXIST');
      }
      const parent = norm(pm.dirname(p));
      if (!dirs.has(parent)) {
        if (!opts?.recursive) throw errnoError('ENOENT');
        let cur = pm.resolve(p);
        const chain = [];
        while (!dirs.has(norm(cur))) {
          chain.push(norm(cur));
          const up = pm.dirname(cur);
          if (up === cur) break;
          cur = up;
        }
        for (const c of chain.reverse()) dirs.add(c);
        return undefined;
      }
      dirs.add(n);
      return undefined;
    },
    open: async (p, flags) => {
      await onEvent('open', p, flags);
      const n = norm(p);
      if (flags === 'r') {
        if (!dirs.has(n) && !files.has(n)) throw errnoError('ENOENT');
        return { sync: async () => {}, close: async () => {} };
      }
      if (n === lockFileNorm) {
        if (!dirs.has(locksDirNorm)) throw errnoError('ENOENT');
        files.set(n, '');
        return {
          stat: async () => ({ uid: typeof process.getuid === 'function' ? process.getuid() : 0, mode: 0o100600 }),
          close: async () => {},
        };
      }
      writes.push(['open', p, flags]);
      const parent = norm(pm.dirname(p));
      if (!dirs.has(parent)) throw errnoError('ENOENT');
      if (flags === 'wx' && files.has(n)) throw errnoError('EEXIST');
      let buf = '';
      files.set(n, '');
      return {
        writeFile: async (data) => { buf += String(data); files.set(n, buf); },
        sync: async () => {},
        close: async () => {},
      };
    },
    rename: async (src, dst) => {
      await onEvent('rename', src, dst);
      writes.push(['rename', src, dst]);
      const s = norm(src);
      const d = norm(dst);
      if (!files.has(s) || !dirs.has(norm(pm.dirname(dst)))) throw errnoError('ENOENT');
      files.set(d, files.get(s));
      files.delete(s);
    },
    rm: async (p, opts) => {
      await onEvent('rm', p, opts);
      const n = norm(p);
      if (!files.has(n) && !dirs.has(n)) {
        if (opts?.force) return;
        throw errnoError('ENOENT');
      }
      files.delete(n);
      dirs.delete(n);
    },
  };

  const deps = {
    os: fakeOs(home),
    fs: vfs,
    env: {},
    platform,
    pid: 4242,
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    randomUUID: crypto.randomUUID,
    out: () => {},
    lockWaitMs: 0,
  };

  return { deps, pm, stateDir, writes, mkdirCalls, removeStateDir, setFile, hasDir, hasFile };
}

test('withState checks readUninstallMark before writing format.json on darwin and win32', async () => {
  const platforms = [
    ...(typeof process.getuid === 'function' ? [['darwin', '/fake-darwin-uninstall']] : []),
    ['win32', 'C:\\fake-win-uninstall'],
  ];
  for (const [platform, home] of platforms) {
    for (const ifExists of [false, true]) {
      const ctx = createVirtualStateFs({
        platform,
        home,
        initialFiles: { [UNINSTALL_MARK]: '{"uninstalled":true}\n' },
      });
      ctx.deps.uninstallSeen = '';
      let fnCalled = false;
      let absentCalled = false;
      await assert.rejects(
        () => withState([], ctx.deps, () => { fnCalled = true; }, {
          ifExists,
          onAbsent: () => { absentCalled = true; return 'absent'; },
        }),
        (err) => assertStateError(err, 'UNINSTALLED', 7),
      );
      const fmtPath = ctx.pm.join(ctx.stateDir, 'format.json');
      assert.equal(fnCalled, false, `${platform} ifExists=${ifExists}: callback must not run`);
      assert.equal(absentCalled, false, `${platform} ifExists=${ifExists}: onAbsent must not run when dir exists`);
      assert.equal(ctx.hasFile(fmtPath), false, `${platform} ifExists=${ifExists}: format.json must not be created`);
      assert.equal(ctx.writes.length, 0, `${platform} ifExists=${ifExists}: expected zero writes, got ${JSON.stringify(ctx.writes)}`);
    }
  }
});

test('withState with ifExists: true and uninstallSeen triggers onAbsent when stateDir vanishes before readUninstallMark on darwin and win32', async () => {
  const platforms = [
    ...(typeof process.getuid === 'function' ? [['darwin', '/fake-darwin-absent']] : []),
    ['win32', 'C:\\fake-win-absent'],
  ];
  for (const [platform, home] of platforms) {
    let fmtReads = 0;
    let removed = false;
    let ctx;
    ctx = createVirtualStateFs({
      platform,
      home,
      initialFiles: {},
      onEvent: (op, p) => {
        if (op === 'readFile' && p.endsWith('format.json')) {
          fmtReads += 1;
          // 1st read: checkState; 2nd read: in-lock readFormat -> remove stateDir right after
          if (fmtReads === 2 && !removed) {
            removed = true;
            ctx.removeStateDir();
          }
        }
      },
    });
    ctx.deps.uninstallSeen = 'prev-mark';
    let fnCalled = false;
    let absentCalled = false;
    const res = await withState([], ctx.deps, () => {
      fnCalled = true;
      return 'ran';
    }, {
      ifExists: true,
      onAbsent: () => {
        absentCalled = true;
        return 'absent';
      },
    });
    assert.equal(removed, true, `${platform}: removal seam must trigger`);
    assert.equal(res, 'absent', `${platform}: expected onAbsent result`);
    assert.equal(absentCalled, true, `${platform}: onAbsent must be called`);
    assert.equal(fnCalled, false, `${platform}: callback must not run`);
    assert.equal(ctx.hasDir(ctx.stateDir), false, `${platform}: stateDir must not be recreated`);
    assert.equal(ctx.writes.length, 0, `${platform}: expected zero writes`);
  }
});

test('syncCodeVersion does not recreate deleted stateDir before lock or before writeJsonAtomic on darwin and win32', async () => {
  const preLockCases = [
    ['darwin', '/fake-darwin-sync-prelock'],
    ['win32', 'C:\\fake-win-sync-prelock'],
  ];
  for (const [platform, home] of preLockCases) {
    for (const interactive of [false, true]) {
      let removed = false;
      let ctx;
      const oldFmt = { formatVersion: FORMAT_VERSION, stateDirId: crypto.randomUUID(), codeVersion: '0.0.1' };
      ctx = createVirtualStateFs({
        platform,
        home,
        initialFiles: { 'format.json': oldFmt },
        onEvent: (op, p) => {
          if (platform === 'darwin' && op === 'lstat' && p.endsWith('locks') && !removed) {
            removed = true;
            ctx.removeStateDir();
          }
          if (platform === 'win32' && op === 'realpath' && !removed) {
            removed = true;
            ctx.removeStateDir();
          }
        },
      });
      const res = await syncCodeVersion([], oldFmt, ctx.deps, { interactive });
      assert.equal(removed, true, `${platform} interactive=${interactive}: pre-lock seam must trigger`);
      assert.equal(res, false, `${platform} interactive=${interactive}: syncCodeVersion must return false`);
      assert.equal(ctx.hasDir(ctx.stateDir), false, `${platform} interactive=${interactive}: stateDir must not be recreated`);
      assert.equal(ctx.hasDir(ctx.pm.join(ctx.stateDir, 'locks')), false, `${platform} interactive=${interactive}: locks/ must not be recreated`);
      assert.equal(ctx.writes.length, 0, `${platform} interactive=${interactive}: expected zero writes`);
    }
  }

  const inLockCases = [
    ...(typeof process.getuid === 'function' ? [['darwin', '/fake-darwin-sync-inlock']] : []),
    ['win32', 'C:\\fake-win-sync-inlock'],
  ];
  for (const [platform, home] of inLockCases) {
    for (const interactive of [false, true]) {
      let removed = false;
      let ctx;
      const oldFmt = { formatVersion: FORMAT_VERSION, stateDirId: crypto.randomUUID(), codeVersion: '0.0.1' };
      ctx = createVirtualStateFs({
        platform,
        home,
        initialFiles: { 'format.json': oldFmt },
        onEvent: (op, p, flags) => {
          // Remove stateDir right as writeJsonAtomic tries to open the temp file for format.json
          if (op === 'open' && flags === 'wx' && String(p).includes('.format.json.') && !removed) {
            removed = true;
            ctx.removeStateDir();
          }
        },
      });
      const res = await syncCodeVersion([], oldFmt, ctx.deps, { interactive });
      assert.equal(removed, true, `${platform} interactive=${interactive}: in-lock seam must trigger`);
      assert.equal(res, false, `${platform} interactive=${interactive}: syncCodeVersion must return false`);
      assert.equal(ctx.hasDir(ctx.stateDir), false, `${platform} interactive=${interactive}: stateDir must not be recreated`);
    }
  }
});

test('real-FS OS-lock seam: withState and syncCodeVersion guard against uninstall and missing directories', { skip: !OS_LOCK && 'needs an OS lock' }, async () => {
  await withTempRoot(async (_root, home) => {
    const stateDir = path.join(home, STATE_DIR_NAME);
    const fmtPath = path.join(stateDir, 'format.json');

    // 1. withState: uninstall mark changed before format.json creation -> throws UNINSTALLED, writes no format.json
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, UNINSTALL_MARK), '{"uninstalled":true}\n', 'utf8');
    const { deps: d1 } = mkDeps(home, { uninstallSeen: '' });
    let fnCalled = false;
    await assert.rejects(
      () => withState([], d1, () => { fnCalled = true; }),
      (err) => assertStateError(err, 'UNINSTALLED', 7),
    );
    assert.equal(fnCalled, false);
    assert.equal(fs.existsSync(fmtPath), false);

    // 2. syncCodeVersion: stateDir deleted right before writeJsonAtomic -> returns false, does not recreate stateDir
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.mkdirSync(stateDir, { recursive: true });
    const oldFmt = { formatVersion: FORMAT_VERSION, stateDirId: crypto.randomUUID(), codeVersion: '0.0.1' };
    fs.writeFileSync(fmtPath, JSON.stringify(oldFmt) + '\n', 'utf8');
    let removedForSync = false;
    const { deps: d3 } = mkDeps(home, {
      inject: {
        open: async (args, real) => {
          if (!removedForSync && args[1] === 'wx' && String(args[0]).includes('.format.json.')) {
            removedForSync = true;
            fs.rmSync(stateDir, { recursive: true, force: true });
          }
          return real();
        },
      },
    });
    assert.equal(await syncCodeVersion([], oldFmt, d3, { interactive: true }), false);
    assert.equal(removedForSync, true);
    assert.equal(fs.existsSync(stateDir), false);
  });
});

const SCAN_PLATFORMS = [['darwin', '/fake-scan-home'], ['win32', 'C:\\fake-scan-home']];
const uuidFile = (n, ext = '.json') => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}${ext}`;
const makeRec = (name) => ({ formatVersion: FORMAT_VERSION, id: name.slice(0, -5) });
const wrapRec = (r, name, data = makeRec(name)) => (r.keepMissing ? { id: name.slice(0, -5), data } : data);
const flush = async (n = 32) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };
const eachPlatform = async (fn) => { for (const [platform, home] of SCAN_PLATFORMS) await fn(platform, home); };

function makeScanFs({ platform, home, sub, files = {}, names, readdirErr = null, gate = () => false }) {
  const pm = platform === 'win32' ? path.win32 : path.posix;
  const stateDir = pm.join(home, STATE_DIR_NAME);
  const subDir = pm.join(stateDir, sub);
  const formatFile = pm.join(stateDir, 'format.json');
  const reads = [];
  const finished = [];
  const gates = new Map();
  let open = 0;
  let maxOpen = 0;
  const release = (n) => { const r = gates.get(n); if (r) { gates.delete(n); r(); } };
  const releaseAll = () => { for (const r of gates.values()) r(); gates.clear(); };
  const fakeFs = {
    lstat: async (p) => (p === stateDir ? { isDirectory: () => true, isSymbolicLink: () => false } : Promise.reject(errnoError('ENOENT'))),
    readdir: async (p) => {
      if (p !== subDir) throw errnoError('ENOENT');
      if (readdirErr) throw readdirErr;
      return [...(names ?? Object.keys(files))];
    },
    readFile: async (p) => {
      if (p === formatFile) return JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId: 'state-1' });
      const name = pm.basename(p);
      if (p !== pm.join(subDir, name)) throw errnoError('ENOENT');
      reads.push(name);
      maxOpen = Math.max(maxOpen, ++open);
      try {
        if (gate(name)) await new Promise((resolve) => { gates.set(name, resolve); });
        if (!Object.hasOwn(files, name)) throw errnoError('ENOENT');
        const entry = files[name];
        if (entry instanceof Error) throw entry;
        return typeof entry === 'string' ? entry : JSON.stringify(entry);
      } finally {
        open -= 1;
        finished.push(name);
      }
    },
  };
  const { deps } = mkDeps(home, { platform, fs: fakeFs });
  return { deps, stateDir, reads, finished, gates, release, releaseAll, get open() { return open; }, get maxOpen() { return maxOpen; } };
}

const STATE_READERS = [
  { name: 'checkState', sub: 'outbox', keepMissing: false, run: async (c) => (await checkState([], c.deps)).outbox, readNames: (lo, hi) => [lo, hi, 'notes.json'], outNames: (lo, hi) => [lo, hi] },
  { name: 'scanProjectRecords', sub: 'projects', keepMissing: false, run: (c) => scanProjectRecords(c.stateDir, c.deps), readNames: (lo) => [lo, 'notes.json'], outNames: (lo) => [lo, 'notes.json'] },
  { name: 'scanSessionRecords', sub: 'sessions', keepMissing: true, run: (c) => scanSessionRecords(c.stateDir, c.deps), readNames: (lo) => [lo, 'notes.json'], outNames: (lo) => [lo, 'notes.json'] },
  { name: 'scanOutboxRecords', sub: 'outbox', keepMissing: false, run: (c) => scanOutboxRecords(c.stateDir, c.deps), readNames: (lo, hi) => [lo, hi], outNames: (lo, hi) => [lo, hi] },
];

for (const reader of STATE_READERS) {
  test(`${reader.name} reads up to 8 files in parallel once each`, () => eachPlatform(async (platform, home) => {
    const names = Array.from({ length: 20 }, (_, i) => uuidFile(i + 1));
    const files = Object.fromEntries(names.map((n) => [n, makeRec(n)]));
    const ctx = makeScanFs({ platform, home, sub: reader.sub, files, gate: () => true });
    let settled = false;
    const run = reader.run(ctx).finally(() => { settled = true; });
    await flush();
    while (!settled) {
      const next = ctx.gates.keys().next().value;
      assert.ok(next, `${platform}: reader stalled`);
      ctx.release(next);
      await flush();
    }
    const res = await run;
    assert.equal(ctx.open, 0);
    assert.ok(ctx.maxOpen > 1 && ctx.maxOpen <= 8, `${platform}: expected 2..8 concurrent reads, got ${ctx.maxOpen}`);
    assert.deepEqual([...ctx.reads].sort(), names);
    assert.equal(res.length, 20);
  }));

  test(`${reader.name} keeps filename sort order when the first file finishes last`, () => eachPlatform(async (platform, home) => {
    const [f1, f2, f3] = [uuidFile(1), uuidFile(2), uuidFile(3)];
    const files = { [f1]: makeRec(f1), [f2]: makeRec(f2), [f3]: makeRec(f3) };
    const ctx = makeScanFs({ platform, home, sub: reader.sub, files, names: [f3, f1, f2], gate: (n) => n === f1 });
    const run = reader.run(ctx);
    await flush();
    ctx.release(f1);
    assert.deepEqual(await run, [f1, f2, f3].map((n) => wrapRec(reader, n)));
    assert.equal(ctx.finished.at(-1), f1, `${platform}: expected ${f1} to finish last`);
  }));

  test(`${reader.name} throws earlier file error after draining open reads and starting no more`, () => eachPlatform(async (platform, home) => {
    const names = Array.from({ length: 10 }, (_, i) => uuidFile(i + 1));
    const [f1, f2, f3] = names;
    const files = Object.fromEntries(names.map((n) => [n, makeRec(n)]));
    files[f1] = '{bad json';
    files[f2] = errnoError('EACCES');
    const ctx = makeScanFs({ platform, home, sub: reader.sub, files, gate: () => true });
    let settled = false;
    const done = reader.run(ctx).then(() => { settled = true; return null; }, (e) => { settled = true; return e; });
    await flush();
    ctx.release(f2);
    await flush();
    const settledAfterFirst = settled;
    for (const n of names.slice(3, 8)) ctx.release(n);
    await flush();
    ctx.release(f1);
    await flush();
    const settledWhileOpen = settled;
    ctx.releaseAll();
    const err = await done;
    assert.deepEqual(ctx.finished.filter((n) => n === f1 || n === f2), [f2, f1]);
    assert.equal(settledAfterFirst, false, `${platform}: settled before open reads drained`);
    assert.equal(settledWhileOpen, false, `${platform}: settled while ${f3} was still open`);
    assertStateError(err, 'FORMATVERSION', 5);
    assert.equal(ctx.reads.includes(names[8]) || ctx.reads.includes(names[9]), false);
  }));

  test(`${reader.name} handles a file disappearing before read`, () => eachPlatform(async (platform, home) => {
    const [f1, f2, f3] = [uuidFile(1), uuidFile(2), uuidFile(3)];
    const ctx = makeScanFs({ platform, home, sub: reader.sub, files: { [f1]: makeRec(f1), [f3]: makeRec(f3) }, names: [f1, f2, f3] });
    const expected = reader.keepMissing
      ? [wrapRec(reader, f1), wrapRec(reader, f2, null), wrapRec(reader, f3)]
      : [wrapRec(reader, f1), wrapRec(reader, f3)];
    assert.deepEqual(await reader.run(ctx), expected);
  }));

  test(`${reader.name} applies filename rules for reads and results`, () => eachPlatform(async (platform, home) => {
    const lo = uuidFile(1, '.json');
    const hi = 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA.JSON';
    const files = { [lo]: makeRec(lo), [hi]: makeRec(hi), 'notes.json': makeRec('notes.json'), 'readme.txt': 'text' };
    const ctx = makeScanFs({ platform, home, sub: reader.sub, files });
    const res = await reader.run(ctx);
    assert.deepEqual([...ctx.reads].sort(), reader.readNames(lo, hi));
    assert.deepEqual(res, reader.outNames(lo, hi).map((n) => wrapRec(reader, n)));
  }));

  test(`${reader.name} returns empty on missing folder and NOT_WRITABLE on EACCES`, () => eachPlatform(async (platform, home) => {
    const missing = makeScanFs({ platform, home, sub: reader.sub, readdirErr: errnoError('ENOENT') });
    assert.deepEqual(await reader.run(missing), []);
    const denied = makeScanFs({ platform, home, sub: reader.sub, readdirErr: errnoError('EACCES') });
    await assert.rejects(() => reader.run(denied), (err) => assertStateError(err, 'NOT_WRITABLE', 6));
  }));
}

test('checkState rejects damaged uppercase .JSON in projects and sessions while ignoring readme.txt', () => eachPlatform(async (platform, home) => {
  for (const sub of ['projects', 'sessions']) {
    const ok = makeScanFs({ platform, home, sub, files: { 'readme.txt': '{bad json' } });
    await checkState([], ok.deps);
    assert.deepEqual(ok.reads, []);
    const badFile = uuidFile(1, '.JSON');
    const bad = makeScanFs({ platform, home, sub, files: { [badFile]: '{bad json', 'readme.txt': '{bad json' } });
    await assert.rejects(() => checkState([], bad.deps), (err) => assertStateError(err, 'FORMATVERSION', 5));
    assert.deepEqual(bad.reads, [badFile]);
  }
}));

test('checkState checks projects, then outbox, then sessions', () => eachPlatform(async (platform, home) => {
  const pm = platform === 'win32' ? path.win32 : path.posix;
  const stateDir = pm.join(home, STATE_DIR_NAME);
  const listed = [];
  const { deps } = mkDeps(home, {
    platform,
    fs: {
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      readFile: async (p) => (p === pm.join(stateDir, 'format.json')
        ? JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId: 'state-1' })
        : Promise.reject(errnoError('ENOENT'))),
      readdir: async (p) => { listed.push(pm.basename(p)); return []; },
    },
  });
  await checkState([], deps);
  assert.deepEqual(listed, ['projects', 'outbox', 'sessions']);
}));
