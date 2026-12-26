'use strict';

function normalizeContactPayload(data) {
  if (!data || typeof data !== 'object') return null;
  return {
    id: typeof data.id === 'string' && data.id ? data.id : null,
    number: typeof data.number === 'string' && data.number ? data.number : undefined,
    name: typeof data.name === 'string' ? data.name : undefined,
    pushname: typeof data.pushname === 'string' ? data.pushname : undefined,
    isMyContact: typeof data.isMyContact === 'boolean' ? data.isMyContact : undefined,
    // A cached name can set isMyContact even before the address book is ready.
    contactsSynced: data.contactsSynced === true,
    isMe: Boolean(data.isMe),
  };
}

function buildMessageObject(ctx, data) {
  const id = typeof data.id === 'string' && data.id ? data.id : null;
  const chatId = typeof data.chatId === 'string' && data.chatId ? data.chatId : data.from || null;
  const senderId = data.author || data.from || chatId;
  return {
    id,
    editId: typeof data.editId === 'string' && data.editId ? data.editId : null,
    chatId,
    from: typeof data.from === 'string' && data.from ? data.from : chatId,
    author: typeof data.author === 'string' && data.author ? data.author : null,
    fromMe: Boolean(data.fromMe),
    type: typeof data.type === 'string' && data.type ? data.type : 'chat',
    body: typeof data.body === 'string' ? data.body : '',
    isForwarded: data.isForwarded === true,
    notifyName: typeof data.notifyName === 'string' && data.notifyName ? data.notifyName : undefined,
    hasQuotedMsg: Boolean(data.hasQuotedMsg || data.quotedId),
    async getChat() {
      return {
        id: chatId,
        isGroup: Boolean(data.isGroup),
        isChannel: Boolean(data.isChannel),
      };
    },
    async getContact() {
      if (!senderId) return null;
      return ctx.transport.getContact(senderId);
    },
    async getQuotedMessageId() {
      return typeof data.quotedId === 'string' && data.quotedId ? data.quotedId : null;
    },
    async forward(targetChatId) {
      if (!id) throw new Error('message id unavailable for forward');
      await ctx.apiRequest('POST', '/v1/message/forward', {
        messageId: id,
        targetChatId,
      });
    },
  };
}

function createContactsMethods(ctx) {
  return {
    async sendText(chatId, text) {
      const data = await ctx.apiRequest('POST', '/v1/send/text', { chatId, text });
      return { id: ctx.ownSentId(data) };
    },
    async sendPoll(chatId, { name, options: pollOptions, allowMultipleAnswers = false }) {
      const data = await ctx.apiRequest('POST', '/v1/send/poll', {
        chatId,
        name,
        options: pollOptions,
        allowMultipleAnswers: Boolean(allowMultipleAnswers),
      });
      return { id: ctx.ownSentId(data) };
    },
    async forwardMessage(messageId, targetChatId) {
      if (!messageId) throw new Error('message id unavailable for forward');
      if (!targetChatId) throw new Error('target chat id unavailable for forward');
      await ctx.apiRequest('POST', '/v1/message/forward', { messageId, targetChatId });
    },
    async getChat(chatId) {
      const id = typeof chatId === 'string' ? chatId : '';
      if (!id) return null;
      return {
        id,
        isGroup: /@g\.us$/i.test(id),
        isChannel: /@newsletter$/i.test(id),
      };
    },
    async getContact(contactId) {
      if (!contactId) return null;
      try {
        const data = await ctx.apiRequest(
          'GET',
          `/v1/contact?id=${encodeURIComponent(String(contactId))}`,
        );
        return normalizeContactPayload(data);
      } catch {
        return null;
      }
    },
    async getChatContact(chat) {
      const id = typeof chat === 'string' ? chat : chat && chat.id;
      if (!id) return null;
      return ctx.transport.getContact(id);
    },
    async archiveChat(chat) {
      const chatId = typeof chat === 'string' ? chat : chat && chat.id;
      if (!chatId) throw new Error('chatId is required for archive');
      await ctx.apiRequest('POST', '/v1/chat/archive', { chatId, archived: true });
    },
    async muteChat(chat) {
      const chatId = typeof chat === 'string' ? chat : chat && chat.id;
      if (!chatId) return false;
      await ctx.apiRequest('POST', '/v1/chat/mute', { chatId, muted: true });
      return true;
    },
    async unmuteChat(chat) {
      const chatId = typeof chat === 'string' ? chat : chat && chat.id;
      if (!chatId) return false;
      await ctx.apiRequest('POST', '/v1/chat/mute', { chatId, muted: false });
      return true;
    },
    canBlockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async blockContact(contact) {
      const id = typeof contact === 'string' ? contact : contact && contact.id;
      if (!id) throw new Error('contact.block unavailable');
      await ctx.apiRequest('POST', '/v1/contact/block', { id, blocked: true });
    },
    canUnblockContact(contact) {
      return Boolean(contact && contact.id);
    },
    async unblockContact(contact) {
      const id = typeof contact === 'string' ? contact : contact && contact.id;
      if (!id) throw new Error('contact.unblock unavailable');
      await ctx.apiRequest('POST', '/v1/contact/block', { id, blocked: false });
    },
    async saveContactName(phone, name) {
      await ctx.apiRequest('POST', '/v1/contact/label', { phone, name });
    },
    async deleteContactName(phone, expectedName) {
      await ctx.apiRequest('DELETE', '/v1/contact/label', { phone, expectedName });
    },
    async resolveLidMappings(ids) {
      const list = Array.isArray(ids) ? ids : [ids];
      const data = await ctx.apiRequest('POST', '/v1/lid/resolve', { ids: list });
      return Array.isArray(data && data.mappings) ? data.mappings : [];
    },
    async isSelfChatId(chatId) {
      if (!chatId) return false;
      if (ctx.selfWid && chatId === ctx.selfWid) return true;
      if (ctx.selfLid && chatId === ctx.selfLid) return true;
      if (!ctx.selfWid) return false;
      try {
        const mappings = await ctx.transport.resolveLidMappings([ctx.selfWid]);
        return mappings.some(
          ({ lid, pn }) =>
            (pn === ctx.selfWid && lid === chatId) || (lid === ctx.selfWid && pn === chatId),
        );
      } catch {
        return false;
      }
    },
  };
}

module.exports = {
  normalizeContactPayload,
  buildMessageObject,
  createContactsMethods,
};
