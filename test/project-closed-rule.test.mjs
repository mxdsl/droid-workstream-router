import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  StateError,
  assertMayWrite,
  assertNotLocked,
  isProjectClosing,
  isProjectLocked,
  isProjectOpen,
  mayEndDeadline,
  mayWrite,
} from '../workstream-router/bin/state.mjs';

const PROJECTS = {
  missing: null,
  open: { status: 'ACTIVE' },
  closing: {
    status: 'ACTIVE',
    closing: {
      reason: 'MAIN_ARCHIVED',
      mainSessionId: '11111111-1111-1111-1111-111111111111',
      at: '2026-01-01T00:00:00.000Z',
    },
  },
  closed: { status: 'CLOSED' },
  closedArchived: { status: 'CLOSED', closedReason: 'MAIN_ARCHIVED' },
};

const CLOSED_WITH_CLOSING = {
  status: 'CLOSED',
  closing: {
    reason: 'MAIN_ARCHIVED',
    mainSessionId: '11111111-1111-1111-1111-111111111111',
    at: '2026-01-01T00:00:00.000Z',
  },
  closedReason: 'MAIN_ARCHIVED',
};

const STATE_KEYS = ['missing', 'open', 'closing', 'closed', 'closedArchived'];

const STATE_PREDICATE_CASES = [
  ['missing (null)', null, { open: false, locked: false, closing: false }],
  ['missing (undefined)', undefined, { open: false, locked: false, closing: false }],
  ['open', PROJECTS.open, { open: true, locked: false, closing: false }],
  ['closing', PROJECTS.closing, { open: true, locked: true, closing: true }],
  ['closed', PROJECTS.closed, { open: false, locked: false, closing: false }],
  ['closed after archived main (closedReason)', PROJECTS.closedArchived, { open: false, locked: true, closing: false }],
  ['closed after archived main (closing + closedReason)', CLOSED_WITH_CLOSING, { open: false, locked: true, closing: false }],
];

// [label, event, { missing, open, closing, closed, closedArchived }]
const MAY_WRITE_TABLE = [
  ['no event (null)', null, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['ASSIGN', { typ: 'ASSIGN' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['WORK', { typ: 'WORK' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['ANSWER', { typ: 'ANSWER' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['RELEASE', { typ: 'RELEASE' }, { missing: false, open: true, closing: true, closed: false, closedArchived: false }],
  ['PREDECESSOR_RELEASE', { typ: 'PREDECESSOR_RELEASE' }, { missing: false, open: true, closing: true, closed: false, closedArchived: false }],
  ['MAIN_SWITCH', { typ: 'MAIN_SWITCH' }, { missing: false, open: true, closing: true, closed: false, closedArchived: false }],
  ['MSG', { typ: 'MSG' }, { missing: false, open: true, closing: true, closed: false, closedArchived: false }],
  ['QUESTION', { typ: 'QUESTION' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['HANDOFF', { typ: 'HANDOFF' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['HANDOFF_DATA', { typ: 'HANDOFF_DATA' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['HANDOFF_OK', { typ: 'HANDOFF_OK' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
  ['CHECK', { typ: 'CHECK' }, { missing: false, open: true, closing: false, closed: false, closedArchived: false }],
];

// [label, event, { missing, open, closing, closed, closedArchived }]
const MAY_END_DEADLINE_TABLE = [
  ['no event (null)', null, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['ASSIGN', { typ: 'ASSIGN' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['WORK', { typ: 'WORK' }, { missing: false, open: true, closing: false, closed: true, closedArchived: false }],
  ['ANSWER', { typ: 'ANSWER' }, { missing: false, open: true, closing: false, closed: true, closedArchived: false }],
  ['RELEASE', { typ: 'RELEASE' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['PREDECESSOR_RELEASE', { typ: 'PREDECESSOR_RELEASE' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['MAIN_SWITCH', { typ: 'MAIN_SWITCH' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['MSG', { typ: 'MSG' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['QUESTION', { typ: 'QUESTION' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['HANDOFF', { typ: 'HANDOFF' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['HANDOFF_DATA', { typ: 'HANDOFF_DATA' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['HANDOFF_OK', { typ: 'HANDOFF_OK' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
  ['CHECK', { typ: 'CHECK' }, { missing: false, open: true, closing: true, closed: true, closedArchived: true }],
];

test('project state predicates distinguish missing, open, closing, closed, and closed after archived main', () => {
  for (const [label, proj, expected] of STATE_PREDICATE_CASES) {
    assert.equal(isProjectOpen(proj), expected.open, `${label}: isProjectOpen`);
    assert.equal(isProjectLocked(proj), expected.locked, `${label}: isProjectLocked`);
    assert.equal(isProjectClosing(proj), expected.closing, `${label}: isProjectClosing`);
  }
});

test('mayWrite truth table across all project states and event types', () => {
  for (const [label, ev, expected] of MAY_WRITE_TABLE) {
    for (const state of STATE_KEYS) {
      assert.equal(mayWrite(PROJECTS[state], ev), expected[state], `mayWrite(${state}, ${label})`);
    }
  }
  // Default (omitted) event matches no-event row.
  assert.equal(mayWrite(undefined), false, 'mayWrite(undefined)');
  assert.equal(mayWrite(PROJECTS.missing), false, 'mayWrite(missing)');
  assert.equal(mayWrite(PROJECTS.open), true, 'mayWrite(open)');
  assert.equal(mayWrite(PROJECTS.closing), false, 'mayWrite(closing)');
  assert.equal(mayWrite(PROJECTS.closed), false, 'mayWrite(closed)');
  assert.equal(mayWrite(PROJECTS.closedArchived), false, 'mayWrite(closedArchived)');
  assert.equal(mayWrite(CLOSED_WITH_CLOSING, { typ: 'RELEASE' }), false, 'mayWrite(closed+closing, RELEASE)');
});

test('mayEndDeadline truth table across all project states and event types', () => {
  for (const [label, ev, expected] of MAY_END_DEADLINE_TABLE) {
    for (const state of STATE_KEYS) {
      assert.equal(mayEndDeadline(PROJECTS[state], ev), expected[state], `mayEndDeadline(${state}, ${label})`);
    }
  }
  assert.equal(mayEndDeadline(undefined, { typ: 'WORK' }), false, 'mayEndDeadline(undefined, WORK)');
  assert.equal(mayEndDeadline(CLOSED_WITH_CLOSING, { typ: 'WORK' }), false, 'mayEndDeadline(closed+closing, WORK)');
  assert.equal(mayEndDeadline(CLOSED_WITH_CLOSING, { typ: 'RELEASE' }), true, 'mayEndDeadline(closed+closing, RELEASE)');
});

test('assertNotLocked refuses only locked projects with CLOSING, exit 7, and exact text', () => {
  assert.doesNotThrow(() => assertNotLocked(null));
  assert.doesNotThrow(() => assertNotLocked(undefined));
  assert.doesNotThrow(() => assertNotLocked(PROJECTS.open));
  assert.doesNotThrow(() => assertNotLocked(PROJECTS.closed));

  for (const [label, proj] of [
    ['closing', PROJECTS.closing],
    ['closedArchived', PROJECTS.closedArchived],
    ['closed+closing', CLOSED_WITH_CLOSING],
  ]) {
    assert.throws(
      () => assertNotLocked(proj),
      (err) => err instanceof StateError
        && err.code === 'CLOSING'
        && err.exitCode === 7
        && err.message === 'Project is closing',
      `assertNotLocked(${label})`,
    );
  }
});

test('assertMayWrite checks CLOSING before NO_PROJECT and respects custom closedText', () => {
  const customText = 'Current session is not the main of an active project';

  assert.doesNotThrow(() => assertMayWrite(PROJECTS.open));
  assert.doesNotThrow(() => assertMayWrite(PROJECTS.open, customText));

  for (const [label, proj] of [
    ['missing (null)', null],
    ['missing (undefined)', undefined],
    ['closed', PROJECTS.closed],
  ]) {
    assert.throws(
      () => assertMayWrite(proj),
      (err) => err instanceof StateError
        && err.code === 'NO_PROJECT'
        && err.exitCode === 7
        && err.message === 'Project is no longer active',
      `assertMayWrite(${label}) default text`,
    );
    assert.throws(
      () => assertMayWrite(proj, customText),
      (err) => err instanceof StateError
        && err.code === 'NO_PROJECT'
        && err.exitCode === 7
        && err.message === customText,
      `assertMayWrite(${label}) custom text`,
    );
  }

  // When both locked and closed apply, CLOSING wins over NO_PROJECT (even with custom closedText).
  for (const [label, proj] of [
    ['closing', PROJECTS.closing],
    ['closedArchived', PROJECTS.closedArchived],
    ['closed+closing', CLOSED_WITH_CLOSING],
  ]) {
    assert.throws(
      () => assertMayWrite(proj),
      (err) => err instanceof StateError
        && err.code === 'CLOSING'
        && err.exitCode === 7
        && err.message === 'Project is closing',
      `assertMayWrite(${label}) default text`,
    );
    assert.throws(
      () => assertMayWrite(proj, customText),
      (err) => err instanceof StateError
        && err.code === 'CLOSING'
        && err.exitCode === 7
        && err.message === 'Project is closing',
      `assertMayWrite(${label}) custom text`,
    );
  }
});
