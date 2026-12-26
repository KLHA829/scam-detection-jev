# Action receipt

After every completed archive or block, the bot messages the operator's own chat. Every bot self-chat message starts with `🤖 ` so the owner can tell automated notices apart from personal notes. The message names the chat-list contact, the phone, and the local reason (link reason, archive reason). It has no confidence or score line: live inbound uses mask→LLM, so neither the receipt nor the guided card shows `分數`, `封存線`, or `信心` (`lib/action-notice.js`, `lib/action-notice.test.js`). Choosing 唔處理 does not send that receipt.

## Sub-features

- `receipt-archive` starts with `🤖 已收埋對話，未封鎖` and includes `邊個：` and `電話：`.
- `receipt-block` starts with `🤖 已封鎖並收埋對話` when the block and archive finished, `🤖 封鎖未完成，對話已收埋` when the block did not finish but the archive did, `🤖 封鎖未完成，收埋亦未完成` when `blocked === false` and `archived === false` (the live `sendActionNotice` path), or `🤖 封鎖未完成，對話未收埋` when `blocked === false` and `archived` is omitted/undefined (direct `buildActionNotice` calls).
- `receipt-archive-failed` starts with `🤖 收埋未完成`, or `🤖 已封鎖，收埋未完成` when the block finished and the archive did not. The receipt still goes out.
- `receipt-phone-missing` writes `電話：搵唔到號碼` when the number was not resolved, and still names the chat.
- `receipt-guide` sends the local receipt with an independent check and any recovery poll first. Then it masks the transcript and requests a reason key. A valid reason can add one separate `AI 點睇` message.
- Failed masking, missing models, free-form output and stale responses produce no follow-up. Failed operator actions show a Cantonese retry message and the technical error stays in local logs.
- `edit-context` removes an edited message's original body before building the receipt or guided explanation, without consuming another slot in either bounded recent-context window. Run `node --test lib/context-llm.test.js`.
- The raw-text recent-context store defaults to 1000 chats (`maxChats` constructor option, minimum 1). Each chat keeps an independent mixed inbound/user model window and inbound-only receipt window. Pushing refreshes recency; exceeding the cap preferentially drops a chat whose windows are both empty, otherwise the least-recently-pushed chat, never the current one. Reads do not refresh recency. Removing a thread's final bodies releases those body slots while bounded first-contact metadata remains until evicted.
- `receipt-queue-isolation` prepares automatic explanations outside the WhatsApp write queue. Another chat's link-rule archive does not wait for that mask call; each receipt follows its archive attempt, and a block receipt and its unblock poll stay together in the write queue.
- `ignore-skips-queue` keeps an ignored message without a first-contact warning out of the WhatsApp write queue, so it does not wait for another chat's paced block or archive.
- `receipt-leave` answers 唔處理 with `🤖 好，唔處理。我冇封鎖，亦冇收埋對話。` and does not include the chat-list name (`lib/apply-review-choice.js`, `lib/review-prompt.js`).

## How to get to it (user POV)

- Live session: after the bot archives or blocks a DM, open your own WhatsApp chat. The new message is the receipt. The chat-list name is the address-book name for a saved contact, otherwise the push name from before a block renames the contact to `封鎖·…`.
- Guided mode sends the same kind of confirmation after you pick 封鎖同收埋對話 or 收埋對話（唔封鎖） (older aliases 封鎖佢 / 收埋先，唔封鎖 still parse). It does not call the model a second time. 唔處理 sends the one-line leave text.
- Smoke path: `node --test` on `lib/action-notice.test.js`. The tests build the same receipt strings the self-chat sender uses. They do not open WhatsApp.

## Driving it with verify-scam-bot

Preconditions:

- Working directory is the repo root.
- No stub worker is required.
- `LLM_REVIEW_API_URL` may be empty. The tests inject `fetchImpl` or omit the model.

- **Receipt text.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'states who was blocked, the phone, and the local reason|says the phone was not resolved and still names the chat|keeps a local receipt when the model explanation is missing|uses the address-book name for a saved contact|uses the push name before a block renames an unsaved contact' \
  lib/action-notice.test.js
```

Exit code `0`. The block receipt matches `已封鎖並收埋對話`, `邊個：阿明`, and `電話：85290000000`, with no `分數` or `信心` line. The unresolved-phone receipt matches `已收埋對話，未封鎖` and `電話：搵唔到號碼`.

- **Queue isolation.** Run `node --test lib/receipt-latency.test.js`. A second chat archives within 150 ms while the first receipt's 250 ms mask call is pending. Success, failed mask, and failed archive cases retain their receipts and archive-before-receipt order.

- **Ignore skips the write queue.** Run `node --test --test-name-pattern "does not queue an ignored message" lib/action-pacer.test.js`. Exit code `0`: two ignored messages from one chat return while another chat's write holds the queue, and `exclusive` is never called.

- **Name and phone stay off the chat API.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'sends only the desensitised transcript to the chat API' \
  lib/action-notice.test.js
```

Exit code `0`. The request body contains typed mask tokens and does not contain `91234567`, `陳大文`, or the chat-list name and phone that appear on the receipt.

- **Leave does not receipt the identity.** Run:

```bash
node --test --test-reporter tap \
  --test-name-pattern 'adds the local identity after archive or block and does not add a model section' \
  lib/action-notice.test.js
```

Exit code `0`. The 收埋對話（唔封鎖） text matches `🤖 已收埋對話（冇封鎖）` and `邊個：阿明`. The 唔處理 text is exactly `🤖 好，唔處理。我冇封鎖，亦冇收埋對話。`

- **Proof.** Save TAP to `evidence/<UTC-stamp>-action-receipt/node-test.txt`. The archive/block cases show the headline and the `邊個：` line. The leave case shows the one-line text.

## Gotchas

- Only locally written Cantonese reasons are displayed. The optional model receives a masked transcript, with receipt identity added locally. The owner already has advice and any available controls while that call runs.
- The model section is absent on a guided confirmation. That confirmation repeats the name, phone, and local reason and does not call the model again.
- A receipt is not proof that WhatsApp accepted the message. The offline tests assert the string `buildActionNotice` and `applyReviewChoice` produce. A live send requires `[OK] WhatsApp client ready`.
- Choosing 唔處理 does not archive, block, or include the chat-list name.
