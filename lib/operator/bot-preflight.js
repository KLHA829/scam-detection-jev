'use strict';

const { createLlmReviewConfig, resolveChatCompletionsUrl } = require('../pipeline/llm-review');

class StartupPreflightError extends Error {
  /**
   * @param {string} code
   * @param {string} zh
   * @param {string} en
   * @param {unknown} [cause]
   */
  constructor(code, zh, en, cause) {
    super(`[ERROR] ${zh}\n${en}`);
    this.name = 'StartupPreflightError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function isMaskAuthError(err, detail) {
  return Boolean(err && err.status === 401) || /\b401\b|unauthori[sz]ed/i.test(detail);
}

/**
 * Fail fast before WhatsApp connects: the mask worker must be loaded and accept
 * the configured key, and review needs a real endpoint when enabled.
 * @param {{env?: NodeJS.ProcessEnv, maskClient?: any, llmReview?: any}} [options]
 */
async function runStartupPreflight({ env = process.env, maskClient, llmReview } = {}) {
  if (!maskClient || typeof maskClient.health !== 'function') {
    throw new StartupPreflightError(
      'mask_health_unavailable',
      '本機遮罩服務缺少健康檢查（health()），所以助手唔會啟動。請設定 JEVLIKE_BASE_URL 指向 python jevlike_serve.py。',
      'Local PII mask worker health check is unavailable, so the bot will not start. Set JEVLIKE_BASE_URL to python jevlike_serve.py.',
    );
  }
  let health;
  try {
    health = await maskClient.health();
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    if (isMaskAuthError(err, detail)) {
      throw new StartupPreflightError(
        'mask_auth_failed',
        `本機遮罩服務驗證失敗（401）：JEVLIKE_API_KEY 可能同 worker 唔一致。請檢查 JEVLIKE_API_KEY 同 JEVLIKE_BASE_URL：${detail}`,
        `Local PII mask worker authentication failed (401); JEVLIKE_API_KEY likely does not match the worker. Check JEVLIKE_API_KEY and JEVLIKE_BASE_URL: ${detail}`,
        err,
      );
    }
    throw new StartupPreflightError(
      'mask_not_ready',
      `本機遮罩服務未準備好（GET /health 未回報 ok=true 同 pii_mask=true）：${detail}\n請先啟動 python jevlike_serve.py 並檢查 JEVLIKE_BASE_URL。`,
      `Local PII mask worker is not ready (GET /health did not report ok=true and pii_mask=true): ${detail}\nStart python jevlike_serve.py and check JEVLIKE_BASE_URL.`,
      err,
    );
  }
  if (!health || health.ok !== true || health.pii_mask !== true) {
    throw new StartupPreflightError(
      'mask_not_ready',
      '本機遮罩服務未準備好（GET /health 未回報 ok=true 同 pii_mask=true）。請先啟動 python jevlike_serve.py 並載入遮罩模型。',
      'Local PII mask worker is not ready (GET /health did not report ok=true and pii_mask=true). Start python jevlike_serve.py and load the PII mask model.',
    );
  }
  if (typeof maskClient.maskMessages !== 'function') {
    throw new StartupPreflightError(
      'mask_unavailable',
      '本機遮罩客戶端缺少 maskMessages()，所以助手唔會啟動。',
      'Local PII mask client has no maskMessages(), so the bot will not start.',
    );
  }
  try {
    const smoke = await maskClient.maskMessages(['ok']);
    if (!smoke || !Array.isArray(smoke.messages)) {
      throw new Error('incomplete mask');
    }
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    if (isMaskAuthError(err, detail)) {
      throw new StartupPreflightError(
        'mask_auth_failed',
        `本機遮罩服務驗證失敗（401）：JEVLIKE_API_KEY 可能同 worker 唔一致。請設定同 worker 一樣嘅 JEVLIKE_API_KEY：${detail}`,
        `Local PII mask worker authentication failed (401); JEVLIKE_API_KEY likely does not match the worker. Set the same JEVLIKE_API_KEY as the worker: ${detail}`,
        err,
      );
    }
    throw new StartupPreflightError(
      'mask_smoke_failed',
      `本機遮罩服務快速驗證失敗，未能遮罩測試訊息：${detail}\n請檢查 JEVLIKE_BASE_URL、JEVLIKE_API_KEY 同 worker 日誌。`,
      `Local PII mask worker smoke check failed while masking a test message: ${detail}\nCheck JEVLIKE_BASE_URL, JEVLIKE_API_KEY and the worker log.`,
      err,
    );
  }

  const config = llmReview || createLlmReviewConfig(env);
  let llmUrl = '';
  if (config.enabled) {
    llmUrl = resolveChatCompletionsUrl(config.apiUrl);
    if (!llmUrl) {
      throw new StartupPreflightError(
        'llm_url_missing',
        '已開啟 AI 檢查（LLM_REVIEW_ENABLED），但未設定有效嘅 LLM_REVIEW_API_URL、OPENAI_BASE_URL 或 OPENAI_API_BASE。請設定 HTTP(S) 端點，或設 LLM_REVIEW_ENABLED=false。',
        'LLM review is enabled (LLM_REVIEW_ENABLED) but LLM_REVIEW_API_URL / OPENAI_BASE_URL / OPENAI_API_BASE is not configured. Set a valid HTTP(S) endpoint or set LLM_REVIEW_ENABLED=false.',
      );
    }
  }
  return { health, llmUrl: llmUrl || null };
}

module.exports = {
  StartupPreflightError,
  isMaskAuthError,
  runStartupPreflight,
};
