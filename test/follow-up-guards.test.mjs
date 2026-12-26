import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeUtf8File } from '../workstream-router/bin/state.mjs';

test('decodeUtf8File with two leading BOMs preserves one leading U+FEFF', () => {
  const twoBoms = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
    Buffer.from('hello', 'utf8'),
  ]);
  const decoded = decodeUtf8File(twoBoms, 'double-bom.txt');
  assert.equal(decoded, '\ufeffhello');
  assert.equal(decoded.codePointAt(0), 0xfeff);
});
