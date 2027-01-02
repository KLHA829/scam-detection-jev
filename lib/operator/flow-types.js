'use strict';

/**
 * @typedef {import('../core/types').WhatsAppTransport & {
 *   getSelfWid: () => string|null,
 *   isSelfChatId: (chatId: string) => Promise<boolean>|boolean,
 *   sendText: (to: string, text: string) => Promise<any>,
 *   sendPoll: (to: string, poll: any) => Promise<any>,
 *   getChat: (id: string) => Promise<any>,
 *   getContact?: (id: string) => Promise<any>,
 *   getChatContact: (chat: any) => Promise<any>,
 *   archiveChat: (chat: any) => Promise<any>,
 * }} OperatorTransport
 */

/**
 * @typedef {Object} ActionPacer
 * @property {(fn: () => Promise<any>) => Promise<any>} exclusive
 * @property {() => Promise<any>} pause
 * @property {number} [gapMs]
 */

/**
 * @typedef {Object} OperatorState
 * @property {() => boolean} pinned
 * @property {(mode: string) => any} choose
 * @property {(pollId: string) => any} rememberSetupPoll
 * @property {(pollId: string) => any} rememberReconfigurePoll
 * @property {() => any} [clearSetupPoll]
 * @property {() => boolean} [needsSetup]
 * @property {() => string} [mode]
 * @property {() => boolean} [paused]
 * @property {() => any} [pause]
 * @property {() => any} [resume]
 * @property {() => boolean} [awaitingChoice]
 * @property {(pollId: string) => boolean} [isSetupPoll]
 * @property {(now?: number) => boolean} [setupReminderDue]
 * @property {(now?: number) => any} [noteSetupReminder]
 */

/**
 * @typedef {Object} ReviewQueue
 * @property {(row: import('../core/types').ReviewQueueRecord) => any} add
 * @property {(pollId: string) => import('../core/types').ReviewQueueRecord|null|undefined} get
 * @property {(pollId: string, action?: import('../core/types').GuidedAction) => import('../core/types').ReviewQueueRecord|null|undefined} consume
 * @property {(record: import('../core/types').ReviewQueueRecord, patch: Partial<import('../core/types').GuidedAction>, beforeWrite?: boolean) => void} checkpoint
 * @property {(owner: string) => import('../core/types').ReviewQueueRecord[]} pendingActions
 * @property {(owner: string, blockId: string) => boolean} hasUndo
 * @property {() => string|null} [accountId]
 * @property {(pollId: string, options?: { sessionEnded?: boolean, accountId?: string|null, currentAccountId?: string|null }) => any} release
 * @property {(pollId: string) => boolean} isPendingVoid
 * @property {(pollId: string) => string|null} [voidReason]
 * @property {(pollId: string) => boolean} [isVoided]
 * @property {(pollId: string) => void} [settle]
 * @property {(pollId: string, reason: string) => any} [retire]
 * @property {() => import('../core/types').ReviewQueueRecord[]} [findOpenUnblock]
 * @property {() => import('../core/types').ReviewQueueRecord[]} [findOpenReview]
 * @property {() => number} [openReviewCount]
 * @property {() => boolean} [reviewQueueFull]
 * @property {(reason?: string) => number} [clearOpenReviews]
 * @property {(pollId: string, now?: number, replacementPollId?: string|null) => any} [noteReviewRepoll]
 * @property {(pollId: string, now?: number) => any} [noteReviewReminder]
 */

/**
 * @typedef {Object} ActionNoticeOptions
 * @property {() => boolean} [isCurrent]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {import('../core/types').MaskClient} [maskClient]
 * @property {any} [maskCache]
 * @property {Record<string, any>} [llmReview]
 * @property {string} [listName]
 * @property {ActionPacer} pacer
 * @property {ReviewQueue} [reviewQueue]
 */

/**
 * @typedef {Object} UnblockPollInput
 * @property {string} chatId
 * @property {string|null} [blockId]
 * @property {string|null} [priorBlockId]
 * @property {string|null} [digits]
 * @property {string|null} [formattedNumber]
 * @property {string|null} [contactName]
 * @property {string|null} [blockContactName]
 * @property {import('../core/types').IncomingDecision} [decision]
 * @property {boolean} [renamed]
 * @property {boolean|null} [savedContact]
 * @property {string|null} [listName]
 * @property {boolean} [askedAgain]
 */

/**
 * @typedef {Object} OperatorDeps
 * @property {ReturnType<typeof import('./screening-status').createScreeningStatus>} [screening]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {() => boolean} [isCurrent]
 * @property {OperatorTransport} transport
 * @property {ReturnType<typeof import('../store/operator-mode').createOperatorState>} operator
 * @property {ReviewQueue} reviewQueue
 * @property {ActionPacer} pacer
 * @property {any} [botContactNames]
 * @property {any} [stateDb]
 */

/**
 * @typedef {Object} OperatorCommand
 * @property {string} kind
 * @property {string|null} [digits]
 */

/**
 * @typedef {Object} SelfChatMessage
 * @property {string} type
 * @property {string} [body]
 * @property {boolean} [fromMe]
 * @property {boolean} [isForwarded]
 * @property {boolean} [hasQuotedMsg]
 * @property {() => Promise<any>} getChat
 * @property {() => Promise<string|null>} [getQuotedMessageId]
 */


module.exports = {};

/**
 * @typedef {import('../core/types').WhatsAppTransport & {
 *   name?: string,
 *   inboundDecisionPath?: string|null,
 *   getStoreId?: () => string|null,
 *   stateDb?: any,
 *   getSelfWid: () => string|null,
 *   isSelfChatId: (chatId: string) => Promise<boolean>|boolean,
 *   sendText: (to: string, text: string) => Promise<any>,
 *   sendPoll: (to: string, poll: any) => Promise<any>,
 *   forwardMessage?: (messageId: string|null, targetChatId: string) => Promise<any>,
 *   getChat: (id: string) => Promise<any>,
 *   getChatContact: (chat: any) => Promise<any>,
 *   archiveChat: (chat: any) => Promise<any>,
 *   on: (event: string, handler: (...args: any[]) => any) => any,
 *   initialize: () => Promise<any>,
 *   destroy?: () => Promise<any>,
 * }} BotTransport
 */

/**
 * @typedef {ReviewQueue & {
 *   voidByMessageId: (messageId: string|null, reason: string) => any[],
 *   holdOpenReviews?: (accountId: string|null, before?: number) => number,
 *   releaseHeldReviews?: (accountId: string) => number,
 *   hasEditVoid?: (messageId: string|null) => boolean,
 * }} BotReviewQueue
 */

/**
 * @typedef {Object} BotDeps
 * @property {import('../core/types').MaskClient} [maskClient]
 * @property {Record<string, any>} [llmReview]
 * @property {Record<string, any>} [contextLlm]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {ActionPacer} pacer
 * @property {any} [recentContext]
 * @property {ReturnType<typeof import('../store/operator-mode').createOperatorState>} operator
 * @property {any} [screening]
 * @property {BotReviewQueue} reviewQueue
 * @property {any} [llmCooldownStore]
 * @property {any} [botContactNames]
 * @property {any} [userRestoredChats]
 * @property {any} [caregiverAlert]
 * @property {any} [stateDb]
 * @property {import('../store/inbound-decisions').InboundDecision} [inbound]
 * @property {boolean} [bypassLlmCooldown]
 * @property {string|null} [editedFrom]
 * @property {() => boolean} [isCurrent]
 * @property {() => boolean} [isEdited]
 * @property {() => boolean} [isRevoked]
 * @property {() => Promise<unknown>} [waitTurn]
 * @property {() => void} [releaseTurn]
 */

/**
 * @typedef {Object} WhatsAppMessage
 * @property {any} [id]
 * @property {string|null} [editId]
 * @property {boolean} [fromMe]
 * @property {string} [type]
 * @property {string} [from]
 * @property {string} [chatId]
 * @property {string} [author]
 * @property {string} [body]
 * @property {string} [notifyName]
 * @property {boolean} [isForwarded]
 * @property {() => Promise<any>} getChat
 * @property {() => Promise<any>} getContact
 */
