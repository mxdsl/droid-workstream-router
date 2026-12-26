import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveStateDir } from '../workstream-router/bin/state.mjs';

const IS_WIN = process.platform === 'win32';

export function normPath(p) {
  const r = path.resolve(String(p));
  return IS_WIN ? r.toLowerCase() : r;
}

export function isInsideDir(target, dir) {
  const t = normPath(target);
  const d = normPath(dir);
  return t === d || t.startsWith(d + path.sep);
}

export function assertStateInTemp(tmp, argv, deps) {
  const resolved = resolveStateDir(argv, deps);
  assert.equal(
    isInsideDir(resolved, tmp),
    true,
    `resolved state dir ${resolved} must lie inside temp dir ${tmp}`,
  );
  return resolved;
}
