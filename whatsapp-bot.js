'use strict';

require('dotenv').config();

const log = require('./lib/core/log');
const { createWhatsAppTransport } = require('./lib/clients/whatsmeow');
const { createMaskClient } = require('./lib/clients/jevlike-client');
const { createCaregiverAlert } = require('./lib/clients/caregiver-alert');
const { createLlmReviewConfig } = require('./lib/pipeline/llm-review');
const {
  contextLlmEnabled,
  contextLlmMessageLimit,
  createRecentContext,
} = require('./lib/pipeline/context-llm');
const { receiptContextTurnsFromEnv } = require('./lib/pipeline/review-guide');
const { createActionPacer } = require('./lib/core/action-pacer');
const { defaultBotStateDbPath, openStateDb } = require('./lib/store/db');
const { migrateLegacyStateFiles } = require('./lib/store/migrate-legacy');
const { createOperatorState } = require('./lib/store/operator-mode');
const { createReviewQueue } = require('./lib/store/review-queue');
const { createLlmReviewCooldownStore } = require('./lib/store/llm-review-cooldown');
const { createBotContactNames } = require('./lib/store/bot-contact-names');
const { createUserRestoredChats } = require('./lib/store/user-restored-chats');
const {
  loadMaliciousHosts,
  startMaliciousHostsWatcher,
  stopMaliciousHostsWatcher,
} = require('./lib/store/malicious-hosts');
const {
  DEFAULT_INBOUND_MAX_CONCURRENCY,
  resolveInboundMaxConcurrency,
  createConcurrencyLimiter,
} = require('./lib/operator/bot-concurrency');
const {
  StartupPreflightError,
  runStartupPreflight,
} = require('./lib/operator/bot-preflight');
const { createGracefulShutdown } = require('./lib/operator/bot-shutdown');
const { attachHandlers } = require('./lib/operator/bot-session');
const { handleWaMessage } = require('./lib/operator/bot-message-handler');

/** @typedef {import('./lib/operator/flow-types').BotTransport} BotTransport */

async function main(options = {}) {
  const env = options.env || process.env;
  const inboundMaxConcurrency = resolveInboundMaxConcurrency(env);
  const maskClient = options.maskClient || createMaskClient(env);
  const llmReview = options.llmReview || createLlmReviewConfig(env);
  const preflight = options.preflight || runStartupPreflight;
  await preflight({ env, maskClient, llmReview });
  const contextOn = contextLlmEnabled(env);
  const pacer = createActionPacer({ env });
  const contextMessages = contextLlmMessageLimit(env);
  const caregiverAlert = options.caregiverAlert || createCaregiverAlert({ env });
  const onCorrupt = (reason) => {
    try {
      void Promise.resolve(caregiverAlert.notify?.('state_corrupt', reason)).catch(() => {});
    } catch { /* alert delivery failures must not break storage */ }
  };
  const stateDb = options.stateDb || openStateDb(
    options.stateDbPath || defaultBotStateDbPath(env),
    { env, onCorrupt },
  );

  /** @type {{ stop?: () => void } | null} */
  let cleanup = null;
  let removeSignalListeners = () => {};
  const stopWatcher = options.stopWatcher || stopMaliciousHostsWatcher;
  try {
    migrateLegacyStateFiles(stateDb, { env, onCorrupt });
    const recentContext = createRecentContext({
      limit: contextMessages,
      receiptLimit: receiptContextTurnsFromEnv(env),
      stateDb,
      env,
      onCorrupt,
    });
    const operator = createOperatorState({ env, stateDb, onCorrupt });
    const reviewQueue = createReviewQueue({ env, stateDb, onCorrupt });
    const llmCooldownStore = createLlmReviewCooldownStore({
      stateDb,
      env,
      onCorrupt,
    });
    const botContactNames = createBotContactNames({
      stateDb,
      onCorrupt,
    });
    const userRestoredChats = createUserRestoredChats({
      stateDb,
      onCorrupt,
    });
    const transport = options.transport || createWhatsAppTransport({ env, stateDb });

    try {
      const hosts = loadMaliciousHosts();
      startMaliciousHostsWatcher({
        onReload: (reloaded) => {
          log.info('malicious hosts reloaded', { count: reloaded.length });
        },
        onError: (err) => {
          log.warn('malicious hosts reload failed; keeping previous list', {
            error: err.message,
          });
        },
      });
      log.info('malicious hosts loaded', { count: hosts.length });
    } catch (err) {
      log.error('malicious hosts load failed', { error: err.message });
      process.exit(1);
    }

    log.info('starting WhatsApp scam-risk bot (mask + LLM primary, malicious-host block)', {
      waTransport: transport.name,
      maskWorker: maskClient.baseURL,
      waActionGapMs: pacer.gapMs,
      inboundMaxConcurrency,
      llmReviewEnabled: Boolean(llmReview.enabled),
      llmReviewModel: llmReview.enabled ? llmReview.model : null,
      contextLlmEnabled: contextOn,
      contextLlmMessages: contextOn ? contextMessages : 0,
      operatorMode: operator.mode(),
      operatorPaused: Boolean(operator.paused?.()),
      operatorSetup: operator.needsSetup(),
      caregiverWebhook: caregiverAlert.config.webhookEnabled,
      heartbeat: caregiverAlert.config.heartbeatEnabled,
    });

    cleanup = attachHandlers(transport, {
      env,
      maskClient,
      llmReview,
      pacer,
      recentContext,
      operator,
      reviewQueue,
      llmCooldownStore,
      botContactNames,
      userRestoredChats,
      caregiverAlert,
      stateDb,
    });

    const shouldInstallHandlers =
      options.installSignalHandlers ?? (options.signalTarget ? true : require.main === module);
    const signalTarget = shouldInstallHandlers ? (options.signalTarget || process) : null;
    if (signalTarget) {
      const defaultOnExit = signalTarget === process ? (code) => process.exit(code) : undefined;
      const exitHandler = options.onExit || defaultOnExit;
      const shutdown = createGracefulShutdown({
        transport,
        cleanup,
        stopWatcher,
        stateDb,
        env,
        timeoutMs: options.shutdownTimeoutMs,
        onExit: (code) => {
          removeSignalListeners();
          if (typeof exitHandler === 'function') exitHandler(code);
        },
      });
      const onTerm = () => {
        void shutdown('SIGTERM');
      };
      const onInt = () => {
        void shutdown('SIGINT');
      };
      removeSignalListeners = () => {
        const off = typeof signalTarget.off === 'function'
          ? signalTarget.off.bind(signalTarget)
          : typeof signalTarget.removeListener === 'function'
            ? signalTarget.removeListener.bind(signalTarget)
            : null;
        if (!off) return;
        off('SIGTERM', onTerm);
        off('SIGINT', onInt);
      };
      signalTarget.on('SIGTERM', onTerm);
      signalTarget.on('SIGINT', onInt);
    }

    await transport.initialize();
  } catch (err) {
    removeSignalListeners();
    try {
      cleanup?.stop?.();
    } catch (cleanupErr) {
      log.warn('startup cleanup failed', {
        error: cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr),
      });
    }
    try {
      stopWatcher?.();
    } catch (watcherErr) {
      log.warn('startup watcher cleanup failed', {
        error: watcherErr && watcherErr.message ? watcherErr.message : String(watcherErr),
      });
    }
    try {
      stateDb?.close?.();
    } catch (closeErr) {
      log.warn('state database close failed', {
        error: closeErr && closeErr.message ? closeErr.message : String(closeErr),
      });
    }
    throw err;
  }
}

module.exports = {
  createMaskClient,
  createWhatsAppTransport,
  createGracefulShutdown,
  StartupPreflightError,
  runStartupPreflight,
  handleWaMessage,
  attachHandlers,
  main,
  resolveInboundMaxConcurrency,
  createConcurrencyLimiter,
  DEFAULT_INBOUND_MAX_CONCURRENCY,
};

if (require.main === module) {
  main().catch((err) => {
    if (err && (err.name === 'StartupPreflightError' || /^\[ERROR\]/.test(String(err.message || '')))) {
      console.error(err.message);
    } else {
      log.error('fatal', { error: err.message });
    }
    process.exit(1);
  });
}
