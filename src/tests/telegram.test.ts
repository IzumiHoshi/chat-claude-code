import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChatId } from '../telegram/api.js';
import { pickLargestPhoto, resolveAttachment } from '../telegram/media.js';
import { mapTelegramUpdateToEvent } from '../telegram/adapter.js';
import type {
  TelegramCallbackQuery,
  TelegramChat,
  TelegramDocument,
  TelegramMessage,
  TelegramPhotoSize,
  TelegramUpdate,
  TelegramUser,
} from '../telegram/types.js';

function mkUser(id = 42, is_bot = false): TelegramUser {
  return { id, is_bot, first_name: 'Test' };
}
function mkChat(id = 100): TelegramChat {
  return { id, type: 'private' };
}
function mkPhoto(file_id: string, w: number, h: number): TelegramPhotoSize {
  return { file_id, file_unique_id: `${file_id}-uniq`, width: w, height: h, file_size: 1000 };
}

test('normalizeChatId: numeric string → number', () => {
  assert.equal(normalizeChatId('123456789'), 123456789);
  assert.equal(normalizeChatId('-1001234567890'), -1001234567890);
  assert.equal(normalizeChatId(123456789), 123456789);
});

test('normalizeChatId: username → string', () => {
  assert.equal(normalizeChatId('@channelname'), '@channelname');
  assert.equal(normalizeChatId('channelname'), 'channelname');
});

test('pickLargestPhoto: picks the biggest by area', () => {
  const small = mkPhoto('small', 90, 90);
  const big = mkPhoto('big', 800, 600);
  const mid = mkPhoto('mid', 320, 240);
  assert.equal(pickLargestPhoto([small, mid, big]), big);
});

test('pickLargestPhoto: empty → undefined', () => {
  assert.equal(pickLargestPhoto([]), undefined);
});

test('resolveAttachment: photo message → image attachment', () => {
  const msg: TelegramMessage = {
    message_id: 1,
    from: mkUser(),
    chat: mkChat(),
    date: 0,
    photo: [mkPhoto('p1', 90, 90), mkPhoto('p2', 800, 600)],
  };
  const att = resolveAttachment(msg);
  assert.ok(att, 'expected attachment');
  assert.equal(att.attachmentId, 'p2');
  assert.equal(att.mimeType, 'image/jpeg');
});

test('resolveAttachment: document message → file attachment with mime', () => {
  const doc: TelegramDocument = {
    file_id: 'doc1',
    file_unique_id: 'doc1u',
    file_name: 'report.pdf',
    mime_type: 'application/pdf',
    file_size: 12345,
  };
  const msg: TelegramMessage = {
    message_id: 2,
    from: mkUser(),
    chat: mkChat(),
    date: 0,
    document: doc,
  };
  const att = resolveAttachment(msg);
  assert.ok(att);
  assert.equal(att.attachmentId, 'doc1');
  assert.equal(att.fileName, 'report.pdf');
  assert.equal(att.mimeType, 'application/pdf');
});

test('resolveAttachment: text-only message → undefined', () => {
  const msg: TelegramMessage = {
    message_id: 3,
    from: mkUser(),
    chat: mkChat(),
    date: 0,
    text: 'hello',
  };
  assert.equal(resolveAttachment(msg), undefined);
});

test('mapTelegramUpdateToEvent: text message → InboundMessage with correct session key', () => {
  const update: TelegramUpdate = {
    update_id: 100,
    message: {
      message_id: 1,
      from: mkUser(42),
      chat: mkChat(999),
      date: 1700000000,
      text: '/help',
    },
  };
  const ev = mapTelegramUpdateToEvent(update, 'bot-abc');
  assert.ok(ev && ev.kind === 'message' && ev.message);
  assert.equal(ev.message.sessionKey, 'telegram:bot-abc:999');
  assert.equal(ev.message.text, '/help');
  assert.equal(ev.message.senderId, '42');
  assert.equal(ev.message.replyTarget, '999');
  assert.equal(ev.message.platform, 'telegram');
  assert.equal(ev.message.updateId, 100);
});

test('mapTelegramUpdateToEvent: callback_query → callback event', () => {
  const cb: TelegramCallbackQuery = {
    id: 'cb-1',
    from: mkUser(7),
    chat_instance: 'ci',
    message: {
      message_id: 5,
      chat: mkChat(200),
      date: 0,
      text: 'pick one',
    },
    data: 'cmd:do-thing',
  };
  const ev = mapTelegramUpdateToEvent({ update_id: 9, callback_query: cb }, 'bot-1');
  assert.ok(ev && ev.kind === 'callback' && ev.callback);
  assert.equal(ev.callback.callbackId, 'cb-1');
  assert.equal(ev.callback.payload, 'cmd:do-thing');
  assert.equal(ev.callback.chatId, '200');
  assert.equal(ev.callback.senderId, '7');
});

test('mapTelegramUpdateToEvent: missing sender → null (channel post etc.)', () => {
  const update: TelegramUpdate = {
    update_id: 11,
    message: {
      message_id: 1,
      chat: mkChat(),
      date: 0,
      text: 'hello world',
    },
  };
  assert.equal(mapTelegramUpdateToEvent(update, 'bot-1'), null);
});

test('mapTelegramUpdateToEvent: photo with caption → text in caption', () => {
  const update: TelegramUpdate = {
    update_id: 12,
    message: {
      message_id: 2,
      from: mkUser(),
      chat: mkChat(555),
      date: 0,
      photo: [mkPhoto('ph', 90, 90)],
      caption: 'look at this',
    },
  };
  const ev = mapTelegramUpdateToEvent(update, 'bot-1');
  assert.ok(ev && ev.message);
  assert.equal(ev.message.text, 'look at this');
  assert.ok(ev.message.image);
  assert.equal(ev.message.image?.attachmentId, 'ph');
});