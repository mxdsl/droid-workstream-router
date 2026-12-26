import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildMessage, buildReply, parseHeader } from '../workstream-router/bin/delivery.mjs';
import { parseIncoming } from '../workstream-router/bin/receive.mjs';
import { STATE_DIR_NAME } from '../workstream-router/bin/state.mjs';
import { EXIT, runCli } from '../workstream-router/bin/wsr.mjs';
import { openMainByHand } from './helpers/main-handoff.mjs';
import { readJson } from '../test-helpers/json-files.mjs';
import { fixedPrefixUid as uid } from '../test-helpers/session-api.mjs';
import '../test-helpers/skip-disk-sync.mjs';

const MAIN = uid(1), KID = uid(2), LEE = uid(3), SECOND_MAIN = uid(4), STRANGER = uid(99);
const TITLES = { [MAIN]: 'Main', [KID]: 'Kid', [LEE]: 'Lee', [SECOND_MAIN]: 'Second', [STRANGER]: 'Stranger' };
const HOST = 'host-1';
const MIN = 60 * 1000;

const WORK_LINES = ['Build the parser for the "config" file.', 'Report when every test passes → then wait.'];
const WORK_TEXT = WORK_LINES.join('\n');

const typOf = (text) => parseHeader(String(text).split('\n')[0])?.typ;
const idOf = (text) => parseHeader(String(text).split('\n')[0])?.eventId;
const ack = (ref, from, target) => buildReply({ typ: 'ACK', ref, from, target });
const readJsonSync = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
const inFolder = (file, name) => String(file).split(/[\\/]/).at(-2) === name;

const seatOf = (proj, sid = KID) => proj.slots.find((s) => s.sessionId === sid);
const eventsOf = (proj, typ, sid = KID) => (seatOf(proj, sid)?.events ?? []).filter((e) => e.typ === typ);
function eventOf(proj, typ, sid = KID) {
  const found = eventsOf(proj, typ, sid);
  assert.equal(found.length, 1, `expected exactly one ${typ} event, got ${found.length}`);
  return found[0];
}

function assertPrinted(run, typ, lines) {
  const at = run.out.findIndex((l) => l.startsWith(`receive: ${typ} e=`));
  assert.ok(at >= 0, `receive must print the ${typ} message, got ${JSON.stringify(run.out)}`);
  assert.deepEqual(run.out.slice(at + 1, at + 1 + lines.length), lines, `receive must print the full ${typ} text`);
}
const printCount = (runs, line) => runs.flatMap((r) => r.out).filter((l) => l === line).length;

// A repeat of an accepted message is reported, shows nothing of it and posts exactly the stored ACK.
function assertRepeat(run, eventId, from, to) {
  assert.ok(run.out.some((l) => l.includes('already accepted')), JSON.stringify(run.out));
  assert.equal(run.out.some((l) => /^receive: [A-Z_]+ e=/.test(l)), false, `a repeat prints no message: ${JSON.stringify(run.out)}`);
  assert.equal(printCount([run], WORK_LINES[0]), 0);
  assert.deepEqual(run.posts, [{ to: from, text: ack(eventId, to, from) }], 'a repeat posts the stored ACK');
}

function failWritesIn(folder) {
  return {
    open: async (orig, p, flags, ...rest) => {
      if (flags === 'wx' && inFolder(p, folder)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return orig(p, flags, ...rest);
    },
  };
}

// A stopped process writes, posts and prints nothing more. It stops right after the state write that
// `afterRename` accepts, or right after it printed `afterLine`.
function stopper({ afterRename, afterLine }) {
  let stopped = false;
  const alive = () => {
    if (stopped) throw Object.assign(new Error('process stopped'), { code: 'EIO' });
  };
  const guard = async (orig, ...args) => {
    alive();
    return orig(...args);
  };
  return {
    get stopped() { return stopped; },
    alive,
    outHook: (line) => {
      alive();
      if (line === afterLine) stopped = true;
    },
    fsHooks: {
      open: guard, mkdir: guard, rm: guard, unlink: guard, writeFile: guard, appendFile: guard,
      rename: async (orig, from, to) => {
        alive();
        const data = afterRename && /\.json$/.test(String(to)) ? await readJson(from) : null;
        await orig(from, to);
        if (data && afterRename(to, data)) stopped = true;
      },
    },
  };
}

async function withWorld(fn, { separate = false } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'wsr-seat-confirm-'));
  try {
    const mainHome = path.join(root, 'main');
    const memberHome = separate ? path.join(root, 'member') : mainHome;
    await fsp.mkdir(mainHome, { recursive: true });
    await fsp.mkdir(memberHome, { recursive: true });
    await fn(makeWorld(root, mainHome, memberHome));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

function makeWorld(root, mainHome, memberHome) {
  const clock = { t: Date.parse('2026-05-01T12:00:00.000Z') };
  const projectFiles = {};
  let seq = 100, files = 0;
  const homeOf = (sid) => (sid === KID || sid === LEE ? memberHome : mainHome);
  const stateDir = (sid) => path.join(homeOf(sid), STATE_DIR_NAME);

  async function run(sid, argv, { fsHooks = {}, outHook, stop } = {}) {
    const out = [], err = [], posts = [];
    const reply = (json) => {
      const raw = JSON.stringify(json);
      return { ok: true, status: 200, text: async () => raw, json: async () => json };
    };
    const fetch = async (url, init = {}) => {
      stop?.alive();
      const u = new URL(url), method = (init.method ?? 'GET').toUpperCase();
      const messages = /\/sessions\/([^/]+)\/messages$/.exec(u.pathname);
      if (messages && method === 'POST') {
        posts.push({ to: messages[1], text: JSON.parse(init.body).text });
        return reply({ ok: true });
      }
      if (messages) return reply({ messages: [], pagination: { hasMore: false } });
      if (u.pathname.endsWith('/workstreams/home')) {
        const workstreams = Object.entries(TITLES).map(([sessionId, title]) => ({ sessionId, title, access: 'owner', archived: false }));
        return reply({ workstreams, pagination: { hasMore: false } });
      }
      if (u.pathname.endsWith('/computers')) return reply({ computers: [{ id: HOST, computerId: HOST }] });
      const session = /\/sessions\/([^/]+)$/.exec(u.pathname);
      if (session) return reply({ sessionId: session[1], computerId: HOST, status: 'idle', archived: false });
      return { ok: false, status: 404, text: async () => '{}', json: async () => ({}) };
    };
    const wrapped = {};
    for (const name of Object.keys(fsp)) {
      if (typeof fsp[name] !== 'function') continue;
      wrapped[name] = (...args) => (fsHooks[name] ? fsHooks[name]((...a) => fsp[name](...a), ...args) : fsp[name](...args));
    }
    const code = await runCli(argv, {
      os: { userInfo: () => ({ homedir: homeOf(sid), username: 'test' }), homedir: () => homeOf(sid), tmpdir: os.tmpdir },
      fs: wrapped,
      platform: process.platform,
      env: { FACTORY_API_KEY: 'test-key-not-real', FACTORY_SESSION_ID: sid },
      fetch,
      now: () => new Date(clock.t),
      randomUUID: () => uid(++seq),
      out: (l) => { outHook?.(l); out.push(l); },
      err: (l) => err.push(l),
    });
    return { code, out, err, posts };
  }

  async function ok(sid, argv, hooks, expected = EXIT.OK) {
    const r = await run(sid, argv, hooks);
    assert.equal(r.code, expected, `${TITLES[sid]} ${argv[0]}: ${JSON.stringify({ out: r.out, err: r.err })}`);
    return r;
  }

  const w = {
    clock, run, ok, stateDir,
    projectFile: (main = MAIN) => projectFiles[main],
    sessionFile: (sid) => path.join(stateDir(sid), 'sessions', `${sid}.json`),
    outboxFile: (sid, id) => path.join(stateDir(sid), 'outbox', `${id}.json`),
    project: (main = MAIN) => readJson(projectFiles[main]),
    async editProject(change, main = MAIN) {
      const proj = await readJson(projectFiles[main]);
      change(proj);
      await writeJson(projectFiles[main], proj);
    },

    async start(main = MAIN) {
      await ok(main, ['start']);
      const dir = path.join(stateDir(main), 'projects');
      for (const name of await fsp.readdir(dir)) {
        const file = path.join(dir, name);
        if (name.endsWith('.json') && (await readJson(file)).main.sessionId === main) projectFiles[main] = file;
      }
      assert.ok(projectFiles[main], 'start must create a project');
    },

    async add(sid = KID, main = MAIN) {
      const file = path.join(root, `work-${++files}.txt`);
      await fsp.writeFile(file, WORK_TEXT, 'utf8');
      const r = await ok(main, ['team', 'add', '--existing', sid, '--model', 'unchanged', '--text-file', file]);
      assert.deepEqual(r.posts.map((p) => [p.to, typOf(p.text)]), [[sid, 'ASSIGN']]);
      return r.posts[0].text;
    },

    // Setup only: lets the recipient of an ACK or NACK that was posted process it.
    async deliverReceipts(r) {
      const runs = [];
      for (const p of r.posts) if (['ACK', 'NACK'].includes(typOf(p.text))) runs.push(await ok(p.to, ['receive', p.text]));
      return runs;
    },

    // ASSIGN whose receipt takes the ACK path because the member cannot write the project record.
    // Returns the WORK message that the main then posts.
    async assignViaAck(sid = KID, main = MAIN) {
      const assign = await w.add(sid, main);
      const r = await ok(sid, ['receive', assign], { fsHooks: failWritesIn('projects') });
      assert.deepEqual(r.posts.map((p) => [p.to, typOf(p.text)]), [[main, 'ACK']]);
      const later = [...await w.deliverReceipts(r), await ok(main, ['status'])];
      const work = later.flatMap((x) => x.posts).filter((p) => p.to === sid && typOf(p.text) === 'WORK');
      assert.equal(work.length, 1, 'the main posts WORK once after the ACK');
      return work[0].text;
    },

    async activeMember(sid = KID, main = MAIN) {
      const work = await w.assignViaAck(sid, main);
      await w.deliverReceipts(await ok(sid, ['receive', work]));
      assert.equal(eventOf(await w.project(main), 'WORK', sid).endState, 'CONFIRMED');
    },

    async ask(sid, text, main = MAIN) {
      const r = await ok(sid, ['question', text], {}, EXIT.PENDING);
      assert.deepEqual(r.posts.map((p) => [p.to, typOf(p.text)]), [[main, 'QUESTION']]);
      return r.posts[0].text;
    },

    async answer(text, main = MAIN) {
      const open = (await w.project(main)).questions.filter((q) => !q.answer);
      assert.equal(open.length, 1);
      const r = await ok(main, ['answer', open[0].questionId, '--source', 'user', text], {}, EXIT.PENDING);
      assert.deepEqual(r.posts.map((p) => [p.to, typOf(p.text)]), [[KID, 'ANSWER']]);
      return r.posts[0].text;
    },

    async release(main = MAIN) {
      const r = await ok(main, ['team', 'release', 'Kid']);
      assert.deepEqual(r.posts.map((p) => [p.to, typOf(p.text)]), [[KID, 'RELEASE']]);
      return r.posts[0].text;
    },

    // A message of the given type that its recipient has not received yet.
    async pending(typ, main = MAIN) {
      await w.start(main);
      let text;
      if (typ === 'ASSIGN') text = await w.add(KID, main);
      else if (typ === 'WORK') text = await w.assignViaAck(KID, main);
      else {
        await w.activeMember(KID, main);
        if (typ === 'RELEASE') text = await w.release(main);
        else {
          text = await w.ask(KID, 'Which branch?', main);
          if (typ === 'ANSWER') {
            await w.deliverReceipts(await ok(main, ['receive', text]));
            text = await w.answer('The main branch.', main);
          }
        }
      }
      const [from, to] = typ === 'QUESTION' ? [KID, main] : [main, KID];
      return { text, eventId: idOf(text), from, to };
    },

    async assertNothingOpen(sid = MAIN) {
      const r = await ok(sid, ['status']);
      assert.deepEqual(r.posts, []);
      assert.deepEqual(r.out, ['no open events']);
    },
  };
  return w;
}

// ---------------------------------------------------------------------------
// Member start in a shared state folder
// ---------------------------------------------------------------------------

test('shared folder: one receive of ASSIGN prints ASSIGN and the full WORK text, posts nothing and confirms both', async () => {
  await withWorld(async (w) => {
    await w.start();
    const assign = await w.add();
    const atPrint = [];
    const r = await w.ok(KID, ['receive', assign], {
      outHook: (line) => {
        if (line !== WORK_LINES[0]) return;
        atPrint.push({
          ledger: readJsonSync(w.sessionFile(KID)).ledger,
          work: eventsOf(readJsonSync(w.projectFile()), 'WORK')[0],
        });
      },
    });

    assert.deepEqual(r.posts, [], 'no ACK is posted in a shared folder');
    assertPrinted(r, 'ASSIGN', []);
    assertPrinted(r, 'WORK', WORK_LINES);
    assert.ok(r.out.findIndex((l) => l.startsWith('receive: ASSIGN ')) < r.out.findIndex((l) => l.startsWith('receive: WORK ')));

    const proj = await w.project();
    const assignEv = eventOf(proj, 'ASSIGN'), workEv = eventOf(proj, 'WORK');
    assert.equal(atPrint.length, 1, 'the WORK text is printed once');
    assert.equal(atPrint[0].ledger[workEv.eventId]?.typ, 'WORK', 'WORK is in the member ledger before it is printed');
    assert.equal(atPrint[0].work?.endState, null, 'WORK is not confirmed before it is printed');

    assert.equal(seatOf(proj).state, 'ACTIVE');
    assert.equal(assignEv.endState, 'CONFIRMED');
    assert.equal(workEv.endState, 'CONFIRMED');
    const sess = await readJson(w.sessionFile(KID));
    assert.equal(sess.membership.projectId, proj.projectId);
    assert.equal(sess.ledger[assignEv.eventId].typ, 'ASSIGN');
    assert.equal(sess.ledger[workEv.eventId].typ, 'WORK');

    await w.assertNothingOpen();
  });
});

test('shared folder: repeated ASSIGN and repeated WORK after success print no second WORK text and post only the stored ACK', async () => {
  await withWorld(async (w) => {
    await w.start();
    const assign = await w.add();
    const first = await w.ok(KID, ['receive', assign]);
    const work = eventOf(await w.project(), 'WORK');
    assert.equal(work.endState, 'CONFIRMED', 'the first receive confirms WORK directly');
    assert.equal(printCount([first], WORK_LINES[0]), 1);

    for (const text of [assign, work.body, assign]) {
      const before = await fsp.readFile(w.projectFile());
      const r = await w.ok(KID, ['receive', text]);
      assertRepeat(r, idOf(text), MAIN, KID);
      assert.deepEqual(await fsp.readFile(w.projectFile()), before, 'the receiver leaves the sender record alone');

      const processed = await w.ok(MAIN, ['receive', r.posts[0].text]);
      const later = await w.ok(MAIN, ['status']);
      assert.deepEqual([...processed.posts, ...later.posts], [], 'the late ACK makes the main post nothing');
      const proj = await w.project();
      assert.equal(eventOf(proj, 'ASSIGN').endState, 'CONFIRMED');
      assert.equal(eventOf(proj, 'WORK').endState, 'CONFIRMED');
      assert.equal(seatOf(proj).state, 'ACTIVE');
    }
    await w.assertNothingOpen();
  });
});
// ---------------------------------------------------------------------------
// Each type in a shared state folder
// ---------------------------------------------------------------------------

test('shared folder: a WORK message is confirmed in the sender record and no ACK is posted', async () => {
  await withWorld(async (w) => {
    await w.start();
    const work = await w.assignViaAck();
    const r = await w.ok(KID, ['receive', work]);
    assertPrinted(r, 'WORK', WORK_LINES);
    assert.deepEqual(r.posts, [], 'no ACK for WORK');
    const proj = await w.project();
    assert.equal(eventOf(proj, 'WORK').endState, 'CONFIRMED');
    assert.equal(seatOf(proj).state, 'ACTIVE');
    await w.assertNothingOpen();
  });
});

test('shared folder: ANSWER is confirmed in the sender record at first acceptance; a repeat posts the stored ACK', async () => {
  await withWorld(async (w) => {
    const answer = await w.pending('ANSWER');
    const r = await w.ok(KID, ['receive', answer.text]);
    assert.deepEqual(r.posts, [], 'no ACK for the first ANSWER');
    const proj = await w.project();
    assert.equal(eventOf(proj, 'ANSWER').endState, 'CONFIRMED');
    assert.equal(seatOf(proj).state, 'ACTIVE');

    const before = await fsp.readFile(w.projectFile());
    const again = await w.ok(KID, ['receive', answer.text]);
    assertRepeat(again, answer.eventId, MAIN, KID);
    assert.deepEqual(await fsp.readFile(w.projectFile()), before);
    await w.deliverReceipts(again);
    await w.assertNothingOpen();
  });
});

test('shared folder: RELEASE is confirmed and the seat is RELEASED at first acceptance; a repeat posts the stored ACK', async () => {
  await withWorld(async (w) => {
    const release = await w.pending('RELEASE');
    const r = await w.ok(KID, ['receive', release.text]);
    assert.deepEqual(r.posts, [], 'no ACK for the first RELEASE');
    const proj = await w.project();
    assert.equal(eventOf(proj, 'RELEASE').endState, 'CONFIRMED');
    assert.equal(seatOf(proj).state, 'RELEASED');
    assert.equal((await readJson(w.sessionFile(KID))).membership, null);

    const before = await fsp.readFile(w.projectFile());
    const again = await w.ok(KID, ['receive', release.text]);
    assertRepeat(again, release.eventId, MAIN, KID);
    assert.deepEqual(await fsp.readFile(w.projectFile()), before);
    await w.deliverReceipts(again);
    assert.equal(seatOf(await w.project()).state, 'RELEASED');
    await w.assertNothingOpen();
  });
});

test('shared folder: QUESTION is confirmed in the sender record at first acceptance; a repeat posts the stored ACK', async () => {
  await withWorld(async (w) => {
    const question = await w.pending('QUESTION');
    const record = w.outboxFile(KID, question.eventId);
    const r = await w.ok(MAIN, ['receive', question.text]);
    assert.deepEqual(r.posts, [], 'no ACK for the first QUESTION');
    assert.equal((await readJson(record)).endState, 'CONFIRMED');

    const before = await fsp.readFile(record);
    const again = await w.ok(MAIN, ['receive', question.text]);
    assertRepeat(again, question.eventId, KID, MAIN);
    assert.deepEqual(await fsp.readFile(record), before);
    await w.deliverReceipts(again);
    assert.equal((await w.project()).questions.length, 1);
    await w.assertNothingOpen(KID);
  });
});
test('content delivery: the full question reaches the main and the full answer reaches the member as messages, only the receipts are gone', async () => {
  await withWorld(async (w) => {
    await w.start();
    await w.activeMember();
    const questionLines = ['Which database do we use?', 'Option "A" keeps the schema → option B drops it.'];
    const answerLines = ['Use option A.', 'Keep the schema → migrate next week.'];

    const asked = await w.ok(KID, ['question', questionLines.join('\n')], {}, EXIT.PENDING);
    assert.deepEqual(asked.posts.map((p) => [p.to, typOf(p.text)]), [[MAIN, 'QUESTION']], 'the question is one message to the main');
    assert.equal(parseIncoming(asked.posts[0].text).text, questionLines.join('\n'), 'the message carries the full question');
    const mainReceive = await w.ok(MAIN, ['receive', asked.posts[0].text]);
    assertPrinted(mainReceive, 'QUESTION', questionLines);
    await w.deliverReceipts(mainReceive);

    const [question] = (await w.project()).questions;
    const answered = await w.ok(MAIN, ['answer', question.questionId, '--source', 'user', answerLines.join('\n')], {}, EXIT.PENDING);
    assert.deepEqual(answered.posts.map((p) => [p.to, typOf(p.text)]), [[KID, 'ANSWER']], 'the answer is one message to the member');
    const answerText = parseIncoming(answered.posts[0].text).text;
    assert.ok(answerText.endsWith(`\n\n${answerLines.join('\n')}`), `the message carries the full answer: ${answerText}`);
    const memberReceive = await w.ok(KID, ['receive', answered.posts[0].text]);
    assertPrinted(memberReceive, 'ANSWER', answerText.split('\n'));

    assert.deepEqual(mainReceive.posts, [], 'no receipt for the question');
    assert.deepEqual(memberReceive.posts, [], 'no receipt for the answer');
  });
});

test('separate folders: every type posts its ACK and WORK arrives only as its own message after the main processed the ACK', async () => {
  await withWorld(async (w) => {
    await w.start();
    const exchange = async (from, to, text) => {
      const before = from === MAIN ? await fsp.readFile(w.projectFile()) : null;
      const r = await w.ok(to, ['receive', text]);
      assert.deepEqual(r.posts, [{ to: from, text: ack(idOf(text), to, from) }], `${typOf(text)} posts its ACK`);
      if (before) assert.deepEqual(await fsp.readFile(w.projectFile()), before, 'the receiver leaves the sender record alone');
      return r;
    };

    const assign = await w.add();
    const assigned = await exchange(MAIN, KID, assign);
    assert.equal(assigned.out.some((l) => l.startsWith('receive: WORK ')), false);
    assert.deepEqual((await w.ok(MAIN, ['status'])).posts, [], 'no WORK before the main processed the ACK');
    const processed = await w.ok(MAIN, ['receive', assigned.posts[0].text]);
    const later = await w.ok(MAIN, ['status']);
    const works = [...processed.posts, ...later.posts];
    assert.deepEqual(works.map((p) => [p.to, typOf(p.text)]), [[KID, 'WORK']]);
    const worked = await exchange(MAIN, KID, works[0].text);
    assertPrinted(worked, 'WORK', WORK_LINES);
    await w.ok(MAIN, ['receive', worked.posts[0].text]);
    assert.equal(eventOf(await w.project(), 'WORK').endState, 'CONFIRMED');

    const question = await w.ask(KID, 'Which branch?');
    const asked = await exchange(KID, MAIN, question);
    await w.ok(KID, ['receive', asked.posts[0].text]);
    assert.equal((await readJson(w.outboxFile(KID, idOf(question)))).endState, 'CONFIRMED');

    const answered = await exchange(MAIN, KID, await w.answer('The main branch.'));
    await w.ok(MAIN, ['receive', answered.posts[0].text]);
    assert.equal(eventOf(await w.project(), 'ANSWER').endState, 'CONFIRMED');

    const released = await exchange(MAIN, KID, await w.release());
    await w.ok(MAIN, ['receive', released.posts[0].text]);
    const proj = await w.project();
    assert.equal(eventOf(proj, 'RELEASE').endState, 'CONFIRMED');
    assert.equal(seatOf(proj).state, 'RELEASED');
  }, { separate: true });
});

// ---------------------------------------------------------------------------
// Interruptions of the ASSIGN receive, after each write of the sequence
// ---------------------------------------------------------------------------

const hasWorkEntry = (data) => Object.values(data.ledger ?? {}).some((e) => e.typ === 'WORK');
const STOPS = [
  {
    after: 1, what: 'ASSIGN is in the member ledger', printed: 1,
    afterRename: (to, data) => inFolder(to, 'sessions') && Object.values(data.ledger ?? {}).some((e) => e.typ === 'ASSIGN') && !hasWorkEntry(data),
  },
  {
    after: 2, what: 'the seat is ACTIVE and WORK is planned', printed: 1,
    afterRename: (to, data) => inFolder(to, 'projects') && seatOf(data)?.state === 'ACTIVE'
      && eventsOf(data, 'WORK').some((e) => !e.endState),
  },
  {
    after: 3, what: 'WORK is in the member ledger', printed: 0,
    afterRename: (to, data) => inFolder(to, 'sessions') && hasWorkEntry(data),
  },
  { after: 4, what: 'WORK is printed', printed: 1, afterLine: WORK_LINES.at(-1) },
];

for (const s of STOPS) {
  test(`interruption after write ${s.after} (${s.what}): WORK reaches the member, is printed at most once and ends CONFIRMED`, async () => {
    await withWorld(async (w) => {
      await w.start();
      const assign = await w.add();
      const stop = stopper(s);
      const stopped = await w.run(KID, ['receive', assign], { fsHooks: stop.fsHooks, outHook: stop.outHook, stop });
      assert.ok(stop.stopped, `the receive of ASSIGN never got to the point where ${s.what}`);
      assert.deepEqual(stopped.posts, []);

      const mid = await w.project();
      if (s.after === 1) {
        assert.equal(eventOf(mid, 'ASSIGN').endState, null);
        assert.equal(seatOf(mid).state, 'ASSIGNING');
        w.clock.t += 11 * MIN;
      } else {
        assert.equal(eventOf(mid, 'ASSIGN').endState, 'CONFIRMED');
        assert.equal(seatOf(mid).state, 'ACTIVE');
        assert.equal(eventOf(mid, 'WORK').endState, null, 'WORK is still open after the interruption');
      }

      const status = await w.ok(MAIN, ['status']);
      const typ = s.after === 1 ? 'ASSIGN' : 'WORK';
      assert.deepEqual(status.posts.map((p) => [p.to, typOf(p.text)]), [[KID, typ]], `the main posts ${typ} again`);
      if (typ === 'WORK') assert.equal(parseIncoming(status.posts[0].text).text, WORK_TEXT);

      const before = await fsp.readFile(w.projectFile());
      const recovered = await w.ok(KID, ['receive', status.posts[0].text]);
      const runs = [stopped, recovered];
      if (s.after === 2) {
        assert.equal(recovered.out.some((l) => l.includes('already accepted')), false);
        assert.deepEqual(recovered.posts, [], 'WORK is confirmed directly at its first acceptance');
      } else {
        assertRepeat(recovered, idOf(status.posts[0].text), MAIN, KID);
        assert.deepEqual(await fsp.readFile(w.projectFile()), before, 'the receiver leaves the sender record alone');
        const processed = await w.ok(MAIN, ['receive', recovered.posts[0].text]);
        if (s.after === 1) {
          const works = [...processed.posts, ...(await w.ok(MAIN, ['status'])).posts];
          assert.deepEqual(works.map((p) => [p.to, typOf(p.text)]), [[KID, 'WORK']], 'WORK arrives as its own message');
          const worked = await w.ok(KID, ['receive', works[0].text]);
          assert.deepEqual(worked.posts, [], 'WORK is confirmed directly at its first acceptance');
          assertPrinted(worked, 'WORK', WORK_LINES);
          runs.push(worked);
        }
      }
      assert.equal(printCount(runs, WORK_LINES[0]), s.printed);
      const proj = await w.project();
      assert.equal(seatOf(proj).state, 'ACTIVE');
      assert.equal(eventOf(proj, 'ASSIGN').endState, 'CONFIRMED');
      assert.equal(eventOf(proj, 'WORK').endState, 'CONFIRMED');
      await w.assertNothingOpen();
    });
  });
}

test('a tick of the main that runs whenever the ASSIGN receive leaves the state lock free does not post WORK a second time', async () => {
  await withWorld(async (w) => {
    await w.start();
    const assign = await w.add();
    const ticks = [];
    let ranWhileUnsent = false;
    // A tick before every file access. It gives up at once while the receive holds the lock.
    const tickFirst = async (orig, ...args) => {
      const work = eventsOf(await w.project(), 'WORK')[0];
      if (work && !work.endState && !work.attempts.length) ranWhileUnsent = true;
      ticks.push(await w.run(MAIN, ['tick']));
      return orig(...args);
    };
    const r = await w.ok(KID, ['receive', assign], {
      fsHooks: { open: tickFirst, lstat: tickFirst, realpath: tickFirst, readFile: tickFirst, rename: tickFirst },
    });
    assert.equal(printCount([r], WORK_LINES[0]), 1, 'the receive of ASSIGN plans and prints WORK itself');
    assert.ok(ranWhileUnsent, 'a tick must have run while the receive held an unsent WORK event');
    ticks.push(await w.run(MAIN, ['tick']));
    assert.deepEqual(ticks.flatMap((t) => t.posts), [], 'no tick posts anything');
    assert.deepEqual(r.posts, []);
    const work = eventOf(await w.project(), 'WORK');
    assert.equal(work.endState, 'CONFIRMED');
    assert.deepEqual(work.attempts, []);
  });
});

// ---------------------------------------------------------------------------
// A reused event ID from another sender
// ---------------------------------------------------------------------------

test('reused event ID from another sender (QUESTION): the stored reply is sent and that sender record stays unconfirmed', async () => {
  await withWorld(async (w) => {
    await w.start();
    await w.activeMember(KID);
    await w.activeMember(LEE);
    const first = await w.ask(KID, 'First question');
    await w.deliverReceipts(await w.ok(MAIN, ['receive', first]));
    const id = idOf(first);

    const own = await w.ask(LEE, 'Second question');
    const parsed = parseIncoming(own);
    const reused = buildMessage({
      typ: 'QUESTION', eventId: id, projectId: parsed.projectId, from: LEE, target: MAIN,
      roleId: parsed.roleId, name: parsed.name, text: parsed.text,
    });
    const record = await readJson(w.outboxFile(LEE, idOf(own)));
    await writeJson(w.outboxFile(LEE, id), { ...record, eventId: id, header: reused.header, body: reused.body });
    await fsp.rm(w.outboxFile(LEE, idOf(own)));
    const before = await fsp.readFile(w.outboxFile(LEE, id));

    const r = await w.ok(MAIN, ['receive', reused.body]);
    assert.ok(r.out.some((l) => l.includes('already accepted')));
    assert.deepEqual(r.posts, [{ to: LEE, text: ack(id, MAIN, KID) }]);
    assert.deepEqual(await fsp.readFile(w.outboxFile(LEE, id)), before);
  });
});

for (const typ of ['ASSIGN', 'WORK', 'ANSWER', 'RELEASE']) {
  test(`reused event ID from another sender (${typ}): the stored reply is sent and that sender record stays unconfirmed`, async () => {
    await withWorld(async (w) => {
      // The member accepts a message of this type from the first main and is released there.
      if (typ === 'ASSIGN') {
        await w.start();
        await w.activeMember();
      } else {
        await w.deliverReceipts(await w.ok(KID, ['receive', (await w.pending(typ)).text]));
      }
      const id = eventOf(await w.project(), typ).eventId;
      if (typ !== 'RELEASE') await w.deliverReceipts(await w.ok(KID, ['receive', await w.release()]));
      assert.equal(seatOf(await w.project()).state, 'RELEASED');

      const msg = await w.pending(typ, SECOND_MAIN);
      const own = parseIncoming(msg.text);
      const reused = buildMessage({
        typ, eventId: id, projectId: own.projectId, from: SECOND_MAIN, target: KID,
        roleId: own.roleId, name: own.name, text: own.text,
      });
      assert.equal(reused.header, msg.text.split('\n')[0].replace(msg.eventId, id), 'the reused record differs only in its event ID');
      await w.editProject((proj) => {
        Object.assign(eventOf(proj, typ), { eventId: id, header: reused.header, body: reused.body });
      }, SECOND_MAIN);
      const before = await fsp.readFile(w.projectFile(SECOND_MAIN));

      const r = await w.ok(KID, ['receive', reused.body]);
      assert.ok(r.out.some((l) => l.includes('already accepted')), JSON.stringify(r.out));
      assert.equal(printCount([r], WORK_LINES[0]), 0);
      assert.deepEqual(r.posts, [{ to: SECOND_MAIN, text: ack(id, KID, MAIN) }]);
      assert.deepEqual(await fsp.readFile(w.projectFile(SECOND_MAIN)), before);
    });
  });
}
// ---------------------------------------------------------------------------
// Cases that keep the ACK
// ---------------------------------------------------------------------------

const SEAT_TYPES = ['ASSIGN', 'WORK', 'ANSWER', 'RELEASE'];
const ALL_TYPES = [...SEAT_TYPES, 'QUESTION'];
const WRONG_STATE = { ASSIGN: 'RELEASING', WORK: 'RELEASING', ANSWER: 'RELEASING', RELEASE: 'ACTIVE' };

async function editHeader(w, msg, typ, change) {
  if (typ !== 'QUESTION') {
    await w.editProject((proj) => { const ev = eventOf(proj, typ); ev.header = change(ev.header); });
    return;
  }
  const file = w.outboxFile(KID, msg.eventId);
  const record = await readJson(file);
  await writeJson(file, { ...record, header: change(record.header) });
}

const FALLBACKS = [
  {
    when: 'the length in the sender header differs', types: ALL_TYPES,
    prepare: (w, msg, typ) => editHeader(w, msg, typ, (h) => h.replace(/ len=(\d+) /, (_, n) => ` len=${Number(n) + 1} `)),
  },
  {
    when: 'the checksum in the sender header differs', types: ALL_TYPES,
    prepare: (w, msg, typ) => editHeader(w, msg, typ, (h) => h.replace(/ sha=([0-9a-f]{16})\]$/, (_, s) => ` sha=${s === '0'.repeat(16) ? '1'.repeat(16) : '0'.repeat(16)}]`)),
  },
  { when: 'the sender record cannot be written', types: ALL_TYPES, unwritable: true },
  {
    when: 'the project is CLOSED', types: SEAT_TYPES,
    prepare: (w) => w.editProject((proj) => { proj.status = 'CLOSED'; }),
  },
  {
    when: 'a main handoff is open', types: SEAT_TYPES,
    prepare: (w) => openMainByHand({ stateDir: w.stateDir(MAIN), successorId: STRANGER, state: 'OFFER', at: new Date(w.clock.t).toISOString() }),
  },
  {
    when: 'the sender is no longer the main', types: SEAT_TYPES,
    prepare: (w) => w.editProject((proj) => { proj.main = { ...proj.main, sessionId: STRANGER, predecessors: [MAIN] }; }),
  },
  {
    when: 'the seat is not in the matching state', types: SEAT_TYPES,
    prepare: (w, msg, typ) => w.editProject((proj) => { seatOf(proj).state = WRONG_STATE[typ]; }),
  },
];

for (const c of FALLBACKS) {
  test(`keeps the ACK and leaves the sender record alone when ${c.when}`, async (t) => {
    for (const typ of c.types) {
      await t.test(typ, async () => {
        await withWorld(async (w) => {
          const msg = await w.pending(typ);
          await c.prepare?.(w, msg, typ);
          const file = typ === 'QUESTION' ? w.outboxFile(KID, msg.eventId) : w.projectFile();
          const before = await fsp.readFile(file);
          const fsHooks = c.unwritable ? failWritesIn(typ === 'QUESTION' ? 'outbox' : 'projects') : {};
          const r = await w.ok(msg.to, ['receive', msg.text], { fsHooks });
          assert.deepEqual(r.posts, [{ to: msg.from, text: ack(msg.eventId, msg.to, msg.from) }]);
          assert.deepEqual(await fsp.readFile(file), before);
          if (typ === 'ASSIGN') assert.equal(printCount([r], WORK_LINES[0]), 0);
        });
      });
    }
  });
}

test('shared folder: a NACK is still posted and the sender record stays unconfirmed', async (t) => {
  await t.test('damaged ASSIGN', async () => {
    await withWorld(async (w) => {
      await w.start();
      const assign = await w.add();
      const damaged = assign.replace('mainHost=', 'mainHosT=');
      assert.notEqual(damaged, assign);
      const before = await fsp.readFile(w.projectFile());
      const r = await w.ok(KID, ['receive', damaged], {}, EXIT.FAIL);
      assert.deepEqual(r.posts, [{ to: MAIN, text: buildReply({ typ: 'NACK', ref: idOf(assign), from: KID, target: MAIN, reason: 'DAMAGED' }) }]);
      assert.deepEqual(await fsp.readFile(w.projectFile()), before);
    });
  });
  await t.test('WORK after detach', async () => {
    await withWorld(async (w) => {
      await w.start();
      const work = await w.assignViaAck();
      await w.ok(KID, ['detach']);
      const before = await fsp.readFile(w.projectFile());
      const r = await w.ok(KID, ['receive', work], {}, EXIT.FAIL);
      assert.deepEqual(r.posts, [{ to: MAIN, text: buildReply({ typ: 'NACK', ref: idOf(work), from: KID, target: MAIN, reason: 'UNASSIGNED' }) }]);
      assert.deepEqual(await fsp.readFile(w.projectFile()), before);
    });
  });
});

// ---------------------------------------------------------------------------
// The same sender and event ID with another text
// ---------------------------------------------------------------------------

// The second receive starts before the first one has noted its acceptance, so it finds the repeat under the lock.
async function receiveBoth(w, msg, typ, first, underLock) {
  if (!underLock) return [await w.ok(msg.to, ['receive', first]), await w.ok(msg.to, ['receive', msg.text])];
  const folder = typ === 'QUESTION' ? 'projects' : 'sessions';
  let second, atLock;
  const reached = new Promise((resolve) => { atLock = resolve; });
  const lstat = async (orig, p, ...rest) => {
    if (path.basename(String(p)) === 'locks') atLock();
    return orig(p, ...rest);
  };
  const one = await w.ok(msg.to, ['receive', first], {
    fsHooks: {
      open: async (orig, p, flags, ...rest) => {
        if (!second && flags === 'wx' && inFolder(p, folder)) {
          second = w.run(msg.to, ['receive', msg.text], { fsHooks: { lstat } });
          await Promise.race([reached, second]);
        }
        return orig(p, flags, ...rest);
      },
    },
  });
  assert.ok(second, 'the first receive must note the acceptance');
  const two = await second;
  assert.equal(two.code, EXIT.OK, JSON.stringify(two.err));
  return [one, two];
}

for (const typ of ALL_TYPES) {
  for (const underLock of [false, true]) {
    test(`same sender and event ID, another text (${typ}, repeat found ${underLock ? 'under' : 'before'} the lock): nothing is printed, the stored ACK is posted and the sender record stays`, async () => {
      await withWorld(async (w) => {
        const msg = await w.pending(typ);
        const own = parseIncoming(msg.text);
        const onlyFirst = 'A line that only the first version has.';
        const first = buildMessage({
          typ, eventId: msg.eventId, projectId: own.projectId, from: msg.from, target: msg.to,
          roleId: own.roleId, name: own.name, text: `${own.text}\n${onlyFirst}`,
        }).body;
        const record = typ === 'QUESTION' ? w.outboxFile(KID, msg.eventId) : w.projectFile();
        const before = await fsp.readFile(record);

        const [one, two] = await receiveBoth(w, msg, typ, first, underLock);

        assert.ok(one.out.includes(onlyFirst), 'the first version is accepted and printed');
        assert.deepEqual(one.posts, [{ to: msg.from, text: ack(msg.eventId, msg.to, msg.from) }], 'the first version does not match the record');
        assertRepeat(two, msg.eventId, msg.from, msg.to);
        const lines = own.text.split('\n').filter(Boolean);
        assert.equal(two.out.some((l) => lines.includes(l)), false, 'the second text is not printed');
        assert.deepEqual(await fsp.readFile(record), before);
      });
    });
  }
}
// ---------------------------------------------------------------------------
// Closing project
// ---------------------------------------------------------------------------

test('closing project: ASSIGN makes the seat ACTIVE without WORK and RELEASE is confirmed directly', async () => {
  await withWorld(async (w) => {
    await w.start();
    const assign = await w.add();
    await w.editProject((proj) => {
      proj.closing = { reason: 'MAIN_ARCHIVED', mainSessionId: MAIN, at: new Date(w.clock.t).toISOString() };
    });

    const assigned = await w.ok(KID, ['receive', assign]);
    assert.deepEqual(assigned.posts, [], 'no ACK for ASSIGN');
    assert.equal(assigned.out.some((l) => l.startsWith('receive: WORK ')), false);
    let proj = await w.project();
    assert.equal(seatOf(proj).state, 'ACTIVE');
    assert.equal(eventOf(proj, 'ASSIGN').endState, 'CONFIRMED');
    assert.deepEqual(eventsOf(proj, 'WORK'), []);

    const closingTick = await w.ok(MAIN, ['tick']);
    assert.deepEqual(closingTick.posts.map((p) => [p.to, typOf(p.text)]), [[KID, 'RELEASE']]);
    const released = await w.ok(KID, ['receive', closingTick.posts[0].text]);
    assert.deepEqual(released.posts, [], 'no ACK for RELEASE');
    proj = await w.project();
    assert.equal(seatOf(proj).state, 'RELEASED');
    assert.equal(eventOf(proj, 'RELEASE').endState, 'CONFIRMED');

    assert.deepEqual((await w.ok(MAIN, ['tick'])).posts, []);
    assert.equal((await w.project()).status, 'CLOSED');
  });
});
