import * as fsp from 'node:fs/promises';
import path from 'node:path';

export async function writeJson(filePath, obj) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

export async function readJson(filePath) {
  return JSON.parse(await fsp.readFile(filePath, 'utf8'));
}
