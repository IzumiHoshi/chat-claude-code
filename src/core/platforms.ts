// Platform registry — decides which messaging adapters to instantiate at
// daemon startup based on env vars / config. Aligned with Hermes's
// `gateway/platforms` approach: each platform is independent, the
// registry is the single switchboard.
//
// Env precedence (env wins over config):
//   - WECHAT_CLI_SESSION_AUTO_LOAD = '1' enables the WeChat adapter
//     (the actual account is loaded from disk by accounts.ts).
//   - TELEGRAM_BOT_TOKEN (required to start Telegram adapter)
//   - TELEGRAM_ALLOWED_USERS (optional comma-separated numeric allowlist)
//   - DISABLE_<PLATFORM> = '1' (forces skip even if env suggests enabling)

import { join } from 'node:path';
import { loadLatestAccount } from '../wechat/accounts.js';
import { logger } from '../logger.js';
import type { PlatformAdapter } from '../core/types.js';
import { WeChatAdapter } from '../wechat/adapter.js';
import { TelegramAdapter } from '../telegram/adapter.js';

export interface RegistryOptions {
  dataDir: string;
}

/**
 * Probe which adapters can start in the current environment and return
 * the ready-to-run list. Skips adapters that aren't configured rather
 * than erroring — the daemon should start with whichever platforms the
 * user actually set up.
 */
export function loadEnabledAdapters(opts: RegistryOptions): PlatformAdapter[] {
  const adapters: PlatformAdapter[] = [];

  // -- WeChat --
  const wechatDisabled = process.env.DISABLE_WECHAT === '1';
  if (!wechatDisabled) {
    const account = loadLatestAccount();
    if (account) {
      adapters.push(new WeChatAdapter({ account }));
      logger.info('WeChat adapter enabled', { accountId: account.accountId });
    } else {
      logger.info('WeChat adapter skipped (no account bound yet — run setup)');
    }
  } else {
    logger.info('WeChat adapter disabled via DISABLE_WECHAT');
  }

  // -- Telegram --
  const telegramDisabled = process.env.DISABLE_TELEGRAM === '1';
  if (!telegramDisabled) {
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (token) {
      const allowedUsers = process.env.TELEGRAM_ALLOWED_USERS?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const adapter = new TelegramAdapter({
        botToken: token,
        ...(allowedUsers && allowedUsers.length > 0 ? { allowedUsers } : {}),
      });
      adapters.push(adapter);
      logger.info('Telegram adapter enabled', {
        allowedUsers: allowedUsers && allowedUsers.length > 0 ? allowedUsers.length : 'all',
      });
    } else {
      logger.info(
        'Telegram adapter skipped (set TELEGRAM_BOT_TOKEN to enable)',
      );
    }
  } else {
    logger.info('Telegram adapter disabled via DISABLE_TELEGRAM');
  }

  if (adapters.length === 0) {
    logger.warn(
      'No adapters enabled — daemon will idle. Run `setup` for WeChat or set TELEGRAM_BOT_TOKEN for Telegram.',
    );
  }

  return adapters;
}

/** Re-export for convenience so main.ts only imports this file. */
export type { PlatformAdapter };
export { WeChatAdapter, TelegramAdapter };
export { join as joinPath };