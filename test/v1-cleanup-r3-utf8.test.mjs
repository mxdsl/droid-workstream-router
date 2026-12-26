import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../workstream-router/bin/wsr.mjs';
import { FORMAT_VERSION } from '../workstream-router/bin/state.mjs';
import { withTempHome } from '../test-helpers/state-harness.mjs';

const TARGET_ID = ['11111111', '1111', '4111', '8111', '111111111111'].join('-');
const NOW_ISO = '2026-12-21T12:00:00.000Z';

async function seedFormat(stateDir) {
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(
    path.join(stateDir, 'format.json'),
    JSON.stringify({ formatVersion: FORMAT_VERSION, stateDirId: 'state-utf8-test' }),
    'utf8',
  );
}

function makeDeps(ws) {
  const out = [];
  const err = [];
  let fetched = 0;
  return {
    out,
    err,
    get fetched() { return fetched; },
    deps: {
      os: { userInfo: () => ({ homedir: ws.home }), homedir: () => ws.home },
      fs,
      platform: process.platform,
      env: { FACTORY_API_KEY: 'test-key', WSR_UPDATE_CHECK: 'off' },
      now: () => new Date(NOW_ISO),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      fetch: async () => { fetched += 1; throw new Error('must not fetch'); },
    },
  };
}

const CASES = [
  ['UTF-16LE BOM', 'utf16le.txt', Buffer.from('\ufeffcaf\u00e9', 'utf16le')],
  ['UTF-16BE BOM', 'utf16be.txt', (() => { const b = Buffer.from('\ufeffcaf\u00e9', 'utf16le'); b.swap16(); return b; })()],
  ['UTF-32LE BOM', 'utf32le.txt', Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x63, 0x00, 0x00, 0x00])],
  ['UTF-32BE BOM', 'utf32be.txt', Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x63])],
  ['invalid UTF-8', 'invalid-utf8.txt', Buffer.from([0xc3, 0x28])],
  ['NUL byte', 'nul.txt', Buffer.from('hello\u0000world', 'utf8')],
];

for (const [label, fileName, bytes] of CASES) {
  test(`UTF-8 only: rejects ${label} with exit 2, keeps file, no outbox entry, no fetch`, async () => {
    await withTempHome('r3-utf8-', async (ws) => {
      await seedFormat(ws.stateDir);
      const msgsDir = path.join(ws.stateDir, 'messages');
      await fs.mkdir(msgsDir, { recursive: true });
      const file = path.join(msgsDir, fileName);
      await fs.writeFile(file, bytes);

      const env = makeDeps(ws);
      const code = await runCli(['send', TARGET_ID, '--file', file], env.deps);

      assert.equal(code, 2, env.err.join('\n'));
      assert.match(env.err.join('\n'), /not UTF-8 text; write it again as UTF-8/);
      assert.equal(env.fetched, 0);
      assert.equal((await fs.readFile(file)).equals(bytes), true);
      const outboxEntries = await fs.readdir(path.join(ws.stateDir, 'outbox')).catch(() => []);
      assert.deepEqual(outboxEntries, []);
    });
  });
}

test('UTF-8 only: handoff file rejects UTF-16LE BOM with exit 2 and keeps file', async () => {
  await withTempHome('r3-utf8-', async (ws) => {
    await seedFormat(ws.stateDir);
    const msgsDir = path.join(ws.stateDir, 'messages');
    await fs.mkdir(msgsDir, { recursive: true });
    const file = path.join(msgsDir, 'handoff-utf16.json');
    const bytes = Buffer.from('\ufeff{}', 'utf16le');
    await fs.writeFile(file, bytes);

    const env = makeDeps(ws);
    const code = await runCli(['handoff', 'new', '--main', '--file', file], env.deps);

    assert.equal(code, 2, env.err.join('\n'));
    assert.match(env.err.join('\n'), /not UTF-8 text; write it again as UTF-8/);
    assert.equal(env.fetched, 0);
    assert.equal((await fs.readFile(file)).equals(bytes), true);
  });
});
