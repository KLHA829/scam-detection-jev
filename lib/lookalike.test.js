'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');

const { isAllowlistedHost, isLookalike } = require('./pipeline/lookalike');

const lookalike = (link) => isLookalike(new URL(link));

it('accepts official overseas bank sites', () => {
  for (const host of ['www.hsbc.com.tw', 'www.hsbc.fr', 'www.hsbc.co.jp', 'www.business.hsbc.uk', 'www.business.hsbc.om', 'www.about.hsbc.bank.in', 'www.dbs.com.tw', 'www.citibank.com.tw']) {
    assert.equal(lookalike(`https://${host}/`), false, host);
    assert.equal(isAllowlistedHost(host), true, host);
  }
});

it('does not flag a namesake, or present it as an official brand host', () => {
  for (const host of ['octopus.energy', 'octopus.com', 'www.sc.edu', 'www.hd.sc.mufg.jp']) {
    assert.equal(lookalike(`https://${host}/`), false, host);
    assert.equal(isAllowlistedHost(host), false, host);
  }
});

it('still flags lookalikes of the added sites', () => {
  for (const link of [
    'https://hsbc.com.tw.evil.example/',
    'https://hsbc-login.tw/',
    'https://hsbc.fr@evil.example/',
    'https://octopus.energy.evil.example/',
    'https://octopus-login.com/',
    'https://sc.edu.evil.example/',
    'https://dbs.tw/',
  ]) {
    assert.equal(lookalike(link), true, link);
  }
});
