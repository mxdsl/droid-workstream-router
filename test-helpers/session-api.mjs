const COMP_A = 'comp-host-alpha';

export const uid = (n) => [String(n).padStart(8, '0'), '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');
export const fixedPrefixUid = (n) => ['00000000', '0000', '4000', '8000', String(n).padStart(12, '0')].join('-');

export const sessPath = (id) => `/api/v0/sessions/${id}`;
export const msgsPath = (id) => `/api/v0/sessions/${id}/messages`;

export function makeFakeFetch(routes = {}, onCall) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined;
    const rec = { method, url, path: u.pathname, query: u.search, body, signal: init.signal };
    calls.push(rec);
    if (onCall) await onCall(rec);
    const key = `${method} ${u.pathname}`;
    const handler = typeof routes === 'function'
      ? routes
      : (routes[`${method} ${u.pathname}${u.search}`] ?? routes[key] ?? routes['*']);
    if (!handler) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: `unhandled ${key}` }) };
    }
    const spec = typeof handler === 'function' ? await handler(rec) : handler;
    if (spec instanceof Error) throw spec;
    const status = spec.status ?? 200;
    const raw = spec.text !== undefined ? spec.text : (spec.json !== undefined ? JSON.stringify(spec.json) : '');
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => raw,
      json: async () => JSON.parse(raw),
    };
  };
  return { fetch, calls };
}

export function makeSessionRoutes(sessions, extraRoutes = {}) {
  const computers = [...new Set(sessions.map((s) => s.computerId).filter(Boolean))];
  const routes = {
    'GET /api/v0/computers': { status: 200, json: { computers: computers.map((id) => ({ computerId: id })) } },
    'GET /api/v0/sessions/workstreams/home': {
      status: 200,
      json: {
        workstreams: sessions.map((s) => ({
          sessionId: s.id, title: s.title ?? s.id, access: 'owner', status: 'idle', computerId: s.computerId,
        })),
        pagination: { hasMore: false, nextCursor: null },
      },
    },
  };
  for (const s of sessions) {
    routes[`GET ${sessPath(s.id)}`] = {
      status: 200,
      json: { sessionId: s.id, title: s.title ?? s.id, computerId: s.computerId, status: 'idle' },
    };
    routes[`POST ${msgsPath(s.id)}`] = { status: 200, json: { ok: true } };
    routes[`GET ${msgsPath(s.id)}`] = { status: 200, json: { messages: [] } };
  }
  return { ...routes, ...extraRoutes };
}

export function makeSessionRoutesWithoutHomeComputer(sessions) {
  const routes = makeSessionRoutes(sessions);
  for (const entry of routes['GET /api/v0/sessions/workstreams/home'].json.workstreams) {
    delete entry.computerId;
  }
  for (const s of sessions) {
    delete routes[`GET ${sessPath(s.id)}`].json.status;
  }
  return routes;
}

export function makePagedSessionRoutes(sessions) {
  const routes = makeSessionRoutes(sessions);
  for (const s of sessions) {
    routes[`GET ${msgsPath(s.id)}`].json.pagination = { hasMore: false, nextCursor: null };
  }
  return routes;
}

export function homeEntry(sessionId, overrides = {}) {
  return {
    sessionId,
    title: 'Project Alpha',
    status: 'running',
    access: 'owner',
    needsActionCount: 0,
    preview: 'latest preview',
    createdAt: '2026-05-01T10:00:00.000Z',
    updatedAt: '2026-05-01T11:00:00.000Z',
    ...overrides,
  };
}

export function sessionDetail(sessionId, overrides = {}) {
  return {
    status: 200,
    json: { sessionId, title: 'Project Alpha', status: 'running', computerId: COMP_A, ...overrides },
  };
}
