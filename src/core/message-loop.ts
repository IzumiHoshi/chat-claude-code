// Platform-agnostic message loop.
//
// Extracted from the original WeChat-only main.ts so the same flow
// (priority commands → message queue → Claude query → streaming output)
// works for any PlatformAdapter. The WeChat and Telegram adapters both
// drive this loop; main.ts just wires them up.

import { basename } from 'node:path';
import { homedir } from 'node:os';
import { logger } from '../logger.js';
import { createSessionStore, type Session, type SessionState } from '../session.js';
import { routeCommand, type CommandContext, type CommandResult } from '../commands/router.js';
import { claudeQuery, type QueryOptions } from '../claude/provider.js';
import { TurnRouter } from '../claude/turn-router.js';
import { filterToolNoise } from '../claude/tool-noise-filter.js';
import { loadConfig } from '../config.js';
import {
  loadPendingQueue,
  savePendingQueue,
  type PendingItem,
} from '../pending-queue.js';
import {
  decodeChoicePayload,
  encodeChoicePayload,
  newChoiceToken,
} from './choice-payload.js';
import type {
  AdapterEvent,
  InboundAttachment,
  InboundMessage,
  PlatformAdapter,
} from './types.js';

const MAX_MESSAGE_LENGTH = 4000;

const AUTO_PUSH_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico',
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.rtf',
  '.txt', '.md',
  '.csv', '.xlsx', '.xls',
  '.mp3', '.wav', '.m4a', '.mp4', '.mov',
]);

function extractFilePathsFromText(text: string, cwd: string): string[] {
  const paths: string[] = [];
  const regex = /(?:\/(?:Users|home|tmp|var|etc)\/[^\s`'"()\[\]{}|<>]+\.\w+|~\/[^\s`'"()\[\]{}|<>]+\.\w+|[A-Za-z]:[\\\/][^\s`'"()\[\]{}|<>]+\.\w+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[0];
    const resolved = raw.startsWith('~') ? raw.replace(/^~/, homedir()) : raw;
    paths.push(resolved);
  }
  return paths;
}

function parseBlocks(text: string): string[] {
  return text.split(/\n\n+/).filter((block) => block.length > 0);
}

function findSafeSplitPoint(text: string, maxLen: number): number {
  let idx = text.lastIndexOf('\n', maxLen);
  if (idx >= maxLen * 0.3) return idx;
  const sentenceEnd = /[。！？.!?]$/;
  for (let i = maxLen; i >= maxLen * 0.5; i--) {
    if (sentenceEnd.test(text.slice(i - 1, i))) return i;
  }
  idx = text.lastIndexOf(' ', maxLen);
  if (idx >= maxLen * 0.3) return idx;
  return maxLen;
}

function splitByNewline(text: string, maxLen: number): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    const splitIdx = findSafeSplitPoint(remaining, maxLen);
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).replace(/^\n+/, '');
  }
  return chunks;
}

export function splitMessage(text: string, maxLen: number = MAX_MESSAGE_LENGTH): string[] {
  if (text.length <= maxLen) return [text];
  const blocks = parseBlocks(text);
  const chunks: string[] = [];
  let current = '';
  for (const block of blocks) {
    if (current.length === 0) {
      if (block.length <= maxLen) {
        current = block;
      } else {
        chunks.push(...splitByNewline(block, maxLen));
      }
    } else if (current.length + 2 + block.length <= maxLen) {
      current += '\n\n' + block;
    } else {
      chunks.push(current);
      if (block.length <= maxLen) {
        current = block;
      } else {
        chunks.push(...splitByNewline(block, maxLen));
        current = '';
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export interface LoopHandles {
  /** Map of sessionKey → currently-running AbortController (for /stop, /clear). */
  activeControllers: Map<string, AbortController>;
  /** Map of sessionKey → pending inbound queue. */
  queues: Map<string, InboundMessage[]>;
  /** Per-session flushing flag so two new messages don't run `drainQueue` in parallel. */
  draining: Set<string>;
  /** Per-session pending queue state for stranded content. */
  pending: Map<string, PendingItem[]>;
}

export function createLoopHandles(): LoopHandles {
  return {
    activeControllers: new Map(),
    queues: new Map(),
    draining: new Set(),
    pending: new Map(),
  };
}

/**
 * Flush any stranded content from prior turns (rate-limit windows, etc.).
 * Best-effort: stops at the first send failure and parks the rest.
 *
 * Two-phase:
 *   1. Synchronous "best effort" pass — does one flush immediately so a
 *      flush that's possible right now (e.g. another thread already
 *      cooled down the quota) doesn't pay the background-retry latency.
 *   2. Background retry loop — exponential backoff with jitter; keeps
 *      trying until the queue is empty, the daemon is shutting down, or
 *      the loop hits RETRY_MAX_ATTEMPTS.
 *
 * Each sessionKey has at most one active retry loop (`retryLoops` map),
 * so a flushPending call that arrives while one is already running
 * returns immediately — no duplicate retry storms.
 */
const RETRY_INITIAL_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000; // 5 minutes
const RETRY_MAX_ATTEMPTS = 60;   // ~30 min total at max backoff

interface ActiveRetry {
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  stopped: boolean;
}

const retryLoops = new Map<string, ActiveRetry>();

async function flushPending(
  sessionKey: string,
  replyTarget: string,
  adapter: PlatformAdapter,
  handles: LoopHandles,
): Promise<void> {
  const result = await tryFlushOnce(sessionKey, replyTarget, adapter, handles);
  if (result === 'empty' || result === 'cleared') return;
  ensureRetryLoop(sessionKey, replyTarget, adapter, handles);
}

/**
 * Try one round of sends against the pending queue.
 *   returns 'empty'      — nothing was queued
 *           'cleared'    — every queued item went out this round
 *           'partial'    — some items remain because a send failed
 */
async function tryFlushOnce(
  sessionKey: string,
  replyTarget: string,
  adapter: PlatformAdapter,
  handles: LoopHandles,
): Promise<'empty' | 'cleared' | 'partial'> {
  const queue = handles.pending.get(sessionKey) ?? loadPendingQueue(sessionKey);
  if (queue.length === 0) {
    handles.pending.set(sessionKey, []);
    return 'empty';
  }
  logger.info('Flushing pending queue', { sessionKey, pending: queue.length });
  const stillPending: PendingItem[] = [];

  for (const item of queue) {
    try {
      const chunks = splitMessage(item.text);
      for (const chunk of chunks) {
        await adapter.sendText(replyTarget, chunk);
      }
    } catch (err) {
      logger.warn('Flush stopped, keeping remaining items queued', {
        sessionKey,
        flushed: queue.length - stillPending.length - 1,
        remaining: stillPending.length + 1,
        error: err instanceof Error ? err.message : String(err),
      });
      stillPending.push(item);
      // Park the unsent tail of THIS item; try the next ones in case
      // they're shorter and fit under a fresh quota.
      break;
    }
  }

  handles.pending.set(sessionKey, stillPending);
  savePendingQueue(sessionKey, stillPending);

  if (stillPending.length > 0 && stillPending.length === queue.length) {
    // Nothing got flushed this round — nudge the user (best-effort,
    // the user might still be off-platform).
    await adapter
      .sendText(
        replyTarget,
        `⏳ 还有 ${stillPending.length} 条暂存消息未能推送，会在后台重试。`,
      )
      .catch(() => {});
  }

  return stillPending.length === 0 ? 'cleared' : 'partial';
}

function ensureRetryLoop(
  sessionKey: string,
  replyTarget: string,
  adapter: PlatformAdapter,
  handles: LoopHandles,
): void {
  let loop = retryLoops.get(sessionKey);
  if (loop && !loop.stopped) {
    // Already running — wake it early if it's currently sleeping so a
    // burst of new pending items flushes sooner.
    if (loop.timer) {
      clearTimeout(loop.timer);
      loop.timer = null;
      scheduleRetry(sessionKey, replyTarget, adapter, handles, 0);
    }
    return;
  }
  loop = { timer: null, attempts: 0, stopped: false };
  retryLoops.set(sessionKey, loop);
  logger.info('Starting background pending-queue retry loop', { sessionKey });
  scheduleRetry(sessionKey, replyTarget, adapter, handles, 0);
}

function scheduleRetry(
  sessionKey: string,
  replyTarget: string,
  adapter: PlatformAdapter,
  handles: LoopHandles,
  delayMs: number,
): void {
  const loop = retryLoops.get(sessionKey);
  if (!loop || loop.stopped) return;
  loop.timer = setTimeout(() => {
    loop.timer = null;
    void runRetryIteration(sessionKey, replyTarget, adapter, handles);
  }, delayMs);
}

async function runRetryIteration(
  sessionKey: string,
  replyTarget: string,
  adapter: PlatformAdapter,
  handles: LoopHandles,
): Promise<void> {
  const loop = retryLoops.get(sessionKey);
  if (!loop || loop.stopped) return;
  loop.attempts++;

  const result = await tryFlushOnce(sessionKey, replyTarget, adapter, handles);

  if (result !== 'partial') {
    logger.info('Pending queue drained, stopping retry loop', {
      sessionKey,
      attempts: loop.attempts,
    });
    loop.stopped = true;
    retryLoops.delete(sessionKey);
    return;
  }

  if (loop.attempts >= RETRY_MAX_ATTEMPTS) {
    logger.warn('Pending queue retry loop gave up after max attempts', {
      sessionKey,
      attempts: loop.attempts,
    });
    loop.stopped = true;
    retryLoops.delete(sessionKey);
    return;
  }

  // Exponential backoff with ±20% jitter.
  const base = Math.min(RETRY_MAX_MS, RETRY_INITIAL_MS * 2 ** (loop.attempts - 1));
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  const delay = Math.max(1000, Math.round(base + jitter));
  logger.debug('Pending retry sleeping', {
    sessionKey,
    delayMs: delay,
    attempt: loop.attempts,
  });
  scheduleRetry(sessionKey, replyTarget, adapter, handles, delay);
}

/**
 * Stop all retry loops. Called from the shutdown handler so we don't
 * leave setTimeout handles alive after SIGTERM.
 */
export function stopAllRetryLoops(): void {
  for (const [sessionKey, loop] of retryLoops) {
    loop.stopped = true;
    if (loop.timer) {
      clearTimeout(loop.timer);
      loop.timer = null;
    }
    logger.info('Stopped retry loop', { sessionKey });
  }
  retryLoops.clear();
}

/**
 * Drain a per-session queue serially. The flag prevents overlapping drains.
 */
async function drainQueue(
  sessionKey: string,
  adapter: PlatformAdapter,
  handles: LoopHandles,
  sessionStore: ReturnType<typeof createSessionStore>,
  config: ReturnType<typeof loadConfig>,
): Promise<void> {
  if (handles.draining.has(sessionKey)) return;
  handles.draining.add(sessionKey);
  try {
    const queue = handles.queues.get(sessionKey) ?? [];
    while (queue.length > 0) {
      const msg = queue.shift()!;
      await handleMessage(msg, adapter, handles, sessionStore, config);
    }
    handles.queues.set(sessionKey, queue);
  } finally {
    handles.draining.delete(sessionKey);
  }
}

/**
 * Handle priority commands (`/stop`, `/clear`) immediately, bypassing the
 * serial queue. Returns true when the message was consumed by priority.
 */
function handlePriorityCommand(msg: InboundMessage, handles: LoopHandles): boolean {
  if (!msg.text.startsWith('/stop') && !msg.text.startsWith('/clear')) return false;
  const ctrl = handles.activeControllers.get(msg.sessionKey);
  if (!ctrl) return false;
  ctrl.abort();
  handles.activeControllers.delete(msg.sessionKey);
  // Drain queued inbound for this session so a /stop doesn't get re-handled.
  const q = handles.queues.get(msg.sessionKey);
  if (q) q.length = 0;
  return true;
}

async function handleMessage(
  msg: InboundMessage,
  adapter: PlatformAdapter,
  handles: LoopHandles,
  sessionStore: ReturnType<typeof createSessionStore>,
  config: ReturnType<typeof loadConfig>,
): Promise<void> {
  const session: Session = sessionStore.load(msg.sessionKey);
  if (config.workingDirectory && session.workingDirectory === process.cwd()) {
    session.workingDirectory = config.workingDirectory;
    sessionStore.save(msg.sessionKey, session);
  }
  if (session.state !== 'idle') {
    logger.warn('Resetting stale session state on startup', { state: session.state });
    session.state = 'idle';
    sessionStore.save(msg.sessionKey, session);
  }

  await flushPending(msg.sessionKey, msg.replyTarget, adapter, handles);

  if (handlePriorityCommand(msg, handles)) {
    if (msg.text.startsWith('/stop')) {
      await adapter
        .sendText(msg.replyTarget, '⏹ 已停止当前对话，排队中的消息已清空。')
        .catch(() => {});
    }
    return;
  }

  // Cast widens back to SessionState (the reset above narrowed state to 'idle').
  if ((session.state as SessionState) === 'processing' && !msg.text.startsWith('/')) {
    return;
  }

  if (msg.text.startsWith('/')) {
    const updateSession = (partial: Partial<Session>) => {
      Object.assign(session, partial);
      sessionStore.save(msg.sessionKey, session);
    };

    const ctx: CommandContext = {
      accountId: msg.sessionKey,
      session,
      updateSession,
      clearSession: () => sessionStore.clear(msg.sessionKey),
      getChatHistoryText: (limit?: number) => sessionStore.getChatHistoryText(session, limit),
      text: msg.text,
    };

    const result: CommandResult = routeCommand(ctx);

    if (result.handled && result.reply) {
      if (result.choice && adapter.sendChoice) {
        // Render the prompt with inline buttons; the adapter encodes
        // payloads with a per-card token so old buttons can't fire on
        // newer cards. Adapters without sendChoice (e.g. WeChat) fall
        // back to the plain text reply we already wrote.
        const token = newChoiceToken();
        const buttons = result.choice.options.map((opt) => ({
          label: opt.label,
          callbackData: encodeChoicePayload(token, opt.value),
        }));
        try {
          await adapter.sendChoice(msg.replyTarget, result.choice.prompt, buttons);
        } catch (err) {
          // If the adapter's sendChoice failed, still try to deliver
          // the text reply so the user sees something.
          await adapter.sendText(msg.replyTarget, result.reply).catch(() => {});
          throw err;
        }
        return;
      }
      await adapter.sendText(msg.replyTarget, result.reply);
      return;
    }
    if (result.handled && result.claudePrompt) {
      await sendToClaude(
        result.claudePrompt,
        msg.image,
        msg.file,
        msg,
        adapter,
        handles,
        sessionStore,
        config,
      );
      return;
    }
    if (result.handled && result.sendFile) {
      await adapter.sendFile(msg.replyTarget, result.sendFile);
      return;
    }
    if (result.handled) return;
  }

  if (!msg.text && !msg.image && !msg.file) {
    await adapter.sendText(msg.replyTarget, '暂不支持此类型消息，请发送文字、图片或文件');
    return;
  }

  await sendToClaude(msg.text, msg.image, msg.file, msg, adapter, handles, sessionStore, config);
}

async function sendToClaude(
  userText: string,
  image: InboundAttachment | undefined,
  file: InboundAttachment | undefined,
  msg: InboundMessage,
  adapter: PlatformAdapter,
  handles: LoopHandles,
  sessionStore: ReturnType<typeof createSessionStore>,
  config: ReturnType<typeof loadConfig>,
): Promise<void> {
  const session: Session = sessionStore.load(msg.sessionKey);
  session.state = 'processing';
  sessionStore.save(msg.sessionKey, session);

  const abortController = new AbortController();
  handles.activeControllers.set(msg.sessionKey, abortController);

  let flushTimer: ReturnType<typeof setInterval> | undefined;
  sessionStore.addChatMessage(session, 'user', userText || '(图片)');

  try {
    let images: QueryOptions['images'];
    if (image) {
      const filePath = await adapter.downloadAttachment(image);
      if (filePath) {
        const fs = await import('node:fs');
        const data = fs.readFileSync(filePath);
        const base64 = data.toString('base64');
        const mimeType = image.mimeType || 'image/jpeg';
        images = [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: mimeType,
              data: base64,
            },
          },
        ];
      }
    }

    let prompt = userText || '请分析这张图片';
    if (file) {
      const filePath = await adapter.downloadAttachment(file);
      if (filePath) {
        const fileName = file.fileName || basename(filePath);
        prompt = userText
          ? `${userText}\n\n用户发送了文件: ${fileName}\n文件已保存到: ${filePath}\n请先读取这个文件再回答。`
          : `用户发送了文件: ${fileName}\n文件已保存到: ${filePath}\n请读取这个文件并总结其内容。`;
      }
    }

    let anySent = false;
    let lastSentTime = Date.now();
    let pendingRetry: { text: string; role: 'interstitial' | 'final' } | null = null;
    let flushChain: Promise<void> = Promise.resolve();

    function emitText(text: string, role: 'interstitial' | 'final'): void {
      if (!text.trim()) return;
      if (pendingRetry) {
        const stuck = pendingRetry;
        pendingRetry = null;
        scheduleSend(stuck.text, stuck.role);
      }
      scheduleSend(text, role);
    }

    function scheduleSend(text: string, role: 'interstitial' | 'final'): void {
      if (!text.trim()) return;
      flushChain = flushChain.then(async () => {
        const chunks = splitMessage(text);
        for (let i = 0; i < chunks.length; i++) {
          try {
            await adapter.sendText(msg.replyTarget, chunks[i]);
          } catch (err) {
            pendingRetry = { text: chunks.slice(i).join('\n\n'), role };
            logger.warn('emitText send failed, content retained for retry', {
              role,
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
        }
        anySent = true;
        lastSentTime = Date.now();
      });
    }

    const router = new TurnRouter((m) => emitText(filterToolNoise(m.text), m.role));

    const SILENCE_WARNING_MS = 5 * 60 * 1000;
    const SILENCE_MESSAGES = [
      '我还在处理中，这个问题有点复杂，请再稍等一下',
      '正在努力干活中，马上就有结果了，请稍等片刻',
    ];
    flushTimer = setInterval(() => {
      if (Date.now() - lastSentTime > SILENCE_WARNING_MS) {
        const m = SILENCE_MESSAGES[Math.floor(Math.random() * SILENCE_MESSAGES.length)];
        adapter.sendText(msg.replyTarget, m).catch(() => {});
        lastSentTime = Date.now();
      }
    }, 2000);

    const queryOptions: QueryOptions = {
      prompt,
      cwd: (session.workingDirectory || config.workingDirectory).replace(/^~/, homedir()),
      resume: session.sdkSessionId,
      model: session.model,
      systemPrompt: [
        '你正在通过消息平台与用户对话，不是在终端里。不要让用户去终端操作。如果用户需要文件，直接输出文件地址就行，会自动识别解析推送文件到用户。',
        config.systemPrompt,
      ]
        .filter(Boolean)
        .join('\n'),
      abortController,
      images,
      onText: (delta: string) => router.onText(delta),
      onTurnEnd: (stopReason: string) => router.onTurnEnd(stopReason),
    };

    let result = await claudeQuery(queryOptions);
    if (result.error && queryOptions.resume) {
      logger.warn('Resume failed, retrying without resume', {
        error: result.error,
        sessionId: queryOptions.resume,
      });
      queryOptions.resume = undefined;
      session.sdkSessionId = undefined;
      sessionStore.save(msg.sessionKey, session);
      const retryResult = await claudeQuery(queryOptions);
      Object.assign(result, retryResult);
    }

    clearInterval(flushTimer);
    router.drain();
    await flushChain;

    const MAX_TERMINAL_ATTEMPTS = 3;
    let terminalAttempt = 0;
    while (pendingRetry && terminalAttempt < MAX_TERMINAL_ATTEMPTS) {
      const stuck: { text: string; role: 'interstitial' | 'final' } = pendingRetry;
      pendingRetry = null;
      terminalAttempt++;
      const delayMs = terminalAttempt * 5_000;
      logger.warn(`terminal retry ${terminalAttempt}/${MAX_TERMINAL_ATTEMPTS} for stranded content`, {
        role: stuck.role,
        delayMs,
        textLength: stuck.text.length,
      });
      await new Promise((r) => setTimeout(r, delayMs));
      const chunks = splitMessage(stuck.text);
      let failed = false;
      for (let i = 0; i < chunks.length; i++) {
        try {
          await adapter.sendText(msg.replyTarget, chunks[i]);
          anySent = true;
          lastSentTime = Date.now();
        } catch (err) {
          pendingRetry = { text: chunks.slice(i).join('\n\n'), role: stuck.role };
          failed = true;
          break;
        }
      }
      if (!failed) break;
    }

    if (pendingRetry) {
      const queue = handles.pending.get(msg.sessionKey) ?? loadPendingQueue(msg.sessionKey);
      queue.push({ text: pendingRetry.text, role: pendingRetry.role, queuedAt: Date.now() });
      handles.pending.set(msg.sessionKey, queue);
      savePendingQueue(msg.sessionKey, queue);
      logger.warn('content parked to pending queue', {
        role: pendingRetry.role,
        textLength: pendingRetry.text.length,
        queueSize: queue.length,
      });
      await adapter
        .sendText(msg.replyTarget, '⏳ 部分内容因发送上限暂存，下次你回复任意消息时自动补发。')
        .catch(() => {});
      pendingRetry = null;
    }

    if (result.text) {
      if (result.error) {
        logger.warn('Claude query had error but returned text, using text', { error: result.error });
      }
      sessionStore.addChatMessage(session, 'assistant', result.text);
      if (!anySent) {
        const chunks = splitMessage(result.text);
        for (const chunk of chunks) await adapter.sendText(msg.replyTarget, chunk);
      }
    } else if (result.error) {
      logger.error('Claude query error', { error: result.error });
      await adapter.sendText(msg.replyTarget, 'Claude 处理请求时出错，请稍后重试。');
    } else if (!anySent) {
      await adapter.sendText(msg.replyTarget, 'Claude 无返回内容（可能因权限被拒而终止）');
    }

    session.sdkSessionId = result.sessionId || undefined;
    session.state = 'idle';
    sessionStore.save(msg.sessionKey, session);

    if (result.text) {
      const cwd = (session.workingDirectory || config.workingDirectory).replace(/^~/, homedir());
      const detectedPaths = extractFilePathsFromText(result.text, cwd);
      const fs = await import('node:fs');
      const path = await import('node:path');
      const pushable = detectedPaths.filter((f) => {
        const ext = path.extname(f).toLowerCase();
        return AUTO_PUSH_EXTENSIONS.has(ext) && fs.existsSync(f);
      });
      if (pushable.length > 0) {
        const failedFiles: string[] = [];
        for (const filePath of pushable) {
          try {
            await adapter.sendFile(msg.replyTarget, filePath);
          } catch {
            failedFiles.push(filePath);
          }
        }
        if (failedFiles.length > 0) {
          for (let attempt = 0; attempt < 3; attempt++) {
            const delay = (attempt + 1) * 15_000;
            logger.warn(
              `Rate-limited, retrying ${failedFiles.length} file(s) in ${delay / 1000}s (attempt ${attempt + 1}/3)`,
            );
            await new Promise((r) => setTimeout(r, delay));
            const stillFailed: string[] = [];
            for (const filePath of failedFiles) {
              try {
                await adapter.sendFile(msg.replyTarget, filePath);
              } catch {
                stillFailed.push(filePath);
              }
            }
            if (stillFailed.length === 0) break;
            failedFiles.length = 0;
            failedFiles.push(...stillFailed);
          }
          if (failedFiles.length > 0) {
            logger.error('File delivery failed after all retries', { files: failedFiles });
            await adapter.sendText(msg.replyTarget, '文件推送失败，请稍后重试。').catch(() => {});
          }
        }
      }
    }
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === 'AbortError' || err.message.includes('abort'));
    if (isAbort) {
      logger.info('Claude query aborted by new message');
    } else {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error('Error in sendToClaude', { error: errorMsg });
      await adapter.sendText(msg.replyTarget, '处理消息时出错，请稍后重试。');
    }
    session.state = 'idle';
    sessionStore.save(msg.sessionKey, session);
  } finally {
    clearInterval(flushTimer);
    if (handles.activeControllers.get(msg.sessionKey) === abortController) {
      handles.activeControllers.delete(msg.sessionKey);
    }
  }
}

/**
 * Adapter event handler — single entry point for both WeChat and Telegram
 * monitors. Routes callback taps (inline buttons) to `answerCallback` and
 * pushes inbound messages into the per-session queue.
 */
export function handleAdapterEvent(
  event: AdapterEvent,
  adapter: PlatformAdapter,
  handles: LoopHandles,
  sessionStore: ReturnType<typeof createSessionStore>,
  config: ReturnType<typeof loadConfig>,
): void {
  if (event.kind === 'callback' && event.callback) {
    const cb = event.callback;
    const decoded = decodeChoicePayload(cb.payload);

    // Always ack the tap so the inline alert popup dismisses — even
    // when we can't route the value (expired / unknown card).
    const ack = adapter.answerCallback;
    if (ack) {
      ack({
        callbackId: cb.callbackId,
        text: decoded ? '收到' : '已忽略',
        dismissAlert: true,
      }).catch((err: unknown) => {
        logger.warn('answerCallback failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    if (!decoded) {
      logger.warn('Unknown callback payload, dropped', {
        platform: adapter.platformName,
        payloadPrefix: cb.payload.slice(0, 16),
      });
      return;
    }

    // Re-dispatch the chosen value as a synthetic slash command. The
    // session key matches the regular inbound path for the same chat so
    // /stop, /clear, and the active controller map are shared. The
    // synthetic message goes through the same queue + drain path as a
    // real inbound message.
    const synthetic: InboundMessage = {
      platform: adapter.platformName,
      sessionKey: `${adapter.platformName}:${cb.chatId}`,
      senderId: cb.senderId,
      replyTarget: cb.chatId,
      text: `/${decoded.value}`,
      updateId: Number(cb.callbackId.split(':').pop() ?? `${Date.now()}`),
    };
    const queue = handles.queues.get(synthetic.sessionKey) ?? [];
    queue.push(synthetic);
    handles.queues.set(synthetic.sessionKey, queue);
    drainQueue(synthetic.sessionKey, adapter, handles, sessionStore, config).catch(
      (err: unknown) => {
        logger.error('drainQueue (callback) failed', {
          sessionKey: synthetic.sessionKey,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
    return;
  }
  if (event.kind === 'message' && event.message) {
    const msg = event.message;
    const queue = handles.queues.get(msg.sessionKey) ?? [];
    queue.push(msg);
    handles.queues.set(msg.sessionKey, queue);
    drainQueue(msg.sessionKey, adapter, handles, sessionStore, config).catch((err: unknown) => {
      logger.error('drainQueue failed', {
        sessionKey: msg.sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}