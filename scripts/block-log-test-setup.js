'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { installOpenDbGuard } = require('../test/support/open-db-guard');

installOpenDbGuard();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scam-bot-test-blocks-'));
process.env.BOT_STATE_DB_PATH = path.join(dir, 'bot-state.db');
globalThis[Symbol.for('scam-detection-jev.test-fast-sync')] = true;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
