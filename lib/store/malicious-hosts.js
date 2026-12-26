// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { domainToASCII, domainToUnicode } = require('node:url');
const psl = require('psl');

const log = require('../core/log');

const DEFAULT_DATA_PATH = path.join(__dirname, '..', '..', 'data', 'malicious-hosts.json');
const DEFAULT_FEED_PATH = path.join(__dirname, '..', '..', 'data', 'threat-feed-hosts.json');

/** Shipped test-infra hosts (RFC 2606 / Safe Browsing / WICAR) — not operator-confirmed HK scam domains. */
const TEST_INFRA_HOSTS = new Set([
  'malicious-block-test.invalid',
  'malware.testing.google.test',
  'wicar.org',
]);

function allowEmptyHostsReload(env = process.env) {
  const v = env && env.MALICIOUS_HOSTS_ALLOW_EMPTY;
  return v === '1' || String(v).toLowerCase() === 'true';
}

function warnIfTestInfraOnly(hosts, resolvedPath) {
  if (!hosts.length) return;
  if (hosts.every((h) => TEST_INFRA_HOSTS.has(h))) {
    log.warn(
      'malicious-hosts: list contains only test-infra hosts; add operator-confirmed scam domains before relying on auto-block',
      { path: resolvedPath, hosts },
    );
  }
}

/**
 * @typedef {Object} HostsWatcherState
 * @property {'watch' | 'watchFile' | null} kind
 * @property {string} path
 * @property {(() => void) | null} listener
 * @property {fs.FSWatcher[]} handles
 * @property {NodeJS.Timeout | null} pending
 */

/** @type {string[] | null} */
let cachedHosts = null;
/** @type {string | null} */
let cachedPath = null;
/** @type {HostsWatcherState | null} */
let activeWatcher = null;

function normalizeHostEntryOnce(entry) {
  const host = entry
    .trim()
    .toLowerCase()
    .replace(/[。．｡]/g, '.')
    .replace(/^(?:\*?\.)+/, '')
    .replace(/\.+$/, '');
  if (/[/:?#@\\]/.test(host)) return host;
  return domainToUnicode(host) || host;
}

/**
 * Entries are normalized when loaded and again when matched. Repeat until stable, or an
 * entry could pass the load checks and then turn into a broader host.
 */
function normalizeHostEntry(entry) {
  let host = normalizeHostEntryOnce(entry);
  for (let next = normalizeHostEntryOnce(host); next !== host; next = normalizeHostEntryOnce(host)) host = next;
  return host;
}

function isIpv6(host) {
  return host.includes(':') && URL.canParse(`http://[${host}]/`);
}

function isBareHostname(host) {
  return isIpv6(host) || /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(domainToASCII(host));
}

/** Suffix matching would turn `com.hk` into a match for every Hong Kong company. */
function coversPublicSuffix(host) {
  if (isIpv6(host)) return false;
  const ascii = domainToASCII(host);
  if (!ascii.includes('.')) return true;
  const parsed = psl.parse(ascii);
  return 'listed' in parsed && Boolean(parsed.listed) && !parsed.domain;
}

function hostnameOf(value) {
  return domainToUnicode(String(value || ''))
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '');
}

function resolveMaliciousHostsPath(dataPath, env = process.env) {
  const raw = dataPath || (env && env.MALICIOUS_HOSTS_PATH) || DEFAULT_DATA_PATH;
  return path.resolve(raw);
}

function resolveFeedHostsPath(feedPath, env = process.env) {
  const raw = feedPath || (env && env.MALICIOUS_FEED_HOSTS_PATH) || DEFAULT_FEED_PATH;
  return path.resolve(raw);
}

/**
 * Threat-feed snapshot written by `scripts/update-threat-feeds.js` (manual/cron).
 * Additive protection only: a missing or corrupt feed never blocks the curated
 * list, and the bot itself never downloads anything.
 */
function readFeedHostsResult(resolved) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, missing: true, hosts: [] };
    }
    log.warn('malicious-hosts: threat feed unreadable; curated list still applies', {
      path: resolved,
      error: err.message,
    });
    return { ok: false, missing: false, hosts: [] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.hosts)) {
    log.warn('malicious-hosts: threat feed has no hosts[]; ignoring it', { path: resolved });
    return { ok: false, missing: false, hosts: [] };
  }
  const out = [];
  for (const entry of raw.hosts) {
    if (typeof entry !== 'string') continue;
    const host = normalizeHostEntry(entry);
    if (host) out.push(host);
  }
  return { ok: true, missing: false, hosts: out };
}

/**
 * Maintained set of confirmed-malicious registrable hosts (exact label or suffix).
 * Edit `data/malicious-hosts.json` — add a host string; subdomains match via suffix.
 * Example: `"evil-pay.example"` also matches `https://login.evil-pay.example/`.
 * @returns {string[]}
 */
function reloadMaliciousHosts(dataPath, env = process.env) {
  const resolved = resolveMaliciousHostsPath(dataPath, env);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`malicious-hosts: cannot read ${resolved}: ${err.message}`, {
      cause: err,
    });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.hosts)) {
    throw new Error(`malicious-hosts: expected { "hosts": [...] } in ${resolved}`);
  }
  const list = raw.hosts;
  const badIndex = list.findIndex((entry) => typeof entry !== 'string');
  if (badIndex !== -1) {
    throw new Error(`malicious-hosts: hosts[${badIndex}] must be a host string in ${resolved}`);
  }
  const next = [];
  for (const [index, entry] of list.entries()) {
    const host = normalizeHostEntry(entry);
    if (!host) continue;
    if (!isBareHostname(host)) {
      log.warn('malicious-hosts: entry can never match; use a bare hostname without scheme, port or path', {
        path: resolved, index, entry,
      });
    } else if (coversPublicSuffix(host)) {
      log.warn('malicious-hosts: entry ignored because it covers a whole public suffix', {
        path: resolved, index, entry,
      });
      continue;
    }
    next.push(host);
  }
  if (
    next.length === 0 &&
    cachedHosts &&
    cachedHosts.length > 0 &&
    cachedPath === resolved &&
    !allowEmptyHostsReload(env)
  ) {
    log.warn('malicious-hosts: empty hosts[] ignored; keeping previous list', {
      path: resolved,
      previousCount: cachedHosts.length,
    });
    return cachedHosts;
  }
  cachedPath = resolved;
  cachedHosts = next;
  warnIfTestInfraOnly(next, resolved);
  return next;
}

/** @type {string[] | null} */
let cachedFeedHosts = null;
/** @type {string | null} */
let cachedFeedPath = null;
/** @type {number | null} */
let cachedFeedMtime = null;

/**
 * PhishTank snapshot hosts for LLM review annotation. Never an archive or
 * block reason by itself — the curated list above is the only hard path.
 */
function feedHostsMtime(resolved) {
  try {
    return { ok: true, mtime: fs.statSync(resolved).mtimeMs };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, mtime: -1 };
    }
    return { ok: false, mtime: null };
  }
}

function loadFeedHosts(feedPath, env = process.env) {
  const resolved = resolveFeedHostsPath(feedPath, env);
  // Keyed on path + mtime so a manual/cron refresh takes effect without a restart.
  const stat = feedHostsMtime(resolved);
  if (stat.ok && cachedFeedHosts && cachedFeedPath === resolved && cachedFeedMtime === stat.mtime) {
    return cachedFeedHosts;
  }
  const result = readFeedHostsResult(resolved);
  if (!result.ok) {
    // Do not cache [] on transient read/parse failure; preserve any warm snapshot so the next call retries.
    return cachedFeedHosts && cachedFeedPath === resolved ? cachedFeedHosts : [];
  }
  if (stat.ok || result.missing) {
    cachedFeedHosts = result.hosts;
    cachedFeedPath = resolved;
    cachedFeedMtime = stat.ok ? stat.mtime : -1;
  }
  return result.hosts;
}

function resetFeedHostsCache() {
  cachedFeedHosts = null;
  cachedFeedPath = null;
  cachedFeedMtime = null;
}

function hostMatchesFeed(hostname, feedHosts) {
  return hostMatchesMalicious(hostname, feedHosts);
}

/** @returns {string[]} */
function loadMaliciousHosts(dataPath = DEFAULT_DATA_PATH) {
  const resolved = resolveMaliciousHostsPath(
    dataPath === DEFAULT_DATA_PATH ? undefined : dataPath,
  );
  if (cachedHosts && cachedPath === resolved) return cachedHosts;
  return reloadMaliciousHosts(resolved);
}

function resetMaliciousHostsCache() {
  cachedHosts = null;
  cachedPath = null;
  resetFeedHostsCache();
}

function closeWatcherHandles(watcher) {
  if (!watcher) return;
  if (watcher.pending) clearTimeout(watcher.pending);
  if (watcher.kind === 'watchFile' && watcher.listener) {
    fs.unwatchFile(watcher.path, watcher.listener);
  }
  if (Array.isArray(watcher.handles)) {
    for (const handle of watcher.handles) {
      try {
        handle.close();
      } catch { /* best-effort watcher close */ }
    }
  } else if (watcher.handle) {
    try {
      watcher.handle.close();
    } catch { /* best-effort watcher close */ }
  }
}

function stopMaliciousHostsWatcher() {
  if (!activeWatcher) return;
  closeWatcherHandles(activeWatcher);
  activeWatcher = null;
}

function filenamesMatch(actual, expected) {
  if (actual == null) return true;
  const a = actual.toString();
  if (process.platform === 'win32') return a.toLowerCase() === expected.toLowerCase();
  return a === expected;
}

function startMaliciousHostsWatcher(options = {}) {
  const env = options.env || process.env;
  const resolved = resolveMaliciousHostsPath(options.dataPath, env);
  const debounceMs = Number.isFinite(options.debounceMs) ? options.debounceMs : 250;
  const onReload = typeof options.onReload === 'function' ? options.onReload : () => {};
  const onError = typeof options.onError === 'function' ? options.onError : () => {};

  stopMaliciousHostsWatcher();

  let watchPath = resolved;
  try {
    watchPath = fs.realpathSync(resolved);
  } catch { /* fall back to resolved path when realpath fails */ }

  /** @type {HostsWatcherState} */
  const state = { kind: null, path: resolved, listener: null, handles: [], pending: null };

  function scheduleReload() {
    if (state.pending) clearTimeout(state.pending);
    state.pending = setTimeout(() => {
      state.pending = null;
      try {
        const hosts = reloadMaliciousHosts(resolved, env);
        onReload(hosts);
      } catch (err) {
        onError(err);
      }
    }, debounceMs);
  }

  function startWatchFileFallback() {
    if (state.kind === 'watchFile') return;
    closeWatcherHandles(state);
    state.handles = [];
    state.kind = 'watchFile';
    state.listener = () => scheduleReload();
    fs.watchFile(resolved, { interval: debounceMs }, state.listener);
    activeWatcher = state;
  }

  function watchTarget(targetFile) {
    const base = path.basename(targetFile);
    const handle = fs.watch(
      path.dirname(targetFile),
      { persistent: false },
      (eventType, filename) => {
        if (!filenamesMatch(filename, base)) return;
        if (eventType === 'change' || eventType === 'rename') scheduleReload();
      },
    );
    handle.on('error', (err) => {
      onError(err);
      try {
        startWatchFileFallback();
      } catch (fallbackErr) {
        onError(fallbackErr);
      }
    });
    return handle;
  }

  try {
    state.kind = 'watch';
    state.handles.push(watchTarget(watchPath));
    if (path.dirname(watchPath) !== path.dirname(resolved)) {
      state.handles.push(watchTarget(resolved));
    }
    activeWatcher = state;
  } catch {
    try {
      startWatchFileFallback();
    } catch (fallbackErr) {
      onError(fallbackErr);
      return { path: resolved, stop: stopMaliciousHostsWatcher };
    }
  }

  return { path: resolved, stop: stopMaliciousHostsWatcher };
}

const hostIndexCache = new WeakMap();

function hostIndexFor(hosts) {
  if (!Array.isArray(hosts)) return new Map();
  let index = hostIndexCache.get(hosts);
  if (!index) {
    index = new Map();
    for (let i = 0; i < hosts.length; i += 1) {
      const suffix = hosts[i];
      if (typeof suffix !== 'string') continue;
      const normalized = normalizeHostEntry(suffix);
      if (normalized && !index.has(normalized)) index.set(normalized === suffix ? suffix : normalized, i);
    }
    hostIndexCache.set(hosts, index);
  }
  return index;
}

function hostMatchesMalicious(hostname, hosts) {
  const host = hostnameOf(hostname);
  if (!host) return null;
  const index = hostIndexFor(hosts);
  let bestIndex = -1;
  for (let start = 0; start >= 0 && start < host.length;) {
    const hit = index.get(host.slice(start));
    if (hit !== undefined && (bestIndex === -1 || hit < bestIndex)) bestIndex = hit;
    const dot = host.indexOf('.', start);
    start = dot === -1 ? -1 : dot + 1;
  }
  return bestIndex === -1 ? null : hosts[bestIndex];
}

function matchMaliciousHostInCandidates(candidates, options = {}) {
  const hosts =
    options.hosts ||
    loadMaliciousHosts(options.dataPath || process.env.MALICIOUS_HOSTS_PATH);
  let emailHost = null;
  for (const { url, email } of candidates) {
    const matched = hostMatchesMalicious(url.hostname, hosts);
    if (!matched) continue;
    if (email) {
      emailHost ??= matched;
      continue;
    }
    return {
      hit: true,
      id: 'malicious_host',
      matchedHost: matched,
      archiveReason: null,
    };
  }
  if (emailHost) {
    return {
      hit: true,
      id: 'malicious_email_host',
      matchedHost: emailHost,
      archiveReason: null,
    };
  }
  return { hit: false, id: null, matchedHost: null, archiveReason: null };
}

function loadTruncationHostMatchers(env = process.env) {
  let maliciousHosts = [];
  let feedHosts = [];
  try { maliciousHosts = loadMaliciousHosts(); } catch { /* curated list unavailable */ }
  try {
    const feedEnv = env && env.MALICIOUS_FEED_HOSTS_PATH != null ? env : process.env;
    feedHosts = loadFeedHosts(undefined, feedEnv);
  } catch { /* feed unavailable */ }
  return {
    isMaliciousHost: (hostname) => Boolean(hostMatchesMalicious(hostname, maliciousHosts)),
    isFeedHost: (hostname) => Boolean(hostMatchesFeed(hostname, feedHosts)),
  };
}

module.exports = {
  hostnameOf,
  loadFeedHosts,
  resetFeedHostsCache,
  hostMatchesFeed,
  loadMaliciousHosts,
  reloadMaliciousHosts,
  resetMaliciousHostsCache,
  startMaliciousHostsWatcher,
  stopMaliciousHostsWatcher,
  hostMatchesMalicious,
  matchMaliciousHostInCandidates,
  loadTruncationHostMatchers,
};
