// Download media from Telegram to a local temp file.
//
// Telegram doesn't allow direct HTTP access to user media — you must first
// call getFile to resolve file_id → file_path, then GET
//   https://api.telegram.org/file/bot<token>/<file_path>
// Returns the local path the caller can pass to Claude.

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { logger } from '../logger.js';
import type { TelegramApi } from './api.js';
import type { InboundAttachment } from '../core/types.js';
import type {
  TelegramMessage,
  TelegramPhotoSize,
} from './types.js';

const TEMP_DIR = join(tmpdir(), 'telegram-claude-code');

function ensureTempDir(): void {
  mkdirSync(TEMP_DIR, { recursive: true });
}

/**
 * Pick the largest photo from a Telegram photo[] array. Photos come in
 * multiple resolutions; the largest is the last entry.
 */
export function pickLargestPhoto(photos: TelegramPhotoSize[]): TelegramPhotoSize | undefined {
  if (!photos || photos.length === 0) return undefined;
  return photos.reduce((best, cur) =>
    cur.width * cur.height > best.width * best.height ? cur : best,
  );
}

/**
 * Resolve the inbound attachment (image / file / voice / video / animation /
 * sticker) from a Telegram message. Returns null for unsupported kinds or
 * if the attachment is missing.
 */
export function resolveAttachment(
  msg: TelegramMessage,
): InboundAttachment | undefined {
  const photo = pickLargestPhoto(msg.photo ?? []);
  if (photo) {
    return {
      attachmentId: photo.file_id,
      mimeType: 'image/jpeg',
      size: photo.file_size,
    };
  }
  if (msg.sticker) {
    return {
      attachmentId: msg.sticker.file_id,
      mimeType: msg.sticker.is_animated ? 'application/x-tgsticker' : 'image/webp',
      size: msg.sticker.file_size,
    };
  }
  if (msg.animation) {
    return {
      attachmentId: msg.animation.file_id,
      mimeType: msg.animation.mime_type ?? 'video/mp4',
      fileName: msg.animation.file_name ?? 'animation.mp4',
      size: msg.animation.file_size,
    };
  }
  if (msg.video) {
    return {
      attachmentId: msg.video.file_id,
      mimeType: msg.video.mime_type ?? 'video/mp4',
      fileName: msg.video.file_name ?? 'video.mp4',
      size: msg.video.file_size,
    };
  }
  if (msg.voice) {
    return {
      attachmentId: msg.voice.file_id,
      mimeType: msg.voice.mime_type ?? 'audio/ogg',
      fileName: 'voice.ogg',
      size: msg.voice.file_size,
    };
  }
  if (msg.document) {
    return {
      attachmentId: msg.document.file_id,
      mimeType: msg.document.mime_type ?? 'application/octet-stream',
      fileName: msg.document.file_name,
      size: msg.document.file_size,
    };
  }
  return undefined;
}

/** Download an attachment by its file_id. Returns a local file path. */
export async function downloadAttachment(
  api: TelegramApi,
  attachment: InboundAttachment,
): Promise<string | null> {
  try {
    const file = await api.getFile(attachment.attachmentId);
    if (!file.file_path) {
      logger.warn('Telegram getFile returned no path', {
        fileId: attachment.attachmentId,
      });
      return null;
    }
    const bytes = await api.downloadFileBytes(file.file_path);
    ensureTempDir();
    const safeName = sanitizeName(
      attachment.fileName ?? file.file_path.split('/').pop() ?? `tg-${Date.now()}.bin`,
    );
    const outPath = join(TEMP_DIR, `${Date.now()}-${safeName}`);
    writeFileSync(outPath, bytes);
    logger.info('Telegram attachment downloaded', {
      path: outPath,
      size: bytes.length,
      name: safeName,
    });
    return outPath;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn('Failed to download Telegram attachment', { error: msg });
    return null;
  }
}

function sanitizeName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 200);
}