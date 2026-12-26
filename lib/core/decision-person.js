// @ts-check
'use strict';

const { extractDigits, isLidId } = require('./lid');

// WhatsApp display names are sender-controlled. Keep each one on a single
// short line, leaving room for the number even when two names look alike.
function personName(record) {
  const name = record.listName || record.pushName || record.displayName || '';
  const clean = String(name).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return Array.from(clean).slice(0, 40).join('') || '（無名）';
}

function personDigits(record) {
  const number = record.digits || record.formattedNumber;
  if (isLidId(number)) return '';
  if (number) {
    const digits = extractDigits(number);
    if (isLidId(record.chatId) && digits === extractDigits(record.chatId)) return '';
    return digits;
  }
  return /^(\d+)@(?:c\.us|s\.whatsapp\.net)$/.exec(record.chatId)?.[1] || '';
}

function personLabel(record) {
  return `${personName(record)} · ${personDigits(record) || '搵唔到號碼'}`;
}

function reviewPerson(record) {
  const name = personName(record);
  const internalId = isLidId(record.chatId) && name === record.chatId.split('@')[0];
  const hasName = name !== '（無名）' && name !== record.chatId && !name.endsWith('@lid') && !internalId;
  const digits = personDigits(record);
  if (!hasName) return digits;
  return `${name} · ${digits || '搵唔到號碼'}`;
}

module.exports = { personName, personDigits, personLabel, reviewPerson };
