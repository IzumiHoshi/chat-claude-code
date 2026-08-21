// Long-poll monitor for Telegram Bot API.
//
// Mirrors the WeChat monitor: controller-aborted, exponential-ish backoff
// on transient errors, dedup via update_id, and fire-and-forget dispatch
// to the core loop so a permission prompt (y/n) can interrupt a running
// query without blocking new polls.

import { logger } from '../logger.js';
import type { TelegramApi } from './api.js';
import type { AdapterEvent } from '../core/types.js';

const BACKOFF_SHORT_MS = 1_000;
const BACKOFF_LONG_MS = 15_000;
const BACKOFF_THRESHOLD = 5;

export interface MonitorCallbacks {
  onEvent: (event: AdapterEvent) => void;
}

export function createTelegramMonitor(api: TelegramApi, callbacks: MonitorCallbacks) {
  const controller = new AbortController();
  const recentUpdateIds = new Set<number>();
  const MAX_UPDATE_IDS = 2_000;

  async function run(): Promise<void> {
    let consecutiveFailures = 0;

    while (!controller.signal.aborted) {
      try {
        const updates = await api.getUpdates(100, 25);
        if (updates.length > 0) {
          logger.info('Telegram received updates', { count: updates.length });
        }
        for (const update of updates) {
          // Skip already-processed
          if (recentUpdateIds.has(update.update_id)) continue;
          recentUpdateIds.add(update.update_id);
          if (recentUpdateIds.size > MAX_UPDATE_IDS) {
            const drop = recentUpdateIds.size - MAX_UPDATE_IDS;
            const it = recentUpdateIds.values();
            for (let i = 0; i < drop; i++) {
              const v = it.next().value;
              if (v !== undefined) recentUpdateIds.delete(v);
            }
          }
          // Map → AdapterEvent and dispatch
          const event = mapTelegramUpdate(update);
          if (event) {
            callbacks.onEvent(event);
          } else {
            // Acknowledged but ignored (e.g. unsupported message kind).
            api.acknowledgeUpdate(update.update_id);
          }
        }
        consecutiveFailures = 0;
      } catch (err) {
        if (controller.signal.aborted) break;
        consecutiveFailures++;
        const errorMsg = err instanceof Error ? err.message : String(err);
        logger.error('Telegram monitor error', {
          error: errorMsg,
          consecutiveFailures,
        });
        const backoff =
          consecutiveFailures >= BACKOFF_THRESHOLD ? BACKOFF_LONG_MS : BACKOFF_SHORT_MS;
        await sleep(backoff, controller.signal);
      }
    }
    logger.info('Telegram monitor stopped');
  }

  function stop(): void {
    if (!controller.signal.aborted) {
      logger.info('Stopping Telegram monitor...');
      controller.abort();
    }
  }

  return { run, stop };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * Map a Telegram Update to the platform-agnostic AdapterEvent shape used
 * by the core loop. Returns null for update kinds we ignore (channel
 * posts without a sender, inline queries, etc.).
 */
function mapTelegramUpdate(update: import('./types.js').TelegramUpdate): AdapterEvent | null {
  if (update.callback_query) {
    const cb = update.callback_query;
    if (!cb.message?.chat?.id || !cb.data) return null;
    return {
      kind: 'callback',
      callback: {
        callbackId: cb.id,
        payload: cb.data,
        chatId: String(cb.message.chat.id),
        senderId: String(cb.from.id),
      },
    };
  }
  const msg = update.message ?? update.edited_message;
  if (!msg || !msg.chat || !msg.from) return null;
  const chatId = String(msg.chat.id);
  const senderId = String(msg.from.id);
  const sessionKey = `telegram:${chatId}`;
  const text = msg.text ?? msg.caption ?? '';
  return {
    kind: 'message',
    message: {
      platform: 'telegram',
      sessionKey,
      senderId,
      replyTarget: chatId,
      text,
      updateId: update.update_id,
    },
  };
}