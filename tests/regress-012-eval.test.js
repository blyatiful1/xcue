'use strict';
// Regression test for finding 11 of the 0.1.1 findings: `xcue eval --prompts` counted a scheduled check-in twice,
// once from the system row of the fire and once from its meta user row.
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const config = require('../scripts/lib/config');
const indexer = require('../scripts/lib/indexer');
const evl = require('../scripts/lib/eval');

delete process.env.XCUE_DRY;

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  const work = path.join(base, 'work');
  for (const d of [home, notes, work]) fs.mkdirSync(d);
  process.env.XCUE_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    indexDir: path.join(home, 'index'),
    scopes: [base],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }],
  }));
  const cfg = config.load();
  fs.writeFileSync(path.join(notes, 'other.md'), '# Other\n\nnarwhal facts only\n');
  fs.writeFileSync(path.join(notes, 'spec.md'), '# Spec\n\nthe engine ranks with okapi weighting\n');
  assert.deepEqual(indexer.runPass(cfg, { quiet: true }).errors, []);
  t.after(() => rmTree(base));
  return { base, work, cfg };
}

const line = (o) => JSON.stringify(o);

// A check-in prompt longer than the 200 characters the system row keeps.
const TASK = 'Check-in: look at the narwhal facts and say what changed since the last run. '
  + 'Then list the open items, the owners and the next dates, one per line, and stop. '.repeat(3);

// One scheduled fire as Claude Code 2.1.335 writes it: the system row, then the meta user row.
function fire(base, n) {
  const at = `2026-12-01T0${n}:00:00.000Z`;
  return [
    line({
      type: 'system', subtype: 'scheduled_task_fire', prompt: TASK.slice(0, 200), scheduledTaskId: 'task-1',
      sessionId: 's1', cwd: base, uuid: `sys-${n}`, timestamp: at, isMeta: false,
    }),
    line({
      type: 'user', isMeta: true, wakeupSource: 'schedule_wakeup', scheduledTaskId: 'task-1',
      turnOrigin: 'scheduled', sessionId: 's1', cwd: base, uuid: `usr-${n}`, timestamp: at,
      message: { role: 'user', content: TASK },
    }),
  ];
}

test('finding 11: a scheduled fire is one prompt record, kind scheduled', (t) => {
  const e = setup(t);
  assert.ok(TASK.length > 200);
  const file = path.join(e.work, 'session.jsonl');
  fs.writeFileSync(file, fire(e.base, 1).join('\n') + '\n');
  const { prompts } = evl.collectPrompts(file);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].scheduled, true);
  assert.equal(prompts[0].prompt, TASK);
  const rep = evl.runPrompts(e.cfg, file, { hookSample: 0 });
  assert.equal(rep.prompts, 1);
  assert.deepEqual(Object.keys(rep.byKind), ['scheduled']);
  assert.equal(rep.byKind.scheduled.prompts, 1);
  assert.equal(rep.byKind.scheduled.spoke, 1);
  assert.deepEqual(rep.silent, {});
});

test('finding 11: three fires and a typed prompt give four records, the second and third fires are repeats', (t) => {
  const e = setup(t);
  const file = path.join(e.work, 'session.jsonl');
  const typed = line({
    type: 'user', sessionId: 's1', cwd: e.base, timestamp: '2026-12-01T00:30:00.000Z',
    message: { role: 'user', content: 'okapi weighting' },
  });
  fs.writeFileSync(file, [typed, ...fire(e.base, 1), ...fire(e.base, 2), ...fire(e.base, 3)].join('\n') + '\n');
  const rep = evl.runPrompts(e.cfg, file, { hookSample: 0 });
  assert.equal(rep.prompts, 4);
  assert.equal(rep.byKind.scheduled.prompts, 3);
  assert.equal(rep.byKind.scheduled.spoke, 1);
  assert.equal(rep.byKind.prompt.prompts, 1);
  assert.deepEqual(rep.silent, { repeat: 2 });
});

test('finding 11: recordOf reads no transcript row by its prompt field; a prompt-record line still works', () => {
  for (const type of ['system', 'user', 'assistant', 'attachment', 'progress']) {
    assert.equal(evl.recordOf({ type, prompt: 'narwhal facts', sessionId: 's' }, 'f'), null, type);
  }
  assert.equal(evl.recordOf({ subtype: 'scheduled_task_fire', prompt: 'narwhal facts' }, 'f'), null);
  // The boundary and the user row of a transcript are read as before, whatever else they carry.
  assert.deepEqual(evl.recordOf({ type: 'system', subtype: 'compact_boundary', prompt: 'x', sessionId: 's' }, 'f'),
    { boundary: true, session: 's', agent: null });
  const row = evl.recordOf({ type: 'user', prompt: 'ignored', sessionId: 's', message: { role: 'user', content: 'typed' } }, 'f');
  assert.equal(row.prompt, 'typed');
  // A prompt-record line: the shape of the hook's input, with optional epoch, time and scheduled.
  assert.deepEqual(
    evl.recordOf({
      prompt: 'narwhal facts', session_id: 'a', agent_id: 'x', cwd: '/w', epoch: 2, time: 1000, scheduled: true,
      hook_event_name: 'UserPromptSubmit',
    }, 'f'),
    { prompt: 'narwhal facts', session: 'a', agent: 'x', cwd: '/w', epoch: 2, time: 1000, scheduled: true });
  assert.equal(evl.recordOf({ prompt: 'narwhal facts' }, 'f').session, 'f');
});
