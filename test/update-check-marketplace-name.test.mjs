import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../workstream-router/bin/wsr.mjs';
import { CODE_VERSION, STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';

const T0 = Date.parse('2026-07-01T12:00:00.000Z');
const SHA = 'a'.repeat(40);

async function makeFixture(marketplace) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'wsr-n1-'));
  const stateDir = path.join(home, STATE_DIR_NAME);
  const kmDir = path.join(home, '.factory', 'plugins', 'known_marketplaces');
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(kmDir, { recursive: true });
  await fs.writeFile(
    path.join(kmDir, 'mp.json'),
    JSON.stringify({
      name: marketplace,
      entry: { source: { source: 'github', repo: 'example-org/example-repo', ref: 'release' } },
    }),
  );
  const pluginRoot = path.join(home, '.factory', 'plugins', 'cache', `${marketplace}-0123456789ab`, 'workstream-router', '0123456789ab');
  const events = [];
  const deps = {
    env: {},
    now: () => new Date(T0),
    os: { userInfo: () => ({ homedir: home }), homedir: () => home },
    out: () => {},
    err: (s) => events.push(`err:${s}`),
    fetch: () => { throw new Error('unexpected fetch'); },
    execFile: async () => {
      events.push('git');
      return { stdout: `${SHA}\trefs/heads/release\n${SHA}\trefs/tags/v99.0.0\n` };
    },
    updateCheck: {
      version: CODE_VERSION,
      pluginRoot,
      spawn: () => {
        events.push('spawn');
        return {};
      },
    },
  };
  return { home, stateDir, deps, events };
}

for (const badName of ['-leading-dash', '@leading-at']) {
  test(`N1: rejects marketplace name starting with ${badName[0]}`, async () => {
    const { home, stateDir, deps, events } = await makeFixture(badName);
    try {
      const code = await runCli(['status'], deps);
      assert.equal(code, 0);
      const childCode = await runCli(['update-check'], deps);
      assert.equal(childCode, 0);
      assert.deepEqual(events, []);
      const files = await fs.readdir(stateDir);
      assert.equal(files.some((f) => f.startsWith('update-check.')), false);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
}

test('N1: accepts normal marketplace name and allows - or @ after first char', async () => {
  const { home, deps, events } = await makeFixture('droid-workstream@router');
  try {
    const code = await runCli(['status'], deps);
    assert.equal(code, 0);
    assert.deepEqual(events, ['spawn']);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
