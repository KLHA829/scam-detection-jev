'use strict';

/**
 * @typedef {Object} HeuristicResult
 * @property {boolean} hit
 * @property {string|null} [id]
 * @property {string|null} [matchedHost]
 * @property {string|null} [matchKind]
 * @property {string|null} [archiveReason]
 */

/**
 * @typedef {Object} LlmReviewResult
 * @property {boolean} ok
 * @property {string} [label]
 * @property {number} [confidence]
 * @property {string[]} [signals]
 * @property {boolean} [should_archive]
 * @property {string} [reason]
 * @property {number} [status]
 * @property {string} [error]
 */

/**
 * @typedef {Object} ContextLlmResult
 * @property {boolean} ok
 * @property {'archive'|'block'|'no_action'|'unknown'|null} [action]
 * @property {boolean} [pitch]
 * @property {boolean} [strong]
 * @property {number} [confidence]
 * @property {string} [reason]
 * @property {number} [status]
 * @property {string} [error]
 */

/**
 * @typedef {Object} IncomingDecision
 * @property {'ignore'|'archive'|'block'|'label'} action
 * @property {string|null} [archiveReason]
 * @property {string|null} [blockReason]
 * @property {string|null} [labelReason]
 * @property {string|null} [heuristicId]
 * @property {string|null} [contactName]
 * @property {boolean} [heldBlock]
 * @property {boolean} [warnFirstContact] confident context verdict held by the first-contact archive guard
 */

/**
 * @typedef {Object} MaskClient
 * @property {string} [baseURL]
 * @property {(texts: string[]) => Promise<any>} maskMessages
 * @property {() => Promise<any>} [health]
 */

/**
 * @typedef {Object} IncomingMessageInput
 * @property {boolean} [fromMe]
 * @property {boolean} [isGroup]
 * @property {boolean} [isChannel]
 * @property {string} [type]
 * @property {boolean} [isMe]
 * @property {string} [body]
 * @property {string} [chatId]
 * @property {string} [from]
 * @property {boolean|null} [savedContact]
 * @property {boolean} [userRestored]
 * @property {boolean} [userRestoredDegraded]
 * @property {string|null} [pushName]
 * @property {string|null} [contactName]
 * @property {boolean} [isForwarded]
 * @property {string|null} [messageId]
 */

/**
 * Optional future/integrator local evidence store seam for `SEMANTIC_MASKING_ENABLED=true`.
 * Live WhatsApp handlers currently leave this unset (fail-closed: those facts are omitted).
 * @typedef {Object} LocalEvidenceStores
 * @property {(chatId: string) => boolean|null} [hasPriorHistory]
 * @property {(chatId: string) => string[]|null} [getVerifiedPayeeAccounts]
 * @property {(chatId: string) => 'CONFIRMED'|'DENIED'|'NOT_COMPLETED'|null} [getVerificationStatus]
 */

/**
 * @typedef {Object} IncomingMessageDeps
 * @property {() => {operatorMode?: string, paused?: boolean, holdBlock?: boolean, userRestored?: boolean, userRestoredDegraded?: boolean}} [liveState]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {MaskClient} [maskClient]
 * @property {Record<string, any>} [llmReview]
 * @property {Record<string, any>} [contextLlm]
 * @property {LocalEvidenceStores} [localEvidenceStores]
 * @property {any} [recentContext]
 * @property {() => Promise<any>} [resolveNumber]
 * @property {(reason?: string|null) => Promise<any>} [archiveChat]
 * @property {() => Promise<any>} [refreshContact]
 * @property {(fn: () => Promise<any>) => Promise<any>} [exclusive]
 * @property {string} [operatorMode]
 * @property {boolean} [paused]
 * @property {boolean} [holdBlock]
 * @property {() => Promise<any>} [pauseAction]
 * @property {any} [llmCooldownStore]
 * @property {any} [botContactNames]
 * @property {boolean} [bypassLlmCooldown]
 * @property {boolean} [deferCooldownRecord]
 * @property {() => boolean} [canAutoWrite]
 * @property {string} [inboundKey]
 * @property {string|null} [editedFrom]
 * @property {() => boolean} [isCurrent]
 * @property {(info: any) => Promise<any>} [blockContact]
 * @property {(info: any) => boolean} [hasContactLabel]
 * @property {(info: any) => Promise<any>} [clearContactLabel]
 * @property {(info: any) => Promise<any>} [labelContact]
 * @property {string|null} [accountId]
 * @property {any} [stateDb]
 * @property {(record: any) => Promise<any>|void} [recordBlock]
 */

/**
 * @typedef {Object} GuidedAction
 * @property {string} id
 * @property {string} accountId
 * @property {string} choice
 * @property {Record<string, 'attempted'|'confirmed'|'uncertain'>} effects
 * @property {string|null} [priorBlockId]
 * @property {string|null} [listName]
 * @property {boolean|null} [savedContact]
 * @property {string} [receipt]
 * @property {boolean} [notified]
 * @property {boolean} [undoSent]
 */

/**
 * @typedef {Object} ReviewQueueRecord
 * @property {string} [kind]
 * @property {string} pollId
 * @property {string|null} [pushName]
 * @property {boolean} [claimed]
 * @property {string} [claimedBy] poll performing the action for this sibling
 * @property {GuidedAction} [guidedAction]
 * @property {boolean} [safeFirstReview] review polls and text fallbacks with the new numeric order
 * @property {string} [chatId]
 * @property {string|null} [messageId]
 * @property {string|null} [digits]
 * @property {string|null} [contactName]
 * @property {string|null} [blockContactName]
 * @property {string|null} [listName]
 * @property {boolean} [renamed]
 * @property {boolean|null} [savedContact]
 * @property {IncomingDecision} [decision]
 * @property {HeuristicResult} [heuristic]
 * @property {string} [createdAt]
 * @property {boolean} [resolved]
 * @property {string} [resolvedAt]
 * @property {string} [voidReason]
 * @property {number} [reminders] review cards only: reminders sent so far
 * @property {string} [remindedAt]
 * @property {string} [heldFor] set while logged out: the account the card belongs to ('' = unknown)
 * @property {string|null} [accountId] linked WhatsApp account the item belongs to
 * @property {boolean} [repoll] reopened after a re-link: its poll is dead, re-send at the next check
 * @property {boolean} [reopened] claimed when the bot restarted: its action may have run, so its poll never acts again
 * @property {boolean} [askedAgain] an unblock poll re-sent after a restart: the earlier unblock may already have run
 * @property {boolean} [safeFirstUnblock] unblock polls where the first option keeps the block
 * @property {string|null} [blockId] exact block log entry, or null for a poll-only block
 * @property {string|null} [priorBlockId] history revision before an uncertain block attempt
 * @property {string} [reminderOf] poll re-sent by a reminder: the card's first poll id
 * @property {Array<{label: string, record: Record<string, any>, at?: string}>} [candidates] `unblock_pick` polls only
 * @property {boolean} [pendingReview] reserved review card waiting for its sent poll id
 * @property {string} [reservationKey] durable key for a pending review reservation
 */

/**
 * @typedef {Object} WhatsAppTransport
 * @property {string} [name]
 * @property {() => string|null} [getSelfWid]
 * @property {() => string} [getSessionId]
 * @property {(chatId: string) => Promise<boolean>|boolean} [isSelfChatId]
 * @property {(to: string, text: string) => Promise<any>} [sendText]
 * @property {(to: string, poll: any) => Promise<any>} [sendPoll]
 * @property {(id: string) => Promise<any>} [getChat]
 * @property {(chat: any) => Promise<any>} [getChatContact]
 * @property {(chat: any) => Promise<any>} [archiveChat]
 * @property {(event: string, handler: (...args: any[]) => any) => any} [on]
 * @property {() => Promise<any>} [initialize]
 */

/**
 * Text that has passed the local PII mask. Only `maskMessagesForLlm` and the transcript
 * builders in `lib/pipeline/context-llm.js` produce it; `requestMaskedChat` accepts nothing else.
 * @typedef {string & { readonly __brand: 'MaskedText' }} MaskedText
 */

module.exports = {};
