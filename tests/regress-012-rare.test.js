'use strict';
// Regression tests for finding 12 of the 0.1.1 findings: the rare-word limit silenced right answers as the corpus
// grew. Two prompt words that are each just over the limit are rare evidence when few chunks hold both.
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const query = require('../scripts/lib/query');
const evl = require('../scripts/lib/eval');
const { native, rmTree } = require('./portable');

delete process.env.XCUE_DRY;
delete process.env.XCUE;

const PROMPT = path.join(__dirname, '..', 'scripts', 'hook-prompt.js');
const PREFIX = 'xcue pointers (unverified until read): ';

function setup(t, patch = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  const notes = path.join(proj, 'notes');
  for (const d of [home, notes]) fs.mkdirSync(d, { recursive: true });
  process.env.XCUE_HOME = home;
  const env = { base, home, proj, notes };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    indexDir: path.join(home, 'index'),
    scopes: [proj],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }],
    ...patch,
    // Off by default since 0.1.3 (the owner's eval: 7 right, 8 wrong of 15 answers); these tests turn it on.
    hook: { rarePair: true, ...(patch.hook || {}) },
  }));
  env.cfg = config.load();
  env.note = (rel, text) => fs.writeFileSync(path.join(notes, rel), text);
  env.pass = () => assert.deepEqual(indexer.runPass(env.cfg, { quiet: true }).errors, []);
  env.search = (text, opts = { mode: 'hook' }) => {
    const db = store.openRead(store.dbPath(env.cfg));
    try { return query.search(db, env.cfg, text, opts); } finally { db.close(); }
  };
  env.names = (res) => res.hits.map((h) => path.basename(h.path)).sort();
  env.prompt = (prompt) => {
    const e = { ...process.env, XCUE_HOME: home, HOME: base, USERPROFILE: base };
    for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS']) delete e[k];
    const r = spawnSync(process.execPath, ['--no-warnings', PROMPT], {
      input: JSON.stringify({ session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'UserPromptSubmit', prompt }),
      env: e, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  env.pointerLog = () => fs.readFileSync(path.join(home, 'logs', 'pointers.jsonl'), 'utf8').split('\n')
    .filter((l) => l.trim()).map((l) => JSON.parse(l));
  t.after(() => rmTree(base));
  return env;
}

// Under 100 chunks the rare limit is 20 chunks. Each word below is in 25 chunks unless said otherwise:
//   golive, parked       23 docs each alone, 2 docs together: rare as a pair (golive is also in OKAPI.md)
//   gamma, delta         25 docs together: the conjunction is common too
//   everywhere           90 docs: over four times the limit
//   pre-flight           25 docs: one prompt word, several forms
//   okapi                1 doc: rare alone
function corpus(env) {
  for (let i = 0; i < 23; i++) {
    env.note(`G-${i}.md`, `# G ${i}\n\nThe golive checklist, item ${i}. everywhere\n`);
    env.note(`P-${i}.md`, `# P ${i}\n\nA parked item, number ${i}. everywhere\n`);
  }
  env.note('BOTH-1.md', '# Both 1\n\nThe golive date is parked until the audit ends. everywhere\n');
  env.note('BOTH-2.md', '# Both 2\n\nparked: the second golive rehearsal. everywhere\n');
  for (let i = 0; i < 25; i++) env.note(`GD-${i}.md`, `# GD ${i}\n\ngamma and delta, pair ${i}. everywhere\n`);
  for (let i = 0; i < 25; i++) env.note(`H-${i}.md`, `# H ${i}\n\nThe pre-flight note ${i}.\n`);
  env.note('OKAPI.md', '# Okapi\n\nokapi and golive in one doc.\n');
  env.pass();
}

test('finding 12: two words just over the rare limit, together in a few chunks, speak and point there', (t) => {
  const env = setup(t);
  corpus(env);
  // Each alone stays silent, as before.
  for (const w of ['golive', 'parked']) {
    const one = env.search(w);
    assert.equal(one.silent, 'no-rare', w);
    assert.deepEqual(one.rarePair, []);
  }
  const res = env.search('why is golive parked?');
  assert.equal(res.silent, null);
  assert.deepEqual(res.rare, []);
  assert.deepEqual([...res.rarePair].sort(), ['golive', 'parked']);
  assert.equal(res.pairChunks, 2);
  // Only chunks holding both words; G-*, P-* and OKAPI.md hold one.
  assert.deepEqual(env.names(res), ['BOTH-1.md', 'BOTH-2.md']);
  // A word the index does not know is no evidence and does not stop the pair.
  const unknown = env.search('golive parked nosuchwordanywhere');
  assert.deepEqual(unknown.rare, ['nosuchwordanywhere']);
  assert.deepEqual(env.names(unknown), ['BOTH-1.md', 'BOTH-2.md']);
  // find has no rare rule and makes no pair.
  const find = env.search('golive parked', { mode: 'find' });
  assert.deepEqual(find.rarePair, []);
  assert.ok(find.hits.length > 2);
});

test('finding 12: a conjunction that is common too stays silent, as do words far over the limit', (t) => {
  const env = setup(t);
  corpus(env);
  let res = env.search('gamma delta');
  assert.equal(res.silent, 'no-rare');
  assert.deepEqual(res.rarePair, []);
  assert.deepEqual(res.hits, []);
  // 'everywhere' is in 98 chunks, over four times the limit: no pair with it, though golive and it share 25 chunks...
  res = env.search('golive everywhere');
  assert.equal(res.silent, 'no-rare');
  // ...and two words that share no chunk are no pair.
  res = env.search('gamma parked');
  assert.equal(res.silent, 'no-rare');
  // The forms of one prompt word (pre-flight, pre, flight, preflight) are in the same chunks by construction: no pair.
  res = env.search('pre-flight');
  assert.equal(res.silent, 'no-rare');
  assert.deepEqual(res.rarePair, []);
  // With three words the first pair that is rare together is taken.
  res = env.search('gamma golive parked');
  assert.deepEqual([...res.rarePair].sort(), ['golive', 'parked']);
  assert.deepEqual(env.names(res), ['BOTH-1.md', 'BOTH-2.md']);
});

test('finding 12: a word rare by itself behaves as before', (t) => {
  const env = setup(t);
  corpus(env);
  const res = env.search('okapi golive parked');
  assert.deepEqual(res.rare, ['okapi']);
  assert.deepEqual(res.rarePair, []);
  assert.equal(res.pairChunks, undefined);
  // The rare filter keeps the chunks holding okapi, not the chunks of the pair.
  assert.deepEqual(env.names(res), ['OKAPI.md']);
});

test('finding 12: the limit follows hook.rareDf; nothing is a pair when a word is rare under a higher limit', (t) => {
  const env = setup(t, { hook: { rareDf: 0.5 } });
  corpus(env);
  const res = env.search('golive parked');
  assert.deepEqual([...res.rare].sort(), ['golive', 'parked']);
  assert.deepEqual(res.rarePair, []);
  assert.equal(res.hits.length, 49);
});

test('finding 12: the prompt hook speaks by a pair and logs counts only', (t) => {
  const env = setup(t);
  corpus(env);
  assert.equal(env.prompt('what about golive?'), '');
  const out = env.prompt('why is golive parked?');
  const context = JSON.parse(out).hookSpecificOutput.additionalContext;
  assert.ok(context.startsWith(PREFIX), context);
  const items = context.slice(PREFIX.length).split(' · ').map((it) => it.slice(0, it.lastIndexOf(':'))).sort();
  assert.deepEqual(items, [native('notes/BOTH-1.md'), native('notes/BOTH-2.md')]);
  assert.equal(env.prompt('gamma delta'), '');
  const recs = env.pointerLog();
  assert.deepEqual(recs.map((r) => r.silent), ['no-rare', null, 'no-rare']);
  assert.deepEqual(recs.map((r) => r.pair), [undefined, 2, undefined]);
  assert.equal(recs[1].rare, 0);
  const log = JSON.stringify(recs.map((r) => ({ ...r, pointers: [] })));
  for (const w of ['golive', 'parked', 'gamma', 'delta']) assert.ok(!log.includes(w), w);
});

test('finding 12: xcue eval reports the questions and prompts answered by a pair', (t) => {
  const env = setup(t);
  corpus(env);
  const set = path.join(env.base, 'set.json');
  fs.writeFileSync(set, JSON.stringify({
    questions: [
      { id: 'pair-right', q: 'why is golive parked?', answers: ['BOTH-1.md'] },
      { id: 'pair-wrong', q: 'golive parked', answers: ['OKAPI.md'] },
      { id: 'alone', q: 'okapi', answers: ['OKAPI.md'] },
      { id: 'silent', q: 'gamma delta', answers: ['GD-1.md'] },
    ],
  }));
  const rep = evl.runEval(env.cfg, set, { cwd: env.proj });
  assert.deepEqual(rep.rows.map((r) => [r.id, r.hook, r.pair]), [
    ['pair-right', 'right', true], ['pair-wrong', 'wrong', true], ['alone', 'right', false], ['silent', 'silent', false],
  ]);
  assert.deepEqual(rep.hook.pair, { right: 1, silent: 0, wrong: 1 });
  assert.deepEqual(rep.hook.silentBy, { 'no-rare': 1 });
  const text = evl.format(rep);
  assert.match(text, /rare only as a word pair: right 1, silent 0, wrong 1/);
  assert.match(text, /^pair-right \| \d \| right \(pair\) \|/m);

  const prompts = path.join(env.base, 'prompts.txt');
  fs.writeFileSync(prompts, 'why is golive parked?\nokapi\ngamma delta\ngolive parked again\n');
  const prep = evl.runPrompts(env.cfg, prompts, { hookSample: 0, cwd: env.proj });
  // The fourth prompt is rare by the pair too, and both chunks were given already.
  assert.deepEqual(prep.pair, { prompts: 2, spoke: 1 });
  assert.deepEqual(prep.silent, { 'no-rare': 1, seen: 1 });
  assert.match(evl.format(prep), /^rare only as a word pair: 2 searched prompts, 1 spoke$/m);
  assert.ok(!(JSON.stringify(prep) + evl.format(prep)).includes('golive'));
});
