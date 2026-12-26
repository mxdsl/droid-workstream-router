import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as projectMod from '../../workstream-router/bin/project.mjs';
import { isInsideDir } from '../../test-helpers/state-paths.mjs';

function localHandoffCopyLists(slot) {
  const evs = slot.events ?? [];
  const sid = String(slot.sessionId ?? '').toLowerCase();
  const beforeStart = evs.map((e) => e.eventId);
  const openAtStart = evs
    .filter(
      (e) => (e.typ === 'WORK' || e.typ === 'ANSWER')
        && String(e.target?.sessionId ?? '').toLowerCase() === sid
        && !e.endState
        && !e.request,
    )
    .map((e) => e.eventId);
  return { beforeStart, openAtStart };
}

export async function writeHandoffRequest({ stateDir, projectId, seat, passcode, at }) {
  if (!stateDir || !isInsideDir(stateDir, os.tmpdir())) {
    throw new Error(`writeHandoffRequest: stateDir ${stateDir} must resolve inside os.tmpdir() (${os.tmpdir()})`);
  }
  const projectsDir = path.join(stateDir, 'projects');
  let projFile;
  if (projectId) {
    projFile = path.join(projectsDir, `${projectId}.json`);
  } else {
    const names = (await fsp.readdir(projectsDir)).filter((n) => n.endsWith('.json')).sort();
    if (names.length !== 1) {
      throw new Error(`writeHandoffRequest: expected 1 project file when projectId is omitted, found ${names.length}`);
    }
    projFile = path.join(projectsDir, names[0]);
  }
  const proj = JSON.parse(await fsp.readFile(projFile, 'utf8'));
  const needle = String(seat ?? '').toLowerCase();
  const matches = (proj.slots ?? []).filter((s) => {
    const rid = String(s.roleId ?? '').toLowerCase();
    return rid === needle || (needle.length === 8 && rid.startsWith(needle));
  });
  if (matches.length !== 1) {
    throw new Error(`writeHandoffRequest: expected 1 slot matching ${seat}, found ${matches.length}`);
  }
  const slot = matches[0];
  const slot8 = String(slot.roleId).slice(0, 8).toLowerCase();
  const kw = passcode ?? `handoff-${slot8}-0000beef`;
  const atIso = at ?? new Date().toISOString();
  const computeLists = typeof projectMod.handoffCopyLists === 'function'
    ? projectMod.handoffCopyLists
    : localHandoffCopyLists;
  const { beforeStart, openAtStart } = computeLists(slot);
  slot.request = {
    passcode: kw,
    from: slot.sessionId,
    eventId: null,
    at: atIso,
    beforeStart,
    openAtStart,
  };
  await fsp.writeFile(projFile, `${JSON.stringify(proj, null, 2)}\n`, 'utf8');
  return kw;
}
