// Platform-agnostic types for the message loop.
//
// Each messaging platform (WeChat, Telegram, ...) is wrapped behind a
// `PlatformAdapter` that translates between its native protocol and the
// unified `InboundMessage` / `OutboundMessage` shape used by the core
// message loop. The core never imports anything platform-specific.

/** Inbound media item (image or file) attached to a user message. */
export interface InboundAttachment {
  /** Stable per-attachment id; used to download the bytes via `downloadAttachment`. */
  attachmentId: string;
  /** Original filename, if the platform exposes it. */
  fileName?: string;
  /** Mime type, if known. */
  mimeType?: string;
  /** Size in bytes, if known. */
  size?: number;
  /**
   * Adapter-internal opaque reference to the original platform object
   * (e.g. the WeChat `MessageItem` that carries CDN crypto material).
   * The core loop ignores this; the adapter may use it inside
   * `downloadAttachment` to resolve the bytes without re-fetching.
   */
  originalRef?: unknown;
}

/** A normalized inbound user message, ready to be processed by the core loop. */
export interface InboundMessage {
  /** Stable session key — typically `<platform>:<botId>:<chatId>`. */
  sessionKey: string;
  /** Who sent it. Used for the priority-command abort path and logs. */
  senderId: string;
  /** Where replies go (e.g. WeChat `from_user_id`, Telegram `chat_id`). */
  replyTarget: string;
  /** Plain-text body. Empty string when only media is present. */
  text: string;
  /** Optional image (single-image for parity with WeChat; multi-image can be added later). */
  image?: InboundAttachment;
  /** Optional file attachment. */
  file?: InboundAttachment;
  /** Monotonic update id from the platform, used for dedup. */
  updateId: number;
  /** Platform name (e.g. `wechat`, `telegram`). */
  platform: string;
}

/** Callback handle for inline buttons / answerCallbackQuery. */
export interface CallbackReply {
  /** Telegram chat_id of the callback (or platform equivalent). */
  callbackId: string;
  /** Notification text shown to the user. */
  text?: string;
  /** `true` to dismiss the inline alert popup after action. */
  dismissAlert?: boolean;
}

/** What the core loop needs from a messaging platform. */
export interface PlatformAdapter {
  /** Stable platform name, used in logs and session keys. */
  readonly platformName: string;

  /**
   * Wire the callback that receives adapter events. Must be called before
   * `start()`. Implemented as an interface method so main.ts can drive any
   * adapter uniformly.
   */
  setEventSink(sink: (event: AdapterEvent) => void): void;

  /** Start long-polling / streaming for new messages. Returns when `stop()` is called. */
  start(): Promise<void>;

  /** Stop the transport and free resources. Idempotent. */
  stop(): Promise<void>;

  /** Send a chunk of plain text. The core loop already splits at safe boundaries. */
  sendText(target: string, text: string): Promise<void>;

  /** Send a file from a local path. The adapter chooses the right platform-native API. */
  sendFile(target: string, filePath: string, caption?: string): Promise<void>;

  /**
   * Send an interactive message with inline keyboard buttons.
   * The button payloads (`callback_data`) are opaque to the core — the adapter
   * routes them back via `handleCallback`.
   */
  sendChoice?(target: string, text: string, buttons: Array<{ label: string; callbackData: string }>): Promise<void>;

  /** Download a media attachment by its `attachmentId`. Returns local path or null. */
  downloadAttachment(attachment: InboundAttachment): Promise<string | null>;

  /**
   * Acknowledge an incoming callback button tap. Default no-op so older
   * adapters don't have to implement it.
   */
  answerCallback?(reply: CallbackReply): Promise<void>;
}

/** What the monitor delivers into the core loop. Wrapped for type clarity. */
export interface AdapterEvent {
  kind: 'message' | 'callback';
  /** Inbound message for `kind: 'message'`. */
  message?: InboundMessage;
  /** For `kind: 'callback'`: opaque callback id + payload. */
  callback?: { callbackId: string; payload: string; chatId: string; senderId: string };
}

/** Result of a `/stop` / `/clear` priority command — what the adapter should do. */
export interface PriorityCommandResult {
  /** Optional text to send as the response. */
  reply?: string;
}