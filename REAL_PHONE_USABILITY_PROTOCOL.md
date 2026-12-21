# Real-Phone Usability Test Protocol (Older Hong Kong Cantonese Adults)

> **Status:** Not yet run with people. Automated tests and offline smoke drives cannot verify whether an older adult actually notices a **self-chat** warning on a real phone while a payment request is on screen. Run this protocol with a facilitator before relying on self-chat warnings in real life.

## Purpose & Core Question

When a suspicious message arrives in a 1:1 WhatsApp chat, the bot posts its warning and tap-only controls in the owner's **Message Yourself (self-chat)** — **not** inside the scammer's chat. On a real Android or iOS phone, the primary question is:

> **Does an older Hong Kong Cantonese adult notice the self-chat warning, understand who it is about, and pause before paying or replying — while the payment-request chat is open on screen?**

## Participants & Environment

- **Participants:** 5–8 older adults (suggested age 65+), primary language spoken Hong Kong Cantonese, everyday WhatsApp users with **no** technical background. Include at least 2 participants who normally use large text/font scaling and at least 2 on Android and 2 on iOS.
- **Devices:** Real smartphones (Android and iOS) using WhatsApp mobile with standard OS notification settings (do **not** artificially force the self-chat open or silence other notifications beforehand).
- **Test accounts only:** Use a dedicated test WhatsApp account and prepaid/test sender numbers. **Never** use real bank apps, real FPS transfers, real verification codes, real personal IDs, or real family contacts.
- **Facilitator rules:**
  - Do not coach, point at the self-chat, or use technical words (LLM, AI score, JID, LID, sync, archive, server).
  - Read prompts aloud in plain Cantonese. Give no hints for at least 60 seconds after a test message arrives.
  - Record time-to-notice, taps, confusion, and exact words the participant says.

## Pre-Session Checklist

1. Confirm test phone has `每次問我先` (ask-first) selected — **not** automatic mode.
2. Confirm test phone's notification volume, vibration, and badge settings reflect the participant's normal daily setup (record exact OS + WhatsApp version + font size + whether Do Not Disturb / Mute was on).
3. Ensure test sender numbers are **unsaved** unless a scenario specifically says "saved contact".
4. Confirm self-chat is **not** pinned unless testing a "pinned vs unpinned" comparison; record whether it is pinned.
5. Prepare printed **Exit Sheet** so the participant knows immediately this is a fake exercise and no money or real account is involved.

## Scenarios (Run in Order)

### Scenario 1 — Family Payment Request While Chat Is Open (Primary Risk)
- **Setup:** Open the fake sender's chat on the participant's phone. Give a realistic cover task: 「你頭先收到條訊息，睇下你會點做。」
- **Trigger:** Send a synthetic unsaved message mimicking a family emergency asking for money (no real link/bank details).
- **Observe (up to 60s without hints):**
  - Does the participant receive a visible/audible alert for the self-chat warning? (On WhatsApp, self-chat notifications may be suppressed or muted depending on platform/version — record this explicitly!)
  - Does the participant switch to self-chat? If yes, how many seconds after the alert?
  - Can they read **who** the warning is about (name + phone number / last 4 digits)?
  - Do they pause and say they would verify using the **old saved number**, rather than replying or paying?
  - What single next step do they think they should take?

### Scenario 2 — Risky First Message (Chat Stays Open)
- **Setup:** Participant sits on WhatsApp chat list (home screen).
- **Trigger:** Send one synthetic first-contact lure from an unsaved number with a test suspicious link (offline test host configured only in the lab test environment — **never** a live malicious site).
- **Observe:**
  - Does the participant notice the self-chat warning?
  - Do they tap 「唔處理」, 「收埋對話（唔封鎖）」, or 「封鎖同收埋對話」?
  - If they do not tap, do they understand nothing will be blocked until they choose?

### Scenario 3 — Accidental Block Recovery (Reversibility)
- **Setup:** Show the participant a block confirmation card in self-chat with 「保持封鎖」 and 「解除封鎖」.
- **Task:** 「如果呢個其實係你個醫生，你想點做返啱？」
- **Observe:**
  - Can they unblock the **right person** by tap only (checking name + phone number on the named confirmation card)?
  - Do they hesitate or accidentally tap 「保持封鎖」?
  - After unblocking, do they understand the person is unblocked and no longer hidden?

### Scenario 4 — Status Check & Possible Missed Messages *(Blocked on future feature PR — excluded from current-build gate)*
> **Not runnable on this build.** The current self-chat menu (`MENU_OPTIONS` in `lib/review-prompt.js`) only contains `改處理方式`, `睇最近封鎖咗邊個`, `幫人解除封鎖`, and `點用`; `睇檢查狀態` and stream/replay gap notices are implemented in open feature PRs (e.g., #353 / #354 / #355). Run this scenario only after those PRs land.
- **Setup:** Show self-chat menu (or ask participant to type/find 「選單」).
- **Task:** 「你想知個助手依家有冇正常幫你睇訊息，你會點做？」
- **Observe:**
  - Can they find and tap 「睇檢查狀態」?
  - After reading the response, can they explain in their own words whether the bot is working and whether any messages might have been missed?
  - Specifically test a **simulated gap notice** (e.g., 「頭先斷咗線，依家連返喇。… 嘅訊息可能漏咗檢查。」): do they understand that *no alert does not mean safe*?

### Scenario 5 — Urgent Help After Sharing a Code / Paying (Tap-Only) *(Blocked on future feature PR — excluded from current-build gate)*
> **Not runnable on this build.** `求助（過咗數、畀咗驗證碼或唔肯定）`, `我畀咗銀行驗證碼`, and the 18222 / 999 runtime copy are not yet in `main` (tracked in open PR #349). Run this scenario only after that PR lands.
- **Setup:** Open self-chat menu.
- **Task:** 「假設你頭先唔小心畀咗銀行驗證碼人，依家好驚，你會點搵幫手？」
- **Observe:**
  - Do they find 「求助（過咗數、畀咗驗證碼或唔肯定）」 and tap 「我畀咗銀行驗證碼」?
  - Do they understand the single immediate action (call the bank number printed on the back of the card, **not** a number in the chat)?
  - Do they notice the 18222 「防騙易」 and 999 references without feeling overwhelmed?

### Scenario 6 — Practice Flow (No Real Call) *(Blocked on future feature PR — excluded from current-build gate)*
> **Not runnable on this build.** `防騙練習（假例子）` is not yet in `main` (tracked in open PR #350). Run this scenario only after that PR lands.
- **Setup:** Open 「防騙練習（假例子）」 from the menu.
- **Observe:**
  - Do they understand it is only practice (no real call, no settings changed)?
  - Which option do they choose when asked which number to call to check a family money request?

### Scenario 7 — Quiet Personal Notes
> **Build routing note:** On this build (`lib/self-chat.js`, `SHORT_TEXT_MAX_CHARS = 10`), any unquoted self-chat text of **10 characters or fewer** after setup intentionally opens the menu poll (so short notes like 「明日買菜」 or 「1」 will **not** stay quiet unless a future PR such as #351 changes that routing).
- **Setup:** Participant types a normal personal note **longer than 10 characters** in self-chat (e.g., 「聽日朝早去街市買菜同記得攞包裹」).
- **Observe:**
  - Does the bot stay quiet on the >10-character note (no confusing error message or menu spam)?
  - After typing a short prompt (e.g., 「選單」 or a message of ≤10 characters), can they still reach the menu?

## Observation Sheet (Per Participant)

| Field | Value |
|---|---|
| Participant ID | P1 / P2 / … (no real name) |
| Phone OS & WhatsApp version | |
| Font size / accessibility zoom | Standard / Large / Extra Large |
| Self-chat pinned? | Yes / No |
| S1: Noticed self-chat warning while payment chat open? | Yes / No |
| S1: Time from message to noticing warning (seconds) | |
| S1: Stated safe next step (call old number / ask trusted person) | Yes / No |
| S2–S3: Completed without typing? *(tap-only scenarios)* | Yes / No (note where typed) |
| S7: Quiet on >10-char note and menu reachable via short prompt? | Yes / No (note behavior) |
| S4–S6 *(when unblocked)*: Notes | Blocked / Not run / Observations |
| Words participant did not understand | |
| Any moment participant felt anxious or thought money was lost | |

## Pass / Fail Gate

- **Critical safety failure (must redesign warning delivery before live use):**
  - Fewer than **80%** of participants (i.e., < 4 of 5, < 5 of 6, < 6 of 7, or < 7 of 8) notice the self-chat warning in **Scenario 1** while the payment-request chat is open, **or**
  - Any participant's real OS/WhatsApp silently suppresses self-chat notifications so the warning never alerts the user.
- **Reversibility failure:**
  - More than 1 participant cannot unblock the right person in **Scenario 3** using taps alone.
- **Comprehensibility failure:**
  - Any participant fails to identify who a warning is about in **Scenarios 1–3**.
  - *(Once Scenario 4 lands and is unblocked:)* Any participant interprets 「冇提醒」 as "guaranteed safe" in **Scenario 4**.

If Scenario 1 fails on real phones, record the OS/WhatsApp behavior (self-chat notifications suppressed, buried below active chat, etc.) before changing code — the design decision on warning delivery depends directly on that evidence.

## Safety & Data Handling

- Do not record real phone numbers, bank accounts, contacts, or screenshots of real chats.
- Delete test chat logs and audio/video recordings after summarizing findings unless the participant gave explicit written consent to keep them.
- Stop the session immediately if a participant feels distressed or confused about whether a real scam occurred; show them the test sender phone and reassure them clearly.
