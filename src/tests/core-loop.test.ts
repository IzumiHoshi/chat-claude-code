import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitMessage, createLoopHandles } from '../core/message-loop.js';
import type { InboundMessage } from '../core/types.js';

test('splitMessage: short text → single chunk', () => {
  assert.deepEqual(splitMessage('hello', 4000), ['hello']);
});

test('splitMessage: respects paragraph boundaries', () => {
  const text = 'para1\n\npara2\n\npara3';
  const chunks = splitMessage(text, 20);
  // Each para fits; they should join with \n\n when under cap
  assert.ok(chunks.length >= 1);
  assert.ok(chunks.every((c) => c.length <= 20));
  assert.ok(chunks.join('\n\n').includes('para1'));
  assert.ok(chunks.join('\n\n').includes('para3'));
});

test('splitMessage: oversized block → hard split at safe point', () => {
  const text = 'x'.repeat(9000);
  const chunks = splitMessage(text, 4000);
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(c.length <= 4000);
});

test('splitMessage: preserves content across chunks', () => {
  const text = 'a'.repeat(8000) + 'b'.repeat(8000);
  const chunks = splitMessage(text, 4000);
  const rejoined = chunks.join('');
  assert.equal(rejoined.length, text.length);
});

test('createLoopHandles: independent maps', () => {
  const a = createLoopHandles();
  const b = createLoopHandles();
  a.queues.set('s1', []);
  assert.equal(b.queues.has('s1'), false, 'handles must be isolated per call');
});