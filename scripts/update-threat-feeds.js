// @ts-check
'use strict';

/**
 * Merge offline threat feeds into `data/threat-feed-hosts.json`:
 *   - PhishTank online-valid.csv (verified=yes, online=yes)
 *   - HKMA Fraudulent Bank Scams API (DATA.GOV.HK)
 *   - Phishing.Database phishing-domains-ACTIVE.txt (MIT License)
 *
 * Manual/cron use only — the live bot never does network lookups; it matches
 * locally against this snapshot. Rerun periodically (daily/weekly) to refresh:
 *
 *   node scripts/update-threat-feeds.js
 *
 * Feed matches are review evidence only and NEVER auto-block or archive: only
 * `data/malicious-hosts.json` drives the curated auto-block path. Entries are
 * capped to THREAT_FEED_MAX_HOSTS (default 5000); phishing hosts are
 * short-lived, so recency beats volume.
 */

const fs = require('fs');
const path = require('path');
const psl = require('psl');
const { isAllowlistedHost } = require('../lib/pipeline/lookalike');

const PHISHTANK_CSV_URL = 'https://data.phishtank.com/data/online-valid.csv';
const HKMA_FRAUD_SCAMS_URL =
  'https://api.hkma.gov.hk/public/bank-svf-info/fraudulent-bank-scams?lang=en';
const PHISHING_DATABASE_URL = 'https://phish.co.za/latest/phishing-domains-ACTIVE.txt';
const DEFAULT_OUT = path.join(__dirname, '..', 'data', 'threat-feed-hosts.json');
const DEFAULT_MAX_HOSTS = 5000;
const DEFAULT_HKMA_PAGE_SIZE = 100;
const DEFAULT_HKMA_MAX_PAGES = 50;
const MAX_HKMA_PAGE_SIZE = 100;

/**
 * Exact shared-hosting / public-suffix entries are dropped: suffix matching
 * would block every subdomain of the platform. Subdomain entries of these
 * platforms stay — they only match themselves and their own subdomains.
 */
// Feed rows are often full URLs; the phishing is frequently the path on an
// abused legitimate service. Blocking the host would block every shortened
// link, cloud document and form in every chat — those hosts are dropped
// entirely.
const LEGIT_PLATFORM_HOSTS = new Set([
  'bit.ly',
  'tinyurl.com',
  't.co',
  'cutt.ly',
  'rb.gy',
  'is.gd',
  't.cn',
  'dwz.cn',
  'url.cn',
  'forms.gle',
  'goo.gl',
  'wa.me',
  'whatsapp.com',
  'dropbox.com',
  'www.dropbox.com',
  'drive.google.com',
  'docs.google.com',
  'forms.google.com',
  'sites.google.com',
  'youtube.com',
  'youtu.be',
  'facebook.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'linktr.ee',
  'linktree.com',
  'pastebin.com',
  'mega.nz',
  'icloud.com',
  'onedrive.live.com',
  '1drv.ms',
  'box.com',
  'wetransfer.com',
  'smu.gs',
  'share.google',
  'meet.google.com',
  'cse.google.com',
  'notifications.googleapis.com',
  'storage.googleapis.com',
  'zoom.us',
  'teams.microsoft.com',
  'webex.com',
  'slack.com',
  'discord.gg',
  'discord.com',
  'sharepoint.com',
  'google.com',
  'www.google.com',
  'google.com.hk',
  'googleusercontent.com',
  'gstatic.com',
  'googleapis.com',
  'microsoft.com',
  'www.microsoft.com',
  'login.microsoftonline.com',
  'office.com',
  'office365.com',
  'apple.com',
  'www.apple.com',
  'amazon.com',
  'aws.amazon.com',
  'paypal.com',
  'www.paypal.com',
  'ebay.com',
  'alibaba.com',
  'taobao.com',
  'tmall.com',
  'jd.com',
  'hsbc.com',
  'hsbc.com.hk',
  'hangseng.com',
  'sf-express.com',
  'hktvmall.com',
  'openrice.com',
  'github.com',
  'gitlab.com',
  'stackoverflow.com',
  'reddit.com',
  'wikipedia.org',
  'telegram.org',
  't.me',
  'signal.org',
  'wechat.com',
  'qq.com',
  'weixin.qq.com',
  'baidu.com',
  'zhihu.com',
  'weibo.com',
  '163.com',
  '126.com',
  'sina.com.cn',
  'alipay.com',
  'rebrand.ly',
  'shorturl.at',
  'tiny.cc',
  's.id',
  'v.gd',
  'flowcode.com',
  'scanned.page',
]);

const SHARED_HOSTS = new Set([
  '000webhostapp.com',
  'github.io',
  'gitlab.io',
  'medium.com',
  'blogspot.com',
  'wordpress.com',
  'weebly.com',
  'wixsite.com',
  'netlify.app',
  'vercel.app',
  'herokuapp.com',
  'firebaseapp.com',
  'web.app',
  'azurewebsites.net',
  'amazonaws.com',
  'cloudfront.net',
  'workers.dev',
  'pages.dev',
  'glitch.me',
  'ngrok.io',
  'ngrok-free.app',
  'duckdns.org',
  'no-ip.com',
  'ddns.net',
  'blogspot.hk',
  'sites.google.com',
  'googleapis.com',
  'sharepoint.com',
  'onedrive.live.com',
]);

function normalizeFeedHost(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\*\./, '')
    .replace(/^\./, '')
    .replace(/\.+$/, '');
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function isValidHostname(host) {
  return Boolean(
    host &&
      host.length <= 253 &&
      host.includes('.') &&
      !host.startsWith('.') &&
      !host.endsWith('.') &&
      !host.includes('..') &&
      /^[a-z0-9.-]+$/.test(host),
  );
}

function isPublicSuffixHost(host) {
  if (!host || !host.includes('.')) return true;
  const parsed = psl.parse(host);
  if (!parsed || 'error' in parsed) return true;
  // Unknown TLDs (e.g. .example) are not delegated public suffixes; keep them
  // for compatibility, but drop listed suffixes such as com.hk and co.uk.
  return Boolean(parsed.listed && !parsed.domain);
}

function isLegitPlatformHost(host) {
  if (LEGIT_PLATFORM_HOSTS.has(host)) return true;
  if (host.startsWith('www.') && LEGIT_PLATFORM_HOSTS.has(host.slice(4))) return true;
  return LEGIT_PLATFORM_HOSTS.has(`www.${host}`);
}

function isSafeFeedHost(hostname) {
  const host = normalizeFeedHost(hostname);
  if (!isValidHostname(host)) return false;
  if (SHARED_HOSTS.has(host) || isLegitPlatformHost(host)) return false;
  if (isAllowlistedHost(host)) return false;
  if (isPublicSuffixHost(host)) return false;
  return true;
}

/** Minimal CSV row parser (quoted fields, escaped quotes). */
function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function hostFromUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname || null;
  } catch {
    return null;
  }
}

/**
 * Parse a feed address safely: accepts full URLs, scheme-less domains and
 * common defanged spellings (hxxps://, hxxs://, [-], [.], (.), [dot]) without ever trusting
 * raw text as a hostname.
 */
function hostFromFeedToken(raw) {
  let value = String(raw == null ? '' : raw).trim();
  if (!value) return null;
  value = value.replace(/^[\s<"']+/, '').replace(/[\s>"']+$/, '');
  if (!value) return null;
  value = value
    .replace(/^hxxps(?=[:[])/i, 'https')
    .replace(/^hxxs(?=[:[])/i, 'https')
    .replace(/^hxxp(?=[:[])/i, 'http')
    .replace(/\[(?:\.|dot)\]/gi, '.')
    .replace(/\((?:\.|dot)\)/gi, '.')
    .replace(/\{(?:\.|dot)\}/gi, '.')
    .replace(/\[-\]/g, '-')
    .replace(/\[:\/\/\]/g, '://')
    .replace(/\[:\]/g, ':')
    .replace(/\[\/\]/g, '/');
  if (value.startsWith('//')) value = `https:${value}`;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^:]+:\d+(?:[/?#]|$)/i.test(value)) {
      return null;
    }
    value = `https://${value}`;
  }
  const host = normalizeFeedHost(hostFromUrl(value));
  return host || null;
}

function hostsFromPhishTank(csv) {
  const rows = [];
  const lines = String(csv).split(/\r?\n/);
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const fields = parseCsvLine(line);
    if (fields.length < 8) continue;
    const [id, url,, submissionTime, verified,, online] = fields;
    if (verified !== 'yes' || online !== 'yes') continue;
    const host = normalizeFeedHost(hostFromUrl(url));
    if (!host || !isSafeFeedHost(host)) continue;
    rows.push({ host, submissionTime, id });
  }
  // Newest first; dedupe keeps the most recent copy of each host.
  rows.sort((a, b) => (a.submissionTime < b.submissionTime ? 1 : -1));
  const seen = new Set();
  const hosts = [];
  for (const row of rows) {
    if (seen.has(row.host)) continue;
    seen.add(row.host);
    hosts.push(row.host);
  }
  return hosts;
}

function hkmaRecordsFromPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('HKMA API returned a non-object payload');
  }
  const header = payload.header;
  if (header && typeof header === 'object' && header.success === false) {
    const detail = header.err_msg || header.err_code || 'unknown error';
    throw new Error(`HKMA API error: ${detail}`);
  }
  const result = payload.result;
  if (Array.isArray(result)) return result;
  if (result && typeof result === 'object' && Array.isArray(result.records)) {
    return result.records;
  }
  if (Array.isArray(payload.records)) return payload.records;
  return [];
}

function hkmaTotalFromPayload(payload) {
  const result = payload && payload.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  for (const key of ['total', 'total_records', 'total_count']) {
    const value = result[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function hkmaAddressTokens(record) {
  if (typeof record === 'string') return [record];
  if (!record || typeof record !== 'object') return [];
  const value = record.fraud_website_address;
  if (Array.isArray(value)) return value.flatMap(hkmaAddressTokens);
  if (typeof value !== 'string') return [];
  return value
    .split(/[\s,;]+/)
    .map((token) => token.trim())
    .filter(Boolean);
}

function collectHkmaRecords(records, hosts, seen, maxHosts) {
  for (const record of records) {
    for (const token of hkmaAddressTokens(record)) {
      if (hosts.length >= maxHosts) return;
      const host = hostFromFeedToken(token);
      if (!host || !isSafeFeedHost(host) || seen.has(host)) continue;
      seen.add(host);
      hosts.push(host);
    }
  }
}

function hostsFromHkmaPayload(payload) {
  const hosts = [];
  const seen = new Set();
  collectHkmaRecords(hkmaRecordsFromPayload(payload), hosts, seen, Infinity);
  return hosts;
}

function hostsFromPhishingDatabase(text, limit = Infinity) {
  const hosts = [];
  const seen = new Set();
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const token = trimmed.split(/\s+/)[0];
    const host = hostFromFeedToken(token);
    if (!host || !isSafeFeedHost(host) || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Infinity;
  if (!Number.isFinite(cap) || hosts.length <= cap) return hosts;
  const sampled = [];
  for (let i = 0; i < cap; i += 1) {
    sampled.push(hosts[Math.floor((i * hosts.length) / cap)]);
  }
  return sampled;
}

async function fetchPhishTankHosts(options = {}) {
  const url = options.url || PHISHTANK_CSV_URL;
  const fetchImpl = options.fetchImpl || fetch;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(120000) });
  if (!res || !res.ok) throw new Error(`PhishTank HTTP ${res ? res.status : 'no response'}`);
  const csv = await res.text();
  return hostsFromPhishTank(csv).slice(0, options.maxHosts || Infinity);
}

async function fetchHkmaHosts(options = {}) {
  const url = options.url || HKMA_FRAUD_SCAMS_URL;
  const fetchImpl = options.fetchImpl || fetch;
  const pageSize = Math.min(
    positiveInt(options.pageSize, DEFAULT_HKMA_PAGE_SIZE),
    MAX_HKMA_PAGE_SIZE,
  );
  const maxPages = options.maxPages || DEFAULT_HKMA_MAX_PAGES;
  const maxHosts = options.maxHosts || Infinity;
  const hosts = [];
  const seen = new Set();
  let offset = 0;
  /** @type {number | null} */
  let total = null;
  for (let page = 0; page < maxPages && hosts.length < maxHosts; page += 1) {
    const pageUrl = new URL(url);
    pageUrl.searchParams.set('offset', String(offset));
    pageUrl.searchParams.set('limit', String(pageSize));
    const res = await fetchImpl(pageUrl.toString(), {
      signal: AbortSignal.timeout(120000),
    });
    if (!res || !res.ok) throw new Error(`HKMA API HTTP ${res ? res.status : 'no response'}`);
    const payload = await res.json();
    const records = hkmaRecordsFromPayload(payload);
    const pageTotal = hkmaTotalFromPayload(payload);
    if (pageTotal != null) total = pageTotal;
    collectHkmaRecords(records, hosts, seen, maxHosts);
    if (!records.length) break;
    offset += records.length;
    if (total != null && offset >= total) break;
    if (records.length < pageSize) break;
  }
  return hosts;
}

async function fetchPhishingDatabaseHosts(options = {}) {
  const url = options.url || PHISHING_DATABASE_URL;
  const fetchImpl = options.fetchImpl || fetch;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(120000) });
  if (!res || !res.ok) {
    throw new Error(`Phishing.Database HTTP ${res ? res.status : 'no response'}`);
  }
  const text = await res.text();
  return hostsFromPhishingDatabase(text, options.maxHosts || Infinity);
}

/**
 * Round-robin merge keeps every enabled source represented when the global cap
 * is smaller than the sum of the feeds, while deduping shared hosts in favor
 * of the first source that listed them.
 */
function mergeThreatFeeds(sourceResults, options = {}) {
  const maxHosts = positiveInt(options.maxHosts, DEFAULT_MAX_HOSTS);
  const seen = new Set();
  const hosts = [];
  const includedById = new Map();
  const nextIndex = new Map();
  for (const source of sourceResults) {
    includedById.set(source.id, 0);
    nextIndex.set(source.id, 0);
  }
  let added = true;
  while (hosts.length < maxHosts && added) {
    added = false;
    for (const source of sourceResults) {
      if (hosts.length >= maxHosts) break;
      const list = source.hosts || [];
      let index = nextIndex.get(source.id) || 0;
      while (index < list.length) {
        const host = normalizeFeedHost(list[index]);
        index += 1;
        nextIndex.set(source.id, index);
        if (!host || seen.has(host)) continue;
        seen.add(host);
        hosts.push(host);
        includedById.set(source.id, (includedById.get(source.id) || 0) + 1);
        added = true;
        break;
      }
    }
  }
  return { hosts, includedById };
}

function atomicWriteJson(outPath, payload, fsImpl = fs) {
  const tmp = `${outPath}.${process.pid}.tmp`;
  fsImpl.mkdirSync(path.dirname(outPath), { recursive: true });
  /** @type {number | null} */
  let fd = null;
  try {
    fd = fsImpl.openSync(tmp, 'w');
    fsImpl.writeFileSync(fd, `${JSON.stringify(payload, null, 1)}\n`);
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    fsImpl.renameSync(tmp, outPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch { /* best-effort close */ }
    }
    try {
      fsImpl.unlinkSync(tmp);
    } catch { /* best-effort temp cleanup */ }
    throw err;
  }
}

const SOURCE_DEFINITIONS = [
  {
    id: 'phishtank',
    name: 'PhishTank',
    defaultUrl: PHISHTANK_CSV_URL,
    urlEnv: 'PHISHTANK_CSV_URL',
    attribution: 'PhishTank online-valid.csv (verified=yes, online=yes; newest first)',
    license: 'PhishTank free public feed (see PhishTank terms of use)',
    fetch(options) {
      return fetchPhishTankHosts(options);
    },
  },
  {
    id: 'hkma',
    name: 'HKMA Fraudulent Bank Scams (DATA.GOV.HK)',
    defaultUrl: HKMA_FRAUD_SCAMS_URL,
    urlEnv: 'HKMA_FRAUD_SCAMS_URL',
    attribution: 'Hong Kong Monetary Authority (HKMA) via DATA.GOV.HK — Fraudulent Bank Scams API',
    license: 'DATA.GOV.HK Terms of Use',
    fetch(options) {
      return fetchHkmaHosts(options);
    },
  },
  {
    id: 'phishing-database',
    name: 'Phishing.Database',
    defaultUrl: PHISHING_DATABASE_URL,
    urlEnv: 'PHISHING_DATABASE_URL',
    attribution: 'Phishing.Database — phishing-domains-ACTIVE.txt',
    license: 'MIT License',
    fetch(options) {
      return fetchPhishingDatabaseHosts(options);
    },
  },
];

const ALL_SOURCE_IDS = SOURCE_DEFINITIONS.map((source) => source.id);

function parseEnabledSources(raw) {
  if (!raw || !String(raw).trim()) return new Set(ALL_SOURCE_IDS);
  const known = new Set(ALL_SOURCE_IDS);
  const requested = String(raw)
    .split(',')
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  if (!requested.length) return new Set(ALL_SOURCE_IDS);
  const unknown = [...new Set(requested.filter((id) => !known.has(id)))];
  if (unknown.length) {
    throw new Error(
      `unknown THREAT_FEED_SOURCES value(s): ${unknown.join(', ')} ` +
        `(valid sources: ${ALL_SOURCE_IDS.join(', ')})`,
    );
  }
  return new Set(requested);
}

function parseCliArgs(argv) {
  let outPath = null;
  let allowPartial = false;
  for (const arg of argv) {
    if (arg === '--allow-partial') allowPartial = true;
    else if (!arg.startsWith('--') && !outPath) outPath = arg;
  }
  return { outPath, allowPartial };
}

async function updateThreatFeeds(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const maxHosts = positiveInt(env.THREAT_FEED_MAX_HOSTS, DEFAULT_MAX_HOSTS);
  const cli = parseCliArgs(options.argv || process.argv.slice(2));
  const outPath =
    options.outPath || cli.outPath || env.THREAT_FEED_HOSTS_OUT || DEFAULT_OUT;
  const allowPartial =
    options.allowPartial === undefined ? cli.allowPartial : Boolean(options.allowPartial);
  const log = options.log || ((message) => process.stdout.write(`${message}\n`));
  const warn = options.warn || ((message) => process.stderr.write(`${message}\n`));
  const enabled = parseEnabledSources(env.THREAT_FEED_SOURCES);
  const sourceResults = [];
  const metadata = [];
  const failedSources = [];

  for (const def of SOURCE_DEFINITIONS) {
    if (!enabled.has(def.id)) continue;
    const url = env[def.urlEnv] || def.defaultUrl;
    const entry = {
      id: def.id,
      name: def.name,
      url,
      attribution: def.attribution,
      license: def.license,
      fetched: 0,
      included: 0,
    };
    try {
      log(`fetching ${def.id}: ${url}`);
      const hosts = await def.fetch({
        url,
        fetchImpl,
        env,
        maxHosts,
        pageSize: positiveInt(env.HKMA_FRAUD_PAGE_SIZE, DEFAULT_HKMA_PAGE_SIZE),
        maxPages: positiveInt(env.HKMA_FRAUD_MAX_PAGES, DEFAULT_HKMA_MAX_PAGES),
      });
      entry.fetched = hosts.length;
      sourceResults.push({ id: def.id, hosts });
      if (!hosts.length) {
        entry.error = 'returned zero usable hosts';
        failedSources.push(def.id);
        warn(`update-threat-feeds: ${def.id} failed: ${entry.error}`);
      } else {
        log(`${def.id}: ${hosts.length} safe hosts`);
      }
    } catch (err) {
      entry.error = err && err.message ? err.message : String(err);
      failedSources.push(def.id);
      warn(`update-threat-feeds: ${def.id} failed: ${entry.error}`);
    }
    metadata.push(entry);
  }

  if (!sourceResults.length) {
    throw new Error('all enabled threat-feed sources failed; refusing to write');
  }
  const merged = mergeThreatFeeds(sourceResults, { maxHosts });
  if (!merged.hosts.length) {
    throw new Error('feed produced zero hosts; refusing to write');
  }
  if (failedSources.length && !allowPartial) {
    const detail = metadata
      .filter((entry) => failedSources.includes(entry.id))
      .map((entry) => `${entry.id}: ${entry.error}`)
      .join('; ');
    throw new Error(
      `threat-feed source(s) failed: ${detail}; refusing to write partial snapshot ` +
        '(pass --allow-partial to override)',
    );
  }
  for (const entry of metadata) {
    entry.included = merged.includedById.get(entry.id) || 0;
  }
  const used = metadata.filter((entry) => entry.included > 0).map((entry) => entry.name);
  const payload = {
    generated_at: new Date().toISOString(),
    source: `merged offline threat feeds (${used.join(', ')})`,
    sources: metadata,
    failed_sources: failedSources,
    count: merged.hosts.length,
    hosts: merged.hosts,
  };
  atomicWriteJson(outPath, payload);
  log(`wrote ${merged.hosts.length} hosts to ${outPath}`);
  return payload;
}

async function main() {
  await updateThreatFeeds();
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`update-threat-feeds: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  hostsFromPhishTank,
  hostsFromHkmaPayload,
  hostsFromPhishingDatabase,
  fetchPhishTankHosts,
  fetchHkmaHosts,
  fetchPhishingDatabaseHosts,
  hostFromFeedToken,
  isSafeFeedHost,
  isPublicSuffixHost,
  mergeThreatFeeds,
  atomicWriteJson,
  updateThreatFeeds,
  parseEnabledSources,
  parseCliArgs,
  parseCsvLine,
  normalizeFeedHost,
  SHARED_HOSTS,
  LEGIT_PLATFORM_HOSTS,
  PHISHTANK_CSV_URL,
  HKMA_FRAUD_SCAMS_URL,
  PHISHING_DATABASE_URL,
};
