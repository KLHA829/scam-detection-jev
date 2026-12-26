'use strict';

const { WA_TRANSPORT } = require('../../lib/clients/whatsmeow/index');

function createMockTransport(overrides = {}) {
  const listeners = new Map();
  let selfWid =
    'selfWid' in overrides ? overrides.selfWid : 'self@c.us';
  let selfLid =
    'selfLid' in overrides ? overrides.selfLid : null;

  const rest = { ...overrides };
  delete rest.selfWid;
  delete rest.selfLid;

  const transport = {
    [WA_TRANSPORT]: true,
    name: 'mock',
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return transport;
    },
    async emit(event, ...args) {
      const fns = listeners.get(event) || [];
      for (const fn of fns) {
        await fn(...args);
      }
    },
    async initialize() {},
    async destroy() {},
    getSelfWid() {
      return selfWid;
    },
    setSelfWid(value) {
      selfWid = value;
    },
    getSelfLid() {
      return selfLid;
    },
    setSelfLid(value) {
      selfLid = value;
    },
    async isSelfChatId(chatId) {
      if (!chatId) return false;
      if (selfWid && chatId === selfWid) return true;
      if (selfLid && chatId === selfLid) return true;
      return false;
    },
    async sendText() {
      return { id: 'sent-1' };
    },
    async sendPoll() {
      return { id: 'poll-1' };
    },
    async getChat(chatId) {
      const id = typeof chatId === 'string' ? chatId : '';
      return id
        ? {
            id,
            isGroup: /@g\.us$/i.test(id),
            isChannel: /@newsletter$/i.test(id),
          }
        : null;
    },
    async getContact() {
      return null;
    },
    async getChatContact(chat) {
      const id = typeof chat === 'string' ? chat : chat && chat.id;
      return id ? transport.getContact(id) : null;
    },
    async archiveChat() {},
    async muteChat() {
      return true;
    },
    async unmuteChat() {
      return true;
    },
    canBlockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async blockContact() {},
    canUnblockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async unblockContact() {},
    async saveContactName() {},
    async deleteContactName() {},
    async resolveLidMappings() {
      return [];
    },
    ...rest,
  };
  return transport;
}

function makeMockMessage(overrides = {}) {
  const from = overrides.from || '85291234567@c.us';
  const contact = overrides.contact || {
    id: from,
    number: String(from).split('@')[0],
    isMyContact: false,
    isMe: false,
    name: null,
    pushname: 'Alice',
  };
  const chat = overrides.chat || {
    id: from,
    isGroup: /@g\.us$/i.test(String(from)),
    isChannel: /@newsletter$/i.test(String(from)),
  };
  const rest = { ...overrides };
  delete rest.chat;
  delete rest.contact;
  return {
    id: 'msg-1',
    from,
    fromMe: false,
    type: 'chat',
    body: '',
    isForwarded: false,
    hasQuotedMsg: false,
    async getChat() {
      return chat;
    },
    async getContact() {
      return contact;
    },
    async forward() {},
    ...rest,
  };
}

module.exports = {
  WA_TRANSPORT,
  createMockTransport,
  makeMockMessage,
};
