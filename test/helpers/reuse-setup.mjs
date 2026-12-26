import * as fsp from 'node:fs/promises';
import path from 'node:path';

async function readTree(root, rel = '') {
  const dir = rel ? path.join(root, rel) : root;
  const items = await fsp.readdir(dir, { withFileTypes: true });
  items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out = [];
  for (const ent of items) {
    const at = rel ? path.join(rel, ent.name) : ent.name;
    const full = path.join(root, at);
    const mode = (await fsp.stat(full)).mode & 0o777;
    if (ent.isDirectory()) {
      out.push({ at, mode });
      out.push(...await readTree(root, at));
    } else {
      out.push({ at, mode, data: await fsp.readFile(full) });
    }
  }
  return out;
}

async function writeTree(root, tree) {
  for (const { at, mode, data } of tree) {
    const full = path.join(root, at);
    if (data === undefined) await fsp.mkdir(full, { recursive: true, mode });
    else await fsp.writeFile(full, data, { mode });
  }
}

// Each case gets its own files and its own routes; replaying seen calls lets stateful routes see the same requests as in a real setup.
export function reuseSetup() {
  const cache = new Map();
  return async function setup({ key, root, routes, clock }, build) {
    const id = JSON.stringify([key, clock.t], (_k, v) => {
      if (typeof v === 'function') throw new Error('reuseSetup: the key cannot contain a function');
      return v;
    });
    let kept = cache.get(id);
    if (kept) {
      await writeTree(root, kept.tree);
      for (const [routeKey, rec] of kept.seen) await routes[routeKey](rec);
      clock.t = kept.t;
    } else {
      if ((await readTree(root)).some((e) => e.data !== undefined)) {
        throw new Error('reuseSetup: the folder already contains files');
      }
      const seen = [];
      const watched = {};
      for (const [routeKey, handler] of Object.entries(routes)) {
        watched[routeKey] = typeof handler === 'function'
          ? (rec) => { seen.push([routeKey, rec]); return handler(rec); }
          : handler;
      }
      const value = await build(watched);
      const tree = await readTree(root);
      const base = path.basename(root);
      if (tree.some((e) => e.data !== undefined && e.data.includes(base))) {
        throw new Error('reuseSetup: a file contains the path of its folder');
      }
      kept = { tree, seen, t: clock.t, value: JSON.stringify(value ?? null) };
      cache.set(id, kept);
    }
    return JSON.parse(kept.value);
  };
}
