// @ts-check
'use strict';

/** HTTP/SSE routes of the Mini-WhatsApp bridge (the wa-bridge wire API the bot talks to). */

const {
  canonicalizeJid,
  constantTimeTokenMatch,
  digitsOnly,
  isLidJid,
  readJsonBody,
  writeJson,
} = require('./mini-whatsapp-util');

/**
 * @param {Object} ctx simulator state and mutators owned by `createMiniWhatsApp`;
 *   `epoch`, `lastReadyEvent`, and `contactLookupFailing` are live getters.
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
function createBridgeRequestHandler(ctx) {
  const {
    token,
    selfWid,
    replayBuffer,
    sseClients,
    contacts,
    lidToPn,
    messages,
    polls,
    nextMessageId,
    notifyUi,
    recordAction,
    ensureChat,
    appendTimelineMessage,
    parseEventCursor,
    upsertContact,
    healthStatus,
    resolveContactPayload,
  } = /** @type {any} */ (ctx);

  async function handleBridgeRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      writeJson(res, 200, healthStatus());
      return;
    }

    if (!constantTimeTokenMatch(req.headers.authorization, token)) {
      writeJson(res, 401, { error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders();
      const lastEventId = String(req.headers['last-event-id'] || '').trim();
      if (lastEventId) {
        const lastSeq = parseEventCursor(lastEventId, ctx.epoch);
        const toReplay = [];
        if (lastSeq !== null) {
          for (const item of replayBuffer) {
            if (item.seq > lastSeq) toReplay.push(item);
          }
        } else {
          if (ctx.lastReadyEvent && !replayBuffer.some((item) => item.id === ctx.lastReadyEvent.id)) {
            toReplay.push(ctx.lastReadyEvent);
          }
          toReplay.push(...replayBuffer);
        }
        for (const item of toReplay) {
          res.write(`id: ${item.id}\nevent: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
        }
      }
      const client = { res, timer: /** @type {NodeJS.Timeout | null} */ (null) };
      client.timer = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          if (client.timer) clearInterval(client.timer);
          sseClients.delete(client);
        }
      }, 20000);
      sseClients.add(client);
      req.on('close', () => {
        if (client.timer) clearInterval(client.timer);
        sseClients.delete(client);
        notifyUi();
      });
      notifyUi();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/contact') {
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) {
        writeJson(res, 400, { error: 'id query parameter is required' });
        return;
      }
      if (ctx.contactLookupFailing) {
        writeJson(res, 503, { error: 'simulated contact lookup failure' });
        return;
      }
      const payload = resolveContactPayload(id);
      if (!payload) {
        writeJson(res, 400, { error: 'invalid contact id' });
        return;
      }
      writeJson(res, 200, payload);
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      writeJson(res, /** @type {any} */ (err).status || 400, { error: /** @type {Error} */ (err).message });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/lid/resolve') {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const mappings = [];
      for (const rawId of ids) {
        const cid = canonicalizeJid(rawId);
        if (!cid) continue;
        if (isLidJid(cid) && lidToPn.has(cid)) {
          mappings.push({ lid: cid, pn: lidToPn.get(cid) });
        } else if (cid.endsWith('@c.us')) {
          for (const [lid, pn] of lidToPn.entries()) {
            if (pn === cid) mappings.push({ lid, pn });
          }
        }
      }
      writeJson(res, 200, { mappings });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/send/text') {
      const chatId = canonicalizeJid(body.chatId);
      const text = typeof body.text === 'string' ? body.text : '';
      if (!chatId || !text) {
        writeJson(res, 400, { error: 'chatId and text are required' });
        return;
      }
      const id = nextMessageId('bot-text');
      appendTimelineMessage(chatId, {
        id,
        chatId,
        from: selfWid,
        author: selfWid,
        fromMe: true,
        direction: 'bot',
        type: 'chat',
        body: text,
        edited: false,
        ts: new Date().toISOString(),
      });
      recordAction('sendText', { chatId, id, text });
      notifyUi();
      writeJson(res, 200, { id });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/send/poll') {
      const chatId = canonicalizeJid(body.chatId);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const optionsList = Array.isArray(body.options) ? body.options.map((o) => String(o)).filter(Boolean) : [];
      if (!chatId || !name || optionsList.length < 2) {
        writeJson(res, 400, { error: 'chatId, name, and at least 2 options are required' });
        return;
      }
      const id = nextMessageId('bot-poll');
      const pollRecord = {
        id,
        chatId,
        name,
        options: optionsList,
        allowMultipleAnswers: Boolean(body.allowMultipleAnswers),
        selectedOptions: [],
      };
      polls.set(id, pollRecord);
      appendTimelineMessage(chatId, {
        id,
        chatId,
        from: selfWid,
        author: selfWid,
        fromMe: true,
        direction: 'bot',
        type: 'poll',
        body: name,
        poll: { ...pollRecord },
        ts: new Date().toISOString(),
      });
      recordAction('sendPoll', { chatId, id, name, options: optionsList });
      notifyUi();
      writeJson(res, 200, { id });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/message/forward') {
      const targetChatId = canonicalizeJid(body.targetChatId);
      const sourceId = String(body.messageId || '').trim();
      if (!sourceId || !targetChatId) {
        writeJson(res, 400, { error: 'messageId and targetChatId are required' });
        return;
      }
      const sourceMsg = messages.get(sourceId);
      if (!sourceMsg) {
        writeJson(res, 404, { error: 'source message not found' });
        return;
      }
      const id = nextMessageId('bot-fwd');
      appendTimelineMessage(targetChatId, {
        id,
        chatId: targetChatId,
        from: selfWid,
        author: selfWid,
        fromMe: true,
        direction: 'bot',
        type: 'chat',
        body: sourceMsg.body,
        forwardedFrom: sourceMsg.chatId,
        isForwarded: true,
        ts: new Date().toISOString(),
      });
      recordAction('forwardMessage', { messageId: sourceId, targetChatId, id });
      notifyUi();
      writeJson(res, 200, { id });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/archive') {
      const chatId = canonicalizeJid(body.chatId);
      if (!chatId) {
        writeJson(res, 400, { error: 'chatId is required' });
        return;
      }
      const archived = body.archived === undefined ? true : Boolean(body.archived);
      const chat = ensureChat(chatId);
      chat.archived = archived;
      recordAction(archived ? 'archiveChat' : 'unarchiveChat', { chatId });
      notifyUi();
      writeJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/mute') {
      const chatId = canonicalizeJid(body.chatId);
      if (!chatId) {
        writeJson(res, 400, { error: 'chatId is required' });
        return;
      }
      const muted = body.muted === undefined ? true : Boolean(body.muted);
      const chat = ensureChat(chatId);
      chat.muted = muted;
      recordAction(muted ? 'muteChat' : 'unmuteChat', { chatId });
      notifyUi();
      writeJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/contact/block') {
      const cid = canonicalizeJid(body.id);
      if (!cid) {
        writeJson(res, 400, { error: 'id is required' });
        return;
      }
      const blocked = body.blocked === undefined ? true : Boolean(body.blocked);
      const existing = contacts.get(cid);
      if (existing) {
        existing.blocked = blocked;
      } else {
        upsertContact({ id: cid, isMyContact: false, blocked });
      }
      recordAction(blocked ? 'blockContact' : 'unblockContact', { id: cid });
      notifyUi();
      writeJson(res, 200, { ok: true });
      return;
    }

    if ((req.method === 'POST' || req.method === 'DELETE') && url.pathname === '/v1/contact/label') {
      const digits = digitsOnly(body.phone);
      if (!digits) {
        writeJson(res, 400, { error: 'phone is required' });
        return;
      }
      const jid = `${digits}@c.us`;
      const removing = req.method === 'DELETE';
      const expectedName = removing && typeof body.expectedName === 'string' ? body.expectedName.trim() : '';
      if (removing && !expectedName) {
        writeJson(res, 400, { error: 'expectedName is required' });
        return;
      }
      const name = !removing && typeof body.name === 'string' ? body.name.trim() : '';
      const existing = contacts.get(jid) || { id: jid, number: digits, pushname: '', isMe: false, blocked: false };
      if (removing && String(existing.name || '').trim() !== expectedName) {
        writeJson(res, 200, { ok: true });
        return;
      }
      existing.name = name;
      existing.isMyContact = Boolean(name);
      existing.botLabeled = Boolean(name);
      existing.contactMutation = removing
        ? null
        : {
            operation: 'SET',
            index: ['contact', jid],
            fullName: name,
            firstName: name,
            saveOnPrimaryAddressbook: false,
          };
      contacts.set(jid, existing);
      const chat = ensureChat(jid);
      chat.title = name || existing.pushname || jid;
      recordAction(removing || !name ? 'deleteContactName' : 'saveContactName', {
        phone: digits,
        ...(removing ? { expectedName } : { name }),
        wireOperation: removing ? 'REMOVE' : 'SET',
      });
      notifyUi();
      writeJson(res, 200, { ok: true });
      return;
    }

    writeJson(res, 404, { error: 'not found' });
  }

  return handleBridgeRequest;
}

module.exports = { createBridgeRequestHandler };
