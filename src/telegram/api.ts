// Minimal Telegram Bot API client.
//
// Zero external dependencies: uses Node 18+ built-in fetch. Long-polls
// getUpdates. Supports the methods we use: getMe / getUpdates / getFile /
// sendMessage / sendPhoto / sendDocument / sendVideo / sendVoice /
// sendAnimation / answerCallbackQuery.
//
// Note: `chat_id` is passed through as-is (string or number). Telegram
// accepts both; the `normalize_telegram_chat_id` helper in this module
// guards against a bare `int()` crashing on `@username` chat ids.

import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { logger } from '../logger.js';
import type {
  TelegramApiResponse,
  TelegramFile,
  TelegramGetUpdatesResponse,
  TelegramUpdate,
  TelegramUserInfo,
  SendMessageArgs,
  SendFileArgs,
} from './types.js';
import { TelegramRateLimiter } from './rate-limit.js';

const TELEGRAM_API_BASE = 'https://api.telegram.org';

const LONG_POLL_TIMEOUT_S = 30;
const MIN_POLL_INTERVAL_MS = 100;
const MAX_POLL_INTERVAL_MS = 3_000;
const MAX_RETRIES_429 = 3;

/**
 * Coerce a chat_id to the form Telegram accepts. Numeric ids (including
 * negative channel ids) pass through as numbers; usernames pass through
 * as strings. Mirrors Hermes's `normalize_telegram_chat_id`.
 */
export function normalizeChatId(chatId: string | number): string | number {
  if (typeof chatId === 'number') return chatId;
  const s = String(chatId).trim();
  const n = Number(s);
  return Number.isFinite(n) && s.length > 0 && !/[a-zA-Z]/.test(s) ? n : s;
}

export class TelegramApi {
  private readonly token: string;
  private readonly baseUrl: string;
  /** Current allowed offset for getUpdates; cleared on transient errors. */
  private offset: number | null = null;
  /** Pre-shape send traffic to stay under Telegram's published limits. */
  private readonly rateLimiter = new TelegramRateLimiter();

  constructor(token: string) {
    if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
      throw new Error(
        'Invalid TELEGRAM_BOT_TOKEN — expected format `<digits>:<35-ish chars>` from @BotFather',
      );
    }
    this.token = token;
    this.baseUrl = `${TELEGRAM_API_BASE}/bot${token}`;
  }

  private async call<T>(
    method: string,
    formFields: Record<string, string> = {},
    chatIdForLimiter?: string | number,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      // Throttle send traffic before issuing the request. Reads are not
      // throttled (getUpdates / getMe / getFile / answerCallback).
      if (chatIdForLimiter !== undefined) {
        try {
          await this.rateLimiter.acquire(chatIdForLimiter);
        } catch (err) {
          // Aborted while waiting — bubble up.
          throw err;
        }
      }
      const body = new URLSearchParams(formFields);
      const res = await fetch(`${this.baseUrl}/${method}`, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });

      let parsed: TelegramApiResponse<T>;
      try {
        parsed = (await res.json()) as TelegramApiResponse<T>;
      } catch (err) {
        throw new Error(
          `Telegram ${method}: non-JSON response (status ${res.status}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (parsed.ok && parsed.result !== undefined) {
        return parsed.result as T;
      }

      // Rate-limit — respect retry_after, with bounded retries.
      if (parsed.parameters?.retry_after !== undefined) {
        if (attempt >= MAX_RETRIES_429) {
          throw new Error(
            `Telegram ${method}: rate-limited after ${MAX_RETRIES_429} attempts: ${parsed.description ?? 'unknown'}`,
          );
        }
        const wait = parsed.parameters.retry_after * 1000;
        if (chatIdForLimiter !== undefined) {
          this.rateLimiter.applyServerBackoff(chatIdForLimiter, wait);
        }
        logger.warn(`Telegram ${method} rate-limited, waiting ${wait}ms`, {
          attempt: attempt + 1,
        });
        await new Promise((r) => setTimeout(r, wait));
        attempt++;
        continue;
      }

      throw new Error(
        `Telegram ${method} failed: ${parsed.description ?? 'unknown error'} (code ${parsed.error_code ?? '?'})`,
      );
    }
  }

  /** Verify the bot token and fetch bot metadata. */
  async getMe(): Promise<TelegramUserInfo> {
    return this.call<TelegramUserInfo>('getMe');
  }

  /**
   * Long-poll getUpdates. Returns up to `limit` updates since `offset`.
   * The caller advances the offset by `update.update_id + 1`.
   */
  async getUpdates(limit = 100, timeout = LONG_POLL_TIMEOUT_S): Promise<TelegramUpdate[]> {
    const fields: Record<string, string> = {
      timeout: String(timeout),
      limit: String(limit),
      allowed_updates: JSON.stringify([
        'message',
        'edited_message',
        'callback_query',
      ]),
    };
    if (this.offset !== null) fields.offset = String(this.offset);
    try {
      const resp = await this.call<TelegramGetUpdatesResponse>('getUpdates', fields);
      const updates = resp.result ?? [];
      if (updates.length > 0) {
        this.offset = Math.max(...updates.map((u) => u.update_id)) + 1;
      }
      return updates;
    } catch (err) {
      // Transient: drop the offset so we don't lose updates on retry.
      if (
        err instanceof Error &&
        /timeout|network|fetch|ECONN|ETIMEDOUT|ENOTFOUND/i.test(err.message)
      ) {
        this.offset = null;
      }
      throw err;
    }
  }

  /** Tell Telegram we've consumed an update, preventing redelivery. */
  acknowledgeUpdate(updateId: number): void {
    if (this.offset === null || updateId + 1 > this.offset) {
      this.offset = updateId + 1;
    }
  }

  /** Resolve a file_id to a Telegram-hosted path (then use downloadFile). */
  async getFile(fileId: string): Promise<TelegramFile> {
    return this.call<TelegramFile>('getFile', { file_id: fileId });
  }

  /** Download a file from Telegram using the path returned by getFile. */
  async downloadFileBytes(filePath: string): Promise<Buffer> {
    const url = `${TELEGRAM_API_BASE}/file/bot${this.token}/${filePath}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Telegram file download failed: ${res.status} ${res.statusText}`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  /** Send a text message. Markdown-V2 escaping is handled by the caller if used. */
  async sendMessage(args: SendMessageArgs): Promise<{ message_id: number }> {
    const fields: Record<string, string> = {
      chat_id: String(normalizeChatId(args.chat_id)),
      text: args.text,
    };
    if (args.parse_mode) fields.parse_mode = args.parse_mode;
    if (args.reply_to_message_id !== undefined) {
      fields.reply_to_message_id = String(args.reply_to_message_id);
    }
    if (args.reply_markup) fields.reply_markup = JSON.stringify(args.reply_markup);
    if (args.disable_notification) fields.disable_notification = 'true';
    return this.call<{ message_id: number }>('sendMessage', fields, args.chat_id);
  }

  /** Answer an inline-keyboard callback (dismiss alert button). */
  async answerCallbackQuery(
    callbackQueryId: string,
    text?: string,
    showAlert = false,
  ): Promise<boolean> {
    const fields: Record<string, string> = {
      callback_query_id: callbackQueryId,
      show_alert: showAlert ? 'true' : 'false',
    };
    if (text) fields.text = text;
    // answerCallbackQuery has its own higher rate limit (one per
    // callback), so we bypass the limiter.
    return this.call<boolean>('answerCallbackQuery', fields);
  }

  /**
   * Send a file using the appropriate send* endpoint based on mime type.
   * Returns the sent message id.
   */
  async sendFile(args: SendFileArgs): Promise<{ message_id: number }> {
    const chatId = normalizeChatId(args.chat_id);
    const filePath = args.filePath;
    if (!filePath) throw new Error('sendFile: empty filePath');
    const stat = statSync(filePath);
    if (!stat.isFile()) throw new Error(`sendFile: not a regular file: ${filePath}`);
    if (stat.size > 50 * 1024 * 1024) {
      throw new Error(
        `sendFile: file too large for Bot API (${stat.size} bytes, max 50MB). Use a local upload endpoint for larger files.`,
      );
    }
    const buffer = readFileSync(filePath);
    const fileName = basename(filePath);
    const mime = guessMimeFromName(fileName);
    const method = pickSendMethod(mime, fileName);

    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (args.caption) {
      form.append('caption', args.caption);
      if (args.parse_mode) form.append('parse_mode', args.parse_mode);
    }
    if (args.reply_to_message_id !== undefined) {
      form.append('reply_to_message_id', String(args.reply_to_message_id));
    }
    const blob = new Blob([buffer], { type: mime });
    form.append(method.field, blob, fileName);

    const res = await fetch(`${this.baseUrl}/${method.name}`, {
      method: 'POST',
      body: form,
    });
    const parsed = (await res.json()) as TelegramApiResponse<{ message_id: number }>;
    if (!parsed.ok || !parsed.result) {
      // Rate-limited mid-flight — apply server-told cooldown and let the
      // caller decide to retry or surface the error.
      if (parsed.parameters?.retry_after !== undefined) {
        this.rateLimiter.applyServerBackoff(chatId, parsed.parameters.retry_after * 1000);
      }
      throw new Error(
        `Telegram ${method.name} failed: ${parsed.description ?? 'unknown'} (code ${parsed.error_code ?? '?'})`,
      );
    }
    return parsed.result;
  }

  /** Expose the minimum poll interval so the monitor can pace itself. */
  get minPollIntervalMs(): number {
    return MIN_POLL_INTERVAL_MS;
  }

  get maxPollIntervalMs(): number {
    return MAX_POLL_INTERVAL_MS;
  }
}

/** Decide which Bot API send* method fits a file. */
function pickSendMethod(
  mime: string,
  fileName: string,
): { name: string; field: string } {
  const lower = fileName.toLowerCase();
  if (mime.startsWith('image/') && !lower.endsWith('.gif')) return { name: 'sendPhoto', field: 'photo' };
  if (mime === 'image/gif' || lower.endsWith('.gif')) return { name: 'sendAnimation', field: 'animation' };
  if (mime.startsWith('video/')) return { name: 'sendVideo', field: 'video' };
  if (mime.startsWith('audio/')) return { name: 'sendVoice', field: 'voice' };
  return { name: 'sendDocument', field: 'document' };
}

/** Naive mime guess from extension. The fallback is application/octet-stream. */
function guessMimeFromName(fileName: string): string {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    rtf: 'application/rtf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
  };
  return map[ext] ?? 'application/octet-stream';
}