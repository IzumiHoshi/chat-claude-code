// Telegram PlatformAdapter — implements the platform-agnostic interface
// from src/core/types.ts using the Bot API client + long-poll monitor.
//
// Single BotToken, multi-chat: each chat_id is its own session.

import { logger } from '../logger.js';
import type {
  AdapterEvent,
  CallbackReply,
  InboundAttachment,
  InboundMessage,
  PlatformAdapter,
} from '../core/types.js';
import { TelegramApi } from './api.js';
import { createTelegramMonitor } from './monitor.js';
import { resolveAttachment, downloadAttachment } from './media.js';
import type { TelegramUpdate } from './types.js';

export interface TelegramAdapterOptions {
  /** Bot token from @BotFather. */
  botToken: string;
  /**
   * Optional comma-separated numeric user id allowlist. If set, messages
   * from non-allowlisted users are silently dropped (and logged once per
   * sender) so an open bot can't be abused.
   */
  allowedUsers?: string[];
  /** Optional bot id for logging / session key prefix (overridden by getMe). */
  botId?: string;
}

export class TelegramAdapter implements PlatformAdapter {
  readonly platformName = 'telegram';
  readonly botToken: string;
  readonly allowedUsers?: Set<string>;
  private readonly api: TelegramApi;
  botId: string;
  private readonly monitorCallbacks: {
    onEvent: (event: AdapterEvent) => void;
  };
  private monitor: ReturnType<typeof createTelegramMonitor> | null = null;
  private warnedSenders = new Set<string>();
  private started = false;

  constructor(opts: TelegramAdapterOptions) {
    this.botToken = opts.botToken;
    this.api = new TelegramApi(opts.botToken);
    this.botId = opts.botId ?? 'unknown';
    if (opts.allowedUsers && opts.allowedUsers.length > 0) {
      this.allowedUsers = new Set(
        opts.allowedUsers
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            const n = Number(s);
            return Number.isFinite(n) ? String(n) : s;
          }),
      );
    }
    this.monitorCallbacks = { onEvent: () => {} };
  }

  /** Wire the callback that the monitor pushes events into. Must be called before start(). */
  setEventSink(sink: (event: AdapterEvent) => void): void {
    this.monitorCallbacks.onEvent = sink;
  }

  async start(): Promise<void> {
    if (this.started) return;
    const me = await this.api.getMe();
    this.botId = String(me.id);
    logger.info('Telegram bot authenticated', {
      botId: me.id,
      username: me.username,
      firstName: me.first_name,
    });
    this.monitor = createTelegramMonitor(this.api, this.monitorCallbacks);
    await this.monitor.run();
    this.started = true;
  }

  async stop(): Promise<void> {
    this.monitor?.stop();
    this.monitor = null;
    this.started = false;
  }

  async sendText(target: string, text: string): Promise<void> {
    await this.api.sendMessage({ chat_id: target, text });
  }

  async sendFile(target: string, filePath: string, caption?: string): Promise<void> {
    await this.api.sendFile({ chat_id: target, filePath, caption });
  }

  async sendChoice(
    target: string,
    text: string,
    buttons: Array<{ label: string; callbackData: string }>,
  ): Promise<void> {
    await this.api.sendMessage({
      chat_id: target,
      text,
      reply_markup: {
        inline_keyboard: [buttons.map((b) => ({ text: b.label, callback_data: b.callbackData }))],
      },
    });
  }

  async downloadAttachment(attachment: InboundAttachment): Promise<string | null> {
    return downloadAttachment(this.api, attachment);
  }

  async answerCallback(reply: CallbackReply): Promise<void> {
    await this.api.answerCallbackQuery(reply.callbackId, reply.text, !reply.dismissAlert);
  }

  /**
   * Allow the caller (or tests) to inject a Telegram Update and have it
   * flow through the same shape conversion the monitor uses.
   */
  injectUpdate(update: TelegramUpdate): InboundMessage | null {
    const ev = mapTelegramUpdateToEvent(update, this.botId);
    if (!ev || ev.kind !== 'message' || !ev.message) return null;
    return ev.message;
  }

  isAllowed(userId: string): boolean {
    if (!this.allowedUsers) return true;
    return this.allowedUsers.has(userId);
  }

  shouldAccept(message: InboundMessage): boolean {
    if (!this.allowedUsers) return true;
    if (this.isAllowed(message.senderId)) return true;
    if (!this.warnedSenders.has(message.senderId)) {
      this.warnedSenders.add(message.senderId);
      logger.warn('Telegram message from non-allowlisted sender — dropped', {
        senderId: message.senderId,
        chatId: message.replyTarget,
      });
    }
    return false;
  }
}

/**
 * Same conversion as monitor.ts/mapTelegramUpdate, but bound to a known
 * bot id so the session key is deterministic. Kept as a separate function
 * to avoid coupling tests to the monitor module's internals.
 */
export function mapTelegramUpdateToEvent(
  update: TelegramUpdate,
  botId: string,
): AdapterEvent | null {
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
  const sessionKey = `telegram:${botId}:${chatId}`;
  const text = msg.text ?? msg.caption ?? '';
  const attachment = resolveAttachment(msg);
  const out: InboundMessage = {
    platform: 'telegram',
    sessionKey,
    senderId,
    replyTarget: chatId,
    text,
    updateId: update.update_id,
  };
  if (attachment) {
    if (msg.photo?.length) {
      out.image = attachment;
    } else {
      out.file = attachment;
    }
  }
  return { kind: 'message', message: out };
}