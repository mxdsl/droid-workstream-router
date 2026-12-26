import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('SKILL.md contains no internal exitOf() helper reference', async () => {
  const skill = await fsp.readFile(
    path.join(REPO_ROOT, 'workstream-router', 'skills', 'workstream-router', 'SKILL.md'),
    'utf8',
  );
  assert.equal(skill.includes('exitOf('), false, 'SKILL.md must not reference internal helper exitOf(');
});

test('every exit-7 code documented in README.md appears in SKILL.md Exit codes line and in bin/*.mjs', async () => {
  const readme = await fsp.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const skill = await fsp.readFile(
    path.join(REPO_ROOT, 'workstream-router', 'skills', 'workstream-router', 'SKILL.md'),
    'utf8',
  );

  const exitSectionStart = readme.indexOf('## Exit codes');
  assert.notEqual(exitSectionStart, -1, 'README.md must contain ## Exit codes');
  const exitSection = readme.slice(exitSectionStart);
  const row7 = exitSection.split(/\r?\n/).find((l) => /^\|\s*7\s*\|/.test(l.trim()));
  assert.ok(row7, 'README.md Exit codes table must contain a | 7 | row');

  const tokens = [...row7.matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((m) => m[1]);
  assert.ok(tokens.length > 0, 'README.md | 7 | row must list backticked exit-7 tokens');

  const skillExitLine = skill.split(/\r?\n/).find((l) => /^Exit codes:/i.test(l.trim())) ?? '';
  assert.ok(skillExitLine, 'SKILL.md must contain an Exit codes: line');

  const binDir = path.join(REPO_ROOT, 'workstream-router', 'bin');
  const binFiles = (await fsp.readdir(binDir)).filter((f) => f.endsWith('.mjs'));
  const binSources = await Promise.all(
    binFiles.map((f) => fsp.readFile(path.join(binDir, f), 'utf8')),
  );
  const combinedBin = binSources.join('\n');

  for (const token of tokens) {
    assert.equal(
      skillExitLine.includes(token),
      true,
      `SKILL.md Exit codes line is missing exit-7 token ${token}`,
    );
    assert.equal(
      combinedBin.includes(token),
      true,
      `workstream-router/bin/*.mjs does not contain exit-7 token ${token}`,
    );
  }
});

test('README keeps its install path, its main sections and the upgrade notes from 1.0.0', async () => {
  const readme = (await fsp.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8')).replaceAll('\r\n', '\n');
  for (const text of [
    "droid plugin marketplace add 'mxdsl/droid-workstream-router#release'",
    'droid plugin install workstream-router@droid-workstream-router@release --scope user',
    '\n## Install\n', '\n## Update notices\n', '\n## Starter catalog\n', '\n## Upgrading from 1.0.0\n', '\n## License\n',
  ]) assert.ok(readme.includes(text), `README.md is missing: ${text.trim()}`);
  const upgrading = readme.split('\n## Upgrading from 1.0.0\n')[1].split('\n## ')[0];
  for (const anchor of [
    'wsr send <target> --file <path>', 'broadcast', '/ws-handoff', 'hook.mjs', 'FACTORY_API_KEY',
    '~/.droid-workstream-router', 'restart', 'droid plugin uninstall', '--template custom --text-file',
  ]) assert.ok(upgrading.includes(anchor), `README.md "Upgrading from 1.0.0" is missing: ${anchor}`);
});

test('the plugin manifests name the public author, owner and license', async () => {
  const read = async (rel) => JSON.parse(await fsp.readFile(path.join(REPO_ROOT, rel), 'utf8'));
  const plugin = await read('workstream-router/.factory-plugin/plugin.json');
  const marketplace = await read('.factory-plugin/marketplace.json');
  assert.deepEqual([plugin.author, plugin.license, marketplace.owner], [{ name: 'mxdsl' }, 'MIT', { name: 'mxdsl' }]);
});
