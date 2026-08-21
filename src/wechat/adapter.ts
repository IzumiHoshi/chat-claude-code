// WeChat PlatformAdapter — wraps the existing WeChat transport modules
// (api, monitor, send, media) into the platform-agnostic interface used
// by the core loop. The underlying WeChat modules are kept intact so
// they can still be exercised independently.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { logger } from '../logger.js';
import type { AdapterEvent, InboundAttachment, PlatformAdapter } from '../core/types.js';
import { WeChatApi } from './api.js';
import { createMonitor } from './monitor.js';
import { createSender } from './send.js';
import {
  downloadImage,
  downloadFile,
  extractText,
  extractFirstImageUrl,
  extractFirstFileItem,
} from './media.js';
import { MessageType, type MessageItem, type WeixinMessage } from './types.js';
import type { AccountData } from './accounts.js';

export interface WeChatAdapterOptions {
  account: AccountData;
  /** Optional explicit user id allowlist (overrides account.userId). */
  allowedUserId?: string;
}

export class WeChatAdapter implements PlatformAdapter {
  readonly platformName = 'wechat';
  private readonly api: WeChatApi;
  private readonly sender: ReturnType<typeof createSender>;
  private readonly allowedUserId: string;
  private readonly botAccountId: string;
  private monitor: ReturnType<typeof createMonitor> | null = null;
  private eventSink: (event: AdapterEvent) => void = () => {};

  constructor(opts: WeChatAdapterOptions) {
    this.api = new WeChatApi(opts.account.botToken, opts.account.baseUrl);
    this.sender = createSender(this.api, opts.account.accountId);
    this.allowedUserId = opts.allowedUserId ?? opts.account.userId ?? '';
    this.botAccountId = opts.account.accountId;
  }

  setEventSink(sink: (event: AdapterEvent) => void): void {
    this.eventSink = sink;
  }

  async start(): Promise<void> {
    const monitor = createMonitor(this.api, {
      onMessage: async (msg: WeixinMessage) => {
        const event = this.mapMessage(msg);
        if (event) this.eventSink(event);
      },
      onSessionExpired: () => {
        logger.warn('WeChat session expired, please re-run setup');
      },
    });
    this.monitor = monitor;
    await monitor.run();
  }

  async stop(): Promise<void> {
    this.monitor?.stop();
    this.monitor = null;
  }

  async sendText(target: string, text: string): Promise<void> {
    // WeChat sender needs (toUserId, contextToken). Outbound-only sends have
    // no inbound context, so we pass an empty string — the iLink backend
    // accepts this for non-rate-limited payloads.
    await this.sender.sendText(target, '', text);
  }

  async sendFile(target: string, filePath: string, _caption?: string): Promise<void> {
    const resolved = filePath.replace(/^~/, process.env.HOME ?? '');
    const absolute = resolve(resolved);
    if (!existsSync(absolute)) {
      await this.sendText(target, `文件不存在: ${absolute}`);
      return;
    }
    await this.sender.sendFile(target, '', absolute);
  }

  async downloadAttachment(attachment: InboundAttachment): Promise<string | null> {
    const ref = attachment.originalRef as { kind: 'image' | 'file'; item: MessageItem } | undefined;
    if (!ref) return null;
    if (ref.kind === 'image') {
      const dataUri = await downloadImage(ref.item);
      if (!dataUri) return null;
      const m = dataUri.match(/^data:([^;]+);base64,(.+)$/);
      if (!m) return null;
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { tmpdir } = await import('node:os');
      const tmpDir = join(tmpdir(), 'wechat-claude-code');
      mkdirSync(tmpDir, { recursive: true });
      const ext =
        m[1] === 'image/png' ? '.png' :
        m[1] === 'image/gif' ? '.gif' :
        m[1] === 'image/webp' ? '.webp' :
        m[1] === 'image/bmp' ? '.bmp' : '.jpg';
      const outPath = join(tmpDir, `${attachment.attachmentId}${ext}`);
      writeFileSync(outPath, Buffer.from(m[2], 'base64'));
      return outPath;
    }
    return downloadFile(ref.item);
  }

  private mapMessage(msg: WeixinMessage): AdapterEvent | null {
    if (msg.message_type !== MessageType.USER) return null;
    if (!msg.from_user_id || !msg.item_list) return null;
    if (this.allowedUserId && msg.from_user_id !== this.allowedUserId) return null;

    const sessionKey = `wechat:${this.botAccountId}:${msg.from_user_id}`;
    const text = extractTextFromItems(msg.item_list);
    const imageItem = extractFirstImageUrl(msg.item_list);
    const fileItem = extractFirstFileItem(msg.item_list);

    const out: NonNullable<AdapterEvent['message']> = {
      platform: 'wechat',
      sessionKey,
      senderId: msg.from_user_id,
      replyTarget: msg.from_user_id,
      text,
      updateId: msg.message_id ?? msg.seq ?? 0,
    };

    if (imageItem) {
      const aid = `wc-img-${msg.message_id ?? msg.seq ?? 0}`;
      out.image = {
        attachmentId: aid,
        mimeType: 'image/jpeg',
        originalRef: { kind: 'image', item: imageItem },
      };
    }
    if (fileItem) {
      const aid = `wc-file-${msg.message_id ?? msg.seq ?? 0}`;
      out.file = {
        attachmentId: aid,
        fileName: fileItem.file_item?.file_name,
        mimeType: fileItem.file_item?.file_name?.endsWith('.pdf') ? 'application/pdf' : undefined,
        originalRef: { kind: 'file', item: fileItem },
      };
    }
    return { kind: 'message', message: out };
  }
}

function extractTextFromItems(items: NonNullable<WeixinMessage['item_list']>): string {
  return items.map((item) => extractText(item)).filter(Boolean).join('\n');
}