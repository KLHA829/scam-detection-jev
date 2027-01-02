'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  extractUrlCandidates,
  extractUrls,
  officialHosts,
  matchLinkScam,
  matchObviousScam,
  matchMaliciousHostInText,
} = require('./pipeline/link-rules');
const { resetMaliciousHostsCache, reloadMaliciousHosts, loadMaliciousHosts } = require('./store/malicious-hosts');
const { processIncomingMessage } = require('./pipeline/handle-incoming');
const { createStubJevlikeClient } = require('../stub-jevlike');

describe('link rules', () => {
  it('routes curated malicious hosts (warnings and lures) through masked LLM review without leaking raw hostnames', async () => {
    const { primaryPathDeps, notScamLlmFetch, scamLlmFetch, llmChatResponse } = require('../test/support/test-llm');
    const warnings = [
      '慎防詐騙短訊 wsd-gov.com，切勿打開',
      'Update: Fake SMS going around with wsd-gov.com. Do not visit.',
      '小心假短訊：「請登入 https://wsd-gov.com/pay」，係假㗎',
      '【防騙提示】最近有騙徒假冒惠康網站 wellcome-hk.com 呃人買平嘢，千祈唔好撳入去！',
      '小心假網站 https://wsd-gov.com。若已轉發短訊，請更改密碼。',
      '小心假網站 https://wsd-gov.com。騙徒叫佢提供重設驗證碼，大家小心。',
      '小心假網站 https://wsd-gov.com，切勿隨意按此登入。',
      '小心假網站 https://wsd-gov.com，不要拖延聯絡銀行以免騙徒轉帳到其他戶口。',
      '小心假網站 https://wsd-gov.com，騙徒利用假網頁騙取付款。',
      'HKCERT alert: Fake Wellcome site wellcome-hk.com is offering too-good-to-be-true deals. Do not enter your card details.',
    ];
    for (const body of warnings) {
      const hit = matchLinkScam(body);
      assert.equal(hit.hit, true, body);
      assert.equal(hit.id, 'malicious_host', body);
      assert.equal(hit.archiveReason, null, body);
      for (const savedContact of [false, true]) {
        for (const context of [false, true]) {
          const calls = [];
          let capturedBody = null;
          const out = await processIncomingMessage(
            { type: 'chat', body, chatId: 'warning@c.us', savedContact },
            primaryPathDeps({
              env: {
                CONTEXT_LLM_ENABLED: String(context),
                LLM_REVIEW_COOLDOWN_MS: '0',
                LLM_REVIEW_MIN_CONFIDENCE: '0.7',
                BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
              },
              contextLlm: { enabled: context },
              maskClient: {
                maskMessages: async (messages) => {
                  calls.push('mask');
                  return createStubJevlikeClient().maskMessages(messages);
                },
              },
              fetchImpl: async (_url, opts) => {
                calls.push('llm');
                capturedBody = JSON.parse(opts.body);
                return context
                  ? llmChatResponse({ action: 'no_action', confidence: 0.9 })()
                  : notScamLlmFetch()();
              },
              archiveChat: async () => calls.push('archive'),
              blockContact: async () => {
                calls.push('block');
                return { renamed: true, blocked: true, muted: true, errors: [] };
              },
            }),
          );
          assert.equal(out.decision.action, 'ignore', body);
          assert.deepEqual(calls, ['mask', 'llm'], body);
          const sys = capturedBody.messages.find((m) => m.role === 'system').content;
          const usr = capturedBody.messages.find((m) => m.role === 'user').content;
          assert.match(sys, /confirmed malicious-host list/i);
          assert.equal(sys.includes(hit.matchedHost), false, 'system prompt must not leak raw hostname');
          assert.equal(usr.includes(hit.matchedHost), false, 'user prompt must not leak raw hostname');
          assert.match(usr, /XXX/);
        }
      }
    }

    // Confirmed lures with a curated malicious URL block unsaved contacts and defer saved contacts.
    const lures = [
      '請登入 https://wsd-gov.com 付款',
      '假網站 https://wsd-gov.com。別再等 即時按此登入。',
      '小心假網站，本行要求大家按此登入 https://wsd-gov.com',
      '假網站 https://wsd-gov.com。收到驗證碼後，請回覆。',
    ];
    for (const body of lures) {
      for (const savedContact of [false, true]) {
        for (const context of [false, true]) {
          const calls = [];
          const out = await processIncomingMessage(
            { type: 'chat', body, chatId: 'lure@c.us', savedContact },
            primaryPathDeps({
              env: {
                CONTEXT_LLM_ENABLED: String(context),
                LLM_REVIEW_COOLDOWN_MS: '0',
                LLM_REVIEW_MIN_CONFIDENCE: '0.7',
                BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
              },
              contextLlm: { enabled: context },
              maskClient: {
                maskMessages: async (messages) => {
                  calls.push('mask');
                  return createStubJevlikeClient().maskMessages(messages);
                },
              },
              fetchImpl: async () => {
                calls.push('llm');
                // Intentionally set strong: false in context mode to verify curated host acts on first contact.
                return context
                  ? llmChatResponse({ action: 'archive', strong: false, confidence: 0.9 })()
                  : scamLlmFetch()();
              },
              archiveChat: async () => calls.push('archive'),
              blockContact: async () => {
                calls.push('block');
                return { renamed: true, blocked: true, muted: true, errors: [] };
              },
              recordBlock: async () => {},
            }),
          );
          if (savedContact) {
            assert.equal(out.decision.action, 'archive', body);
            assert.equal(out.deferred, true, body);
            assert.deepEqual(calls, ['mask', 'llm'], body);
          } else {
            assert.equal(out.decision.action, 'block', body);
            assert.equal(out.decision.blockReason, 'malicious_host', body);
            assert.deepEqual(calls, ['mask', 'llm', 'block', 'archive'], body);
          }
        }
      }
    }

    // Confirmed malicious email domain archives without auto-blocking and carries email note.
    let emailSys = '';
    const emailCalls = [];
    const emailOut = await processIncomingMessage(
      { type: 'chat', body: '請聯絡 support@hutong.biz', chatId: 'email-lure@c.us', savedContact: false },
      primaryPathDeps({
        env: { CONTEXT_LLM_ENABLED: 'true', LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
        maskClient: createStubJevlikeClient(),
        fetchImpl: async (_url, opts) => {
          emailSys = JSON.parse(opts.body).messages.find((m) => m.role === 'system').content;
          return llmChatResponse({ action: 'archive', strong: false, confidence: 0.9 })();
        },
        archiveChat: async () => emailCalls.push('archive'),
        blockContact: async () => {
          emailCalls.push('block');
          return { renamed: true, blocked: true, muted: true, errors: [] };
        },
      }),
    );
    assert.equal(emailOut.heuristic.id, 'malicious_email_host');
    assert.equal(emailOut.decision.action, 'archive');
    assert.deepEqual(emailCalls, ['archive']);
    assert.match(emailSys, /email address on the operator's confirmed malicious-host list/i);
    assert.equal(emailSys.includes('hutong.biz'), false);
    assert.equal(String(emailOut.redacted || '').includes('hutong.biz'), false);

    // URL userinfo with commas/semicolons must preserve the real destination host.
    for (const sep of [',', ';']) {
      const listedUserinfo = `https://wsd-gov.com${sep}news@example.org/report`;
      assert.deepEqual(extractUrls(listedUserinfo).map((u) => u.hostname), ['example.org'], listedUserinfo);
      assert.equal(matchLinkScam(listedUserinfo).hit, false, listedUserinfo);

      const listedDest = `https://example.org${sep}news@wsd-gov.com`;
      assert.deepEqual(extractUrls(listedDest).map((u) => u.hostname), ['wsd-gov.com'], listedDest);
      assert.equal(matchLinkScam(listedDest).id, 'malicious_host', listedDest);
    }
    for (const glued of [
      'wsd-gov.com，切勿點擊',
      'https://wsd-gov.com，切勿點擊',
      'https://wsd-gov.com，請勿點擊/登入',
      'https://wsd-gov.com，切勿點擊，聯絡help@gmail.com',
    ]) {
      assert.equal(matchLinkScam(glued).id, 'malicious_host', glued);
    }
    assert.deepEqual(
      extractUrls('https://wsd-gov.com，切勿點擊，聯絡help@gmail.com').map((u) => u.hostname),
      ['wsd-gov.com', 'gmail.com'],
    );

    // Masking curated malicious hosts maps NFKC offsets back to original text accurately
    // without erasing adjacent warnings or shifting spans on balanced Unicode changes.
    const { maskOneForLlm } = require('./pipeline/context-llm');
    const { curatedMaliciousSpans } = require('./pipeline/link-rules');
    const { applyXxx } = require('./core/pii-xxx');
    assert.equal(maskOneForLlm('https://wsd-gov.com，請勿點擊…', []), 'XXX，請勿點擊…');
    assert.equal(maskOneForLlm('Cafe\u0301 https://wsd-gov.com o\u0301 …', []), 'Cafe\u0301 XXX o\u0301 …');
    assert.equal(maskOneForLlm('ㄱㅏ https://wsd-gov.com，請勿點擊', []), 'ㄱㅏ XXX，請勿點擊');
    assert.equal(maskOneForLlm('ㄱㅏㄱ https://wsd-gov.com，請勿點擊', []), 'ㄱㅏㄱ XXX，請勿點擊');
    assert.equal(maskOneForLlm('https://wsd-gov.com/ㄱㅏ/pay，請勿點擊', []), 'XXX，請勿點擊');
    assert.equal(maskOneForLlm('https://wsd-gov.com/path/ㄱㅏㄱ 切勿點擊', []), 'XXX 切勿點擊');
    assert.equal(maskOneForLlm('防騙提醒：假網站 https://wsd-gov.com/pay，切勿點擊。', []), '防騙提醒：假網站 XXX，切勿點擊。');
    assert.equal(maskOneForLlm('聯絡 "a，b"@hutong.biz 查詢', []), '聯絡 XXX 查詢');
    assert.equal(maskOneForLlm('ﬁ "support desk"@hutong.biz 切勿聯絡', []), 'ﬁ XXX 切勿聯絡');
    assert.equal(maskOneForLlm('ｈｔｔｐｓ：／／ｈｕｔｏｎｇ．ｂｉｚ查詢', []), 'XXX查詢');
    assert.equal(maskOneForLlm('睇 https://example.com/a', []), '睇 https://<URL_1>/a');
    assert.equal(maskOneForLlm('睇 bit.ly/abc', []), '睇 <URL_1>/abc');
    assert.equal(maskOneForLlm('PayMe 去 https://payme.hsbc', []), 'PayMe 去 https://payme.hsbc');
    assert.equal(
      maskOneForLlm('睇 bit.ly/redir?u=https://evil.com/x', []),
      '睇 <URL_1>/redir?u=https://<URL_2>/x',
    );
    assert.equal(
      maskOneForLlm('睇 bit.ly/redir?u=evil.com/x', []),
      '睇 <URL_1>/redir?u=<URL_2>/x',
    );
    assert.equal(
      maskOneForLlm('下載 https://evil.com/?file=invoice.exe', []),
      '下載 https://<URL_1>/?file=invoice.exe',
    );
    assert.equal(maskOneForLlm('睇 relay.com/r?u=gallery.museum', []), '睇 <URL_1>/r?u=<URL_2>');
    assert.equal(maskOneForLlm('睇 relay.com/r?u=github.io', []), '睇 <URL_1>/r?u=<URL_2>');
    assert.equal(
      maskOneForLlm('睇 relay.com/r?u=invoice.exe?next=https://evil.com/x', []),
      '睇 <URL_1>/r?u=invoice.exe?next=https://<URL_2>/x',
    );
    assert.equal(maskOneForLlm('聯絡 "a/b"@evil.com 查詢', []), '聯絡 "a/b"@<URL_1> 查詢');
    assert.equal(maskOneForLlm('聯絡 "https://x/y"@evil.com 查詢', []), '聯絡 "https://<PII_1>/y"@<URL_1> 查詢');
    assert.equal(maskOneForLlm('睇 relay.com/r?u=pages.dev', []), '睇 <URL_1>/r?u=<URL_2>');
    assert.equal(maskOneForLlm('睇 https://example.com：請勿點擊', []), '睇 https://<URL_1>：請勿點擊');
    assert.equal(maskOneForLlm('睇 https://example.com！請勿點擊', []), '睇 https://<URL_1>！請勿點擊');
    assert.equal(maskOneForLlm('睇 https://example.com）請勿點擊', []), '睇 https://<URL_1>）請勿點擊');
    for (const [input, expected] of [
      ['睇 https://example.com”請勿點擊', '睇 https://<URL_1>”請勿點擊'],
      ['睇 https://example.com’請勿點擊', '睇 https://<URL_1>’請勿點擊'],
      ['睇 https://example.com—請勿點擊', '睇 https://<URL_1>—請勿點擊'],
      ['睇 https://example.com…請勿點擊', '睇 https://<URL_1>…請勿點擊'],
      ['睇 https://example.com·請勿點擊', '睇 https://<URL_1>·請勿點擊'],
      ['睇 https://example.com～請勿點擊', '睇 https://<URL_1>～請勿點擊'],
      ['睇 https://example.com＆請勿點擊', '睇 https://<URL_1>＆請勿點擊'],
      ['睇 https://example.com［測試］', '睇 https://<URL_1>［測試］'],
      ['睇 https://example.com］請勿點擊', '睇 https://<URL_1>］請勿點擊'],
      ['睇 https://example.com^測試', '睇 https://<URL_1>^測試'],
      ['睇 https://example.com\\請勿點擊', '睇 https://<URL_1>\\請勿點擊'],
    ]) {
      assert.equal(maskOneForLlm(input, []), expected, input);
    }
    for (const gluedMalicious of [
      '睇 https://wsd-gov.com［注意］',
      '睇 https://wsd-gov.com｜注意',
    ]) {
      assert.equal(matchLinkScam(gluedMalicious).id, 'malicious_host', gluedMalicious);
      assert.equal(maskOneForLlm(gluedMalicious, []).includes('wsd-gov.com'), false, gluedMalicious);
    }
    for (const quotedEmail of [
      '聯絡 "https://payme.hsbc/login"@evil.com 查詢',
      '聯絡 "chan payme.hsbc/login"@evil.com 查詢',
      '聯絡 "https://payme.hsbc/login?a=b c"@evil.com 查詢',
      '聯絡 "https://wsd-gov.com/login"@evil.com 查詢',
      '聯絡 "https://secret-phish.com/login"@evil.com 查詢',
    ]) {
      const maskedEmail = maskOneForLlm(quotedEmail, []);
      assert.equal(maskedEmail.includes('payme.hsbc'), false, quotedEmail);
      assert.equal(maskedEmail.includes('wsd-gov.com'), false, quotedEmail);
      assert.equal(maskedEmail.includes('secret-phish.com'), false, quotedEmail);
      assert.equal(maskedEmail.includes('evil.com'), false, quotedEmail);
    }
    for (const [userinfoInput, expectedMasked] of [
      ['https://foo.evil.com@bar.evil.com/login', 'https://<URL_1>@<URL_2>/login'],
      ['https://wsd-gov.com@bar.evil.com/login', 'https://<URL_1>@<URL_2>/login'],
      ['https://user:foo.evil.com@bar.evil.com/login', 'https://user:<URL_1>@<URL_2>/login'],
      ['https://payme.hsbc@evil.com/login', 'https://<URL_1>@<URL_2>/login'],
    ]) {
      assert.equal(maskOneForLlm(userinfoInput, []), expectedMasked, userinfoInput);
    }
    assert.equal(maskOneForLlm('https://user@PayMe.HSBC:443/b', []), 'https://user@PayMe.HSBC:443/b');
    assert.ok(extractUrls('https://wsd-gov.com—測試.example.org/login')[0].hostname.endsWith('.example.org'));
    assert.ok(extractUrls('https://secure.com—登入.wsd-gov.com/login')[0].hostname.endsWith('.wsd-gov.com'));
    for (const idnNonListed of [
      'https://wsd-gov.com—測試.example.org/login',
      'https://wsd-gov.com·測試.example.org/login',
      'https://wsd-gov.com,測試.example.org/login',
    ]) {
      assert.equal(matchLinkScam(idnNonListed).hit, false, idnNonListed);
      const maskedIdn = maskOneForLlm(idnNonListed, []);
      assert.equal(maskedIdn.includes('example.org'), false, maskedIdn);
      assert.equal(maskedIdn.includes('wsd-gov.com'), false, maskedIdn);
    }
    const idnListed = 'https://secure.com—登入.wsd-gov.com/login';
    assert.equal(matchLinkScam(idnListed).id, 'malicious_host');
    assert.equal(matchLinkScam(idnListed).matchedHost, 'wsd-gov.com');
    assert.equal(maskOneForLlm(idnListed, []), 'XXX');

    const englishCaptionListed = 'https://wsd-gov.com,please verify your account';
    assert.equal(matchLinkScam(englishCaptionListed).id, 'malicious_host');
    assert.equal(maskOneForLlm(englishCaptionListed, []), 'XXX,please verify your account');

    assert.equal(matchLinkScam('https://payme.hsbc,thanks').hit, false);
    assert.equal(matchLinkScam('https://payme.hsbc,evil.com').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://payme.hsbc!x/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://payme.hsbc(1).evil.com/login').id, 'lookalike_domain');

    const { maskOneForLlm: maskForPortTest } = require('./pipeline/context-llm');
    assert.equal(maskForPortTest('https://example.com:99999,please', []), 'https://<URL_1>:99999,please');
    assert.equal(maskForPortTest('https://example.com:99999/login', []), 'https://<URL_1>:99999/login');
    assert.equal(maskForPortTest('https://example.com:65536', []), 'https://<URL_1>:65536');
    assert.equal(maskForPortTest('https://[::1]:99999/a', []), 'https://<PII_1>:99999/a');
    assert.equal(matchLinkScam('https://wsd-gov.com:99999,please').id, 'malicious_host');
    assert.equal(maskForPortTest('https://wsd-gov.com:99999,please', []), 'XXX:99999,please');
    const nestedOutOfRange = maskForPortTest('https://example.com:99999/?next=https://evil.com/login', []);
    assert.equal(nestedOutOfRange.includes('example.com'), false, nestedOutOfRange);
    assert.equal(nestedOutOfRange.includes('evil.com'), false, nestedOutOfRange);

    const { blockEligibility } = require('./core/block-policy');
    for (const fragmentTrap of [
      'https://example.com:65536/help#https://wsd-gov.com',
      'https://example.com:abc/help#https://wsd-gov.com',
      'https://example.com[a]/help#https://wsd-gov.com',
      'https://example.com:80;a/help#https://wsd-gov.com',
      'https://[::1]:99999/help#https://wsd-gov.com',
      'https://[bad]/help#https://wsd-gov.com',
    ]) {
      const heuristic = matchLinkScam(fragmentTrap);
      assert.equal(heuristic.hit, false, fragmentTrap);
      assert.equal(blockEligibility({ savedContact: false, heuristic }), null, fragmentTrap);
      const masked = maskForPortTest(fragmentTrap, []);
      assert.equal(masked.includes('wsd-gov.com'), false, `${fragmentTrap} -> ${masked}`);
      assert.equal(masked.includes('example.com'), false, `${fragmentTrap} -> ${masked}`);
    }
    for (const separateSecond of [
      'https://example.com,請瀏覽https://wsd-gov.com',
      'https://example.com:99999,https://wsd-gov.com',
      'https://example.com:443,www.wsd-gov.com/login',
      'https://example.com:443,wsd-gov.com/login',
      'https://example.com:443,https://wsd-gov.com/login',
    ]) {
      assert.equal(matchLinkScam(separateSecond).id, 'malicious_host', separateSecond);
      const masked = maskForPortTest(separateSecond, []);
      assert.equal(masked.includes('example.com'), false, `${separateSecond} -> ${masked}`);
      assert.equal(masked.includes('wsd-gov.com'), false, `${separateSecond} -> ${masked}`);
      assert.ok(masked.includes('XXX'), `${separateSecond} -> ${masked}`);
    }
    assert.equal(
      applyXxx(
        '查看 net.hk。foo.example。test，請勿點擊',
        curatedMaliciousSpans('查看 net.hk。foo.example。test，請勿點擊', { hosts: ['example.test'] }),
      ),
      '查看 XXX，請勿點擊',
    );
    assert.deepEqual(
      extractUrls('查看 net.hk。foo.example。Please click').map((u) => u.hostname),
      ['net.hk.foo.example'],
    );

    assert.deepEqual(
      extractUrlCandidates('https://www.google.com/search?q=don’t+visit+wsd-gov.com').map((c) => c.url.hostname),
      ['www.google.com'],
    );
    for (const close of ['”', '’', '」', '』']) {
      assert.equal(extractUrlCandidates(`https://wsd-gov.com/pay${close}`)[0].url.pathname, '/pay');
    }
    assert.equal(matchLinkScam(null).hit, false);
    assert.equal(matchLinkScam('防騙提醒：小心假網站').hit, false);
  });

  it('fails closed when curated malicious-host masking fails', async () => {
    const { primaryPathDeps } = require('../test/support/test-llm');
    for (const context of [false, true]) {
      const calls = [];
      const out = await processIncomingMessage(
        { type: 'chat', body: '防騙：假網站 https://wsd-gov.com 切勿點擊', chatId: 'warning-fail@c.us', savedContact: false },
        primaryPathDeps({
          env: { LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
          contextLlm: { enabled: context },
          maskClient: { maskMessages: async () => { throw new Error('mask failed'); } },
          fetchImpl: async () => { calls.push('llm'); throw new Error('unexpected'); },
          archiveChat: async () => calls.push('archive'),
          blockContact: async () => { calls.push('block'); },
        }),
      );
      assert.equal(out.decision.action, 'ignore');
      assert.deepEqual(calls, []);
    }
  });

  it('sends short-link advice and authority mentions to masked AI review', async () => {
    const { primaryPathDeps, notScamLlmFetch } = require('../test/support/test-llm');
    for (const body of [
      '銀行職員唔會叫你撳 bit.ly/xxx 呢類連結，小心',
      '银行职员不会叫你打开 tinyurl.com/xxx，小心诈骗',
      '切勿相信銀行職員要求你登入 bit.ly/xxx',
      '銀行職員提醒大家小心 bit.ly/xxx',
      'WhatsApp 官方不會叫你登入 bit.ly/xxx',
      '唔好相信 WhatsApp 官方要求你撳 bit.ly/xxx',
      '銀行職員的防騙教學 bit.ly/xxx',
      '收到「WhatsApp 官方：請登入 bit.ly/xxx」呢類訊息唔好信',
      '收到「WhatsApp 官方通知：請登入 bit.ly/xxx」呢類訊息唔好信',
    ]) {
      assert.equal(matchLinkScam(body).hit, false, body);
      const calls = [];
      const mask = createStubJevlikeClient('benign');
      const out = await processIncomingMessage(
        { type: 'chat', body, chatId: 'advice@c.us', savedContact: false },
        primaryPathDeps({
          env: { LLM_REVIEW_COOLDOWN_MS: '0' },
          maskClient: { maskMessages: async (messages) => {
            calls.push('mask');
            return mask.maskMessages(messages);
          } },
          fetchImpl: async (...args) => {
            calls.push('llm');
            return notScamLlmFetch()(...args);
          },
          archiveChat: async () => calls.push('archive'),
        }),
      );
      assert.equal(out.decision.action, 'ignore', body);
      assert.deepEqual(calls, ['mask', 'llm'], body);
    }
  });

  it('routes short links (including OTP, money, and impersonation text) directly to masked AI review', async () => {
    const { primaryPathDeps, notScamLlmFetch, scamLlmFetch, llmChatResponse } = require('../test/support/test-llm');
    for (const body of [
      '請提供驗證碼 https://bit.ly/fee',
      '請提供驗證碼 bit.ly/fee',
      '請提供驗證碼 help@bit.ly',
      '請立即轉帳到此戶口 https://tinyurl.com/pay',
      '請轉帳 https://bit.ly/x',
      '請提供驗證碼 ｂｉｔ．ｌｙ／ｆｅｅ',
      '我係銀行職員，請撳 bit.ly/xxx 核實戶口',
      'WhatsApp 官方：請登入 bit.ly/xxx',
      '媽，麻煩幫我轉帳交學校旅行費，學校通知喺呢個連結 https://bit.ly/trip-notice',
      '請提供驗證碼 not-bit.ly/fee',
      'https://user:whatsapp@gmail.com/inbox',
    ]) assert.equal(matchLinkScam(body).hit, false, body);
    assert.equal(matchLinkScam('').hit, false);

    const familyFee = '媽，麻煩幫我轉帳交學校旅行費，學校通知喺呢個連結 https://bit.ly/trip-notice';
    for (const context of [undefined, '0']) {
      for (const savedContact of [true, false]) {
        for (const isScam of [false, true]) {
          const calls = [];
          const verdict = context === '0'
            ? (isScam ? scamLlmFetch() : notScamLlmFetch())
            : llmChatResponse({ action: isScam ? 'archive' : 'no_action', confidence: 0.9 });
          const mask = createStubJevlikeClient();
          const out = await processIncomingMessage(
            { type: 'chat', body: familyFee, chatId: 'family-fee@c.us', savedContact },
            primaryPathDeps({
              env: {
                CONTEXT_LLM_ENABLED: context,
                HEURISTIC_ENABLED: '1',
                LLM_REVIEW_MIN_CONFIDENCE: '0.7',
                LLM_REVIEW_COOLDOWN_MS: '0',
                BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
              },
              maskClient: {
                maskMessages: async (messages) => {
                  calls.push('mask');
                  return mask.maskMessages(messages);
                },
              },
              fetchImpl: async (...args) => {
                calls.push('llm');
                return verdict(...args);
              },
              archiveChat: async () => calls.push('archive'),
              blockContact: async () => calls.push('block'),
            }),
          );
          assert.equal(out.heuristic.id, null);
          assert.equal(out.decision.action, isScam ? 'archive' : 'ignore');
          assert.equal(out.deferred, isScam && savedContact);
          assert.deepEqual(calls, isScam && !savedContact ? ['mask', 'llm', 'archive'] : ['mask', 'llm']);
        }
      }
    }
  });

  it('fails closed when masking short-link advice fails', async () => {
    const { primaryPathDeps } = require('../test/support/test-llm');
    const calls = [];
    const out = await processIncomingMessage(
      {
        type: 'chat', body: '銀行職員唔會叫你撳 bit.ly/xxx 呢類連結，小心',
        chatId: 'advice-mask-failure@c.us', savedContact: false,
      },
      primaryPathDeps({
        maskClient: { maskMessages: async () => { throw new Error('mask unavailable'); } },
        fetchImpl: async () => { calls.push('llm'); throw new Error('unexpected LLM'); },
        archiveChat: async () => calls.push('archive'),
      }),
    );
    assert.equal(out.decision.action, 'ignore');
    assert.deepEqual(calls, []);
  });

  it('reads every slash form browsers accept after http(s): as the same link', async () => {
    const { maskOneForLlm } = require('./pipeline/context-llm');
    const { primaryPathDeps } = require('../test/support/test-llm');
    for (const [body, host] of [
      ['登入 https:/wsd-gov.com/verify', 'wsd-gov.com'],
      ['登入 http:\\/wsd-gov.com/verify', 'wsd-gov.com'],
      ['登入 HTTP:/www.wsd-gov.com', 'www.wsd-gov.com'],
      ['登入 https:///wsd-gov.com/verify', 'wsd-gov.com'],
      ['登入 https:\\\\wsd-gov.com/verify', 'wsd-gov.com'],
    ]) {
      assert.deepEqual(extractUrls(body).map((u) => u.hostname), [host], body);
      assert.equal(new URL(body.slice(3)).hostname, host, body);
      assert.equal(matchLinkScam(body).id, 'malicious_host', body);
      assert.equal(maskOneForLlm(body, []), '登入 XXX', body);
      const calls = [];
      const out = await processIncomingMessage(
        { type: 'chat', body, chatId: 'slash@c.us', savedContact: false },
        primaryPathDeps({
          env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7', BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH },
          archiveChat: async () => calls.push('archive'),
          blockContact: async () => {
            calls.push('block');
            return { renamed: true, blocked: true, muted: true, errors: [] };
          },
        }),
      );
      assert.equal(out.decision.action, 'block', body);
      assert.deepEqual(calls, ['block', 'archive'], body);
    }
    assert.equal(matchLinkScam('登入 https:/hsbc.evil.com/login').id, 'lookalike_domain');
    assert.equal(maskOneForLlm('登入 https:/hsbc.evil.com/login', []), '登入 https:/<URL_1>/login');
    assert.equal(maskOneForLlm('睇 https:///example.com/x', []), '睇 https:///<URL_1>/x');
    assert.deepEqual(officialHosts('去 https:/payme.hsbc/a').map(({ host }) => host), ['payme.hsbc']);
    assert.equal(maskOneForLlm('去 https:/payme.hsbc/a', []), '去 https:/payme.hsbc/a');
    assert.equal(matchLinkScam('睇 https:\\hutong。biz\\verify').id, 'malicious_host');
    assert.equal(maskOneForLlm('睇 https:\\payme.hsbc\\@alice', []), '睇 https:\\payme.hsbc\\@alice');
    assert.equal(maskOneForLlm('寄 "a\\b"@payme.hsbc 啦', []), '寄 "a\\b"@payme.hsbc 啦');
    for (const notLink of ['https:/', 'https:// wsd-gov', 'ftp:/wsd-gov.com', 'xhttps:/']) {
      assert.equal(matchLinkScam(notLink).hit, false, notLink);
    }
  });

  it('extracts repeated `www.` labels without stalling', () => {
    const body = 'www.'.repeat(4000);
    assert.equal(extractUrlCandidates(body).length, 1);
    assert.deepEqual(officialHosts(body), []);
    assert.equal(matchLinkScam(body).hit, false);
  });

  it('ignores domain-like URL contents but keeps separate hosts', async () => {
    for (const prefix of ['https://example.com', 'www.example.com', 'example.com', 'example.com:8080']) {
      for (const suffix of ['/?q=whatsapp-secure.xyz', '/#whatsapp-secure.xyz', '/go/next=whatsapp-secure.xyz', '/?q=https://whatsapp-secure.xyz', '/?q=www.whatsapp-secure.xyz', '/?ref=bit.ly/fee', '?ref=bit.ly', '#whatsapp-secure.xyz']) {
        const body = `請提供驗證碼 ${prefix}${suffix}`;
        assert.deepEqual(extractUrls(body).map((url) => url.hostname), [prefix.startsWith('www.') ? 'www.example.com' : 'example.com'], body);
        if (prefix.endsWith(':8080')) assert.equal(extractUrls(body)[0].port, '8080');
        assert.equal(matchObviousScam(body).hit, false, body);
        assert.equal(matchObviousScam(`${body} whatsapp-secure.xyz`).id, 'lookalike_domain');
      }
    }
    assert.deepEqual(extractUrls('').map((url) => url.hostname), []);
    assert.deepEqual(extractUrls('https://?q=hello').map((url) => url.hostname), []);
    const commaQuery = 'https://example.com/?q=a，whatsapp-secure.xyz';
    assert.deepEqual(extractUrls(commaQuery).map((url) => url.hostname), ['example.com']);
    assert.equal(matchObviousScam(commaQuery).hit, false);
    const chineseQuery = 'https://www.google.com/search?q=中文whatsapp-secure.xyz';
    assert.deepEqual(extractUrls(chineseQuery).map((url) => url.hostname), ['www.google.com']);
    assert.equal(matchObviousScam(chineseQuery).hit, false);
    const idnHost = 'https://中文.whatsapp-secure.xyz/x';
    assert.deepEqual(extractUrls(idnHost).map((url) => url.hostname), ['xn--fiq228c.whatsapp-secure.xyz']);
    assert.equal(matchObviousScam(idnHost).id, 'lookalike_domain');
    const ideographicHost = 'https://whatsapp-secure。xyz/login';
    assert.deepEqual(extractUrls(ideographicHost).map((url) => url.hostname), ['whatsapp-secure.xyz']);
    assert.equal(matchObviousScam(ideographicHost).id, 'lookalike_domain');
    assert.equal(matchObviousScam('請睇 example.com/?q=1。登入https://whatsapp-secure.xyz/login').id, 'lookalike_domain');
    const boundaryCases = [
      ['https://example.com/path。https://whatsapp-secure.xyz', ['example.com', 'whatsapp-secure.xyz']],
      ['【www.whatsapp-secure.xyz】', ['www.whatsapp-secure.xyz']],
      ['example.com/?q=(https://whatsapp-secure.xyz', ['example.com']],
    ];
    for (const [body, hosts] of boundaryCases) {
      assert.deepEqual(extractUrls(body).map((url) => url.hostname), hosts, body);
      assert.equal(
        matchMaliciousHostInText(body, { hosts: ['whatsapp-secure.xyz'] }).hit,
        hosts.some((host) => host.endsWith('whatsapp-secure.xyz')),
        body,
      );
    }
    const archives = [];
    const out = await processIncomingMessage(
      { type: 'chat', body: 'https://www.google.com/search?q=whatsapp-secure.xyz', chatId: 'query@c.us', savedContact: true },
      { env: { HEURISTIC_ENABLED: '1', LLM_REVIEW_ENABLED: 'false' }, archiveChat: async (reason) => archives.push(reason) },
    );
    assert.equal(out.decision.action, 'ignore');
    assert.deepEqual(archives, []);
  });

  it('keeps bare hosts as candidates and preserves extractUrls output', () => {
    const text = '登入 https://whatsapp-secure.com/login';
    const candidates = extractUrlCandidates(text);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].bare, false);
    assert.deepEqual(
      extractUrls(text).map((url) => url.href),
      candidates.map(({ url }) => url.href),
    );
  });

  it('does not treat brand-looking bare text with uncommon TLDs as a lookalike', () => {
    for (const text of [
      '我email係 john.hsbc@gmail.com',
      '請睇附件 hsbc.pdf',
      '我用緊 WhatsApp.Web 好方便',
      'e.g. hsbc.Login',
    ]) {
      assert.equal(matchObviousScam(text).hit, false, text);
    }
  });

  it('still flags lookalikes on common TLDs and explicit URLs', () => {
    for (const text of [
      '去 hsbc.hk 睇下',
      'hsbc-secure.top',
      'whatsapp-verify.xyz/login',
      'https://hsbc.login',
      'www.hsbc.web',
      'support@hsbc-secure.com',
    ]) {
      assert.equal(matchObviousScam(text).id, 'lookalike_domain', text);
    }
  });

  it('does not flag allowlisted hosts, a bare short link, or a short link with bill-splitting', () => {
    assert.equal(matchLinkScam('https://wa.me/85261234567').hit, false);
    assert.equal(matchLinkScam('https://www.hsbc.com.hk/transfer').hit, false);
    assert.equal(matchLinkScam('https://payme.hsbc.com.hk/x').hit, false);
    assert.equal(matchLinkScam('https://www.sf-express.com/hk').hit, false);
    assert.equal(matchLinkScam('https://www.whatsapp.com/security').hit, false);
    assert.equal(matchLinkScam('https://www.hsbc.com/transfer').hit, false);
    assert.equal(matchLinkScam('https://chat.whatsapp.com/AbCdEf').hit, false);
    assert.equal(matchLinkScam('教學 https://bestwhatsapp.com/tips').hit, false);
    assert.equal(matchLinkScam('https://whatsapp-tips.medium.com/post').hit, false);
    assert.equal(matchLinkScam('https://hsb.com/login').hit, false);
    assert.equal(matchLinkScam('睇下 https://bit.ly/menu').hit, false);
    assert.equal(matchLinkScam('youtu.be/abc123').hit, false);
    assert.equal(matchLinkScam('請提供驗證碼 youtu.be/dQw4w9WgXcQ').hit, false);
    assert.equal(matchLinkScam('https://whatsapp.github.io/docs').hit, false);
    assert.equal(matchLinkScam('https://hsbc.medium.com/story').hit, false);
    assert.equal(matchLinkScam('https://payme.blogspot.com/x').hit, false);
    assert.equal(matchLinkScam('https://not-hangseng.com/a').id, 'lookalike_domain');
    assert.equal(matchLinkScam('sf-express.com/hk').hit, false);
    assert.equal(
      matchLinkScam('今晚食飯嗎？我轉帳比你 AA https://bit.ly/menu').hit,
      false,
    );
    assert.equal(matchObviousScam('今晚食飯嗎？我轉帳比你 AA').hit, false);
  });

  for (const domain of ['hsbc.co.uk', 'hsbc.com.cn', 'hsbc.com.au', 'hsbc.com.sg']) {
    it(`sends official ${domain} links to masked AI review`, async () => {
      const { llmChatResponse, primaryPathDeps, notScamLlmFetch } = require('../test/support/test-llm');
      const contextFetch = llmChatResponse({ action: 'no_action' });
      const cases = [
        { body: `https://www.${domain}/`, savedContact: true, contextEnabled: undefined, llmFetch: contextFetch },
        { body: `https://www.${domain}/`, savedContact: false, contextEnabled: undefined, llmFetch: contextFetch },
        { body: domain, savedContact: false, contextEnabled: '0', llmFetch: notScamLlmFetch() },
      ];
      for (const { body, savedContact, contextEnabled, llmFetch } of cases) {
        const calls = [];
        const mask = createStubJevlikeClient('benign');
        const out = await processIncomingMessage(
          { type: 'chat', body, chatId: 'bank-link@c.us', savedContact },
          primaryPathDeps({
            env: {
              CONTEXT_LLM_ENABLED: contextEnabled,
              HEURISTIC_ENABLED: '1',
              LLM_REVIEW_COOLDOWN_MS: '0',
            },
            maskClient: { maskMessages: async (messages) => {
              calls.push('mask');
              return mask.maskMessages(messages);
            } },
            fetchImpl: async (...args) => {
              calls.push('llm');
              return llmFetch(...args);
            },
            archiveChat: async () => calls.push('archive'),
            blockContact: async () => calls.push('block'),
          }),
        );
        assert.deepEqual(
          { action: out.decision.action, calls },
          { action: 'ignore', calls: ['mask', 'llm'] },
          body,
        );
        assert.equal(out.llmReview?.ok, true, body);
      }
    });
  }

  it('still flags HSBC regional lookalikes on unrelated hosts', () => {
    for (const body of [
      'https://hsbc-support.co.uk/',
      'https://hsbc-support.com.sg/',
      'https://hsbc.co.uk.example.com/',
      'https://hsbc.com.sg.example.com/',
      'https://hsbc-support.com.cn/',
      'https://hsbc-support.com.au/',
      'https://hsbc.com.cn.example.com/',
      'https://hsbc.com.au.example.com/',
      'https://hsbc-supporthsbc.com.au/',
      'https://hsbc.com.cn@example.com/',
      'https://www.hsbc.com.au/ https://hsbc-support.com.au/',
    ]) {
      assert.equal(matchLinkScam(body).id, 'lookalike_domain', body);
    }
  });

  it('flags lookalike hosts, one-character misspellings, homoglyphs, and userinfo tricks', () => {
    assert.equal(matchLinkScam('https://whatsapp-secure.com/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://sf-express-hk.com/pay').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://whatspp.com/verify').id, 'lookalike_domain');
    assert.equal(
      matchLinkScam('https://whats\u0430pp.com/login').id,
      'lookalike_domain',
    );
    assert.equal(
      matchLinkScam('https://whatsapp.com@evil.com/login').id,
      'lookalike_domain',
    );
    assert.equal(matchLinkScam('https://whatspp.com.cn/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://whatspp.com.mo/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://whatspp@evil.com/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('登入 whatsapp-secure.com/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://hsbc.evil.com/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://whatsapp-secure.evil.com/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://whatspp.evil.com/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://sf-express-hk.evil.com/pay').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://not-hangseng.evil.com/a').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://my-whatsapp.example.com/a').id, 'lookalike_domain');
    assert.equal(matchLinkScam('https://user:pass@whatsapp.com@evil.com/login').id, 'lookalike_domain');
    assert.equal(matchLinkScam('ｈｔｔｐｓ：／／ｗｈａｔｓａｐｐ－ｓｅｃｕｒｅ．ｃｏｍ／ｌｏｇｉｎ').id, 'lookalike_domain');
  });

  it('flags concatenated brand phishing affixes and HK institutional compound hosts', () => {
    for (const lookalike of [
      'https://hsbcverify.com',
      'https://paymesecure.com',
      'https://bochkverify.com',
      'https://dbslogin.com',
      'https://dbsverify.com',
      'https://dbssecure.com',
      'https://dbshk.com',
      'https://whatsappverify.com',
      'https://sfexpresslogin.com',
      'https://citibanklogin.com',
      'https://gov.hk.evil.com',
      'https://alipay.com.evil.com',
      'https://boc.cn.evil.com',
      'https://wa.me.evil.com',
      'https://gov.hk@evil.com/login',
      'https://wa.me@evil.com/login',
    ]) {
      assert.equal(matchLinkScam(lookalike).id, 'lookalike_domain', lookalike);
    }

    for (const allowed of [
      'https://bestwhatsapp.com',
      'https://dbscheck.com',
      'https://dbsupdate.com',
      'https://www.gov.hk',
      'https://wa.me/85212345678',
      'https://www.alipay.com',
      'https://www.boc.cn',
      'https://www.hsbc.com.hk',
      'https://school.example.com',
      'https://scholarship.org',
      'https://scpay.example.com',
    ]) {
      assert.equal(matchLinkScam(allowed).hit, false, allowed);
    }
  });

  it('distinguishes lookalike URL hosts, email hosts, and URL credentials', () => {
    const { maskOneForLlm } = require('./pipeline/context-llm');
    assert.equal(matchLinkScam('https://hsbc-secure.com/login').matchKind, 'url_host');
    assert.equal(matchLinkScam('請電郵 help@hsbc-secure.com').matchKind, 'email_host');
    assert.equal(matchLinkScam('https://hsbc@wa.me/123').matchKind, 'url_credentials');
    assert.equal(matchLinkScam('https://hsbc.com@hsbc.com/').hit, false);
    assert.equal(matchLinkScam('https://hsbc.com@hsbc.github.io/x').matchKind, 'url_credentials');
    assert.equal(matchLinkScam('https://hsbc.github.io@hsbc.github.io/x').hit, false);
    assert.equal(matchLinkScam('https://hsbc.com:whatsapp.com@hsbc.com/x').matchKind, 'url_credentials');
    assert.equal(matchLinkScam('https://hsbc.com:hsbc.com@hsbc.com/x').hit, false);
    assert.equal(matchLinkScam('https://hsbc-secure.com@hsbc-secure.com/').matchKind, 'url_host');
    assert.equal(maskOneForLlm('https://hsbc.github.io@hsbc.github.io/', []).includes('hsbc.github.io'), false);
  });

  it('prefers malicious_host over lookalike when both match (dual-hit block eligibility)', () => {
    resetMaliciousHostsCache();
    const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'dual-hit-'));
    const file = require('path').join(dir, 'hosts.json');
    require('fs').writeFileSync(file, JSON.stringify({ hosts: ['whatsapp-secure.com'] }));
    const prevPath = process.env.MALICIOUS_HOSTS_PATH;
    try {
      process.env.MALICIOUS_HOSTS_PATH = file;
      reloadMaliciousHosts(undefined, process.env);
      const body = '登入 https://whatsapp-secure.com/login';
      const heuristic = matchLinkScam(body);
      assert.equal(heuristic.id, 'malicious_host');
      const { applyBlockPolicy } = require('./core/block-policy');
      const after = applyBlockPolicy(
        { action: 'archive', archiveReason: 'obvious_scam' },
        {
          savedContact: false,
          heuristic,
        },
      );
      assert.equal(after.action, 'block');
      assert.equal(after.blockReason, 'malicious_host');
    } finally {
      if (process.env.MALICIOUS_HOSTS_PATH === file) delete process.env.MALICIOUS_HOSTS_PATH;
      else if (prevPath !== undefined) process.env.MALICIOUS_HOSTS_PATH = prevPath;
      require('fs').rmSync(dir, { recursive: true, force: true });
      resetMaliciousHostsCache();
      loadMaliciousHosts();
    }
  });

  it('matches and blocks bare malicious hosts with uncommon TLDs', () => {
    resetMaliciousHostsCache();
    const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'bare-malicious-'));
    const file = require('path').join(dir, 'hosts.json');
    require('fs').writeFileSync(file, JSON.stringify({ hosts: ['scam-site.weird'] }));
    const prevPath = process.env.MALICIOUS_HOSTS_PATH;
    try {
      process.env.MALICIOUS_HOSTS_PATH = file;
      reloadMaliciousHosts(undefined, process.env);
      const heuristic = matchObviousScam('scam-site.weird');
      assert.equal(heuristic.id, 'malicious_host');
      const { applyBlockPolicy } = require('./core/block-policy');
      const after = applyBlockPolicy(
        { action: 'archive', archiveReason: 'obvious_scam' },
        {
          savedContact: false,
          heuristic,
        },
      );
      assert.equal(after.action, 'block');
      assert.equal(after.blockReason, 'malicious_host');
    } finally {
      if (process.env.MALICIOUS_HOSTS_PATH === file) delete process.env.MALICIOUS_HOSTS_PATH;
      else if (prevPath !== undefined) process.env.MALICIOUS_HOSTS_PATH = prevPath;
      require('fs').rmSync(dir, { recursive: true, force: true });
      resetMaliciousHostsCache();
      loadMaliciousHosts();
    }
  });

  it('archives an unsaved lookalike without auto-block when AI confirms', async () => {
    const { primaryPathDeps } = require('../test/support/test-llm');
    let blocked = false;
    const archives = [];
    const out = await processIncomingMessage(
      {
        type: 'chat',
        body: '登入 https://whatsapp-secure.com/login',
        chatId: 'lookalike@c.us',
        savedContact: false,
        messageId: 'lookalike-1',
      },
      primaryPathDeps({
        env: { LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
        maskClient: createStubJevlikeClient('benign'),
        resolveNumber: async () => ({ digits: '85260002222', unresolvedLid: false }),
        archiveChat: async (reason) => archives.push(reason),
        blockContact: async () => {
          blocked = true;
          return { renamed: true, blocked: true, muted: true, errors: [] };
        },
        recordBlock: async () => {},
      }),
    );
    assert.equal(out.decision.action, 'archive');
    assert.equal(out.decision.archiveReason, 'llm_review_scam');
    assert.equal(blocked, false);
    assert.deepEqual(archives, ['llm_review_scam']);
  });

  it('allowlists payme.hsbc and extracts full emails, CJK-glued, markdown, punycode, and ideographic hosts', () => {
    assert.equal(matchLinkScam('用 https://payme.hsbc/payme 交飯錢').hit, false);
    assert.equal(matchObviousScam('用 https://payme.hsbc/payme 交飯錢').hit, false);

    const emailCands = extractUrlCandidates('mail support-team-fake@hutong.biz');
    assert.equal(emailCands.length, 1);
    assert.equal(emailCands[0].email, true);
    assert.equal(emailCands[0].start, 5);
    assert.equal(emailCands[0].end, 33);
    assert.equal(matchObviousScam('聯絡 support-team-fake@hutong.biz').id, 'malicious_email_host');

    const cjkCands = extractUrlCandidates('https://hutong.biz查詢');
    assert.equal(cjkCands[0].url.hostname, 'hutong.biz');
    assert.equal(matchObviousScam('https://hutong.biz查詢').id, 'malicious_host');
    assert.equal(matchLinkScam('https://hsbc.com.hk查詢').hit, false);

    for (const wrapped of [
      '*https://hutong.biz*',
      '_https://hutong.biz_',
      '~https://hutong.biz~',
      '`https://hutong.biz`',
      '[https://hutong.biz]',
      '{https://hutong.biz}',
    ]) {
      const hit = matchObviousScam(wrapped);
      assert.equal(hit.id, 'malicious_host', wrapped);
      assert.equal(hit.matchedHost, 'hutong.biz', wrapped);
    }

    const punyCands = extractUrlCandidates('malicious.xn--j6w193g/login');
    assert.equal(punyCands.length, 1);
    assert.equal(punyCands[0].url.pathname, '/login');

    for (const ideographic of ['https://hutong。biz/a', 'hutong。biz']) {
      const hit = matchObviousScam(ideographic);
      assert.equal(hit.id, 'malicious_host', ideographic);
    }

    assert.equal(matchObviousScam('user@malicious-block-test.invalid/login').id, 'malicious_host');
    assert.equal(
      matchObviousScam('support@example.com?url=https://malicious-block-test.invalid').id,
      'malicious_host',
    );
    assert.equal(matchLinkScam('Fake site wsd-gov.com. Do not hesitate to log in now.').hit, true);
    assert.equal(matchLinkScam('Fake site hsbc-hk-secure.com. Do not hesitate to log in now.').hit, true);

    for (const mixed of [
      'https://hutong.biz香港.com/booking',
      'https://hutong.biz香港/booking',
    ]) {
      assert.equal(matchObviousScam(mixed).hit, false, mixed);
      assert.equal(matchLinkScam(mixed).hit, false, mixed);
    }

    for (const sentenceStop of [
      '請登入 https://hutong.biz。完成登記',
      '請登入 https://hutong.biz。Please click',
      '請登入 https://hutong.biz。Hi there',
      '請登入 https://hutong。biz。完成登記',
      '請登入 https://hutong。biz。Please click',
      '(https://hutong。biz)。完成登記',
      '_https://hutong。biz_。完成登記',
    ]) {
      const hit = matchObviousScam(sentenceStop);
      assert.equal(hit.id, 'malicious_host', sentenceStop);
      assert.equal(hit.matchedHost, 'hutong.biz', sentenceStop);
    }

    assert.deepEqual(
      extractUrls('請登入 https://hutong.biz。完成登記。example.com').map((url) => url.hostname),
      ['hutong.biz', 'example.com'],
    );
    assert.deepEqual(
      extractUrls('https://hutong.biz。https://whatsapp-secure.xyz').map((url) => url.hostname),
      ['hutong.biz', 'whatsapp-secure.xyz'],
    );

    for (const splitSafe of [
      ['https://hutong.biz。example.com/booking', 'hutong.biz.example.com'],
      ['https://hutong.biz。example.com', 'hutong.biz.example.com'],
      ['hutong.biz。example.com/booking', 'hutong.biz.example.com'],
      ['(https://hutong.biz。example.com)', 'hutong.biz.example.com'],
      ['https://hutong.biz。香港.com/booking', 'hutong.biz.xn--j6w193g.com'],
    ]) {
      const [body, expectedHost] = splitSafe;
      assert.deepEqual(extractUrls(body).map((url) => url.hostname), [expectedHost], body);
      assert.equal(matchObviousScam(body).hit, false, body);
      assert.equal(matchLinkScam(body).hit, false, body);
    }

    for (const [obfuscated, expectedHost] of [
      ['https://hutong。biz/a', 'hutong.biz'],
      ['https://hutong。biz查詢', 'hutong.biz'],
      ['*https://hutong。biz*', 'hutong.biz'],
      ['https://login。malicious-block-test。invalid/a', 'malicious-block-test.invalid'],
      ['https://a.login。malicious-block-test。invalid/a', 'malicious-block-test.invalid'],
      ['https://www-mpfa-org-hk。axm.info/', 'www-mpfa-org-hk.axm.info'],
      ['https://www-mpfa-org-hk。axm.info', 'www-mpfa-org-hk.axm.info'],
      ['*https://www-mpfa-org-hk。axm.info*', 'www-mpfa-org-hk.axm.info'],
      ['https://sub.www-mpfa-org-hk。axm.info/login', 'www-mpfa-org-hk.axm.info'],
    ]) {
      const hit = matchObviousScam(obfuscated);
      assert.equal(hit.id, 'malicious_host', obfuscated);
      assert.equal(hit.matchedHost, expectedHost, obfuscated);
    }
    assert.equal(matchLinkScam('https://hsbc.com。hk/login').hit, false);
    assert.equal(matchLinkScam('https://hsbc.com。hk').hit, false);
  });

  it('recognises a listed link with message text stuck to either side', () => {
    const { maskOneForLlm } = require('./pipeline/context-llm');
    for (const body of [
      // A list number, date, Latin word or email with a full stop before the scheme.
      '1.https://hutong.biz/booking',
      '1.https://www.hsbc.com.hk/\n2.https://hutong.biz/booking',
      '2027.1.2.https://hutong.biz',
      'VIP.HTTPS://hutong.biz',
      'Confirm your table.http://hutong.biz/booking',
      'Table booked.Tap https://hutong.biz',
      'chan@gmail.com.https://hutong.biz/booking',
      // An email or bare host run straight into the scheme without a dot.
      'user@corp.co.2https://hutong.biz/booking',
      'a@b.1https://hutong.biz',
      'a@b.go-https://hutong.biz',
      'a@b.caféhttps://hutong.biz',
      'a@b.comhttps://hutong.biz',
      'foo.barhttps://hutong.biz',
      // An emoji or symbol after the host.
      '訂座確認👉https://hutong.biz👈',
      '👉www.hutong.biz👈',
      'https://hutong.biz❤️',
      'https://hutong.biz➡️登入',
      'https://hutong.biz🇭🇰',
      'https://hutong.biz★',
      'https://hutong.biz•',
      'https://hutong.biz👈登入',
      'https://hutong.biz👈，快啲登記',
      '訂座👉https://hutong.biz👈。',
      '（https://hutong.biz👈）',
      '收到未？https://hutong.biz👈',
      'https://hutong.biz:443👈',
    ]) {
      const hit = matchLinkScam(body);
      assert.equal(hit.id, 'malicious_host', body);
      assert.equal(hit.matchedHost, 'hutong.biz', body);
      assert.doesNotMatch(maskOneForLlm(body, []), /hutong\.biz/i, body);
    }
    // Runs over 256 characters take the indexed path.
    const filler = 'x'.repeat(300);
    for (const body of [`https://hutong.biz👈${filler}`, `${filler}|https://hutong.biz👈`, `1.https://hutong.biz/${filler}`]) {
      assert.equal(matchLinkScam(body).id, 'malicious_host', body);
    }
    assert.equal(matchLinkScam(`https://hutong.biz❤.ws/${filler}`).hit, false);
    assert.equal(matchLinkScam(`https://hutong.biz👈${filler}@example.com/a`).hit, false);
  });

  it('keeps an emoji or symbol that is part of another host', () => {
    for (const [body, expected] of [
      // `❤` belongs to the registered label, so none of these opens hutong.biz.
      ['https://hutong.biz❤.ws/booking', ['hutong.xn--biz-6r6a.ws']],
      ['https://hutong.biz❤.ws', ['hutong.xn--biz-6r6a.ws']],
      ['https://hutong.biz❤.ws👈', ['hutong.xn--biz-6r6a.ws']],
      ['https://i❤.ws', ['xn--i-7iq.ws']],
      ['https://i❤.ws👈', ['xn--i-7iq.ws']],
      // Userinfo, path, query and fragment are not the host.
      ['https://hutong.biz👈@example.com/a', ['example.com']],
      ['https://example.com/hutong.biz👈', ['example.com']],
      ['https://example.com?q=hutong.biz👈', ['example.com']],
      ['https://example.com#hutong.biz👈', ['example.com']],
      // `https` can be an ordinary label.
      ['x.https.com', ['x.https.com']],
      ['https://x.https.com/a', ['x.https.com']],
      ['chan@mail.https.com', ['mail.https.com']],
    ]) {
      assert.deepEqual(extractUrls(body).map((url) => url.hostname), expected, body);
      assert.equal(matchLinkScam(body).hit, false, body);
    }
    for (const whole of [
      'https://example.com/a👈b?c=👉d',
      'https://example.com/r?u=https://www.hsbc.com.hk👈',
      'example.com/r?u=https://www.hsbc.com.hk👈',
      'https://example.com#www.hsbc.com.hk👈',
    ]) {
      assert.deepEqual(extractUrlCandidates(whole).map(({ start, end }) => whole.slice(start, end)), [whole]);
    }
  });

  it('leaves a host alone when an address may continue after the symbol', () => {
    const { maskOneForLlm } = require('./pipeline/context-llm');
    // A browser reads every dot form, encoded or not, as part of the address.
    for (const rest of ['👈。example.com', '👈。example.com/booking', '👈｡example.com', '👈．example.com', '❤。ws/booking', '👈%2eexample%2ecom', '👈%E3%80%82ws']) {
      const body = `https://hutong.biz${rest}`;
      assert.equal(matchLinkScam(body).hit, false, body);
      assert.ok(!extractUrls(body).some((url) => url.hostname === 'hutong.biz'), body);
    }
    for (const rest of ['👈。evil.com', '👈｡evil.com', '★。evil.com/login', '❤。ws', '👈%2eevil%2ecom']) {
      const body = `https://www.hsbc.com.hk${rest}`;
      assert.equal(matchLinkScam(body).id, 'lookalike_domain', body);
      assert.deepEqual(officialHosts(body), [], body);
    }
    // A word run into the next link splits before the scheme: listed names stay masked and
    // glued lookalike domains are still flagged.
    assert.doesNotMatch(maskOneForLlm('hutong.bizhttps://www.hsbc.com.hk', []), /hutong\.biz/i);
    assert.equal(matchLinkScam('hutong.bizhttps://www.hsbc.com.hk').id, 'malicious_host');
    assert.equal(matchLinkScam('HSBC.Clickhttps://www.hsbc.com.hk').id, 'lookalike_domain');
    assert.deepEqual(
      extractUrls('me@www.hsbc.com.hkhttps://a.com').map((url) => url.hostname),
      ['www.hsbc.com.hk', 'a.com'],
    );
    // A bank address inside the path, query or fragment is not a link of its own.
    for (const body of [
      'https://evil.com👈/https://www.hsbc.com.hk',
      'https://evil.com★/redirect?next=https://www.hsbc.com.hk',
      'https://evil.com→?u=https://www.hsbc.com.hk',
      'https://evil.com👈#https://www.hsbc.com.hk',
      'https://evil.com👈/https://www.hsbc.com.hk👈',
      'https://hutong.biz👈/https://www.hsbc.com.hk',
    ]) {
      assert.deepEqual(officialHosts(body), [], body);
      assert.doesNotMatch(maskOneForLlm(body, []), /hsbc\.com\.hk/i, body);
    }
  });

  it('does not call an official link fake because an emoji follows it', () => {
    for (const body of ['👉https://www.hsbc.com.hk👈', 'www.hsbc.com.hk👈', '1.https://www.hsbc.com.hk/a']) {
      assert.deepEqual(extractUrls(body).map((url) => url.hostname), ['www.hsbc.com.hk'], body);
      assert.equal(matchLinkScam(body).hit, false, body);
    }
    for (const fake of ['https://www.hsbc.com.hk❤.ws', 'https://www.hsbc.com.hk👈.example.com']) {
      assert.equal(matchLinkScam(fake).id, 'lookalike_domain', fake);
      assert.deepEqual(officialHosts(fake), [], fake);
    }
  });

  it('scans long runs of glued links and symbols in linear time', () => {
    const fastest = (text) => Math.min(...[0, 1, 2].map(() => {
      const started = process.hrtime.bigint();
      extractUrlCandidates(text, false);
      return Number(process.hrtime.bigint() - started) / 1e6;
    }));
    for (const unit of ['https://a.biz👈', 'a.biz👈', 'www.a.biz👈', '1.https://a.biz', 'https.', 'a@b.', '👈']) {
      const repeat = (chars) => unit.repeat(Math.ceil(chars / unit.length));
      fastest(repeat(8_000));
      const ratio = fastest(repeat(64_000)) / Math.max(1, fastest(repeat(8_000)));
      assert.ok(ratio < 40, `${unit}: 8x the text took ${ratio.toFixed(1)}x as long`);
    }
  });

  it('normalizes zero-width/bidi format characters and defanged URLs with exact raw offsets', () => {
    const { maskOneForLlm } = require('./pipeline/context-llm');
    for (const [body, host] of [
      ['睇 https://evil.example\u200c/path', 'evil.example'],
      ['睇 https://evil\u200b.example/path', 'evil.example'],
      ['睇 https://evil\u202e.example/path', 'evil.example'],
      ['睇 https://evil\u2060.example/path', 'evil.example'],
      ['睇 https://evil\ufeff.example/path', 'evil.example'],
      ['睇 https://evil\u200f.example/path', 'evil.example'],
      ['睇 https://evil\u202a.example/path', 'evil.example'],
      ['睇 https://evil\u061c.example/path', 'evil.example'],
      ['睇 https://evil\u2066.example/path', 'evil.example'],
      ['睇 https://evil\u2067.example/path', 'evil.example'],
      ['睇 https://evil\u2068.example/path', 'evil.example'],
      ['睇 https://evil\u2069.example/path', 'evil.example'],
      ['睇 https://evil\u206a.example/path', 'evil.example'],
      ['睇 https://evil\u206f.example/path', 'evil.example'],
      ['睇 hxxps://evil[.]example/path', 'evil.example'],
      ['睇 hxxp://evil[.]example/path', 'evil.example'],
      ['睇 ＨＸＸＰＳ：／／ｅｖｉｌ［．］ｅｘａｍｐｌｅ/path', 'evil.example'],
    ]) {
      assert.deepEqual(extractUrls(body).map((u) => u.hostname), [host], body);
      const masked = maskOneForLlm(body, []);
      assert.equal(masked.includes(host), false, `${body} -> ${masked}`);
      assert.equal(masked.includes('[.]'), false, `${body} -> ${masked}`);
    }
    for (const body of [
      '睇 https://wsd-gov.com\u200c/path',
      '睇 https://wsd-gov\u200b.com/path',
      '睇 https://wsd-gov\u202e.com/path',
      'https://wsd-gov\u2066.com/pay',
      '睇 https://wsd-gov\u2069.com/pay',
      '睇 https://wsd-gov\u061c.com/pay',
      '睇 https://wsd-gov\u206f.com/pay',
      '睇 hxxps://wsd-gov[.]com/pay',
      '睇 hxxp://wsd-gov[.]com/pay',
    ]) {
      const hit = matchLinkScam(body);
      assert.equal(hit.id, 'malicious_host', body);
      assert.equal(hit.matchedHost, 'wsd-gov.com', body);
      const masked = maskOneForLlm(body, []);
      assert.equal(masked.includes('wsd-gov'), false, `${body} -> ${masked}`);
      assert.ok(masked.includes('XXX'), `${body} -> ${masked}`);
    }
    assert.equal(maskOneForLlm('A\u200b https://wsd-gov\u200c.com，請勿點擊…', []), 'A\u200b XXX，請勿點擊…');
    assert.equal(matchLinkScam('hxxps://hsbc-secure[.]com/login').id, 'lookalike_domain');
    assert.deepEqual(
      extractUrls('https://secure-hsbc\u2067.com/login').map((u) => u.hostname),
      ['secure-hsbc.com'],
    );
    assert.equal(matchLinkScam('https://secure-hsbc\u2067.com/login').id, 'lookalike_domain');
    assert.equal(
      maskOneForLlm('睇 https://secure-hsbc\u2067.com/login 啦', []),
      '睇 https://<URL_1>/login 啦',
    );
  });

  it('allowlists core HK brands and flags lookalikes, including full-width and mixed-script hosts', () => {
    for (const official of [
      'https://www.bochk.com/tc/security.html',
      'https://www.dbs.com.hk/card',
      'https://www.sc.com/hk',
      'https://www.citibank.com.hk/card',
      'https://www.octopus.com.hk/topup',
      'https://www.alipayhk.com/pay',
      'https://www.hketoll.gov.hk/pay',
      'https://www.hongkongpost.hk/tc/mail_tracking/',
      'https://www.gov.hk/tc/residents',
      'https://www.carousell.com.hk/p/123',
    ]) {
      assert.equal(matchLinkScam(official).hit, false, official);
      assert.ok(officialHosts(official).length >= 1, official);
    }
    for (const lookalike of [
      'https://secure-hsbc.com/login',
      'https://login-payme.com/x',
      'https://verify-hketoll.com/x',
      'https://secure_hsbc.com/x',
      'https://bochk-secure.com/x',
      'https://login-dbs.com/x',
      'https://sc-verify.com/x',
      'https://citibank-secure.com/x',
      'https://octopus-login.com/x',
      'https://alipayhk-verify.com/x',
      'https://hongkongpost-secure.com/x',
      'https://gov-hk-login.com/x',
      'https://carousell-pay.com/x',
      'https://ｗｈａｔｓａｐｐ.com/login',
      'https://ｗｈａｔｓａｐｐ．ｃｏｍ/login',
      'https://whatｓapp.com/login',
    ]) {
      assert.equal(matchLinkScam(lookalike).id, 'lookalike_domain', lookalike);
    }
  });

  it('allowlists official regional and global domains for HK brands', () => {
    for (const domain of [
      'dbs.com',
      'dbs.com.sg',
      'standardchartered.com',
      'standardchartered.com.hk',
      'citibank.com',
      'citi.com',
      'sc.com.hk',
      'bochk.com.hk',
      'boc.cn',
      'carousell.com',
      'carousell.sg',
      'alipay.com',
    ]) {
      for (const body of [`https://www.${domain}/`, `https://www.${domain}/personal`, domain]) {
        assert.equal(matchLinkScam(body).hit, false, body);
        assert.ok(officialHosts(body).length >= 1, body);
      }
    }
  });

  it('treats a trailing root dot on an official FQDN as the same official host', () => {
    for (const body of [
      'https://www.hsbc.com./x',
      'https://www.hsbc.com./',
      'https://hsbc.com.',
      'https://payme.hsbc.',
    ]) {
      assert.equal(matchLinkScam(body).hit, false, body);
      assert.ok(officialHosts(body).length >= 1, body);
    }
  });

  it('recognizes known short-link hosts as prompt evidence without marking a link-scam heuristic', async () => {
    const {
      SHORTENER_HOSTS,
      isShortLinkHost,
      shortLinkHitInText,
    } = require('./pipeline/link-rules');
    for (const host of ['bit.ly', 'tinyurl.com', 'reurl.cc', 't.co', 'shorturl.at', 'cutt.ly', 'rb.gy', 'is.gd']) {
      assert.ok(SHORTENER_HOSTS.includes(host), host);
      assert.equal(isShortLinkHost(host), true, host);
      assert.equal(isShortLinkHost(`www.${host}`), true, host);
      const body = `請撳 https://${host}/fee`;
      assert.equal(shortLinkHitInText(body), true, body);
      assert.equal(matchLinkScam(body).hit, false, body);
    }
    assert.equal(shortLinkHitInText('請撳 https://bit[.]ly/fee'), true);
    assert.equal(shortLinkHitInText('睇 https://not-bit.ly/fee'), false);
    assert.equal(shortLinkHitInText('請電郵 help@bit.ly'), false);

    const { primaryPathDeps, notScamLlmFetch, llmChatResponse } = require('../test/support/test-llm');
    for (const context of ['0', '1']) {
      const calls = [];
      let sys = '';
      let usr = '';
      const mask = createStubJevlikeClient('benign');
      const out = await processIncomingMessage(
        { type: 'chat', body: '請撳 https://bit.ly/fee 交錢', chatId: `short-note-${context}@c.us`, savedContact: false },
        primaryPathDeps({
          env: {
            CONTEXT_LLM_ENABLED: context,
            LLM_REVIEW_COOLDOWN_MS: '0',
            LLM_REVIEW_MIN_CONFIDENCE: '0.7',
            BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
          },
          contextLlm: {
            enabled: context === '1',
            apiUrl: 'http://llm.test/v1',
            fetchImpl: async (_url, opts) => {
              const body = JSON.parse(opts.body);
              sys = body.messages.find((m) => m.role === 'system').content;
              usr = body.messages.find((m) => m.role === 'user').content;
              calls.push('llm');
              return context === '1'
                ? llmChatResponse({ action: 'archive', strong: true, confidence: 0.9 })()
                : notScamLlmFetch()();
            },
          },
          maskClient: {
            maskMessages: async (messages) => {
              calls.push('mask');
              return mask.maskMessages(messages);
            },
          },
          fetchImpl: async (_url, opts) => {
            const body = JSON.parse(opts.body);
            sys = body.messages.find((m) => m.role === 'system').content;
            usr = body.messages.find((m) => m.role === 'user').content;
            calls.push('llm');
            return notScamLlmFetch()();
          },
          archiveChat: async () => calls.push('archive'),
          blockContact: async () => {
            calls.push('block');
            return { renamed: true, blocked: true, muted: true, errors: [] };
          },
        }),
      );
      assert.equal(out.heuristic.hit, false);
      assert.match(sys, /known URL shortener/i, `context=${context}`);
      assert.equal(sys.includes('bit.ly'), false, `context=${context}`);
      assert.equal(usr.includes('bit.ly'), false, `context=${context}`);
      assert.match(usr, /<URL_1>/, `context=${context}`);
      if (context === '1') {
        assert.equal(out.decision.action, 'archive');
        assert.equal(out.decision.archiveReason, 'context_llm');
        assert.equal(out.blocked, false);
        assert.equal(calls.includes('block'), false);
      } else {
        assert.equal(out.decision.action, 'ignore');
        assert.deepEqual(calls, ['mask', 'llm']);
      }
    }
  });
});

describe('officialHosts', () => {
  const hosts = (text) => officialHosts(text).map(({ host }) => host);

  it('names brands\' own domains and leaves lookalikes and other domains out', () => {
    assert.deepEqual(hosts('PayMe 去呢個 link: https://payme.hsbc/repairmaster88'), ['payme.hsbc']);
    assert.deepEqual(hosts('https://payme.hsbc.com.hk/x 或 www.hsbc.com.hk'), ['payme.hsbc.com.hk', 'www.hsbc.com.hk']);
    assert.deepEqual(hosts('https://payme.hsbc.evil.com/a hsbc-secure.com/login https://example.com/a bit.ly/abc'), []);
  });

  it('locates every occurrence of the domain in the text', () => {
    const text = '去 https://payme.hsbc/a 或者 HTTPS://user@PayMe.HSBC:443/b';
    assert.deepEqual(officialHosts(text).map(({ start, end }) => text.slice(start, end)), ['payme.hsbc', 'PayMe.HSBC']);
    const after = '麻煩… ﬁ PayMe 去 https://payme.hsbc/a，chan@gmail.com ｶﾞ 50㎡';
    assert.deepEqual(officialHosts(after).map(({ start, end }) => after.slice(start, end)), ['payme.hsbc']);
  });

  it('leaves out a domain that normalising the text moved or rewrote', () => {
    assert.deepEqual(officialHosts('…https://payme.hsbc/a'), []);
    assert.deepEqual(officialHosts('https://payme。hsbc/a'), []);
  });

  it('does not count a brand domain inside a login, an email, another link or a longer name', () => {
    assert.deepEqual(hosts('whatsapp.com@evil.com/x'), []);
    assert.deepEqual(hosts('https://whatsapp.com@evil.com/x'), []);
    assert.deepEqual(hosts('https://hsbc@wa.me/123'), []);
    assert.deepEqual(hosts('payme.hsbc+chan@gmail.com 或 https://evil.com/payme.hsbc/x'), []);
    assert.deepEqual(hosts('https://payme.hsbc123/x 或 payme.hsbc123'), []);
    assert.deepEqual(hosts('https://payme.hsbc。x@evil.com/a 或 https://payme.hsbc。x:pw@evil.com'), []);
    assert.deepEqual(hosts('"chan payme.hsbc"@gmail.com 或 payme.hsbc。x@gmail.com'), []);
    assert.doesNotThrow(() => officialHosts('https://payme.hsbc(/x https://wa.me)/1'));
  });

  it('does not vouch for an official prefix when the original authority continues', () => {
    const { maskOneForLlm } = require('./pipeline/context-llm');
    const { withOfficialHosts } = require('./pipeline/llm-review');
    for (const trick of [
      'https://payme.hsbc:abc',
      'https://payme.hsbc香港',
      'https://payme.hsbc_evil',
      'https://payme.hsbc(1).evil.com/login',
      'https://payme.hsbc!.evil.com/login',
      'https://payme.hsbc;.evil.com/login',
      'https://payme.hsbc,.evil.com/login',
      'https://payme.hsbc（1）.evil.com/login',
      'https://payme.hsbc（測試）.evil.com/login',
      'https://payme.hsbc:80;a/login',
      'https://hsbc.com:whatsapp.com@hsbc.com/',
      '聯絡 "https://payme.hsbc/login"@evil.com 查詢',
      '聯絡 "chan payme.hsbc/login"@evil.com 查詢',
      '聯絡 "https://payme.hsbc/login?a=b c"@evil.com 查詢',
      '聯絡 "https://payme.hsbc/a\\"b"@evil.com 查詢',
      'https://payme.hsbc,thanks',
      'https://payme.hsbc,evil.com',
      'https://payme.hsbc!x/login',
    ]) {
      assert.deepEqual(hosts(trick), [], trick);
      const masked = maskOneForLlm(trick, []);
      assert.equal(withOfficialHosts('BASE', masked), 'BASE', `${trick} -> ${masked}`);
      assert.equal(masked.includes('evil.com'), false, `${trick} -> ${masked}`);
    }
    for (const trick of [
      'https://payme.hsbc:99999',
      'https://payme.hsbc:99999/login',
      'https://payme.hsbc:99999,please',
      'https://example.com:99999/?next=https://payme.hsbc/login',
      'https://example.com:abc/?next=https://payme.hsbc/login',
      'https://example.com[a]/?next=https://payme.hsbc/login',
      'https://example.com:80;a/?next=https://payme.hsbc/login',
      'https://[bad]/?next=https://payme.hsbc/login',
      'example.com:65536/?next=https://payme.hsbc/login',
      "https://evil.com/pay'https://payme.hsbc/login",
      "https://evil.com/pay'?next=https://payme.hsbc/login",
    ]) {
      assert.deepEqual(hosts(trick), [], trick);
      const masked = maskOneForLlm(trick, []);
      assert.equal(withOfficialHosts('BASE', masked), 'BASE', `${trick} -> ${masked}`);
      assert.equal(masked.includes('example.com'), false, `${trick} -> ${masked}`);
      assert.equal(masked.includes('payme.hsbc'), false, `${trick} -> ${masked}`);
    }
    for (const captionPrefixed of [
      '查詢?https://payme.hsbc/login',
      '網址/https://payme.hsbc/login',
      '標籤#https://payme.hsbc/login',
      '見上文?payme.hsbc/login',
      'https://example.com,請瀏覽https://payme.hsbc/login',
      "'https://payme.hsbc/login'",
    ]) {
      assert.deepEqual(hosts(captionPrefixed), ['payme.hsbc'], captionPrefixed);
      const masked = maskOneForLlm(captionPrefixed, []);
      assert.equal(masked.includes('payme.hsbc'), true, `${captionPrefixed} -> ${masked}`);
      assert.equal(masked.includes('example.com'), false, `${captionPrefixed} -> ${masked}`);
      assert.notEqual(withOfficialHosts('BASE', masked), 'BASE', `${captionPrefixed} -> ${masked}`);
    }
    for (const listedTrick of [
      'https://payme.hsbc(1).wsd-gov.com/login',
      'https://payme.hsbc!.wsd-gov.com/login',
    ]) {
      assert.deepEqual(hosts(listedTrick), [], listedTrick);
      assert.equal(matchLinkScam(listedTrick).id, 'malicious_host', listedTrick);
      const masked = maskOneForLlm(listedTrick, []);
      assert.equal(withOfficialHosts('BASE', masked), 'BASE', `${listedTrick} -> ${masked}`);
      assert.ok(masked.includes('XXX'), `${listedTrick} -> ${masked}`);
      assert.equal(masked.includes('wsd-gov.com'), false, `${listedTrick} -> ${masked}`);
    }
    assert.deepEqual(hosts('https://payme.hsbc:8080'), ['payme.hsbc']);
    assert.deepEqual(hosts('https://payme.hsbc:0000080/login'), ['payme.hsbc']);
    for (const bracketOrJson of [
      '<https://payme.hsbc>',
      '<https://payme.hsbc>，請勿點擊',
      '{"url":"https://payme.hsbc/a","email":"a@b.com"}',
      '{"url":"https://payme.hsbc","email":"a@b.com"}',
      '{"url":"https://payme.hsbc/x","email":"x"@b.com}',
    ]) {
      assert.deepEqual(hosts(bracketOrJson), ['payme.hsbc'], bracketOrJson);
      const masked = maskOneForLlm(bracketOrJson, []);
      assert.equal(masked.includes('payme.hsbc'), true, `${bracketOrJson} -> ${masked}`);
      assert.equal(masked.includes('b.com'), false, `${bracketOrJson} -> ${masked}`);
      assert.notEqual(withOfficialHosts('BASE', masked), 'BASE', `${bracketOrJson} -> ${masked}`);
    }
  });

  it('does not vouch when authority remnants hide inside a mask token', () => {
    assert.deepEqual(hosts('https://payme.hsbc/<PII_1>'), ['payme.hsbc']);
    assert.deepEqual(hosts('https://payme.hsbc./x'), ['payme.hsbc']);
    for (const redacted of [
      'https://payme.hsbc<PII_1>',
      'https://payme.hsbc.<PII_1>',
      'https://payme.hsbc_<PII_1>',
      '<PII_1>payme.hsbc/x',
    ]) {
      assert.deepEqual(hosts(redacted), [], redacted);
    }
  });
});
