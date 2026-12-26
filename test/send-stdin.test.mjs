import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseHeader } from '../workstream-router/bin/delivery.mjs';
import { EXIT, runCli, stripCheckLine } from '../workstream-router/bin/wsr.mjs';
import {
  CASE_MS, COMP_MAIN, MIN, REPO_ROOT, assertStateInTemp, exists, makeEnv, makeSessionRoutes, msgsPath, readJson, uid,
  withTempHome,
} from '../test-helpers/state-harness.mjs';

const IS_WIN = process.platform === 'win32';
const CHECK_LINE = 'wsr-check: é€漢 \\\\';
const PS_ENCODING = '$OutputEncoding = [Text.UTF8Encoding]::new($false)';
const senderId = uid(1), targetId = uid(2);
const TRICKY = [
  'Grüße "double" \'single\' `whoami` $HOME $(date) ${PATH} %PATH% !! 🚀 €',
  '\\n \\\\ C:\\temp\\new | & ; < > #',
  '',
  'EOF',
  '{"json": "a\\tb"}',
].join('\n');

const routes = () => makeSessionRoutes([
  { id: senderId, title: 'Sender', computerId: COMP_MAIN },
  { id: targetId, title: 'Target', computerId: COMP_MAIN },
]);
const messagePosts = (e, id) => e.calls.filter((c) => c.method === 'POST' && c.path === msgsPath(id));
const textOf = (body) => body.split('\n\n').slice(2).join('\n\n');

// What the shell form for this system pipes in: PowerShell adds the check line and ends lines with CRLF.
const piped = (text) => (IS_WIN ? `${CHECK_LINE}\r\n${text}` : text);

async function run(ws, argv, { stdin, session = senderId, clock, extraRoutes = {} } = {}) {
  const e = makeEnv(ws.home, {
    routes: { ...routes(), ...extraRoutes }, env: { FACTORY_SESSION_ID: session }, readStdin: async () => stdin, clock,
  });
  assertStateInTemp(ws.home, argv, e.deps);
  return { e, code: await runCli(argv, e.deps) };
}

async function onlyOutboxRecord(ws) {
  const dir = path.join(ws.stateDir, 'outbox');
  const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  return readJson(path.join(dir, files[0]));
}

const withoutId = (value, id) => JSON.parse(JSON.stringify(value).replaceAll(id, 'EVENT').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME'));

test('send - gives the same message and outbox record as send --file', { timeout: CASE_MS }, async () => {
  const seen = [];
  for (const way of ['file', 'stdin']) {
    await withTempHome('wsr-stdin-same-', async (ws) => {
      const file = path.join(ws.workDir, 'msg.txt');
      await fsp.writeFile(file, TRICKY, 'utf8');
      const argv = way === 'file' ? ['send', targetId, '--file', file] : ['send', targetId, '-'];
      const { e, code } = await run(ws, argv, { stdin: piped(TRICKY) });
      assert.equal(code, EXIT.PENDING, e.err.join('\n'));
      const posts = messagePosts(e, targetId);
      assert.equal(posts.length, 1);
      const body = posts[0].body.text;
      assert.equal(textOf(body), TRICKY);
      const { eventId } = parseHeader(body.split('\n')[0]);
      seen.push(withoutId({ body, record: await onlyOutboxRecord(ws) }, eventId));
    });
  }
  assert.deepEqual(seen[1], seen[0]);
});

test('a message sent through stdin is confirmed locally without an ACK message', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-stdin-ack-', async (ws) => {
    const sent = await run(ws, ['send', targetId, '-'], { stdin: piped(TRICKY) });
    const body = messagePosts(sent.e, targetId)[0].body.text;
    const got = await run(ws, ['receive', body], { session: targetId });
    assert.equal(got.code, EXIT.OK, got.e.err.join('\n'));
    assert.equal(got.e.calls.filter((c) => c.method === 'POST').length, 0);
    assert.equal((await onlyOutboxRecord(ws)).endState, 'CONFIRMED');
  });
});

test('a message sent through stdin that did not go out is retried with the same event id', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-stdin-retry-', async (ws) => {
    const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
    const offline = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    const sent = await run(ws, ['send', targetId, '-'], {
      stdin: piped(TRICKY), clock, extraRoutes: { [`POST ${msgsPath(targetId)}`]: () => { throw offline; } },
    });
    const first = messagePosts(sent.e, targetId)[0].body.text;
    clock.t += 11 * MIN;
    const later = await run(ws, ['tick'], { clock });
    const again = messagePosts(later.e, targetId);
    assert.equal(again.length, 1);
    assert.equal(again[0].body.text, first);
  });
});

test('send refuses inline text, empty stdin and stdin plus --file before any state or request', { timeout: CASE_MS }, async () => {
  for (const [argv, stdin] of [
    [['send', targetId, 'inline hello'], 'unused'],
    [['send', targetId, '-', 'extra'], 'unused'],
    [['send', targetId, '-', '--file', 'msg.txt'], 'unused'],
    [['send', targetId, '-'], piped(' \n')],
  ]) {
    await withTempHome('wsr-stdin-refuse-', async (ws) => {
      const { e, code } = await run(ws, argv, { stdin });
      assert.equal(code, EXIT.USAGE, argv.join(' '));
      assert.equal(exists(ws.stateDir), false);
      assert.equal(e.calls.length, 0);
    });
  }
});

test('on Windows the check line is required and removed, elsewhere the text is left alone', () => {
  assert.equal(stripCheckLine(`${CHECK_LINE}\n${TRICKY}`, 'win32'), TRICKY);
  for (const text of [TRICKY, `wsr-check: ????\n${TRICKY}`, `wsr-check: é€漢 \\\n${TRICKY}`, `${CHECK_LINE} ${TRICKY}`, CHECK_LINE]) {
    assert.throws(() => stripCheckLine(text, 'win32'), /wsr-check.*nothing was sent/);
    assert.equal(stripCheckLine(text, 'linux'), text);
    assert.equal(stripCheckLine(text, 'darwin'), text);
  }
});

test('on Windows send -, question - and answer - all refuse text without the check line', { timeout: CASE_MS }, async () => {
  for (const argv of [['send', targetId, '-'], ['question', '-'], ['answer', uid(9), '--source', 'user', '-']]) {
    await withTempHome('wsr-stdin-check-', async (ws) => {
      const e = makeEnv(ws.home, { routes: routes(), platform: 'win32', readStdin: async () => TRICKY });
      assert.equal(await runCli(argv, e.deps), EXIT.USAGE, argv.join(' '));
      assert.match(e.err.join('\n'), /wsr-check.*nothing was sent/);
      assert.equal(e.calls.length, 0);
    });
  }
});

// Runs the CLI as its own process behind a real shell. The temporary home and the recorded
// fetch are the only stand-ins; standard input is read by the CLI itself.
async function runInShell(ws, command, args, script, input) {
  const posted = path.join(ws.workDir, 'posted.json'), cli = path.join(ws.workDir, 'cli.mjs');
  await fsp.writeFile(cli, `
import * as fsp from 'node:fs/promises';
import { runCli } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'workstream-router', 'bin', 'wsr.mjs')).href)};
const home = ${JSON.stringify(ws.home)};
const fetch = async (url, init = {}) => {
  if (init.method === 'POST') await fsp.writeFile(${JSON.stringify(posted)}, init.body);
  const json = init.method === 'POST' ? {} : { sessionId: '${targetId}', title: 'Target', workstreams: [{ sessionId: '${targetId}', title: 'Target' }] };
  return { ok: true, status: 200, text: async () => JSON.stringify(json), json: async () => json };
};
process.exitCode = await runCli(process.argv.slice(2), {
  os: { userInfo: () => ({ homedir: home, username: 'test' }), homedir: () => home, tmpdir: () => ${JSON.stringify(os.tmpdir())} },
  env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: '${senderId}' }, fetch,
});
`, 'utf8');
  const child = spawn(command, [...args, ...(script === null ? [] : [script(`"${process.execPath}" "${cli}" send ${targetId} -`)])], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let err = '';
  child.stdout.resume();
  child.stderr.on('data', (c) => { err += c; });
  child.stdin.end(input ?? '');
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  const text = exists(posted) ? textOf(JSON.parse(await fsp.readFile(posted, 'utf8')).text) : null;
  return { code, err, text, cli };
}

test('stdin that is not UTF-8 is refused before any state or request', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-stdin-utf8-', async (ws) => {
    const first = await runInShell(ws, process.execPath, ['-e', ''], null);
    const r = await runInShell(ws, process.execPath, [first.cli, 'send', targetId, '-'], null, Buffer.from([0x47, 0x72, 0xfc, 0xdf, 0x65]));
    assert.equal(r.code, EXIT.USAGE, r.err);
    assert.match(r.err, /not UTF-8/);
    assert.equal(r.text, null);
    assert.equal(exists(ws.stateDir), false);
  });
});

for (const shell of ['bash', 'zsh', 'sh']) {
  test(`${shell} heredoc keeps special characters`, { timeout: CASE_MS, skip: IS_WIN && 'POSIX shell form' }, async (t) => {
    await withTempHome('wsr-stdin-posix-', async (ws) => {
      let r;
      try {
        r = await runInShell(ws, shell, ['-c'], (cmd) => `${cmd} <<'WSR_7f3a'\n${TRICKY}\nWSR_7f3a\n`);
      } catch (e) {
        if (e.code === 'ENOENT' && shell === 'zsh') return t.skip('zsh is not installed');
        throw e;
      }
      assert.equal(r.code, EXIT.PENDING, r.err);
      assert.equal(r.text, `${TRICKY}\n`);
    });
  });
}

// The script goes in as one argument, the way Droid 1.39.0 appears to start agent commands on Windows.
const psArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
const psScript = (lines) => (cmd) => `${lines(cmd).join('\n')}\nexit $LASTEXITCODE\n`;
const psLines = (cmd) => [PS_ENCODING, "@'", CHECK_LINE, TRICKY, `'@ | & ${cmd}`];

for (const shell of ['powershell.exe', 'pwsh.exe']) {
  test(`${shell} here-string keeps special characters`, { timeout: CASE_MS, skip: !IS_WIN && 'Windows shell' }, async (t) => {
    await withTempHome('wsr-stdin-ps-', async (ws) => {
      let r;
      try {
        r = await runInShell(ws, shell, psArgs, psScript(psLines));
      } catch (e) {
        if (e.code === 'ENOENT' && shell === 'pwsh.exe') return t.skip('PowerShell 7 is not installed');
        throw e;
      }
      assert.equal(r.code, EXIT.PENDING, r.err);
      assert.equal(r.text, `${TRICKY}\n`);
    });
  });
}

test('Windows PowerShell 5.1 without the encoding line sends nothing', { timeout: CASE_MS, skip: !IS_WIN && 'Windows shell' }, async () => {
  await withTempHome('wsr-stdin-ps-ascii-', async (ws) => {
    const r = await runInShell(ws, 'powershell.exe', psArgs, psScript((cmd) => [
      '$OutputEncoding = [Text.Encoding]::ASCII', "@'", CHECK_LINE, TRICKY, `'@ | & ${cmd}`,
    ]));
    assert.equal(r.code, EXIT.USAGE, r.err);
    assert.equal(r.text, null);
  });
});

test('Windows PowerShell 5.1 running a script file without a BOM never sends damaged text', { timeout: CASE_MS, skip: !IS_WIN && 'Windows shell' }, async () => {
  await withTempHome('wsr-stdin-ps-file-', async (ws) => {
    const file = path.join(ws.workDir, 'command.ps1');
    const r = await runInShell(ws, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'], (cmd) => {
      writeFileSync(file, psScript(psLines)(cmd), 'utf8');
      return file;
    });
    // 5.1 reads such a file in the ANSI code page. Only a machine whose code page is UTF-8 may send.
    if (r.text !== null) assert.equal(r.text, `${TRICKY}\n`);
    else assert.equal(r.code, EXIT.USAGE, r.err);
  });
});

test('Git Bash on Windows needs the check line and keeps special characters with it', { timeout: CASE_MS, skip: !IS_WIN && 'Windows shell' }, async (t) => {
  // git --exec-path is <root>/mingw64/libexec/git-core. A plain "bash" could be the WSL launcher.
  const bash = path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..', '..', 'bin', 'bash.exe');
  if (!exists(bash)) return t.skip('Git Bash is not installed');
  const heredoc = (line) => (cmd) => `${cmd} <<'WSR_7f3a'\n${line}${TRICKY}\nWSR_7f3a\n`;
  for (const line of [`${CHECK_LINE}\n`, '']) {
    await withTempHome('wsr-stdin-gitbash-', async (ws) => {
      const file = path.join(ws.workDir, 'command.sh');
      const r = await runInShell(ws, bash, [], (cmd) => { writeFileSync(file, heredoc(line)(cmd), 'utf8'); return file; });
      assert.equal(r.code, line ? EXIT.PENDING : EXIT.USAGE, r.err);
      assert.equal(r.text, line ? `${TRICKY}\n` : null);
    });
  }
  // As a "-c" argument from a Windows program the text can lose backslashes before bash runs.
  await withTempHome('wsr-stdin-gitbash-c-', async (ws) => {
    const r = await runInShell(ws, bash, ['-c'], heredoc(`${CHECK_LINE}\n`));
    if (r.text !== null) assert.equal(r.text, `${TRICKY}\n`);
    else assert.equal(r.code, EXIT.USAGE, r.err);
  });
});

test('SKILL.md shows both stdin forms of send', async () => {
  const skill = await fsp.readFile(path.join(REPO_ROOT, 'workstream-router', 'skills', 'workstream-router', 'SKILL.md'), 'utf8');
  assert.match(skill, /wsr send <target> - <<'WSR_<random>'\r?\n<text>\r?\nWSR_<random>/);
  assert.ok(skill.replace(/\r\n/g, '\n').includes(`${PS_ENCODING}\n@'\n${CHECK_LINE}\n<text>\n'@ | wsr send <target> -`));
  assert.match(skill, /Git Bash[^\n]*wsr-check/);
});
