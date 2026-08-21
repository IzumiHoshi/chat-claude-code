// Choice-payload protocol for inline keyboards.
//
// We embed the chosen value into a `callback_data` string Telegram
// forwards back when the user taps a button. The format is:
//
//   cl:<token>:<value>
//
// `token` is a per-message random nonce that scopes the callback so a
// tap on an OLD choice card can't fire on a NEW one. `value` is opaque
// to the adapter — the core loop decodes it and re-dispatches the
// chosen command.

const PREFIX = 'cl:';

export function encodeChoicePayload(token: string, value: string): string {
  // Telegram limits callback_data to 64 bytes — keep token + value small.
  return `${PREFIX}${token}:${value}`;
}

export interface DecodedChoice {
  token: string;
  value: string;
}

/**
 * Returns the decoded choice when the payload is a well-formed choice
 * callback, otherwise null. This mirrors Hermes's adapter-level
 * `cl:<id>:<idx>` convention.
 */
export function decodeChoicePayload(payload: string): DecodedChoice | null {
  if (!payload.startsWith(PREFIX)) return null;
  const rest = payload.slice(PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { token: rest.slice(0, sep), value: rest.slice(sep + 1) };
}

/** Generate a short, URL-safe token for a single choice-card scope. */
export function newChoiceToken(): string {
  // 6 base36 chars ≈ 30 bits of entropy; collision is harmless because
  // each token only needs to match its own pending card, not be unique
  // across all time.
  return Math.floor(Math.random() * 0xffffffff)
    .toString(36)
    .slice(0, 6);
}