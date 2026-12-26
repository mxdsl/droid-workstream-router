import fs from 'node:fs';
import * as fsp from 'node:fs/promises';

// Everything not listed here counts as a write, so a new Node function is noticed until it is known to only read.
const READ_FS_METHODS = new Set([
  'access', 'glob', 'lstat', 'opendir', 'readdir', 'readlink', 'realpath', 'stat', 'statfs', 'watch',
]);

const FLAGS_OF = {
  open: (args) => args[1],
  readFile: (args) => args[1]?.flag,
};

const TWO_PATH_METHODS = new Set(['copyFile', 'cp', 'link', 'rename', 'symlink']);

function isOpenWriteFlag(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === 'string') return flags !== 'r' && flags !== 'rs' && flags !== 'sr';
  if (typeof flags === 'number') {
    const mask = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT
      | fs.constants.O_TRUNC | fs.constants.O_APPEND;
    return (flags & mask) !== 0;
  }
  return true;
}

export function isFsWrite(name, args) {
  if (Object.hasOwn(FLAGS_OF, name)) return isOpenWriteFlag(FLAGS_OF[name](args));
  return !READ_FS_METHODS.has(name);
}

export const MAY_WRITE_FS_METHODS = Object.keys(fsp).filter(
  (name) => typeof fsp[name] === 'function' && !READ_FS_METHODS.has(name),
);

export function fsPathArgs(name, args) {
  return args.slice(0, TWO_PATH_METHODS.has(name) ? 2 : 1);
}
