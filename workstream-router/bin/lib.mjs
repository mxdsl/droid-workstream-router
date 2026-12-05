import fs from 'node:fs';
import { execFileSync as nodeExecFileSync } from 'node:child_process';

export const DEFAULT_API_BASE = 'https://api.factory.ai';
export const VALID_KINDS = Object.freeze(['DELEGATE', 'QUESTION', 'REPLY', 'FYI']);
export const VALID_ENDPOINTS = Object.freeze(['auto', 'execute', 'messages']);
export const VALID_SOURCES = Object.freeze(['auto', 'api', 'space']);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class WsRouterError extends Error {
  constructor(message, { code = 'WS_ROUTER_ERROR', exitCode = 1, details = undefined } = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export class UsageError extends WsRouterError {
  constructor(message, details) {
    super(message, { code: 'USAGE_ERROR', exitCode: 2, details });
  }
}

export class AuthError extends WsRouterError {
  constructor(message, details) {
    super(message, { code: 'AUTH_ERROR', exitCode: 1, details });
  }
}

export class ApiError extends WsRouterError {
  constructor(message, { status = 0, endpoint = '', body = null } = {}) {
    super(message, { code: 'API_ERROR', exitCode: 1, details: { status, endpoint, body } });
    this.status = status;
    this.endpoint = endpoint;
    this.body = body;
  }
}

export class TargetNotFoundError extends WsRouterError {
  constructor(target) {
    super(`No workstream matched "${target}". Run "ws-msg.mjs list" to see available workstreams.`, {
      code: 'TARGET_NOT_FOUND',
      exitCode: 1,
      details: { target },
    });
  }
}

export class AmbiguousTargetError extends WsRouterError {
  constructor(target, candidates) {
    const lines = candidates.map((c) => `  - ${c.sessionId}  ${c.title}`).join('\n');
    super(
      `Target "${target}" matched ${candidates.length} workstreams. Specify a session UUID or a more specific title:\n${lines}`,
      {
        code: 'AMBIGUOUS_TARGET',
        exitCode: 1,
        details: { target, candidates },
      },
    );
    this.candidates = candidates;
  }
}

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function parseEnvContent(content) {
  const result = {};
  if (typeof content !== 'string') return result;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let value = cleaned.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadApiKey({ env = process.env, envFile = undefined, readFileSync = fs.readFileSync } = {}) {
  const fromEnv = typeof env?.FACTORY_API_KEY === 'string' ? env.FACTORY_API_KEY.trim() : '';
  if (fromEnv) return fromEnv;

  const filePath = envFile || (typeof env?.WS_ROUTER_ENV_FILE === 'string' ? env.WS_ROUTER_ENV_FILE.trim() : '');
  if (filePath) {
    let raw;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new AuthError(`Unable to read env file "${filePath}": ${err.message}`);
    }
    const parsed = parseEnvContent(raw);
    const fromFile = typeof parsed.FACTORY_API_KEY === 'string' ? parsed.FACTORY_API_KEY.trim() : '';
    if (fromFile) return fromFile;
    throw new AuthError(`FACTORY_API_KEY was not found in "${filePath}".`);
  }

  return '';
}

function requireApiKey(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    throw new AuthError(
      'Missing FACTORY_API_KEY. Export FACTORY_API_KEY in your environment or set WS_ROUTER_ENV_FILE=/path/to/.env.',
    );
  }
  return apiKey.trim();
}

export function formatMessage({ text, from, fromId, kind } = {}) {
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) {
    throw new UsageError('Message text cannot be empty. Provide text arguments, --file <path>, or "-" for stdin.');
  }

  let normalizedKind = '';
  if (kind !== undefined && kind !== null && String(kind).trim() !== '') {
    normalizedKind = String(kind).trim().toUpperCase();
    if (!VALID_KINDS.includes(normalizedKind)) {
      throw new UsageError(`Invalid --kind "${kind}". Expected one of: ${VALID_KINDS.join(', ')}.`);
    }
  }

  const cleanFrom = typeof from === 'string' ? from.trim() : '';
  const cleanFromId = typeof fromId === 'string' ? fromId.trim() : '';

  if (!cleanFrom && !cleanFromId && !normalizedKind) {
    return body;
  }

  const parts = [];
  if (cleanFrom && cleanFromId) {
    parts.push(`From workstream "${cleanFrom}" (${cleanFromId})`);
  } else if (cleanFrom) {
    parts.push(`From workstream "${cleanFrom}"`);
  } else if (cleanFromId) {
    parts.push(`From workstream (${cleanFromId})`);
  }

  if (normalizedKind) {
    parts.push(normalizedKind);
  }

  const header = `[${parts.join(' | ')}]`;
  return `${header}\n\n${body}`;
}

function normalizeWorkstreamItem(item, source) {
  if (!item || typeof item !== 'object') return null;
  const sessionId = String(
    item.sessionId ||
      item.session_id ||
      item.orchestratorSessionId ||
      item.rootSessionId ||
      item.id ||
      '',
  ).trim();
  if (!sessionId) return null;

  const rawTitle = item.title || item.name || item.workstreamTitle || item.label || '(untitled)';
  const title = String(rawTitle).trim() || '(untitled)';
  const status = String(item.status || item.state || item.runState || 'unknown').trim();
  const waitingOn = item.waitingOn ?? item.waiting_on ?? null;
  const updatedAt = item.updatedAt || item.updated_at || item.lastActivityAt || item.createdAt || null;
  const spaceId = item.spaceId || item.space_id || null;

  return {
    sessionId,
    title,
    status,
    waitingOn,
    updatedAt,
    spaceId,
    source,
  };
}

export function extractWorkstreamItems(payload, source = 'api') {
  const rawList = [];
  const pushArray = (arr) => {
    if (Array.isArray(arr)) {
      for (const item of arr) rawList.push(item);
    }
  };

  if (Array.isArray(payload)) {
    pushArray(payload);
  } else if (payload && typeof payload === 'object') {
    const directKeys = ['workstreams', 'items', 'sessions', 'data'];
    for (const key of directKeys) {
      pushArray(payload[key]);
    }
    const groupedKeys = ['pinned', 'needsAttention', 'active', 'running', 'waiting', 'idle', 'recent', 'other'];
    for (const key of groupedKeys) {
      pushArray(payload[key]);
    }
    if (Array.isArray(payload.sections)) {
      for (const section of payload.sections) {
        if (section && typeof section === 'object') {
          pushArray(section.items);
          pushArray(section.workstreams);
          pushArray(section.sessions);
        }
      }
    }
  }

  const seen = new Set();
  const normalized = [];
  for (const raw of rawList) {
    const entry = normalizeWorkstreamItem(raw, source);
    if (!entry || seen.has(entry.sessionId)) continue;
    seen.add(entry.sessionId);
    normalized.push(entry);
  }
  return normalized;
}

export function extractMessageText(msg) {
  if (!msg) return '';
  if (typeof msg === 'string') return msg;
  if (typeof msg.text === 'string') return msg.text;
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block.text === 'string') return block.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof msg.message === 'string') return msg.message;
  if (msg.message && typeof msg.message === 'object') {
    return extractMessageText(msg.message);
  }
  return '';
}

export function extractMessages(payload) {
  let raw = [];
  if (Array.isArray(payload)) {
    raw = payload;
  } else if (payload && typeof payload === 'object') {
    raw = payload.messages || payload.items || payload.data || [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.map((m) => ({
    id: m.id || m.messageId || null,
    role: m.role || m.sender || m.author || 'unknown',
    createdAt: m.createdAt || m.created_at || m.timestamp || null,
    text: extractMessageText(m),
  }));
}

function sanitizeErrorSnippet(text) {
  if (!text) return '';
  return String(text)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/fk-[A-Za-z0-9._-]+/gi, 'fk-[REDACTED]')
    .slice(0, 300);
}

export async function apiRequest({
  baseUrl = DEFAULT_API_BASE,
  path,
  method = 'GET',
  apiKey,
  body = undefined,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30000,
}) {
  const key = requireApiKey(apiKey);
  const url = `${String(baseUrl || DEFAULT_API_BASE).replace(/\/+$/, '')}${path}`;
  const headers = {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let controller;
  let timer;
  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    init.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw new ApiError(`Network error calling ${method} ${path}: ${err.message}`, {
      status: 0,
      endpoint: path,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }

  const rawText = await res.text();
  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const serverMsg =
      (data && (data.error?.message || data.message || data.error)) || sanitizeErrorSnippet(rawText) || res.statusText;
    if (res.status === 401) {
      throw new AuthError(`Authentication failed (HTTP 401) on ${method} ${path}: check FACTORY_API_KEY.`, {
        status: 401,
        endpoint: path,
      });
    }
    throw new ApiError(`HTTP ${res.status} on ${method} ${path}: ${serverMsg}`, {
      status: res.status,
      endpoint: path,
      body: data,
    });
  }

  return { status: res.status, data, rawText, endpoint: path };
}

export function listViaDroidSpace({ search = '', limit = 50, execFileSyncImpl = nodeExecFileSync } = {}) {
  const pageLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  let spaceOut;
  try {
    spaceOut = execFileSyncImpl('droid', ['space', 'list', '--limit', String(pageLimit)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    throw new WsRouterError(`Failed to run "droid space list": ${err.message}`, { code: 'SPACE_CLI_ERROR' });
  }

  let parsedSpaces;
  try {
    parsedSpaces = JSON.parse(spaceOut);
  } catch {
    throw new WsRouterError('Unexpected non-JSON output from "droid space list".', { code: 'SPACE_CLI_ERROR' });
  }

  const spaces = Array.isArray(parsedSpaces?.items) ? parsedSpaces.items : [];
  const q = search ? search.toLowerCase() : '';
  const results = [];

  for (const space of spaces) {
    const rawName = String(space.name || '').trim();
    const displayTitle = rawName.replace(/^Workstream:\s*/i, '').trim() || rawName || '(untitled)';
    if (q && !displayTitle.toLowerCase().includes(q) && !String(space.id || '').toLowerCase().includes(q)) {
      continue;
    }

    let rootSessionId = null;
    let updatedAt = space.updatedAt || space.createdAt || null;
    try {
      const sessOut = execFileSyncImpl(
        'droid',
        ['space', 'session', 'list', space.id, '--parent', 'root', '--limit', '5'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const parsedSess = JSON.parse(sessOut);
      const items = Array.isArray(parsedSess?.items) ? parsedSess.items : [];
      const root = items.find((s) => !s.parentSessionId) || items[0];
      if (root?.sessionId) {
        rootSessionId = root.sessionId;
        updatedAt = root.updatedAt || updatedAt;
      }
    } catch {
      // Skip spaces where sessions cannot be listed
    }

    if (!rootSessionId) continue;
    results.push({
      sessionId: rootSessionId,
      title: displayTitle,
      status: 'unknown',
      waitingOn: null,
      updatedAt,
      spaceId: space.id,
      source: 'space',
    });

    if (limit && results.length >= limit) break;
  }

  return results;
}

function filterAndLimitWorkstreams(items, { search = '', limit = undefined } = {}) {
  let out = items;
  if (search) {
    const q = search.toLowerCase();
    out = out.filter(
      (w) => w.title.toLowerCase().includes(q) || w.sessionId.toLowerCase().includes(q),
    );
  }
  if (limit !== undefined && limit !== null) {
    const n = Number(limit);
    if (Number.isFinite(n) && n > 0) {
      out = out.slice(0, n);
    }
  }
  return out;
}

export async function listWorkstreams(
  { apiKey, baseUrl = DEFAULT_API_BASE, search = '', limit = undefined, source = 'auto' } = {},
  deps = {},
) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const execFileSyncImpl = deps.execFileSync || nodeExecFileSync;

  if (!VALID_SOURCES.includes(source)) {
    throw new UsageError(`Invalid --source "${source}". Expected one of: ${VALID_SOURCES.join(', ')}.`);
  }

  if (source === 'space') {
    const spaceItems = listViaDroidSpace({ search, limit: limit || 50, execFileSyncImpl });
    return {
      source: 'space',
      endpoint: 'droid space list',
      items: filterAndLimitWorkstreams(spaceItems, { search, limit }),
    };
  }

  const key = requireApiKey(apiKey);
  const endpoints = [
    { path: '/api/v0/sessions/workstreams/home', sourceTag: 'api:home' },
    { path: '/api/v0/sessions/workstreams', sourceTag: 'api:workstreams' },
  ];

  let lastFallbackErr = null;
  for (const ep of endpoints) {
    try {
      const res = await apiRequest({ baseUrl, path: ep.path, method: 'GET', apiKey: key, fetchImpl });
      const items = extractWorkstreamItems(res.data, ep.sourceTag);
      return {
        source: ep.sourceTag,
        endpoint: ep.path,
        items: filterAndLimitWorkstreams(items, { search, limit }),
      };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      if (err instanceof ApiError && [403, 404, 405, 501].includes(err.status)) {
        lastFallbackErr = err;
        continue;
      }
      throw err;
    }
  }

  if (source === 'auto') {
    try {
      const spaceItems = listViaDroidSpace({ search, limit: limit || 50, execFileSyncImpl });
      return {
        source: 'space',
        endpoint: 'droid space list',
        fallbackReason: lastFallbackErr ? lastFallbackErr.message : undefined,
        items: filterAndLimitWorkstreams(spaceItems, { search, limit }),
      };
    } catch {
      if (lastFallbackErr) throw lastFallbackErr;
    }
  }

  throw lastFallbackErr || new ApiError('Unable to list workstreams from Factory API.', { status: 0 });
}

export async function resolveTarget(target, opts = {}, deps = {}) {
  const raw = typeof target === 'string' ? target.trim() : '';
  if (!raw) {
    throw new UsageError('Missing <target> argument (workstream session UUID or title).');
  }

  if (isUuid(raw)) {
    return {
      sessionId: raw,
      title: null,
      spaceId: null,
      matchedBy: 'uuid',
    };
  }

  const listed = await listWorkstreams(
    {
      apiKey: opts.apiKey,
      baseUrl: opts.baseUrl,
      source: opts.source || 'auto',
    },
    deps,
  );

  const q = raw.toLowerCase();
  const exactMatches = listed.items.filter((w) => w.title.toLowerCase() === q);
  if (exactMatches.length === 1) {
    return { ...exactMatches[0], matchedBy: 'exact-title' };
  }
  if (exactMatches.length > 1) {
    throw new AmbiguousTargetError(raw, exactMatches);
  }

  const substringMatches = listed.items.filter((w) => w.title.toLowerCase().includes(q));
  if (substringMatches.length === 1) {
    return { ...substringMatches[0], matchedBy: 'title-substring' };
  }
  if (substringMatches.length > 1) {
    throw new AmbiguousTargetError(raw, substringMatches);
  }

  throw new TargetNotFoundError(raw);
}

async function dispatchSend({ sessionId, formattedMessage, endpoint = 'auto', apiKey, baseUrl, fetchImpl }) {
  if (!VALID_ENDPOINTS.includes(endpoint)) {
    throw new UsageError(`Invalid --endpoint "${endpoint}". Expected one of: ${VALID_ENDPOINTS.join(', ')}.`);
  }

  const sendExecute = async () => {
    const res = await apiRequest({
      baseUrl,
      path: '/api/v0/droid/execute',
      method: 'POST',
      apiKey,
      body: {
        prompt: formattedMessage,
        target: { kind: 'session', sessionId },
      },
      fetchImpl,
    });
    return { endpoint: '/api/v0/droid/execute', status: res.status, response: res.data };
  };

  const sendMessages = async () => {
    const path = `/api/v0/sessions/${encodeURIComponent(sessionId)}/messages`;
    const res = await apiRequest({
      baseUrl,
      path,
      method: 'POST',
      apiKey,
      body: { text: formattedMessage },
      fetchImpl,
    });
    return { endpoint: path, status: res.status, response: res.data };
  };

  if (endpoint === 'execute') {
    return await sendExecute();
  }
  if (endpoint === 'messages') {
    return await sendMessages();
  }

  // In auto mode, prefer /sessions/{id}/messages (returns immediately even when the
  // target session is busy/running) and fall back to /droid/execute if messages is gated.
  try {
    return await sendMessages();
  } catch (err) {
    if (err instanceof AuthError) throw err;
    if (err instanceof ApiError && [400, 403, 404, 405, 501].includes(err.status)) {
      return await sendExecute();
    }
    throw err;
  }
}

export async function sendMessage(
  {
    target,
    text,
    from,
    fromId,
    kind,
    endpoint = 'auto',
    dry = false,
    apiKey,
    baseUrl = DEFAULT_API_BASE,
    source = 'auto',
  } = {},
  deps = {},
) {
  if (!VALID_ENDPOINTS.includes(endpoint)) {
    throw new UsageError(`Invalid --endpoint "${endpoint}". Expected one of: ${VALID_ENDPOINTS.join(', ')}.`);
  }

  const formattedMessage = formatMessage({ text, from, fromId, kind });
  const resolved = await resolveTarget(target, { apiKey, baseUrl, source }, deps);

  const plannedEndpoint =
    endpoint === 'execute'
      ? '/api/v0/droid/execute'
      : `/api/v0/sessions/${encodeURIComponent(resolved.sessionId)}/messages`;

  // Strictly check --dry BEFORE any write HTTP call
  if (dry) {
    return {
      dryRun: true,
      sent: false,
      target: resolved,
      endpoint: plannedEndpoint,
      endpointMode: endpoint,
      message: formattedMessage,
    };
  }

  const fetchImpl = deps.fetch || globalThis.fetch;
  const result = await dispatchSend({
    sessionId: resolved.sessionId,
    formattedMessage,
    endpoint,
    apiKey,
    baseUrl,
    fetchImpl,
  });

  return {
    dryRun: false,
    sent: true,
    target: resolved,
    endpoint: result.endpoint,
    status: result.status,
    message: formattedMessage,
    response: result.response,
  };
}

export async function getStatus(
  { target, apiKey, baseUrl = DEFAULT_API_BASE, source = 'auto' } = {},
  deps = {},
) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const key = requireApiKey(apiKey);
  const resolved = await resolveTarget(target, { apiKey: key, baseUrl, source }, deps);
  const sessionPath = `/api/v0/sessions/${encodeURIComponent(resolved.sessionId)}`;

  const sessionRes = await apiRequest({
    baseUrl,
    path: sessionPath,
    method: 'GET',
    apiKey: key,
    fetchImpl,
  });

  const s = sessionRes.data?.session || sessionRes.data || {};
  const spaceId = s.spaceId || s.space_id || resolved.spaceId || null;

  let latestAssistant = null;
  let messagesNote = null;
  const messagesPath = `/api/v0/sessions/${encodeURIComponent(resolved.sessionId)}/messages?role=assistant&limit=5`;

  try {
    const msgRes = await apiRequest({
      baseUrl,
      path: messagesPath,
      method: 'GET',
      apiKey: key,
      fetchImpl,
    });
    const msgs = extractMessages(msgRes.data);
    const assistantMsgs = msgs.filter((m) => (m.role === 'assistant' || m.role === 'unknown') && m.text.trim());
    const pool = assistantMsgs.length > 0 ? assistantMsgs : msgs.filter((m) => m.text.trim());
    if (pool.length > 0) {
      const toEpoch = (v) => {
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (typeof v === 'string') {
          const parsed = Date.parse(v);
          if (Number.isFinite(parsed)) return parsed;
        }
        return null;
      };
      const withTime = pool.map((m, idx) => ({ m, idx, ts: toEpoch(m.createdAt) }));
      if (withTime.some((x) => x.ts !== null)) {
        withTime.sort((a, b) => (b.ts ?? -Infinity) - (a.ts ?? -Infinity));
        latestAssistant = withTime[0].m;
      } else {
        latestAssistant = pool[pool.length - 1];
      }
    }
  } catch (err) {
    if (err instanceof ApiError && [403, 404].includes(err.status)) {
      const spaceHint = spaceId
        ? `droid space session read ${spaceId} ${resolved.sessionId}`
        : `droid space session read <spaceId> ${resolved.sessionId}`;
      messagesNote = `Messages endpoint unavailable (HTTP ${err.status}). Use "${spaceHint}" if this workstream uses a shared space.`;
    } else if (err instanceof AuthError) {
      throw err;
    } else {
      messagesNote = `Could not fetch latest assistant message: ${err.message}`;
    }
  }

  return {
    sessionId: resolved.sessionId,
    title: s.title || s.name || resolved.title || '(untitled)',
    status: s.status || s.state || s.runState || 'unknown',
    waitingOn: s.waitingOn ?? s.waiting_on ?? null,
    updatedAt: s.updatedAt || s.updated_at || s.lastActivityAt || null,
    createdAt: s.createdAt || s.created_at || null,
    spaceId,
    endpoint: sessionPath,
    latestAssistant,
    messagesNote,
  };
}

export async function getReplies(
  { target, limit = 10, apiKey, baseUrl = DEFAULT_API_BASE, source = 'auto' } = {},
  deps = {},
) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const key = requireApiKey(apiKey);
  const resolved = await resolveTarget(target, { apiKey: key, baseUrl, source }, deps);
  const n = Number(limit);
  if (!Number.isFinite(n) || n < 1) {
    throw new UsageError(`Invalid --limit "${limit}". Expected a positive integer.`);
  }

  const messagesPath = `/api/v0/sessions/${encodeURIComponent(resolved.sessionId)}/messages?limit=${Math.floor(n)}`;
  try {
    const res = await apiRequest({
      baseUrl,
      path: messagesPath,
      method: 'GET',
      apiKey: key,
      fetchImpl,
    });
    return {
      sessionId: resolved.sessionId,
      title: resolved.title,
      endpoint: messagesPath,
      messages: extractMessages(res.data),
    };
  } catch (err) {
    if (err instanceof ApiError && [403, 404].includes(err.status)) {
      const spaceHint = resolved.spaceId
        ? `droid space session read ${resolved.spaceId} ${resolved.sessionId}`
        : `droid space session read <spaceId> ${resolved.sessionId}`;
      throw new ApiError(
        `Messages endpoint unavailable (HTTP ${err.status}) for session ${resolved.sessionId}. ` +
          `Your organization or token may not expose the REST messages endpoint; try "${spaceHint}".`,
        { status: err.status, endpoint: messagesPath },
      );
    }
    throw err;
  }
}

export async function broadcastMessage(
  {
    match = '',
    all = false,
    text,
    from,
    fromId,
    kind,
    endpoint = 'auto',
    dry = false,
    apiKey,
    baseUrl = DEFAULT_API_BASE,
    source = 'auto',
  } = {},
  deps = {},
) {
  if (!all && (!match || !String(match).trim())) {
    throw new UsageError(
      'Broadcast requires either --match <pattern> or --all to prevent accidental sends.',
    );
  }
  if (!VALID_ENDPOINTS.includes(endpoint)) {
    throw new UsageError(`Invalid --endpoint "${endpoint}". Expected one of: ${VALID_ENDPOINTS.join(', ')}.`);
  }

  const formattedMessage = formatMessage({ text, from, fromId, kind });
  const listed = await listWorkstreams(
    {
      apiKey,
      baseUrl,
      source,
    },
    deps,
  );

  const pattern = all ? '' : String(match).trim();
  let targets = listed.items;
  if (pattern) {
    let re = null;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      re = null;
    }
    const lower = pattern.toLowerCase();
    targets = listed.items.filter((w) =>
      re ? re.test(w.title) || re.test(w.sessionId) : w.title.toLowerCase().includes(lower) || w.sessionId.toLowerCase().includes(lower),
    );
  }
  const plannedEndpoint =
    endpoint === 'execute' ? '/api/v0/droid/execute' : '/api/v0/sessions/{sessionId}/messages';

  // Strictly check --dry BEFORE any write HTTP call
  if (dry) {
    return {
      dryRun: true,
      sentCount: 0,
      failedCount: 0,
      endpoint: plannedEndpoint,
      message: formattedMessage,
      targets,
      results: targets.map((t) => ({
        sessionId: t.sessionId,
        title: t.title,
        ok: true,
        dryRun: true,
      })),
    };
  }

  const fetchImpl = deps.fetch || globalThis.fetch;
  const results = [];
  let sentCount = 0;
  let failedCount = 0;

  for (const t of targets) {
    try {
      const res = await dispatchSend({
        sessionId: t.sessionId,
        formattedMessage,
        endpoint,
        apiKey,
        baseUrl,
        fetchImpl,
      });
      sentCount += 1;
      results.push({
        sessionId: t.sessionId,
        title: t.title,
        ok: true,
        endpoint: res.endpoint,
        status: res.status,
      });
    } catch (err) {
      failedCount += 1;
      results.push({
        sessionId: t.sessionId,
        title: t.title,
        ok: false,
        error: err.message,
      });
    }
  }

  return {
    dryRun: false,
    sentCount,
    failedCount,
    message: formattedMessage,
    targets,
    results,
  };
}

const VALUE_FLAGS = new Set([
  'search',
  'limit',
  'file',
  'from',
  'from-id',
  'kind',
  'endpoint',
  'match',
  'source',
  'env-file',
  'base-url',
]);

const BOOL_FLAGS = new Set(['json', 'dry', 'all', 'help']);

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const flags = {};
  const positional = [];
  let command = null;
  let stopFlags = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];

    if (stopFlags) {
      positional.push(token);
      continue;
    }

    if (token === '--') {
      stopFlags = true;
      continue;
    }

    if (token === '-h') {
      flags.help = true;
      continue;
    }

    if (token === '-') {
      positional.push(token);
      continue;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const flagName = eqIdx > -1 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineVal = eqIdx > -1 ? token.slice(eqIdx + 1) : undefined;

      if (BOOL_FLAGS.has(flagName)) {
        if (inlineVal !== undefined) {
          flags[flagName] = inlineVal !== 'false' && inlineVal !== '0';
        } else {
          flags[flagName] = true;
        }
        continue;
      }

      if (VALUE_FLAGS.has(flagName)) {
        if (inlineVal !== undefined) {
          flags[flagName] = inlineVal;
        } else {
          if (i + 1 >= args.length) {
            throw new UsageError(`Flag --${flagName} requires a value.`);
          }
          i += 1;
          flags[flagName] = args[i];
        }
        continue;
      }

      throw new UsageError(`Unknown flag "--${flagName}". Run "ws-msg.mjs help" for usage.`);
    }

    if (!command) {
      command = token;
    } else {
      positional.push(token);
    }
  }

  return { command, flags, positional };
}

export function getHelpText() {
  return `ws-msg.mjs - Cross-workstream messaging & routing CLI (zero npm dependencies)

Usage:
  ws-msg.mjs list [--search <text>] [--limit <n>] [--source <auto|api|space>] [--json]
  ws-msg.mjs send <target> [text...] [options]
  ws-msg.mjs status <target> [--json]
  ws-msg.mjs replies <target> [--limit <n>] [--json]
  ws-msg.mjs broadcast (--match <pattern> | --all) [text...] [options]
  ws-msg.mjs help

Send / Broadcast options:
  --dry                         Preview resolved target(s) and payload without sending
  --file <path>                 Read message body from a UTF-8 file
  -                             Read message body from stdin
  --from <name>                 Sender workstream name for message header
  --from-id <id>                Sender session UUID for message header
  --kind <DELEGATE|QUESTION|REPLY|FYI>
                                Message kind tag for routing & anti-loop rules
  --endpoint <auto|execute|messages>
                                Delivery endpoint (default: auto)
  --json                        Output machine-readable JSON

Global options:
  --env-file <path>             Optional .env file containing FACTORY_API_KEY
  --base-url <url>              Override Factory API base URL (default: ${DEFAULT_API_BASE})
  --source <auto|api|space>     Discovery source (default: auto)
  -h, --help                    Show this help message

Environment:
  FACTORY_API_KEY               Factory API key (required for REST API calls)
  WS_ROUTER_ENV_FILE            Optional path to a .env file with FACTORY_API_KEY
  FACTORY_API_BASE              Optional API base URL override
`;
}

async function resolveInputText({ positional, file, readFileSync, readStdin }) {
  if (file) {
    try {
      return readFileSync(file, 'utf8');
    } catch (err) {
      throw new UsageError(`Unable to read --file "${file}": ${err.message}`);
    }
  }
  if (positional.length === 1 && positional[0] === '-') {
    return await readStdin();
  }
  return positional.join(' ');
}

function defaultReadStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}

function formatTimestamp(ts) {
  if (ts === null || ts === undefined || ts === '') return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? String(ts) : d.toISOString();
  }
  return String(ts);
}

function formatListHuman(res) {
  if (!res.items.length) {
    return `No workstreams found (source: ${res.source}).\n`;
  }
  const lines = [`Workstreams (${res.items.length}, source: ${res.source}):`];
  for (const w of res.items) {
    const waitStr = w.waitingOn ? ` | waitingOn: ${w.waitingOn}` : '';
    const upd = formatTimestamp(w.updatedAt);
    const updStr = upd ? ` | updated: ${upd}` : '';
    lines.push(`- ${w.sessionId}  [${w.status}]  ${w.title}${waitStr}${updStr}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatSendHuman(res) {
  const targetLabel = res.target.title
    ? `${res.target.title} (${res.target.sessionId})`
    : res.target.sessionId;
  if (res.dryRun) {
    return [
      `[DRY RUN] Would send message (no network write performed)`,
      `Target:   ${targetLabel}`,
      `Endpoint: POST ${res.endpoint} (mode: ${res.endpointMode})`,
      `Message:`,
      `---`,
      res.message,
      `---`,
      '',
    ].join('\n');
  }
  const msgId = res.response?.messageId ? ` [messageId: ${res.response.messageId}]` : '';
  return `Sent to ${targetLabel} via POST ${res.endpoint} (HTTP ${res.status})${msgId}.\n`;
}

function formatStatusHuman(res) {
  const lines = [
    `Session:   ${res.sessionId}`,
    `Title:     ${res.title}`,
    `Status:    ${res.status}`,
    `WaitingOn: ${res.waitingOn ?? 'none'}`,
    `UpdatedAt: ${formatTimestamp(res.updatedAt) ?? 'unknown'}`,
  ];
  if (res.spaceId) lines.push(`SpaceId:   ${res.spaceId}`);
  if (res.latestAssistant?.text) {
    const preview = res.latestAssistant.text.slice(0, 600);
    lines.push(`Latest assistant message:`);
    lines.push(`---`);
    lines.push(preview);
    lines.push(`---`);
  } else if (res.messagesNote) {
    lines.push(`Note:      ${res.messagesNote}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatRepliesHuman(res) {
  if (!res.messages.length) {
    return `No messages found for ${res.sessionId}.\n`;
  }
  const lines = [`Messages for ${res.title || res.sessionId} (${res.messages.length}):`];
  for (const m of res.messages) {
    const ts = m.createdAt ? ` (${formatTimestamp(m.createdAt)})` : '';
    lines.push(`\n[${m.role}]${ts}`);
    lines.push(m.text || '(empty)');
  }
  return `${lines.join('\n')}\n`;
}

function formatBroadcastHuman(res) {
  if (!res.targets.length) {
    return `No workstreams matched broadcast filter (0 targets).\n`;
  }
  if (res.dryRun) {
    const lines = [
      `[DRY RUN] Would broadcast to ${res.targets.length} workstream(s) (no network write performed)`,
      `Endpoint: POST ${res.endpoint}`,
      `Targets:`,
      ...res.targets.map((t) => `  - ${t.sessionId}  ${t.title}`),
      `Message:`,
      `---`,
      res.message,
      `---`,
      '',
    ];
    return lines.join('\n');
  }
  const lines = [
    `Broadcast complete: ${res.sentCount} sent, ${res.failedCount} failed (out of ${res.targets.length}).`,
  ];
  for (const r of res.results) {
    lines.push(
      r.ok
        ? `  [OK]   ${r.sessionId}  ${r.title} (${r.endpoint})`
        : `  [FAIL] ${r.sessionId}  ${r.title}: ${r.error}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function runCli(argv, deps = {}) {
  const env = deps.env || process.env;
  const readFileSync = deps.readFileSync || fs.readFileSync;
  const readStdin = deps.readStdin || defaultReadStdin;
  const writeOut = deps.stdout || ((s) => process.stdout.write(s));
  const writeErr = deps.stderr || ((s) => process.stderr.write(s));

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    writeErr(`Error: ${err.message}\n`);
    return err.exitCode || 2;
  }

  const { command, flags, positional } = parsed;

  if (flags.help || !command || command === 'help') {
    writeOut(getHelpText());
    return 0;
  }

  const baseUrl = flags['base-url'] || env.FACTORY_API_BASE || DEFAULT_API_BASE;
  const source = flags.source || 'auto';
  const asJson = Boolean(flags.json);

  try {
    const apiKey = loadApiKey({ env, envFile: flags['env-file'], readFileSync });

    if (command === 'list') {
      const limit = flags.limit !== undefined ? Number(flags.limit) : undefined;
      if (flags.limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
        throw new UsageError(`Invalid --limit "${flags.limit}". Expected a positive integer.`);
      }
      const res = await listWorkstreams(
        { apiKey, baseUrl, search: flags.search || '', limit, source },
        deps,
      );
      writeOut(asJson ? `${JSON.stringify(res, null, 2)}\n` : formatListHuman(res));
      return 0;
    }

    if (command === 'send') {
      const [target, ...rest] = positional;
      if (!target) {
        throw new UsageError('Usage: ws-msg.mjs send <target> [text...] [--dry] [--file <path> | -]');
      }
      const text = await resolveInputText({
        positional: rest,
        file: flags.file,
        readFileSync,
        readStdin,
      });
      const res = await sendMessage(
        {
          target,
          text,
          from: flags.from,
          fromId: flags['from-id'],
          kind: flags.kind,
          endpoint: flags.endpoint || 'auto',
          dry: Boolean(flags.dry),
          apiKey,
          baseUrl,
          source,
        },
        deps,
      );
      writeOut(asJson ? `${JSON.stringify(res, null, 2)}\n` : formatSendHuman(res));
      return 0;
    }

    if (command === 'status') {
      const [target] = positional;
      if (!target) {
        throw new UsageError('Usage: ws-msg.mjs status <target> [--json]');
      }
      const res = await getStatus({ target, apiKey, baseUrl, source }, deps);
      writeOut(asJson ? `${JSON.stringify(res, null, 2)}\n` : formatStatusHuman(res));
      return 0;
    }

    if (command === 'replies') {
      const [target] = positional;
      if (!target) {
        throw new UsageError('Usage: ws-msg.mjs replies <target> [--limit <n>] [--json]');
      }
      const limit = flags.limit !== undefined ? Number(flags.limit) : 10;
      const res = await getReplies({ target, limit, apiKey, baseUrl, source }, deps);
      writeOut(asJson ? `${JSON.stringify(res, null, 2)}\n` : formatRepliesHuman(res));
      return 0;
    }

    if (command === 'broadcast') {
      const text = await resolveInputText({
        positional,
        file: flags.file,
        readFileSync,
        readStdin,
      });
      const res = await broadcastMessage(
        {
          match: flags.match || '',
          all: Boolean(flags.all),
          text,
          from: flags.from,
          fromId: flags['from-id'],
          kind: flags.kind,
          endpoint: flags.endpoint || 'auto',
          dry: Boolean(flags.dry),
          apiKey,
          baseUrl,
          source,
        },
        deps,
      );
      writeOut(asJson ? `${JSON.stringify(res, null, 2)}\n` : formatBroadcastHuman(res));
      return res.failedCount > 0 ? 1 : 0;
    }

    throw new UsageError(`Unknown command "${command}". Run "ws-msg.mjs help" for usage.`);
  } catch (err) {
    if (asJson) {
      const payload = {
        error: err.message,
        code: err.code || 'ERROR',
        ...(err.details ? { details: err.details } : {}),
      };
      writeErr(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      writeErr(`Error: ${err.message}\n`);
    }
    return err.exitCode || 1;
  }
}
