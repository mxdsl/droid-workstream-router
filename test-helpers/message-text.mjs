import assert from 'node:assert/strict';
import { parseHeader } from '../workstream-router/bin/delivery.mjs';

function splitHeaderLines(raw) {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  return { lines, hdr: parseHeader(lines[0]) };
}

export function extractBodyText(postBodyText) {
  const { lines, hdr } = splitHeaderLines(postBodyText);
  assert.ok(hdr, `expected valid [wsr/1 ...] header, got: ${lines[0]}`);
  if (hdr.kind === 'reply') {
    return { hdr, text: lines.slice(2).join('\n') };
  }
  assert.equal(lines[1], '', 'expected blank line after header');
  assert.match(lines[2], /^From ".+" \(Workstream-Router\)$/, `expected From line, got: ${lines[2]}`);
  assert.equal(lines[3], '', 'expected blank line after From line');
  return { hdr, text: lines.slice(4).join('\n') };
}

export function extractReply(rawBody) {
  const { lines, hdr } = splitHeaderLines(rawBody);
  assert.ok(hdr && hdr.kind === 'reply', `expected ACK/NACK reply header, got: ${lines[0]}`);
  return { hdr, body: lines.slice(2).join('\n').trim() };
}
