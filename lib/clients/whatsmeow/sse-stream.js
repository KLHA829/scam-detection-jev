'use strict';

const log = require('../../core/log');
const { isLogoutDisconnectReason } = require('../../store/account');
const { parseSseBlock } = require('./http-client');
const { buildMessageObject } = require('./contacts');
const { alreadyCommitted, eventTime, epochOfEventId } = require('./bridge-state');

const DEFAULT_SSE_IDLE_MS = 60000;
const INITIAL_RECONNECT_MS = 250;
const MAX_RECONNECT_MS = 5000;
const MAX_PENDING_EVENTS = 200;
const CHAT_EVENTS = new Set(['message', 'message_create', 'message_edit', 'message_revoke', 'vote_update', 'chat_archived']);
const SSE_FRAME_DELIMITER_RE = /\r?\n\r?\n/g;

/** @typedef {{ id: string, checkpoint: any, at: number|null, newBoundary: boolean, readyEpoch: string, done: boolean, settled?: Promise<void> }} Commit */

function createSseEngine(ctx) {
  function emitGap(entry) {
    const gap = entry.gap;
    if (!gap || !ctx.readyEmitted || !ctx.selfWid || ctx.checkpoint !== entry) return;
    void invokeListeners(ctx, 'replay_gap', {
      since: eventTime(gap.since),
      until: eventTime(gap.until),
      notified: gap.notified === true,
      acknowledge() {
        if (entry.gap !== gap) return;
        gap.notified = true;
        ctx.stateStore.persist();
      },
    });
  }

  // Persist uncertainty before moving the cursor. A process restart can retry
  // an unsent notice, and an already delivered one remains in the status view.
  function recordGap(reason, since = ctx.checkpoint?.at, notify = true) {
    if (!ctx.checkpoint) return;
    const writeGap = reason === 'journal_write' || reason === 'cursor_write';
    if (writeGap && ctx.activeWriteGaps.has(reason)) return;
    const key = `${reason}:${ctx.lastEventId}`;
    const prior = ctx.checkpoint.gap;
    if (prior?.key === key) return;
    ctx.checkpoint.gap = {
      key, since: prior && !prior.notified ? prior.since : eventTime(since),
      until: Date.now(), notified: false,
    };
    if (writeGap) ctx.activeWriteGaps.add(reason);
    ctx.stateStore.persist();
    if (notify) emitGap(ctx.checkpoint);
  }

  function resetCommits() {
    // Rebinding drops the old commit queue. Keep its uncertainty with that
    // checkpoint, without trying to notify through a possibly different account.
    if (ctx.checkpoint?.pending.some((id) => ctx.uncommittedById.get(id)?.done === false)) {
      recordGap('uncertain_action', undefined, false);
    }
    ctx.pendingCommits.length = 0;
    ctx.uncommittedById.clear();
    ctx.checkpoint = undefined;
    ctx.activeWriteGaps.clear();
  }

  function flushCompletedCursors() {
    let advanced = false;
    while (ctx.pendingCommits.length > 0 && ctx.pendingCommits[0].done) {
      const finished = ctx.pendingCommits.shift();
      if (finished && finished.id) {
        ctx.uncommittedById.delete(finished.id);
        if (finished.checkpoint) {
          const entry = finished.checkpoint;
          // A missing tail can strand a whole batch of reservations. A ready
          // frame belongs to the current epoch, after historical replay.
          // Retire stale IDs atomically with the cursor that supersedes them.
          entry.pending = entry.pending.filter((id) => {
            if (ctx.uncommittedById.has(id)) return true;
            if (finished.newBoundary || (finished.readyEpoch && epochOfEventId(id) !== finished.readyEpoch)) return false;
            return !alreadyCommitted(id, finished.id);
          });
          if (finished.at) entry.at = finished.at;
        }
        ctx.lastEventId = finished.id;
        advanced = true;
      }
    }
    if (advanced) {
      if (ctx.stateStore.setCursor(ctx.cursorKey, ctx.lastEventId, ctx.baseUrl)) ctx.activeWriteGaps.delete('cursor_write');
      else recordGap('cursor_write');
    }
  }

  function resetReadiness() {
    ctx.readyEmitted = false;
    ctx.readyEpoch = null;
    ctx.sessionId = '';
  }

  function emitReadyOnce(epoch = '', force = false) {
    if (ctx.readyEmitted && !force) {
      if (epoch && ctx.readyEpoch && epoch !== ctx.readyEpoch) {
        ctx.readyEpoch = epoch;
        return invokeListeners(ctx, 'ready');
      }
      if (epoch && !ctx.readyEpoch) {
        ctx.readyEpoch = epoch;
      }
      return Promise.resolve();
    }
    ctx.readyEmitted = true;
    ctx.readyEpoch = epoch || ctx.readyEpoch || null;
    return invokeListeners(ctx, 'ready');
  }

  function invokeListeners(ctxRef, event, ...args) {
    const list = ctxRef.listeners.get(event);
    if (!list || list.length === 0) return Promise.resolve();
    const tasks = [];
    for (const fn of [...list]) {
      try {
        tasks.push(Promise.resolve(fn(...args)));
      } catch (err) {
        tasks.push(Promise.reject(err));
      }
    }
    const started = ctxRef.checkpoint;
    return Promise.allSettled(tasks).then((results) => {
      if (ctxRef.destroyed || started !== ctxRef.checkpoint || !CHAT_EVENTS.has(event)) return;
      if (results.some((r) => r.status === 'rejected')) recordGap('listener');
      else if (results.some((r) => r.status === 'fulfilled' && r.value?.skipped === 'replay_gap')) {
        recordGap('uncertain_action');
      }
    });
  }

  // Reserve before a listener can write to WhatsApp. If Node dies after a
  // write but before earlier frames finish, its outcome is unknown on retry.
  function reserveChatEvent(id) {
    if (ctx.stateStore.isDegraded()) {
      recordGap('cursor_write');
      return false;
    }
    if (!ctx.checkpoint || !id) {
      recordGap('unknown_cursor');
      return false;
    }
    if (ctx.checkpoint.pending.includes(id)) {
      if (ctx.reportedInterruptedBatch !== ctx.checkpoint) recordGap('uncertain_action');
      ctx.reportedInterruptedBatch = ctx.checkpoint;
      return false;
    }
    if (ctx.checkpoint.pending.length >= MAX_PENDING_EVENTS) {
      recordGap('cursor_write');
      return false;
    }
    ctx.checkpoint.pending.push(id);
    if (ctx.stateStore.persist()) return true;
    recordGap('cursor_write');
    return false;
  }

  // Every accepted frame finishes its commit, including an explicit skip.
  function dispatchBridgeEvent(frame, readyWork = /** @type {Promise<void>|undefined} */ (undefined)) {
    const type = frame.payload?.type || frame.event;
    if (frame.id && ctx.uncommittedById.has(frame.id)) {
      if (type === 'replay_gap') routeBridgeEvent(frame);
      return;
    }
    // An invalid cursor can point beyond the actual live boundary.
    const newBoundary = type === 'replay_gap' && frame.payload?.data?.reason === 'unknown_cursor';
    if (!newBoundary && alreadyCommitted(frame.id, ctx.lastEventId)) return;
    /** @type {Commit} */
    const commit = {
      id: frame.id || '', checkpoint: ctx.checkpoint, at: eventTime(frame.payload?.at),
      newBoundary, readyEpoch: type === 'ready' ? epochOfEventId(frame.id) : '', done: false,
    };
    if (commit.id) {
      ctx.pendingCommits.push(commit);
      ctx.uncommittedById.set(commit.id, commit);
    }

    let work;
    try {
      const data = frame.payload?.data;
      if (CHAT_EVENTS.has(type) && (!data || typeof data !== 'object' || Array.isArray(data))) {
        recordGap('invalid_event');
        work = Promise.resolve();
      } else if (CHAT_EVENTS.has(type) && !reserveChatEvent(commit.id)) {
        work = Promise.resolve();
      } else {
        work = Promise.resolve(readyWork || routeBridgeEvent(frame));
      }
    } catch (err) {
      work = Promise.reject(err);
    }
    commit.settled = work
      .catch((err) => {
        if (commit.checkpoint === ctx.checkpoint) recordGap('invalid_event');
        log.error('wa-bridge SSE event handling failed; skipping event', {
          eventId: commit.id,
          event: frame.event,
          error: err && err.message ? err.message : String(err),
        });
      })
      .finally(() => {
        // A shutdown while waiting for readiness must leave the reservation on disk.
        if (ctx.destroyed) return;
        commit.done = true;
        flushCompletedCursors();
      });
  }

  /** @returns {Promise<void> | void} */
  function routeBridgeEvent(frame) {
    const envelope = frame.payload || {};
    const type = envelope.type || frame.event;
    const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};

    if (type === 'qr') {
      return ctx.transitionQr(data.qr);
    } else if (type === 'authenticated') {
      return ctx.invokeListeners('authenticated');
    } else if (type === 'auth_failure') {
      return ctx.transitionAuthFailure(data.reason);
    } else if (type === 'disconnected') {
      return ctx.transitionDisconnected(data.reason);
    } else if (type === 'message') {
      return ctx.invokeListeners('message', buildMessageObject(ctx, data));
    } else if (type === 'message_create') {
      const msg = buildMessageObject(ctx, data);
      if (msg.fromMe && msg.id) {
        if (ctx.stateStore.hasHandledSelfId(msg.id)) return;
        if (ctx.stateStore.isDegraded()) {
          log.warn('skipping self-chat message_create while bridge state store is degraded', {
            messageId: msg.id,
          });
          return;
        }
        ctx.stateStore.markHandledSelfId(msg.id);
      }
      return ctx.invokeListeners('message_create', msg);
    } else if (type === 'message_edit') {
      const msg = buildMessageObject(ctx, data);
      const newBody = typeof data.newBody === 'string' ? data.newBody : msg.body;
      const prevBody = typeof data.prevBody === 'string' ? data.prevBody : null;
      return ctx.invokeListeners('message_edit', msg, newBody, prevBody);
    } else if (type === 'message_revoke') {
      const msg = buildMessageObject(ctx, data);
      if (!msg.id) return;
      return ctx.invokeListeners('message_revoke', msg);
    } else if (type === 'vote_update') {
      return ctx.invokeListeners('vote_update', {
        parentMessageId: typeof data.parentMessageId === 'string' ? data.parentMessageId : null,
        selectedOptions: Array.isArray(data.selectedOptions)
          ? data.selectedOptions.map((s) => String(s)).filter(Boolean)
          : [],
        ...(typeof data.chatId === 'string' && data.chatId ? { chatId: data.chatId } : {}),
        ...(typeof data.voter === 'string' && data.voter ? { voter: data.voter } : {}),
        ...(typeof data.isForwarded === 'boolean' ? { isForwarded: data.isForwarded } : {}),
      });
    } else if (type === 'replay_gap') {
      // Recovered events follow this frame; an incomplete gap means some could not be replayed.
      const details = { reason: data.reason || 'unknown', recovered: Number(data.recovered) || 0 };
      if (data.complete === true) log.warn('wa-bridge SSE replay gap recovered from journal', details);
      else {
        log.error('wa-bridge SSE replay gap: events may be lost', details);
        recordGap(typeof data.reason === 'string' ? data.reason : 'unknown');
      }
    } else if (type === 'chat_archived') {
      const chatId = typeof data.chatId === 'string' && data.chatId ? data.chatId : null;
      const archived = typeof data.archived === 'boolean' ? data.archived : undefined;
      const wasArchived = typeof data.wasArchived === 'boolean' ? data.wasArchived : undefined;
      if (chatId && typeof archived === 'boolean' && typeof wasArchived === 'boolean') {
        return ctx.invokeListeners(
          'chat_archived',
          {
            id: chatId,
            isGroup: Boolean(data.isGroup),
            isChannel: Boolean(data.isChannel),
          },
          archived,
          wasArchived,
        );
      }
    }
    return undefined;
  }

  async function openSseStream(signal, handshakeTimeoutMs) {
    // Pending work can commit into a newer epoch while the bridge prepares
    // replay from this request's cursor. Remember the bounded overlap.
    const accepted = new Set(ctx.uncommittedById.keys());
    /** @type {Record<string, string>} */
    const headers = {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${ctx.token}`,
    };
    if (ctx.lastEventId) headers['Last-Event-ID'] = ctx.lastEventId;
    if (ctx.cursorKey && ctx.cursorKey !== ctx.baseUrl) headers['X-WA-Bridge-Store-Id'] = ctx.cursorKey;

    const handshakeAc = new AbortController();
    const onParentAbort = () => handshakeAc.abort();
    if (signal.aborted) handshakeAc.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });

    let timedOut = false;
    const timer =
      handshakeTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            handshakeAc.abort();
          }, handshakeTimeoutMs)
        : null;

    let res;
    try {
      res = await ctx.fetchImpl(`${ctx.baseUrl}/v1/events`, {
        method: 'GET',
        headers,
        signal: handshakeAc.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(`wa-bridge SSE handshake timed out after ${handshakeTimeoutMs}ms`, { cause: err });
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onParentAbort);
    }

    if (!res.ok) {
      const err = new Error(`wa-bridge SSE HTTP ${res.status}`);
      /** @type {any} */ (err).status = res.status;
      throw err;
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      throw new Error('wa-bridge SSE response has no readable body');
    }
    const streamStore = res.headers?.get('X-WA-Bridge-Store-Id');
    if (streamStore && streamStore !== ctx.cursorKey) {
      handshakeAc.abort();
      throw Object.assign(new Error('wa-bridge store changed during SSE handshake'), { status: 409 });
    }
    return { res, accepted, abort: () => handshakeAc.abort() };
  }

  async function readSseBody({ res, accepted }, ac, health) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // The journaled bridge holds chat events until readiness. Older bridges
    // can deliver them first. Never move their cursor past the held batch.
    const held = [];
    let heldOwnerKey;
    let overflow = false;
    let resume;
    function armWatchdog() {
      const lastActivityAt = Date.now();
      const timer = setTimeout(() => {
        if (ctx.destroyed || ac.signal.aborted) return;
        log.warn('wa-bridge SSE heartbeat timed out; reconnecting', { sseIdleMs: ctx.sseIdleMs });
        if (!ctx.streamStalled && (ctx.readyEmitted || ctx.selfWid)) void ctx.transitionDisconnected('sse_stalled', lastActivityAt);
        ctx.streamStalled = true;
        ac.abort();
      }, ctx.sseIdleMs);
      timer.unref?.();
      return timer;
    }

    let timer = armWatchdog();
    const stop = () => {
      clearTimeout(timer);
      resume?.();
      void reader.cancel().catch(() => {});
    };
    ac.signal.addEventListener('abort', stop, { once: true });

    async function dispatch(frame, readyWork = /** @type {Promise<void>|undefined} */ (undefined)) {
      if (ac.signal.aborted) return;
      // Pause consumption at the head of the commit queue. A slow listener
      // cannot accumulate unbounded work or prevent a disconnect from closing.
      if (ctx.pendingCommits.length >= MAX_PENDING_EVENTS) {
        // The head may itself be waiting for ready. As with a pre-ready hold,
        // pass connection notices without another cursor until ready unblocks it.
        if (!ctx.readyEmitted && !CHAT_EVENTS.has(frame.payload?.type || frame.event)) {
          return dispatchBridgeEvent({ ...frame, id: '' }, readyWork);
        }
        await new Promise((resolve) => {
          resume = resolve;
          void ctx.pendingCommits[0].settled?.then(resolve);
        });
        resume = undefined;
      }
      if (!ac.signal.aborted) dispatchBridgeEvent(frame, readyWork);
    }

    async function acceptBlock(block) {
      const frame = parseSseBlock(block);
      const type = frame?.payload?.type || frame?.event;
      const superseded = frame?.payload?.superseded === true &&
        ['disconnected', 'auth_failure', 'authenticated', 'ready'].includes(type);
      if ((typeof frame?.payload?.type === 'string' && frame.payload.type) || block.trim() === ': ping') {
        clearTimeout(timer);
        timer = armWatchdog();
        if (ctx.streamStalled && !superseded) {
          ctx.streamStalled = false;
          // A newer lifecycle event takes precedence over the pre-handshake health snapshot.
          if (health?.selfWid && ctx.isHealthReady(health) && !['qr', 'auth_failure', 'disconnected', 'ready'].includes(type)) {
            void ctx.transitionHealth(health);
          }
        }
      }
      if (!frame || (!frame.payload?.type && !/^event:/m.test(block))) {
        if (/^(?:id|event):/m.test(block)) recordGap('invalid_event');
        return;
      }
      if (type !== 'replay_gap' && accepted.has(frame.id)) return;
      if (superseded) {
        // Keep only the cursor, never the historical session or ready epoch.
        // As with other frames, it must not overtake a chat held for readiness.
        if (!held.length) return dispatch({ id: frame.id, payload: { at: frame.payload.at } });
        return;
      }
      if (ctx.streamStalled) return;
      const data = frame.payload?.data;
      // Health can change between the initial GET and subscription. In
      // particular an unknown cursor returns only a gap, with no ready frame.
      if (type === 'replay_gap' && !ctx.readyEmitted && !held.length) {
        const key = ctx.cursorKey;
        const current = await ctx.refreshHealth();
        if (ac.signal.aborted || ctx.cursorKey !== key) {
          ac.abort();
          return;
        }
        if (ctx.isHealthReady(current)) void ctx.transitionHealth(current);
      }
      if (type === 'ready') {
        if (typeof data?.selfWid !== 'string' || !data.selfWid.trim()) {
          void ctx.transitionReady(data);
          return;
        }
        const previousKey = ctx.cursorKey;
        const epoch = epochOfEventId(frame.id);
        if (typeof data.storeId === 'string' && data.storeId) ctx.selectCursor(data);
        else if (!ctx.readyEmitted || ctx.selfWid !== data.selfWid || (epoch && epoch !== epochOfEventId(ctx.lastEventId))) {
          await ctx.refreshHealth();
        }
        if (ac.signal.aborted) return;
        const readyWork = ctx.transitionReady(data, epoch);
        const sameLink = previousKey === ctx.cursorKey && (heldOwnerKey ? heldOwnerKey === ctx.checkpoint.owner :
          held.every((item) => !item.id || !epoch || epochOfEventId(item.id) === epoch));
        if (sameLink) {
          for (const item of held) await dispatch(item);
        }
        held.length = 0;
        if (overflow && sameLink) {
          recordGap('pre_ready_limit');
          // Resume before this ready frame so the journal can supply the rest.
          ac.abort();
          return;
        }
        overflow = false;
        return dispatch(frame, readyWork);
      }
      if ((!ctx.readyEmitted || !ctx.selfWid) && (CHAT_EVENTS.has(type) || type === 'replay_gap')) {
        if (!held.length) heldOwnerKey = ctx.checkpoint?.owner;
        if (held.length < MAX_PENDING_EVENTS) held.push(frame);
        else overflow = true;
        return;
      }
      if (type === 'replay_gap' && data?.retry === true) {
        await dispatch({ ...frame, id: '' });
        ac.abort();
        return;
      }
      if (held.length) {
        if (type === 'qr' || type === 'auth_failure' ||
            (type === 'disconnected' && isLogoutDisconnectReason(data?.reason))) {
          held.length = 0;
          overflow = false;
        } else {
          return dispatch({ ...frame, id: '' });
        }
      }
      return dispatch(frame);
    }
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (ac.signal.aborted) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let start = 0;
        for (;;) {
          SSE_FRAME_DELIMITER_RE.lastIndex = start;
          const match = SSE_FRAME_DELIMITER_RE.exec(buffer);
          if (!match) break;
          const block = buffer.slice(start, match.index);
          start = match.index + match[0].length;
          await acceptBlock(block);
          if (ac.signal.aborted) return;
        }
        if (start > 0) buffer = buffer.slice(start);
      }
      buffer += decoder.decode();
      if (buffer.trim()) await acceptBlock(buffer);
    } finally {
      if (held.length) ctx.interruptedHold = { key: ctx.cursorKey, owner: heldOwnerKey };
      clearTimeout(timer);
      ac.signal.removeEventListener('abort', stop);
      try {
        reader.releaseLock();
      } catch { /* best-effort reader release */ }
    }
  }

  function scheduleSseLoop(initialStream) {
    let delay = ctx.reconnectBaseMs;
    let firstStream = initialStream || null;

    const waitReconnect = (ms) => /** @type {Promise<void>} */ (new Promise((resolve) => {
      if (ctx.destroyed) {
        resolve(undefined);
        return;
      }
      ctx.reconnectTimer = setTimeout(() => {
        ctx.reconnectTimer = null;
        resolve(undefined);
      }, ms);
    }));

    const run = async () => {
      while (!ctx.destroyed) {
        let streamHandle = firstStream;
        firstStream = null;
        if (!streamHandle && ctx.autoStart && ctx.bridgeChildDead) {
          const waitMs = ctx.bridgeCrashBackoff.next(ctx.pendingCrashHealthyUptime);
          ctx.pendingCrashHealthyUptime = 0;
          log.warn('wa-bridge crash-loop backoff before respawn', {
            delayMs: waitMs,
            crashes: ctx.bridgeCrashBackoff.crashes,
            maxMs: ctx.bridgeCrashBackoff.maxMs,
          });
          await waitReconnect(waitMs);
          if (ctx.destroyed) return;
        }
        const ac = new AbortController();
        ctx.sseAbort = ac;
        const startedAt = ctx.now();
        const onAbort = () => {
          if (streamHandle) streamHandle.abort();
        };
        ac.signal.addEventListener('abort', onAbort, { once: true });

        try {
          let health;
          if (!streamHandle) {
            if (ctx.autoStart && ctx.bridgeChildDead) await ctx.spawnBridgeIfNeeded();
            health = await ctx.refreshHealth();
            streamHandle = await openSseStream(ac.signal, ctx.timeoutMs);
            // After a stall, a successful handshake alone cannot prove that events flow again.
            if (!ctx.streamStalled || !ctx.isHealthReady(health)) void ctx.transitionHealth(health);
          }
          await readSseBody(streamHandle, ac, health);
        } catch (err) {
          if (ctx.destroyed) return;
          const status = /** @type {any} */ (err) && /** @type {any} */ (err).status;
          if (status === 401 || status === 403) {
            log.error('wa-bridge authentication rejected', { status });
            void ctx.transitionBridgeAuthFailure(`wa-bridge HTTP ${status}`);
            return;
          }
          if (!ac.signal.aborted || ctx.bridgeChildDead) {
            log.warn('wa-bridge SSE disconnected; retrying', {
              error: err && err.message ? err.message : String(err),
            });
          }
        } finally {
          ac.signal.removeEventListener('abort', onAbort);
          if (ctx.sseAbort === ac) ctx.sseAbort = null;
        }
        if (ctx.destroyed) return;
        if (ctx.autoStart && ctx.bridgeChildDead) continue;
        if (ctx.now() - startedAt > 5000) delay = ctx.reconnectBaseMs;
        await waitReconnect(delay);
        delay = Math.min(delay * 2, ctx.reconnectMaxMs);
      }
    };

    void run();
  }

  return {
    emitGap,
    recordGap,
    resetCommits,
    flushCompletedCursors,
    resetReadiness,
    emitReadyOnce,
    invokeListeners: (...args) => invokeListeners(ctx, ...args),
    reserveChatEvent,
    dispatchBridgeEvent,
    routeBridgeEvent,
    openSseStream,
    readSseBody,
    scheduleSseLoop,
  };
}

module.exports = {
  DEFAULT_SSE_IDLE_MS,
  INITIAL_RECONNECT_MS,
  MAX_RECONNECT_MS,
  MAX_PENDING_EVENTS,
  CHAT_EVENTS,
  SSE_FRAME_DELIMITER_RE,
  eventTime,
  epochOfEventId,
  createSseEngine,
};
