'use strict';
// Regression tests for the owner's 0.1.0 findings on sessions and hooks: compaction starts the background pass
// (finding 3), a repeated prompt is silent before any search (finding 4), the compaction scan keeps only indexable
// paths, says how much of a long transcript its first scan skipped and caps cut skills apart from changed docs
// (finding 11), doctor's skill-cut line is info only, and the prompt dry run counts docs dated after their prompt
// (finding E12).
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
const seen = require('../scripts/lib/seen');
const transcript = require('../scripts/lib/transcript');
const evalLib = require('../scripts/lib/eval');
const { requireOption, rmTree, native, steadySummary } = require('./portable');

delete process.env.XCUE_DRY;
delete process.env.XCUE;

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const PROMPT = path.join(SCRIPTS, 'hook-prompt.js');
const START = path.join(SCRIPTS, 'hook-session-start.js');
const CLI = path.join(SCRIPTS, 'xcue.js');
const PREFIX = 'xcue pointers (unverified until read): ';

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitFor(fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v || Date.now() > end) return v;
    sleep(25);
  }
}

// One line per Node process at start and at exit, with whether node:sqlite was loaded by then.
const SPY = `'use strict';
const fs = require('fs');
const out = process.env.XCUE_TEST_SPY;
const rec = (ev) => {
  try {
    fs.appendFileSync(out, JSON.stringify({ ev, pid: process.pid, argv: process.argv.slice(1),
      sqlite: (process.moduleLoadList || []).some((m) => /sqlite/i.test(m)) }) + '\\n');
  } catch {}
};
rec('start');
process.on('exit', () => rec('exit'));
`;

function readLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter((l) => l.trim());
}

// A fresh XCUE_HOME, a project (the scope and cwd) holding the notes source, and HOME inside the temp folder.
function setup(t, patch = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  const notes = path.join(proj, 'notes');
  for (const d of [home, notes]) fs.mkdirSync(d, { recursive: true });
  process.env.XCUE_HOME = home;
  const env = { base, home, proj, notes, indexDir: path.join(home, 'index') };
  env.raw = {
    indexDir: env.indexDir,
    scopes: [proj],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }],
    ...patch,
  };
  env.writeConfig = (raw = env.raw) => {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(raw));
    env.cfg = config.load();
  };
  env.writeConfig();
  env.note = (rel, text) => {
    const f = path.join(notes, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  env.pass = () => indexer.runPass(env.cfg, { quiet: true });
  env.spyFile = path.join(base, 'spy.jsonl');
  const spyJs = path.join(base, 'spy.js');
  fs.writeFileSync(spyJs, SPY);
  env.childEnv = (extra = {}) => {
    const e = { ...process.env, XCUE_HOME: home, HOME: base, USERPROFILE: base, XCUE_TEST_SPY: env.spyFile };
    for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'CLAUDE_CONFIG_DIR']) delete e[k];
    // doctor starts no claude process in a test run (owner finding 7); a test of the check itself overrides this.
    e.XCUE_DOCTOR_CLAUDE = 'off';
    e.NODE_OPTIONS = requireOption(spyJs);
    return Object.assign(e, extra);
  };
  env.run = (script, input, extra = {}) => {
    const r = spawnSync(process.execPath, ['--no-warnings', script], {
      input: JSON.stringify(input), env: env.childEnv(extra), encoding: 'utf8', timeout: 30000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, pid: r.pid };
  };
  env.cli = (args, extra = {}) => {
    const e = env.childEnv(extra);
    delete e.NODE_OPTIONS;
    const r = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
      cwd: proj, env: e, encoding: 'utf8', timeout: 120000,
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  env.prompt = (prompt, more = {}, extra = {}) => env.run(PROMPT, {
    session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'UserPromptSubmit', prompt, ...more,
  }, extra);
  env.start = (source, more = {}, extra = {}) => env.run(START, {
    session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'SessionStart', source, ...more,
  }, extra);
  env.pointerLog = () => readLines(path.join(home, 'logs', 'pointers.jsonl')).map((l) => JSON.parse(l));
  env.spy = () => readLines(env.spyFile).map((l) => JSON.parse(l));
  env.hookSpy = (r) => env.spy().find((s) => s.pid === r.pid && s.ev === 'exit');
  env.state = (id = 'sess-1') => seen.load(env.indexDir, id);
  env.stateText = (id = 'sess-1') => fs.readFileSync(seen.fileFor(env.indexDir, id), 'utf8');
  t.after(() => rmTree(base));
  return env;
}

// The context line of a hook output, after checking the JSON shape.
function contextOf(r, event = 'UserPromptSubmit') {
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, event);
  return out.hookSpecificOutput.additionalContext;
}

function itemsOf(line) {
  assert.ok(line.startsWith(PREFIX), line);
  return line.slice(PREFIX.length).split(' · ');
}

function silent(r) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function toolUse(id, name, input, ms) {
  return { type: 'assistant', timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } };
}

function toolResult(id, ms) {
  return { type: 'user', timestamp: iso(ms), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } };
}

function jsonl(rows) {
  return rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
}

function setMtime(p, ms) {
  fs.utimesSync(p, new Date(ms), new Date(ms));
}

function withPlatform(platform, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...desc, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
}

// A project skill of `lines` lines of 31 characters, so 800 lines are cut at the default 20,000 characters.
function skill(env, name, lines = 800) {
  const dir = path.join(env.proj, '.claude', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'SKILL.md');
  fs.writeFileSync(f, Array.from({ length: lines }, (_, i) => `L${i + 1} ${'x'.repeat(30)}`).join('\n') + '\n');
  return f;
}

// ---- finding 3: compaction starts the background pass ----

test('compact starts the background pass after the line and the new epoch, so new files are found', (t) => {
  const env = setup(t);
  const a = env.note('A.md', '# A\n\nalpha\n');
  env.pass();
  // A file written by a shell command, which the post-edit hook never sees.
  env.note('NEW.md', '# New\n\nThe pangolinquartz procedure, written by a script.\n');
  fs.rmSync(path.join(env.indexDir, 'index.last'));
  const t0 = Date.now() - 3600 * 1000;
  const tr = path.join(env.base, 'session.jsonl');
  fs.writeFileSync(tr, jsonl([toolUse('r1', 'Read', { file_path: a }, t0), toolResult('r1', t0 + 100)]));
  fs.writeFileSync(a, '# A\n\nalpha changed\n');

  const r = env.start('compact', { transcript_path: tr });
  assert.equal(contextOf(r, 'SessionStart'), `xcue changed since you read them: ${native('notes/A.md')}`);
  assert.equal(env.hookSpy(r).sqlite, true, 'the compaction reads the index itself');
  assert.equal(env.state().epoch, 1);
  const passExit = () => env.spy().find((s) => s.ev === 'exit' && s.argv.includes('index') && s.pid !== r.pid);
  assert.ok(waitFor(passExit, 30000), 'compaction started the pass');
  assert.deepEqual(passExit().argv.slice(1), ['index', '--changed', '--quiet']);
  assert.ok(indexer.lastPassMs(env.indexDir) > 0);
  // The next prompt finds the file the pass picked up.
  assert.deepEqual(itemsOf(contextOf(env.prompt('pangolinquartz'))), [native('notes/NEW.md:1-3')]);
});

test('compact: no pass while the lock is held, after a recent pass, or under XCUE_DRY', (t) => {
  const env = setup(t);
  env.note('A.md', '# A\n');
  env.pass();
  const lock = path.join(env.indexDir, 'index.lock');
  const passes = () => env.spy().filter((s) => s.argv.includes('index'));
  // index.last was written by the pass just now.
  silent(env.start('compact'));
  sleep(500);
  assert.deepEqual(passes(), []);
  fs.rmSync(path.join(env.indexDir, 'index.last'));
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  silent(env.start('compact'));
  sleep(500);
  assert.deepEqual(passes(), []);
  fs.rmSync(lock);
  silent(env.start('compact', {}, { XCUE_DRY: '1' }));
  sleep(500);
  assert.deepEqual(passes(), []);
  // Each compaction still started a new epoch (the dry one saves nothing).
  assert.equal(env.state().epoch, 2);
  // The positive control.
  silent(env.start('compact'));
  assert.ok(waitFor(() => passes().some((s) => s.ev === 'exit'), 30000));
  assert.equal(env.state().epoch, 3);
});

// ---- finding 4: a repeated prompt is silent before any search ----

function zanDocs(env) {
  for (let i = 1; i <= 5; i++) env.note(`ZAN-${i}.md`, `# Zan ${i}\n\nThe zanzibar procedure, part ${i}.\n`);
}

test('prompt: a repeat in the same epoch is silent without SQLite; the state keeps hashes, never text', (t) => {
  const env = setup(t);
  zanDocs(env);
  env.pass();
  const first = itemsOf(contextOf(env.prompt('how does the zanzibar procedure go?')));
  assert.equal(first.length, 3);
  // Spaces, tabs and line ends do not make another prompt.
  const r = env.prompt('  how does the\tzanzibar procedure go?\n\n');
  silent(r);
  assert.equal(env.hookSpy(r).sqlite, false, 'a repeat never loads SQLite');
  const rec = env.pointerLog().at(-1);
  assert.equal(rec.silent, 'repeat');
  assert.equal(rec.kind, 'prompt');
  assert.deepEqual(rec.pointers, []);
  // A prompt that found nothing is a repeat too, the second time.
  silent(env.prompt('xylophonequark'));
  assert.notEqual(env.pointerLog().at(-1).silent, 'repeat');
  const r2 = env.prompt('xylophonequark');
  silent(r2);
  assert.equal(env.pointerLog().at(-1).silent, 'repeat');
  assert.equal(env.hookSpy(r2).sqlite, false);
  // Another session searches it.
  assert.ok(contextOf(env.prompt('how does the zanzibar procedure go?', { session_id: 'other' })));

  const st = env.state();
  assert.deepEqual(st.prompts, [seen.promptKey('how does the zanzibar procedure go?', st.salt),
    seen.promptKey('xylophonequark', st.salt)]);
  for (const k of st.prompts) assert.match(k, /^[0-9a-f]{16}$/);
  const text = env.stateText() + fs.readFileSync(path.join(env.home, 'logs', 'pointers.jsonl'), 'utf8');
  for (const w of ['zanzibar', 'xylophonequark', 'how does']) assert.ok(!text.includes(w), w);

  // A compaction or /clear starts a new epoch: the same prompt is searched and its pointers given again.
  silent(env.start('compact'));
  assert.deepEqual(env.state().prompts, []);
  assert.deepEqual(itemsOf(contextOf(env.prompt('how does the zanzibar procedure go?'))), first);
  silent(env.start('clear'));
  assert.deepEqual(itemsOf(contextOf(env.prompt('how does the zanzibar procedure go?'))), first);
});

test('prompt: the repeat keys are salted per session, so two sessions cannot be linked by their prompts', (t) => {
  const env = setup(t);
  zanDocs(env);
  env.pass();
  const text = 'push it to main';
  for (const id of ['sess-1', 'sess-2']) {
    env.prompt(text, { session_id: id });
    silent(env.prompt(`  push  it to\tmain `, { session_id: id }));
    assert.equal(env.pointerLog().at(-1).silent, 'repeat', 'a repeat within the session is still found');
  }
  const a = env.state('sess-1');
  const b = env.state('sess-2');
  assert.match(a.salt, /^[0-9a-f]{32}$/);
  assert.notEqual(a.salt, b.salt);
  assert.equal(a.prompts.length, 1);
  assert.notEqual(a.prompts[0], b.prompts[0], 'the same prompt has another key in another session');
  // Not the plain hash of the text, which anyone could compute from a list of likely prompts.
  const plain = require('crypto').createHash('sha256').update(text).digest('hex').slice(0, 16);
  assert.notEqual(a.prompts[0], plain);
  assert.equal(seen.promptKey(text, a.salt), a.prompts[0]);
  // The salt belongs to the session: a compaction starts a new epoch and keeps it.
  silent(env.start('compact'));
  assert.equal(env.state('sess-1').salt, a.salt);
  // A state file with keys but no salt (written before it existed) keeps none of them: they can match nothing.
  const file = seen.fileFor(env.indexDir, 'sess-3');
  fs.writeFileSync(file, JSON.stringify({ v: 1, session: 'sess-3', prompts: [plain] }));
  assert.deepEqual(env.state('sess-3').prompts, []);
  assert.throws(() => seen.promptKey(text), /salt/);
});

test('prompt: an exact id no longer passes the epoch cap again and again in a repeated prompt', (t) => {
  const env = setup(t, { hook: { epochCapChars: 50, k: 1 } });
  zanDocs(env);
  for (let i = 1; i <= 4; i++) env.note(`Q${i}.md`, `# Q${i}\n\nquokka release 4.7.2 notes, part ${i}.\n`);
  env.pass();
  assert.ok(contextOf(env.prompt('zanzibar procedure part 1')).length >= 50);
  // Over the cap, an exact id gets through once.
  assert.equal(itemsOf(contextOf(env.prompt('quokka 4.7.2 status?'))).length, 1);
  // The same check-in fired again gets nothing, though three more docs hold the id.
  silent(env.prompt('quokka 4.7.2 status?'));
  assert.equal(env.pointerLog().at(-1).silent, 'repeat');
  silent(env.prompt('quokka 4.7.2 status?'));
  assert.equal(env.pointerLog().at(-1).silent, 'repeat');
  assert.equal(env.state().pointers.length, 2);
});

test('stats counts the repeat silence', (t) => {
  const env = setup(t);
  zanDocs(env);
  env.pass();
  contextOf(env.prompt('zanzibar procedure'));
  silent(env.prompt('zanzibar procedure'));
  silent(env.prompt('zanzibar   procedure'));
  const r = env.cli(['stats']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^silence reasons:$/m);
  assert.match(r.out, /^ {2}repeat {9}2$/m);
});

test('eval --prompts applies the repeat rule per epoch and counts scheduled fires apart', (t) => {
  const env = setup(t);
  zanDocs(env);
  env.pass();
  const user = (content, extra = {}) => ({
    type: 'user', sessionId: 's1', cwd: env.proj, timestamp: iso(Date.now()), message: { role: 'user', content },
    ...extra,
  });
  // A scheduled task's fire as Claude Code 2.1.335 writes it: a meta row with the task's prompt as is.
  const fire = (content) => user(content, {
    isMeta: true, wakeupSource: 'schedule_wakeup', scheduledTaskId: 'task-1', turnOrigin: 'scheduled',
  });
  const file = path.join(env.base, 'session.jsonl');
  fs.writeFileSync(file, jsonl([
    user('how does the zanzibar procedure go?'),
    user('how does the zanzibar  procedure go? '),
    fire('check the zanzibar part 3 status'),
    fire('check the zanzibar part 3 status'),
    user('a caveat that stays out', { isMeta: true }),
    { type: 'system', subtype: 'compact_boundary', sessionId: 's1' },
    fire('check the zanzibar part 3 status'),
    user('how does the zanzibar procedure go?'),
  ]));
  const rep = evalLib.runPrompts(env.cfg, file, { hookSample: 0 });
  assert.equal(rep.prompts, 6);
  assert.equal(rep.byKind.prompt.prompts, 3);
  assert.equal(rep.byKind.scheduled.prompts, 3);
  assert.equal(rep.byKind.scheduled.spoke, 2);
  assert.equal(rep.silent.repeat, 2);
  assert.equal(rep.latencyMs.n, 4, 'a repeat is neither searched nor timed');
  const shown = evalLib.format(rep);
  assert.match(shown, /scheduled/);
  assert.match(shown, /repeat 2/);
  for (const w of ['zanzibar', 'caveat']) assert.ok(!(JSON.stringify(rep) + shown).includes(w), w);
});

// ---- finding 11: what the compaction scan keeps ----

test('compact: the session file keeps only indexable paths and skills, never a denied or outside path', (t) => {
  const env = setup(t);
  const a = env.note('A.md', '# A\n\nalpha\n');
  const token = env.note('api-token.md', '# t\n');
  const secretDir = env.note('secrets/plan.md', '# p\n');
  const named = env.note('my-secret-notes.md', '# s\n');
  const script = env.note('tool.js', '// not a doc\n');
  const outside = path.join(env.base, 'elsewhere', 'loose.md');
  fs.mkdirSync(path.dirname(outside));
  fs.writeFileSync(outside, '# loose\n');
  const ops = skill(env, 'ops', 10);
  env.pass();
  const t0 = Date.now() - 3600 * 1000;
  // Nothing changed since the reads: this test is about what the session file keeps.
  for (const f of [a, token, secretDir, named, script, outside, ops]) setMtime(f, t0 - 60000);
  // A state file from before the fix holds a denied path.
  const old = seen.fresh('sess-1');
  old.touched[path.join(env.notes, 'old-credentials.md')] = Date.now() - 7200 * 1000;
  seen.save(env.indexDir, old);

  const reads = [a, token, secretDir, named, script, outside, 'notes/A.md'];
  const rows = [];
  reads.forEach((f, i) => rows.push(toolUse(`r${i}`, 'Read', { file_path: f }, t0 + i * 1000), toolResult(`r${i}`, t0 + i * 1000 + 100)));
  rows.push(toolUse('s1', 'Skill', { skill: 'ops' }, t0 + 9000), toolResult('s1', t0 + 9100));
  const tr = path.join(env.base, 'session.jsonl');
  fs.writeFileSync(tr, jsonl(rows));
  silent(env.start('compact', { transcript_path: tr }));

  const st = env.state();
  assert.deepEqual(Object.keys(st.touched).sort(), [a, ops].sort());
  assert.equal(st.skills.ops.path, ops);
  const text = env.stateText();
  for (const w of ['api-token', 'secrets', 'my-secret', 'tool.js', 'elsewhere', 'credentials']) assert.ok(!text.includes(w), w);
});

test('keeper: source paths only, never denied ones; Windows rules for drive letters, case and separators', () => {
  const base = config.normalize({ indexDir: '/x/index', sources: [] }, '/x');
  const cfg = {
    ...base,
    sources: [
      { name: 'notes', kind: 'dir', root: 'C:\\Users\\Me\\Notes', recursive: true, include: ['*.md'] },
      { name: 'flat', kind: 'dir', root: 'C:\\Users\\Me\\Flat', recursive: false, include: ['*.md'] },
      { name: 'todo', kind: 'file', path: 'C:\\Users\\Me\\TODO.md', include: ['*.md'] },
    ],
  };
  const cases = [
    ['C:\\Users\\Me\\Notes\\A.md', true],
    ['c:\\users\\me\\notes\\a.md', true],
    ['C:/Users/Me/Notes/sub/B.md', true],
    ['C:\\Users\\Me\\Notes\\..plan.md', true],
    ['c:\\users\\me\\todo.md', true],
    ['C:\\Users\\Me\\Flat\\A.md', true],
    ['C:\\Users\\Me\\Flat\\sub\\A.md', false],
    ['C:\\Users\\Me\\Notes\\app.js', false],
    ['C:\\Users\\Me\\Notes\\api-TOKEN.md', false],
    ['C:\\Users\\Me\\Notes\\Secrets\\plan.md', false],
    ['C:\\Users\\Me\\Notes\\.git\\x.md', false],
    ['C:\\Users\\Me\\NotesX\\A.md', false],
    ['C:\\Users\\Me\\Notes\\..\\Other\\A.md', false],
    ['D:\\Users\\Me\\Notes\\A.md', false],
    ['C:\\Users\\Me\\Notes', false],
    ['', false],
  ];
  for (const platform of ['win32', process.platform]) {
    const keep = withPlatform(platform, () => transcript.keeper(cfg));
    for (const [p, want] of cases) assert.equal(withPlatform(platform, () => keep(p)), want, `${platform} ${p}`);
  }
});

test('scan on win32: relative and lower-case paths resolve against a drive-letter cwd; old denied keys are pruned', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  t.after(() => rmTree(dir));
  const base = config.normalize({ indexDir: '/x/index', sources: [] }, '/x');
  const cfg = {
    ...base, sources: [{ name: 'notes', kind: 'dir', root: 'C:\\Users\\Me\\proj\\notes', recursive: true, include: ['*.md'] }],
  };
  const t0 = Date.parse('2026-11-01T10:00:00Z');
  const tr = path.join(dir, 's.jsonl');
  fs.writeFileSync(tr, jsonl([
    toolUse('a', 'Read', { file_path: 'c:\\users\\me\\proj\\notes\\A.md' }, t0), toolResult('a', t0 + 100),
    toolUse('b', 'Read', { file_path: 'notes\\B.md' }, t0 + 1000), toolResult('b', t0 + 1100),
    toolUse('c', 'Read', { file_path: 'notes\\.env.md' }, t0 + 2000), toolResult('c', t0 + 2100),
    toolUse('d', 'Read', { file_path: 'src\\main.md' }, t0 + 3000), toolResult('d', t0 + 3100),
    toolUse('e', 'Edit', { file_path: 'C:\\USERS\\ME\\PROJ\\NOTES\\A.MD' }, t0 + 4000), toolResult('e', t0 + 4100),
  ]));
  const state = seen.fresh('s');
  state.touched['C:\\Users\\Me\\proj\\notes\\keys\\id.md'] = t0 - 1000;
  state.touched['C:\\Users\\Me\\proj\\notes\\Old.md'] = t0 - 1000;
  withPlatform('win32', () => transcript.scan(tr, state, { cwd: 'C:\\Users\\Me\\proj', keep: transcript.keeper(cfg) }));
  assert.deepEqual(state.touched, {
    'C:\\Users\\Me\\proj\\notes\\Old.md': t0 - 1000,
    'c:\\users\\me\\proj\\notes\\A.md': t0 + 4100,
    'C:\\Users\\Me\\proj\\notes\\B.md': t0 + 1100,
  });
});

test('scan: a first scan past offset 0 keeps how many bytes it skipped; later scans keep the number', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  t.after(() => rmTree(dir));
  const t0 = Date.parse('2026-11-01T10:00:00Z');
  const early = path.join(dir, 'early.md');
  const late = path.join(dir, 'late.md');
  const filler = { type: 'user', timestamp: iso(t0 + 500), message: { role: 'user', content: 'y'.repeat(400) } };
  const tr = path.join(dir, 's.jsonl');
  fs.writeFileSync(tr, jsonl([
    toolUse('a', 'Read', { file_path: early }, t0), toolResult('a', t0 + 100),
    filler, filler, filler,
    toolUse('b', 'Read', { file_path: late }, t0 + 1000), toolResult('b', t0 + 1100),
  ]));
  const state = seen.fresh('s');
  const stats = transcript.scan(tr, state, { cwd: dir, firstBytes: 700 });
  assert.ok(stats.skipped > 0);
  assert.equal(stats.skipped, stats.start);
  assert.equal(state.scanSkipped, stats.start);
  assert.deepEqual(Object.keys(state.touched), [late]);
  // An incremental scan keeps the number; the round trip through the session file too.
  fs.appendFileSync(tr, jsonl([filler]));
  const more = transcript.scan(tr, state, { cwd: dir, firstBytes: 700 });
  assert.equal(more.skipped, 0);
  assert.equal(state.scanSkipped, stats.start);
  // A shrunk file is scanned again from 0, all of it this time.
  fs.writeFileSync(tr, jsonl([toolUse('c', 'Read', { file_path: early }, t0), toolResult('c', t0 + 100)]));
  transcript.scan(tr, state, { cwd: dir, firstBytes: 700 });
  assert.equal(state.scanSkipped, 0);
});

test('compact: a transcript over 64 MB is scanned from its end and the record says how much was skipped', (t) => {
  const env = setup(t);
  const a = env.note('A.md', '# A\n\nalpha\n');
  const b = env.note('B.md', '# B\n\nbravo\n');
  env.pass();
  const t0 = Date.now() - 3600 * 1000;
  const tr = path.join(env.base, 'session.jsonl');
  const fd = fs.openSync(tr, 'w');
  try {
    fs.writeSync(fd, jsonl([toolUse('a', 'Read', { file_path: a }, t0), toolResult('a', t0 + 100)]));
    const big = JSON.stringify({ type: 'user', timestamp: iso(t0 + 500), message: { role: 'user', content: 'z'.repeat(1 << 20) } }) + '\n';
    for (let i = 0; i < 66; i++) fs.writeSync(fd, big);
    fs.writeSync(fd, jsonl([toolUse('b', 'Read', { file_path: b }, t0 + 1000), toolResult('b', t0 + 1100)]));
  } finally {
    fs.closeSync(fd);
  }
  const size = fs.statSync(tr).size;
  assert.ok(size > transcript.FIRST_BYTES);
  const later = Date.now();
  setMtime(a, later);
  setMtime(b, later);

  assert.equal(contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart'),
    `xcue changed since you read them: ${native('notes/B.md')}`);
  const st = env.state();
  assert.ok(st.scanSkipped >= size - transcript.FIRST_BYTES && st.scanSkipped < size);
  const rec = env.pointerLog().at(-1);
  assert.equal(rec.scanSkipped, st.scanSkipped);
  // The next compaction scans on from the offset and still says so.
  setMtime(b, later + 5000);
  contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart');
  assert.equal(env.pointerLog().at(-1).scanSkipped, st.scanSkipped);
  // A transcript read from its start has no such field.
  const small = path.join(env.base, 'small.jsonl');
  fs.writeFileSync(small, jsonl([toolUse('c', 'Read', { file_path: a }, t0), toolResult('c', t0 + 100)]));
  contextOf(env.start('compact', { transcript_path: small, session_id: 's2' }), 'SessionStart');
  assert.equal('scanSkipped' in env.pointerLog().at(-1), false);
});

test('compact: maxPaths caps changed docs and maxSkillCuts caps cut skills, each on its own', (t) => {
  const env = setup(t, { compact: { maxPaths: 1 } });
  const docs = [1, 2, 3].map((i) => env.note(`D${i}.md`, `# D${i}\n`));
  skill(env, 'ops');
  skill(env, 'deploy');
  skill(env, 'tiny', 10);
  env.pass();
  const t0 = Date.now() - 3600 * 1000;
  const rows = [];
  docs.forEach((f, i) => rows.push(toolUse(`r${i}`, 'Read', { file_path: f }, t0 + i * 1000), toolResult(`r${i}`, t0 + i * 1000 + 100)));
  ['ops', 'deploy', 'tiny'].forEach((s, i) => rows.push(toolUse(`s${i}`, 'Skill', { skill: s }, t0 + 5000 + i * 1000),
    toolResult(`s${i}`, t0 + 5100 + i * 1000)));
  const tr = path.join(env.base, 'session.jsonl');
  fs.writeFileSync(tr, jsonl(rows));
  docs.forEach((f, i) => setMtime(f, Date.now() - (3 - i) * 60000));

  const line = contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart');
  const cut = (name) => `${native(`.claude/skills/${name}/SKILL.md`)}:`;
  assert.ok(line.startsWith(`xcue changed since you read them: ${native('notes/D3.md')} · `), line);
  assert.ok(line.includes(cut('deploy')) && line.includes(cut('ops')), line);
  assert.ok(!line.includes(cut('tiny')) && !line.includes(native('notes/D2.md')), line);
  const rec = env.pointerLog().at(-1);
  assert.deepEqual(rec.pointers.map((p) => p.type), ['changed', 'cut', 'cut']);

  env.raw.compact = { maxPaths: 5, maxSkillCuts: 1 };
  env.writeConfig();
  const line2 = contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart');
  assert.equal(env.pointerLog().at(-1).pointers.map((p) => p.type).join(), 'changed,changed,cut');
  assert.ok(line2.includes(cut('deploy')) && !line2.includes(cut('ops')), line2);

  env.raw.compact = { maxSkillCuts: -1 };
  env.writeConfig();
  assert.deepEqual(env.cfg.errors, ['compact.maxSkillCuts must be a non-negative whole number']);
  assert.equal(env.cfg.compact.maxSkillCuts, 5);
});

// ---- finding 11: doctor's skill-cut line ----

test('doctor: another Claude Code version is an info line, never a warning; XCUE_DOCTOR_CLAUDE=off skips the check', {
  skip: process.platform === 'win32' && 'the fake claude is a shell script',
}, (t) => {
  const env = setup(t);
  env.note('A.md', '# A\n\nalpha\n');
  env.pass();
  const bin = path.join(env.base, 'bin');
  fs.mkdirSync(bin);
  const ran = path.join(env.base, 'claude-ran');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho ran >> "${ran}"\necho "$FAKE_CLAUDE_VERSION (Claude Code)"\n`, { mode: 0o755 });
  // The suite turns the check off for every doctor (owner finding 7); this test turns it back on, with a fake claude.
  const doctor = (version, extra = {}) => {
    const r = env.cli(['doctor'], {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_CLAUDE_VERSION: version, XCUE_DOCTOR_CLAUDE: 'on', ...extra,
    });
    const lines = r.out.split('\n');
    return { ...r, cut: lines.find((l) => l.includes('skill cut:')), summary: steadySummary(r.out) };
  };
  const same = doctor('2.1.335');
  assert.match(same.cut, /^ok {4}skill cut: .*; installed 2\.1\.335$/);
  const other = doctor('2.1.400');
  assert.equal(other.code, same.code);
  assert.match(other.cut, /^info {2}skill cut: compact\.skillCutChars 20000; .*; installed 2\.1\.400, not the 2\.1\.335 the skill-cut model was checked against: re-check compact\.skillCutChars$/);
  assert.equal(other.summary, same.summary, 'the info line counts as no warning');
  assert.ok(!/^warn .*skill cut/m.test(other.out));
  fs.rmSync(ran, { force: true });
  const off = doctor('2.1.400', { XCUE_DOCTOR_CLAUDE: 'off' });
  assert.match(off.cut, /^-- {4}skill cut: compact\.skillCutChars 20000; the default 20000 matches Claude Code 2\.1\.335 \(5000 tokens x 4 chars, minus a 100-character marker\)$/);
  assert.match(off.out, /^info {2}Claude Code version check skipped \(XCUE_DOCTOR_CLAUDE=off\)$/m);
  assert.equal(fs.existsSync(ran), false, 'claude was not run');
  assert.equal(off.summary, same.summary);
});

// ---- finding E12: docs dated after their prompt ----

test('eval --prompts counts pointers on docs dated after their prompt; --before-prompt gives the slot to the next hit', (t) => {
  const env = setup(t, { hook: { k: 1 } });
  const fresh = env.note('NEW.md', '# Harbour\n\nwalrusfjord gravlaxium harbour notes.\n');
  const old = env.note('OLD.md', '# Walrus\n\nwalrusfjord notes.\n');
  // A chunk date wins over the modified time; a date-only date is 00:00 of its day.
  const dated = env.note('DATED.md', '# Plan 2020-06-01\n\nokapibrine schedule.\n');
  setMtime(fresh, Date.now());
  setMtime(old, Date.parse('2019-01-01T00:00:00Z'));
  setMtime(dated, Date.now());
  env.pass();
  const when = '2020-06-01T10:00:00.000Z';
  const file = path.join(env.base, 'prompts.jsonl');
  fs.writeFileSync(file, jsonl([
    { prompt: 'walrusfjord gravlaxium', session_id: 'a', cwd: env.proj, timestamp: when },
    { prompt: 'gravlaxium', session_id: 'b', cwd: env.proj, timestamp: when },
    { prompt: 'okapibrine', session_id: 'c', cwd: env.proj, timestamp: when },
    { prompt: 'walrusfjord', session_id: 'd', cwd: env.proj },
  ]));

  const plain = evalLib.runPrompts(env.cfg, file, { hookSample: 0 });
  assert.equal(plain.byKind.prompt.spoke, 4);
  assert.equal(plain.byKind.prompt.pointers, 4);
  assert.deepEqual(plain.later, { pointers: 2, prompts: 2, undated: 1, dropped: false });
  assert.match(evalLib.format(plain), /^docs dated after their prompt: 2 of 4 pointers, on 2 prompts; 1 searched prompts have no time and were not checked \(--before-prompt drops them\)$/m);

  const before = evalLib.runPrompts(env.cfg, file, { hookSample: 0, beforePrompt: true });
  // The first prompt gets OLD in NEW's slot; the second has nothing older left.
  assert.equal(before.byKind.prompt.spoke, 3);
  assert.equal(before.byKind.prompt.pointers, 3);
  assert.deepEqual(before.silent, { 'no-hits': 1 });
  assert.deepEqual(before.later, { pointers: 2, prompts: 2, undated: 1, dropped: true });
  assert.match(evalLib.format(before), /^docs dated after their prompt: 2 pointers on 2 prompts dropped \(--before-prompt\), the next hits took their slots; 1 searched prompts have no time and were not checked$/m);

  // The CLI flag, and its usage error without --prompts.
  const r = env.cli(['eval', '--prompts', file, '--before-prompt', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).prompts.later.dropped, true);
  const bad = env.cli(['eval', '--misses', '--before-prompt']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--before-prompt needs --prompts <file>/);
});
