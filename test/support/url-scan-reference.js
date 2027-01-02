'use strict';

/**
 * Reference for the linear URL scan in lib/core/url-extract-run-index.js.
 *
 * This is the quadratic scan that #429 replaced: collect every match, sort by
 * position, and rescan whenever a match is trimmed. It is too slow for
 * production but simple enough to trust, so the fuzz test compares both.
 * Hostname rules come from `deps`; only the scanning strategy is duplicated.
 */
function createReferenceScan({ urlStop, deps }) {
  const {
    EMAIL_RE,
    BARE_HOST_HEAD_G,
    isValidBareHostname,
    parseHttpUrl,
    stripTrailInfo,
    unparsedSchemeTailOffset,
  } = deps;
  const bareSource = BARE_HOST_HEAD_G.source.replaceAll('([/?#])?', `(?:[/?#][^${urlStop}]*)?`);
  const patterns = [
    { pattern: new RegExp(`https?:[/\\\\]+[^${urlStop}]+`, 'gi'), isScheme: true },
    { pattern: new RegExp(EMAIL_RE.source, EMAIL_RE.flags), bare: true, isEmail: true },
    { pattern: new RegExp(`(?:^|[^a-z0-9./-])((?:www\\.)[^${urlStop}]+)`, 'gi') },
    { pattern: new RegExp(bareSource, BARE_HOST_HEAD_G.flags), bare: true },
  ];

  function collectMatches(source, fromIndex) {
    const out = [];
    patterns.forEach(({ pattern, bare = false, isScheme = false, isEmail = false }, priority) => {
      pattern.lastIndex = Math.max(0, fromIndex - 1);
      for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
        const raw = match[1] || match[2] || match[0];
        const end = match.index + match[0].length;
        const start = isEmail ? match.index : end - raw.length;
        if (start >= fromIndex) {
          const email = isEmail || (!isScheme && source[start - 1] === '@' && !raw.includes('/'));
          out.push({
            raw,
            start,
            end,
            bare: bare && !(email && /^www\./i.test(raw)),
            email,
            priority,
            isScheme,
          });
        }
        if (pattern.lastIndex === match.index) pattern.lastIndex += 1;
      }
    });
    return out;
  }

  const byPosition = (a, b) => a.start - b.start || a.priority - b.priority;

  return function referenceScan(body, unparsedTails) {
    const found = [];
    let pending = collectMatches(body, 0).sort(byPosition);
    let consumedEnd = 0;
    while (pending.length) {
      const match = /** @type {any} */ (pending.shift());
      if (match.start < consumedEnd) continue;
      const { text, hasMalformedTail } = stripTrailInfo(match.raw);
      const url = parseHttpUrl(text);
      if (!url) {
        const tailOffset = match.isScheme ? unparsedSchemeTailOffset(match.raw) : -1;
        if (tailOffset > 0) {
          consumedEnd = match.end;
          unparsedTails.push({ start: match.start + tailOffset, end: match.end });
        }
        continue;
      }
      if (match.bare && !match.email && !isValidBareHostname(url)) continue;
      const end = match.end - (match.raw.length - text.length);
      consumedEnd = hasMalformedTail ? match.end : end;
      found.push({
        url,
        bare: match.bare,
        email: match.email,
        start: match.start,
        end,
        rawEnd: consumedEnd,
      });
      if (!hasMalformedTail && end < match.end) {
        pending = pending.concat(collectMatches(body.slice(0, match.end), end)).sort(byPosition);
      }
    }
    return found;
  };
}

module.exports = { createReferenceScan };
