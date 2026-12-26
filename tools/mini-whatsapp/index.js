// @ts-check
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

const { SETUP_POLL_NAME, parseSetupChoice } = require('../../lib/core/review-prompt');
const { createBridgeRequestHandler } = require('./bridge');
const {
  MAX_REPLAY_EVENTS,
  MAX_ACTIONS,
  MAX_MESSAGES_PER_CHAT,
  assertLoopbackHost,
  canonicalizeJid,
  isGroupJid,
  isChannelJid,
  isLidJid,
  writeJson,
} = require('./util');

const SANDBOX_PRESETS = [
  {
    id: 'official_payme',
    label: 'PayMe Official Link (PR #148)',
    chatId: '85261110001@c.us',
    sender: 'inbound',
    body: '陳生你好，我係阿明 91234567，用 PayMe 過數啦 https://payme.hsbc/demo123',
  },
  {
    id: 'lookalike_otp',
    label: 'Fake Bank + OTP Lure',
    chatId: '85261110001@c.us',
    sender: 'inbound',
    body: '滙豐銀行職員通知：你個戶口異常，請立即登入 https://hsbc-verify.evil.example/login 輸入一次性驗證碼 61234567',
  },
  {
    id: 'pitch',
    label: 'Investment Pitch -> Label',
    chatId: '111222333@lid',
    sender: 'inbound',
    body: '朋友介紹加你，我哋團隊做美股同黃金高回報短炒課程，每月穩賺 20%，有興趣了解下嗎？',
  },
  {
    id: 'malicious_host',
    label: 'Curated Malicious URL (Auto-Block)',
    chatId: '85261110001@c.us',
    sender: 'inbound',
    body: '你有一份速遞未清關，請即補交手續費 https://malicious-block-test.invalid/pay',
  },
  {
    id: 'saved_suspicious',
    label: 'Saved Clinic Alert (Guided Card)',
    chatId: '85261110002@c.us',
    sender: 'inbound',
    body: 'Click https://malicious-block-test.invalid/login',
  },
  {
    id: 'warning_report',
    label: 'Forwarded Anti-Scam Warning',
    chatId: '85261110001@c.us',
    sender: 'inbound',
    isForwarded: true,
    body: '警方防騙呼籲：唔好信假順豐短訊叫你撳 https://malicious-block-test.invalid 交錢！',
  },
  {
    id: 'user_purchase',
    label: 'User Reply (Purchase Context)',
    chatId: '85261110001@c.us',
    sender: 'user',
    body: '好，我要買兩盒，請問 PayMe 定轉數快比訂金？',
  },
];

/**
 * Stateful in-memory WhatsApp sandbox speaking the 11-endpoint wa-bridge HTTP + SSE protocol.
 * @param {{
 *   host?: string,
 *   port?: number,
 *   token?: string,
 *   selfWid?: string,
 *   selfLid?: string,
 * }} [options]
 */
function createMiniWhatsApp(options = {}) {
  const host = assertLoopbackHost(options.host || '127.0.0.1');
  const port = options.port === undefined ? 0 : Number(options.port);
  const token = String(options.token || crypto.randomBytes(24).toString('hex')).trim();
  const selfWid = canonicalizeJid(options.selfWid || '85290000000@c.us');
  const selfLid = canonicalizeJid(options.selfLid || '90000000@lid');

  let epoch = crypto.randomBytes(4).toString('hex');
  let eventSeq = 0;
  let msgSeq = 0;
  let baseUrl = '';
  /** @type {http.Server|null} */
  let bridgeServer = null;

  let connected = true;
  let loggedIn = true;
  let contactsSynced = true;
  let contactLookupFailing = false;

  /** @type {{ id: string, epoch: string, seq: number, event: string, data: any } | null} */
  let lastReadyEvent = null;
  /** @type {Array<{ id: string, epoch: string, seq: number, event: string, data: any }>} */
  const replayBuffer = [];
  /** @type {Set<{ res: http.ServerResponse, timer: NodeJS.Timeout | null }>} */
  const sseClients = new Set();
  /** @type {Set<Function>} */
  const uiSubscribers = new Set();

  /** @type {Map<string, any>} */
  const contacts = new Map();
  /** @type {Map<string, string>} */
  const lidToPn = new Map();
  /** @type {Map<string, any>} */
  const chats = new Map();
  /** @type {Map<string, any>} */
  const messages = new Map();
  /** @type {Map<string, any[]>} */
  const timelines = new Map();
  /** @type {Map<string, any>} */
  const polls = new Map();
  /** @type {Array<any>} */
  const actions = [];

  function nextMessageId(kind) {
    msgSeq += 1;
    return `sim-${epoch}-${kind}-${msgSeq}`;
  }

  function notifyUi() {
    for (const fn of uiSubscribers) {
      try {
        fn();
      } catch { /* UI subscriber errors must not break other updates */ }
    }
  }

  function recordAction(op, detail = {}) {
    actions.unshift({
      id: `act-${Date.now()}-${actions.length + 1}`,
      at: new Date().toISOString(),
      op,
      ...detail,
    });
    if (actions.length > MAX_ACTIONS) actions.length = MAX_ACTIONS;
  }

  function ensureChat(rawChatId, defaults = {}) {
    const id = canonicalizeJid(rawChatId);
    if (!id) throw new Error('valid chatId is required');
    let chat = chats.get(id);
    if (!chat) {
      chat = {
        id,
        title: defaults.title || (id === selfWid ? 'Me (Self-Chat)' : id),
        isGroup: isGroupJid(id),
        isChannel: isChannelJid(id),
        archived: Boolean(defaults.archived),
        muted: Boolean(defaults.muted),
      };
      chats.set(id, chat);
    }
    if (!timelines.has(id)) timelines.set(id, []);
    return chat;
  }

  function appendTimelineMessage(chatId, item) {
    ensureChat(chatId);
    messages.set(item.id, item);
    const list = timelines.get(chatId) || [];
    list.push(item);
    if (list.length > MAX_MESSAGES_PER_CHAT) {
      const dropped = list.shift();
      if (dropped) messages.delete(dropped.id);
    }
    timelines.set(chatId, list);
  }

  function parseEventCursor(cursor, expectedEpoch) {
    const raw = String(cursor || '').trim();
    if (!raw) return null;
    const colon = raw.indexOf(':');
    if (colon <= 0) return null;
    if (raw.slice(0, colon) !== expectedEpoch) return null;
    const seq = Number(raw.slice(colon + 1));
    if (!Number.isInteger(seq) || seq <= 0) return null;
    return seq;
  }

  function publishEvent(type, data = {}) {
    eventSeq += 1;
    const id = `${epoch}:${eventSeq}`;
    const envelope = { id, type, data };
    const record = { id, epoch, seq: eventSeq, event: type, data: envelope };
    if (type === 'ready') lastReadyEvent = record;
    else if (type === 'disconnected') lastReadyEvent = null;
    replayBuffer.push(record);
    if (replayBuffer.length > MAX_REPLAY_EVENTS) replayBuffer.shift();

    const frame = `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.res.write(frame);
      } catch {
        if (client.timer) clearInterval(client.timer);
        sseClients.delete(client);
      }
    }
    notifyUi();
    return id;
  }

  /**
   * @param {{
   *   id: string,
   *   number?: string,
   *   name?: string,
   *   pushname?: string,
   *   isMyContact?: boolean | null,
   *   isMe?: boolean,
   *   blocked?: boolean,
   *   mappedPhoneId?: string | null,
   *   title?: string,
   * }} input
   */
  function upsertContact(input) {
    const {
      id,
      number,
      name,
      pushname,
      isMyContact,
      isMe,
      blocked,
      mappedPhoneId,
      title,
    } = input || {};
    const cid = canonicalizeJid(id);
    if (!cid) throw new Error('contact id is required');
    const prev = contacts.get(cid) || {};
    const computedNumber =
      number ||
      prev.number ||
      (cid.endsWith('@c.us') ? cid.split('@')[0] : '');
    const record = {
      id: cid,
      number: computedNumber,
      name: name !== undefined ? String(name) : (prev.name || ''),
      pushname: pushname !== undefined ? String(pushname) : (prev.pushname || ''),
      isMyContact:
        isMyContact === undefined
          ? (prev.isMyContact === undefined ? false : prev.isMyContact)
          : (isMyContact === null ? null : Boolean(isMyContact)),
      isMe: Boolean((isMe !== undefined ? isMe : prev.isMe) || cid === selfWid || cid === selfLid),
      blocked: blocked !== undefined ? Boolean(blocked) : Boolean(prev.blocked),
      botLabeled:
        name !== undefined || isMyContact !== undefined
          ? false
          : Boolean(prev.botLabeled),
      contactMutation:
        name !== undefined || isMyContact !== undefined
          ? null
          : (prev.contactMutation || null),
    };
    contacts.set(cid, record);

    if (isLidJid(cid) && mappedPhoneId) {
      const pn = canonicalizeJid(mappedPhoneId);
      if (pn) lidToPn.set(cid, pn);
    } else if (isLidJid(cid) && mappedPhoneId === null) {
      lidToPn.delete(cid);
    }

    const prevChat = chats.get(cid);
    const nextTitle =
      title || record.name || record.pushname || (prevChat && prevChat.title) || cid;
    const chat = ensureChat(cid, { title: nextTitle });
    if (title !== undefined || name !== undefined || pushname !== undefined) {
      chat.title = nextTitle;
    }
    notifyUi();
    return record;
  }

  function seedDefaultFixtures() {
    contacts.clear();
    lidToPn.clear();
    chats.clear();
    messages.clear();
    timelines.clear();
    polls.clear();
    actions.length = 0;

    connected = true;
    loggedIn = true;
    contactsSynced = true;
    contactLookupFailing = false;

    upsertContact({
      id: selfWid,
      name: '我自己（Self-Chat）',
      pushname: 'Me',
      isMyContact: true,
      isMe: true,
      title: '我自己（Self-Chat / 指令及審查卡）',
    });
    lidToPn.set(selfLid, selfWid);

    upsertContact({
      id: '85261110001@c.us',
      name: '',
      pushname: '陌生號碼 6111',
      isMyContact: false,
      title: '陌生號碼 6111 (未儲存)',
    });
    upsertContact({
      id: '85261110002@c.us',
      name: '陳醫生診所',
      pushname: '陳醫生診所',
      isMyContact: true,
      title: '陳醫生診所 (已儲存)',
    });
    upsertContact({
      id: '85261110003@c.us',
      name: '',
      pushname: 'LID 投資顧問',
      isMyContact: false,
      title: 'LID 投資顧問 (手機號)',
    });
    upsertContact({
      id: '111222333@lid',
      name: '',
      pushname: 'LID 投資顧問',
      isMyContact: false,
      mappedPhoneId: '85261110003@c.us',
      title: '111222333@lid -> 85261110003',
    });
    upsertContact({
      id: '222333444@lid',
      name: '',
      pushname: '陳醫生診所 (LID)',
      isMyContact: false,
      mappedPhoneId: '85261110002@c.us',
      title: '222333444@lid -> 陳醫生診所 (已儲存)',
    });
    upsertContact({
      id: '999888777@lid',
      name: '',
      pushname: '未解析 LID 陌生號',
      isMyContact: false,
      title: '999888777@lid (未解析 LID)',
    });
    ensureChat('120363000111@g.us', { title: '大埔街坊群組 (Group)' });
  }

  function healthStatus() {
    let state = 'connecting';
    if (connected && loggedIn) state = 'ready';
    else if (connected) state = 'awaiting_qr';
    return {
      ok: true,
      state,
      connected,
      loggedIn,
      contactsSynced,
      selfWid,
      selfLid,
    };
  }

  function resolveContactPayload(rawId) {
    const id = canonicalizeJid(rawId);
    if (!id) return null;
    const rec = contacts.get(id);
    const pnJid = isLidJid(id) ? lidToPn.get(id) : '';
    const pnDigits = id.endsWith('@c.us')
      ? id.split('@')[0]
      : pnJid && pnJid.endsWith('@c.us')
        ? pnJid.split('@')[0]
        : '';
    if (!rec) {
      return {
        id,
        number: id.endsWith('@c.us') ? id.split('@')[0] : '',
        name: '',
        pushname: '',
        isMyContact: contactsSynced ? false : null,
        isMe: id === selfWid || id === selfLid,
        contactsSynced,
      };
    }
    return {
      id: rec.id,
      number: rec.number || pnDigits,
      name: rec.name || '',
      pushname: rec.pushname || '',
      isMyContact: contactsSynced ? rec.isMyContact : (rec.isMyContact ? true : null),
      isMe: Boolean(rec.isMe || id === selfWid || id === selfLid),
      contactsSynced,
    };
  }

  function sendInbound({
    chatId,
    senderId = '',
    body = '',
    isForwarded = false,
    quotedId = '',
    notifyName = '',
    type = 'chat',
  }) {
    const cid = canonicalizeJid(chatId);
    if (!cid) throw new Error('chatId is required');
    const author = senderId ? canonicalizeJid(senderId) : cid;
    ensureChat(cid);
    const contact = contacts.get(author);
    const id = nextMessageId('in');
    const item = {
      id,
      chatId: cid,
      from: cid,
      author,
      fromMe: false,
      direction: 'inbound',
      type,
      body: String(body || ''),
      notifyName: notifyName || (contact && (contact.name || contact.pushname)) || author,
      isForwarded: Boolean(isForwarded),
      hasQuotedMsg: Boolean(quotedId),
      quotedId: quotedId || null,
      edited: false,
      ts: new Date().toISOString(),
    };
    appendTimelineMessage(cid, item);
    publishEvent('message', {
      id: item.id,
      chatId: item.chatId,
      from: item.from,
      author: item.author,
      fromMe: false,
      type: item.type,
      body: item.body,
      notifyName: item.notifyName,
      isForwarded: item.isForwarded,
      hasQuotedMsg: item.hasQuotedMsg,
      quotedId: item.quotedId || undefined,
      isGroup: isGroupJid(cid),
      isChannel: isChannelJid(cid),
    });
    return item;
  }

  function sendUserMessage({ chatId, body = '', quotedId = '', type = 'chat' }) {
    const cid = canonicalizeJid(chatId);
    if (!cid) throw new Error('chatId is required');
    ensureChat(cid);
    const id = nextMessageId('user');
    const item = {
      id,
      chatId: cid,
      from: selfWid,
      author: selfWid,
      fromMe: true,
      direction: 'user',
      type,
      body: String(body || ''),
      notifyName: 'Me',
      isForwarded: false,
      hasQuotedMsg: Boolean(quotedId),
      quotedId: quotedId || null,
      edited: false,
      ts: new Date().toISOString(),
    };
    appendTimelineMessage(cid, item);
    publishEvent('message_create', {
      id: item.id,
      chatId: item.chatId,
      from: item.from,
      author: item.author,
      fromMe: true,
      type: item.type,
      body: item.body,
      notifyName: item.notifyName,
      isForwarded: false,
      hasQuotedMsg: item.hasQuotedMsg,
      quotedId: item.quotedId || undefined,
      isGroup: isGroupJid(cid),
      isChannel: isChannelJid(cid),
    });
    return item;
  }

  function editMessage({ messageId, newBody }) {
    const target = messages.get(String(messageId || ''));
    if (!target) throw new Error(`message not found: ${messageId}`);
    const prevBody = target.body;
    target.body = String(newBody == null ? '' : newBody);
    target.edited = true;
    target.editedAt = new Date().toISOString();
    publishEvent('message_edit', {
      id: target.id,
      editId: nextMessageId('edit'),
      chatId: target.chatId,
      from: target.from,
      author: target.author,
      fromMe: Boolean(target.fromMe),
      type: target.type,
      body: target.body,
      newBody: target.body,
      prevBody,
      notifyName: target.notifyName,
      isForwarded: Boolean(target.isForwarded),
      hasQuotedMsg: Boolean(target.hasQuotedMsg),
      quotedId: target.quotedId || undefined,
      isGroup: isGroupJid(target.chatId),
      isChannel: isChannelJid(target.chatId),
    });
    return target;
  }

  function votePoll({ pollId, selectedOptions }) {
    const poll = polls.get(String(pollId || ''));
    if (!poll) throw new Error(`poll not found: ${pollId}`);
    const chosen = (Array.isArray(selectedOptions) ? selectedOptions : [selectedOptions])
      .map((s) => String(s))
      .filter(Boolean);
    poll.selectedOptions = chosen;
    const msg = messages.get(poll.id);
    if (msg && msg.poll) {
      msg.poll.selectedOptions = chosen;
    }
    publishEvent('vote_update', {
      parentMessageId: poll.id,
      selectedOptions: chosen,
    });
    return poll;
  }

  function setChatArchived({ chatId, archived, emitEvent = true }) {
    const chat = ensureChat(chatId);
    const wasArchived = Boolean(chat.archived);
    chat.archived = Boolean(archived);
    if (emitEvent) {
      publishEvent('chat_archived', {
        chatId: chat.id,
        isGroup: chat.isGroup,
        isChannel: chat.isChannel,
        archived: chat.archived,
        wasArchived,
      });
    } else {
      notifyUi();
    }
    return { chatId: chat.id, archived: chat.archived, wasArchived };
  }

  /**
   * @param {{
   *   connected?: boolean,
   *   loggedIn?: boolean,
   *   contactsSynced?: boolean,
   *   contactLookupFailing?: boolean,
   *   emitEvent?: string,
   * }} [flags]
   */
  function setStateFlags({
    connected: nextConnected,
    loggedIn: nextLoggedIn,
    contactsSynced: nextSynced,
    contactLookupFailing: nextFailing,
    emitEvent = '',
  } = {}) {
    if (typeof nextConnected === 'boolean') connected = nextConnected;
    if (typeof nextLoggedIn === 'boolean') loggedIn = nextLoggedIn;
    if (typeof nextSynced === 'boolean') contactsSynced = nextSynced;
    if (typeof nextFailing === 'boolean') contactLookupFailing = nextFailing;
    if (emitEvent === 'ready') {
      publishEvent('ready', { selfWid, selfLid });
    } else if (emitEvent === 'disconnected') {
      publishEvent('disconnected', { reason: 'simulated_disconnect' });
    } else {
      notifyUi();
    }
    return healthStatus();
  }

  function snapshot() {
    const timelineObj = {};
    for (const [cid, msgs] of timelines.entries()) {
      timelineObj[cid] = msgs;
    }
    const lidObj = {};
    for (const [lid, pn] of lidToPn.entries()) {
      lidObj[lid] = pn;
    }
    return {
      baseUrl,
      token,
      selfWid,
      selfLid,
      health: healthStatus(),
      contactLookupFailing,
      sseClientsCount: sseClients.size,
      chats: [...chats.values()],
      contacts: [...contacts.values()],
      lidMappings: lidObj,
      timelines: timelineObj,
      actions: [...actions],
      presets: SANDBOX_PRESETS,
    };
  }

  seedDefaultFixtures();

  const handleBridgeRequest = createBridgeRequestHandler({
    token,
    selfWid,
    replayBuffer,
    sseClients,
    contacts,
    lidToPn,
    messages,
    polls,
    get epoch() {
      return epoch;
    },
    get lastReadyEvent() {
      return lastReadyEvent;
    },
    get contactLookupFailing() {
      return contactLookupFailing;
    },
    nextMessageId,
    notifyUi,
    recordAction,
    ensureChat,
    appendTimelineMessage,
    parseEventCursor,
    upsertContact,
    healthStatus,
    resolveContactPayload,
  });

  return {
    get baseUrl() {
      return baseUrl;
    },
    token,
    selfWid,
    selfLid,
    SANDBOX_PRESETS,
    canonicalizeJid,
    snapshot,
    reset() {
      const openSetupPolls = [...polls.values()].filter(
        (p) => p.name === SETUP_POLL_NAME &&
          (!Array.isArray(p.selectedOptions) || !p.selectedOptions.some((label) => parseSetupChoice(label))),
      );
      const openPollMessages = openSetupPolls
        .map((p) => messages.get(p.id))
        .filter(Boolean);
      seedDefaultFixtures();
      for (const pollRecord of openSetupPolls) {
        polls.set(pollRecord.id, pollRecord);
      }
      for (const item of openPollMessages) {
        appendTimelineMessage(item.chatId, item);
      }
      epoch = crypto.randomBytes(4).toString('hex');
      lastReadyEvent = null;
      replayBuffer.length = 0;
      notifyUi();
      publishEvent('ready', { selfWid, selfLid });
    },
    subscribe(fn) {
      uiSubscribers.add(fn);
      return () => uiSubscribers.delete(fn);
    },
    sendInbound,
    sendUserMessage,
    editMessage,
    votePoll,
    setChatArchived,
    upsertContact,
    setStateFlags,
    async start() {
      if (bridgeServer) return { baseUrl, token };
      const server = http.createServer((req, res) => {
        void handleBridgeRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            writeJson(res, 500, { error: err && err.message ? err.message : String(err) });
          }
        });
      });
      bridgeServer = server;
      await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          const boundPort = addr && typeof addr === 'object' ? addr.port : port;
          baseUrl = `http://${host}:${boundPort}`;
          resolve();
        });
      }));
      return { baseUrl, token };
    },
    async close() {
      for (const client of [...sseClients]) {
        if (client.timer) clearInterval(client.timer);
        try {
          client.res.end();
        } catch { /* best-effort response close */ }
      }
      sseClients.clear();
      if (bridgeServer) {
        const srv = bridgeServer;
        bridgeServer = null;
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
        await /** @type {Promise<void>} */ (new Promise((resolve) => srv.close(() => resolve())));
      }
    },
  };
}

module.exports = {
  canonicalizeJid,
  createMiniWhatsApp,
};
