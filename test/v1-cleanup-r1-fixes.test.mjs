import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../workstream-router/bin/wsr.mjs';
import { runUpdateCheck } from '../workstream-router/bin/update-check.mjs';
import { FORMAT_VERSION } from '../workstream-router/bin/state.mjs';
import { withTempHome } from '../test-helpers/state-harness.mjs';

const TARGET_ID = ['11111111', '1111', '4111', '8111', '111111111111'].join('-');
const EVENT_ID = ['22222222', '2222', '4222', '8222', '222222222222'].join('-');
const NOW_ISO = '2026-12-21T12:00:00.000Z';

function baseDeps(ws, extra = {}) {
  const out = [];
  const err = [];
  return {
    out,
    err,
    deps: {
      os: { userInfo: () => ({ homedir: ws.home }), homedir: () => ws.home },
      fs,
      platform: process.platform,
      env: { FACTORY_API_KEY: 'test-key', WSR_UPDATE_CHECK: 'off' },
      now: () => new Date(NOW_ISO),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 429 }),
      ...extra,
    },
  };
}

async function seedFormat(stateDir, version = FORMAT_VERSION) {
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(
    path.join(stateDir, 'format.json'),
    JSON.stringify({ formatVersion: version, stateDirId: 'state-test-id' }),
    'utf8',
  );
}

test('A01: send strips UTF-8 BOM cleanly and rejects non-UTF-8 files without deleting source', async () => {
  await withTempHome('r1-fix-', async (ws) => {
    await seedFormat(ws.stateDir);
    const msgsDir = path.join(ws.stateDir, 'messages');
    await fs.mkdir(msgsDir, { recursive: true });

    const utf8BomFile = path.join(msgsDir, 'utf8-bom.txt');
    await fs.writeFile(utf8BomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('caf\u00e9', 'utf8')]));

    const sentTexts = [];
    const env1 = baseDeps(ws, {
      fetch: async (_url, init) => {
        if (init?.method === 'POST') sentTexts.push(JSON.parse(init.body).text ?? JSON.parse(init.body).message ?? String(init.body));
        return new Response(JSON.stringify({ ok: false }), { status: 429 });
      },
    });
    const code1 = await runCli(['send', TARGET_ID, '--file', utf8BomFile], env1.deps);
    assert.equal(code1, 3, env1.err.join('\n'));
    assert.equal(sentTexts.length, 1);
    assert.match(sentTexts[0], /café/);
    assert.equal(sentTexts[0].includes('\ufeff'), false);
    await assert.rejects(() => fs.access(utf8BomFile), { code: 'ENOENT' });

    const nulFile = path.join(msgsDir, 'raw-nul.txt');
    await fs.writeFile(nulFile, Buffer.from('a\u0000b', 'utf8'));
    const env3 = baseDeps(ws);
    const code3 = await runCli(['send', TARGET_ID, '--file', nulFile], env3.deps);
    assert.equal(code3, 2);
    assert.equal((await fs.readFile(nulFile)).equals(Buffer.from('a\u0000b', 'utf8')), true);

    const badUtf8File = path.join(msgsDir, 'bad-utf8.txt');
    await fs.writeFile(badUtf8File, Buffer.from([0xff, 0xfe, 0x61]));
    const env4 = baseDeps(ws);
    const code4 = await runCli(['send', TARGET_ID, '--file', badUtf8File], env4.deps);
    assert.equal(code4, 2);
    assert.equal((await fs.readFile(badUtf8File)).equals(Buffer.from([0xff, 0xfe, 0x61])), true);
  });
});

test('A02: README documents FAILED(LEGACY_ENTRY) for legacy outbox entries', async () => {
  const readme = await fs.readFile(path.resolve('README.md'), 'utf8');
  assert.match(readme, /FAILED\(LEGACY_ENTRY\)/);
});

test('A03: sweepMessages skips sweep when realpath(keepFile) fails transiently', async () => {
  await withTempHome('r1-fix-', async (ws) => {
    await seedFormat(ws.stateDir);
    const msgsDir = path.join(ws.stateDir, 'messages');
    await fs.mkdir(msgsDir, { recursive: true });
    const record = path.join(msgsDir, 'record.txt');
    await fs.writeFile(record, 'hello', 'utf8');
    const oldTime = new Date(Date.parse(NOW_ISO) - 8 * 24 * 60 * 60 * 1000);
    await fs.utimes(record, oldTime, oldTime);

    let threwOnce = false;
    const wrappedFs = {
      ...fs,
      realpath: async (p) => {
        if (!threwOnce && path.basename(String(p)) === 'record.txt') {
          threwOnce = true;
          const e = new Error('busy');
          e.code = 'EBUSY';
          throw e;
        }
        return fs.realpath(p);
      },
    };
    const env = baseDeps(ws, { fs: wrappedFs });
    await runCli(['send', TARGET_ID, '--file', record], {
      ...env.deps,
      fetch: async () => new Response(JSON.stringify({ ok: false }), { status: 403 }),
    });
    assert.equal(threwOnce, true);
    assert.equal(await fs.readFile(record, 'utf8'), 'hello');
  });
});

test('A04: invalid format markers exit 5 before input file reads', async () => {
  const invalidMarkers = [1, FORMAT_VERSION + 1, '6', 6.5, undefined];
  for (const marker of invalidMarkers) {
    await withTempHome('r1-fix-', async (ws) => {
      await fs.mkdir(ws.stateDir, { recursive: true });
      const data = marker === undefined ? { stateDirId: 'x' } : { formatVersion: marker, stateDirId: 'x' };
      await fs.writeFile(path.join(ws.stateDir, 'format.json'), JSON.stringify(data), 'utf8');

      let readInput = false;
      const wrappedFs = {
        ...fs,
        readFile: async (p, ...args) => {
          if (String(p).includes('missing.txt')) readInput = true;
          return fs.readFile(p, ...args);
        },
      };
      const env = baseDeps(ws, { fs: wrappedFs });
      const code = await runCli(['send', TARGET_ID, '--file', path.join(ws.stateDir, 'missing.txt'), '--dry', '--json'], env.deps);
      assert.equal(code, 5, `marker=${JSON.stringify(marker)}`);
      assert.equal(readInput, false, `marker=${JSON.stringify(marker)} must not read input`);
    });
  }
});

test('A05: runUpdateCheck and wsr update-check propagate exit 5 on invalid format', async () => {
  const invalidMarkers = [1, FORMAT_VERSION + 1, '6', 6.5, undefined];
  for (const marker of invalidMarkers) {
    await withTempHome('r1-fix-', async (ws) => {
      await fs.mkdir(ws.stateDir, { recursive: true });
      const data = marker === undefined ? { stateDirId: 'x' } : { formatVersion: marker, stateDirId: 'x' };
      await fs.writeFile(path.join(ws.stateDir, 'format.json'), JSON.stringify(data), 'utf8');
      const env = baseDeps(ws);
      assert.equal(await runUpdateCheck([], env.deps), 5, `direct marker=${JSON.stringify(marker)}`);
      assert.equal(await runCli(['update-check'], env.deps), 5, `cli marker=${JSON.stringify(marker)}`);
    });
  }
  await withTempHome('r1-fix-', async (ws) => {
    await fs.mkdir(ws.stateDir, { recursive: true });
    await fs.writeFile(path.join(ws.stateDir, 'format.json'), '{', 'utf8');
    const env = baseDeps(ws);
    assert.equal(await runUpdateCheck([], env.deps), 5, 'direct malformed JSON');
  });
});

test('A06: tick without FACTORY_API_KEY still closes invalid projectId outbox entry as LEGACY_ENTRY', async () => {
  await withTempHome('r1-fix-', async (ws) => {
    await seedFormat(ws.stateDir);
    const outboxDir = path.join(ws.stateDir, 'outbox');
    await fs.mkdir(outboxDir, { recursive: true });
    const evPath = path.join(outboxDir, `${EVENT_ID}.json`);
    await fs.writeFile(evPath, JSON.stringify({
      formatVersion: FORMAT_VERSION,
      eventId: EVENT_ID,
      typ: 'MSG',
      state: 'OPEN',
      endState: null,
      createdAt: NOW_ISO,
      deadlineAt: '2026-12-21T13:00:00.000Z',
      target: { sessionId: TARGET_ID, name: 'target' },
      from: { sessionId: '-', name: 'sender' },
      attempts: [],
      text: 'legacy',
    }), 'utf8');

    let fetched = 0;
    const env = baseDeps(ws, {
      env: { WSR_UPDATE_CHECK: 'off' },
      fetch: async () => { fetched += 1; throw new Error('must not fetch'); },
    });
    const code = await runCli(['tick'], env.deps);
    assert.equal(code, 0);
    assert.equal(fetched, 0);
    const updated = JSON.parse(await fs.readFile(evPath, 'utf8'));
    assert.equal(updated.endState, 'FAILED(LEGACY_ENTRY)');
    assert.equal(updated.reportPending, true);

    const statusEnv = baseDeps(ws);
    const statusCode = await runCli(['status'], statusEnv.deps);
    assert.equal(statusCode, 1);
    assert.match(statusEnv.out.join('\n'), /FAILED\(LEGACY_ENTRY\)/);
    const cleared = JSON.parse(await fs.readFile(evPath, 'utf8'));
    assert.equal(cleared.reportPending, undefined);
  });
});

test('A07: wsr messages preserves fk- and tab paths and exits 6 when API key appears in path', async () => {
  await withTempHome('r1-fix-', async (ws) => {
    const fkHome = path.join(ws.home, 'fk-team');
    await fs.mkdir(fkHome, { recursive: true });
    const env1 = baseDeps({ home: fkHome, stateDir: path.join(fkHome, '.droid-workstream-router') });
    assert.equal(await runCli(['messages', '--dry'], env1.deps), 0);
    assert.equal(env1.out[0], path.join(fkHome, '.droid-workstream-router', 'messages'));

    const env2 = baseDeps({ home: fkHome, stateDir: path.join(fkHome, '.droid-workstream-router') });
    assert.equal(await runCli(['messages', '--dry', '--json'], env2.deps), 0);
    assert.deepEqual(JSON.parse(env2.out[0]), { messagesDir: path.join(fkHome, '.droid-workstream-router', 'messages') });

    const keyHome = path.join(ws.home, 'synthetic-only');
    await fs.mkdir(keyHome, { recursive: true });
    const env3 = baseDeps({ home: keyHome, stateDir: path.join(keyHome, '.droid-workstream-router') }, {
      env: { FACTORY_API_KEY: 'synthetic-only', WSR_UPDATE_CHECK: 'off' },
    });
    assert.equal(await runCli(['messages', '--dry'], env3.deps), 6);
    assert.equal(env3.out.length, 0);
    assert.match(env3.err.join('\n'), /NOT_WRITABLE/);

    const env4 = baseDeps({ home: keyHome, stateDir: path.join(keyHome, '.droid-workstream-router') }, {
      env: { FACTORY_API_KEY: 'synthetic-only', WSR_UPDATE_CHECK: 'off' },
    });
    assert.equal(await runCli(['messages', '--dry', '--json'], env4.deps), 6);
    assert.equal(env4.out.length, 0);

    if (process.platform !== 'win32') {
      const tabHome = path.join(ws.home, 'Local\tName');
      await fs.mkdir(tabHome, { recursive: true });
      const env5 = baseDeps({ home: tabHome, stateDir: path.join(tabHome, '.droid-workstream-router') });
      assert.equal(await runCli(['messages', '--dry'], env5.deps), 0);
      assert.equal(env5.out[0], path.join(tabHome, '.droid-workstream-router', 'messages'));
    } else {
      // Simulate a POSIX home path containing a tab via dry path resolution check
      const tabEnv = baseDeps({ home: '/Users/Local\tName', stateDir: '/Users/Local\tName/.droid-workstream-router' });
      assert.equal(await runCli(['messages', '--dry'], tabEnv.deps), 0);
      assert.equal(tabEnv.out[0].includes('\t'), true);
    }
  });
});
