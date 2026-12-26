import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import { test } from 'node:test';

const workflowsDir = new URL('../.github/workflows/', import.meta.url);
const ci = (await fsp.readFile(new URL('ci.yml', workflowsDir), 'utf8')).replaceAll('\r\n', '\n');
const [header, body] = ci.split('\njobs:\n');
// Job id -> the text of its block; comments are dropped so that they cannot satisfy an assertion.
const jobs = Object.fromEntries(body.replace(/^\s*#.*\n/gm, '').split(/^(?=  [\w-]+:\n)/m)
  .filter((block) => block.trim())
  .map((block) => [/^  ([\w-]+):/.exec(block)[1], block]));

test('ci.yml is the only workflow and needs no secret or privileged trigger', async () => {
  assert.deepEqual(await fsp.readdir(workflowsDir), ['ci.yml']);
  assert.doesNotMatch(ci, /pull_request_target|workflow_run|secrets\.|self-hosted|write-all|: write\b/);
  assert.match(header, /\non:\n  pull_request:\n  push:\n    branches: \[main\]\n/);
  assert.match(header, /\npermissions:\n  contents: read\n/);
  assert.doesNotMatch(body, /permissions|continue-on-error/);
});

test('every push to main keeps its run and only superseded pull request runs are cancelled', () => {
  assert.match(header, /group: [^\n]*github\.event_name == 'push' && github\.sha \|\| github\.event\.pull_request\.number/);
  assert.match(header, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
});

test('actions are pinned to commit SHAs and checkouts keep no credentials', () => {
  const uses = [...ci.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 4);
  for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/);
  const checkouts = uses.filter((u) => u.startsWith('actions/checkout@')).length;
  assert.equal(ci.match(/persist-credentials: false/g)?.length, checkouts);
});

test('tests run on GitHub-hosted macOS, Windows and four Ubuntu shards', () => {
  assert.match(jobs.test, /runs-on: \$\{\{ matrix\.os \}\}/);
  assert.match(jobs.test, /os: \[macos-latest, windows-latest\]/);
  assert.match(jobs.test, /node-version: 18\n/);
  assert.match(jobs.test, /- run: node --test\n/);
  assert.match(jobs['test-ubuntu'], /runs-on: ubuntu-latest\n/);
  assert.match(jobs['test-ubuntu'], /shard: \[1, 2, 3, 4\]/);
  assert.match(jobs['test-ubuntu'], /node-version: '20\.8\.0'/);
  assert.match(jobs['test-ubuntu'], /- run: node --test --test-shard=\$\{\{ matrix\.shard \}\}\/4\n/);
});

test('ci-gate comes last, always runs, needs every other job and accepts only success', () => {
  const ids = Object.keys(jobs);
  assert.equal(ids.at(-1), 'ci-gate');
  const gate = jobs['ci-gate'];
  assert.match(gate, /name: ci-gate\n/);
  assert.match(gate, /\n    if: always\(\)\n/);
  const needs = /needs: \[([^\]]*)\]/.exec(gate)[1].split(',').map((s) => s.trim());
  assert.deepEqual(needs.sort(), ids.slice(0, -1).sort());
  assert.match(gate, /RESULTS: \$\{\{ join\(needs\.\*\.result, ' '\) \}\}/);
  assert.match(gate, /\[ "\$result" = success \] \|\| exit 1/);
});
