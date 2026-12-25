// @ts-check
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sendBotText } = require('./bot-message');

const IMAGE_VERSION = 'sha256+pdq256-v1/canonical-v1';
const HEX256 = /^[a-f0-9]{64}$/;
const COMMANDS = new Map([
  ['收錄詐騙圖', 'reported_scam'],
  ['收錄正常圖', 'benign'],
]);

// Copy a closed set of primitive fields. Never serialize a bridge response,
// WhatsApp message, account ID or operator-provided free text directly.
function fingerprint(raw) {
  const { version, sha256, pdq, quality, width, height } = raw || {};
  if (version !== IMAGE_VERSION || typeof sha256 !== 'string' || !HEX256.test(sha256) ||
      /^0+$/.test(sha256) || typeof pdq !== 'string' || !HEX256.test(pdq) ||
      !Number.isInteger(quality) || quality < 0 || quality > 100 ||
      ![width, height].every(n => Number.isInteger(n) && n >= 160 && n <= 4096)) {
    throw new Error('Invalid local fingerprint');
  }
  return { version, sha256, pdq, quality, width, height };
}

function saveCandidate(root, owner, label, image) {
  const partition = crypto.createHash('sha256').update(`image-inbox-v1:${owner}`).digest('hex');
  const dir = path.join(root, partition);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077))) {
    throw new Error('Private inbox required');
  }
  const file = path.join(dir, `${image.sha256}.candidate.json`);
  if (fs.existsSync(file)) return '本機已有呢張圖嘅候選記錄，冇改動，亦冇上傳。';
  if (fs.readdirSync(dir).length >= 1000) return '本機候選箱已滿，請先處理舊記錄。';
  const tmp = path.join(dir, `.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ label, image })}\n`, { mode: 0o600, flag: 'wx', flush: true });
    // Link only if absent. A second label or replay cannot overwrite a review.
    fs.linkSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return '已喺本機保存候選圖片指紋，未上傳，亦冇改動任何封鎖設定。';
}

/**
 * Called only after the self-chat check. A caption or a forwarded instruction
 * must never count as consent, even when the target is an eligible image.
 * @param {any} msg
 * @param {any} deps
 * @param {string} owner
 * @param {string} chatId
 * @param {string|null} quotedId
 * @param {string} body
 */
async function collectReply(msg, deps, owner, chatId, quotedId, body) {
  const env = deps.env || process.env;
  const label = COMMANDS.get(body);
  if (!label || env.IMAGE_HASH_COLLECT !== '1' || msg.type !== 'chat' ||
      msg.fromMe !== true || msg.isForwarded === true || msg.canCollectImage !== true) return false;
  const { transport, pacer } = deps;
  const current = () => (!deps.isCurrent || deps.isCurrent()) && transport.getSelfWid() === owner;
  let reply = '請先將圖片傳到自己呢個對話，再喺十分鐘內引用張圖回覆指令。';
  if (quotedId && current()) {
    try {
      if (!path.isAbsolute(env.IMAGE_HASH_INBOX || '') || !transport.hashImage) {
        reply = '未設定本機圖片指紋收集，請檢查候選箱同橋接程式。';
      } else {
        const image = fingerprint(await transport.hashImage(quotedId, chatId, 'collect'));
        if (!current()) return true;
        reply = image.quality < 50
          ? '張圖特徵唔夠清晰，冇保存或上傳。'
          : saveCandidate(env.IMAGE_HASH_INBOX, owner, label, image);
      }
    } catch {
      reply = '未能收錄，冇上傳。請檢查本機設定，或重新傳送合資格圖片再試。';
    }
  }
  if (current()) {
    await pacer.exclusive(async () => {
      if (current()) await sendBotText(transport, owner, reply);
    });
  }
  return true;
}

module.exports = { IMAGE_VERSION, fingerprint, collectReply };
