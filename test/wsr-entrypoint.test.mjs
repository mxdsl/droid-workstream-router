import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as wsr from '../workstream-router/bin/wsr.mjs';

const IS_WIN = process.platform === 'win32';
const BIN_DIR = fileURLToPath(new URL('../workstream-router/bin', import.meta.url));
const WSR_PATH = path.join(BIN_DIR, 'wsr.mjs');
const WSR_URL = pathToFileURL(WSR_PATH).href;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-entrypoint-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runNode(args) {
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('subprocess: invoking wsr.mjs via symlinked directory executes CLI for invalid subcommand and --help', () => {
  withTempDir((tmp) => {
    const linkDir = path.join(tmp, 'bin-link');
    fs.symlinkSync(BIN_DIR, linkDir, IS_WIN ? 'junction' : 'dir');
    const linkedWsr = path.join(linkDir, 'wsr.mjs');

    const badCmd = runNode([linkedWsr, 'nonexistent-subcommand']);
    assert.equal(badCmd.status, wsr.EXIT.USAGE, `stdout=${badCmd.stdout}\nstderr=${badCmd.stderr}`);
    assert.match(badCmd.stderr, /usage:/i);

    const helpCmd = runNode([linkedWsr, '--help']);
    assert.equal(helpCmd.status, wsr.EXIT.USAGE, `stdout=${helpCmd.stdout}\nstderr=${helpCmd.stderr}`);
    assert.ok((helpCmd.stdout + helpCmd.stderr).trim().length > 0, 'expected non-empty output for --help');
    assert.match(helpCmd.stderr, /--help/);
  });
});

test('subprocess: invoking wsr.mjs via file symlink executes CLI for invalid subcommand and --help', (t) => {
  withTempDir((tmp) => {
    const linkFile = path.join(tmp, 'wsr-link.mjs');
    try {
      fs.symlinkSync(WSR_PATH, linkFile, 'file');
    } catch (err) {
      if (IS_WIN && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip('Windows file symlinks require elevated privilege');
        return;
      }
      throw err;
    }

    const badCmd = runNode([linkFile, 'nonexistent-subcommand']);
    assert.equal(badCmd.status, wsr.EXIT.USAGE, `stdout=${badCmd.stdout}\nstderr=${badCmd.stderr}`);
    assert.match(badCmd.stderr, /usage:/i);

    const helpCmd = runNode([linkFile, '--help']);
    assert.equal(helpCmd.status, wsr.EXIT.USAGE, `stdout=${helpCmd.stdout}\nstderr=${helpCmd.stderr}`);
    assert.ok((helpCmd.stdout + helpCmd.stderr).trim().length > 0, 'expected non-empty output for --help');
    assert.match(helpCmd.stderr, /--help/);
  });
});

test('subprocess: importing wsr.mjs as a module does not invoke runCli', () => {
  const res = runNode(['-e', `import(${JSON.stringify(WSR_URL)}).then((m) => { if (typeof m.runCli !== 'function') process.exit(9); })`]);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, '');
});

test('isCliEntrypoint: returns false for empty or missing argv1 (node -e / REPL)', () => {
  assert.equal(typeof wsr.isCliEntrypoint, 'function');
  assert.equal(wsr.isCliEntrypoint('', WSR_URL), false);
  assert.equal(wsr.isCliEntrypoint(undefined, WSR_URL), false);
  assert.equal(wsr.isCliEntrypoint(null, WSR_URL), false);
});

test('isCliEntrypoint: returns true on exact URL match without calling realpath', () => {
  let called = false;
  const realpath = () => { called = true; return ''; };
  assert.equal(wsr.isCliEntrypoint(WSR_PATH, WSR_URL, { realpath }), true);
  assert.equal(called, false);
});

test('isCliEntrypoint: resolves macOS symlinks via realpathSync.native', () => {
  const map = new Map([
    ['/usr/local/bin/wsr', '/Users/dev/plugins/workstream-router/bin/wsr.mjs'],
    ['/Users/dev/plugins/workstream-router/bin/wsr.mjs', '/Users/dev/plugins/workstream-router/bin/wsr.mjs'],
  ]);
  const calls = [];
  const realpath = Object.assign(
    () => { throw new Error('fallback should not be called when native succeeds'); },
    { native: (p) => { calls.push(p); return map.get(p); } },
  );
  const ok = wsr.isCliEntrypoint(
    '/usr/local/bin/wsr',
    'file:///Users/dev/plugins/workstream-router/bin/wsr.mjs',
    {
      platform: 'darwin',
      realpath,
      pathToFileURL: (p) => ({ href: `file://${p}` }),
      fileURLToPath: (u) => u.replace(/^file:\/\//, ''),
    },
  );
  assert.equal(ok, true);
  assert.deepEqual(calls, ['/usr/local/bin/wsr', '/Users/dev/plugins/workstream-router/bin/wsr.mjs']);
});

test('isCliEntrypoint: falls back to realpath when realpath.native throws', () => {
  const map = new Map([
    ['/tmp/wsr-link.mjs', '/opt/workstream-router/bin/wsr.mjs'],
    ['/opt/workstream-router/bin/wsr.mjs', '/opt/workstream-router/bin/wsr.mjs'],
  ]);
  let nativeCalls = 0;
  let fallbackCalls = 0;
  const realpath = Object.assign(
    (p) => { fallbackCalls += 1; return map.get(p); },
    { native: () => { nativeCalls += 1; throw Object.assign(new Error('native failed'), { code: 'UNKNOWN' }); } },
  );
  const ok = wsr.isCliEntrypoint(
    '/tmp/wsr-link.mjs',
    'file:///opt/workstream-router/bin/wsr.mjs',
    {
      platform: 'darwin',
      realpath,
      pathToFileURL: (p) => ({ href: `file://${p}` }),
      fileURLToPath: (u) => u.replace(/^file:\/\//, ''),
    },
  );
  assert.equal(ok, true);
  assert.equal(nativeCalls, 2);
  assert.equal(fallbackCalls, 2);
});

test('isCliEntrypoint: compares Windows paths case-insensitively (drive letter and directory casing)', () => {
  const realpath = Object.assign(
    (p) => p,
    { native: (p) => p },
  );
  const deps = {
    platform: 'win32',
    realpath,
    pathToFileURL: (p) => ({ href: `file:///${p.replace(/\\/g, '/')}` }),
    fileURLToPath: (u) => u.replace(/^file:\/\/\//, '').replace(/\//g, '\\'),
  };
  assert.equal(
    wsr.isCliEntrypoint(
      'c:\\users\\alice\\workstream-router\\bin\\wsr.mjs',
      'file:///C:/Users/Alice/workstream-router/bin/wsr.mjs',
      deps,
    ),
    true,
  );
  assert.equal(
    wsr.isCliEntrypoint(
      '/Users/alice/workstream-router/bin/wsr.mjs',
      'file:///Users/Alice/workstream-router/bin/wsr.mjs',
      {
        platform: 'darwin',
        realpath,
        pathToFileURL: (p) => ({ href: `file://${p}` }),
        fileURLToPath: (u) => u.replace(/^file:\/\//, ''),
      },
    ),
    false,
  );
});

test('isCliEntrypoint: resolves Windows 8.3 short paths via realpath.native', () => {
  const map = new Map([
    ['C:\\PROGRA~1\\WORKST~1\\bin\\wsr.mjs', 'C:\\Program Files\\workstream-router\\bin\\wsr.mjs'],
    ['C:\\Program Files\\workstream-router\\bin\\wsr.mjs', 'c:\\program files\\workstream-router\\bin\\wsr.mjs'],
  ]);
  const realpath = Object.assign(
    () => { throw new Error('expected native realpath'); },
    { native: (p) => map.get(p) },
  );
  const ok = wsr.isCliEntrypoint(
    'C:\\PROGRA~1\\WORKST~1\\bin\\wsr.mjs',
    'file:///C:/Program%20Files/workstream-router/bin/wsr.mjs',
    {
      platform: 'win32',
      realpath,
      pathToFileURL: (p) => ({ href: `file:///${p.replace(/\\/g, '/')}` }),
      fileURLToPath: () => 'C:\\Program Files\\workstream-router\\bin\\wsr.mjs',
    },
  );
  assert.equal(ok, true);
});

test('isCliEntrypoint: returns false for module imports and missing argv1 paths without throwing', () => {
  const otherScript = fileURLToPath(new URL('./hook.test.mjs', import.meta.url));
  assert.equal(wsr.isCliEntrypoint(otherScript, WSR_URL), false);

  const missingPath = path.join(os.tmpdir(), 'wsr-does-not-exist-999999.mjs');
  assert.equal(wsr.isCliEntrypoint(missingPath, WSR_URL), false);
});
