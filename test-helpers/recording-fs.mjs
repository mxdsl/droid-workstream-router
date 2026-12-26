import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { fsPathArgs, isFsWrite } from './fs-writes.mjs';
import { isInsideDir } from './state-paths.mjs';

function wrapFs(overrides, onCall) {
  const wrapped = {};
  for (const name of Object.keys(fsp)) {
    if (typeof fsp[name] !== 'function') continue;
    wrapped[name] = async (...args) => {
      const pending = onCall(name, args);
      if (pending) await pending;
      if (overrides[name]) return overrides[name]((...a) => fsp[name](...a), ...args);
      return fsp[name](...args);
    };
  }
  return wrapped;
}

function stateRenameRel(name, args, stateDir) {
  if (name !== 'rename' || args.length < 2 || !isInsideDir(args[1], stateDir)) return null;
  return path.relative(stateDir, String(args[1])).replace(/\\/g, '/');
}

export function makeMutationRecordingFs(overrides = {}, { stateDir = null } = {}) {
  const all = [], mutating = [];
  const darwinLocksDir = process.platform === 'darwin' && stateDir !== null ? path.posix.join(stateDir, 'locks') : null;
  const darwinLockFile = darwinLocksDir !== null ? path.posix.join(darwinLocksDir, 'state.lck') : null;
  const isDarwinLockStep = (name, args) => darwinLocksDir !== null && (
    (name === 'mkdir' && args[0] === darwinLocksDir)
    || (name === 'open' && args[0] === darwinLockFile)
  );
  const wrapped = wrapFs(overrides, (name, args) => {
    all.push([name, ...args]);
    if (isFsWrite(name, args) && !isDarwinLockStep(name, args)) {
      mutating.push([name, ...args]);
    }
  });
  return { fs: wrapped, all, mutating };
}

export function makeRenameRecordingFs(stateDir, overrides = {}) {
  const all = [];
  const renames = [];
  const wrapped = wrapFs(overrides, (name, args) => {
    all.push({ op: name, args });
    const rel = stateRenameRel(name, args, stateDir);
    if (rel !== null) renames.push(rel);
  });
  return { fs: wrapped, all, renames };
}

export function makeProjectWriteRecordingFs(stateDir, overrides = {}, timeline = null) {
  const renames = [];
  const projWrites = [];
  const wrapped = wrapFs(overrides, (name, args) => {
    const rel = stateRenameRel(name, args, stateDir);
    if (rel === null) return;
    renames.push(rel);
    if (!rel.startsWith('projects/') || !rel.endsWith('.json')) return;
    return (async () => {
      try {
        const snap = JSON.parse(await fsp.readFile(String(args[0]), 'utf8'));
        projWrites.push({ rel, snap });
        if (timeline) timeline.push({ kind: 'projWrite', rel, snap });
      } catch {}
    })();
  });
  return { fs: wrapped, renames, projWrites };
}

export function makeOrderedWriteRecordingFs(stateDir, overrides = {}, projMainTrace = null) {
  const orderedWrites = [];
  const wrapped = wrapFs(overrides, (name, args) => {
    const rel = stateRenameRel(name, args, stateDir);
    if (rel === null) return;
    if (!rel.endsWith('.json')) {
      orderedWrites.push({ rel, snap: null });
      return;
    }
    return (async () => {
      let snap = null;
      try { snap = JSON.parse(await fsp.readFile(String(args[0]), 'utf8')); } catch {}
      orderedWrites.push({ rel, snap });
      if (projMainTrace && rel.startsWith('projects/') && snap?.main?.sessionId) {
        projMainTrace.push(snap.main.sessionId);
      }
    })();
  });
  return { fs: wrapped, orderedWrites };
}

export function makeStateAccessRecordingFs(stateDir, overrides = {}) {
  const all = [];
  const stateAccesses = [];
  const wrapped = wrapFs(overrides, (name, args) => {
    all.push({ op: name, args });
    for (const a of fsPathArgs(name, args)) {
      if ((typeof a === 'string' || Buffer.isBuffer(a)) && isInsideDir(a, stateDir)) {
        stateAccesses.push({ op: name, path: String(a) });
      }
    }
  });
  return { fs: wrapped, all, stateAccesses };
}
