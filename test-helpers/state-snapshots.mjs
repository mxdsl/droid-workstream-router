import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { readJson } from './json-files.mjs';

export async function hashStateDir(stateDir) {
  if (!fs.existsSync(stateDir)) return { exists: false, files: [], hash: 'MISSING' };
  const entries = [];
  const walk = async (cur, relBase) => {
    const items = await fsp.readdir(cur, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of items) {
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) await walk(full, rel);
      else entries.push({ rel, buf: await fsp.readFile(full) });
    }
  };
  await walk(stateDir, '');
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = createHash('sha256');
  for (const { rel, buf } of entries) {
    h.update(rel, 'utf8');
    h.update('\0');
    h.update(String(buf.length), 'utf8');
    h.update('\0');
    h.update(buf);
  }
  return { exists: true, files: entries.map((e) => e.rel), hash: h.digest('hex') };
}

export async function snapshotTree(rootDir) {
  const result = {};
  const walk = async (cur, relBase) => {
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch (e) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        result[rel] = '<dir>';
        await walk(full, rel);
      } else {
        result[rel] = (await fsp.readFile(full)).toString('base64');
      }
    }
  };
  await walk(rootDir, '');
  return result;
}

export async function snapshotJsonFiles(stateDir) {
  const out = {};
  const walk = async (cur, relBase) => {
    const items = await fsp.readdir(cur, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of items) {
      const full = path.join(cur, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (rel === 'locks') continue;
        await walk(full, rel);
      } else if (ent.name.endsWith('.json')) {
        out[rel] = JSON.parse(await fsp.readFile(full, 'utf8'));
      }
    }
  };
  await walk(stateDir, '');
  return out;
}

export function snapshotBytes(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (cur, rel) => {
    for (const e of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(cur, e.name);
      if (e.isDirectory()) {
        out[`${r}/`] = '<dir>';
        walk(p, r);
      } else {
        out[r] = fs.readFileSync(p).toString('base64');
      }
    }
  };
  walk(dir, '');
  return out;
}

export async function readSingleProject(stateDir) {
  const pDir = path.join(stateDir, 'projects');
  const names = (await fsp.readdir(pDir)).filter((n) => n.endsWith('.json')).sort();
  assert.equal(names.length, 1, `expected 1 project file, found ${JSON.stringify(names)}`);
  const file = path.join(pDir, names[0]);
  return { file, data: await readJson(file) };
}

export async function readOnlyProject(stateDir) {
  return (await readSingleProject(stateDir)).data;
}
