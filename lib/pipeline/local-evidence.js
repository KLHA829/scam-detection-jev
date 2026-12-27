// @ts-check
'use strict';

/**
 * V12.1 Local Evidence Adapter for trusted `<device_verified_facts>` prompt notes.
 *
 * Extracts strictly neutral, locally verifiable facts (contact status, prior history,
 * forwarded flag, payee account comparison against trusted local stores, and intra-chat
 * account switches) without ever emitting raw phone numbers, accounts, names, or URLs.
 * Every store lookup fails closed (omits the fact rather than guessing or throwing).
 */

const { appendDeviceFacts } = require('./llm-review');

const ACCOUNT_TOKEN_RE = /(?<![A-Za-z0-9])(?:[0-9]{3}[- ]?[0-9]{6}[- ]?[0-9]{3}|[0-9]{9,18})(?![A-Za-z0-9])/g;
const MASKED_ACCOUNT_TAG_RE = /<ACCOUNT_\d+>/g;

/**
 * Normalize an account-like string to 9..18 digits for in-memory comparison only.
 * Never include the returned digits in any prompt or log.
 * @param {unknown} raw
 * @returns {string | null}
 */
function canonicalAccountDigits(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  return digits.length >= 9 && digits.length <= 18 ? digits : null;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function extractAccountsFromText(text) {
  const found = new Set();
  const str = String(text || '').normalize('NFKC');
  for (const m of str.matchAll(ACCOUNT_TOKEN_RE)) {
    const canon = canonicalAccountDigits(m[0]);
    if (canon) found.add(canon);
  }
  return [...found];
}

/**
 * Build neutral device-verified fact sentences for `<device_verified_facts>`.
 *
 * @param {Object} params
 * @param {string | null | undefined} [params.chatId]
 * @param {Array<{ body?: string, fromMe?: boolean }>} [params.turns]
 * @param {string | null | undefined} [params.maskedTranscript]
 * @param {boolean | null | undefined} [params.savedContact]
 * @param {boolean | null | undefined} [params.firstContact]
 * @param {boolean | null | undefined} [params.isForwarded]
 * @param {import('../core/types').LocalEvidenceStores | null | undefined} [params.stores]
 * @returns {string[]}
 */
function buildLocalEvidenceFacts({
  chatId,
  turns = [],
  maskedTranscript = '',
  savedContact,
  firstContact,
  isForwarded,
  stores,
} = {}) {
  /** @type {string[]} */
  const facts = [];

  if (savedContact === true) {
    facts.push('Checked on this device: the sender is a saved contact.');
  } else if (savedContact === false) {
    facts.push('Checked on this device: the sender is an unsaved contact.');
  }

  /** @type {boolean | null} */
  let hasPriorHistory = null;
  if (chatId && stores && typeof stores.hasPriorHistory === 'function') {
    try {
      const res = stores.hasPriorHistory(chatId);
      if (typeof res === 'boolean') hasPriorHistory = res;
    } catch {
      hasPriorHistory = null;
    }
  } else if (typeof firstContact === 'boolean') {
    hasPriorHistory = !firstContact;
  }

  if (hasPriorHistory === false) {
    facts.push('Checked on this device: there is no prior chat history with this sender on this device.');
  } else if (hasPriorHistory === true) {
    facts.push('Checked on this device: this device has prior chat history with this sender.');
  }

  if (isForwarded === true) {
    facts.push('Checked on this device: the latest inbound message is marked as forwarded.');
  }

  // In-memory account comparison against optional trusted local verified-payee store.
  const inboundBodies = Array.isArray(turns)
    ? turns.filter((t) => t && !t.fromMe).map((t) => String(t.body || ''))
    : [];
  const mentionedAccounts = new Set();
  for (const body of inboundBodies) {
    for (const acc of extractAccountsFromText(body)) mentionedAccounts.add(acc);
  }

  if (mentionedAccounts.size > 0 && chatId && stores && typeof stores.getVerifiedPayeeAccounts === 'function') {
    try {
      const list = stores.getVerifiedPayeeAccounts(chatId);
      if (Array.isArray(list)) {
        const verified = new Set(list.map(canonicalAccountDigits).filter(Boolean));
        if (verified.size === 0) {
          facts.push('Checked on this device: no previously verified payee account is on file for this chat.');
        } else {
          const allVerified = [...mentionedAccounts].every((acc) => verified.has(acc));
          if (allVerified) {
            facts.push('Checked on this device: the payment account mentioned matches a previously verified payee account for this chat.');
          } else {
            facts.push('Checked on this device: the payment account mentioned differs from the previously verified payee account for this chat.');
          }
        }
      }
    } catch {
      // Fail closed: omit fact on store error.
    }
  }

  if (mentionedAccounts.size > 0 && chatId && stores && typeof stores.getVerificationStatus === 'function') {
    try {
      const status = stores.getVerificationStatus(chatId);
      if (status === 'CONFIRMED') {
        facts.push('Checked on this device: independent payee verification is recorded as confirmed.');
      } else if (status === 'DENIED') {
        facts.push('Checked on this device: independent payee verification is recorded as denied.');
      } else if (status === 'NOT_COMPLETED') {
        facts.push('Checked on this device: independent payee verification has not been completed.');
      }
    } catch {
      // Fail closed: omit fact on store error.
    }
  }

  // Detect multiple distinct masked payment account tokens within the same transcript.
  const accountTokens = new Set(String(maskedTranscript || '').match(MASKED_ACCOUNT_TAG_RE) || []);
  if (accountTokens.size >= 2) {
    facts.push('Checked on this device: more than one distinct payment account token appears in this conversation.');
  }

  return facts;
}

/**
 * Append neutral device-verified facts to the system prompt inside `<device_verified_facts>`.
 * @param {string} systemPrompt
 * @param {string[] | null | undefined} facts
 * @returns {string}
 */
function withLocalEvidenceNotes(systemPrompt, facts) {
  if (!Array.isArray(facts) || !facts.length) return systemPrompt;
  return appendDeviceFacts(systemPrompt, facts);
}

module.exports = {
  buildLocalEvidenceFacts,
  canonicalAccountDigits,
  extractAccountsFromText,
  withLocalEvidenceNotes,
};
