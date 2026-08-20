import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeChoicePayload,
  decodeChoicePayload,
  newChoiceToken,
} from '../core/choice-payload.js';
import { SlidingWindowLimiter, TelegramRateLimiter } from '../telegram/rate-limit.js';

// ── Choice payload ──────────────────────────────────────────────────────

test('encode/decode round-trip', () => {
  const payload = encodeChoicePayload('abc123', 'model claude-sonnet-4-6');
  const decoded = decodeChoicePayload(payload);
  assert.ok(decoded);
  assert.equal(decoded.token, 'abc123');
  assert.equal(decoded.value, 'model claude-sonnet-4-6');
});

test('decode: foreign payload → null', () => {
  assert.equal(decodeChoicePayload('something-else'), null);
  assert.equal(decodeChoicePayload('cl:'), null);
  assert.equal(decodeChoicePayload('cl:novalue'), null);
  assert.equal(decodeChoicePayload('cl::empty'), null);
});

test('decode: token containing colons splits on the first one', () => {
  const decoded = decodeChoicePayload('cl:abc:value:with:colons');
  assert.ok(decoded);
  assert.equal(decoded.token, 'abc');
  assert.equal(decoded.value, 'value:with:colons');
});

test('newChoiceToken: 6 chars, base36', () => {
  for (let i = 0; i < 20; i++) {
    const t = newChoiceToken();
    assert.equal(t.length, 6, `token ${t} not 6 chars`);
    assert.match(t, /^[0-9a-z]+$/);
  }
});

test('newChoiceToken: extremely unlikely collision on 20 draws', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) seen.add(newChoiceToken());
  assert.equal(seen.size, 20, 'expected no collisions in 20 draws');
});

// ── Sliding window limiter ──────────────────────────────────────────────

test('SlidingWindowLimiter: 3-per-1s allows 3 immediate, blocks the 4th', async () => {
  const lim = new SlidingWindowLimiter({ maxPerWindow: 3, windowMs: 1000 });
  // Take all three slots right away
  await Promise.all([lim.acquire(), lim.acquire(), lim.acquire()]);
  assert.equal(lim.used, 3);

  // The 4th should NOT resolve within ~50ms (the window still has
  // ~950ms left). We race acquire() against a setTimeout so the test
  // doesn't hang if the limiter is buggy.
  const fourth = lim.acquire();
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('fourth acquire should have waited')), 80),
  );
  await assert.rejects(() => Promise.race([fourth, timeout]));
  // Cleanup — let the fourth through after we restore its window
  // (just give up waiting for it; the test process will exit).
  fourth.catch(() => {});
});

test('SlidingWindowLimiter: capacity returns after the window slides', async () => {
  const lim = new SlidingWindowLimiter({ maxPerWindow: 2, windowMs: 80 });
  await lim.acquire();
  await lim.acquire();
  // Wait for the window to slide
  await new Promise((r) => setTimeout(r, 120));
  // Should now be able to take a slot again
  const t = await lim.acquire();
  assert.ok(t > 0);
  assert.equal(lim.used, 1);
});

test('SlidingWindowLimiter: reserveFor pushes the next-available forward', async () => {
  const lim = new SlidingWindowLimiter({ maxPerWindow: 5, windowMs: 1000 });
  await lim.acquire();
  lim.reserveFor(200);
  // Next acquire should wait ~200ms (or less if window slides)
  const start = Date.now();
  await lim.acquire();
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 100, `expected ~200ms wait, got ${elapsed}ms`);
});

// ── TelegramRateLimiter (global + per-chat) ──────────────────────────────

test('TelegramRateLimiter: acquires both windows', async () => {
  const rl = new TelegramRateLimiter();
  const t = await rl.acquire('123');
  assert.ok(t > 0);
  assert.equal(rl.chatCount, 1);
});

test('TelegramRateLimiter: per-chat slots are independent', async () => {
  const rl = new TelegramRateLimiter();
  // Saturate chat A's per-chat window
  const limA = rl.limiterFor('A');
  for (let i = 0; i < 20; i++) await limA.acquire();
  // Chat B should still be able to acquire its own window
  const t = await rl.acquire('B');
  assert.ok(t > 0);
});

test('TelegramRateLimiter: applyServerBackoff extends both windows', async () => {
  const rl = new TelegramRateLimiter();
  await rl.acquire('chat1');
  rl.applyServerBackoff('chat1', 200);
  // Global cooldown applies to any chat
  const start = Date.now();
  await rl.acquire('chat2');
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 100, `expected ~200ms global cooldown, got ${elapsed}ms`);
});