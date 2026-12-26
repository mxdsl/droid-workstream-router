import { test } from 'node:test';

// The operating systems that have a state lock.
export const OS_LOCK = ['win32', 'darwin', 'linux'].includes(process.platform);

// The optional auto-updater runs on Windows and macOS only: anywhere else it stops at its own lock.
const UPDATER = ['win32', 'darwin'].includes(process.platform);
export const updaterTest = (name, fn) => test(name, { skip: !UPDATER && 'the updater supports Windows and macOS only' }, fn);

// Releases before Linux support refuse the state lock there, so they cannot build a state to start from.
