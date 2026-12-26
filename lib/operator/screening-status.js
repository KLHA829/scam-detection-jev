// @ts-check
'use strict';

const { createLlmReviewConfig, resolveChatCompletionsUrl, llmMeetsMinConfidence } = require('../pipeline/llm-review');
const { contextLlmEnabled } = require('../pipeline/context-llm');
const { messageIdOf } = require('./self-chat');
const log = require('../core/log');
const { sendBotText } = require('../core/bot-message');

const UNVERIFIED = '暫時未有成功檢查嘅紀錄。';
const CHECK_LATER = '收到私人訊息之後，再撳「睇檢查狀態」。';
const CHECK_FIRST = '冇提醒唔代表安全。有人叫你轉錢，先打畀屋企人問吓。';
const ASK_FOR_HELP = '請畀幫你裝嘅人睇吓呢段訊息。';
const DISABLED = '檢查訊息嘅功能關咗。';
const UNCONFIGURED = '仲未設定好，依家檢查唔到訊息。';
const UNAVAILABLE = '暫時檢查唔到訊息。';
const AUTO_PAUSED_LINE = '已暫停自動處理：唔會封鎖、收埋對話或者改聯絡人名。打「恢復」或者喺選單揀「恢復自動處理」就會開返。';
const clock = new Intl.DateTimeFormat('zh-HK', {
  timeZone: 'Asia/Hong_Kong', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

/** @param {number} at */
function time(at) {
  return clock.format(at);
}

/** @typedef {Pick<import('./flow-types').BotDeps, 'env'|'llmReview'|'contextLlm'|'maskClient'|'operator'|'pacer'>} ScreeningDeps */

/** @param {ScreeningDeps} options */
function configurationIssue({ env = process.env, maskClient, llmReview, contextLlm }) {
  const config = createLlmReviewConfig(env);
  if (!(llmReview?.enabled ?? config.enabled)) return DISABLED;
  const context = contextLlm?.enabled ?? contextLlmEnabled(env);
  const url = (context ? contextLlm?.apiUrl : null) ?? llmReview?.apiUrl ?? config.apiUrl;
  if (!resolveChatCompletionsUrl(url)) return UNCONFIGURED;
  if (typeof maskClient?.maskMessages !== 'function') return UNCONFIGURED;
  if (maskClient.baseURL && (!/^https?:\/\//i.test(maskClient.baseURL) || !URL.canParse(maskClient.baseURL))) {
    return UNCONFIGURED;
  }
  return null;
}

/**
 * Only actual inbound reviews count. A working self-chat, cached preference or
 * successful explanation says nothing about the next scam check.
 * @param {import('./handlers').OperatorTransport} transport
 * @param {ScreeningDeps} deps
 */
function createScreeningStatus(transport, deps) {
  const initialIssue = configurationIssue(deps);
  /** @param {string|null} owner */
  function fresh(owner) {
    return {
      owner,
      issue: initialIssue,
      failures: 0,
      recoveries: 0,
      inconclusive: false,
      missedAt: /** @type {number|null} */ (null),
      lastSuccess: /** @type {number|null} */ (null),
      stalledSince: /** @type {number|null} */ (null),
      gap: '',
      gapUnhealthy: false,
      gapSeq: 0,
      reviewStep: '',
      pending: /** @type {Map<string, {text: string, gapAt: number|null, sending: boolean, acknowledge?: () => void}>} */ (new Map()),
    };
  }

  let state = fresh(null);
  let connected = false;
  /** @type {NodeJS.Timeout|undefined} */
  let retry;

  function pendingGapAt() {
    return state.pending.get('screening')?.gapAt ?? null;
  }

  function describe({ mode = '', nextStep = '' } = {}) {
    if (!connected || !state.owner || transport.getSelfWid() !== state.owner) {
      return `仲未連到 WhatsApp。\n${ASK_FOR_HELP}`;
    }
    const lines = [];
    if (state.issue) lines.push(state.issue);
    const gapAt = state.missedAt ?? pendingGapAt();
    if (gapAt != null) lines.push(`由 ${time(gapAt)}（香港時間）起有訊息未查到。`);
    if (state.inconclusive && !state.issue) lines.push('上一次睇唔出係咪騙案。');
    if (state.lastSuccess != null) lines.push(`上次成功檢查：${time(state.lastSuccess)}（香港時間）。`);
    const unverified = !lines.length;
    if (unverified) lines.push(UNVERIFIED);
    if (state.gap) lines.push(state.gap);
    if (mode) lines.push(mode);
    if (state.issue) lines.push(ASK_FOR_HELP);
    else lines.push(nextStep || state.reviewStep || (unverified ? CHECK_LATER : CHECK_FIRST));
    return lines.join('\n');
  }

  function report() {
    const saved = deps.operator.snapshot();
    if (saved.transientError) {
      const mode = saved.paused
        ? `暫時睇唔到你揀咗邊樣。\n${AUTO_PAUSED_LINE}`
        : '暫時睇唔到你揀咗邊樣。';
      return describe({ mode, nextStep: ASK_FOR_HELP });
    }
    if (saved.needsSetup) {
      return describe({
        mode: saved.paused ? `仲未揀處理方式。\n${AUTO_PAUSED_LINE}` : '仲未揀處理方式。',
        nextStep: '請撳上面問卷揀一個。',
      });
    }
    const mode = `處理方式：${saved.mode === 'guided' ? '每次問我先' : '幫我自動處理'}。`;
    return describe({ mode: saved.paused ? `${mode}\n${AUTO_PAUSED_LINE}` : mode });
  }

  function healthy() {
    return Boolean(
      connected &&
      state.owner &&
      transport.getSelfWid() === state.owner &&
      !state.issue &&
      state.missedAt == null &&
      pendingGapAt() == null &&
      !state.gapUnhealthy &&
      state.stalledSince == null,
    );
  }

  /**
   * @param {string} text
   * @param {string} [topic]
   * @param {(() => void)|undefined} [acknowledge]
   * @param {number|null} [gapAt]
   */
  function queue(text, topic = 'screening', acknowledge = undefined, gapAt = null) {
    clearTimeout(retry);
    retry = undefined;
    state.pending.set(topic, { text, gapAt, sending: false, acknowledge });
  }

  // Stream gaps and failed checks are independent. Keep only the newest notice
  // for each, and recheck ownership after waiting in the WhatsApp write queue.
  async function flush() {
    const { owner, pending } = state;
    if (!connected || !owner || retry) return;
    for (const [topic, notice] of pending) {
      if (notice.sending) continue;
      notice.sending = true;
      try {
        await deps.pacer.exclusive(async () => {
          if (!connected || state.pending.get(topic) !== notice || transport.getSelfWid() !== owner) return;
          const sent = await sendBotText(transport, owner, notice.text);
          if (!messageIdOf(sent)) throw new Error('missing message ID');
          if (state.pending.get(topic) !== notice) return;
          pending.delete(topic);
          notice.acknowledge?.();
          if (topic === 'stream') state.stalledSince = null;
        });
      } catch {
        if (connected && state.pending.get(topic) === notice && !retry) {
          log.warn('screening status notice failed; retrying');
          retry = setTimeout(() => {
            retry = undefined;
            void flush();
          }, 30000);
          retry.unref?.();
        }
        return;
      } finally {
        notice.sending = false;
      }
    }
  }

  // A successful new check cannot account for an older missing message.
  /** @param {{ since?: number|null, until?: number|null, notified?: boolean, acknowledge?: () => void }} info */
  function replayGap({ since, until, notified, acknowledge }) {
    if (!state.owner || transport.getSelfWid() !== state.owner) return;
    const known = since != null && until != null && since < until;
    state.gap = known
      ? `${time(since)} 至 ${time(until)}（香港時間）嘅訊息可能漏咗檢查。`
      : '有啲訊息可能漏咗檢查。';
    state.gapUnhealthy = true;
    state.gapSeq++;
    state.reviewStep = known ? '請睇返嗰陣收到嘅訊息。' : '請睇返最近收到嘅訊息。';
    if (!notified) {
      const text = `${state.gap}\n${state.reviewStep}`;
      const current = state.pending.get('replay');
      if (current?.text === text) {
        if (acknowledge) current.acknowledge = acknowledge;
        return;
      }
      queue(text, 'replay', acknowledge);
      void flush();
    }
  }

  /** @param {string|null} owner */
  function ready(owner) {
    connected = Boolean(owner);
    clearTimeout(retry);
    retry = undefined;
    if (state.owner !== owner) {
      state = fresh(owner);
      // First-run setup already includes this information.
      if (owner && initialIssue && deps.operator && !deps.operator.needsSetup?.()) queue(describe());
    }
    if (state.stalledSince != null && !state.pending.has('stream')) {
      queue(`頭先斷咗線，依家連返喇。\n${time(state.stalledSince)} 至 ${time(Date.now())}（香港時間）嘅訊息可能漏咗檢查。\n請睇返嗰陣收到嘅訊息。`, 'stream');
    }
    void flush();
  }

  /** @param {boolean} [logout] @param {number} [lastActivityAt] */
  function disconnect(logout = false, lastActivityAt) {
    connected = false;
    clearTimeout(retry);
    retry = undefined;
    if (logout) state = fresh(null);
    else if (state.owner) {
      if (lastActivityAt != null) state.stalledSince ??= lastActivityAt;
      if (state.stalledSince != null) state.pending.delete('stream');
    }
  }

  function beginCheck() {
    const started = state;
    const startedAt = Date.now();
    const failures = state.failures;
    const recoveries = state.recoveries;
    const gapSeq = state.gapSeq;
    return (result) => {
      if (state !== started || !state.owner || result?.ignored || result?.stale) return;
      const { llmTrigger, llmReview, redacted } = result || {};
      const skipped = llmTrigger?.skipped;
      if (!llmTrigger?.trigger && !['disabled', 'mask_unavailable', 'mask_failed'].includes(skipped)) return;
      if (skipped || !llmReview?.ok || !redacted || llmReview.confidence == null) {
        // Ignore a late failure from a check that started before a recovery.
        if (state.recoveries !== recoveries) return;
        const firstFailure = !state.issue;
        state.failures++;
        state.inconclusive = false;
        const earliestGap = state.missedAt ?? pendingGapAt() ?? startedAt;
        state.missedAt = Math.min(startedAt, earliestGap);
        state.issue = initialIssue || UNAVAILABLE;
        if (firstFailure) queue(describe(), 'screening', undefined, state.missedAt);
        return;
      }

      // An inconclusive verdict or a check already under way at failure time
      // cannot prove the failed service has recovered.
      if (initialIssue || state.failures !== failures) return;
      state.inconclusive = llmReview.label === 'unknown' || !llmMeetsMinConfidence(llmReview, deps.env);
      if (state.inconclusive) return;
      state.lastSuccess = Date.now();
      if (state.gapSeq === gapSeq) state.gapUnhealthy = false;
      const gapAt = state.missedAt != null
        ? Math.min(state.missedAt, pendingGapAt() ?? state.missedAt)
        : null;
      if (gapAt != null) {
        state.recoveries++;
        queue(
          `依家又可以檢查訊息喇。\n${time(gapAt)} 至 ${time(state.lastSuccess)}（香港時間）有訊息未查到。\n請睇返嗰陣收到嘅訊息。`,
          'screening',
          undefined,
          gapAt,
        );
      }
      state.issue = null;
      state.missedAt = null;
    };
  }

  return { ready, disconnect, replayGap, describe, report, healthy, beginCheck, flush };
}

module.exports = { createScreeningStatus, UNVERIFIED, AUTO_PAUSED_LINE };
