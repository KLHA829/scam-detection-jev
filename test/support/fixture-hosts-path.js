'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function readHosts(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, relativePath), 'utf8')).hosts;
}

// Mixed URL/email cases need both lists. Only opted-in test processes use this file.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scam-test-hosts-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const file = path.join(dir, 'malicious-hosts.json');
const hosts = [...readHosts('../../data/malicious-hosts.json'), ...readHosts('malicious-hosts.json')];
fs.writeFileSync(file, JSON.stringify({ hosts }));
module.exports = file;
