# Guided poll

In guided mode the bot sends a local warning and decision poll to the operator's own chat. Every bot self-chat message and poll title starts with `🤖 ` so the owner can tell it apart from personal notes; the prefix is stripped before parsing quoted choices. The original DM stays in its chat. Nothing is archived or blocked until the operator picks 唔處理, 收埋對話（唔封鎖）, or 封鎖同收埋對話. The explanation model cannot press a choice.

## Guided explanation queue isolation

`node --test lib/guided-latency.test.js` locks slow mask/LLM isolation from other
chats' archives, same-chat delivery order, exclusive writes with no added pauses,
concurrent duplicate claims, and retry after delivery produces no poll.

`node --test --test-name-pattern='sends safety advice|keeps a complete warning' lib/wa-handlers.test.js` holds the optional model response. The production handlers send advice and register a decision or recovery poll first. An edit, vote, account change or newer warning suppresses a late explanation. Invalid, long, link-bearing or code-bearing output leaves the original advice and controls in place.

## Sub-features

- `rename-pacing-wiring` runs the real `vote_update` handler and checks no rename, successful block, and saved-contact metadata on the unblock poll when the contact is saved during rename pacing. `preserves a contact saved during guided vote rename pacing` in `lib/wa-handlers.test.js` runs in `bin/drive-agents-invariants` (already in TEST_FILES).
- `rename-pacing` rechecks the live contact after the wait before rename; newly saved contacts still block but keep their names and saved-contact unblock metadata. `guided block preserves a contact saved during rename pacing` in `lib/guided-block-name.test.js` runs in `bin/drive-agents-invariants` (already in TEST_FILES).
- `self-chat-only` accepts operator commands and quoted poll replies only in the operator's own phone/LID chat, never another chat just because the sender is me. `handles operator text commands only in self chat` and `checks self-chat identity:` in `lib/wa-handlers.test.js` cover cross-chat unblock rejection, own-LID mapping, unrelated/empty mappings, and lookup failure; both run in `bin/drive-agents-invariants`.
- `setup-poll` asks `🤖 見到可疑訊息，你想我點做？` with `每次問我先`, `幫我自動處理` and `開選單求助（唔改設定）` (earlier labels `自動封鎖同封存` / `逐條問我` are still accepted on old polls). Opening the menu leaves consent pending and the original mode choices usable. Until that poll is answered, the bot stays ask-first (`guided`): no automatic archive, block, label, or label-clear writes run. `OPERATOR_MODE=auto` or `OPERATOR_MODE=guided` skips the question. Sending `設定` in the operator's own chat asks again.
- Review polls and fallbacks identify the chat and offer 唔處理, 收埋對話（唔封鎖）, and 封鎖同收埋對話. Numeric replies follow the order of the quoted poll or fallback, including older messages. With no name or phone, send only safety advice and leave the chat open.
- `review-poll-save` does not register a poll when its queue write fails. If delivery is retried after storage recovers, the new poll is saved and recognised after restart. `retries guided delivery after a failed queue save and keeps the retry after restart` in `lib/audit-review-queue.test.js` runs in `bin/drive-agents-invariants`.
- `unblock-poll-save` keeps an already-sent unblock poll in memory if its registration fails, so a vote still works in the same process once storage recovers. `accepts an unblock poll vote after a failed registration save and storage recovery` in `lib/audit-review-queue.test.js` runs in `bin/drive-agents-invariants`.
- `current-setup-poll` accepts mode changes only from the most recently sent setup poll, including after a choice or restart. Superseded setup polls are void.
- `guided-defer` computes the decision and does not call archive or block until the choice arrives.
- `mask-fail-poll` delivers the local warning and poll before the explanation mask or model request can fail.
- `malformed-guide` accepts a single supported reason key and renders a locally written Cantonese sentence. Run `node --test --test-name-pattern='keeps the local warning and poll for malformed guided explanations' lib/operator-review.test.js` to check that invalid replies produce no follow-up.
- `first-choice` runs the first answer and ignores a second one. 封鎖同收埋對話 is the choice that blocks a saved contact.
- `live-contact-name` preserves a contact saved or named after the poll was sent while still blocking on explicit confirmation. Unsaved contacts keep the bot label; a second pending poll recognises that temporary label and retains unblock cleanup metadata.
- `sibling-unblock-polls` closes all pending unblock polls for the same chat after successful 解除封鎖 or explicit 保持封鎖. A failed lookup before dispatch allows a sibling vote to retry. Once an unblock is attempted, siblings stay closed even if its reply is lost.
- `pause-controls` active auto mode can pause and resume automatic handling. Paused state persists across reloads even when `OPERATOR_MODE` is pinned, corrupt or unreadable state fails safe paused, automatic archive/block/label/clear writes are suppressed, pause/resume controls are hidden in guided or pre-setup state, and menu taps refresh the primary menu immediately (`lib/pause-controls.test.js`: `persists paused state across reloads even when OPERATOR_MODE is pinned`, `blocks automatic archive and block without even writing a block log`, `shows 3 options before setup / guided and only the relevant pause control otherwise`, `refreshes the primary menu immediately after tapping pause or resume`).
- `named-unblock` turns `解除 1` into a picker, rejects a changed phone mapping or contact after selection, uses the saved name at confirmation and refuses a later name change, and sends a fresh follow-up menu after typed 保持 (`lib/named-unblock.test.js`: `解除 １ opens a picker instead of selecting the number ending in 1`, `rejects a changed phone mapping or contact after selection`, `uses the saved name at confirmation and refuses a later name change`, `typed 保持 sends a fresh follow-up menu poll that still accepts taps`).
- `per-account-review-cap` counts only the current account's open cards toward `REVIEW_QUEUE_MAX_OPEN`; another account's open cards neither fill the cap nor block new work (`does not count another account's open cards toward the cap` in `lib/review-queue-transactional.test.js`).
- `edit-cycle-review` reviews a new edit even when its text was seen before, while replaying the same edit keeps its earlier decision (`reviews an edit back to earlier text, but not a replay of the same edit` in `lib/inbound-decisions.test.js`).
- `edit-voids-poll` voids the open review poll when the sender edits the message. A vote or quoted reply on the old poll does nothing and gets `呢張問卷已經作廢`. The edited text is reviewed again and gets a new poll only if it is still suspicious.
- `edit-during-review` discards the original model verdict and replaces the transcript entry by message ID, even after two rapid edits. `never publishes a saved-contact poll from a model verdict superseded by an edit` in `lib/wa-handlers.test.js` runs in `bin/drive-agents-invariants`.
- `empty-edit-context` drops the original even when the new body is empty. `lib/context-llm.test.js` locks `drops the original when an edit is empty` and `does not resend the original after an empty edit with 0 earlier messages` / `1 earlier messages`; `bin/drive-mask-before-llm` includes all three. An empty remaining window skips the model; otherwise only remaining messages are reviewed. `wa-bridge` sends `prevBody: null` when the prior body was never cached, so clearing an uncached caption still voids the poll; `voids the guided poll when an uncached caption edit becomes empty` in `lib/wa-handlers.test.js` and `TestEditEventDistinguishesUncachedPreviousBody` in `wa-bridge/bridge_test.go` lock the boundary.

## How to get to it (user POV)

- On the first ready session the bot posts the setup poll to your own chat. Pick 每次問我先, or set `OPERATOR_MODE=guided` before `npm start`.
- When a suspicious 1:1 DM arrives, your own chat receives a warning beginning with `🤖 先停一停`, how to check using an old saved number, `邊個`, one `點解`, then a `🤖 `-prefixed named poll recommending `唔處理` when unsure. A later `🤖 AI 點睇` message can give one reason within `REVIEW_GUIDE_MAX_CHARS` (default 80).
- Pick one option, or reply `1` / `2` / `3` while quoting the poll. The first answer is the one that runs.
- Smoke path: `node --test` on `lib/operator-review.test.js`. The tests call `deliverGuidedReview`, `parseReviewChoice`, and `processIncomingMessage` with `operatorMode: 'guided'`. They do not open WhatsApp.

## Driving it with verify-scam-bot

Preconditions:

- Working directory is the repo root.
- No stub HTTP worker is required. Tests use the in-process stub client or a mask function that throws.
- Leave `OPERATOR_MODE` unset in the shell unless a case sets it inside the test.

- **Poll labels.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'maps poll labels and numeric replies|lets OPERATOR_MODE pin the choice and skip setup|asks first until a choice is stored' \
  lib/operator-review.test.js
```

Exit code `0`. `封鎖佢` and `封鎖並封存` (earlier label) are `block`, `2` is `archive`, `3 留低` is `leave`, `逐條問我` (earlier label for 每次問我先) is `guided`.

- **First-run replies.** Run `node --test --test-name-pattern='first-run setup replies' lib/wa-handlers.test.js`. New setup and reconfiguration polls include `開選單求助（唔改設定）`. A reply quoting the current question can receive a hint. Standalone digits stay quiet. Reminders follow `SETUP_REMINDER_MS` and `SETUP_REMINDER_MAX`.
- **Personal notes.** Run `npm test -- lib/operator-input-invariants.test.js lib/operator-help.test.js lib/mini-whatsapp.test.js`. Check short and long notes, pasted numbers, lists, media captions and unrelated quotes including `設定`. Expect zero actions before and after setup, including while changing mode. Send `選單`, `menu`, `求助` or `點用` on its own to open the menu. Send `幫助` or `help` for instructions and the menu. Verify that setup and open decisions stay pending.
- **Menu poll.** Run `node --test --test-name-pattern='menu poll' lib/wa-handlers.test.js`. The slim primary menu always offers `求助（過咗數、畀咗驗證碼或唔肯定）`, `睇檢查狀態` and `更多功能（改方式、練習、點用）`; it adds `暫停自動處理` only in active auto mode, `恢復自動處理` only in paused auto mode, and `幫人解除封鎖` when active blocks or open unblock polls exist. The `更多功能` submenu offers `改處理方式`, `防騙練習（假例子）`, `幫人解除封鎖`, `睇最近封鎖咗邊個`, `點用` and `返選單`, plus `清走舊提示卡` when open review cards exist; the primary menu also shows `清走舊提示卡` when the review queue is at its cap. Pause/resume taps refresh the primary menu immediately (`lib/pause-controls.test.js`). It follows mode confirmation, keep/unblock and help. Test `幫人解除封鎖` with a named confirmation and `保持封鎖` first, and check named unblock picker/confirmation behavior with `node --test lib/named-unblock.test.js`.
- **Hong Kong help.** Run `npm test -- lib/operator-help.test.js lib/mini-whatsapp.test.js`. Before setup, tap `開選單求助（唔改設定）`, then `求助（過咗數、畀咗驗證碼或唔肯定）`. Check the three bank cases, account recovery, 18222 advice, reporting and emergency guidance. Each page offers `返選單`. Check that review and unblock records stay open, setup remains pending and mask/model request counts stay zero. If a requested poll fails, the same advice is available by text.
- **Practice.** In the same tests open `更多功能（改方式、練習、點用）` and choose `防騙練習（假例子）`, try the new number, tap `再練一次` and choose the known number. Check the option for someone without an old number too. Each step is fictional and offers `返選單`. Only self-chat polls are sent on success. Mode, live reviews and undo records stay intact.
- **Bulk-clear review cards.** Run `npm test -- lib/clear-open-reviews.test.js`. Hitting `REVIEW_QUEUE_MAX_OPEN` sends the safety warning plus one active `清走舊提示卡` confirmation poll even through a burst of queue-full messages. `唔清，返選單` cancels with zero changes and lets a later queue-full event offer a fresh poll; `全部唔處理（清走舊提示卡）` clears only open review cards and reminder polls, replies with the count plus a courtesy menu, and performs zero WhatsApp block/archive/rename writes. Tapping an old cleared card replies with the cleared notice, and a failed queue save fails closed. The cap is per account (`does not count another account's open cards toward the cap` in `lib/review-queue-transactional.test.js`).

- **Current setup poll only.** Run `node --test --test-name-pattern='ignores superseded setup polls' lib/wa-handlers.test.js`. The actual client vote handler ignores old polls and accepts the current poll across restarts.

- **Defer the action.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'does not archive or block, and returns the bodies to desensitise|leaves an ordinary message alone' \
  lib/operator-review.test.js
```

Exit code `0`. The AI-confirmed lookalike DM returns `deferred: true`, decision action `archive`, and empty archive/block callback lists. An ordinary DM is left alone.

- **Poll survives a failed mask.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'still offers the poll when the explanation is unavailable|keeps the card when the model fails|still offers the poll$' \
  lib/operator-review.test.js
```

Exit code `0`. The card starts with `🤖 先停一停` and tells the owner to call a previously saved number. When `sendPoll` throws, the text fallback is queued and the item stays unresolved.

- **First choice wins.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'executes the first choice and ignores a second one' \
  lib/operator-review.test.js
```

Exit code `0`. The first 封鎖同收埋對話 confirmation matches `🤖 已封鎖同收埋對話`. A later choice does not run.

- **Live contact names and repeated guided blocks.** Run:

```bash
node --test lib/guided-block-name.test.js
```

Exit code `0`. Live saved names survive explicit blocks, unsaved contacts are renamed,
and unblock deletes the temporary contact even after two pending polls both block it.
These cases also run in `bin/drive-agents-invariants` as part of the CI smoke.

- **Sibling unblock polls close together.** Run:

```bash
node --test lib/sibling-unblock-polls.test.js
```

Exit code `0`. Real client handlers with WhatsApp stubbed create two guided blocks
for one chat. Successful unblock or explicit keep closes its sibling, so a later
vote or bare 解除 cannot reuse it. A failed unblock leaves both cards retryable;
a sibling vote retries the WhatsApp action. The handler cases isolate pending polls from the separate
block-history fallback with a temporary `BLOCK_LOG_PATH`. Queue cases cover
restart persistence, unrelated polls, new blocks, failed saves, action retry,
and missing or chatless polls. These cases also run in
`bin/drive-agents-invariants` as part of the CI smoke.

- **Contact renamed during unblock pacing.** Run:

```bash
node --test --test-name-pattern='does not delete a contact renamed during the wait before deletion' lib/wa-actions.test.js
```

Exit code `0`. A user rename while unblock waits before deletion is preserved;
unblock and unmute still run. This also runs in `bin/drive-agents-invariants`.

- **Unblock command history.** Run:

```bash
node --test --test-name-pattern='limits successful block history only after filtering failed attempts|uses the newest successful reblock metadata while preserving open poll priority' lib/operator-commands.test.js
```

Exit code `0`. Failed attempts do not consume the successful-block history limit.
Number-based unblock commands use the newest successful rename metadata per chat;
an open unblock poll still takes priority.

- **Unblock history lifecycle.** `node --test lib/unblock-history.test.js` locks
  successful unblock logging, removal from recent blocks and bare/numbered 解除
  targets, reblocking, failed/kept actions, and best-effort log writes. These
  cases also run in `bin/drive-agents-invariants`.

- **Older unblock targets.** `resolves explicit unblock numbers beyond the latest 20 active blocks`
  in `lib/operator-commands.test.js` checks that numbered 解除 searches all active
  history, while bare 解除 still selects the latest block and 最近封鎖 lists five.
  It also covers ambiguous suffixes and excludes successfully unblocked records.
  This case runs in `bin/drive-agents-invariants`.

- **Exact unblock numbers.** `prefers exact unblock numbers over suffix collisions across full history and polls`
  in `lib/operator-commands.test.js` gives exact-number chats priority over suffix-only
  matches, preserving poll priority for the same chat and ambiguity between distinct
  exact matches or multiple suffix-only matches. It runs in `bin/drive-agents-invariants`.

- **Edit voids the old poll.** `reviews an edit back to earlier text, but not a replay of the same edit` in `lib/inbound-decisions.test.js` also checks that a new edit is reviewed even when its text was seen before, while a replay of the same edit keeps its earlier decision. Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'voids the guided poll when its message is edited|re-reviews an edited model-flagged DM|does not let the context review|voids only the open review polls' \
  lib/wa-handlers.test.js lib/unblock-poll.test.js
```

Exit code `0`. After an edit to `Hello`, 收埋先，唔封鎖 on the old poll archives nothing and the reply matches `作廢`. Editing back to the lookalike link opens a new poll.
A failed queue write leaves the old poll unresolved in the queue but rejects stale votes in the running bot. Retrying the edit after storage recovers saves the void and re-reviews the edited text despite the LLM cooldown.

- **Proof.** Save TAP to `evidence/<UTC-stamp>-operator-guided-poll/node-test.txt`. It includes `ok` for `does not archive or block, and returns the bodies to desensitise` and for `still offers the poll when the explanation is unavailable`.

## Gotchas

- **Interrupted guided actions.** `node .cursor/skills/verify-scam-bot/bin/drive-guided-block-failure`
  drives a failed lookup, an unavailable block, and lost archive and block replies.
  A block unavailable before dispatch can still archive. A lost block reply stops
  follow-up writes, reports uncertainty and offers a named undo. A lost archive
  reply keeps the choice closed and reports uncertainty.
  Pass another checkout path to drive that version (`EXPECT_BEFORE=1` disables fixed-outcome assertions).
  Regression: `npm test -- lib/guided-action.test.js lib/restart-replay-invariants.test.js lib/operator-review.test.js`.

- The explanation is requested only after `/v1/mask`. A failed mask skips the explanation and still shows the poll. The model cannot archive, block, or hide the card.
- Suspicious DMs from saved contacts open a card in every mode. Run `node --test --test-name-pattern='alerts on suspicious saved contacts' lib/wa-handlers.test.js` to check that only an explicit vote archives; the test also runs in `bin/drive-malicious-host-block`.
- The first choice on a review poll is the one that runs. A second vote is ignored.
- An edit voids the open poll for that message. Unblock polls are not touched.
- Until the setup poll is answered, the bot stays ask-first (`guided`), so no chat is auto-archived, auto-blocked, or auto-labeled. Guided mode waits for a choice for every suspicious chat.
- `幫我自動處理` is today's automatic path: malicious-host list may block unsaved contacts after masked AI confirmation; lookalike hits and short links go through masked AI review (archive only), and scores do not drive live actions. The receipt feature then messages your own chat.
- Replying `今日食飯` does not select a choice.

## Unanswered review cards

`resendReviewPolls` replaces dead polls (`repoll: true`) for cards reopened after a same-account re-link regardless of reminder settings, without consuming reminder counts. `sendReviewRemindersIfDue` (hourly check in `whatsapp-bot.js`) nudges the owner in self-chat when a review card has sat unanswered for `REVIEW_REMINDER_MS` (default 24h; `0` disables), at most `REVIEW_REMINDER_MAX` (default 3) times per card, and re-sends the poll. A reminder never archives or blocks. Answering any of a card's polls closes the others; an edited source message voids them all. On logout or account switch the open cards are held (`heldFor`) and not reminded about; when the same account links again they reopen, otherwise they are closed (`voidReason: account_changed`) so another account never sees the previous account's contacts. Covered by `lib/audit-review-queue.test.js` and the re-pair test in `whatsapp-bot.test.js`.
