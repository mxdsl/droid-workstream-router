import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { MAY_WRITE_FS_METHODS, isFsWrite } from '../test-helpers/fs-writes.mjs';

const WRITES = [
  'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'lchmod', 'lchown', 'link', 'lutimes',
  'mkdir', 'mkdtemp', 'mkdtempDisposable', 'rename', 'rm', 'rmdir', 'symlink', 'truncate',
  'unlink', 'utimes', 'writeFile', 'addedLater',
];

const READS = [
  'access', 'glob', 'lstat', 'opendir', 'readdir', 'readlink', 'realpath', 'stat', 'statfs', 'watch',
];

const WRITE_FLAGS = ['w', 'w+', 'a', 'a+', 'r+', 'wx', fs.constants.O_WRONLY | fs.constants.O_CREAT];
const READ_FLAGS = [undefined, 'r', 'rs', fs.constants.O_RDONLY];

test('isFsWrite and MAY_WRITE_FS_METHODS classify reads, writes and flags', () => {
  const cases = [
    ...WRITES.map((name) => [name, ['p', 'q'], true]),
    ...READS.map((name) => [name, ['p'], false]),
    ...WRITE_FLAGS.flatMap((flag) => [
      ['open', ['p', flag], true],
      ['readFile', ['p', { flag }], true],
    ]),
    ...READ_FLAGS.flatMap((flag) => [
      ['open', ['p', flag], false],
      ['readFile', ['p', { flag }], false],
    ]),
    ['readFile', ['p', 'utf8'], false],
    ['readFile', ['p'], false],
  ];

  for (const [name, args, want] of cases) {
    assert.equal(isFsWrite(name, args), want, `isFsWrite(${JSON.stringify(name)}, ${inspect(args)})`);
  }

  const readSet = new Set(READS);
  const expected = Object.keys(fsp)
    .filter((name) => typeof fsp[name] === 'function' && !readSet.has(name))
    .sort();
  assert.deepEqual([...MAY_WRITE_FS_METHODS].sort(), expected, 'MAY_WRITE_FS_METHODS');
});
