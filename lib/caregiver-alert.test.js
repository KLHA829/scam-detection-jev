'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  EVENTS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  parseAlertUrl,
  safeDetail,
  createCaregiverAlert,
} = require('./clients/caregiver-alert');

const noLog = { warn() {}, info() {}, error() {}, ok() {}, scan() {} };

function fakeFetch(res = { ok: true, status: 200 }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return res;
  };
  return { calls, fetchImpl };
}

describe('caregiver alert webhook', () => {
  it('accepts HTTPS or loopback HTTP and rejects other endpoints', () => {
    assert.equal(parseAlertUrl('https://alerts.example/hook'), 'https://alerts.example/hook');
    assert.equal(parseAlertUrl('http://127.0.0.1:9000/alert'), 'http://127.0.0.1:9000/alert');
    assert.equal(parseAlertUrl('http://localhost:9000/alert'), 'http://localhost:9000/alert');
    assert.equal(parseAlertUrl('http://[::1]:9000/alert'), 'http://[::1]:9000/alert');
    assert.equal(parseAlertUrl('http://alerts.example/hook'), '');
    assert.equal(parseAlertUrl('ftp://alerts.example/hook'), '');
    assert.equal(parseAlertUrl('not a url'), '');
    assert.equal(parseAlertUrl(''), '');
  });

  it('sends strictly { event, timestamp, detail } with zero PII for every critical event', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const now = Date.parse('2026-12-23T04:05:06.000Z');
    const alert = createCaregiverAlert({
      env: { CAREGIVER_ALERT_WEBHOOK_URL: 'https://alerts.example/hook' },
      fetchImpl,
      now: () => now,
      logImpl: noLog,
    });
    const pii = 'chat 85291234567 Alice secret message';
    for (const event of EVENTS) {
      const sent = await alert.notify(event, pii);
      assert.equal(sent, true, event);
    }
    assert.equal(calls.length, EVENTS.length);
    for (const [idx, event] of EVENTS.entries()) {
      const { url, init } = calls[idx];
      assert.equal(url, 'https://alerts.example/hook');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['content-type'], 'application/json');
      const payload = JSON.parse(init.body);
      assert.deepEqual(Object.keys(payload).sort(), ['detail', 'event', 'timestamp']);
      assert.equal(payload.event, event);
      assert.equal(payload.timestamp, '2026-12-23T04:05:06.000Z');
      assert.equal(typeof payload.detail, 'string');
      assert.ok(payload.detail.length > 0);
      for (const leaked of ['85291234567', 'Alice', 'secret message', '@c.us']) {
        assert.equal(init.body.includes(leaked), false, `${event} leaked ${leaked}`);
      }
    }
  });

  it('keeps a safe code-like detail and falls back for arbitrary text', () => {
    assert.equal(safeDetail('llm_outage', 'llm_timeout'), 'llm_timeout');
    assert.equal(safeDetail('llm_outage', 'chat 85291234567'), 'llm_outage');
    assert.equal(safeDetail('mask_worker_down', 'mask_failed'), 'mask_failed');
    assert.equal(safeDetail('state_corrupt', 'json_corrupt'), 'json_corrupt');
    assert.equal(safeDetail('state_corrupt', 'phone_85291234567'), 'state_file_corrupt');
    assert.equal(safeDetail('llm_outage', 'Alice'), 'llm_outage');
    assert.equal(safeDetail('llm_outage', 'alice'), 'llm_outage');
    assert.equal(safeDetail('wa_logged_out', 12345), 'whatsapp_logged_out');
  });

  it('rate-limits and deduplicates per event, allowing other events and later windows', async () => {
    const { calls, fetchImpl } = fakeFetch();
    let now = 1_000_000;
    const alert = createCaregiverAlert({
      env: { CAREGIVER_ALERT_WEBHOOK_URL: 'https://alerts.example/hook' },
      fetchImpl,
      now: () => now,
      logImpl: noLog,
    });
    assert.equal(await alert.notify('wa_disconnected', 'network'), true);
    assert.equal(await alert.notify('wa_disconnected', 'network'), false);
    now += 1000;
    assert.equal(await alert.notify('wa_disconnected', 'second'), false);
    assert.equal(calls.length, 1);
    assert.equal(await alert.notify('llm_outage', 'llm_timeout'), true);
    assert.equal(calls.length, 2);
    now += DEFAULT_COOLDOWN_MS;
    assert.equal(await alert.notify('wa_disconnected', 'later'), true);
    assert.equal(calls.length, 3);
  });

  it('does not let a failed delivery consume the cooldown', async () => {
    let attempts = 0;
    let fail = true;
    let now = 2_000_000;
    const alert = createCaregiverAlert({
      env: { CAREGIVER_ALERT_WEBHOOK_URL: 'https://alerts.example/hook' },
      fetchImpl: async () => {
        attempts += 1;
        if (fail) throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
        return { ok: true, status: 200 };
      },
      now: () => now,
      logImpl: noLog,
    });
    assert.equal(await alert.notify('wa_logged_out', 'logout'), false);
    assert.equal(attempts, 1);
    assert.equal(await alert.notify('wa_logged_out', 'logout'), false);
    assert.equal(attempts, 2);
    fail = false;
    now += 1;
    assert.equal(await alert.notify('wa_logged_out', 'logout'), true);
    assert.equal(attempts, 3);
    now += 1000;
    assert.equal(await alert.notify('wa_logged_out', 'logout'), false);
    assert.equal(attempts, 3);
    now += DEFAULT_COOLDOWN_MS;
    assert.equal(await alert.notify('wa_logged_out', 'logout'), true);
    assert.equal(attempts, 4);
    assert.equal(await alert.notify('unknown_event', 'x'), false);
  });

  it('aborts a hung webhook request at timeout, logs timeout, and frees in-flight state without cooldown', async () => {
    const warnings = [];
    const logImpl = { ...noLog, warn: (message, extra) => warnings.push([message, extra]) };
    let calls = 0;
    let firstSignal;
    let now = 3_000_000;
    const alert = createCaregiverAlert({
      env: { CAREGIVER_ALERT_WEBHOOK_URL: 'https://alerts.example/hook' },
      fetchImpl: (url, init) => {
        calls += 1;
        if (calls === 1) {
          firstSignal = init.signal;
          return new Promise((resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          });
        }
        return Promise.resolve({ ok: true, status: 200 });
      },
      now: () => now,
      timeoutMs: 20,
      logImpl,
    });
    assert.equal(await alert.notify('llm_outage', 'llm_timeout'), false);
    assert.equal(calls, 1);
    assert.equal(firstSignal.aborted, true);
    assert.ok(
      warnings.some(
        ([message, extra]) => message === 'caregiver alert webhook failed' && extra.code === 'timeout',
      ),
    );
    assert.equal(await alert.notify('llm_outage', 'llm_timeout'), true);
    assert.equal(calls, 2);
    now += 1;
    assert.equal(await alert.notify('llm_outage', 'llm_timeout'), false);
    assert.equal(calls, 2);
  });

  it('releases the webhook in-flight guard even when fetchImpl ignores abort signals', async () => {
    let calls = 0;
    const alert = createCaregiverAlert({
      env: { CAREGIVER_ALERT_WEBHOOK_URL: 'https://alerts.example/hook' },
      fetchImpl: () => {
        calls += 1;
        if (calls === 1) return new Promise(() => {});
        return Promise.resolve({ ok: true, status: 200 });
      },
      timeoutMs: 15,
      logImpl: noLog,
    });
    assert.equal(await alert.notify('state_corrupt', 'json_corrupt'), false);
    assert.equal(calls, 1);
    assert.equal(await alert.notify('state_corrupt', 'json_corrupt'), true);
    assert.equal(calls, 2);
  });

  it('parses CAREGIVER_ALERT_TIMEOUT_MS with default, positive integer, and invalid fallback', () => {
    const baseEnv = { CAREGIVER_ALERT_WEBHOOK_URL: 'https://alerts.example/hook' };
    assert.equal(DEFAULT_TIMEOUT_MS, 10000);
    assert.equal(
      createCaregiverAlert({ env: baseEnv, logImpl: noLog }).config.timeoutMs,
      DEFAULT_TIMEOUT_MS,
    );
    assert.equal(
      createCaregiverAlert({
        env: { ...baseEnv, CAREGIVER_ALERT_TIMEOUT_MS: '2500' },
        logImpl: noLog,
      }).config.timeoutMs,
      2500,
    );
    for (const raw of ['', '0', '-5', '12.5', 'abc']) {
      assert.equal(
        createCaregiverAlert({
          env: { ...baseEnv, CAREGIVER_ALERT_TIMEOUT_MS: raw },
          logImpl: noLog,
        }).config.timeoutMs,
        DEFAULT_TIMEOUT_MS,
        raw,
      );
    }
    assert.equal(
      createCaregiverAlert({
        env: { ...baseEnv, CAREGIVER_ALERT_TIMEOUT_MS: '2500' },
        timeoutMs: 40,
        logImpl: noLog,
      }).config.timeoutMs,
      40,
    );
    assert.equal(
      createCaregiverAlert({ env: baseEnv, timeoutMs: 0, logImpl: noLog }).config.timeoutMs,
      DEFAULT_TIMEOUT_MS,
    );
  });

  it('stays off when unset, invalid, or non-loopback plain HTTP', async () => {
    for (const url of [undefined, '', 'http://alerts.example/hook', 'not a url']) {
      const { calls, fetchImpl } = fakeFetch();
      const alert = createCaregiverAlert({
        env: url === undefined ? {} : { CAREGIVER_ALERT_WEBHOOK_URL: url },
        fetchImpl,
        logImpl: noLog,
      });
      assert.equal(alert.config.webhookEnabled, false);
      assert.equal(await alert.notify('wa_disconnected', 'x'), false);
      assert.equal(calls.length, 0);
    }
  });

  it('logs no URL or payload when the webhook rejects or throws', async () => {
    const warnings = [];
    const logImpl = { ...noLog, warn: (message, extra) => warnings.push([message, extra]) };
    for (const fetchImpl of [
      async () => ({ ok: false, status: 500 }),
      async () => {
        throw Object.assign(new Error('failed https://alerts.example/hook?token=secret'), {
          code: 'ECONNRESET',
        });
      },
    ]) {
      const alert = createCaregiverAlert({
        env: { CAREGIVER_ALERT_WEBHOOK_URL: 'https://alerts.example/hook?token=secret' },
        fetchImpl,
        logImpl,
      });
      assert.equal(await alert.notify('llm_outage', 'llm_error'), false);
    }
    const text = JSON.stringify(warnings);
    assert.doesNotMatch(text, /token=secret|85291234567/);
    assert.match(text, /caregiver alert webhook/);
  });
});

describe('caregiver heartbeat ping', () => {
  it('pings only while healthy, uses GET with no payload, and stops cleanly', async () => {
    const { calls, fetchImpl } = fakeFetch();
    let tick;
    let delay;
    let cleared = 0;
    const alert = createCaregiverAlert({
      env: {
        HEARTBEAT_PING_URL: 'https://heartbeat.example/ping',
        HEARTBEAT_INTERVAL_MS: '1234',
      },
      fetchImpl,
      intervalFn: (fn, ms) => {
        tick = fn;
        delay = ms;
        return { unref() {} };
      },
      clearIntervalFn: () => {
        cleared += 1;
      },
      logImpl: noLog,
    });
    assert.equal(alert.config.heartbeatEnabled, true);
    assert.equal(alert.config.heartbeatIntervalMs, 1234);
    let healthy = false;
    const stop = alert.startHeartbeat({ isHealthy: () => healthy });
    assert.equal(delay, 1234);
    tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 0);
    healthy = true;
    tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://heartbeat.example/ping');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.body, undefined);
    tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 2);
    stop();
    assert.equal(cleared, 1);
    alert.stopHeartbeat();
    assert.equal(cleared, 1);
  });

  it('uses the 5 minute default interval and stays off without a URL', async () => {
    const defaultAlert = createCaregiverAlert({
      env: { HEARTBEAT_PING_URL: 'https://heartbeat.example/ping' },
      logImpl: noLog,
    });
    assert.equal(defaultAlert.config.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
    assert.equal(DEFAULT_HEARTBEAT_INTERVAL_MS, 300000);

    const { calls, fetchImpl } = fakeFetch();
    let timers = 0;
    const off = createCaregiverAlert({
      env: {},
      fetchImpl,
      intervalFn: () => {
        timers += 1;
        return { unref() {} };
      },
      logImpl: noLog,
    });
    const stop = off.startHeartbeat({ isHealthy: () => true });
    assert.equal(off.config.heartbeatEnabled, false);
    assert.equal(timers, 0);
    assert.equal(await off.pingHeartbeat(), false);
    assert.equal(calls.length, 0);
    stop();
  });

  it('prevents overlapping hung heartbeat pings, times out via abort, and recovers', async () => {
    const warnings = [];
    const logImpl = { ...noLog, warn: (message, extra) => warnings.push([message, extra]) };
    let calls = 0;
    let firstSignal;
    const alert = createCaregiverAlert({
      env: { HEARTBEAT_PING_URL: 'https://heartbeat.example/ping' },
      fetchImpl: (url, init) => {
        calls += 1;
        if (calls === 1) {
          firstSignal = init.signal;
          return new Promise((resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          });
        }
        return Promise.resolve({ ok: true, status: 200 });
      },
      timeoutMs: 20,
      logImpl,
    });
    const first = alert.pingHeartbeat();
    assert.equal(await alert.pingHeartbeat(), false);
    assert.equal(calls, 1);
    assert.equal(await first, false);
    assert.equal(firstSignal.aborted, true);
    assert.ok(
      warnings.some(
        ([message, extra]) => message === 'heartbeat ping failed' && extra.code === 'timeout',
      ),
    );
    assert.equal(await alert.pingHeartbeat(), true);
    assert.equal(calls, 2);
  });

  it('rejects plain HTTP heartbeat URLs off loopback', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const alert = createCaregiverAlert({
      env: { HEARTBEAT_PING_URL: 'http://heartbeat.example/ping' },
      fetchImpl,
      logImpl: noLog,
    });
    assert.equal(alert.config.heartbeatEnabled, false);
    assert.equal(await alert.pingHeartbeat(), false);
    assert.equal(calls.length, 0);
  });
});

describe('caregiver alert wiring', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caregiver-wire-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  it('alerts on WhatsApp logout/disconnect and tracks healthy heartbeat state', async (t) => {
    const { attachHandlers } = require('../whatsapp-bot');
    const { createMockTransport } = require('../test/support/mock-transport');
    const { createOperatorState } = require('./store/operator-mode');
    const { createReviewQueue } = require('./store/review-queue');
    const { createActionPacer } = require('./core/action-pacer');
    const { createStubJevlikeClient } = require('../stub-jevlike');
    const dir = tempDir(t);
    const env = { LLM_REVIEW_API_URL: 'http://model.invalid/v1', WA_ACTION_GAP_MS: '0' };
    const operator = createOperatorState({ env, filePath: path.join(dir, 'mode.json') });
    operator.choose('guided');
    const transport = createMockTransport();
    const events = [];
    let health = null;
    const caregiverAlert = {
      async notify(event, detail) {
        events.push({ event, detail });
        return true;
      },
      startHeartbeat({ isHealthy }) {
        health = isHealthy;
        return () => {};
      },
    };
    attachHandlers(transport, {
      env,
      operator,
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
      pacer: createActionPacer({ env }),
      maskClient: createStubJevlikeClient(),
      caregiverAlert,
    });
    assert.equal(typeof health, 'function');
    assert.equal(health(), false);
    await transport.emit('ready');
    assert.equal(health(), true);
    await transport.emit('disconnected', 'network');
    assert.equal(health(), false);
    await transport.emit('ready');
    assert.equal(health(), true);
    await transport.emit('disconnected', 'logged_out');
    assert.equal(health(), false);
    await transport.emit('qr', 'qr-data');
    await transport.emit('auth_failure', 'bad');
    await transport.emit('auth_failure', 'wa-bridge HTTP 401');
    await transport.emit('auth_failure', 'wa-bridge HTTP 403');
    assert.deepEqual(events.map((e) => e.event), [
      'wa_disconnected',
      'wa_logged_out',
      'wa_logged_out',
      'wa_logged_out',
      'bridge_auth_failure',
      'bridge_auth_failure',
    ]);
    assert.equal(events[4].detail, 'bridge_token_rejected');
    assert.equal(events[5].detail, 'bridge_token_rejected');
    for (const event of events) {
      assert.match(event.detail, /^[a-z_]+$/);
    }
  });

  it('alerts mask_worker_down and llm_outage from inbound review failures', async (t) => {
    const { handleWaMessage } = require('../whatsapp-bot');
    const { createMockTransport, makeMockMessage } = require('../test/support/mock-transport');
    const { createStubJevlikeClient } = require('../stub-jevlike');
    const dir = tempDir(t);
    const events = [];
    const caregiverAlert = {
      async notify(event, detail) {
        events.push({ event, detail });
        return true;
      },
    };
    const common = {
      transport: createMockTransport(),
      env: {
        CONTEXT_LLM_ENABLED: '0',
        LLM_REVIEW_ENABLED: 'true',
        LLM_REVIEW_MIN_CONFIDENCE: '0.7',
        LLM_REVIEW_COOLDOWN_MS: '0',
        BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl'),
      },
      caregiverAlert,
      resolveNumber: async () => ({ digits: '85260000001', unresolvedLid: false }),
      archiveChat: async () => {},
    };
    const missingMask = await handleWaMessage(makeMockMessage({ body: '你好' }), {
      ...common,
      maskClient: {
        async maskMessages() {
          throw Object.assign(new Error('worker down'), { status: 503 });
        },
      },
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async () => {
          throw new Error('must not call llm without mask');
        },
      },
    });
    assert.equal(missingMask.llmTrigger.skipped, 'mask_failed');
    assert.ok(events.some((e) => e.event === 'mask_worker_down' && e.detail === 'mask_failed'));

    await handleWaMessage(makeMockMessage({ body: '你好' }), {
      ...common,
      maskClient: createStubJevlikeClient(),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        sleep: async () => {},
        fetchImpl: async () => new Response('down', { status: 503 }),
      },
    });
    assert.ok(events.some((e) => e.event === 'llm_outage' && e.detail === 'llm_http_error'));
    assert.equal(JSON.stringify(events).includes('85260000001'), false);
  });

  it('does not emit llm_outage when the LLM daily call budget is exhausted', async (t) => {
    const { handleWaMessage } = require('../whatsapp-bot');
    const { createMockTransport, makeMockMessage } = require('../test/support/mock-transport');
    const { createStubJevlikeClient } = require('../stub-jevlike');
    const dir = tempDir(t);
    const events = [];
    const caregiverAlert = {
      async notify(event, detail) {
        events.push({ event, detail });
        return true;
      },
    };
    const result = await handleWaMessage(makeMockMessage({ body: '你好' }), {
      transport: createMockTransport(),
      env: {
        CONTEXT_LLM_ENABLED: '0',
        LLM_REVIEW_ENABLED: 'true',
        LLM_REVIEW_MIN_CONFIDENCE: '0.7',
        LLM_REVIEW_COOLDOWN_MS: '0',
        BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl'),
      },
      caregiverAlert,
      resolveNumber: async () => ({ digits: '85260000002', unresolvedLid: false }),
      archiveChat: async () => {},
      maskClient: createStubJevlikeClient(),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        dailyMaxCalls: 1,
        budgetState: { day: new Date().toISOString().slice(0, 10), count: 1 },
        fetchImpl: async () => {
          throw new Error('must not call llm when daily budget is exhausted');
        },
      },
    });
    assert.equal(result.llmReview.reason, 'daily_budget_exceeded');
    assert.equal(events.some((e) => e.event === 'llm_outage'), false);
  });
});
