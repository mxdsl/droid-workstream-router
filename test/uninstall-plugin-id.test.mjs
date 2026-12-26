import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { installedRouter } from '../test-helpers/installed-plugin.mjs';
import { writeJson } from '../test-helpers/json-files.mjs';
import { exists, makeEnv, withTempHome } from '../test-helpers/state-harness.mjs';
import '../test-helpers/skip-disk-sync.mjs';

const uninstallArgs = (marketplace) => [
  'plugin', 'uninstall', `workstream-router@${marketplace}`, '--scope', 'user',
];
const github = (ref) => ({ source: 'github', repo: 'example-org/example-router', ...(ref ? { ref } : {}) });

const run = async (home, argv, options) => {
  const e = makeEnv(home, { withFakeDroid: true, ...options });
  const code = await runCli(argv, e.deps);
  return { ...e, code, uninstalls: e.execFileCalls.filter((c) => c.args[0] === 'plugin') };
};
const markOf = (e) => path.join(e.stateDir, 'uninstalled.json');

for (const [label, installed] of [
  ['the default branch', { source: github() }],
  ['the release branch', { marketplace: 'droid-workstream-router@release', source: github('release') }],
  ['a marketplace with another name', { marketplace: 'team-tools', source: github() }],
  ['a source that is not on GitHub', { marketplace: 'local-copy', source: { source: 'local' } }],
]) {
  test(`uninstall removes the plugin id installed from ${label}`, async () => {
    await withTempHome('wsr-uninstall-id-', async (ws) => {
      const updateCheck = installedRouter(ws.home, installed);
      const marketplace = installed.marketplace ?? 'droid-workstream-router';

      const dry = await run(ws.home, ['uninstall', '--dry'], { updateCheck });
      assert.equal(dry.code, EXIT.OK, JSON.stringify(dry.err));
      assert.ok(dry.out.includes(`dry: would run droid ${uninstallArgs(marketplace).join(' ')}`), dry.out.join('\n'));
      assert.deepEqual(dry.uninstalls, []);

      const real = await run(ws.home, ['uninstall'], { updateCheck, env: { WSR_UPDATE_CHECK: 'off' } });
      assert.equal(real.code, EXIT.OK, JSON.stringify(real.err));
      assert.deepEqual(real.uninstalls.map((c) => c.args), [uninstallArgs(marketplace)]);
      assert.equal(exists(markOf(real)), true);
    });
  });
}

const cacheRoot = (home, marketplaceFolder, commit = '0123456789ab') => ({
  pluginRoot: path.join(home, '.' + 'factory', 'plugins', 'cache', marketplaceFolder, 'workstream-router-0123456789ab', commit),
});

for (const [label, prepare] of [
  ['the router does not run from the plugin cache', async (home) => {
    installedRouter(home);
    return { pluginRoot: path.join(home, 'checkout', 'workstream-router') };
  }],
  ['there is no updateCheck dependency', async (home) => {
    installedRouter(home);
    return null;
  }],
  ['no marketplace record matches', async (home) => {
    installedRouter(home);
    return cacheRoot(home, 'unknown-0123456789ab');
  }],
  ['two marketplace records match', async (home) => {
    const updateCheck = installedRouter(home);
    await writeJson(path.join(home, '.' + 'factory', 'plugins', 'known_marketplaces', 'second.json'), {
      name: 'droid-workstream-router', entry: { source: { source: 'local' } },
    });
    return updateCheck;
  }],
  ['the marketplace folder starts like an option', async (home) => {
    installedRouter(home, { marketplace: '--all' });
    return cacheRoot(home, '--all-0123456789ab');
  }],
]) {
  test(`uninstall changes nothing when ${label}`, async () => {
    await withTempHome('wsr-uninstall-unknown-', async (ws) => {
      const updateCheck = await prepare(ws.home);
      for (const argv of [['uninstall'], ['uninstall', '--dry']]) {
        const e = await run(ws.home, argv, { updateCheck });
        assert.equal(e.code, EXIT.FAIL, JSON.stringify({ out: e.out, err: e.err }));
        assert.deepEqual(e.out, []);
        assert.deepEqual(e.err, [
          'uninstall: cannot tell which marketplace this router was installed from; '
          + 'run droid plugin list, then droid plugin uninstall <plugin id> --scope user',
        ]);
        assert.deepEqual(e.uninstalls, []);
        assert.equal(exists(markOf(e)), false);
      }
    });
  });
}
