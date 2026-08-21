// Token-bounded rate limiter for the Telegram Bot API.
//
// Telegram publishes two limits that apply to bot-side send traffic:
//   - 30 messages per second across the whole bot (global)
//   - 20 messages per minute per chat (per-chat)
//
// Both are enforced server-side; the API responds with 429 + retry_after.
// To avoid the trip in the first place, we pre-shape traffic with a
// sliding-window limiter and queue any over-budget sends until the
// window slides forward.
//
// We do NOT drop messages — every acquire() awaits until it can proceed.
// Callers cancel by aborting the signal.

export interface RateLimitConfig {
  /** Max sends allowed within the rolling window. */
  maxPerWindow: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export class SlidingWindowLimiter {
  private readonly cfg: RateLimitConfig;
  private readonly timestamps: number[] = [];
  private nextAvailable = 0;

  constructor(cfg: RateLimitConfig) {
    this.cfg = cfg;
  }

  /**
   * Wait until a new send slot is available. Resolves with the wall-clock
   * time the send can fire at (== Date.now() if immediate).
   */
  async acquire(signal?: AbortSignal): Promise<number> {
    while (true) {
      const now = Date.now();
      // Drop timestamps that fell out of the window.
      const cutoff = now - this.cfg.windowMs;
      while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
        this.timestamps.shift();
      }

      const budget = this.cfg.maxPerWindow - this.timestamps.length;
      const target = Math.max(now, this.nextAvailable);

      if (budget > 0 && target <= now) {
        // Capacity and no cooldown — take the slot immediately.
        this.timestamps.push(now);
        return now;
      }

      // Either out of capacity or in cooldown. Compute wait.
      const nextExpiry = this.timestamps.length > 0
        ? this.timestamps[0] + this.cfg.windowMs
        : now;
      const cooldownEnd = this.nextAvailable;
      const wait = Math.max(nextExpiry, cooldownEnd) - now;

      if (wait <= 0) continue;
      await sleepWithAbort(Math.min(wait, 5_000), signal);
    }
  }

  /**
   * Reserve a slot for a future send. Used after the server returns
   * `retry_after` so the client backs off without losing messages.
   */
  reserveFor(ms: number): void {
    this.nextAvailable = Math.max(this.nextAvailable, Date.now() + ms);
  }

  /** Diagnostic: how many slots are currently used. */
  get used(): number {
    return this.timestamps.length;
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    }, { once: true });
  });
}

/**
 * The two published Telegram bot-side limits, combined into one limiter.
 * Both windows must be open before a send proceeds.
 */
export class TelegramRateLimiter {
  readonly global = new SlidingWindowLimiter({ maxPerWindow: 30, windowMs: 1_000 });
  /** Per-chat limiters, lazily created on first use of each chat. */
  private readonly perChat = new Map<string | number, SlidingWindowLimiter>();

  limiterFor(chatId: string | number): SlidingWindowLimiter {
    let l = this.perChat.get(chatId);
    if (!l) {
      l = new SlidingWindowLimiter({ maxPerWindow: 20, windowMs: 60_000 });
      this.perChat.set(chatId, l);
    }
    return l;
  }

  /**
   * Acquire both the global and per-chat slots, then return.
   * Either can throw if the caller aborts.
   */
  async acquire(chatId: string | number, signal?: AbortSignal): Promise<number> {
    const chat = this.limiterFor(chatId);
    // Always check global first — a saturated global limiter is
    // system-wide and more important to honor than a single chat's.
    await this.global.acquire(signal);
    return chat.acquire(signal);
  }

  /** Tell the limiter the server asked us to back off (retry_after). */
  applyServerBackoff(chatId: string | number, ms: number): void {
    this.global.reserveFor(ms);
    this.limiterFor(chatId).reserveFor(ms);
  }

  /** Diagnostic: count of distinct chats currently being tracked. */
  get chatCount(): number {
    return this.perChat.size;
  }
}