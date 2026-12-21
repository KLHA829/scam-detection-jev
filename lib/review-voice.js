'use strict';

const log = require('./log');
const { maskMessagesForLlm } = require('./context-llm');
const { extractUrlCandidates } = require('./url-extract');

function normalizedWords(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function speechParts(text) {
  return String(text || '').normalize('NFKC').split(/[。!?\r\n]+/).flatMap((sentence) => {
    const clauses = sentence.split(/[,、:;]+/);
    const parts = clauses.length === 1 ? [] : clauses.map(normalizedWords).filter(meaningfulOverlap);
    return [normalizedWords(sentence), ...parts].filter(Boolean);
  });
}

function meaningfulOverlap(text) {
  return [...text].length >= 4;
}

function hasLongSharedFragment(a, b, minLen = 8) {
  const charsA = [...a];
  const charsB = [...b];
  if (charsA.length < minLen || charsB.length < minLen) return false;
  const seen = new Set();
  for (let i = 0; i <= charsA.length - minLen; i += 1) {
    seen.add(charsA.slice(i, i + minLen).join(''));
  }
  for (let i = 0; i <= charsB.length - minLen; i += 1) {
    if (seen.has(charsB.slice(i, i + minLen).join(''))) return true;
  }
  return false;
}

async function privateGuideText(guide, result, maskClient) {
  const text = guide.normalize('NFKC');
  if (text.includes('(資料已遮住)') ||
      /[\p{N}@<>「」『』“”‘’"]|\p{Cf}/u.test(text) ||
      /[零〇一二三四五六七八九兩幺](?:[\s、,.-]*[零〇一二三四五六七八九兩幺]){2}/u.test(text) ||
      (text.match(/\p{Script=Latin}+/gu) || []).some((word) => !/^(?:AI|WhatsApp)$/i.test(word)) ||
      extractUrlCandidates(text).length) return null;
  const words = normalizedWords(text);
  if (!words) return null;
  if ([result.pushName, result.listName].some((name) => {
    const known = typeof name === 'string' && normalizedWords(name);
    return known && words.includes(known);
  })) return null;
  const spoken = speechParts(text);
  const copied = (result.reviewMessages || []).some((message) => {
    const whole = normalizedWords(String(message || ''));
    const parts = speechParts(message);
    return [whole, ...parts].some((part) => meaningfulOverlap(part) && words.includes(part)) ||
      parts.some((part) => spoken.some((line) => part.includes(line))) ||
      hasLongSharedFragment(words, whole);
  });
  if (copied) return null;

  // Skip instead of reading a partially removed guide: its meaning may have changed.
  const [masked] = maskMessagesForLlm([guide], await maskClient.maskMessages([guide]));
  return masked === guide ? guide : null;
}

async function sendReviewVoice({ guide, result, maskClient, ttsClient, sendVoiceNote, current, signal }) {
  let stage = 'privacy check';
  try {
    if (signal.aborted || !current()) return;
    const text = await privateGuideText(guide, result, maskClient);
    if (!text || signal.aborted || !current()) return;
    stage = 'synthesis';
    const wav = await ttsClient.synthesize(text, signal);
    if (signal.aborted || !current()) return;
    stage = 'upload';
    await sendVoiceNote(wav, signal);
  } catch {
    log.warn('guided voice note failed', { stage });
  }
}

module.exports = { sendReviewVoice };
