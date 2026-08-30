import { createInterface } from 'node:readline';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { join, basename } from 'node:path';
import { unlinkSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';

import { saveAccount, loadLatestAccount, type AccountData } from './wechat/accounts.js';
import { startQrLogin, waitForQrScan } from './wechat/login.js';
import { createSessionStore } from './session.js';
import { loadConfig, saveConfig } from './config.js';
import { logger } from './logger.js';
import { DATA_DIR } from './constants.js';
import { loadPendingQueue, savePendingQueue } from './pending-queue.js';
import { loadEnabledAdapters } from './core/platforms.js';
import {
  createLoopHandles,
  handleAdapterEvent,
  splitMessage,
  stopAllRetryLoops,
} from './core/message-loop.js';
import type { PlatformAdapter } from './core/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function promptUser(question: string, defaultValue?: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const display = defaultValue ? `${question} [${defaultValue}]: ` : `${question}: `;
    rl.question(display, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

/** Open a file using the platform's default application (secure: uses spawnSync) */
function openFile(filePath: string): void {
  const platform = process.platform;
  let cmd: string;
  let args: string[];

  if (platform === 'darwin') {
    cmd = 'open';
    args = [filePath];
  } else if (platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', filePath];
  } else {
    cmd = 'xdg-open';
    args = [filePath];
  }

  const result = spawnSync(cmd, args, { stdio: 'ignore' });
  if (result.error) {
    logger.warn('Failed to open file', { cmd, filePath, error: result.error.message });
  }
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function runSetup(): Promise<void> {
  mkdirSync(DATA_DIR, { recursive: true });
  const QR_PATH = join(DATA_DIR, 'qrcode.png');

  console.log('正在设置 WeChat 账号...\n');

  // Loop: generate QR → display → poll for scan → handle expiry → repeat
  while (true) {
    const { qrcodeUrl, qrcodeId } = await startQrLogin();

    const isHeadlessLinux = process.platform === 'linux' &&
      !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

    if (isHeadlessLinux) {
      try {
        const qrcodeTerminal = await import('qrcode-terminal');
        console.log('请用微信扫描下方二维码：\n');
        qrcodeTerminal.default.generate(qrcodeUrl, { small: true });
        console.log();
        console.log('二维码链接：', qrcodeUrl);
        console.log();
      } catch {
        logger.warn('qrcode-terminal not available, falling back to URL');
        console.log('无法在终端显示二维码，请访问链接：');
        console.log(qrcodeUrl);
        console.log();
      }
    } else {
      const QRCode = await import('qrcode');
      const pngData = await QRCode.toBuffer(qrcodeUrl, { type: 'png', width: 400, margin: 2 });
      writeFileSync(QR_PATH, pngData);

      openFile(QR_PATH);
      console.log('已打开二维码图片，请用微信扫描：');
      console.log(`图片路径: ${QR_PATH}\n`);
    }

    console.log('等待扫码绑定...');

    try {
      await waitForQrScan(qrcodeId);
      console.log('✅ 绑定成功!');
      break;
    } catch (err: any) {
      if (err.message?.includes('expired')) {
        console.log('⚠️ 二维码已过期，正在刷新...\n');
        continue;
      }
      throw err;
    }
  }

  try { unlinkSync(QR_PATH); } catch {
    logger.warn('Failed to clean up QR image', { path: QR_PATH });
  }

  const workingDir = await promptUser('请输入工作目录', join(homedir(), 'Documents', 'ClaudeCode'));
  const config = loadConfig();
  config.workingDirectory = workingDir;
  saveConfig(config);

  // Optional: set up Telegram in the same wizard.
  await setupTelegram();

  console.log('运行 npm run daemon -- start 启动服务');
}

async function setupTelegram(): Promise<void> {
  console.log('\n可选: 配置 Telegram 机器人');
  const want = (await promptUser('现在配置 Telegram 吗? (y/N)', 'n')).toLowerCase();
  if (want !== 'y' && want !== 'yes') {
    console.log('跳过 Telegram 配置。稍后设置 TELEGRAM_BOT_TOKEN 环境变量即可启用。');
    return;
  }

  const token = await promptUser('请输入 @BotFather 给的 Bot Token (格式: 123456:ABC...)');
  if (!token) {
    console.log('未输入 Token, 跳过。');
    return;
  }
  const allowedRaw = await promptUser('白名单 user id (逗号分隔,留空表示不限制)', '');
  const allowedUsers = allowedRaw
    ? allowedRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  // Persist to .env in DATA_DIR.
  const envPath = join(DATA_DIR, '.env');
  const envBody =
    [
      `TELEGRAM_BOT_TOKEN=${token}`,
      allowedUsers.length > 0 ? `TELEGRAM_ALLOWED_USERS=${allowedUsers.join(',')}` : null,
    ]
      .filter(Boolean)
      .join('\n') + '\n';
  const existing = (() => {
    try {
      return readFileSync(envPath, 'utf-8');
    } catch {
      return '';
    }
  })();
  writeFileSync(envPath, existing + envBody, 'utf-8');
  console.log(`✅ Telegram 配置已写入 ${envPath}`);
  console.log('启动 daemon 时会自动加载 (或手动 export TELEGRAM_BOT_TOKEN=...)');
}

// ---------------------------------------------------------------------------
// Daemon — multi-platform
// ---------------------------------------------------------------------------

async function runDaemon(): Promise<void> {
  const config = loadConfig();
  const adapters = loadEnabledAdapters({ dataDir: DATA_DIR });

  if (adapters.length === 0) {
    console.error(
      '没有启用的消息平台。运行 `node dist/main.js setup` 绑定微信,或设置 TELEGRAM_BOT_TOKEN 启用 Telegram。',
    );
    process.exit(1);
  }

  const sessionStore = createSessionStore();
  const handles = createLoopHandles();

  for (const adapter of adapters) {
      adapter.setEventSink((event: import('./core/types.js').AdapterEvent) =>
        handleAdapterEvent(event, adapter, handles, sessionStore, config),
      );
    }

  // -- Graceful shutdown --
  function shutdown(): void {
      logger.info('Shutting down...');
      stopAllRetryLoops();
      Promise.allSettled(adapters.map((a) => a.stop()))
        .finally(() => process.exit(0));
    }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  logger.info('Daemon started', {
    platforms: adapters.map((a) => a.platformName),
  });
  console.log(`已启动 (平台: ${adapters.map((a) => a.platformName).join(', ')})`);

  // Run all adapters concurrently; if any throws, log and exit.
  await Promise.allSettled(adapters.map((a) => a.start()));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const command = process.argv[2];

if (command === 'setup') {
  runSetup().catch((err) => {
    logger.error('Setup failed', { error: err instanceof Error ? err.message : String(err) });
    console.error('设置失败:', err);
    process.exit(1);
  });
} else {
  runDaemon().catch((err) => {
    logger.error('Daemon start failed', { error: err instanceof Error ? err.message : String(err) });
    console.error('启动失败:', err);
    process.exit(1);
  });
}