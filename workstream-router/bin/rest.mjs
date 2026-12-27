export const DEFAULT_API_BASE = 'https://api.factory.ai';
export const DEFAULT_TIMEOUT_MS = 30000;
export const FALLBACK_STATUSES = [400, 403, 404, 405, 501];
const EMPTY_OK_METHODS = new Set(['POST', 'PATCH', 'DELETE']);
export const UNSAFE_CHAR_RE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export class RestError extends Error {
  constructor(code, message, { status = 0, endpoint = '', errno = null } = {}) {
    super(message);
    Object.assign(this, { name: 'RestError', code, status, endpoint, errno, exitCode: code === 'BAD_BASE' ? 2 : 1 });
  }
}

function resolveBase(env) {
  const raw = typeof env?.FACTORY_API_BASE_URL === 'string' ? env.FACTORY_API_BASE_URL.trim() : '';
  if (!raw) return DEFAULT_API_BASE;
  let u;
  try { u = new URL(raw); } catch { throw new RestError('BAD_BASE', 'Invalid FACTORY_API_BASE_URL'); }
  if (u.protocol !== 'https:') throw new RestError('BAD_BASE', 'FACTORY_API_BASE_URL must use https:');
  // Endpoints are appended to this text. The raw text also shows an empty `?` or `#`, which URL reports as absent.
  if (u.username || u.password || /[?#]/.test(raw)) {
    throw new RestError('BAD_BASE', 'FACTORY_API_BASE_URL must not contain a query, a fragment or credentials');
  }
  return u.toString().replace(/\/+$/, '');
}

function resolveKey(env, endpoint = '') {
  const key = typeof env?.FACTORY_API_KEY === 'string' ? env.FACTORY_API_KEY.trim() : '';
  if (!key) throw new RestError('NO_KEY', 'FACTORY_API_KEY is not set', { endpoint });
  try { new Headers({ Authorization: `Bearer ${key}` }); } catch {
    throw new RestError('NO_KEY', 'FACTORY_API_KEY is not a valid HTTP header value', { endpoint });
  }
  return key;
}

const KEY_SEP = '(?:[\\s\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\ufffd]|\\\\[nrtbf]|\\\\u[0-9a-fA-F]{4})*';
const KEY_CACHE_MAX = 8;
const keyMatcherCache = new Map();
const getKeyMatcher = (k) => {
  const hit = keyMatcherCache.get(k);
  if (hit) {
    keyMatcherCache.delete(k);
    keyMatcherCache.set(k, hit);
    return hit;
  }
  const chars = [...k];
  const entry = {
    re: new RegExp(chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(KEY_SEP), 'gu'),
    first: chars[0],
  };
  if (keyMatcherCache.size >= KEY_CACHE_MAX) {
    keyMatcherCache.delete(keyMatcherCache.keys().next().value);
  }
  keyMatcherCache.set(k, entry);
  return entry;
};
const redactKey = (s, key) => {
  const k = typeof key === 'string' ? key.trim() : '';
  if (!k || !s || s.length < k.length) return s;
  const { re, first } = getKeyMatcher(k);
  if (!s.includes(first)) return s;
  re.lastIndex = 0;
  return s.replace(re, '[REDACTED]');
};
const redactTokens = (s) => s
  .replace(/Bearer\s+(?:\[REDACTED\]|[^\s"',;)\]}]+)/gi, '[REDACTED]')
  .replace(/\bfk-[^\s"',;)\]}]+/g, '[REDACTED]');
export const redact = (text, key) => redactTokens(redactKey(String(text ?? ''), key));
const sanitize = (text, key) => redactTokens(
  redactKey(String(text ?? ''), key).replace(UNSAFE_CHAR_RE, (c) => (c === '\t' || c === '\n' || c === '\r' ? c : '')),
).replace(/\s+/g, ' ').trim().slice(0, 200);

const extractText = (data, raw) =>
  (data && typeof data === 'object' && [data.error?.message, data.message, data.error].find((v) => typeof v === 'string' && v.trim())) || raw || '';

export function createRest({
  fetch: fetchImpl = globalThis.fetch, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS,
  setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout,
} = {}) {
  const base = resolveBase(env);

  async function request(method, path, { query, body } = {}) {
    const endpoint = `/api/v0${path}`;
    const key = resolveKey(env, endpoint);
    const qs = query ? Object.entries(query).filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&') : '';
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
    const ac = new AbortController(), init = { method, headers, signal: ac.signal };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    let timedOut = false, res, raw;
    const timer = setTimer(() => { timedOut = true; ac.abort(); }, timeoutMs);
    try {
      res = await fetchImpl(`${base}${endpoint}${qs ? `?${qs}` : ''}`, init);
      raw = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
    } catch (err) {
      if (timedOut || ac.signal.aborted || err?.name === 'AbortError') {
        throw new RestError('TIMEOUT', `Request timed out on ${method} ${endpoint}`, { status: 0, endpoint });
      }
      throw new RestError('NETWORK', `Network error on ${method} ${endpoint}: ${sanitize(err?.message || 'failed', key)}`, {
        status: 0, endpoint, errno: err?.cause?.code ?? err?.code ?? null,
      });
    } finally { clearTimer(timer); }
    const ok = typeof res.ok === 'boolean' ? res.ok : res.status >= 200 && res.status < 300;
    if (!ok) {
      let data = null;
      try { if (raw) data = JSON.parse(raw); } catch {}
      if (res.status === 401) throw new RestError('AUTH', `HTTP 401 on ${method} ${endpoint}: authentication failed (check FACTORY_API_KEY)`, { status: 401, endpoint });
      throw new RestError('HTTP', `HTTP ${res.status} on ${method} ${endpoint}: ${sanitize(extractText(data, raw), key)}`, { status: res.status, endpoint });
    }
    const text = typeof raw === 'string' ? raw : '';
    if (!text.trim()) {
      if (res.status === 204 || EMPTY_OK_METHODS.has(String(method).toUpperCase())) return { status: res.status, data: null };
      throw new RestError('INVALID_JSON', `Invalid JSON in HTTP ${res.status} on ${method} ${endpoint}: empty response body`, { status: res.status, endpoint });
    }
    let data;
    try { data = JSON.parse(text); } catch {
      const excerpt = sanitize(text, key);
      throw new RestError('INVALID_JSON', `Invalid JSON in HTTP ${res.status} on ${method} ${endpoint}${excerpt ? `: ${excerpt}` : ''}`, { status: res.status, endpoint });
    }
    return { status: res.status, data };
  }

  const enc = encodeURIComponent;
  const postMessage = (id, text) => request('POST', `/sessions/${enc(id)}/messages`, { body: { text } });
  const execute = (id, text) => request('POST', '/droid/execute', { body: { prompt: text, target: { kind: 'session', sessionId: id } } });

  return {
    preflight: () => { resolveBase(env); resolveKey(env); },
    getHome: (query) => request('GET', '/sessions/workstreams/home', { query }),
    listWorkstreams: (query) => request('GET', '/sessions/workstreams', { query }),
    getSession: (id, { computerId } = {}) => request('GET', `/sessions/${enc(id)}`, { query: { computerId } }),
    getMessages: (id, query = { limit: 50 }) => request('GET', `/sessions/${enc(id)}/messages`, { query }),
    getComputers: () => request('GET', '/computers'),
    createWorkstream: (body) => request('POST', '/sessions/workstreams', { body }),
    postMessage,
    execute,
    async send(id, text) {
      try { return { endpoint: 'messages', status: (await postMessage(id, text)).status }; } catch (err) {
        if (err instanceof RestError && err.code === 'HTTP' && FALLBACK_STATUSES.includes(err.status)) {
          try { return { endpoint: 'execute', status: (await execute(id, text)).status, fallbackFrom: err.status }; }
          catch (err2) { if (err2 instanceof RestError) err2.fallbackFrom = err.status; throw err2; }
        }
        throw err;
      }
    },
    setModel(id, model) {
      if (typeof model !== 'string' || !model.trim()) throw new TypeError('model must be a non-empty string');
      return request('PATCH', `/sessions/${enc(id)}`, { body: { sessionSettings: { model } } });
    },
    deleteSession(id, computerId) {
      if (typeof computerId !== 'string' || !computerId.trim()) throw new TypeError('computerId is required');
      return request('DELETE', `/sessions/${enc(id)}`, { query: { computerId } });
    },
  };
}
