#!/usr/bin/env node
// Releases the current main commit. `node scripts/release.mjs` is a dry run; `--publish` creates the
// annotated tag v<version> and moves the release branch. See "Releases" in README.md.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_MANIFEST = 'workstream-router/.factory-plugin/plugin.json';
const MARKETPLACE_MANIFEST = '.factory-plugin/marketplace.json';
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export const repoFromUrl = (url) => /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;

export function changelogHasSection(text, version) {
  const lines = text.split('\n').map((line) => line.trimEnd());
  const start = lines.indexOf(`## v${version}`);
  if (start < 0) return false;
  const end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  return lines.slice(start + 1, end < 0 ? lines.length : end).some((line) => line !== '');
}

export const latestMainRun = (runs, sha) => runs
  .filter((r) => r.head_sha === sha && r.event === 'push' && r.head_branch === 'main')
  .sort((a, b) => b.run_number - a.run_number)[0];

export function ciGateProblem(run, jobs) {
  if (!run) return 'there is no CI run for the push of this commit to main';
  const gate = jobs.find((job) => job.name === 'ci-gate');
  if (!gate) return `CI run ${run.id} has no ci-gate job yet`;
  if (gate.status === 'completed' && gate.conclusion === 'success') return null;
  return `ci-gate of CI run ${run.id} is ${gate.conclusion ?? gate.status}, not success`;
}

// Every reason not to release; an empty list means the release may go ahead.
export function refusals({ dirty, head, main, version, otherVersion, tags, changelog, gateProblem, releaseDiverged }) {
  const out = [];
  if (dirty) out.push('the working tree is not clean');
  if (head !== main) out.push(`HEAD ${head} is not origin/main ${main}`);
  if (!SEMVER_RE.test(version ?? '')) {
    out.push(`plugin.json version "${version}" is not MAJOR.MINOR.PATCH`);
  } else {
    if (otherVersion !== undefined && otherVersion !== version) {
      out.push(`marketplace.json says version ${otherVersion}, plugin.json says ${version}`);
    }
    const blocking = tags.map((tag) => tag.slice(1))
      .filter((v) => SEMVER_RE.test(v) && compareVersions(v, version) >= 0)
      .sort(compareVersions).pop();
    if (blocking) out.push(`version ${version} is not higher than the existing tag v${blocking}`);
    if (!changelogHasSection(changelog, version)) out.push(`CHANGELOG.md has no filled "## v${version}" section`);
  }
  if (gateProblem) out.push(gateProblem);
  if (releaseDiverged) out.push('origin/release is not an ancestor of HEAD');
  return out;
}

function spawn(file, args, options) {
  const res = spawnSync(file, args, { ...options, encoding: 'utf8', windowsHide: true });
  if (res.error) throw res.error;
  return res;
}

export function release({ cwd, publish, run = spawn, log = console.log }) {
  const exec = (file, args, okStatuses = [0]) => {
    const res = run(file, args, { cwd });
    if (!okStatuses.includes(res.status)) throw new Error(`${file} ${args.join(' ')} failed: ${res.stderr.trim()}`);
    return res;
  };
  const git = (...args) => exec('git', args).stdout.trim();
  const gh = (route) => JSON.parse(exec('gh', ['api', route]).stdout);

  const repo = repoFromUrl(git('remote', 'get-url', '--push', 'origin'));
  if (!repo) throw new Error('the push URL of origin is not a GitHub repository');
  if (repoFromUrl(git('remote', 'get-url', 'origin')) !== repo) throw new Error('origin fetches from and pushes to different repositories');
  git('fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main');
  const head = git('rev-parse', 'HEAD');
  const manifest = (file) => JSON.parse(git('show', `${head}:${file}`));
  const { version } = manifest(PLUGIN_MANIFEST);
  const marketplace = manifest(MARKETPLACE_MANIFEST);

  const remoteTags = git('ls-remote', '--tags', 'origin', 'refs/tags/v*').split('\n')
    .map((line) => line.split('refs/tags/')[1]?.replace('^{}', ''));
  const tags = [...remoteTags, ...git('tag', '--list', 'v*').split('\n')].filter(Boolean);

  let releaseDiverged = false;
  if (git('ls-remote', 'origin', 'refs/heads/release')) {
    git('fetch', '--no-tags', 'origin', '+refs/heads/release:refs/remotes/origin/release');
    const args = ['merge-base', '--is-ancestor', 'refs/remotes/origin/release', head];
    releaseDiverged = exec('git', args, [0, 1]).status === 1;
  }

  const query = `event=push&branch=main&head_sha=${head}&per_page=100`;
  const ciRun = latestMainRun(gh(`repos/${repo}/actions/workflows/ci.yml/runs?${query}`).workflow_runs, head);
  const jobs = ciRun ? gh(`repos/${repo}/actions/runs/${ciRun.id}/jobs?filter=latest&per_page=100`).jobs : [];

  const problems = refusals({
    dirty: git('status', '--porcelain') !== '',
    head,
    main: git('rev-parse', 'refs/remotes/origin/main'),
    version,
    otherVersion: marketplace.version ?? marketplace.plugins?.[0]?.version,
    tags,
    changelog: git('show', `${head}:CHANGELOG.md`),
    gateProblem: ciGateProblem(ciRun, jobs),
    releaseDiverged,
  });
  if (problems.length) {
    log(`Refusing to release ${head}:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    return 1;
  }

  const tag = `v${version}`;
  const plan = `annotated tag ${tag} and branch release at ${head} on ${repo}`;
  if (!publish) {
    log(`Dry run: would push ${plan}. Run again with --publish to do it.`);
    return 0;
  }
  git('tag', '--annotate', '--message', `Release ${tag}`, tag, head);
  try {
    git('push', '--atomic', 'origin', `refs/tags/${tag}:refs/tags/${tag}`, `${head}:refs/heads/release`);
  } catch (err) {
    git('tag', '--delete', tag);
    throw err;
  }
  log(`Pushed ${plan}.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.some((a) => a !== '--publish')) throw new Error('usage: node scripts/release.mjs [--publish]');
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    process.exitCode = release({ cwd, publish: args.includes('--publish') });
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
