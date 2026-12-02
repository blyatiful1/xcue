'use strict';
// Smoke test (DESIGN section 10, gate 2): a fixture folder of notes indexed with the CLI, queried through the real
// prompt hook, edited through the real post-edit hook, queried again, and a compact SessionStart on a fixture
// transcript. Every step runs the scripts as Claude Code would: a fresh `node --no-warnings` process, JSON on stdin.
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { native, rx, rmTree } = require('./portable');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const CLI = path.join(SCRIPTS, 'xcue.js');
const PROMPT = path.join(SCRIPTS, 'hook-prompt.js');
const EDIT = path.join(SCRIPTS, 'hook-post-edit.js');
const START = path.join(SCRIPTS, 'hook-session-start.js');
const PREFIX = 'xcue pointers (unverified until read): ';
const CHANGED = 'xcue changed since you read them: ';
const SESSION = 'smoke-session';
const HOUR = 3600 * 1000;

const fx = {};

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function setMtime(file, ms) {
  fs.utimesSync(file, ms / 1000, ms / 1000);
}

function env(extra = {}) {
  // XCUE_DOCTOR_CLAUDE=off: a doctor run here would start no claude process (owner finding 7).
  const e = {
    ...process.env, XCUE_HOME: fx.home, HOME: fx.base, USERPROFILE: fx.base, XCUE_DOCTOR_CLAUDE: 'off', ...extra,
  };
  for (const k of ['XCUE', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'CLAUDE_CONFIG_DIR']) delete e[k];
  if (!extra.XCUE_DRY) delete e.XCUE_DRY;
  return e;
}

function node(script, args, { input = '', extra = {} } = {}) {
  const r = spawnSync(process.execPath, ['--no-warnings', script, ...args], {
    input, env: env(extra), cwd: fx.proj, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(r.error, undefined);
  return r;
}

function cli(...args) {
  return node(CLI, args);
}

// The hook's additionalContext, or null when it printed nothing. stderr must stay empty: no warning, no trace.
function hook(script, input, extra) {
  const r = node(script, [], { input: JSON.stringify(input), extra });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  if (!r.stdout.trim()) return null;
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.equal(out.hookSpecificOutput.hookEventName, input.hook_event_name);
  return out.hookSpecificOutput.additionalContext;
}

function prompt(text, extra) {
  return hook(PROMPT, {
    session_id: SESSION, transcript_path: fx.transcript, cwd: fx.proj, hook_event_name: 'UserPromptSubmit', prompt: text,
  }, extra);
}

// "a · b · c" after the prefix, checked against the contract of section 2.1.
function pointers(line) {
  assert.ok(line.startsWith(PREFIX), line);
  assert.ok(line.length <= 500, `line has ${line.length} characters`);
  const items = line.slice(PREFIX.length).split(' · ');
  assert.ok(items.length >= 1 && items.length <= 3, line);
  for (const it of items) assert.match(it, /:\d+-\d+$/);
  return items;
}

function split(item) {
  const m = /^(.*):(\d+)-(\d+)$/.exec(item);
  return { doc: m[1], first: Number(m[2]), last: Number(m[3]) };
}

// The lines a file pointer names, read the way Claude would read them.
function linesOf(item) {
  const { doc, first, last } = split(item);
  const text = fs.readFileSync(path.resolve(fx.proj, doc), 'utf8').replace(/\r/g, '').split('\n');
  return text.slice(first - 1, last).join('\n');
}

function lineNo(file, needle) {
  const i = fs.readFileSync(file, 'utf8').split('\n').findIndex((l) => l.includes(needle));
  assert.ok(i >= 0, needle);
  return i + 1;
}

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
}

const FILLER_TOPICS = ['budget', 'roster', 'minutes', 'hiring', 'offsite', 'vendor', 'printer', 'parking',
  'catering', 'badges', 'laptops', 'licences', 'training', 'holidays'];

test.before(() => {
  fx.base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  fx.home = path.join(fx.base, 'home');
  fx.proj = path.join(fx.base, 'proj');
  fx.notes = path.join(fx.proj, 'notes');
  fx.tools = path.join(fx.proj, 'tools');
  fx.repo = path.join(fx.base, 'repo');
  fx.indexDir = path.join(fx.home, 'index');
  fx.transcript = path.join(fx.base, 'session.jsonl');
  const old = Date.now() - 2 * HOUR;

  // A few dozen ordinary notes with their own vocabulary.
  FILLER_TOPICS.forEach((topic, i) => {
    write(path.join(fx.notes, 'admin', `NOTES-${topic.toUpperCase()}-${i + 1}.md`),
      `# ${topic} notes\n\nRoutine ${topic} items for the office, round ${i + 1}.\n\n` +
      `- owner: the office team\n- status: ongoing\n\n## Details\n\nNothing unusual about ${topic} this round.\n`);
    write(path.join(fx.notes, 'plans', `PLAN-${topic.toUpperCase()}-2026.md`),
      `# Plan for ${topic}\n\nThe ${topic} plan for 2026 follows last year's office approach.\n`);
  });
  write(path.join(fx.notes, 'RULINGS-0.9.0.md'),
    '---\nstatus: current\n---\n# Rulings 0.9.0\n\n## Quotas\n\nThe frobnicator quota is 40 requests per minute.\n' +
    'It applies to every tenant.\n\n## Naming\n\nRelease branches are named release/x.y.\n');
  write(path.join(fx.notes, 'FACTS-RUNTIME.md'), '# Runtime facts\n\nThe runtime is Node 22.13 on the zeppelin hosts.\n');
  write(path.join(fx.notes, 'HOWTO-ROTATE.md'), '# Rotate logs\n\nRotate the service logs weekly.\n');
  write(path.join(fx.notes, 'SPEC-OLD-IMPORTER.md'), '---\nsuperseded_by: notes/SPEC-IMPORTER.md\n---\n# Importer\n\nThe importer reads CSV.\n');

  // A log record file: one unit per dated entry.
  write(path.join(fx.notes, 'JOURNAL.md'), [
    '# Journal', '', 'Running notes of the project, started 20 Nov 2026.', '', '## Week 48',
    '24 Nov 2026: started the quokka migration plan.',
    '25 Nov 2026: decided the lantern cache stays on disk.',
    '  The lantern decision holds until the next review.',
    '26 Nov 2026 13:24: released 0.9.0 to staging.', '',
  ].join('\n'));
  // A list status file: one unit per top-level item, dated by the stamp.
  write(path.join(fx.notes, 'STATUS-APP.md'), [
    '# App status', '**Updated: 2026-12-01**', '', '- build: green',
    '- migration: the walrus importer is blocked on review', '  waiting since Monday',
    '- docs: up to date', '',
  ].join('\n'));
  // A script with a header: the comment block is indexed, the body never.
  write(path.join(fx.tools, 'deploy.sh'), [
    '#!/bin/sh', '# deploy.sh: pushes the narwhal service to the staging host', '# usage: deploy.sh <target>',
    'set -e', 'echo scriptbodyword', '',
  ].join('\n'));
  // A git source, read from the object store at a ref.
  fs.mkdirSync(fx.repo);
  execFileSync('git', ['-c', 'init.defaultBranch=main', 'init', '-q', fx.repo]);
  write(path.join(fx.repo, 'docs', 'RELEASE.md'), '# Release\n\nThe pelican release train leaves every Tuesday.\n');
  git(fx.repo, 'add', '.');
  git(fx.repo, 'commit', '-q', '-m', 'release doc');
  // A long skill the session loads: after a compaction only its first 20,000 characters stay in the copy.
  const skillLines = [];
  for (let i = 1; i <= 1000; i++) skillLines.push(`step ${String(i).padStart(4, '0')}: check the gauge and write it down`);
  fx.skill = write(path.join(fx.proj, '.claude', 'skills', 'ops', 'SKILL.md'), skillLines.join('\n') + '\n');

  for (const f of [fx.notes, fx.tools].flatMap((d) => listFiles(d))) setMtime(f, old);

  write(path.join(fx.home, 'config.json'), JSON.stringify({
    indexDir: fx.indexDir,
    scopes: [fx.proj],
    sources: [
      { name: 'notes', kind: 'dir', root: fx.notes, recursive: true },
      { name: 'tools', kind: 'dir', root: fx.tools, headers: ['*.sh'] },
      { name: 'app', kind: 'git', repo: fx.repo, ref: 'main' },
    ],
    records: [
      { type: 'log', match: 'JOURNAL.md', atRoot: true },
      { type: 'list', match: 'STATUS*.md', stamp: '^\\*\\*Updated: (.+)\\*\\*' },
    ],
  }, null, 2));
});

test.after(() => {
  rmTree(fx.base);
});

// A RegExp for a file pointer '<rel>:<first>-<last>' (or for its start, with open) as this platform prints it:
// notes\A.md on Windows (pointer.docDisplay). Git pointers keep '/' and never go through this.
function pointerRx(rel, open = false) {
  return new RegExp(`^${rx(native(rel))}:${open ? '' : '\\d+-\\d+$'}`);
}

function listFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

test('index the fixture with the CLI', () => {
  const list = cli('index', '--list');
  assert.equal(list.status, 0, list.stderr);
  const nFiles = 2 * FILLER_TOPICS.length + 6 + 1 + 1;
  assert.match(list.stdout, new RegExp(`^${nFiles} files would be read`, 'm'));
  assert.match(list.stdout, /^rule matches: log 1, list 1, header 1$/m);

  const r = cli('index');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, new RegExp(`^xcue index: ${nFiles} files, ${nFiles} indexed, 0 unchanged, 0 copies, 0 deleted, \\d+ chunks, 0 secret hits, 0 errors, \\d+ ms$`, 'm'));
  assert.ok(fs.existsSync(path.join(fx.indexDir, 'xcue.db')));
  assert.ok(fs.existsSync(path.join(fx.indexDir, 'index.last')));

  const again = cli('index');
  assert.equal(again.status, 0);
  assert.match(again.stdout, new RegExp(`${nFiles} files, 0 indexed, ${nFiles} unchanged`));

  const v = cli('verify');
  assert.equal(v.status, 0, v.stdout);
  assert.match(v.stdout, /0 findings$/m);
});

test('the prompt hook points at the right lines of each kind of doc', () => {
  // Markdown: the section holding the rule.
  let items = pointers(prompt('what is the frobnicator quota per tenant?'));
  assert.match(items[0], pointerRx('notes/RULINGS-0.9.0.md'));
  assert.match(linesOf(items[0]), /frobnicator quota is 40 requests/);

  // A log entry: exactly the entry's lines, continuation included.
  const journal = path.join(fx.notes, 'JOURNAL.md');
  const at = lineNo(journal, 'lantern cache');
  items = pointers(prompt('why did we decide on the lantern cache?'));
  assert.equal(items[0], `${native('notes/JOURNAL.md')}:${at}-${at + 1}`);

  // A list item with its indented line.
  const status = path.join(fx.notes, 'STATUS-APP.md');
  const item = lineNo(status, 'walrus importer');
  items = pointers(prompt('is the walrus importer still blocked'));
  assert.equal(items[0], `${native('notes/STATUS-APP.md')}:${item}-${item + 1}`);

  // A script header; its body is not indexed.
  items = pointers(prompt('how do I push the narwhal service?'));
  assert.equal(items[0], `${native('tools/deploy.sh')}:1-3`);
  assert.equal(prompt('scriptbodyword'), null);

  // A git doc: absolute repo, ref and relpath.
  items = pointers(prompt('when does the pelican release train leave?'));
  assert.equal(items[0], `${fx.repo}@main:docs/RELEASE.md:1-3`);

  // Only common words (each in more than 20 chunks): silent.
  assert.equal(prompt('notes about the office'), null);
  // Not repeated within an epoch.
  assert.equal(prompt('what is the frobnicator quota per tenant?'), null);
  // Skipped kinds never search.
  assert.equal(prompt('<task-notification>frobnicator quota done</task-notification>'), null);
  assert.equal(prompt('/compact frobnicator'), null);

  // The pointer log has every call and no prompt word.
  const log = fs.readFileSync(path.join(fx.home, 'logs', 'pointers.jsonl'), 'utf8');
  const recs = log.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(recs.length, 10);
  assert.deepEqual(recs.map((r) => r.silent), [null, null, null, null, 'no-hits', null, 'no-rare', 'repeat',
    'skip-notification', 'skip-slash']);
  for (const w of ['frobnicator', 'lantern', 'walrus', 'narwhal', 'pelican', 'scriptbodyword', 'tenant']) {
    assert.ok(!log.includes(w), w);
  }
});

test('an edit through the post-edit hook is found by the next query', () => {
  const file = path.join(fx.notes, 'HOWTO-ROTATE.md');
  // XCUE_DRY: no query-time refresh, so only the post-edit hook can have put the new text in the index.
  assert.equal(prompt('ocelot archive retention', { XCUE_DRY: '1' }), null);
  fs.writeFileSync(file, '# Rotate logs\n\nRotate the service logs weekly.\n\n## Archive\n\nThe ocelot archive keeps 90 days.\n');
  const out = hook(EDIT, {
    session_id: SESSION, transcript_path: fx.transcript, cwd: fx.proj, hook_event_name: 'PostToolUse',
    tool_name: 'Edit', tool_input: { file_path: 'notes/HOWTO-ROTATE.md', old_string: 'x', new_string: 'y' },
  });
  assert.equal(out, null);
  assert.ok(!fs.existsSync(path.join(fx.indexDir, 'pending')) || fs.readFileSync(path.join(fx.indexDir, 'pending'), 'utf8') === '');

  const items = pointers(prompt('ocelot archive retention', { XCUE_DRY: '1' }));
  assert.match(items[0], pointerRx('notes/HOWTO-ROTATE.md'));
  assert.match(linesOf(items[0]), /The ocelot archive keeps 90 days\./);

  // find reads heading and snippet live from the file.
  const f = cli('find', '--json', '--', 'ocelot archive');
  assert.equal(f.status, 0, f.stderr);
  const res = JSON.parse(f.stdout);
  assert.equal(res.hits[0].pointer, items[0]);
  // The trail at the hit's first line; the snippet starts at the first line holding a query word.
  assert.equal(res.hits[0].heading, 'Rotate logs');
  assert.equal(res.hits[0].snippet, '## Archive The ocelot archive keeps 90 days.');
  assert.match(res.note, /^Hits are pointers, not facts/);

  // A log that only grew is indexed as an append.
  fs.appendFileSync(path.join(fx.notes, 'JOURNAL.md'), '27 Nov 2026: the heron dashboard went live.\n');
  const r = cli('index');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /, 1 indexed, 1 appended, /);
  const at = lineNo(path.join(fx.notes, 'JOURNAL.md'), 'heron dashboard');
  assert.deepEqual(pointers(prompt('is the heron dashboard live?')), [`${native('notes/JOURNAL.md')}:${at}-${at}`]);
});

test('a compact SessionStart names the docs read before that changed since, and the cut skill', () => {
  const facts = path.join(fx.notes, 'FACTS-RUNTIME.md');
  const rulings = path.join(fx.notes, 'RULINGS-0.9.0.md');
  const t0 = Date.now() - HOUR;
  const iso = (ms) => new Date(ms).toISOString();
  const lines = [];
  const use = (id, name, input, ms) => {
    lines.push({ type: 'assistant', timestamp: iso(ms), sessionId: SESSION, cwd: fx.proj,
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    lines.push({ type: 'user', timestamp: iso(ms + 1000), sessionId: SESSION, cwd: fx.proj,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  };
  use('toolu_01', 'Read', { file_path: 'notes/FACTS-RUNTIME.md' }, t0);
  use('toolu_02', 'Read', { file_path: rulings }, t0);
  use('toolu_03', 'Skill', { skill: 'ops' }, t0 + 5000);
  fs.writeFileSync(fx.transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  // Only FACTS-RUNTIME.md changes after it was read; RULINGS keeps its old mtime.
  fs.appendFileSync(facts, '\nSince December the zeppelin hosts run Node 24.\n');

  const before = require('../scripts/lib/seen').load(fx.indexDir, SESSION);
  const line = hook(START, {
    session_id: SESSION, transcript_path: fx.transcript, cwd: fx.proj, hook_event_name: 'SessionStart', source: 'compact',
  });
  const text = fs.readFileSync(fx.skill, 'utf8');
  // The kept copy is 'Base directory for this skill: <dir>\n\n' and the file, cut at 19,900 characters.
  const header = `Base directory for this skill: ${path.dirname(fx.skill)}\n\n`;
  const first = text.slice(0, 20000 - 100 - header.length - 200).split('\n').length;
  const last = text.split('\n').length - 1;
  const skill = native('.claude/skills/ops/SKILL.md');
  assert.equal(line, `${CHANGED}${native('notes/FACTS-RUNTIME.md')} · ${skill}:${first}-${last} (cut from your copy)`);

  const after = require('../scripts/lib/seen').load(fx.indexDir, SESSION);
  assert.equal(after.epoch, before.epoch + 1);
  assert.deepEqual(after.pointers, []);
  assert.equal(after.chars, line.length);

  // A new epoch: a pointer given before the compaction may be given once more.
  const items = pointers(prompt('what is the frobnicator quota per tenant?'));
  assert.match(items[0], pointerRx('notes/RULINGS-0.9.0.md', true));

  // Nothing changed since: the next compaction names only the cut skill, which every compaction cuts again.
  assert.equal(hook(START, {
    session_id: SESSION, transcript_path: fx.transcript, cwd: fx.proj, hook_event_name: 'SessionStart', source: 'compact',
  }), `xcue cut from your copy: ${skill}:${first}-${last}`);
});
