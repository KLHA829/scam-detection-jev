'use strict';

const log = require('../core/log');
const { sendBotText, sendBotPoll } = require('../core/bot-message');
const {
  SETUP_INTRO,
  SETUP_RECONFIGURE_INTRO,
  SETUP_CONFIRMATIONS,
  SETUP_POLL_NAME,
  SETUP_OPTIONS,
  SETUP_REMINDER,
  optionLabels,
} = require('../core/review-prompt');
const { OPEN_MENU } = require('../core/operator-help');
const { messageIdOf } = require('./self-chat');
const { UNVERIFIED, AUTO_PAUSED_LINE } = require('./screening-status');
const { selfWid, sendMenuPoll, PINNED_MODE_TEXT } = require('./menu-flow');

/**
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').OperatorState} operator
 * @param {{reconfigure?: boolean, screening?: import('./flow-types').OperatorDeps['screening']}} [options]
 * @returns {Promise<string|null>}
 */
async function sendSetupPoll(transport, operator, { reconfigure = false, screening } = {}) {
  const wid = selfWid(transport);
  if (!wid) {
    log.warn('self chat unavailable; operator setup not sent');
    return null;
  }
  const intro = reconfigure ? SETUP_RECONFIGURE_INTRO : SETUP_INTRO;
  const status = screening?.describe({ nextStep: '請撳下面問卷揀一個。' }) ?? UNVERIFIED;
  await sendBotText(transport, wid, `${status}\n\n${intro}`);
  const sent = await sendBotPoll(transport, wid, {
    name: SETUP_POLL_NAME,
    options: optionLabels([...SETUP_OPTIONS, OPEN_MENU]),
    allowMultipleAnswers: false,
  });
  const id = messageIdOf(sent);
  if (!id || selfWid(transport) !== wid) return null;
  if (reconfigure) operator.rememberReconfigurePoll(id);
  else operator.rememberSetupPoll(id);
  return id;
}

/**
 * Nudge an owner who has left the first-run poll unanswered.
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').OperatorState} operator
 * @param {number} [now]
 * @returns {Promise<boolean>}
 */
async function sendSetupReminderIfDue(transport, operator, now = Date.now()) {
  if (typeof operator.setupReminderDue !== 'function' || !operator.setupReminderDue(now)) {
    return false;
  }
  const wid = selfWid(transport);
  if (!wid) return false;
  await sendBotText(transport, wid, SETUP_REMINDER);
  if (selfWid(transport) !== wid) return false;
  operator.noteSetupReminder?.(now);
  return true;
}

/**
 * @param {import('./flow-types').OperatorTransport} transport
 * @param {import('./flow-types').OperatorState} operator
 * @param {string} mode
 * @param {import('./flow-types').OperatorDeps['screening']} [screening]
 * @param {{reviewQueue?: import('./flow-types').ReviewQueue, env?: NodeJS.ProcessEnv, stateDb?: any}} [menuCtx]
 * @returns {Promise<void>}
 */
async function confirmOperatorMode(transport, operator, mode, screening, menuCtx) {
  const wid = selfWid(transport);
  if (!wid) return;
  if (operator.pinned()) {
    await sendBotText(transport, wid, PINNED_MODE_TEXT);
    return;
  }
  let confirmation;
  let nextStep;
  let paused = false;
  try {
    const saved = operator.choose(mode);
    if (saved?.transientError || saved?.needsSetup || saved?.mode !== mode) {
      throw new Error('operator mode not confirmed');
    }
    paused = saved?.paused === true;
    confirmation = SETUP_CONFIRMATIONS[mode === 'guided' ? 'guided' : 'auto'];
  } catch {
    log.warn('could not confirm saved operator mode');
    confirmation = '確認唔到有冇記低你嘅選擇。';
    nextStep = '請撳「改處理方式」再揀一次。';
  }
  const lines = [confirmation];
  if (mode === 'auto' && paused) lines.push(AUTO_PAUSED_LINE);
  lines.push(screening?.describe({ nextStep }) ?? UNVERIFIED);
  await sendBotText(transport, wid, lines.join('\n'));
  await sendMenuPoll(transport, undefined, operator, menuCtx);
}

/**
 * @param {import('./flow-types').OperatorDeps} deps
 * @param {string} wid
 * @returns {Promise<void>}
 */
async function reconfigureMode(deps, wid) {
  if (deps.operator.pinned()) {
    await sendBotText(deps.transport, wid, PINNED_MODE_TEXT);
    return;
  }
  await sendSetupPoll(deps.transport, deps.operator, { reconfigure: true, screening: deps.screening });
}

module.exports = {
  sendSetupPoll,
  sendSetupReminderIfDue,
  confirmOperatorMode,
  reconfigureMode,
};
