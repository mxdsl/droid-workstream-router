import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'workstream-router');
const COMMANDS_DIR = path.join(PLUGIN_DIR, 'commands');

// Source: live `/` autocomplete list in Droid 1.38.0 (57 built-in slash commands)
const DROID_BUILTIN_COMMANDS = new Set([
  // Configs
  'account',
  'billing',
  'cd',
  'cwd',
  'droids',
  'fast',
  'skills',
  'hooks',
  'language',
  'login',
  'logout',
  'plugins',
  'mcp',
  'model',
  'settings',
  'statusline',
  'terminal-setup',
  'themes',
  'vim',
  'commands',
  'connectors',
  // Info
  'diagnostics',
  'limits',
  'context',
  'stats',
  'status',
  // Session
  'archive',
  'btw',
  'clear',
  'copy',
  'compact',
  'compress',
  'handoff',
  'new',
  'favorite',
  'pin',
  'fork',
  'rename',
  'quit',
  'exit',
  'rewind-conversation',
  'sessions',
  'resume',
  'share',
  'side',
  'tree',
  // Built-in Commands
  'agent-effectiveness-report',
  'automations',
  'bug',
  'create-skill',
  'help',
  'ide',
  'install-slack-app',
  'setup-incident-response',
  'review',
  'readiness-report',
  'readiness-fix',
]);

test('workstream-router/commands/ws-handoff.md exists', async () => {
  const wsHandoffPath = path.join(COMMANDS_DIR, 'ws-handoff.md');
  const st = await fsp.stat(wsHandoffPath);
  assert.equal(st.isFile(), true, 'workstream-router/commands/ws-handoff.md must exist as a file');
});

test('no workstream-router/commands/*.md filename collides with a Droid 1.38.0 built-in slash command', async () => {
  assert.equal(DROID_BUILTIN_COMMANDS.size, 57, 'DROID_BUILTIN_COMMANDS must contain all 57 built-in commands');
  const entries = (await fsp.readdir(COMMANDS_DIR)).filter((f) => f.endsWith('.md')).sort();
  assert.ok(entries.length > 0, 'workstream-router/commands must contain command markdown files');

  for (const file of entries) {
    const cmdName = file.slice(0, -'.md'.length);
    assert.equal(
      DROID_BUILTIN_COMMANDS.has(cmdName),
      false,
      `command "${cmdName}" (${file}) collides with a built-in Droid slash command`,
    );
  }
});

async function findMarkdownFiles(dir) {
  const out = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await findMarkdownFiles(full)));
    } else if (entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out.sort();
}

test('no workstream-router markdown file mentions an unknown slash command', async () => {
  const pluginCommands = new Set(
    (await fsp.readdir(COMMANDS_DIR))
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.slice(0, -'.md'.length)),
  );
  const slashCommandRe = /(?:^|[\s`("'])\/([a-z][a-z0-9-]*)(?![a-z0-9-]*\/)\b/gm;

  for (const file of await findMarkdownFiles(PLUGIN_DIR)) {
    const raw = await fsp.readFile(file, 'utf8');
    const rel = path.relative(REPO_ROOT, file);
    for (const match of raw.matchAll(slashCommandRe)) {
      const cmdName = match[1];
      const known = DROID_BUILTIN_COMMANDS.has(cmdName) || pluginCommands.has(cmdName);
      assert.equal(
        known,
        true,
        `${rel} mentions unknown slash command "/${cmdName}" (neither a built-in command nor in commands/)`,
      );
    }
  }
});
