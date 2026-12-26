'use strict';

/**
 * Class-wide invariant tests for Rank 4:
 * URL / Host Extraction, Normalization & Masking Parity.
 *
 * Shares test/support/url-parity-fixtures.json with test_url_parity_invariants.py
 * so lib/core/url-extract.js, lib/core/pii-xxx.js, test/support/mask-spans-stub.js,
 * mask_spans.py, lib/pipeline/link-rules.js, lib/store/malicious-hosts.js, and lib/core/block-policy.js
 * stay in lockstep.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractUrlCandidates } = require('./core/url-extract');
const { applyXxx, classifyPiiText } = require('./core/pii-xxx');
const {
  matchLinkScam,
  officialHosts,
  nonOfficialHostSpans,
  curatedMaliciousSpans,
} = require('./pipeline/link-rules');
const {
  hostMatchesMalicious,
  matchMaliciousHostInCandidates,
} = require('./store/malicious-hosts');
const { blockEligibility, applyBlockPolicy } = require('./core/block-policy');
const { maskOneForLlm } = require('./pipeline/context-llm');
const { findMaskSpans } = require('../test/support/mask-spans-stub');

const FIXTURES = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'test', 'support', 'url-parity-fixtures.json'), 'utf8'),
);

describe('URL extraction, normalization & masking parity invariants', () => {
  it('every extracted URL with path/query/userinfo is masked by mask-spans-stub and maskOneForLlm', () => {
    for (const tc of FIXTURES.maskingCases) {
      const candidates = extractUrlCandidates(tc.text);
      assert.ok(candidates.length >= 1, `url-extract missed: ${tc.name} (${tc.text})`);
      assert.equal(
        candidates[0].url.hostname,
        tc.expectedHost,
        `unexpected host for ${tc.name}: ${candidates[0].url.hostname}`,
      );

      const spans = findMaskSpans(tc.text);
      assert.ok(
        spans.some((s) => s.label === 'url'),
        `mask-spans-stub produced no url span for ${tc.name}: ${JSON.stringify(spans)}`,
      );

      if (tc.forbidAccountSpanOn) {
        const badAccount = spans.find(
          (s) =>
            s.label === 'account' &&
            tc.text.slice(s.start, s.end).toLowerCase().includes(tc.forbidAccountSpanOn),
        );
        assert.equal(
          badAccount,
          undefined,
          `mask-spans-stub misclassified scheme as account for ${tc.name}: ${JSON.stringify(badAccount)}`,
        );
      }

      const maskedRaw = applyXxx(tc.text, spans);
      const maskedLlm = maskOneForLlm(tc.text, spans);

      for (const secret of tc.mustMask) {
        assert.equal(
          maskedRaw.includes(secret),
          false,
          `mask-spans-stub leaked "${secret}" in ${tc.name}: ${maskedRaw}`,
        );
        assert.equal(
          maskedLlm.includes(secret),
          false,
          `maskOneForLlm leaked "${secret}" in ${tc.name}: ${maskedLlm}`,
        );
      }

      for (const kept of tc.mustKeep || []) {
        assert.equal(
          maskedRaw.includes(kept),
          true,
          `mask-spans-stub dropped "${kept}" in ${tc.name}: ${maskedRaw}`,
        );
        assert.equal(
          maskedLlm.includes(kept),
          true,
          `maskOneForLlm dropped "${kept}" in ${tc.name}: ${maskedLlm}`,
        );
      }

      if (tc.official) {
        const off = officialHosts(tc.text);
        assert.ok(
          off.some((hit) => hit.host === tc.expectedHost),
          `officialHosts missed ${tc.expectedHost} in ${tc.name}`,
        );
      }
    }
  });

  it('classifyPiiText classifies normalized, full-width, single-slash, and ideographic URLs and emails accurately', () => {
    for (const tc of FIXTURES.classificationCases) {
      assert.equal(
        classifyPiiText(tc.text),
        tc.expected,
        `classifyPiiText(${JSON.stringify(tc.text)})`,
      );
    }
  });

  it('query-string decoy hosts never match as the URL host while still being masked', () => {
    for (const tc of FIXTURES.queryDecoyCases) {
      const candidates = extractUrlCandidates(tc.text);
      assert.equal(candidates.length, 1, `expected 1 outer candidate for ${tc.text}`);
      assert.equal(candidates[0].url.hostname, tc.outerHost);

      const mal = matchMaliciousHostInCandidates(candidates, { hosts: [tc.decoyHost] });
      assert.equal(mal.hit, false, `decoy host ${tc.decoyHost} matched as outer host in ${tc.text}`);

      const off = officialHosts(tc.text);
      assert.ok(
        off.some((hit) => hit.host === tc.outerHost),
        `officialHosts missed ${tc.outerHost} in ${tc.text}`,
      );

      const hostSpans = nonOfficialHostSpans(tc.text);
      assert.ok(
        hostSpans.some((s) => tc.text.slice(s.start, s.end).includes(tc.decoyHost)),
        `nonOfficialHostSpans failed to mask nested decoy ${tc.decoyHost} in ${tc.text}`,
      );
    }
  });

  it('punycode and Unicode hostnames match identically across extraction, blocklist, and masking', () => {
    for (const pair of FIXTURES.punycodeUnicodePairs) {
      const [pCand] = extractUrlCandidates(pair.punycodeUrl);
      const [uCand] = extractUrlCandidates(pair.unicodeUrl);
      assert.equal(pCand.url.hostname, uCand.url.hostname);

      for (const hosts of [[pair.punycodeHost], [pair.unicodeHost]]) {
        assert.equal(
          Boolean(hostMatchesMalicious(pCand.url.hostname, hosts)),
          true,
          `punycode host failed against ${JSON.stringify(hosts)}`,
        );
        assert.equal(
          Boolean(hostMatchesMalicious(uCand.url.hostname, hosts)),
          true,
          `unicode host failed against ${JSON.stringify(hosts)}`,
        );
        const pMal = matchMaliciousHostInCandidates([pCand], { hosts });
        const uMal = matchMaliciousHostInCandidates([uCand], { hosts });
        assert.equal(pMal.hit, true);
        assert.equal(uMal.hit, true);
        assert.equal(pMal.id, uMal.id);
        assert.equal(curatedMaliciousSpans(pair.punycodeUrl, { hosts }).length, 1);
        assert.equal(curatedMaliciousSpans(pair.unicodeUrl, { hosts }).length, 1);
      }

      const pMasked = applyXxx(pair.punycodeUrl, findMaskSpans(pair.punycodeUrl));
      const uMasked = applyXxx(pair.unicodeUrl, findMaskSpans(pair.unicodeUrl));
      assert.equal(pMasked.includes('secret-token'), false);
      assert.equal(uMasked.includes('secret-token'), false);
    }
  });

  it('blocklisted email domains stay archive-only and never return action block', () => {
    for (const tc of FIXTURES.emailPolicyCases) {
      const candidates = extractUrlCandidates(tc.text);
      const mal = matchMaliciousHostInCandidates(candidates, { hosts: [tc.maliciousHost] });
      assert.equal(mal.hit, true, `email host missed: ${tc.text}`);
      assert.equal(mal.id, 'malicious_email_host', `email hit must be malicious_email_host: ${tc.text}`);

      const elig = blockEligibility({
        savedContact: false,
        heuristic: mal,
        env: { BLOCK_ENABLED: 'true' },
      });
      assert.equal(elig, null, `blocklisted email must never be block-eligible: ${tc.text}`);

      const applied = applyBlockPolicy(
        { action: 'archive', reason: 'context_llm', archiveReason: 'context_llm' },
        { savedContact: false, heuristic: mal, env: { BLOCK_ENABLED: 'true' } },
      );
      assert.equal(applied.action, 'archive');
      assert.notEqual(applied.action, 'block');
    }
  });

  it('fake bare TLDs do not trigger link-scam heuristics or official-host hits', () => {
    for (const text of FIXTURES.fakeBareTldCases) {
      assert.equal(matchLinkScam(text).hit, false, `fake bare TLD triggered matchLinkScam: ${text}`);
      assert.deepEqual(officialHosts(text), [], `fake bare TLD matched officialHosts: ${text}`);
    }
  });

  it('trailing defanged scheme text is handled without crashing url normalization', () => {
    for (const text of FIXTURES.trailingDefangCases) {
      assert.deepEqual(extractUrlCandidates(text), [], text);
      assert.equal(
        findMaskSpans(text).some((span) => span.label === 'url'),
        false,
        text,
      );
      assert.equal(matchLinkScam(text).hit, false, text);
    }
  });
});
