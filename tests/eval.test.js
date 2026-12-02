'use strict';
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree } = require('./portable');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const evl = require('../scripts/lib/eval');

delete process.env.XCUE_DRY;

function setup(t, raw = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  const work = path.join(base, 'work');
  for (const d of [home, notes, work]) fs.mkdirSync(d);
  process.env.XCUE_HOME = home;
  const env = { base, home, notes, work };
  env.raw = {
    indexDir: path.join(home, 'index'),
    scopes: [base],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }],
    ...raw,
  };
  env.reload = (patch = {}) => {
    env.raw = { ...env.raw, ...patch };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(env.raw));
    env.cfg = config.load();
    return env.cfg;
  };
  env.hook = (patch) => env.reload({ hook: { ...(env.raw.hook || {}), ...patch } });
  env.reload();
  env.write = (rel, text) => {
    const f = path.join(notes, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  env.workFile = (name, text) => {
    const f = path.join(work, name);
    fs.writeFileSync(f, text);
    return f;
  };
  env.pass = () => {
    const r = indexer.runPass(env.cfg, { quiet: true });
    assert.deepEqual(r.errors, []);
    return r;
  };
  t.after(() => rmTree(base));
  return env;
}

// A small corpus: each doc owns one rare word.
function corpus(e) {
  e.write('SPEC-ENGINE.md', '# Engine\n\nintro\n\n## Ranking\n\nthe engine ranks with okapi weighting\nmore lines\n');
  e.write('notes/RULINGS-0.9.0.md', '# Rulings\n\nversion 0.9.0 ruling about capybara release\n');
  e.write('commit.md', '# Merged\n\nmerged in 8450a841c0ffee99 last night\n');
  e.write('other.md', '# Other\n\nnarwhal facts only\n');
  e.write('decoy.md', '# Decoy\n\nwalrus walrus mention\n');
  e.pass();
}

test('runEval: recall and MRR at 8 and 3, exact questions, hook policy', (t) => {
  const e = setup(t);
  corpus(e);
  const set = {
    questions: [
      { id: 'q1', q: 'okapi weighting', answers: ['SPEC-ENGINE.md:5-7'] },
      { q: 'capybara', answers: ['notes/RULINGS-0.9.0.md'] },
      { id: 'hex', q: '8450a84', answers: ['notes/commit.md'] },
      { id: 'wrong-lines', q: 'okapi', answers: ['spec-engine.md:100-120'] },
      { id: 'silent', q: 'the and of', answers: ['other.md'] },
      { id: 'wrong', q: 'walrus', answers: ['other.md'] },
    ],
    exact: ['hex'],
  };
  const file = e.workFile('questions.json', JSON.stringify(set));
  const rep = evl.runEval(e.cfg, file, {});
  assert.equal(rep.type, 'eval');
  assert.equal(rep.n, 6);
  assert.equal(rep.removed, 0);
  const by = Object.fromEntries(rep.rows.map((r) => [r.id, r]));
  assert.equal(by.q1.rank, 1);
  assert.equal(by['2'].rank, 1);
  assert.equal(by.hex.exact, true);
  assert.equal(by.hex.rank, 1);
  assert.equal(by['wrong-lines'].rank, null);
  assert.equal(by.silent.rank, null);
  assert.equal(by.wrong.rank, null);
  assert.deepEqual(rep.metrics.map((m) => [m.k, m.found, m.n]), [[8, 3, 6], [3, 3, 6]]);
  assert.equal(rep.metrics[0].recall, 0.5);
  assert.equal(rep.metrics[0].mrr, 0.5);
  // The hook never runs exact mode: the short hex id gives no OR hit.
  assert.equal(by.q1.hook, 'right');
  assert.equal(by['2'].hook, 'right');
  assert.equal(by.hex.hook, 'silent');
  assert.equal(by.silent.hook, 'silent');
  assert.equal(by.silent.silent, 'no-forms');
  assert.equal(by.wrong.hook, 'wrong');
  assert.equal(by['wrong-lines'].hook, 'wrong');
  assert.deepEqual([rep.hook.right, rep.hook.silent, rep.hook.wrong], [2, 2, 2]);
  assert.deepEqual(rep.hook.silentBy, { 'no-forms': 1, 'no-hits': 1 });
  // The set is registered as always denied.
  assert.deepEqual(indexer.evalSets(e.cfg), [file]);
  const text = evl.format(rep);
  assert.match(text, /recall@8: 3\/6 = 0\.500 {3}MRR@8: 0\.500/);
  assert.match(text, /hook policy \(k=3\): right 2, silent 2, wrong 2/);
});

test('runEval: k option and MRR from lower ranks', (t) => {
  const e = setup(t);
  for (let i = 0; i < 5; i++) e.write(`m${i}.md`, `# M${i}\n\nmarmot ${'marmot '.repeat(5 - i)}\n`);
  e.pass();
  const file = e.workFile('q.json', JSON.stringify({ questions: [{ q: 'marmot', answers: ['m3.md'] }] }));
  const rep = evl.runEval(e.cfg, file, { k: 5 });
  assert.equal(rep.rows[0].rank, 4);
  assert.deepEqual(rep.metrics.map((m) => [m.k, m.found, m.mrr]), [[5, 1, 0.25], [3, 0, 0]]);
});

test('runEval removes an indexed question set and keeps it denied', (t) => {
  const e = setup(t);
  corpus(e);
  const file = e.write('questions.json', '');
  e.reload({ include: ['*.md', '*.json'] });
  fs.writeFileSync(file, JSON.stringify({ questions: [{ q: 'narwhal facts', answers: ['other.md'] }] }));
  e.pass();
  const before = store.openRead(store.dbPath(e.cfg));
  assert.ok(before.prepare('SELECT 1 FROM doc WHERE path = ?').get(file));
  before.close();
  const rep = evl.runEval(e.cfg, file, {});
  assert.equal(rep.removed, 1);
  assert.match(rep.warnings.join('\n'), /removed from the index/);
  assert.equal(rep.rows[0].rank, 1);
  e.pass();
  const after = store.openRead(store.dbPath(e.cfg));
  assert.equal(after.prepare('SELECT 1 FROM doc WHERE path = ?').get(file), undefined);
  after.close();
});

test('runEval: bad files and skipped questions', (t) => {
  const e = setup(t);
  corpus(e);
  assert.throws(() => evl.runEval(e.cfg, e.workFile('bad.json', '{nope'), {}), /cannot read question set/);
  assert.throws(() => evl.runEval(e.cfg, e.workFile('empty.json', '{}'), {}), /expected/);
  const rep = evl.runEval(e.cfg, e.workFile('partial.json', JSON.stringify({
    questions: [{ q: '' }, { q: 'narwhal', answers: [] }, { q: 'narwhal', answers: 'other.md' }],
  })), {});
  assert.equal(rep.n, 1);
  assert.equal(rep.warnings.length, 2);
  rmTree(e.cfg.indexDir);
  assert.throws(() => evl.runEval(e.cfg, e.workFile('q2.json', JSON.stringify({ questions: [] })), {}), /no index/);
});

test('answer matching: suffix by segment, source/relpath, git path, line overlap', () => {
  const hit = { path: '/home/me/notes/sub/SPEC-X.md', source: 'notes', relpath: 'sub/SPEC-X.md', kind: 'file', start: 10, end: 20 };
  const m = (a) => evl.answerMatches(hit, evl.parseAnswer(a));
  assert.equal(m('SPEC-X.md'), true);
  assert.equal(m('spec-x.md'), true);
  assert.equal(m('sub/spec-x.md'), true);
  assert.equal(m('sub\\SPEC-X.md'), true);
  assert.equal(m('./sub/SPEC-X.md'), true);
  assert.equal(m('/home/me/notes/sub/SPEC-X.md'), true);
  assert.equal(m('notes/sub/SPEC-X.md'), true);
  assert.equal(m('X.md'), false);
  assert.equal(m('SPEC-X.md:20-30'), true);
  assert.equal(m('SPEC-X.md:21-30'), false);
  assert.equal(m('SPEC-X.md:5-10'), true);
  assert.equal(m('SPEC-X.md:15'), true);
  assert.equal(m('SPEC-X.md:30-21'), false);
  const win = { path: 'C:\\Users\\me\\notes\\A.md', source: 'notes', relpath: 'A.md', kind: 'file', start: 1, end: 3 };
  assert.equal(evl.answerMatches(win, evl.parseAnswer('notes/a.md:2')), true);
  const g = { path: '/r/app@main:docs/RELEASE.md', repo: '/r/app', ref: 'main', relpath: 'docs/RELEASE.md', source: 'app', kind: 'git', start: 1, end: 9 };
  assert.equal(evl.answerMatches(g, evl.parseAnswer('docs/RELEASE.md:3-4')), true);
  assert.equal(evl.answerMatches(g, evl.parseAnswer('/r/app@main:docs/RELEASE.md:3-4')), true);
  assert.equal(evl.answerMatches(g, evl.parseAnswer('app/docs/RELEASE.md')), true);
  assert.equal(evl.answerMatches(g, evl.parseAnswer('RELEASE.md:10-12')), false);
  assert.deepEqual(evl.parseAnswer('a.md'), { path: 'a.md', start: null, end: null });
});

test('runMisses reruns MISSES.md lines', (t) => {
  const e = setup(t);
  corpus(e);
  const lines = [
    '# Misses', '',
    '2026-11-30 | where is the okapi weighting | SPEC-ENGINE.md:5-7 | grep after two rewordings',
    '2026-12-01 | narwhal | other.md:3 | asked a person',
    '2026-12-01 | a | b | walrus question | decoy.md | read the folder',
    '2026-12-02 | broken line',
  ];
  fs.writeFileSync(path.join(e.home, 'MISSES.md'), lines.join('\n') + '\n');
  const rep = evl.runMisses(e.cfg, {});
  assert.equal(rep.type, 'misses');
  assert.equal(rep.n, 3);
  assert.deepEqual(rep.rows.map((r) => r.id), ['line 3', 'line 4', 'line 5']);
  assert.equal(rep.rows[2].q, 'a | b | walrus question');
  assert.deepEqual(rep.rows.map((r) => r.rank), [1, 1, 1]);
  assert.equal(rep.warnings.length, 1);
  assert.match(evl.format(rep), /xcue eval --misses .*: 3 misses/);
  fs.unlinkSync(path.join(e.home, 'MISSES.md'));
  const none = evl.runMisses(e.cfg, {});
  assert.equal(none.n, 0);
  assert.match(none.warnings[0], /no MISSES\.md/);
});

function line(obj) {
  return JSON.stringify(obj);
}

function userRow(content, extra = {}) {
  return line({ type: 'user', sessionId: 's1', cwd: '/nowhere', message: { role: 'user', content }, ...extra });
}

const user = userRow;

test('runPrompts: typed prompts from a transcript, kinds, seen-set and epochs', (t) => {
  const e = setup(t);
  corpus(e);
  // In scope: out of every scope the hook stops at once (D9), which the test below covers.
  const user = (content, extra = {}) => userRow(content, { cwd: e.base, ...extra });
  const transcript = [
    user('tell me about okapi weighting please'),
    line({ type: 'assistant', sessionId: 's1', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
    user([{ type: 'tool_result', tool_use_id: 'x', content: 'capybara output' }]),
    user('capybara caveat', { isMeta: true }),
    user('capybara summary', { isCompactSummary: true }),
    user('<task-notification>okapi done</task-notification>'),
    user('<command-message>find</command-message>\n<command-name>/xcue:find</command-name>\n<command-args>okapi</command-args>'),
    user('<local-command-stdout>okapi</local-command-stdout>'),
    user([{ type: 'text', text: 'okapi weighting' }, { type: 'text', text: 'again please' }]),
    user('tell me about okapi weighting please'),
    line({ type: 'system', subtype: 'compact_boundary', sessionId: 's1' }),
    user('tell me about okapi weighting please'),
    user('brief about capybara', { isSidechain: true, agentId: 'a1' }),
    user('the and of'),
    'not json at all with "user" in it',
  ].join('\n') + '\n';
  const file = e.workFile('session.jsonl', transcript);
  const rep = evl.runPrompts(e.cfg, file, { hookSample: 0 });
  assert.equal(rep.type, 'prompts');
  assert.equal(rep.files, 1);
  assert.equal(rep.prompts, 8);
  assert.deepEqual(rep.byKind.notification, { prompts: 1, spoke: 0, pointers: 0, chars: 0 });
  assert.equal(rep.byKind.slash.prompts, 1);
  assert.equal(rep.byKind.subagent.prompts, 1);
  // Spoke, seen (same doc and range), a repeat of the first (silent before any search, as in the hook), spoke again
  // after the compaction, and one with no forms.
  assert.equal(rep.byKind.prompt.prompts, 5);
  assert.equal(rep.byKind.prompt.spoke, 2);
  assert.deepEqual(rep.silent, { seen: 1, repeat: 1, 'no-forms': 1 });
  assert.equal(rep.charsPerEpoch.epochs, 2);
  assert.ok(rep.charsPerEpoch.max > 0 && rep.charsPerEpoch.p50 > 0);
  assert.equal(rep.latencyMs.n, 4);
  assert.ok(rep.latencyMs.p95 >= rep.latencyMs.p50);
  assert.deepEqual(rep.hookProcessMs, { skipped: 'disabled' });
  assert.deepEqual(rep.scope, { in: 5, out: 0, unknown: 0 });
  assert.equal(rep.warnings.length, 1);
  // Never prompt text in the report.
  const json = JSON.stringify(rep) + evl.format(rep);
  for (const w of ['okapi', 'capybara', 'please', 'tell me']) assert.ok(!json.includes(w), w);
});

test('runPrompts: epoch cap lets only exact id matches through', (t) => {
  const e = setup(t);
  corpus(e);
  e.hook({ epochCapChars: 10 });
  const file = e.workFile('p.jsonl', [
    line({ prompt: 'okapi weighting', session_id: 'a' }),
    line({ prompt: 'narwhal facts', session_id: 'a' }),
    line({ prompt: 'capybara 0.9.0', session_id: 'a' }),
    line({ prompt: 'narwhal facts', session_id: 'b' }),
    line({ prompt: 'okapi', session_id: 'b', agent_id: 'x' }),
  ].join('\n'));
  const rep = evl.runPrompts(e.cfg, file, { hookSample: 0 });
  assert.equal(rep.sessions, 3);
  assert.equal(rep.byKind.prompt.spoke, 3);
  assert.deepEqual(rep.silent, { 'epoch-cap': 1 });
  assert.equal(rep.byKind.subagent.prompts, 1);
  assert.deepEqual(rep.scope, { in: 0, out: 0, unknown: 4 });
});

test('runPrompts: plain prompt files and folders of transcripts', (t) => {
  const e = setup(t);
  corpus(e);
  const plain = e.workFile('prompts.txt', 'okapi weighting\n\n/xcue:find narwhal\nnarwhal facts\nokapi weighting\n');
  let rep = evl.runPrompts(e.cfg, plain, { hookSample: 0 });
  assert.equal(rep.prompts, 4);
  assert.equal(rep.byKind.slash.prompts, 1);
  assert.equal(rep.byKind.prompt.spoke, 2);
  assert.deepEqual(rep.silent, { repeat: 1 });
  const dir = path.join(e.work, 'projects');
  fs.mkdirSync(path.join(dir, 'p1', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'p1', 'a.jsonl'), user('okapi weighting', { sessionId: 'x', cwd: e.notes }) + '\n');
  fs.writeFileSync(path.join(dir, 'p1', 'sub', 'b.jsonl'), user('narwhal facts', { sessionId: 'y', cwd: e.notes }) + '\n');
  fs.writeFileSync(path.join(dir, 'p1', 'ignored.txt'), 'okapi\n');
  rep = evl.runPrompts(e.cfg, dir, { hookSample: 0 });
  assert.equal(rep.files, 2);
  assert.equal(rep.sessions, 2);
  assert.equal(rep.byKind.prompt.spoke, 2);
  assert.deepEqual(rep.scope, { in: 2, out: 0, unknown: 0 });
});

test('runPrompts: process latency of the hook script, or skipped when it is missing', (t) => {
  const e = setup(t);
  corpus(e);
  const lines = [];
  for (let i = 0; i < 25; i++) lines.push(`okapi question number ${i}`);
  lines.push('/slash command');
  const file = e.workFile('many.txt', lines.join('\n'));
  // A stand-in for scripts/hook-prompt.js: fails unless it gets XCUE_DRY and a prompt on stdin.
  const fake = path.join(e.work, 'fake-hook.js');
  fs.writeFileSync(fake, `'use strict';
let s = '';
process.stdin.on('data', (c) => { s += c; });
process.stdin.on('end', () => {
  const inp = JSON.parse(s);
  if (process.env.XCUE_DRY !== '1' || inp.hook_event_name !== 'UserPromptSubmit' || !inp.prompt) process.exit(3);
  if (/number 1\\d/.test(inp.prompt)) process.stdout.write('{}\\n');
});
`);
  const rep = evl.runPrompts(e.cfg, file, { hookScript: fake });
  const hp = rep.hookProcessMs;
  assert.equal(hp.n, 20);
  assert.equal(hp.failures, 0);
  assert.ok(hp.spoke > 0 && hp.spoke < 20);
  assert.equal(hp.inScope, 20);
  assert.ok(hp.p50 > 0 && hp.p95 >= hp.p50 && hp.max >= hp.p95);
  assert.match(evl.format(rep), /hook process: p50 [\d.]+ ms, p95 [\d.]+ ms, max [\d.]+ ms \(20 sampled/);
  const missing = evl.runPrompts(e.cfg, file, { hookScript: path.join(e.work, 'nope.js') });
  assert.deepEqual(missing.hookProcessMs, { skipped: 'nope.js not found' });
  assert.match(evl.format(missing), /hook process: skipped \(nope\.js not found\)/);
});

test('recordOf and typedText', () => {
  assert.equal(evl.typedText('<command-name>/compact</command-name>'), '/compact');
  assert.equal(evl.typedText('<command-name>review</command-name><command-args> 12 </command-args>'), '/review 12');
  assert.equal(evl.typedText('[Request interrupted by user]'), null);
  assert.equal(evl.recordOf({ type: 'user', message: { role: 'user', content: [{ type: 'image' }] } }, 's'), null);
  assert.deepEqual(evl.recordOf({ type: 'system', subtype: 'compact_boundary' }, 'f'), { boundary: true, session: 'f', agent: null });
  assert.equal(evl.pct([5, 1, 3, 2, 4], 50), 3);
  assert.equal(evl.pct([5, 1, 3, 2, 4], 95), 5);
  assert.equal(evl.pct([], 50), null);
});
