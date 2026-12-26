// @ts-check
'use strict';

/** Official-host allowlist and brand-lookalike detection. */

const { hostnameOf } = require('../store/malicious-hosts');

const ALLOWED_SUFFIXES = [
  'whatsapp.com',
  'wa.me',
  'sf-express.com',
  'hsbc.com',
  'hsbc.co.uk',
  'hsbc.com.au',
  'hsbc.com.cn',
  'hsbc.com.hk',
  'hsbc.com.sg',
  // Country sites listed at https://www.hsbc.com/contact-us
  'hsbc.ae',
  'hsbc.bank.in',
  'hsbc.be',
  'hsbc.bm',
  'hsbc.ch',
  'hsbc.cl',
  'hsbc.co.id',
  'hsbc.co.il',
  'hsbc.co.in',
  'hsbc.co.jp',
  'hsbc.co.kr',
  'hsbc.co.mu',
  'hsbc.co.nz',
  'hsbc.co.om',
  'hsbc.co.th',
  'hsbc.com.bd',
  'hsbc.com.bh',
  'hsbc.com.eg',
  'hsbc.com.kw',
  'hsbc.com.lk',
  'hsbc.com.mo',
  'hsbc.com.mt',
  'hsbc.com.mx',
  'hsbc.com.my',
  'hsbc.com.ph',
  'hsbc.com.qa',
  'hsbc.com.tr',
  'hsbc.com.tw',
  'hsbc.com.uy',
  'hsbc.com.vn',
  'hsbc.cz',
  'hsbc.de',
  'hsbc.es',
  'hsbc.fr',
  'hsbc.ie',
  'hsbc.it',
  'hsbc.lk',
  'hsbc.lu',
  'hsbc.nl',
  'hsbc.om',
  'hsbc.pl',
  'hsbc.uk',
  'hangseng.com',
  'payme.hsbc',
  'payme.hsbc.com.hk',
  'bochk.com',
  'bochk.com.hk',
  'boc.cn',
  'boc.com.cn',
  'bankofchina.com',
  'dbs.com',
  'dbs.com.hk',
  'dbs.com.sg',
  'dbs.com.cn',
  'dbs.com.tw',
  'standardchartered.com',
  'standardchartered.com.hk',
  'standardchartered.com.sg',
  'sc.com',
  'sc.com.hk',
  'sc.com.sg',
  'citibank.com',
  'citibank.com.hk',
  'citibank.com.sg',
  'citibank.com.tw',
  'citi.com',
  'citi.com.hk',
  'octopus.com.hk',
  'alipay.com',
  'alipayhk.com',
  'gov.hk',
  'hketoll.gov.hk',
  'hongkongpost.hk',
  'carousell.com',
  'carousell.com.hk',
  'carousell.sg',
  'carousell.ph',
];

/** Brand subdomains on these hosts are other people's sites, not lookalikes. */
const PUBLIC_HOST_SUFFIXES = ['github.io', 'medium.com', 'blogspot.com'];

/**
 * Unrelated organisations whose real name is also a brand label here. They are not
 * lookalikes, but they are not official hosts of our brands either.
 */
const NAMESAKE_SUFFIXES = ['octopus.energy', 'octopus.com', 'sc.edu', 'sc.mufg.jp'];

/** Edit distance only for names long enough that one typo is still the brand. */
const MIN_EDIT_LENGTH = 6;

const BRANDS = [
  'whatsapp',
  'sfexpress',
  'sf-express',
  'hsbc',
  'hangseng',
  'payme',
  'bochk',
  'dbs',
  'standardchartered',
  'standard-chartered',
  'sc',
  'citibank',
  'octopus',
  'alipay',
  'alipayhk',
  'hketoll',
  'hongkongpost',
  'hkpost',
  'govhk',
  'hkgov',
  'carousell',
  'bankofchina',
];

const HIGH_SPECIFICITY_PHISHING_AFFIXES = [
  'verify',
  'secure',
  'security',
  'login',
  'signin',
  'auth',
  'banking',
  'ebanking',
  'wallet',
  'pay',
  'hk',
];

const GENERIC_PHISHING_AFFIXES = [
  'online',
  'support',
  'alert',
  'update',
  'account',
  'service',
  'center',
  'centre',
  'portal',
  'confirm',
  'check',
  'refund',
  'parcel',
  'customs',
  'toll',
  'app',
  'help',
];

const INSTITUTIONAL_LABEL_PAIRS = [
  ['gov', 'hk'],
  ['wa', 'me'],
  ['boc', 'cn'],
  ['boc', 'hk'],
];

const BRAND_TOKENS = BRANDS.map((brand) => brand.replace(/-/g, ''));
const BRAND_TOKEN_SET = new Set(BRAND_TOKENS);
const CONCATENATED_BRAND_TOKENS = new Set();
for (const brand of BRAND_TOKENS) {
  if (brand.length < 3) continue;
  for (const affix of HIGH_SPECIFICITY_PHISHING_AFFIXES) {
    CONCATENATED_BRAND_TOKENS.add(`${brand}${affix}`);
    CONCATENATED_BRAND_TOKENS.add(`${affix}${brand}`);
  }
  if (brand.length >= 4) {
    for (const affix of GENERIC_PHISHING_AFFIXES) {
      CONCATENATED_BRAND_TOKENS.add(`${brand}${affix}`);
      CONCATENATED_BRAND_TOKENS.add(`${affix}${brand}`);
    }
  }
}
const HOMOGLYPH_RE = /[\u0430\u0410\u0435\u0415\u043e\u041e\u0440\u0420\u0441\u0421\u0443\u0423\u0456\u0406\u04bb\u04ba\u0455\u0405\u0458\u0408\u04cf\u03b1\u0391\u03bf\u039f\u03c1\u03a1\u03b9\u0399]/g;
const FORMAT_CHAR_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const ALLOWED_SUFFIX_MATCHER = {
  exact: new Set(ALLOWED_SUFFIXES),
  dotted: ALLOWED_SUFFIXES.map((suffix) => `.${suffix}`),
};
const PUBLIC_HOST_SUFFIX_MATCHER = {
  exact: new Set(PUBLIC_HOST_SUFFIXES),
  dotted: PUBLIC_HOST_SUFFIXES.map((suffix) => `.${suffix}`),
};

const NAMESAKE_SUFFIX_MATCHER = {
  exact: new Set(NAMESAKE_SUFFIXES),
  dotted: NAMESAKE_SUFFIXES.map((suffix) => `.${suffix}`),
};

const HOMOGLYPHS = {
  '\u0430': 'a',
  '\u0410': 'a',
  '\u0435': 'e',
  '\u0415': 'e',
  '\u043e': 'o',
  '\u041e': 'o',
  '\u0440': 'p',
  '\u0420': 'p',
  '\u0441': 'c',
  '\u0421': 'c',
  '\u0443': 'y',
  '\u0423': 'y',
  '\u0456': 'i',
  '\u0406': 'i',
  '\u04bb': 'h',
  '\u04ba': 'h',
  '\u0455': 's',
  '\u0405': 's',
  '\u0458': 'j',
  '\u0408': 'j',
  '\u04cf': 'l',
  '\u03b1': 'a',
  '\u0391': 'a',
  '\u03bf': 'o',
  '\u039f': 'o',
  '\u03c1': 'p',
  '\u03a1': 'p',
  '\u03b9': 'i',
  '\u0399': 'i',
};

function foldHomoglyphs(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(FORMAT_CHAR_RE, '')
    .replace(HOMOGLYPH_RE, (ch) => HOMOGLYPHS[ch] || ch)
    .toLowerCase();
}

function squash(value) {
  return foldHomoglyphs(value).replace(/[-_]/g, '');
}

function hostMatchesSuffix(hostname, matcher) {
  const host = hostnameOf(hostname);
  if (!host) return false;
  if (matcher.exact.has(host)) return true;
  for (const suffix of matcher.dotted) {
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

function isAllowlistedHost(hostname) {
  return hostMatchesSuffix(hostname, ALLOWED_SUFFIX_MATCHER);
}

function isPublicHost(hostname) {
  return hostMatchesSuffix(hostname, PUBLIC_HOST_SUFFIX_MATCHER);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a) return b.length;
  if (!b) return a.length;
  if (Math.abs(a.length - b.length) > 1) return 2;
  const row = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) row[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const tmp = row[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return row[b.length];
}

function exactBrandLabel(label) {
  const flat = squash(label);
  return BRAND_TOKEN_SET.has(flat);
}

/**
 * One hostname label, not a brand mentioned inside a longer word.
 * Hyphen/underscore-delimited brand tokens anywhere in the label match:
 * `secure-hsbc`, `login-payme`, `verify_hketoll` and `not-hangseng` all match,
 * while `bestwhatsapp` does not. One-character typos match only when both names
 * are at least 6 letters, so `whatspp` matches and `hsb` does not.
 */
function labelLooksLikeBrand(label) {
  const tokens = foldHomoglyphs(label)
    .split(/[-_]+/)
    .map((part) => part.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
  if (!tokens.length) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    let joined = '';
    for (let j = i; j < tokens.length; j += 1) {
      joined += tokens[j];
      if (BRAND_TOKEN_SET.has(joined)) return true;
      if (CONCATENATED_BRAND_TOKENS.has(joined)) return true;
      if (
        joined.length >= MIN_EDIT_LENGTH &&
        BRAND_TOKENS.some(
          (token) =>
            token.length >= MIN_EDIT_LENGTH &&
            Math.abs(joined.length - token.length) <= 1 &&
            levenshtein(joined, token) === 1,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function decodePart(value) {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function labelIsBrand(label) {
  return exactBrandLabel(label) || labelLooksLikeBrand(label);
}

function hasInstitutionalLabelPair(labels) {
  const folded = labels.map((label) => foldHomoglyphs(label));
  for (let i = 0; i < folded.length - 1; i += 1) {
    for (const [left, right] of INSTITUTIONAL_LABEL_PAIRS) {
      if (folded[i] === left && folded[i + 1] === right) return true;
    }
  }
  return false;
}

/**
 * `whatsapp.com@evil.com` puts the brand in the username.
 * `user:pass@whatsapp.com@evil.com` puts it in the password. A bare password
 * word is not a host, so `user:whatsapp@gmail.com` stays allowed.
 */
function userinfoLooksLikeBrand(url) {
  const destHost = hostnameOf(url.hostname);
  const labels = [];
  const user = decodePart(url.username);
  if (user) {
    const userHost = hostnameOf(user);
    if (!destHost || userHost !== destHost) {
      for (const segment of user.split('@')) {
        const segmentLabels = segment.split('.').filter(Boolean);
        labels.push(...segmentLabels);
        if (hasInstitutionalLabelPair(segmentLabels)) return true;
      }
    }
  }
  const pass = decodePart(url.password);
  if (pass) {
    for (const segment of pass.split('@')) {
      if (!segment.includes('.')) continue;
      if (destHost && hostnameOf(segment) === destHost) continue;
      const segmentLabels = segment.split(/[.:]/).filter(Boolean);
      labels.push(...segmentLabels);
      if (hasInstitutionalLabelPair(segmentLabels)) return true;
    }
  }
  return labels.filter(Boolean).some((label) => labelIsBrand(label));
}

function isLookalike(url) {
  if (userinfoLooksLikeBrand(url)) return true;
  if (isAllowlistedHost(url.hostname) || isPublicHost(url.hostname)) return false;
  if (hostMatchesSuffix(url.hostname, NAMESAKE_SUFFIX_MATCHER)) return false;
  const host = hostnameOf(url.hostname);
  const labels = host.split('.').filter(Boolean);
  return labels.some((label) => labelIsBrand(label)) || hasInstitutionalLabelPair(labels);
}

function lookalikeMatchKind(candidate) {
  if (candidate && candidate.email) return 'email_host';
  if (candidate && userinfoLooksLikeBrand(candidate.url)) return 'url_credentials';
  return 'url_host';
}

module.exports = {
  ALLOWED_SUFFIXES,
  PUBLIC_HOST_SUFFIXES,
  BRANDS,
  isAllowlistedHost,
  userinfoLooksLikeBrand,
  isLookalike,
  lookalikeMatchKind,
};
