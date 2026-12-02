'use strict';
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
const evalLib = require('../scripts/lib/eval');
const hookio = require('../scripts/lib/hookio');
const seen = require('../scripts/lib/seen');
const { requireOption, rmTree, native, rx } = require('./portable');

delete process.env.XCUE_DRY;
delete process.env.XCUE;

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const PROMPT = path.join(SCRIPTS, 'hook-prompt.js');
const START = path.join(SCRIPTS, 'hook-session-start.js');
const EDIT = path.join(SCRIPTS, 'hook-post-edit.js');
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

// Records one line per Node process at start and at exit, with whether node:sqlite was loaded by then.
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

// A fresh XCUE_HOME with config and index; the project (the scope and cwd) holds the notes source. HOME points into
// the temp folder too, so nothing reads the real ~/.claude.
function setup(t, patch = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  const notes = path.join(proj, 'notes');
  const outside = path.join(base, 'outside');
  for (const d of [home, notes, outside]) fs.mkdirSync(d, { recursive: true });
  process.env.XCUE_HOME = home;
  const env = { base, home, proj, notes, outside, indexDir: path.join(home, 'index') };
  env.raw = {
    indexDir: env.indexDir,
    scopes: [proj],
    sources: [
      { name: 'notes', kind: 'dir', root: notes, recursive: true },
      { name: 'outside', kind: 'dir', root: outside, recursive: true },
    ],
    ...patch,
  };
  env.writeConfig = (raw = env.raw) => {
    fs.writeFileSync(path.join(home, 'config.json'), typeof raw === 'string' ? raw : JSON.stringify(raw));
    env.cfg = typeof raw === 'string' ? null : config.load();
  };
  env.writeConfig();
  env.dbFile = path.join(env.indexDir, 'xcue.db');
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
  env.run = (script, input, extra = {}) => {
    const e = { ...process.env, XCUE_HOME: home, HOME: base, USERPROFILE: base, XCUE_TEST_SPY: env.spyFile };
    for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'CLAUDE_CONFIG_DIR']) delete e[k];
    e.NODE_OPTIONS = requireOption(spyJs);
    Object.assign(e, extra);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ['--no-warnings', script], {
      input: typeof input === 'string' ? input : JSON.stringify(input), env: e, encoding: 'utf8', timeout: 30000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error, ms: Date.now() - t0, pid: r.pid };
  };
  env.prompt = (prompt, more = {}, extra = {}) => env.run(PROMPT, {
    session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'UserPromptSubmit', prompt, ...more,
  }, extra);
  env.start = (source, more = {}, extra = {}) => env.run(START, {
    session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'SessionStart', source, ...more,
  }, extra);
  env.edit = (filePath, more = {}, extra = {}) => env.run(EDIT, {
    session_id: 'sess-1', transcript_path: '', cwd: proj, hook_event_name: 'PostToolUse', tool_name: 'Edit',
    tool_input: { file_path: filePath }, ...more,
  }, extra);
  env.logs = path.join(home, 'logs');
  env.pointerLog = () => readLines(path.join(env.logs, 'pointers.jsonl')).map((l) => JSON.parse(l));
  env.errorLog = () => readLines(path.join(env.logs, 'xcue.log'));
  env.spy = () => readLines(env.spyFile).map((l) => JSON.parse(l));
  env.hookSpy = (r) => env.spy().find((s) => s.pid === r.pid && s.ev === 'exit');
  env.state = (id = 'sess-1') => seen.load(env.indexDir, id);
  t.after(() => rmTree(base));
  return env;
}

function readLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter((l) => l.trim());
}

// The context line of a hook output, after checking the exact JSON shape.
function contextOf(r, event = 'UserPromptSubmit') {
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\{.*\}\n$/s);
  assert.equal(r.stdout.split('\n').length, 2, 'exactly one line');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(out.hookSpecificOutput), ['hookEventName', 'additionalContext']);
  assert.equal(out.hookSpecificOutput.hookEventName, event);
  return out.hookSpecificOutput.additionalContext;
}

function itemsOf(line, prefix = PREFIX) {
  assert.ok(line.startsWith(prefix), line);
  return line.slice(prefix.length).split(' · ');
}

function silent(r) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
}

function fiveDocs(env) {
  for (let i = 1; i <= 5; i++) env.note(`ZAN-${i}.md`, `# Zan ${i}\n\nThe zanzibar procedure, part ${i}.\n`);
}

// ---- hook-prompt ----

test('prompt: one line of at most 3 relative pointers, exact JSON shape', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const r = env.prompt('how does the zanzibar procedure go?');
  const line = contextOf(r);
  const items = itemsOf(line);
  assert.equal(items.length, 3);
  assert.ok(line.length <= 500);
  for (const it of items) assert.match(it, new RegExp(`^${rx(native('notes/ZAN-'))}[1-5]\\.md:\\d+-\\d+$`));
  assert.equal(new Set(items).size, 3);
  // The pointer log: one record, counts only, the pointers with doc, lines and rank.
  const recs = env.pointerLog();
  assert.equal(recs.length, 1);
  const rec = recs[0];
  assert.equal(rec.event, 'prompt');
  assert.equal(rec.kind, 'prompt');
  assert.equal(rec.silent, null);
  assert.equal(rec.session, 'sess-1');
  assert.equal(rec.epoch, 0);
  assert.equal(rec.arm, 'on');
  assert.equal(rec.chars, line.length);
  assert.equal(typeof rec.forms, 'number');
  assert.equal(typeof rec.rare, 'number');
  assert.ok(Number.isInteger(rec.ms) && rec.ms > 0);
  assert.match(rec.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(rec.pointers.map((p) => `${p.path}:${p.lines}`), items);
  assert.deepEqual(rec.pointers.map((p) => p.rank), [1, 2, 3]);
  for (const p of rec.pointers) assert.equal(p.doc, path.join(env.proj, p.path));
  // The state holds what was given.
  const st = env.state();
  // The seen-set holds the location without the cwd (pointer.key): the absolute doc path and the range.
  assert.deepEqual(st.pointers, items.map((it) => path.join(env.proj, it)));
  assert.equal(st.chars, line.length);
});

test('prompt: a doc outside the cwd gets an absolute pointer', (t) => {
  const env = setup(t);
  const f = path.join(env.outside, 'OCELOT.md');
  fs.writeFileSync(f, '# Ocelot\n\nocelotword lives outside the project.\n');
  env.pass();
  const items = itemsOf(contextOf(env.prompt('ocelotword')));
  assert.deepEqual(items, [`${f}:1-3`]);
});

test('prompt: at most 500 characters; an item that does not fit is not given and comes later', (t) => {
  const env = setup(t);
  const names = [1, 2, 3].map((i) => `LONG-${'A'.repeat(190)}-${i}.md`);
  names.forEach((n, i) => env.note(n, `# Long ${i + 1}\n\npelicanword here.\n`));
  env.pass();
  const line = contextOf(env.prompt('pelicanword'));
  assert.ok(line.length <= 500, String(line.length));
  const first = itemsOf(line);
  assert.equal(first.length, 2);
  assert.deepEqual(env.state().pointers, first.map((it) => path.join(env.proj, it)));
  // Other words for the same doc: the same prompt again would be a repeat.
  const second = itemsOf(contextOf(env.prompt('pelicanword again')));
  assert.equal(second.length, 1);
  assert.ok(!first.includes(second[0]));
  silent(env.prompt('pelicanword once more'));
  assert.equal(env.pointerLog().at(-1).silent, 'seen');
});

test('prompt: the same rules as eval.speak, so xcue eval --prompts predicts the hook', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.note('Q.md', '# Q\n\nquokka zanzibar 4.7.2\n');
  env.pass();
  const text = 'zanzibar quokka 4.7.2 procedure';
  const db = store.openRead(env.dbFile);
  let said;
  try {
    said = evalLib.speak(env.cfg, query.search(db, env.cfg, text, { mode: 'hook' }), { pointers: new Set(), chars: 0 }, env.proj);
  } finally {
    db.close();
  }
  assert.equal(contextOf(env.prompt(text)), said.line);
});

test('prompt: skipped kinds print nothing, log a skip and never load SQLite', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const cases = [
    ['skip-notification', env.prompt('<task-notification>zanzibar procedure done</task-notification>')],
    ['skip-notification', env.prompt('  <task-notification>\nzanzibar</task-notification>')],
    ['skip-slash', env.prompt('/review zanzibar procedure')],
    ['skip-subagent', env.prompt('zanzibar procedure', { agent_id: 'agent-7' })],
    ['skip-empty', env.prompt('   ')],
  ];
  for (const [, r] of cases) {
    silent(r);
    assert.equal(env.hookSpy(r).sqlite, false);
  }
  assert.deepEqual(env.pointerLog().map((rec) => rec.silent), cases.map((c) => c[0]));
  for (const rec of env.pointerLog()) assert.deepEqual(rec.pointers, []);
  // A path that starts with a slash is a typed prompt, not a command. Written out, not taken from the temp folder: a
  // Windows temp path starts with a drive letter, and a long one crowds the word out of the prompt's search forms.
  const r = env.prompt('/notes/ZAN-1.md zanzibar');
  assert.ok(contextOf(r).startsWith(PREFIX));
  assert.equal(env.hookSpy(r).sqlite, true);
});

test('prompt: notifications are searched when hook.notifications is on', (t) => {
  const env = setup(t, { hook: { notifications: 'on' } });
  fiveDocs(env);
  env.pass();
  assert.ok(contextOf(env.prompt('<task-notification>zanzibar procedure</task-notification>')).startsWith(PREFIX));
});

test('prompt: out of scope prints nothing, logs nothing and never loads SQLite', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  rmTree(env.logs);
  const r = env.prompt('zanzibar procedure', { cwd: env.outside });
  silent(r);
  assert.equal(fs.existsSync(env.logs), false);
  assert.equal(fs.existsSync(seen.sessionsDir(env.indexDir)), false);
  assert.equal(env.hookSpy(r).sqlite, false);
  // A cwd beside the scope with the same prefix is out of scope too.
  silent(env.prompt('zanzibar procedure', { cwd: env.proj + '-other' }));
  assert.equal(fs.existsSync(env.logs), false);
});

test('prompt: silence without rare forms, without forms and without hits', (t) => {
  const env = setup(t);
  for (let i = 1; i <= 25; i++) env.note(`C-${i}.md`, `# C ${i}\n\nThe commonword appears in every doc ${i}.\n`);
  env.note('Z.md', '# Z\n\nzanzibar once.\n');
  env.pass();
  silent(env.prompt('commonword'));
  silent(env.prompt('the and of'));
  silent(env.prompt('nosuchwordanywhere'));
  assert.deepEqual(env.pointerLog().map((r) => r.silent), ['no-rare', 'no-forms', 'no-hits']);
  // A rare form next to a common one speaks, and only hits holding the rare form are shown.
  const items = itemsOf(contextOf(env.prompt('commonword zanzibar')));
  assert.deepEqual(items, [native('notes/Z.md:1-3')]);
});

test('prompt: no repeats within an epoch; a compact SessionStart allows them again', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const first = itemsOf(contextOf(env.prompt('zanzibar')));
  // The same prompt again is a repeat: silent before any search (section 2.4).
  silent(env.prompt('  zanzibar \n'));
  assert.equal(env.pointerLog().at(-1).silent, 'repeat');
  // Other words: the two docs not given yet come next, then silence.
  const second = itemsOf(contextOf(env.prompt('zanzibar again')));
  assert.equal(second.length, 2);
  for (const it of second) assert.ok(!first.includes(it));
  silent(env.prompt('zanzibar once more'));
  assert.equal(env.pointerLog().at(-1).silent, 'seen');
  // Another session has its own seen-set and its own prompts.
  assert.equal(itemsOf(contextOf(env.prompt('zanzibar', { session_id: 'sess-2' }))).length, 3);

  silent(env.start('compact'));
  const st = env.state();
  assert.equal(st.epoch, 1);
  assert.deepEqual(st.pointers, []);
  assert.deepEqual(st.prompts, []);
  assert.equal(st.chars, 0);
  const again = itemsOf(contextOf(env.prompt('zanzibar')));
  assert.deepEqual(again, first);
  assert.equal(env.pointerLog().at(-1).epoch, 1);
});

test('prompt: the epoch cap keeps only exact id matches', (t) => {
  const env = setup(t, { hook: { epochCapChars: 60 } });
  fiveDocs(env);
  env.note('Q1.md', '# Q1\n\nquokka habitat notes.\n');
  env.note('Q2.md', '# Q2\n\nquokka release 4.7.2 notes.\n');
  env.pass();
  const line = contextOf(env.prompt('zanzibar'));
  assert.ok(line.length >= 60);
  silent(env.prompt('quokka'));
  assert.equal(env.pointerLog().at(-1).silent, 'epoch-cap');
  assert.deepEqual(itemsOf(contextOf(env.prompt('quokka 4.7.2'))), [native('notes/Q2.md:1-3')]);
  // Over the cap and nothing exact left: silent again.
  silent(env.prompt('quokka 4.7.2 again'));
  assert.equal(env.pointerLog().at(-1).silent, 'epoch-cap');
  // A new epoch lifts the cap.
  silent(env.start('clear'));
  assert.deepEqual(itemsOf(contextOf(env.prompt('quokka'))).sort(),
    [native('notes/Q1.md:1-3'), native('notes/Q2.md:1-3')]);
});

test('prompt: the pointer log never holds prompt words', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const words = ['zanzibar', 'xylophonequark', 'hunter2secretish'];
  contextOf(env.prompt(`zanzibar xylophonequark hunter2secretish procedure`));
  silent(env.prompt('xylophonequark hunter2secretish'));
  silent(env.prompt('<task-notification>xylophonequark</task-notification>'));
  silent(env.prompt('/cmd xylophonequark'));
  const text = fs.readFileSync(path.join(env.logs, 'pointers.jsonl'), 'utf8');
  assert.equal(env.pointerLog().length, 4);
  for (const w of words) assert.ok(!text.includes(w), w);
  assert.ok(!text.includes('procedure'));
});

test('prompt: the off arm of an A/B run computes and logs but prints nothing', (t) => {
  const env = setup(t, { hook: { ab: true } });
  fiveDocs(env);
  env.pass();
  let off = null;
  let on = null;
  for (let i = 0; i < 64 && !(off && on); i++) {
    const id = `ab-${i}`;
    if (hookio.arm(env.cfg, id) === 'off') off = off || id;
    else on = on || id;
  }
  silent(env.prompt('zanzibar', { session_id: off }));
  const rec = env.pointerLog().at(-1);
  assert.equal(rec.arm, 'off');
  assert.equal(rec.pointers.length, 3);
  // Nothing was printed, so nothing was injected; the would-be line length is kept apart.
  assert.equal(rec.chars, 0);
  assert.ok(rec.wouldChars > 0);
  assert.equal(env.state(off).pointers.length, 3);
  const line = contextOf(env.prompt('zanzibar', { session_id: on }));
  assert.equal(itemsOf(line).length, 3);
  const onRec = env.pointerLog().at(-1);
  assert.equal(onRec.arm, 'on');
  assert.equal(onRec.chars, line.length);
  assert.equal(onRec.wouldChars, undefined);
});

test('prompt: XCUE_DRY prints but writes nothing (the eval dry run)', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  rmTree(env.logs);
  const r = env.prompt('zanzibar', { session_id: 'xcue-eval-0' }, { XCUE_DRY: '1' });
  assert.equal(itemsOf(contextOf(r)).length, 3);
  assert.equal(fs.existsSync(env.logs), false);
  assert.equal(fs.existsSync(seen.fileFor(env.indexDir, 'xcue-eval-0')), false);
});

test('prompt: a missing index is a logged silence; a broken config one error line', (t) => {
  const env = setup(t);
  silent(env.prompt('zanzibar'));
  assert.deepEqual(env.pointerLog().map((r) => r.silent), ['no-index']);
  assert.deepEqual(env.errorLog(), []);

  env.writeConfig('{"scopes": [broken');
  rmTree(env.logs);
  silent(env.prompt('zanzibar'));
  const errs = env.errorLog();
  assert.equal(errs.length, 1);
  assert.match(errs[0], /^\d{4}-\d\d-\d\dT\S+Z hook-prompt \S/);
  assert.deepEqual(env.pointerLog(), []);
});

test('hooks: XCUE=off prints and writes nothing; no config writes nothing', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  rmTree(env.logs);
  const f = env.note('ZAN-1.md', '# Zan 1\n\nchanged text\n');
  for (const r of [
    env.prompt('zanzibar', {}, { XCUE: 'off' }),
    env.start('compact', {}, { XCUE: 'off' }),
    env.start('clear', {}, { XCUE: 'OFF' }),
    env.edit(f, {}, { XCUE: 'off' }),
  ]) {
    silent(r);
    assert.equal(env.hookSpy(r).sqlite, false);
  }
  assert.equal(fs.existsSync(env.logs), false);
  assert.equal(fs.existsSync(seen.sessionsDir(env.indexDir)), false);

  // No config at all: inert, even on bad input.
  fs.rmSync(path.join(env.home, 'config.json'));
  for (const r of [env.prompt('zanzibar'), env.run(PROMPT, 'not json'), env.start('compact'), env.edit(f)]) silent(r);
  assert.deepEqual(fs.readdirSync(env.home).sort(), ['index']);
});

test('hooks: a broken config exits 0 with no output and one log line each', (t) => {
  const env = setup(t);
  env.writeConfig('{not json');
  const f = env.note('A.md', '# A\n');
  const runs = [['hook-prompt', env.prompt('zanzibar')], ['hook-session-start', env.start('startup')],
    ['hook-post-edit', env.edit(f)]];
  for (const [, r] of runs) silent(r);
  const errs = env.errorLog();
  assert.equal(errs.length, 3);
  runs.forEach(([name], i) => assert.equal(errs[i].split(' ')[1], name));
  // Bad JSON on stdin with a good config: one line too.
  env.writeConfig(env.raw);
  silent(env.run(PROMPT, '{"prompt": '));
  assert.equal(env.errorLog().length, 4);
});

// ---- hook-session-start: compact ----

function iso(ms) {
  return new Date(ms).toISOString();
}

function toolUse(id, name, input, ms) {
  return { type: 'assistant', timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } };
}

function toolResult(id, ms) {
  return { type: 'user', timestamp: iso(ms), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } };
}

test('compact: changed since read is reported once per change; skills over the cut get a cut item', (t) => {
  const env = setup(t);
  const a = env.note('A.md', '# A\n\nalpha\n');
  const b = env.note('B.md', '# B\n\nbravo\n');
  const c = env.note('C.md', '# C\n\ncharlie\n');
  const loose = path.join(env.base, 'LOOSE.md');
  fs.writeFileSync(loose, '# not indexed\n');
  // A long skill with CRLF line ends, and a short one.
  const skillDir = path.join(env.proj, '.claude', 'skills', 'ops');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillLines = Array.from({ length: 800 }, (_, i) => `L${i + 1} ${'x'.repeat(30)}`);
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillLines.join('\r\n') + '\r\n');
  const shortDir = path.join(env.proj, '.claude', 'skills', 'tiny');
  fs.mkdirSync(shortDir, { recursive: true });
  fs.writeFileSync(path.join(shortDir, 'SKILL.md'), '# tiny\n');
  env.pass();

  const tRead = Date.now() - 3600 * 1000;
  const lines = [
    { type: 'user', timestamp: iso(tRead - 5000), message: { role: 'user', content: 'start' } },
    toolUse('t1', 'Read', { file_path: a }, tRead), toolResult('t1', tRead + 200),
    toolUse('t2', 'Read', { file_path: 'notes/B.md' }, tRead + 1000), toolResult('t2', tRead + 1200),
    toolUse('t3', 'Write', { file_path: c, content: 'x' }, tRead + 2000), toolResult('t3', tRead + 2600),
    toolUse('t4', 'Read', { file_path: loose }, tRead + 3000), toolResult('t4', tRead + 3200),
    toolUse('t5', 'Skill', { skill: 'ops' }, tRead + 4000), toolResult('t5', tRead + 4200),
    toolUse('t6', 'Skill', { skill: 'tiny' }, tRead + 5000), toolResult('t6', tRead + 5200),
  ];
  const tr = path.join(env.base, 'session.jsonl');
  fs.writeFileSync(tr, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  // A changed after the read; B last modified before it; C written by the session itself; LOOSE changed, not indexed.
  fs.writeFileSync(a, '# A\n\nalpha changed\n');
  fs.utimesSync(b, new Date(tRead - 60000), new Date(tRead - 60000));
  fs.utimesSync(c, new Date(tRead + 2400), new Date(tRead + 2400));
  fs.writeFileSync(loose, '# not indexed, changed\n');

  // The kept copy is 'Base directory for this skill: <dir>\n\n' and the file, CRs included, cut at 19,900 characters.
  const raw = skillLines.join('\r\n') + '\r\n';
  const header = `Base directory for this skill: ${skillDir}\n\n`;
  const first = raw.slice(0, 20000 - 100 - header.length - 200).split('\n').length;
  const cut = `${native('.claude/skills/ops/SKILL.md')}:${first}-800`;

  const r1 = env.start('compact', { transcript_path: tr });
  const line1 = contextOf(r1, 'SessionStart');
  assert.equal(line1, `xcue changed since you read them: ${native('notes/A.md')} · ${cut} (cut from your copy)`);
  const st1 = env.state();
  assert.equal(st1.epoch, 1);
  assert.equal(st1.chars, line1.length);
  assert.equal(st1.reported[a], Math.round(fs.statSync(a).mtimeMs));
  assert.ok(st1.offset > 0);
  const rec1 = env.pointerLog().at(-1);
  assert.equal(rec1.event, 'compact');
  assert.equal(rec1.kind, 'compact');
  assert.equal(rec1.silent, null);
  assert.equal(rec1.chars, line1.length);
  assert.deepEqual(rec1.pointers.map((p) => [p.path, p.type, p.lines, p.rank]),
    [[native('notes/A.md'), 'changed', undefined, 1],
      [native('.claude/skills/ops/SKILL.md'), 'cut', `${first}-800`, 2]]);

  // The next compaction: A is not reported again; the skill copy is cut again.
  const line2 = contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart');
  assert.equal(line2, `xcue cut from your copy: ${cut}`);
  assert.equal(env.state().epoch, 2);
  assert.equal(env.state().chars, line2.length);

  // A changes once more: reported again.
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(a, later, later);
  const line3 = contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart');
  assert.ok(line3.startsWith(`xcue changed since you read them: ${native('notes/A.md')} · `));
});

test('compact: no candidates prints nothing; maxPaths and the options are honoured', (t) => {
  const env = setup(t, { compact: { maxPaths: 2, skillCut: false } });
  const files = [1, 2, 3].map((i) => env.note(`D${i}.md`, `# D${i}\n`));
  env.pass();
  const t0 = Date.now() - 3600 * 1000;
  const tr = path.join(env.base, 'session.jsonl');
  const quiet = path.join(env.base, 'quiet.jsonl');
  fs.writeFileSync(quiet, JSON.stringify({ type: 'user', timestamp: iso(t0), message: { role: 'user', content: 'hi' } }) + '\n');
  silent(env.start('compact', { transcript_path: quiet, session_id: 'q' }));
  assert.equal(env.pointerLog().at(-1).silent, 'no-changes');
  assert.equal(env.state('q').epoch, 1);

  const lines = [];
  files.forEach((f, i) => lines.push(toolUse(`r${i}`, 'Read', { file_path: f }, t0 + i * 1000), toolResult(`r${i}`, t0 + i * 1000 + 100)));
  fs.writeFileSync(tr, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  files.forEach((f, i) => {
    const m = new Date(Date.now() - (3 - i) * 60000);
    fs.utimesSync(f, m, m);
  });
  // Newest change first, at most two.
  const line = contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart');
  assert.equal(line, `xcue changed since you read them: ${native('notes/D3.md')} · ${native('notes/D2.md')}`);
  // The third is still unreported and comes at the next compaction.
  assert.equal(contextOf(env.start('compact', { transcript_path: tr }), 'SessionStart'),
    `xcue changed since you read them: ${native('notes/D1.md')}`);

  // A subagent's SessionStart does nothing.
  const before = env.state();
  silent(env.start('compact', { transcript_path: tr, agent_id: 'a1' }));
  assert.equal(env.state().epoch, before.epoch);
});

test('compact: the off arm computes and logs but prints nothing', (t) => {
  const env = setup(t, { hook: { ab: true } });
  const a = env.note('A.md', '# A\n');
  env.pass();
  let off = null;
  for (let i = 0; !off && i < 64; i++) if (hookio.arm(env.cfg, `ab-${i}`) === 'off') off = `ab-${i}`;
  const t0 = Date.now() - 3600 * 1000;
  const tr = path.join(env.base, 'session.jsonl');
  fs.writeFileSync(tr, [toolUse('r1', 'Read', { file_path: a }, t0), toolResult('r1', t0 + 100)].map((l) => JSON.stringify(l)).join('\n') + '\n');
  silent(env.start('compact', { transcript_path: tr, session_id: off }));
  const rec = env.pointerLog().at(-1);
  assert.equal(rec.arm, 'off');
  assert.deepEqual(rec.pointers.map((p) => p.path), [native('notes/A.md')]);
  assert.equal(rec.chars, 0);
  assert.equal(rec.wouldChars, `xcue changed since you read them: ${native('notes/A.md')}`.length);
  assert.ok(env.state(off).reported[a] > 0);
});

// ---- hook-session-start: clear and the background pass ----

test('clear starts a new epoch', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  const items = itemsOf(contextOf(env.prompt('zanzibar')));
  assert.equal(env.state().pointers.length, items.length);
  const r = env.start('clear');
  silent(r);
  assert.equal(env.hookSpy(r).sqlite, false);
  const st = env.state();
  assert.equal(st.epoch, 1);
  assert.deepEqual(st.pointers, []);
  assert.equal(st.chars, 0);
  silent(env.start('resume'));
  assert.equal(env.state().epoch, 1);
});

test('startup: the background pass returns at once and runs detached', (t) => {
  const env = setup(t);
  fiveDocs(env);
  env.pass();
  env.note('ZAN-1.md', '# Zan 1\n\nThe zanzibar procedure, rewritten with flamingoquartz.\n');
  fs.rmSync(path.join(env.indexDir, 'index.last'));
  // Hold the index's write lock, so the pass cannot finish before the hook has returned.
  const db = store.openWrite(env.dbFile);
  let r;
  let running;
  try {
    db.exec('BEGIN IMMEDIATE');
    r = env.start('startup');
    silent(r);
    assert.equal(env.hookSpy(r).sqlite, false);
    running = waitFor(() => indexer.lockHeld(env.indexDir), 10000);
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
  assert.ok(running, 'the pass holds the index lock after the hook returned');
  const passExit = () => env.spy().find((s) => s.ev === 'exit' && s.argv.includes('index') && s.pid !== r.pid);
  assert.ok(waitFor(passExit, 30000), 'the pass finished');
  const pass = passExit();
  assert.deepEqual(pass.argv.slice(1), ['index', '--changed', '--quiet']);
  assert.ok(indexer.lastPassMs(env.indexDir) > 0);
  assert.ok(contextOf(env.prompt('flamingoquartz', { session_id: 's9' })).includes(native('notes/ZAN-1.md')));
});

test('startup: no background pass while the lock is held or after a recent pass', (t) => {
  const env = setup(t);
  env.note('A.md', '# A\n');
  env.pass();
  const lock = path.join(env.indexDir, 'index.lock');
  const passes = () => env.spy().filter((s) => s.argv.includes('index'));

  // index.last was written by the pass just now.
  silent(env.start('startup'));
  silent(env.start('resume'));
  fs.rmSync(path.join(env.indexDir, 'index.last'));
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }));
  const r = env.start('startup');
  silent(r);
  assert.ok(r.ms < 5000);
  sleep(1000);
  assert.deepEqual(passes(), []);
  fs.rmSync(lock);
  // Under XCUE_DRY nothing is started either.
  silent(env.start('startup', {}, { XCUE_DRY: '1' }));
  sleep(1000);
  assert.deepEqual(passes(), []);
  // The positive control.
  silent(env.start('startup'));
  assert.ok(waitFor(() => passes().some((s) => s.ev === 'exit'), 30000));
});

// ---- hook-post-edit ----

test('post-edit: an edited .md is reindexed, so the next prompt finds new words', (t) => {
  const env = setup(t);
  fiveDocs(env);
  const f = env.note('EDIT.md', '# Edit\n\nold words only.\n');
  env.pass();
  silent(env.prompt('flamingoquartz', { session_id: 's1' }));
  fs.writeFileSync(f, '# Edit\n\nnew words: flamingoquartz.\n');
  // A subagent's edit counts too.
  const r = env.edit(f, { agent_id: 'agent-3' });
  silent(r);
  assert.deepEqual(itemsOf(contextOf(env.prompt('flamingoquartz', { session_id: 's2' }))),
    [native('notes/EDIT.md:1-3')]);
  // A new file by Write, with a path relative to the cwd.
  env.note('NEW.md', '# New\n\nmarmosetword\n');
  silent(env.edit('notes/NEW.md', { tool_name: 'Write' }));
  assert.deepEqual(itemsOf(contextOf(env.prompt('marmosetword', { session_id: 's3' }))), [native('notes/NEW.md:1-3')]);
  assert.deepEqual(env.errorLog(), []);
});

test('post-edit: files outside every source exit before SQLite loads', (t) => {
  const env = setup(t);
  env.note('A.md', '# A\n');
  env.pass();
  const code = path.join(env.notes, 'tool.js');
  fs.writeFileSync(code, '// a script\n');
  const stray = path.join(env.base, 'STRAY.md');
  fs.writeFileSync(stray, '# stray\n');
  for (const r of [env.edit(code), env.edit(stray), env.edit(''), env.run(EDIT, { tool_input: {} })]) {
    silent(r);
    assert.equal(env.hookSpy(r).sqlite, false);
  }
  // Under XCUE_DRY nothing is written.
  fs.writeFileSync(path.join(env.notes, 'A.md'), '# A\n\nnewdryword\n');
  silent(env.edit(path.join(env.notes, 'A.md'), {}, { XCUE_DRY: '1' }));
  silent(env.prompt('newdryword', {}, { XCUE_DRY: '1' }));
});

test('post-edit: an eval question set is never indexed, even inside a source', (t) => {
  const env = setup(t);
  env.note('A.md', '# A\n');
  const q = env.note('QUESTIONS.md', '# Questions\n');
  indexer.addEvalSet(env.cfg, q);
  env.pass();
  fs.writeFileSync(q, '# Questions\n\nwhere is the eelnewword?\n');
  silent(env.edit(q));
  silent(env.prompt('eelnewword'));
  assert.equal(env.pointerLog().at(-1).silent, 'no-hits');
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), []);
});

test('post-edit: a script with a headers glob is reindexed', (t) => {
  const env = setup(t);
  const tools = path.join(env.proj, 'tools');
  fs.mkdirSync(tools);
  env.raw.sources = [{ name: 'tools', kind: 'dir', root: tools, headers: ['*.sh'] }];
  env.writeConfig();
  const sh = path.join(tools, 'deploy.sh');
  fs.writeFileSync(sh, '#!/bin/sh\n# deploy: old usage\necho hi\n');
  env.pass();
  fs.writeFileSync(sh, '#!/bin/sh\n# deploy: usage with capybaraflag\necho hi\n');
  silent(env.edit(sh));
  assert.deepEqual(itemsOf(contextOf(env.prompt('capybaraflag'))), [native('tools/deploy.sh:1-2')]);
});

test('post-edit: a busy index queues the path in pending', (t) => {
  const env = setup(t);
  const f = env.note('A.md', '# A\n\nalpha\n');
  env.pass();
  fs.writeFileSync(f, '# A\n\nalpha and wombatword\n');
  const db = store.openWrite(env.dbFile);
  let r;
  try {
    db.exec('BEGIN IMMEDIATE');
    r = env.edit(f);
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
  silent(r);
  assert.deepEqual(readLines(indexer.pendingPath(env.indexDir)), [f]);
  assert.deepEqual(env.errorLog(), []);
  // The next pass drains it.
  env.pass();
  assert.deepEqual(itemsOf(contextOf(env.prompt('wombatword'))), [native('notes/A.md:1-3')]);
});

test('hooks.json and plugin.json', () => {
  const root = path.join(__dirname, '..');
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const cmd = (h) => h[0].hooks[0];
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'SessionStart', 'UserPromptSubmit']);
  assert.equal(cmd(hooks.UserPromptSubmit).command, 'node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/hook-prompt.js"');
  assert.equal(cmd(hooks.UserPromptSubmit).timeout, 5);
  assert.equal(hooks.SessionStart[0].matcher, '^(startup|resume|clear|compact)$');
  assert.equal(cmd(hooks.SessionStart).command, 'node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/hook-session-start.js"');
  assert.equal(cmd(hooks.SessionStart).timeout, 5);
  assert.equal(hooks.PostToolUse[0].matcher, '^(Write|Edit|MultiEdit)$');
  assert.equal(cmd(hooks.PostToolUse).command, 'node --no-warnings "${CLAUDE_PLUGIN_ROOT}/scripts/hook-post-edit.js"');
  assert.equal(cmd(hooks.PostToolUse).timeout, 10);
  for (const h of Object.values(hooks)) {
    const script = /scripts\/(hook-[a-z-]+\.js)/.exec(cmd(h).command)[1];
    assert.ok(fs.existsSync(path.join(root, 'scripts', script)), script);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'xcue');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.license, 'MIT');
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length);
  assert.equal(manifest.author.name, 'xcue contributors');
});

test('pointer line numbers are plain integers', (t) => {
  const env = setup(t);
  const body = Array.from({ length: 3000 }, (_, i) => `line ${i} filler text for the chunker to pack`).join('\n');
  env.note('BIG.md', `# Big\n\n${body}\n\nthe tapirword at the end\n`);
  env.pass();
  const items = itemsOf(contextOf(env.prompt('tapirword')));
  assert.equal(items.length, 1);
  assert.match(items[0], new RegExp(`^${rx(native('notes/BIG.md'))}:\\d+-\\d+$`));
  const [a, b] = items[0].split(':')[1].split('-').map(Number);
  assert.ok(a > 1000 && b >= a);
});
