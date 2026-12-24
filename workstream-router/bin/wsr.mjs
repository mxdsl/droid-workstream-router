#!/usr/bin/env node
import { execFile as nodeExecFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RestError, UNSAFE_CHAR_RE, createRest, redact } from './rest.mjs';
import {
  CODE_VERSION, StateError, UNINSTALL_MARK, UPDATE_NOTICE, UsageError, assertCurrentFormat, checkState,
  decodeUtf8File, defaultDeps, ensureFormat, ensureMessagesDir, removeMessageFile, resolveStateDir,
  syncCodeVersion, updateJson, withState,
} from './state.mjs';
import {
  MAX_ATTEMPTS, NOT_ACCEPTED, UUID_RE, allNotArrivedReason, buildMessage, decide, exitOf, extractMessages,
  listDue, msgText, normalizeText, notArrivedReason, pathMod, processDue, refusalInfo, scanOutbox, sendOne,
} from './delivery.mjs';
import { findActiveMainProject, liveHandoff, parseIncoming, readSession, runDetach, runReceive } from './receive.mjs';
import { ModelError, flushModelCache, prepareModelSet, resolveModel, runModelSet } from './models.mjs';
import {
  UNINSTALL_ARGS, archiveSelfCommand, isProjectLocked, projectCloseCommand, readConfig,
  requireMain, startCommand, uninstallCommand, verifyComputer,
} from './project.mjs';
import { answerCommand, handleQuestion, questionCommand } from './questions.mjs';
import {
  handleHandoffOk, handoffAbortCommand, handoffAskCommand, handoffConfirmCommand,
  handoffMainSwitchCommand, handoffNewCommand, handoffStartCommand, listHandoffEntries,
  markerOf, validateHandoffFile,
} from './handoff.mjs';
import {
  confirmSeatLocally, handleSlotReply, listDueSlots, lookupTemplate, noteModelChange, processDueSlots,
  scanSlotEvents, teamAddCommand, teamManageCommand,
} from './team.mjs';
import { TICK_BUDGET_MS, listDryDueItems, runPreCommandMaintenance, runTick } from './maintenance.mjs';
import { defaultUpdateCheck, maybeUpdateNotice, runUpdateCheck } from './update-check.mjs';

export { TICK_BUDGET_MS, UsageError };

export const EXIT = {
  OK: 0, FAIL: 1, USAGE: 2, PENDING: 3, UNPROVEN: 4, VERSION: 5, NOT_WRITABLE: 6, REJECTED: 7, OLD_FORMAT: 8,
};

const WS_KEYS = ['workstreams', 'items', 'sessions', 'data', 'pinned', 'needsAttention', 'active', 'running', 'waiting', 'idle', 'recent', 'other'];
const REQUIRES_FORCE_MSG = 'Another session may be working. Ask the user once (switching mid-task can lose or repeat work), then repeat with --force.';
const isOwnSession = (ownId, targetId) => UUID_RE.test(ownId) && ownId.toLowerCase() === targetId.toLowerCase();

const safeText = (v, multi = false) => String(v ?? '').replace(/\t/g, ' ').replace(UNSAFE_CHAR_RE, (c) => (multi && c === '\n' ? '\n  ' : '\ufffd'));
const safeJson = (v) => JSON.stringify(v).replace(
  UNSAFE_CHAR_RE,
  (c) => c.split('').map((u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
);

const parseLimit = (raw) => {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new UsageError(`invalid --limit: ${raw ?? ''}`);
  return Number(raw);
};

const validSource = (s) => s === 'user' || (/^(?:rule|task):/.test(s)
  && !/[\r\n]/.test(s) && s.slice(s.indexOf(':') + 1).trim().length > 0);

function parseTextSource(rest, opts) {
  if (opts.file !== undefined) {
    if (rest.length) throw new UsageError('cannot combine --file with text');
    if (!opts.file) throw new UsageError('empty --file path');
    return { textKind: 'file' };
  }
  if (rest.length === 1 && rest[0] === '-') return { textKind: 'stdin' };
  // Without this, `question main -` would send "main -" and drop the piped text.
  if (rest.includes('-')) {
    throw new UsageError(`"-" reads standard input and stands alone, remove "${rest.filter((x) => x !== '-').join(' ')}"`);
  }
  if (rest.length) return { textKind: 'inline', text: rest.join(' ') };
  throw new UsageError('missing message text');
}

function parseArgs(argv) {
  const pos = [], seen = new Set(), opts = { dry: false, json: false, force: false };
  const need = (i, f) => { if (i >= argv.length || argv[i].startsWith('--')) throw new UsageError(`missing value for ${f}`); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a === '--dry') opts.dry = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--force') { opts.force = true; seen.add('--force'); }
    else if (a === '--replace') { opts.replace = true; seen.add('--replace'); }
    else if (a === '--main') { opts.main = true; seen.add('--main'); }
    else if (a === '--discard-copies') { opts['discard-copies'] = true; seen.add('--discard-copies'); }
    else if (a === '--state-dir') { if (i + 1 < argv.length) i++; }
    else if (a.startsWith('--state-dir=')) continue;
    else if ([
      '--search', '--file', '--template', '--to',
      '--existing', '--model', '--agent-model', '--text-file', '--session', '--source', '--passcode',
    ].some((f) => a === f || a.startsWith(`${f}=`))) {
      const eq = a.indexOf('='), f = eq > 0 ? a.slice(0, eq) : a;
      if (f === '--file' && seen.has('--file')) throw new UsageError('duplicate option: --file');
      opts[f.slice(2)] = eq > 0 ? a.slice(eq + 1) : need(++i, f);
      seen.add(f);
    } else if (a === '--limit' || a.startsWith('--limit=')) { opts.limit = parseLimit(a.includes('=') ? a.slice(8) : need(++i, '--limit')); seen.add('--limit'); }
    else if (a !== '-' && a.startsWith('-')) throw new UsageError(`unknown option: ${a}`);
    else pos.push(a);
  }
  const allow = (ok) => { for (const f of seen) if (!ok.includes(f)) throw new UsageError(`unknown option: ${f}`); };
  const [head, a1, a2, a3] = pos;
  if (head === 'list' && pos.length === 1) { allow(['--search', '--limit']); return { cmd: 'list', opts }; }
  if (head === 'messages' && pos.length === 1) { allow([]); return { cmd: 'messages', opts }; }
  if (head === 'status' && pos.length === 1) { allow([]); return { cmd: 'status', opts }; }
  if (head === 'tick' && pos.length === 1 && !opts.dry && !opts.json) { allow([]); return { cmd: 'tick', opts }; }
  if (head === 'update-check' && pos.length === 1 && !opts.dry && !opts.json) { allow([]); return { cmd: 'update-check', opts }; }
  if (head === 'status' && pos.length === 2 && a1) { allow([]); return { cmd: 'status', opts: { ...opts, target: a1 } }; }
  if (head === 'replies' && pos.length === 2 && a1) { allow(['--limit']); return { cmd: 'replies', opts: { ...opts, target: a1, limit: opts.limit ?? 10 } }; }
  if (head === 'host' && a1 === 'set' && pos.length === 3 && a2) { allow([]); return { cmd: 'host set', opts: { ...opts, computerId: a2 } }; }
  if (head === 'model' && a1 === 'set' && pos.length === 4 && a2 && UUID_RE.test(a2) && a3) { allow(['--force']); return { cmd: 'model set', opts: { ...opts, sessionId: a2, model: a3 } }; }
  if (head === 'send' && pos.length >= 2 && a1) {
    allow(['--file']);
    const source = parseTextSource(pos.slice(2), opts);
    if (source.textKind === 'inline') throw new UsageError('send reads the message from standard input (-) or --file <path>');
    return { cmd: 'send', opts: { ...opts, target: a1, ...source } };
  }
  if (head === 'receive') { allow(['--file']); return { cmd: 'receive', opts: { ...opts, ...parseTextSource(pos.slice(1), opts) } }; }
  if (head === 'detach' && pos.length === 1) { allow([]); return { cmd: 'detach', opts }; }
  if (head === 'archive-self' && pos.length === 1) { allow([]); return { cmd: 'archive-self', opts }; }
  if (head === 'project' && a1 === 'close' && pos.length === 2) { allow([]); return { cmd: 'project close', opts }; }
  if (head === 'uninstall' && pos.length === 1) { allow([]); return { cmd: 'uninstall', opts }; }
  if (head === 'start' && pos.length === 1) { allow([]); return { cmd: 'start', opts }; }
  if (head === 'team' && a1 === 'add' && pos.length === 2) {
    allow(['--template', '--existing', '--model', '--agent-model', '--text-file', '--force']);
    const tpl = seen.has('--template'), ex = seen.has('--existing');
    if (tpl === ex || !opts.model) throw new UsageError('team add requires --template or --existing and --model');
    if ((tpl && !opts.template) || (ex && !opts.existing) || (seen.has('--text-file') && !opts['text-file'])) {
      throw new UsageError('empty option value');
    }
    if (tpl && !opts['agent-model']) throw new UsageError('team add --template requires --agent-model');
    if (ex && seen.has('--agent-model')) throw new UsageError('cannot combine --existing with --agent-model');
    if (ex && !seen.has('--text-file')) throw new UsageError('--existing requires --text-file');
    return { cmd: 'team add', opts };
  }
  if (head === 'team' && ['show', 'resolve', 'cancel', 'drop', 'continue', 'release'].includes(a1)
    && pos.length === 3 && a2) {
    allow(a1 === 'resolve' ? ['--session'] : a1 === 'continue' ? ['--force'] : a1 === 'release' ? ['--discard-copies'] : []);
    if (a1 === 'resolve' && !UUID_RE.test(opts.session ?? '')) {
      throw new UsageError('team resolve requires --session <uuid>');
    }
    return { cmd: `team ${a1}`, opts: { ...opts, seat: a2 } };
  }
  if (head === 'handoff' && pos.length === 1) { allow([]); return { cmd: 'handoff', opts }; }
  if (head === 'handoff' && a1 === 'ask' && pos.length === 3 && a2) { allow([]); return { cmd: 'handoff ask', opts: { ...opts, seat: a2 } }; }
  if (head === 'handoff' && a1 === 'main-switch' && pos.length === 3 && a2) { allow([]); return { cmd: 'handoff main-switch', opts: { ...opts, seat: a2 } }; }
  if (head === 'handoff' && a1 === 'abort' && pos.length === 2 && opts.main) {
    allow(['--main']);
    return { cmd: 'handoff abort', opts };
  }
  if (head === 'handoff' && a1 === 'abort' && pos.length === 3 && a2) { allow([]); return { cmd: 'handoff abort', opts: { ...opts, seat: a2 } }; }
  if (head === 'handoff' && a1 === 'new' && pos.length === 2 && opts.main) {
    allow(['--main', '--file', '--model', '--replace']);
    if (!opts.file) throw new UsageError('handoff new --main requires --file <path>');
    if (seen.has('--model') && !opts.model) throw new UsageError('empty option value');
    return { cmd: 'handoff new', opts };
  }
  if (head === 'handoff' && a1 === 'new' && pos.length === 3 && a2) {
    allow(['--file', '--passcode', '--model', '--replace']);
    if (!opts.file) throw new UsageError('handoff new requires --file <path>');
    if (!opts.passcode) throw new UsageError('handoff new requires --passcode <passcode>');
    if (seen.has('--model') && !opts.model) throw new UsageError('empty option value');
    return { cmd: 'handoff new', opts: { ...opts, seat: a2 } };
  }
  if (head === 'handoff' && a1 === 'start' && pos.length === 3 && a2) {
    allow(['--to', '--file', '--passcode', '--replace']);
    if (!opts.to || !UUID_RE.test(opts.to)) throw new UsageError('handoff start requires --to <uuid>');
    if (!opts.file) throw new UsageError('handoff start requires --file <path>');
    if (!opts.passcode) throw new UsageError('handoff start requires --passcode <passcode>');
    return { cmd: 'handoff start', opts: { ...opts, seat: a2 } };
  }
  if (head === 'handoff' && a1 === 'confirm' && pos.length === 3 && a2) {
    allow([]);
    if (!UUID_RE.test(a2) && !/^[0-9a-f]{8}$/i.test(a2)) throw new UsageError('invalid handoff id');
    return { cmd: 'handoff confirm', opts: { ...opts, handoffId: a2 } };
  }
  if (head === 'question') {
    allow(['--file']);
    return { cmd: 'question', opts: { ...opts, ...parseTextSource(pos.slice(1), opts) } };
  }
  if (head === 'questions' && pos.length === 1) { allow([]); return { cmd: 'questions', opts }; }
  if (head === 'answer' && pos.length >= 2 && a1) {
    allow(['--source', '--file']);
    if (!opts.source) throw new UsageError('answer requires --source');
    if (!validSource(opts.source)) throw new UsageError('invalid --source');
    return { cmd: 'answer', opts: { ...opts, questionId: a1, ...parseTextSource(pos.slice(2), opts) } };
  }
  throw new UsageError(head ? `invalid usage for ${head}` : 'missing command');
}

function normalizeWorkstreams(payload) {
  const raw = [], seen = new Set(), items = [];
  const collect = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { raw.push(...o); return; }
    for (const k of WS_KEYS) if (Array.isArray(o[k])) raw.push(...o[k]);
    if (o.data && !Array.isArray(o.data) && typeof o.data === 'object') collect(o.data);
    if (Array.isArray(o.sections)) for (const s of o.sections) for (const k of ['items', 'workstreams', 'sessions']) if (Array.isArray(s?.[k])) raw.push(...s[k]);
  };
  collect(payload);
  for (const x of raw) {
    const sessionId = x && typeof x === 'object' ? (x.sessionId || x.session_id || x.orchestratorSessionId || x.rootSessionId || x.id) : null;
    if (typeof sessionId !== 'string' || !sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    items.push({ sessionId, title: x.title || x.name || '(untitled)', status: x.status || x.state || 'unknown', updatedAt: x.updatedAt ?? x.updated_at ?? null });
  }
  return items;
}

async function fetchWorkstreams(rest) {
  try { return { endpoint: '/api/v0/sessions/workstreams/home', items: normalizeWorkstreams((await rest.getHome()).data) }; } catch (err) {
    if (err instanceof RestError && err.code === 'HTTP' && [403, 404, 405, 501].includes(err.status)) {
      return { endpoint: '/api/v0/sessions/workstreams', items: normalizeWorkstreams((await rest.listWorkstreams()).data) };
    }
    throw err;
  }
}

const MAIN_TARGET = 'main';

// In a project member's session, "main" is the main of its project, whatever the titles are.
async function ownMainOr(target, ownId, dir, d) {
  if (target.toLowerCase() !== MAIN_TARGET || !UUID_RE.test(ownId)) return target;
  return (await readSession(dir, ownId, d))?.membership?.mainSessionId ?? target;
}

async function resolveTarget(target, rest, needMeta = false) {
  if (UUID_RE.test(target)) {
    if (!needMeta) return { sessionId: target, name: target, items: null };
    let items = [];
    try { items = (await fetchWorkstreams(rest)).items; } catch (e) { if (e instanceof RestError && e.code === 'NO_KEY') throw e; }
    const hit = items.find((it) => it.sessionId.toLowerCase() === target.toLowerCase());
    return { sessionId: target, name: hit?.title ?? target, items };
  }
  const { items } = await fetchWorkstreams(rest), q = target.toLowerCase();
  let m = items.filter((it) => it.title.toLowerCase() === q);
  // "main" is a role: outside a project it only means a workstream with exactly that title.
  if (!m.length && q !== MAIN_TARGET) m = items.filter((it) => it.title.toLowerCase().includes(q));
  if (m.length === 1) return { sessionId: m[0].sessionId, name: m[0].title, items };
  if (m.length > 1) throw new UsageError(`ambiguous target "${safeText(target)}":`, m.map((x) => `  - ${safeText(x.sessionId)}  ${safeText(x.title)}`));
  throw new Error(`no workstream matched "${safeText(target)}"`);
}

async function defaultReadStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return decodeUtf8File(Buffer.concat(chunks), 'standard input', (msg) => new UsageError(msg));
}

// Windows PowerShell 5.1 pipes text as ASCII unless $OutputEncoding is set, which turns other
// characters into "?" before the router sees them. Git Bash started by a Windows program with
// "bash -c" can turn two backslashes into one. The fixed first line proves that the text arrived intact.
// receive needs no such line: its header carries a length and a checksum.
const CHECK_LINE = 'wsr-check: é€漢 \\\\';
export function stripCheckLine(text, platform) {
  if (platform !== 'win32') return text;
  if (!text.startsWith(`${CHECK_LINE}\n`)) {
    throw new UsageError('the wsr-check line is missing or damaged, nothing was sent; see Sending in the workstream-router skill');
  }
  return text.slice(CHECK_LINE.length + 1);
}

async function loadText(opts, d) {
  let raw;
  if (opts.textKind === 'file') {
    try { raw = await d.fs.readFile(opts.file); } catch { throw new UsageError(`cannot read file: ${opts.file}`); }
    raw = decodeUtf8File(raw, opts.file, (msg) => new UsageError(msg));
  } else raw = opts.textKind === 'stdin' ? await d.readStdin() : opts.text;
  let text = normalizeText(raw);
  if (opts.checked) text = stripCheckLine(text, d.platform);
  if (!text.trim()) throw new UsageError('message text is empty');
  return text;
}

const jsonEvent = (ev) => ({
  eventId: ev.eventId, target: { sessionId: ev.target.sessionId, name: ev.target.name },
  state: ev.state, endState: ev.endState, deadlineAt: ev.deadlineAt, attempts: ev.attempts?.length ?? 0,
});

const eventHead = (ev) => `${safeText(ev.eventId)} ${safeText(ev.typ ?? 'MSG')} to "${safeText(ev.target?.name ?? ev.target?.sessionId ?? '-')}": `;

function formatEventLine(ev, now, sentIsSuccess = false) {
  const head = eventHead(ev);
  if (ev.endState) {
    if (sentIsSuccess) {
      const ref = ev.refusal ?? refusalInfo(ev);
      if (ref) {
        return `${head}not sent: ${safeText(ref.reason)}.${ref.alreadyReported ? ' Already reported when you sent it.' : ''}`;
      }
    }
    return `${head}${safeText(ev.endState)}${ev.endState === 'PROVEN_IN_HISTORY' ? ' (without processing confirmation)' : ''}`;
  }
  const retry = decide(ev, now).nextRetryAt;
  return `${head}open until ${safeText(ev.deadlineAt ?? '-')}${retry ? `, retry after ${safeText(retry)}` : ''}`;
}

function sendExitOf(ev, now, sentIsSuccess) {
  if (sentIsSuccess && !ev?.endState) {
    const last = ev?.attempts?.at(-1);
    if (last?.class === 'accepted') return EXIT.OK;
    if (last?.class === 'unknown' && notArrivedReason(last) && !decide(ev, now).nextRetryAt) {
      return EXIT.FAIL;
    }
  }
  return exitOf(ev);
}

function formatSendEventLine(ev, now, sentIsSuccess) {
  if (!sentIsSuccess || ev?.endState) return formatEventLine(ev, now, sentIsSuccess);
  const last = ev?.attempts?.at(-1);
  const cls = last?.class;
  const head = eventHead(ev);
  if (cls === 'accepted') return `${head}sent. Do not send it again.`;
  if (NOT_ACCEPTED.has(cls)) {
    const retry = decide(ev, now).nextRetryAt;
    if (retry) return `${head}not sent yet; the router retries after ${safeText(retry)}. Do not send it again.`;
    return formatEventLine(ev, now);
  }
  if (cls === 'unknown') {
    const reason = notArrivedReason(last);
    if (reason) {
      const retry = decide(ev, now).nextRetryAt;
      if (retry) return `${head}not sent yet: ${safeText(reason)}; the router retries after ${safeText(retry)}. Do not send it again.`;
      return `${head}not sent: ${safeText(reason)}.`;
    }
    return `${head}unclear whether it arrived (open until ${safeText(ev.deadlineAt ?? '-')}). Do not send it again.`;
  }
  return formatEventLine(ev, now);
}

const defaultExecFile = (cmd, args, opts) => new Promise((resolve, reject) => {
  const child = nodeExecFile(cmd, args, { ...opts, encoding: 'utf8' }, (err, stdout, stderr) => {
    if (err) { err.stdout = stdout; err.stderr = stderr; return reject(err); }
    resolve({ stdout, stderr });
  });
  if (child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end();
  }
});
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runCli(argv, deps = {}) {
  const d = {
    ...defaultDeps(), fetch: globalThis.fetch, err: (l) => console.error(l),
    readStdin: defaultReadStdin, execFile: defaultExecFile, sleep: defaultSleep,
    listDue, listDueSlots, processDue, processDueSlots, ...deps,
  };
  const key = typeof d.env?.FACTORY_API_KEY === 'string' ? d.env.FACTORY_API_KEY.trim() : '';
  const out = (l) => d.out(redact(l, key));
  const errLine = (l) => redact(safeText(l), key);
  const redactValue = (v) => {
    if (typeof v === 'string') return redact(v, key);
    if (Array.isArray(v)) return v.map(redactValue);
    if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [redact(k, key), redactValue(x)]));
    }
    return v;
  };
  try {
    const sep = argv.indexOf('--'), stateArgv = sep === -1 ? argv : argv.slice(0, sep);
    const { cmd, opts } = parseArgs(argv);
    if (cmd === 'tick') return await runTick(stateArgv, d);
    const preDir = resolveStateDir(stateArgv, d);
    await assertCurrentFormat(preDir, d, { strict: false });
    if (cmd === 'update-check') return await runUpdateCheck(stateArgv, d);
    const inputFile = (['send', 'receive', 'question', 'answer', 'handoff start', 'handoff new'].includes(cmd) && opts.file)
      ? opts.file
      : (cmd === 'team add' && opts['text-file'] ? opts['text-file'] : null);
    d._wsrRun = { keepFile: inputFile, swept: false };
    if (cmd === 'messages') {
      const mDir = await ensureMessagesDir(stateArgv, d, { dry: opts.dry });
      if (key && mDir.includes(key)) throw new StateError('NOT_WRITABLE', EXIT.NOT_WRITABLE, 'Messages directory path contains API key');
      if (opts.json) d.out(safeJson({ messagesDir: mDir }));
      else d.out(mDir.split('\t').map((part) => safeText(part)).join('\t'));
      return EXIT.OK;
    }
    if (inputFile !== null) await assertCurrentFormat(preDir, d);
    let text = null;
    if (['send', 'receive', 'question', 'answer'].includes(cmd)) text = await loadText({ ...opts, checked: cmd !== 'receive' && opts.textKind === 'stdin' }, d);
    else if (cmd === 'team add' && opts['text-file'] !== undefined) {
      text = await loadText({ textKind: 'file', file: opts['text-file'] }, d);
    }
    const handoffRecord = cmd === 'handoff start' || cmd === 'handoff new'
      ? await validateHandoffFile(opts.file, d, key, { strict: cmd === 'handoff new', main: Boolean(opts.main) }) : null;
    const parsed = cmd === 'receive' ? parseIncoming(text) : null;
    if (cmd === 'receive' && !parsed) throw new UsageError('invalid wsr message');
    let model = null;
    if (cmd === 'model set') model = await resolveModel(opts.model, d);
    else if (cmd === 'handoff new' && opts.model !== undefined) model = await resolveModel(opts.model, d);
    else if (cmd === 'team add') {
      model = opts.existing !== undefined && opts.model === 'unchanged'
        ? 'unchanged' : await resolveModel(opts.model, d);
    }
    const agentModel = cmd === 'team add' && opts.template !== undefined
      ? (opts['agent-model'] === model ? model : await resolveModel(opts['agent-model'], d)) : null;
    const ownId = typeof d.env?.FACTORY_SESSION_ID === 'string' ? d.env.FACTORY_SESSION_ID.trim() : '';
    const ownSession = cmd === 'model set' && isOwnSession(ownId, opts.sessionId);
    const needsForce = (cmd === 'model set' && !opts.force && !ownSession)
      || (cmd === 'team add' && opts.existing !== undefined && opts.model !== 'unchanged' && !opts.force)
      || (cmd === 'team continue' && !opts.force);
    if (needsForce) {
      d.err(errLine(`REQUIRES_FORCE: ${REQUIRES_FORCE_MSG}`));
      return EXIT.REJECTED;
    }
    let { dir, format, outbox } = await checkState(stateArgv, d);
    await readConfig(dir, d);
    if (cmd === 'receive' && parsed.kind === 'future') {
      throw new StateError('PROTOCOL_VERSION', EXIT.VERSION, 'Unsupported protocol version');
    }
    const template = cmd === 'team add' && opts.template !== undefined
      ? await lookupTemplate(dir, opts.template, d) : null;
    if ((cmd === 'receive' || cmd === 'detach') && UUID_RE.test(ownId)) {
      await readSession(dir, ownId, d);
      if (cmd === 'receive' && parsed.kind === 'msg' && (parsed.typ === 'ASSIGN' || parsed.typ === 'HANDOFF')) {
        await findActiveMainProject(dir, ownId, d);
      }
    }
    const rest = createRest({ fetch: d.fetch, env: d.env, ...(d.restOptions ?? {}) });
    const ctx = {
      argv: stateArgv, cmd, opts, dir, format, outbox, deps: d, rest,
    };
    const emitLines = (raw, sink) => {
      const s = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
      if (typeof s !== 'string' || !s) return;
      const lines = normalizeText(s).split('\n');
      if (lines.at(-1) === '') lines.pop(); for (const l of lines) sink(l);
    };
    const rejectUninstall = ({ projects, memberships }) => {
      if (opts.json) d.out(safeJson(redactValue({ uninstalled: false, projects, memberships })));
      else {
        for (const p of projects) out(
          `uninstall: project "${safeText(p.name)}" (${safeText(p.projectId.slice(0, 8))})`
          + ' is active: run wsr project close in its main session');
        for (const m of memberships) out(
          `uninstall: session ${safeText(m.sessionId.slice(0, 8))} is a member of `
          + `"${safeText(m.projectName)}": wait for the release or run wsr detach in that session`);
      }
      throw new StateError('ACTIVE', EXIT.REJECTED, 'Active project or membership on this host');
    };
    let commitCommand = null;
    if (cmd === 'host set') {
      await verifyComputer(rest, opts.computerId);
    } else if (cmd === 'start') {
      ({ commit: commitCommand } = await startCommand(ctx, { ownId, dry: opts.dry }));
    } else if (cmd === 'team add') {
      ({ commit: commitCommand } = await teamAddCommand(ctx, {
        ownId, resolveTarget, key, text, model, agentModel, template, dry: opts.dry,
      }));
    } else if (cmd.startsWith('team ')) {
      ({ commit: commitCommand } = await teamManageCommand(ctx, { ownId, key, dry: opts.dry }));
    } else if (cmd === 'handoff ask') {
      ({ commit: commitCommand } = await handoffAskCommand(ctx, { ownId, key, dry: opts.dry }));
    } else if (cmd === 'handoff main-switch') {
      ({ commit: commitCommand } = await handoffMainSwitchCommand(ctx, { ownId, key, dry: opts.dry }));
    } else if (cmd === 'handoff new') {
      ({ commit: commitCommand } = await handoffNewCommand(ctx, { ownId, model, handoffRecord, key, dry: opts.dry }));
    } else if (cmd === 'handoff abort') {
      ({ commit: commitCommand } = await handoffAbortCommand(ctx, { ownId, key, dry: opts.dry }));
    } else if (cmd === 'handoff start') {
      ({ commit: commitCommand } = await handoffStartCommand(ctx, { ownId, handoffRecord, key, dry: opts.dry }));
    } else if (cmd === 'handoff confirm') {
      ({ commit: commitCommand } = await handoffConfirmCommand(ctx, { ownId, key, dry: opts.dry }));
    } else if (cmd === 'question') {
      ({ commit: commitCommand } = await questionCommand(ctx, { ownId, text, key, dry: opts.dry }));
    } else if (cmd === 'questions') {
      ctx.proj = await requireMain(dir, ownId, d);
    } else if (cmd === 'answer') {
      ({ commit: commitCommand } = await answerCommand(ctx, { ownId, text, key, dry: opts.dry }));
    } else if (cmd === 'model set') {
      ctx.model = model;
      ctx.modelSet = await prepareModelSet(ctx);
      const mp = UUID_RE.test(ownId) ? await findActiveMainProject(dir, ownId, d) : null;
      if (mp && !isProjectLocked(mp) && (mp.slots ?? []).some((s) => s.state === 'ACTIVE' && s.sessionId?.toLowerCase() === opts.sessionId.toLowerCase())) {
        ctx.modelSet.mainPid = mp.projectId;
      }
    } else if (cmd === 'archive-self') {
      ({ commit: commitCommand } = await archiveSelfCommand(ctx, { ownId, dry: opts.dry }));
    } else if (cmd === 'project close') {
      ({ commit: commitCommand } = await projectCloseCommand(ctx, { ownId, dry: opts.dry }));
    } else if (cmd === 'uninstall') {
      const uPlan = await uninstallCommand(ctx, { dry: opts.dry });
      if (uPlan.blockers.blocked) rejectUninstall(uPlan.blockers);
      if (!uPlan.program) {
        d.err(errLine('uninstall: droid program not found in PATH')); return EXIT.FAIL;
      }
      commitCommand = uPlan.commit;
    } else if ((cmd === 'status' && opts.target) || cmd === 'replies') {
      opts.sessionId = ctx.sessionId = (await resolveTarget(await ownMainOr(opts.target, ownId, dir, d), rest)).sessionId;
    } else if (cmd === 'receive' || cmd === 'detach') {
      if (!UUID_RE.test(ownId)) throw new StateError('NO_SESSION', EXIT.REJECTED, 'FACTORY_SESSION_ID is missing or invalid');
      if (cmd === 'receive' && parsed.target.toLowerCase() !== ownId.toLowerCase()) {
        throw new StateError('WRONG_TARGET', EXIT.REJECTED, 'Message target does not match FACTORY_SESSION_ID');
      }
      if (cmd === 'detach' && liveHandoff(await readSession(dir, ownId, d), d.now())) {
        throw new StateError('HANDOFF_IN_PROGRESS', EXIT.REJECTED, 'A handoff is in progress for this session');
      }
      ctx.ownId = ownId;
      ctx.parsed = parsed;
    } else if (cmd === 'send') {
      const res = await resolveTarget(await ownMainOr(opts.target, ownId, dir, d), rest, true);
      if (!UUID_RE.test(res.sessionId)) throw new UsageError(`invalid target session id: ${res.sessionId}`);
      ctx.targets = [{ sessionId: res.sessionId, name: res.name }];
      const items = res.items ?? [];
      ctx.text = text;
      ctx.fromSession = UUID_RE.test(ownId) ? ownId : '-';
      ctx.fromName = items.find((it) => ownId && it.sessionId.toLowerCase() === ownId.toLowerCase())?.title ?? '-';
    }
    if (opts.dry) {
      const list = await listDryDueItems(ctx, { cmd });
      const dryRun = cmd === 'uninstall' ? `droid ${UNINSTALL_ARGS.join(' ')}` : cmd;
      if (opts.json) {
        const dueItems = list.map((item) => (typeof item === 'string'
          ? { id: item, summary: item }
          : { id: item?.id ?? null, summary: item?.summary ?? String(item?.id ?? '') }));
        const payload = { dry: true, due: dueItems, wouldRun: dryRun };
        if (cmd === 'send') {
          payload.wouldSend = ctx.targets.map((t) => {
            const m = buildMessage({ typ: 'MSG', eventId: '-', projectId: '-', from: ctx.fromSession, target: t.sessionId, roleId: '-', name: ctx.fromName, text: ctx.text });
            return { sessionId: t.sessionId, name: t.name, len: m.len, sha: m.sha };
          });
        }
        d.out(safeJson(redactValue(payload)));
        return EXIT.OK;
      }
      out(`dry: due events: ${list.length}`);
      for (const item of list) out(safeText(typeof item === 'string' ? item : (item?.summary ?? item?.id ?? JSON.stringify(item))));
      if (cmd === 'send') {
        for (const t of ctx.targets) {
          const m = buildMessage({ typ: 'MSG', eventId: '-', projectId: '-', from: ctx.fromSession, target: t.sessionId, roleId: '-', name: ctx.fromName, text: ctx.text });
          out(`dry: would send MSG to "${safeText(t.name)}" (${safeText(t.sessionId)}) len=${m.len} sha=${m.sha}`);
        }
      } else out(`dry: would run ${dryRun}`);
      return EXIT.OK;
    }
    if (cmd === 'status' && !opts.target && !format) format = await ensureFormat(stateArgv, d);
    let updateNoticeShown = false;
    if (await syncCodeVersion(stateArgv, format, d, { interactive: true })) {
      d.err(errLine(UPDATE_NOTICE));
      updateNoticeShown = true;
    }
    ctx.format = format;
    const reportLine = (line) => { if (opts.json) d.err(errLine(line)); else out(line); };
    const reportPartial = (items, err) => {
      if (Array.isArray(items)) for (const ev of items) reportLine(formatEventLine(ev, d.now(), d.sentIsSuccess));
      if (err?.event) reportLine(`${formatEventLine(err.event, d.now(), d.sentIsSuccess)} (result not saved)`);
    };
    const reportExit = await runPreCommandMaintenance(ctx, {
      cmd,
      ownId,
      parsed,
      onReport: (r) => reportLine(formatEventLine(r, d.now(), d.sentIsSuccess)),
      onHint: (h) => reportLine(h),
      onReportPartial: reportPartial,
      onFlushRest: (err) => d.err(errLine(`${err.code}: ${err.message}`)),
    });
    let cmdExit = EXIT.OK, consumed = false;
    if (cmd === 'list') {
      const { endpoint, items: all } = await fetchWorkstreams(rest), q = opts.search?.toLowerCase();
      let items = q !== undefined ? all.filter((it) => it.title.toLowerCase().includes(q) || it.sessionId.toLowerCase().includes(q)) : all;
      if (opts.limit !== undefined) items = items.slice(0, opts.limit);
      if (opts.json) d.out(safeJson(redactValue({ endpoint, items })));
      else if (!items.length) out('no workstreams');
      else for (const it of items) out(`${safeText(it.sessionId)}  ${safeText(it.status)}  ${safeText(it.title)}`);
    } else if (cmd === 'status' && !opts.target) {
      const open = [...(await scanOutbox(dir, d)), ...(await scanSlotEvents(dir, d))].filter((ev) => !ev.endState);
      if (opts.json) d.out(safeJson(redactValue({ events: open.map(jsonEvent) })));
      else if (!open.length) out('no open events');
      else for (const ev of open) {
        const dec = decide(ev, d.now());
        const retry = dec.nextRetryAt;
        const refused = d.sentIsSuccess && !retry && dec.action !== 'retry'
          && (ev.typ ?? 'MSG') === 'MSG' && (ev.kind ?? 'free') === 'free'
          ? allNotArrivedReason(ev) : null;
        out(`open ${safeText(ev.eventId)} ${safeText(ev.typ ?? 'MSG')} to "${safeText(ev.target?.name ?? ev.target?.sessionId ?? '-')}": attempts ${ev.attempts?.length ?? 0}/${MAX_ATTEMPTS}, expires ${safeText(ev.deadlineAt ?? '-')}${retry ? `, retry after ${safeText(retry)}` : ''}${refused ? `, not sent: ${safeText(refused)}` : ''}`);
      }
    } else if (cmd === 'status') {
      const { sessionId } = ctx, s = (await rest.getSession(sessionId)).data, obj = s?.session ?? s?.data ?? s ?? {};
      const title = obj.title || obj.name || '(untitled)', status = obj.status || obj.state || 'unknown', updatedAt = obj.updatedAt ?? obj.updated_at ?? null;
      let latestAssistant = null, note = null;
      try {
        const list = extractMessages((await rest.getMessages(sessionId, { role: 'assistant', limit: 5 })).data)
          .filter((x) => (!x?.role || x.role === 'assistant') && msgText(x).trim());
        const ts = (m) => { const v = Date.parse(m?.createdAt ?? m?.created_at ?? ''); return Number.isFinite(v) ? v : null; };
        const latest = list.some((m) => ts(m) !== null) ? [...list].sort((a, b) => (ts(b) ?? -Infinity) - (ts(a) ?? -Infinity))[0] : list.at(-1);
        latestAssistant = latest ? msgText(latest) : null;
      } catch (e) {
        if (e instanceof RestError && e.code === 'HTTP' && (e.status === 403 || e.status === 404)) note = `messages unavailable (HTTP ${e.status})`;
        else throw e;
      }
      if (opts.json) d.out(safeJson(redactValue({ sessionId, title, status, updatedAt, latestAssistant, note })));
      else {
        for (const l of [`title: ${safeText(title)}`, `status: ${safeText(status)}`, `updated: ${safeText(updatedAt ?? '-')}`, `latest: ${safeText(latestAssistant ?? '-', true)}`]) out(l);
        if (note) out(`note: ${note}`);
      }
    } else if (cmd === 'replies') {
      const { sessionId } = ctx;
      const messages = extractMessages((await rest.getMessages(sessionId, { limit: opts.limit })).data).map((m) => ({ role: m?.role || 'unknown', text: msgText(m) }));
      if (opts.json) d.out(safeJson(redactValue({ sessionId, messages })));
      else for (const m of messages) out(`[${safeText(m.role)}] ${safeText(m.text, true)}`);
    } else if (cmd === 'host set') {
      await withState(stateArgv, d, ({ dir: sdir }) =>
        updateJson(pathMod(d.platform).join(sdir, 'config.json'), (cur) => ({ ...(cur ?? {}), hostComputerId: opts.computerId }), d));
      out('host set: ok');
    } else if (cmd === 'send') {
      const done = [];
      let events;
      try {
        events = await withState(stateArgv, d, async ({ dir: sdir }) => {
          for (const target of ctx.targets) {
            done.push(await sendOne(sdir, { target, from: ctx.fromSession, name: ctx.fromName, text: ctx.text }, rest, d));
          }
          return done;
        });
      } catch (err) {
        reportPartial(done, err);
        throw err;
      }
      const now = d.now();
      for (const ev of events) cmdExit = Math.max(cmdExit, sendExitOf(ev, now, d.sentIsSuccess));
      consumed = cmdExit === EXIT.OK || cmdExit === EXIT.PENDING;
      if (opts.json) d.out(safeJson(redactValue({ events: events.map(jsonEvent) })));
      else for (const ev of events) out(formatSendEventLine(ev, now, d.sentIsSuccess));
    } else if (cmd === 'model set') {
      const res = await runModelSet(ctx, {
        sessionId: opts.sessionId, model: ctx.model,
        from: UUID_RE.test(ownId) ? ownId : '-', ownSession,
      });
      if (res.ok) await noteModelChange(ctx, ownId, opts.sessionId, ctx.model);
      cmdExit = res.ok ? EXIT.OK : EXIT.FAIL;
      if (opts.json) {
        d.out(safeJson(redactValue({
          sessionId: opts.sessionId, model: ctx.model,
          result: res.ok ? 'OK' : 'MODEL_FAILED', cause: res.ok ? null : res.cause,
        })));
      } else {
        out(res.ok ? `model set: ok modelId=${safeText(res.modelId)}` : `model set: MODEL_FAILED(${safeText(res.cause)})`);
      }
    } else if (cmd === 'receive') {
      const io = { out, err: (l) => d.err(errLine(l)), safeText, formatEventLine, redact: (v) => redact(v, key) };
      ctx.confirmSeat = confirmSeatLocally;
      const okMsg = parsed.kind === 'msg' && !parsed.damaged;
      const recvRes = (parsed.kind === 'reply' ? await handleSlotReply(ctx, io)
        : okMsg && parsed.typ === 'QUESTION' ? await handleQuestion(ctx, io)
        : okMsg && parsed.typ === 'HANDOFF_OK' ? await handleHandoffOk(ctx, io) : null)
        ?? await runReceive(ctx, io);
      cmdExit = recvRes.exit;
      consumed = recvRes.consumed;
    } else if (cmd === 'handoff') {
      const p = UUID_RE.test(ownId) ? await findActiveMainProject(dir, ownId, d) : null;
      const list = listHandoffEntries(p, d.now().getTime());
      if (opts.json) d.out(safeJson(redactValue({ handoffs: list.map((h) => ({ ...h, ...(markerOf(h) ? { marker: markerOf(h) } : {}) })) })));
      else if (!list.length) out('handoff: none');
      else for (const h of list) {
        const id8 = h.handoffId.slice(0, 8), isM = h.kind === 'main';
        if (h.state === 'OFFER' || h.state === 'RECORD') out(`handoff ${id8} ${h.state}${isM ? ' main' : ''} to=${h.to} until=${h.until}`);
        else {
          const st = h.state === 'STARTING' ? 'UNCLEAR' : h.state, s8 = h.roleId.slice(0, 8).toLowerCase(), mk = markerOf(h);
          const parts = [`handoff ${id8} ${st}`, ...(h.reason ? [`reason=${h.reason}`] : []), isM ? 'main' : `seat=${s8}`, `to=${h.to ?? '-'}`,
            ...(mk ? [`marker=${mk}`] : []), ...(h.startOpen ? ['start=open'] : []), ...(h.archive?.status ? [`archive=${h.archive.status}`] : [])];
          out(parts.join(' '));
        }
      }
    } else if (cmd === 'handoff ask') {
      let r;
      try { r = await commitCommand(); } catch (err) { reportPartial([], err); throw err; }
      const now = d.now();
      cmdExit = sendExitOf(r.ev, now, d.sentIsSuccess);
      if (opts.json) d.out(safeJson(redactValue({ seat: r.slot8, passcode: r.passcode, event: jsonEvent(r.ev) })));
      else {
        if (r.held) out(`event ${r.ev.eventId.slice(0, 8).toLowerCase()} waits until seat ${r.slot8} confirms the main change`);
        else out(formatSendEventLine(r.ev, now, d.sentIsSuccess));
        out(`handoff ask seat=${r.slot8} passcode=${r.passcode}`);
      }
    } else if (cmd === 'handoff main-switch') {
      let r;
      try { r = await commitCommand(); } catch (err) { reportPartial([], err); throw err; }
      cmdExit = exitOf(r.ev);
      if (opts.json) d.out(safeJson(redactValue({ seat: r.slot8, handoffId: r.handoffId, event: jsonEvent(r.ev) })));
      else out(formatEventLine(r.ev, d.now()));
    } else if (cmd === 'handoff new') {
      let r;
      try { r = await commitCommand(); } catch (err) { reportPartial([], err); throw err; }
      const h = r.handoff, id8 = h.handoffId.slice(0, 8), st = h.state === 'STARTING' ? 'UNCLEAR' : h.state;
      cmdExit = r.exit;
      if (opts.json) {
        d.out(safeJson(redactValue({
          handoffId: h.handoffId, seq: h.seq, state: st, reason: h.reason ?? null, to: h.to ?? null,
          ...(r.ev ? { event: jsonEvent(r.ev) } : {}),
        })));
      } else {
        if (r.ev) { out(formatEventLine(r.ev, d.now())); out(`handoff=${id8} successor=${h.to}`); }
        for (const l of r.lines ?? []) out(l);
        out(`handoff ${id8} state=${st}${st === 'DISCARDED' && h.reason ? ` reason=${h.reason}` : ''}`);
      }
    } else if (cmd === 'handoff abort') {
      const r = await commitCommand(), h = r.handoff;
      if (opts.json) d.out(safeJson(redactValue({ handoffId: h.handoffId, state: h.state, reason: h.reason, startOpen: Boolean(h.startOpen), to: h.to ?? null })));
      else { out(`handoff ${h.handoffId.slice(0, 8)}: aborted`); if (r.note) out(r.note); }
    } else if (cmd === 'handoff start' || cmd === 'handoff confirm') {
      let r;
      try { r = await commitCommand(); }
      catch (err) { reportPartial([], err); throw err; }
      cmdExit = exitOf(r.ev);
      if (opts.json) d.out(safeJson(redactValue({ handoffId: r.handoffId, ...(r.seq ? { seq: r.seq } : {}), event: jsonEvent(r.ev) })));
      else {
        out(formatEventLine(r.ev, d.now()));
        out(cmd === 'handoff start' ? `handoff=${r.handoffId.slice(0, 8)}`
          : 'handoff: confirmed; the predecessor stays responsible until the main switches');
        if (r.note) out(r.note);
      }
    } else if (cmd === 'question') {
      let ev;
      try { ev = await commitCommand(); } catch (err) { reportPartial([], err); throw err; }
      const now = d.now();
      cmdExit = sendExitOf(ev, now, d.sentIsSuccess);
      consumed = cmdExit === EXIT.OK || cmdExit === EXIT.PENDING;
      if (opts.json) d.out(safeJson(redactValue(jsonEvent(ev))));
      else out(formatSendEventLine(ev, now, d.sentIsSuccess));
    } else if (cmd === 'questions') {
      const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
      const qs = [...(ctx.proj.questions ?? [])].sort((a, b) =>
        cmp(String(a.receivedAt ?? ''), String(b.receivedAt ?? ''))
        || cmp(String(a.questionId ?? ''), String(b.questionId ?? '')));
      if (opts.json) {
        d.out(safeJson(redactValue({
          questions: qs.map((q) => ({
            questionId: q.questionId, eventId: q.eventId, slot8: q.roleId.slice(0, 8).toLowerCase(),
            roleId: q.roleId, state: q.answer ? 'ANSWERED' : 'OPEN', childName: q.childName,
            text: q.text, receivedAt: q.receivedAt, answer: q.answer ?? null,
          })),
        })));
      } else if (!qs.length) out('questions: none');
      else for (const q of qs) {
        const s8 = q.roleId.slice(0, 8).toLowerCase(), st = q.answer ? 'ANSWERED' : 'OPEN';
        out(safeText(`question ${q.questionId} e=${q.eventId} seat=${s8} ${st} name="${q.childName}"`));
        for (const line of String(q.text ?? '').split('\n')) out(`  ${safeText(line)}`);
        if (q.answer) out(safeText(`  answer source=${q.answer.source} at=${q.answer.answeredAt}`));
      }
    } else if (cmd === 'answer') {
      let r;
      try { r = await commitCommand(); } catch (err) { reportPartial([], err); throw err; }
      const s8 = r.seat.roleId.slice(0, 8).toLowerCase(), now = d.now();
      cmdExit = sendExitOf(r.ev, now, d.sentIsSuccess);
      consumed = cmdExit === EXIT.OK || cmdExit === EXIT.PENDING;
      if (opts.json) {
        d.out(safeJson(redactValue({
          questionId: r.question.questionId, slot8: s8, source: opts.source, event: jsonEvent(r.ev),
        })));
      } else {
        out(safeText(`answer: question=${r.question.questionId} seat=${s8} source=${opts.source}`));
        if (r.held) out(`event ${r.ev.eventId.slice(0, 8).toLowerCase()} waits until seat ${s8} confirms the main change`);
        else out(formatSendEventLine(r.ev, now, d.sentIsSuccess));
      }
    } else if (cmd === 'detach') {
      cmdExit = await runDetach(ctx, { out, safeText });
    } else if (cmd === 'start') {
      const proj = await commitCommand();
      const roleId = proj.main?.roleId ?? '';
      if (opts.json) d.out(safeJson(redactValue({ projectId: proj.projectId, name: proj.name, roleId, status: proj.status })));
      else out(`start: project ${safeText(proj.projectId)} main roleId=${safeText(roleId)} name="${safeText(proj.name)}"`);
    } else if (cmd === 'team add' || cmd.startsWith('team ')) {
      let r;
      try { r = await commitCommand(); } catch (err) {
        reportPartial([], err);
        throw err;
      }
      const s = r.seat, s8 = s.roleId.slice(0, 8).toLowerCase();
      const st = s.state === 'STARTING' ? 'UNCLEAR' : s.state;
      cmdExit = r.exit ?? 0;
      if (cmd === 'team add') consumed = cmdExit === EXIT.OK;
      if (opts.json) {
        const j = cmd === 'team show'
          ? { slot8: s8, roleId: s.roleId, state: st, sessionId: s.sessionId ?? null,
            hostComputerId: s.hostComputerId ?? null, name: s.name,
            candidates: r.candidates, complete: r.complete }
          : { slot8: s8, roleId: s.roleId, state: st, sessionId: s.sessionId ?? null, name: s.name,
            ...(cmd === 'team drop' ? { note: r.note } : s.reason ? { reason: s.reason } : {}),
            ...(r.discardedCopies?.length ? { discardedCopies: r.discardedCopies } : {}) };
        d.out(safeJson(redactValue(j)));
      } else if (cmd === 'team show') {
        const sid = safeText(s.sessionId ?? '-'), host = safeText(s.hostComputerId ?? '-');
        out(`seat ${s8} ${st} session=${sid} host=${host} name="${safeText(s.name)}"`);
        if (r.candidates !== null) {
          for (const c of r.candidates) out(`candidate ${safeText(c.sessionId)} "${safeText(c.title)}"`);
          if (!r.complete) out('search incomplete');
          else if (!r.candidates.length) out('no candidates');
        }
      } else if (cmd === 'team cancel') {
        out(`team cancel: seat ${s8} DISCARDED name="${safeText(s.name)}"`);
      } else {
        out(`${cmd}: seat ${s8} ${st} session=${safeText(s.sessionId ?? '-')} name="${safeText(s.name)}"`);
        for (const cid of r.discardedCopies ?? []) out(`copy ${cid.slice(0, 8)} FAILED(RELEASED)`);
        if (r.ev) out(formatEventLine(r.ev, d.now()));
        if (r.note) out(r.note);
      }
    } else if (cmd === 'archive-self') {
      const r = await commitCommand(); cmdExit = r.archived ? EXIT.OK : EXIT.FAIL;
      if (opts.json) d.out(safeJson(redactValue(
        { archived: r.archived, sessionId: r.sessionId, already: r.already })));
      if (!r.archived) d.err(errLine(`archive-self: archiving not confirmed (${r.reason}); `
        + `archive this session manually in the Factory app: ${r.sessionId}`));
      else if (!opts.json)
        out(`archive-self: ${r.already ? 'already archived' : 'archived'} ${safeText(r.sessionId)}`);
    } else if (cmd === 'project close') {
      const r = await commitCommand();
      if (!r.closed) {
        if (opts.json) d.out(safeJson(redactValue(
          { closed: false, projectId: r.projectId, seats: r.seats, ...(r.releases?.length ? { releases: r.releases } : {}) })));
        else {
          if (r.seats.length) {
            out(`close: project "${safeText(r.name)}" has ${r.seats.length} open seats`);
            for (const s of r.seats)
              out(`close: seat ${s.slot8} ${s.state} name="${safeText(s.name)}": ${safeText(s.way)}`);
          }
          for (const rel of r.releases ?? [])
            out(`release ${rel.ev8} to predecessor ${rel.from8} is still open; run wsr project close again after it ends (at most 60 minutes)`);
        }
        throw new StateError(r.seats.length ? 'OPEN_SEATS' : 'OPEN_RELEASE', EXIT.REJECTED,
          r.seats.length ? 'Project has open seats' : 'Project has open releases');
      }
      if (opts.json) d.out(safeJson(redactValue({ closed: true, projectId: r.projectId })));
      else out(`close: project "${safeText(r.name)}" closed`);
    } else if (cmd === 'uninstall') {
      const r = await commitCommand(); if (r.blocked) rejectUninstall(r.blockers);
      emitLines(r.stdout, (l) => reportLine(safeText(l)));
      emitLines(r.stderr, (l) => d.err(errLine(l)));
      cmdExit = r.ok ? EXIT.OK : EXIT.FAIL;
      if (r.ok) {
        if (r.markError) {
          d.err(errLine(`uninstall: could not write ${UNINSTALL_MARK} (${r.markError}); a tick already running may still finish its work`));
        }
        if (opts.json) d.out(safeJson(redactValue({ uninstalled: true, stateDir: dir })));
        else out(`uninstall: done; state folder kept: ${safeText(dir)}`);
      } else {
        if (opts.json) d.out(safeJson(redactValue({ uninstalled: false, exit: r.exit })));
        d.err(errLine(`uninstall: droid plugin uninstall failed (exit ${r.exit})`));
      }
    }
    if (!opts.dry && consumed && inputFile) await removeMessageFile(inputFile, dir, d);
    if (cmdExit === EXIT.OK) await flushModelCache(dir, d);
    if (d.updateCheck && !opts.dry && !opts.json && !updateNoticeShown
      && ((cmd === 'status' && !opts.target) || cmd === 'start')) {
      const notice = await maybeUpdateNotice(dir, d);
      if (notice) d.err(errLine(notice));
    }
    return ['archive-self', 'project close', 'uninstall'].includes(cmd)
      ? cmdExit : Math.max(cmdExit, reportExit);
  } catch (err) {
    if (err instanceof UsageError) { d.err([`usage: ${err.message}`, ...(err.lines ?? [])].map(errLine).join('\n')); return EXIT.USAGE; }
    if (err instanceof StateError || err instanceof RestError || err instanceof ModelError) {
      d.err(errLine(`${err.code}: ${err.message}`));
      for (const l of err.lines ?? []) d.err(errLine(l));
      return err.exitCode;
    }
    d.err(errLine(`error: ${err?.message ?? String(err)}`));
    return EXIT.FAIL;
  }
}

export function isCliEntrypoint(argv1, moduleUrl, deps = {}) {
  if (!argv1 || typeof argv1 !== 'string') return false;
  const {
    platform = process.platform,
    realpath = realpathSync,
    pathToFileURL: toFileURL = pathToFileURL,
    fileURLToPath: fromFileURL = fileURLToPath,
  } = deps;
  try {
    if (toFileURL(argv1).href === moduleUrl) return true;
  } catch {}
  const resolveReal = (p) => {
    if (typeof realpath?.native === 'function') {
      try { return realpath.native(p); } catch {}
    }
    return realpath(p);
  };
  try {
    const a = resolveReal(argv1);
    const b = resolveReal(fromFileURL(moduleUrl));
    if (platform === 'win32') return a.toLowerCase() === b.toLowerCase();
    return a === b;
  } catch {
    return false;
  }
}

if (isCliEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2), {
    updateCheck: defaultUpdateCheck(fileURLToPath(import.meta.url), CODE_VERSION),
    sentIsSuccess: true,
  });
}
