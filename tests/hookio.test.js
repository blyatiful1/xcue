'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');
const { Readable, Writable } = require('stream');

const config = require('../scripts/lib/config');
const hookio = require('../scripts/lib/hookio');

let home;
let saved;

beforeEach(() => {
  saved = { XCUE_HOME: process.env.XCUE_HOME };
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTree(home);
});

function loadCfg(extra = {}) {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index'), ...extra }));
  return config.load();
}

function capture() {
  const out = { text: '' };
  out.stream = new Writable({ write(chunk, enc, cb) { out.text += chunk.toString(); cb(); } });
  return out;
}

test('readInput parses stdin JSON', async () => {
  const input = { session_id: 's1', prompt: 'héllo · 12345', hook_event_name: 'UserPromptSubmit' };
  const s = Readable.from([Buffer.from('﻿' + JSON.stringify(input).slice(0, 10)), Buffer.from(JSON.stringify(input).slice(10))]);
  assert.deepEqual(await hookio.readInput(s), input);
});

test('readInput: empty input or a non-object gives {}, invalid JSON rejects', async () => {
  assert.deepEqual(await hookio.readInput(Readable.from([])), {});
  assert.deepEqual(await hookio.readInput(Readable.from(['  \n'])), {});
  assert.deepEqual(await hookio.readInput(Readable.from(['[1,2]'])), {});
  await assert.rejects(hookio.readInput(Readable.from(['{bad'])));
  assert.deepEqual(await hookio.readInput({ isTTY: true }), {});
});

test('emit prints the hookSpecificOutput JSON, unescaped UTF-8', async () => {
  const out = capture();
  const text = 'xcue pointers (unverified until read): a.md:12345-23283 · b.md:1-2';
  assert.equal(await hookio.emit('UserPromptSubmit', text, out.stream), true);
  assert.ok(out.text.endsWith('\n'));
  assert.ok(out.text.includes(' · '));
  assert.deepEqual(JSON.parse(out.text), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },
  });
  const none = capture();
  assert.equal(await hookio.emit('SessionStart', '', none.stream), false);
  assert.equal(await hookio.emit('SessionStart', null, none.stream), false);
  assert.equal(none.text, '');
});

test('classify follows the table of section 2.4', () => {
  const cfg = loadCfg();
  const c = (input) => hookio.classify(input, cfg);
  assert.equal(c({ prompt: 'where is the release procedure?' }), 'prompt');
  assert.equal(c({ prompt: 'where is it?', agent_id: 'a1' }), 'subagent');
  assert.equal(c({ prompt: '/xcue:find release' }), 'slash');
  assert.equal(c({ prompt: '  /compact' }), 'slash');
  assert.equal(c({ prompt: '/home/me/notes/A.md explain this' }), 'prompt');
  assert.equal(c({ prompt: '<task-notification>\n<task-id>x</task-id>\n</task-notification>' }), 'notification');
  assert.equal(c({ prompt: 'Result follows. <task-notification><status>done</status></task-notification>' }), 'notification');
  assert.equal(c({ prompt: '' }), 'empty');
  assert.equal(c({ prompt: '  \n\t ' }), 'empty');
  assert.equal(c({}), 'empty');
  assert.equal(c({ prompt: 42 }), 'empty');
  assert.equal(c(null), 'empty');
  assert.equal(c({ agent_id: 'a1' }), 'subagent');
  assert.equal(hookio.classify({ prompt: 'plain question' }, null), 'prompt');
  assert.equal(hookio.classify({ prompt: '<task-notification>x' }, null), 'notification');
});

test('classify: hook.skipTags adds wrappers, hook.notifications "on" searches them', () => {
  const cfg = loadCfg({ hook: { skipTags: ['task-notification', 'scheduled-wakeup', '<cron>'] } });
  const c = (prompt) => hookio.classify({ prompt }, cfg);
  assert.equal(c('<scheduled-wakeup>check the build</scheduled-wakeup>'), 'notification');
  assert.equal(c('  <Scheduled-Wakeup kind="hourly">check</Scheduled-Wakeup>'), 'notification');
  assert.equal(c('<cron>x</cron>'), 'notification');
  assert.equal(c('<scheduled-wakeups>x'), 'prompt');
  assert.equal(c('see <scheduled-wakeup> in the logs'), 'prompt');
  const on = loadCfg({ hook: { notifications: 'on' } });
  assert.equal(hookio.classify({ prompt: '<task-notification>done</task-notification>' }, on), 'prompt');
  assert.equal(hookio.classify({ prompt: '/xcue:find x' }, on), 'slash');
});

test('arm: FNV-1a of the session id when hook.ab, else on', () => {
  assert.equal(hookio.fnv1a(''), 0x811c9dc5);
  assert.equal(hookio.fnv1a('a'), 0xe40c292c);
  assert.equal(hookio.fnv1a('foobar'), 0xbf9cf968);
  const off = loadCfg();
  assert.equal(hookio.arm(off, 'anything'), 'on');
  assert.equal(hookio.arm(null, 'anything'), 'on');
  const ab = loadCfg({ hook: { ab: true } });
  assert.equal(hookio.arm(ab, 'a'), 'on');
  assert.equal(hookio.arm(ab, ''), 'off');
  const ids = [];
  for (let i = 0; i < 200; i++) ids.push(`0b6c1f2e-${String(i).padStart(4, '0')}-4a5b-9c8d-123456789abc`);
  const arms = ids.map((id) => hookio.arm(ab, id));
  for (const [i, id] of ids.entries()) assert.equal(hookio.arm(ab, id), arms[i]);
  const on = arms.filter((a) => a === 'on').length;
  assert.ok(on > 60 && on < 140, `arms split ${on}/200`);
  for (const [i, id] of ids.entries()) assert.equal(arms[i], hookio.fnv1a(id) % 2 === 0 ? 'on' : 'off');
});
