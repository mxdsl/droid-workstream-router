import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { FORMAT_VERSION, UNINSTALL_MARK, acquireLock } from '../workstream-router/bin/state.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import {
  CASE_MS, DAY, MIN, T0, assertStateInTemp, createActiveProjectWithSeat, createDirLink, exists, makeEnv,
  setMtime, tryCreateFileLink, uid, withTempHome, writeFormat, writeJson, writeOutboxEntry,
} from '../test-helpers/state-harness.mjs';

const OLD = T0 - 2 * DAY - 1000;
const CONTROL = uid(700);
const KEPT = uid(701);
const outboxFile = (ws, id) => path.join(ws.stateDir, 'outbox', `${id}.json`);

async function addOutbox(ws, eventId, { mtime = OLD, ...fields } = {}) {
  const { filePath } = await writeOutboxEntry(ws.stateDir, {
    eventId, projectId: '-', state: 'DONE', endState: 'CONFIRMED', ...fields,
  });
  await setMtime(filePath, mtime);
  return filePath;
}

async function run(ws, argv, opts = {}) {
  const e = makeEnv(ws.home, { clock: { t: T0 }, ...opts });
  assertStateInTemp(ws.root, argv, e.deps);
  return { code: await runCli(argv, e.deps), ...e };
}

async function idleTick(ws, opts) {
  const r = await run(ws, ['tick'], opts);
  assert.equal(r.code, EXIT.OK);
  assert.equal(r.calls.length, 0);
  assert.deepEqual([r.out, r.err], [[], []]);
  return r;
}

test('idle tick deletes finished entries and message files older than 2 days, not younger ones', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-age-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const old = await addOutbox(ws, CONTROL);
    const failed = await addOutbox(ws, uid(702), { endState: 'FAILED(DEADLINE)' });
    const exact = await addOutbox(ws, uid(703), { mtime: T0 - 2 * DAY });
    const young = await addOutbox(ws, uid(704), { mtime: T0 - 2 * DAY + 1000 });
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const [oldMsg, youngMsg] = ['old.txt', 'young.txt'].map((n) => path.join(ws.messagesDir, n));
    await fsp.writeFile(oldMsg, 'x\n');
    await fsp.writeFile(youngMsg, 'x\n');
    await setMtime(oldMsg, OLD);
    await setMtime(youngMsg, T0 - 2 * DAY + 1000);

    await idleTick(ws);
    assert.deepEqual([old, failed, oldMsg].map(exists), [false, false, false]);
    assert.deepEqual([exact, young, youngMsg].map(exists), [true, true, true]);
  });
});

test('idle tick cleans up message files alone', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-msg-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await fsp.mkdir(ws.messagesDir, { recursive: true });
    const oldMsg = path.join(ws.messagesDir, 'old.txt');
    await fsp.writeFile(oldMsg, 'x\n');
    await setMtime(oldMsg, OLD);
    await idleTick(ws);
    assert.equal(exists(oldMsg), false);
  });
});

test('a writing command deletes old finished entries too', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-write-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const old = await addOutbox(ws, CONTROL);
    assert.equal((await run(ws, ['messages'])).code, EXIT.OK);
    assert.equal(exists(old), false);
  });
});

const handoffSession = (u) => (ws) => writeJson(path.join(ws.stateDir, 'sessions', `${uid(5)}.json`), {
  formatVersion: FORMAT_VERSION, handoff: { handoffId: uid(6), projectId: uid(7), mainSessionId: uid(8), ...u },
});
const seatNotice = (fields) => async (ws) => {
  const { proj, projFile } = await createActiveProjectWithSeat({ stateDir: ws.stateDir, withRequest: false });
  // A closed project gives the tick nothing else to do.
  Object.assign(proj, { status: 'CLOSED', closedAt: new Date(T0 - 3 * DAY).toISOString() });
  Object.assign(proj.slots[0], { state: 'UNCLEAR', noticeEventId: KEPT.toUpperCase(), ...fields });
  await writeJson(projFile, proj);
};

const EXCEPTIONS = [
  ['an entry without end state', { state: 'OPEN', endState: null, attempts: [], firstAttemptAt: null }],
  ['an entry with a pending report', { endState: 'FAILED(DEADLINE)', reportPending: true }],
  ['a confirmation of a running handoff (OFFER)', {}, handoffSession({
    phase: 'OFFER', until: new Date(T0 + 30 * MIN).toISOString(), ok: [KEPT.toUpperCase()],
  })],
  ['a confirmation of a confirmed handoff that is not the last one', {}, handoffSession({ phase: 'CONFIRMED', kind: 'seat', ok: [KEPT, uid(709)] })],
  ['the notice of a seat that has no noticeAt', {}, seatNotice({})],
];
for (const [label, fields, prepare] of EXCEPTIONS) {
  test(`cleanup keeps ${label}`, { timeout: CASE_MS }, async () => {
    await withTempHome('wsr-outbox-keep-', async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      await prepare?.(ws);
      const kept = await addOutbox(ws, KEPT, fields);
      const last = await addOutbox(ws, uid(709), { mtime: T0 });
      const control = await addOutbox(ws, CONTROL);
      await idleTick(ws);
      assert.deepEqual([kept, last, control].map(exists), [true, true, false]);
    });
  });
}

test('cleanup deletes the notice of a seat once noticeAt is set', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-notice-', async (ws) => {
    await seatNotice({ noticeAt: new Date(T0 - 3 * DAY).toISOString() })(ws);
    const old = await addOutbox(ws, KEPT);
    await idleTick(ws);
    assert.equal(exists(old), false);
  });
});

test('cleanup keeps files it cannot vouch for: other names, a foreign event id, a foreign format version, invalid JSON', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-invalid-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const control = await addOutbox(ws, CONTROL);
    const swapped = outboxFile(ws, KEPT);
    await fsp.copyFile(control, swapped);
    const other = path.join(ws.stateDir, 'outbox', 'notes.txt');
    await fsp.writeFile(other, 'x\n');
    for (const f of [swapped, other]) await setMtime(f, OLD);
    await idleTick(ws);
    assert.deepEqual([control, swapped, other].map(exists), [false, true, true]);
  });
  // These two already stop every command; cleanup must not remove the evidence.
  for (const raw of [JSON.stringify({ formatVersion: FORMAT_VERSION + 1, eventId: KEPT, endState: 'CONFIRMED' }), '{']) {
    await withTempHome('wsr-outbox-invalid-', async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      const control = await addOutbox(ws, CONTROL);
      await fsp.writeFile(outboxFile(ws, KEPT), raw);
      await setMtime(outboxFile(ws, KEPT), OLD);
      for (const argv of [['tick'], ['messages']]) {
        await run(ws, argv);
        assert.equal(exists(outboxFile(ws, KEPT)), true, argv[0]);
      }
      assert.equal(exists(control), false);
    });
  }
});

test('cleanup deletes every known end state and keeps an unknown one', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-states-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const add = (list, base) => Promise.all(list.map((endState, i) => addOutbox(ws, uid(base + i), { endState })));
    const failed = ['AUTH', 'NO_ACCESS', 'TARGET_GONE', 'OFFLINE', 'NOT_SENT', 'DEADLINE', 'CLOSING', 'LEGACY_ENTRY', 'REJECTED:WRONG_TARGET'];
    const known = await add(['CONFIRMED', 'REDIRECTED', 'PROVEN_IN_HISTORY', 'UNVERIFIABLE', ...failed.map((x) => `FAILED(${x})`)], 720);
    const unknown = await add([' ', 'NOT_A_STATE', 'FAILED', 'CONFIRMED?', 'FAILED(NOT_A_STATE)', 'FAILED(REJECTED:)', 'FAILED(REJECTED:0)',
      'CONFIRMED\n', ['CONFIRMED']], 740);
    const stillOpen = await addOutbox(ws, uid(760), { state: 'OPEN' });
    await idleTick(ws);
    assert.deepEqual(known.map(exists), known.map(() => false));
    assert.deepEqual([...unknown, stillOpen].map(exists), [...unknown, stillOpen].map(() => true));
  });
});

test('cleanup deletes nothing while a session or project record is unreadable', { timeout: CASE_MS }, async () => {
  for (const sub of ['sessions', 'projects']) {
    await withTempHome('wsr-outbox-unknown-', async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      const old = await addOutbox(ws, CONTROL);
      await writeJson(path.join(ws.stateDir, sub, `${uid(9)}.json`), { formatVersion: FORMAT_VERSION + 1 });
      assert.equal((await run(ws, ['messages'])).code, EXIT.OK);
      assert.equal(exists(old), true, sub);
    });
  }
});

test('cleanup follows no link and leaves files outside the folder alone', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-dirlink-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const old = await addOutbox(ws, CONTROL);
    const target = path.join(ws.outsideDir, 'moved-outbox');
    await fsp.rename(path.dirname(old), target);
    await createDirLink(target, path.dirname(old));
    await idleTick(ws);
    assert.equal(exists(path.join(target, path.basename(old))), true);
  });
  await withTempHome('wsr-outbox-filelink-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const linked = await addOutbox(ws, KEPT);
    const target = path.join(ws.outsideDir, 'entry.json');
    await fsp.rename(linked, target);
    if (!(await tryCreateFileLink(target, linked)).ok) return;
    const control = await addOutbox(ws, CONTROL);
    await idleTick(ws);
    assert.deepEqual([linked, target, control].map(exists), [true, true, false]);
  });
});

test('idle tick with nothing to delete takes no lock and writes nothing', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-nolock-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    await addOutbox(ws, KEPT, { endState: 'FAILED(DEADLINE)', reportPending: true });
    await addOutbox(ws, uid(704), { mtime: T0 - DAY });
    let markReads = 0;
    const r = await idleTick(ws, {
      fsOverrides: { readFile: async (orig, p, ...a) => { if (path.basename(String(p)) === UNINSTALL_MARK) markReads += 1; return orig(p, ...a); } },
    });
    assert.equal(markReads, 1, 'the mark is read again only under the state lock');
    assert.equal(r.fsCalls.some(([name]) => name === 'unlink' || name === 'rm'), false);
    assert.equal(exists(path.join(ws.stateDir, 'locks')), false);
  });
});

test('idle tick leaves cleanup for later while another process holds the lock', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-busy-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const old = await addOutbox(ws, CONTROL);
    const lock = await acquireLock(ws.stateDir, makeEnv(ws.home).deps);
    try { await idleTick(ws); } finally { await lock.release(); }
    assert.equal(exists(old), true);
    await idleTick(ws);
    assert.equal(exists(old), false);
  });
});

test('an entry that changes before the lock is taken is checked again and stays', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-recheck-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const changed = await addOutbox(ws, KEPT);
    const control = await addOutbox(ws, CONTROL);
    let markReads = 0;
    await idleTick(ws, {
      fsOverrides: {
        readFile: async (orig, p, ...a) => {
          // The second read of the mark is the first step under the lock.
          if (path.basename(String(p)) === UNINSTALL_MARK && (markReads += 1) === 2) {
            await addOutbox(ws, KEPT, { endState: 'FAILED(DEADLINE)', reportPending: true });
          }
          return orig(p, ...a);
        },
      },
    });
    assert.equal(markReads, 2);
    assert.deepEqual([changed, control].map(exists), [true, false]);
  });
});

for (const step of ['readFile', 'lstat']) {
  test(`cleanup keeps an equally old unreported entry that replaces the checked one after ${step}`, { timeout: CASE_MS }, async () => {
    await withTempHome('wsr-outbox-replace-', async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      const file = await addOutbox(ws, CONTROL);
      const next = path.join(ws.outsideDir, 'next.json');
      await writeJson(next, { ...JSON.parse(await fsp.readFile(file, 'utf8')), endState: 'FAILED(DEADLINE)', reportPending: true });
      await setMtime(next, OLD);
      let locked = false, replaced = false;
      const after = (name) => async (orig, p, ...a) => {
        const res = await orig(p, ...a);
        if (path.basename(String(p)) === 'format.json') locked = true;
        const last = name === 'readFile' ? `${CONTROL}.json` : 'outbox';
        if (name === step && locked && read && !replaced && path.basename(String(p)) === last) {
          replaced = true;
          await fsp.rename(next, file);
        }
        if (name === 'readFile' && locked && path.basename(String(p)) === `${CONTROL}.json`) read = true;
        return res;
      };
      let read = step === 'readFile';
      const r = await run(ws, ['messages'], { fsOverrides: { readFile: after('readFile'), lstat: after('lstat') } });
      assert.equal(r.code, EXIT.OK);
      assert.equal(replaced, true);
      assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).reportPending, true);
    });
  });
}

for (const [label, change] of [
  ['an entry replaced by an unreported one', async (ws) => { await addOutbox(ws, CONTROL, { endState: 'FAILED(DEADLINE)', reportPending: true }); return outboxFile(ws, CONTROL); }],
  ['a file behind a folder replaced by a link', async (ws) => {
    const outbox = path.join(ws.stateDir, 'outbox'), target = path.join(ws.outsideDir, 'foreign');
    await fsp.cp(outbox, target, { recursive: true, preserveTimestamps: true });
    await fsp.rename(outbox, path.join(ws.outsideDir, 'moved'));
    await createDirLink(target, outbox);
    return path.join(target, `${CONTROL}.json`);
  }],
]) {
  test(`cleanup keeps ${label} while it reads the session records`, { timeout: CASE_MS }, async () => {
    await withTempHome('wsr-outbox-swap-', async (ws) => {
      await writeFormat(ws.stateDir, FORMAT_VERSION);
      await fsp.mkdir(path.join(ws.stateDir, 'sessions'), { recursive: true });
      await addOutbox(ws, CONTROL);
      let locked = false, kept = null;
      const r = await run(ws, ['messages'], {
        fsOverrides: {
          readFile: async (orig, p, ...a) => { if (path.basename(String(p)) === 'format.json') locked = true; return orig(p, ...a); },
          readdir: async (orig, p, ...a) => {
            if (locked && !kept && path.basename(String(p)) === 'sessions') kept = await change(ws);
            return orig(p, ...a);
          },
        },
      });
      assert.equal(r.code, EXIT.OK);
      assert.notEqual(kept, null);
      assert.equal(exists(kept), true);
    });
  });
}

test('--dry deletes nothing; a file that cannot be deleted stops neither the command nor the other files', { timeout: CASE_MS }, async () => {
  await withTempHome('wsr-outbox-dry-', async (ws) => {
    await writeFormat(ws.stateDir, FORMAT_VERSION);
    const stuck = await addOutbox(ws, KEPT);
    const control = await addOutbox(ws, CONTROL);
    for (const argv of [['status', '--dry'], ['messages', '--dry']]) {
      assert.equal((await run(ws, argv)).code, EXIT.OK);
      assert.deepEqual([stuck, control].map(exists), [true, true], argv.join(' '));
    }
    const refuse = async (orig, p, ...a) => {
      if (path.basename(String(p)) === `${KEPT}.json`) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return orig(p, ...a);
    };
    await idleTick(ws, { fsOverrides: { unlink: refuse, rm: refuse } });
    assert.deepEqual([stuck, control].map(exists), [true, false]);
  });
});
