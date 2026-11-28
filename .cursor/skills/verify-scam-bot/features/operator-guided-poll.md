# Guided poll

In guided mode the bot forwards a suspicious DM to the operator's own chat, explains it only after `POST /v1/mask`, and waits. Nothing is archived or blocked until the operator picks 封鎖並封存, 只封存, or 留低. The explanation model cannot press a choice.

## Guided explanation queue isolation

`node --test lib/guided-latency.test.js` locks slow mask/LLM isolation from other
chats' archives, same-chat delivery order, exclusive writes with no added pauses,
concurrent duplicate claims, and retry after delivery produces no poll.

## Sub-features

- `rename-pacing-wiring` runs the real `vote_update` handler and checks no rename, successful block, and saved-contact metadata on the unblock poll when the contact is saved during rename pacing. `preserves a contact saved during guided vote rename pacing` in `lib/wa-handlers.test.js` runs in `bin/drive-agents-invariants` (already in TEST_FILES).
- `rename-pacing` rechecks the live contact after the wait before rename; newly saved contacts still block but keep their names and saved-contact unblock metadata. `guided block preserves a contact saved during rename pacing` in `lib/guided-block-name.test.js` runs in `bin/drive-agents-invariants` (already in TEST_FILES).
- `self-chat-only` accepts operator commands and quoted poll replies only in the operator's own phone/LID chat, never another chat just because the sender is me. `handles operator text commands only in self chat` and `checks self-chat identity:` in `lib/wa-handlers.test.js` cover cross-chat unblock rejection, own-LID mapping, unrelated/empty mappings, and lookup failure; both run in `bin/drive-agents-invariants`.
- `setup-poll` asks `呢個 bot 點處理可疑訊息？` with 自動封鎖同封存 and 逐條問我. Until that poll is answered, only unsaved contacts can be auto-archived, and nobody is auto-blocked. `OPERATOR_MODE=auto` or `OPERATOR_MODE=guided` skips the question. Sending `設定` in the operator's own chat asks again.
- `review-poll` asks `你想點處理？` with 封鎖並封存, 只封存, and 留低. Numeric replies `1`, `2`, and `3` map to those three choices.
- `review-poll-save` does not register a poll when its queue write fails. If delivery is retried after storage recovers, the new poll is saved and recognised after restart. `retries guided delivery after a failed queue save and keeps the retry after restart` in `lib/audit-review-queue.test.js` runs in `bin/drive-agents-invariants`.
- `unblock-poll-save` keeps an already-sent unblock poll in memory if its registration fails, so a vote still works in the same process once storage recovers. `accepts an unblock poll vote after a failed registration save and storage recovery` in `lib/audit-review-queue.test.js` runs in `bin/drive-agents-invariants`.
- `current-setup-poll` accepts mode changes only from the most recently sent setup poll, including after a choice or restart. Superseded setup polls are void.
- `guided-defer` computes the decision and does not call archive or block until the choice arrives.
- `mask-fail-poll` still shows the poll when the mask or the model fails. The card says `解釋暫時出唔到`.
- `malformed-guide` rejects non-string or empty model explanations without coercing objects or arrays into card text. Run `node --test --test-name-pattern='uses fallback text for malformed guided explanations' lib/operator-review.test.js`; the card says `解釋暫時出唔到` and still offers the poll.
- `first-choice` runs the first answer and ignores a second one. 封鎖並封存 is the choice that blocks a saved contact.
- `live-contact-name` preserves a contact saved or named after the poll was sent while still blocking on explicit confirmation. Unsaved contacts keep the bot label; a second pending poll recognises that temporary label and retains unblock cleanup metadata.
- `sibling-unblock-polls` closes all pending unblock polls for the same chat after successful 解除封鎖 or explicit 保持封鎖. A failed unblock reopens every poll closed by that attempt, allowing a sibling vote to retry; previously closed polls stay closed.
- `edit-voids-poll` voids the open review poll when the sender edits the message. A vote or quoted reply on the old poll does nothing and gets `呢個投票已作廢`. The edited text is reviewed again and gets a new poll only if it is still suspicious.
- `edit-during-review` discards the original model verdict and replaces the transcript entry by message ID, even after two rapid edits. `never publishes a saved-contact poll from a model verdict superseded by an edit` in `lib/wa-handlers.test.js` runs in `bin/drive-agents-invariants`.
- `empty-edit-context` drops the original even when the new body is empty. `lib/context-llm.test.js` locks `drops the original when an edit is empty` and `does not resend the original after an empty edit with 0 earlier messages` / `1 earlier messages`; `bin/drive-mask-before-llm` includes all three. An empty remaining window skips the model; otherwise only remaining messages are reviewed. `wa-bridge` sends `prevBody: null` when the prior body was never cached, so clearing an uncached caption still voids the poll; `voids the guided poll when an uncached caption edit becomes empty` in `lib/wa-handlers.test.js` and `TestEditEventDistinguishesUncachedPreviousBody` in `wa-bridge/bridge_test.go` lock the boundary.
- `legacy-migration-edit` reissues only actionable same-account legacy polls. A replacement review poll keeps the normalized source message ID so a later edit voids it. Migration stops before sending a replacement when the source edit has already landed, including when it lands during the migration notice; if the edit lands while the replacement poll itself is being sent, that poll is registered already voided instead of becoming an unregistered actionable poll. When the original DM is not in the new bridge cache (for example a clean upgrade), the legacy review is closed fail-closed with a local missing-context notice rather than a contextless replacement. A cached attachment that the text-only bridge cache cannot forward is no longer misreported as missing; it gets a distinct unsupported-media notice. `reissues actionable legacy review and unblock polls for the same account`, `does not send a migrated replacement when the source edit lands during forwarding`, `does not send a migrated replacement when the source edit lands during the migration notice`, `registers a migrated replacement as voided when the source edit lands while sending it`, `retires a legacy review without a replacement when the source message cannot be forwarded`, and `retires a legacy review with an unsupported-media notice when forward rejects the type` in `lib/wa-handlers.test.js` run in `bin/drive-agents-invariants`.

## How to get to it (user POV)

- On the first ready session the bot posts the setup poll to your own chat. Pick 逐條問我, or set `OPERATOR_MODE=guided` before `npm start`.
- When a suspicious 1:1 DM arrives, your own chat receives the forwarded message, a local facts card (score, lure label, what would have happened), and the poll `你想點處理？`.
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
  --test-name-pattern 'maps poll labels and numeric replies|lets OPERATOR_MODE pin the choice and skip setup|keeps automatic handling until a choice is stored' \
  lib/operator-review.test.js
```

Exit code `0`. `封鎖並封存` is `block`, `2` is `archive`, `3 留低` is `leave`, `逐條問我` is `guided`.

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

Exit code `0`. The card text matches `解釋暫時出唔到`. `sendPoll` may throw; the text card is still sent and the queue item stays unresolved.

- **First choice wins.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'executes the first choice and ignores a second one' \
  lib/operator-review.test.js
```

Exit code `0`. The first 封鎖並封存 confirmation matches `已封鎖並封存`. A later choice does not run.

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

- **Edit voids the old poll.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'voids the guided poll when its message is edited|re-reviews an edited model-flagged DM|does not let the context review|voids only the open review polls' \
  lib/wa-handlers.test.js lib/unblock-poll.test.js
```

Exit code `0`. After an edit to `Hello`, 只封存 on the old poll archives nothing and the reply matches `作廢`. Editing back to the lookalike link opens a new poll.
A failed queue write leaves the old poll unresolved in the queue but rejects stale votes in the running bot. Retrying the edit after storage recovers saves the void and re-reviews the edited text despite the LLM cooldown.

- **Proof.** Save TAP to `evidence/<UTC-stamp>-operator-guided-poll/node-test.txt`. It includes `ok` for `does not archive or block, and returns the bodies to desensitise` and for `still offers the poll when the explanation is unavailable`.

## Gotchas

- **Block failure still archives.** `node .cursor/skills/verify-scam-bot/bin/drive-guided-block-failure`
  drives the real vote handler with a throwing block and both successful and failed archives.
  Receipts distinguish the archive outcome and neither case offers an unblock poll.
  Pass another checkout path to drive that version (`EXPECT_BEFORE=1` disables fixed-outcome assertions).
  Regression: `node --test --test-name-pattern='archives after block throws' lib/operator-review.test.js`.

- The explanation is requested only after `/v1/mask`. A failed mask skips the explanation and still shows the poll. The model cannot archive, block, or hide the card.
- Suspicious DMs from saved contacts open a card in every mode. Run `node --test --test-name-pattern='alerts on suspicious saved contacts' lib/wa-handlers.test.js` to check that only an explicit vote archives; the test also runs in `bin/drive-malicious-host-block`.
- The first choice on a review poll is the one that runs. A second vote is ignored.
- An edit voids the open poll for that message. Unblock polls are not touched.
- Until the setup poll is answered, only unsaved chats may auto-archive, and none auto-block. Guided mode waits for a choice for every suspicious chat.
- `自動封鎖同封存` is today's automatic path: malicious-host list may block unsaved contacts after masked AI confirmation; lookalike hits and short links go through masked AI review (archive only), and scores do not drive live actions. The receipt feature then messages your own chat.
- Replying `今日食飯` does not select a choice.
