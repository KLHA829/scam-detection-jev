'use strict';

// These self-chat polls only navigate. No case, contact, setting or model is needed.
const OPEN_MENU = { id: 'menu', label: '開選單求助（唔改設定）' };
const BACK_TO_MENU = { id: 'menu', label: '返選單' };
const URGENT_HELP = { id: 'urgent_help', label: '求助（過咗數、畀咗驗證碼或唔肯定）' };
const PRACTICE = { id: 'practice', label: '防騙練習（假例子）' };

const STOP = '先停一停。唔好再過數，唔好撳連結，亦唔好畀人驗證碼。';
const EMERGENCY = '喺香港遇到緊急情況，例如有即時危險，即刻打 999。';
const REPORT = '懷疑受騙，保留訊息同過數紀錄，盡快去就近警署報案。';
const ADVICE = '想問係咪騙案？打香港「防騙易」18222，24 小時都可以查詢。';
const BANK = [
  '即刻打畀銀行。攞張提款卡或信用卡，打卡背面嘅電話。',
  '冇卡？開返平時用嘅銀行程式搵客戶服務。唔好打訊息入面嘅號碼。',
].join('\n');
const WHATSAPP = [
  '即刻打電話提親友：「有人可能扮我，唔好過數。」',
  '仲用到 WhatsApp？撳右上角三點（iPhone 撳「設定」或自己張相），再撳「已連結裝置」。',
  '撳唔認得嗰部，再撳「登出」。去「設定」或「你」，撳「帳戶」開「雙重認證」。',
  '入唔到？自己開返手機嘅 WhatsApp，撳「重新登入」，再撳「繼續」。用返自己嘅電話號碼。',
  '唔好將驗證碼話畀任何人知。',
].join('\n');

function helpAnswer(...lines) {
  return {
    name: lines.join('\n'),
    options: [BACK_TO_MENU, { id: 'urgent_help', label: '再揀其他情況' }],
  };
}

// Hong Kong guidance and sources are recorded in the README for offline use.
const HELP_PAGES = {
  urgent_help: {
    name: [
      STOP,
      EMERGENCY,
      '唔使打字。唔好傳私人資料、密碼、驗證碼或者相畀我。',
      '發生咩事？撳一項。',
    ].join('\n'),
    options: [
      { id: 'paid', label: '我已經過咗數' },
      { id: 'bank_code', label: '我畀咗銀行驗證碼' },
      { id: 'unknown_payment', label: '有筆錢唔係我畀嘅' },
      { id: 'whatsapp_code', label: '我畀咗 WhatsApp 驗證碼' },
      { id: 'unsure', label: '唔肯定，想問人' },
      BACK_TO_MENU,
    ],
    fallback: [
      STOP, EMERGENCY,
      '過咗數、畀咗銀行驗證碼或見到唔認得嘅交易？' + BANK,
      '畀咗 WhatsApp 驗證碼？' + WHATSAPP,
      REPORT, ADVICE,
    ].join('\n'),
  },
  paid: helpAnswer(BANK, '同銀行講：「我懷疑受騙，請幫我截停筆錢。」', REPORT),
  bank_code: helpAnswer(BANK, '同銀行講：「我畀咗人銀行驗證碼，請即刻幫我保護戶口。」', REPORT),
  unknown_payment: helpAnswer(BANK, '同銀行講：「有筆錢唔係我畀嘅，請即刻幫我查。」', REPORT),
  whatsapp_code: helpAnswer(WHATSAPP, REPORT),
  unsure: helpAnswer('可能同銀行有關？即刻打卡背面嘅電話搵銀行。', ADVICE, REPORT, EMERGENCY),
};

const EXAMPLE = [
  PRACTICE.label,
  '唔使真係打電話，亦唔會改設定。',
  '有人用新號碼，自稱係阿女，話換咗電話，催你過數。',
].join('\n');
const VERIFY = '真係遇到，唔好過數。用原本儲低嘅號碼打畀阿女，問：「係咪你叫我過數？」';

function practiceFeedback(reason, advice = VERIFY) {
  return {
    name: [PRACTICE.label, reason, advice].join('\n'),
    options: [BACK_TO_MENU, { id: 'practice', label: '再練一次' }],
  };
}

const PRACTICE_PAGES = {
  practice: {
    name: `${EXAMPLE}\n先唔好過數。你會用邊個號碼問清楚？`,
    options: [
      { id: 'practice_known', label: '我平時打畀阿女嘅舊號碼' },
      { id: 'practice_new', label: '訊息入面嘅新號碼' },
      { id: 'practice_unsure', label: '冇舊號碼，點算？' },
      BACK_TO_MENU,
    ],
    fallback: `${EXAMPLE}\n${VERIFY}`,
  },
  practice_known: practiceFeedback('啱喇！新號碼可能係騙徒嘅，用舊號碼問清楚穩陣啲。'),
  practice_new: practiceFeedback('新號碼可能係騙徒嘅，打去都係佢聽。'),
  practice_unsure: practiceFeedback('冇舊號碼都唔緊要。', '真係遇到，唔好過數。搵個信得過嘅人陪你，當面問清楚阿女。'),
};

module.exports = { OPEN_MENU, BACK_TO_MENU, URGENT_HELP, HELP_PAGES, PRACTICE, PRACTICE_PAGES };
