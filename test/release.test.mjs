import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  changelogHasSection, ciGateProblem, compareVersions, latestMainRun, refusals, release, repoFromUrl,
} from '../scripts/release.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const CHANGELOG = '# Changelog\n\n## Unreleased\n\n## v1.2.0\n\n- a change\n\n## v1.1.0\n\n- older\n';
const READY = {
  dirty: false, head: SHA, main: SHA, version: '1.2.0', otherVersion: undefined,
  tags: ['v1.1.0', 'v0.9.0', 'vnext'], changelog: CHANGELOG, gateProblem: null, releaseDiverged: false,
};

test('versions compare numerically', () => {
  assert.ok(compareVersions('2.10.0', '2.9.9') > 0);
  assert.ok(compareVersions('2.9.9', '3.0.0') < 0);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
});

test('a ready release has no refusals', () => {
  assert.deepEqual(refusals(READY), []);
  assert.deepEqual(refusals({ ...READY, otherVersion: '1.2.0' }), []);
});

test('each unmet condition is refused on its own', () => {
  const cases = [
    [{ dirty: true }, /working tree is not clean/],
    [{ main: OTHER }, /is not origin\/main/],
    [{ version: '1.2' }, /is not MAJOR\.MINOR\.PATCH/],
    [{ version: '01.2.0' }, /is not MAJOR\.MINOR\.PATCH/],
    [{ version: undefined }, /is not MAJOR\.MINOR\.PATCH/],
    [{ tags: ['v1.2.0'] }, /not higher than the existing tag v1\.2\.0/],
    [{ tags: ['v1.10.0', 'v1.3.0'] }, /not higher than the existing tag v1\.10\.0/],
    [{ otherVersion: '1.1.0' }, /marketplace\.json says version 1\.1\.0/],
    [{ changelog: '# Changelog\n\n## v1.1.0\n\n- older\n' }, /no filled "## v1\.2\.0" section/],
    [{ gateProblem: 'ci-gate is red' }, /ci-gate is red/],
    [{ releaseDiverged: true }, /origin\/release is not an ancestor/],
  ];
  for (const [change, expected] of cases) {
    const out = refusals({ ...READY, ...change });
    assert.equal(out.length, 1, `${JSON.stringify(change)} gave ${JSON.stringify(out)}`);
    assert.match(out[0], expected);
  }
});

test('the changelog section needs its own heading and some text', () => {
  assert.equal(changelogHasSection(CHANGELOG.replaceAll('\n', '\r\n'), '1.2.0'), true);
  assert.equal(changelogHasSection('## v1.2.0\n\n## v1.1.0\n\n- older\n', '1.2.0'), false);
  assert.equal(changelogHasSection('## v1.2.01\n\n- x\n', '1.2.0'), false);
});

test('only the latest push run on main of exactly this commit counts', () => {
  const run = (id, over) => ({ id, run_number: id, head_sha: SHA, event: 'push', head_branch: 'main', ...over });
  const runs = [
    run(1), run(2), run(3, { event: 'pull_request' }), run(4, { head_branch: 'topic' }), run(5, { head_sha: OTHER }),
  ];
  assert.equal(latestMainRun(runs, SHA).id, 2);
  assert.equal(latestMainRun([], SHA), undefined);
});

test('ci-gate must exist, be completed and be successful', () => {
  const gate = (status, conclusion) => [{ name: 'ci-gate', status, conclusion }];
  assert.equal(ciGateProblem({ id: 1 }, gate('completed', 'success')), null);
  assert.match(ciGateProblem(undefined, []), /no CI run/);
  assert.match(ciGateProblem({ id: 1 }, [{ name: 'test', status: 'completed', conclusion: 'success' }]), /no ci-gate job/);
  assert.match(ciGateProblem({ id: 1 }, gate('in_progress', null)), /in_progress/);
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    assert.match(ciGateProblem({ id: 1 }, gate('completed', conclusion)), new RegExp(conclusion));
  }
});

test('the repository is read from GitHub remote URLs only', () => {
  assert.equal(repoFromUrl('https://github.com/owner/name.git'), 'owner/name');
  assert.equal(repoFromUrl('git@github.com:owner/name.git'), 'owner/name');
  assert.equal(repoFromUrl('https://github.com/owner/name'), 'owner/name');
  assert.equal(repoFromUrl('/srv/git/name.git'), null);
});

test('real git: dry run changes nothing, publish pushes tag and release together, a failed push leaves no tag', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsr-release-'));
  try {
    const bare = path.join(root, 'origin.git');
    const work = path.join(root, 'work');
    const git = (cwd, ...args) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
      return res.stdout.trim();
    };
    const write = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
      fs.writeFileSync(path.join(work, rel), text);
    };
    git(root, 'init', '--quiet', '--bare', bare);
    git(root, 'init', '--quiet', work);
    for (const [key, value] of [
      ['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false'],
      ['commit.gpgSign', 'false'], ['tag.gpgSign', 'false'],
    ]) git(work, 'config', key, value);
    git(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(work, 'remote', 'add', 'origin', bare);
    write('workstream-router/.factory-plugin/plugin.json', '{ "version": "1.2.0" }\n');
    write('.factory-plugin/marketplace.json', '{ "plugins": [] }\n');
    write('CHANGELOG.md', CHANGELOG);
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'one');
    git(work, 'push', '--quiet', 'origin', 'main');
    const head = git(work, 'rev-parse', 'HEAD');

    const pushUrl = 'https://github.com/example/router.git';
    let fetchUrl = pushUrl, failPush = false;
    const run = (file, args, options) => {
      const ok = (stdout) => ({ status: 0, stdout, stderr: '' });
      if (file === 'gh') {
        const body = args[1].includes('/jobs?')
          ? { jobs: [{ name: 'ci-gate', status: 'completed', conclusion: 'success' }] }
          : { workflow_runs: [{ id: 7, run_number: 7, head_sha: head, event: 'push', head_branch: 'main' }] };
        return ok(JSON.stringify(body));
      }
      if (args[0] === 'remote') return ok(`${args.includes('--push') ? pushUrl : fetchUrl}\n`);
      if (args[0] === 'push' && failPush) return { status: 1, stdout: '', stderr: 'rejected' };
      return spawnSync(file, args, { ...options, encoding: 'utf8' });
    };
    const logs = [];
    const go = (publish) => release({ cwd: work, publish, run, log: (line) => logs.push(line) });
    const remoteRefs = () => git(bare, 'for-each-ref', '--format=%(refname) %(objecttype)').split('\n');

    fetchUrl = 'https://github.com/example/other.git';
    assert.throws(() => go(false), /different repositories/);
    fetchUrl = pushUrl;

    assert.equal(go(false), 0, logs.join('\n'));
    assert.deepEqual(remoteRefs(), ['refs/heads/main commit']);
    assert.equal(git(work, 'tag'), '');

    failPush = true;
    assert.throws(() => go(true), /rejected/);
    assert.equal(git(work, 'tag'), '');

    failPush = false;
    assert.equal(go(true), 0, logs.join('\n'));
    assert.deepEqual(remoteRefs(), ['refs/heads/main commit', 'refs/heads/release commit', 'refs/tags/v1.2.0 tag']);
    assert.equal(git(bare, 'rev-parse', 'refs/heads/release'), head);
    assert.equal(git(bare, 'rev-parse', 'refs/tags/v1.2.0^{commit}'), head);

    assert.equal(go(true), 1);
    assert.match(logs.at(-1), /not higher than the existing tag v1\.2\.0/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
