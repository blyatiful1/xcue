'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const { maskEmails, maskPhones, makeMasker } = require('../scripts/lib/mask');
const config = require('../scripts/lib/config');

let home;
let savedHome;

beforeEach(() => {
  savedHome = process.env.XCUE_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
  fs.mkdirSync(path.join(home, 'index'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.XCUE_HOME; else process.env.XCUE_HOME = savedHome;
  rmTree(home);
});

test('e-mail addresses become [email]', () => {
  assert.equal(maskEmails('mail jane.doe+x@example.co.uk now'), 'mail [email] now');
  assert.equal(maskEmails('a_b%c-d@sub-domain.example.org'), '[email]');
  assert.equal(maskEmails('<ab@cd.ef>, gh@ij.kl;'), '<[email]>, [email];');
  assert.equal(maskEmails('From: Bob <BOB@EXAMPLE.COM>'), 'From: Bob <[email]>');
});

test('@types/node, a@b and other non-addresses stay as they are', () => {
  for (const s of ['@types/node', 'npm i @types/node', 'a@b', 'user@localhost', 'x@y.1', 'x@y.c', 'git@github',
    'version@2.0', 'no at sign here', '', '@', 'a@.com']) {
    assert.equal(maskEmails(s), s, s);
  }
  assert.equal(maskEmails(null), null);
});

test('trailing dots stay outside the mask', () => {
  assert.equal(maskEmails('write to foo@bar.com.'), 'write to [email].');
  assert.equal(maskEmails('foo@bar.com...'), '[email]...');
  assert.equal(maskEmails('foo@bar.com.x'), '[email].x');
});

test('the hand-written scan gives the regex result on random strings', () => {
  const re = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const alphabet = ['a', 'b', 'Z', '1', '.', '.', '@', '@', '-', '_', '%', '+', ' ', ',', 'é', '/'];
  let seed = 12345;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let i = 0; i < 20000; i++) {
    let s = '';
    const len = 1 + rnd(24);
    for (let j = 0; j < len; j++) s += alphabet[rnd(alphabet.length)];
    assert.equal(maskEmails(s), s.replace(re, '[email]'), JSON.stringify(s));
  }
});

test('phone masking only when enabled, with a strict pattern', () => {
  const off = makeMasker(config.normalize({}, home));
  const on = makeMasker(config.normalize({ mask: { phone: true } }, home));
  assert.equal(off('call +49 170 1234567'), 'call +49 170 1234567');
  assert.equal(on('call +49 170 1234567'), 'call [phone]');
  assert.equal(on('+1-202-555-0143.'), '[phone].');
  assert.equal(on('+123456789012345'), '[phone]', '15 digits');
  assert.equal(on('+12345678'), '[phone]', '8 digits');
  for (const s of [
    '0170 1234567',          // no leading +
    '+1234567',              // 7 digits
    '+1234567890123456',     // 16 digits
    '+1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6', // 16 digits with spaces
    'v1+2345678901',         // + inside a word
    '++4912345678',
    'version 1.2.3+456789012',
    '+49  170 1234567',      // double space
  ]) {
    assert.equal(maskPhones(s), s, s);
  }
});

test('makeMasker applies e-mail masking by default and can turn it off', () => {
  assert.equal(makeMasker(config.normalize({}, home))('ab@cd.ef'), '[email]');
  assert.equal(makeMasker(null)('ab@cd.ef'), '[email]');
  assert.equal(makeMasker({ mask: { email: false } })('ab@cd.ef'), 'ab@cd.ef');
  const both = makeMasker({ mask: { email: true, phone: true } });
  assert.equal(both('ab@cd.ef +4917012345678'), '[email] [phone]');
});
