'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const config = require('../scripts/lib/config');
const seen = require('../scripts/lib/seen');
const transcript = require('../scripts/lib/transcript');
const { rmTree } = require('./portable');

// An absolute folder for paths that are only read in the transcript, never on disk: built from this machine's temp
// folder, so it is absolute on Windows too ('/abs/A.md' is not; owner finding 6).
const ABS = path.join(os.tmpdir(), 'xcue-abs');
function abs(rel) {
  return path.join(ABS, ...rel.split('/'));
}

let home;
let cfg;
let cwd;
let file;
let saved;

beforeEach(() => {
  saved = {
    XCUE_HOME: process.env.XCUE_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  // Personal skills resolve under $CLAUDE_CONFIG_DIR, else os.homedir(), which follows HOME: keep them inside the
  // temporary folder.
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XCUE_HOME = path.join(home, '.xcue');
  fs.mkdirSync(process.env.XCUE_HOME);
  fs.writeFileSync(path.join(process.env.XCUE_HOME, 'config.json'),
    JSON.stringify({ indexDir: path.join(process.env.XCUE_HOME, 'index') }));
  cfg = config.load();
  cwd = path.join(home, 'work');
  fs.mkdirSync(cwd);
  file = path.join(home, 'session.jsonl');
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTree(home);
});

const T0 = Date.parse('2026-12-02T13:00:00.000Z');
function ts(sec) {
  return new Date(T0 + sec * 1000).toISOString();
}

function use(id, name, input, sec, extra = {}) {
  return JSON.stringify({
    parentUuid: null, isSidechain: false, cwd, sessionId: 's1', type: 'assistant', timestamp: ts(sec),
    message: {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'about "tool_use"' }, { type: 'tool_use', id, name, input }],
    },
    ...extra,
  });
}

function result(id, sec, block = {}, extra = {}) {
  return JSON.stringify({
    isSidechain: false, type: 'user', timestamp: ts(sec),
    message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: 'file text', ...block }] },
    toolUseResult: { type: 'text' },
    ...extra,
  });
}

function prompt(text, sec) {
  return JSON.stringify({ type: 'user', isSidechain: false, timestamp: ts(sec), message: { role: 'user', content: text } });
}

function write(...lines) {
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function append(...lines) {
  fs.appendFileSync(file, lines.join('\n') + '\n');
}

function skill(base, name) {
  const p = path.join(base, '.claude', 'skills', name, 'SKILL.md');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '# skill\n');
  return p;
}

test('records reads and skills at the time of their result; writes only move the time of a path read', () => {
  const release = skill(cwd, 'release');
  const ops = skill(home, 'ops');
  skill(cwd, 'both');
  // On a name in both folders Claude Code loads the personal skill.
  const both = skill(home, 'both');
  write(
    prompt('read the spec', 0),
    use('toolu_00', 'Read', { file_path: abs('D.md') }, 0.2),
    result('toolu_00', 0.4),
    use('toolu_0a', 'Read', { file_path: abs('E.ipynb') }, 0.6),
    result('toolu_0a', 0.8),
    use('toolu_01', 'Read', { file_path: abs('notes/A.md') }, 1),
    result('toolu_01', 2),
    use('toolu_02', 'Write', { file_path: 'notes/B.md', content: 'x' }, 3),
    result('toolu_02', 4),
    use('toolu_03', 'Edit', { file_path: abs('C.md'), old_string: 'a', new_string: 'b' }, 5),
    result('toolu_03', 6, { is_error: true, content: 'String not found' }),
    use('toolu_04', 'MultiEdit', { file_path: abs('D.md'), edits: [] }, 7),
    result('toolu_04', 8),
    use('toolu_05', 'NotebookEdit', { notebook_path: abs('E.ipynb'), new_source: '' }, 9),
    result('toolu_05', 10) + '\r',
    use('toolu_06', 'Skill', { skill: 'release' }, 11),
    result('toolu_06', 12),
    use('toolu_07', 'Skill', { skill: 'ops' }, 13),
    result('toolu_07', 14),
    use('toolu_08', 'Skill', { skill: 'plug:deploy' }, 15),
    result('toolu_08', 16),
    use('toolu_09', 'Skill', { skill: 'missing' }, 17),
    result('toolu_09', 18),
    use('toolu_10', 'Skill', { skill: '../../etc' }, 19),
    result('toolu_10', 20),
    use('toolu_11', 'Skill', { skill: 'both' }, 21),
    result('toolu_11', 22),
    use('toolu_12', 'Bash', { command: `cat ${abs('F.md')}` }, 23),
    result('toolu_12', 24),
    use('toolu_13', 'Read', { file_path: abs('side.md') }, 25, { isSidechain: true }),
    result('toolu_13', 26, {}, { isSidechain: true }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: ts(27), compactMetadata: { trigger: 'auto' } }),
    JSON.stringify({ type: 'user', isCompactSummary: true, timestamp: ts(28), message: { role: 'user', content: 'Summary: "tool_use" toolu_99' } }),
    JSON.stringify({ type: 'attachment', timestamp: ts(29), attachment: { type: 'tool_use', file_path: abs('G.md') } }),
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: ts(30) }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'x' }),
    '{"type":"assistant", broken json "tool_use"',
    use('toolu_14', 'Read', { file_path: abs('notes/A.md'), offset: 10, limit: 5 }, 31),
    result('toolu_14', 32),
    use('toolu_15', 'Read', { file_path: 42 }, 33),
    result('toolu_15', 34),
  );
  const st = seen.load(cfg.indexDir, 's1');
  const r = transcript.scan(file, st, { cwd });
  assert.equal(r.stopped, 'eof');
  assert.equal(st.offset, fs.statSync(file).size);
  assert.equal(r.offset, st.offset);
  // B.md was only written and C.md's edit failed: neither was read, so neither is a candidate.
  assert.deepEqual(st.touched, {
    [abs('notes/A.md')]: T0 + 32000,
    [abs('D.md')]: T0 + 8000,
    [abs('E.ipynb')]: T0 + 10000,
    [release]: T0 + 12000,
    [ops]: T0 + 14000,
    [both]: T0 + 22000,
  });
  assert.deepEqual(st.skills, {
    release: { path: release, ms: T0 + 12000 },
    ops: { path: ops, ms: T0 + 14000 },
    both: { path: both, ms: T0 + 22000 },
  });
});

test('a later read of an earlier time never lowers the recorded time', () => {
  const st = seen.load(cfg.indexDir, 's1');
  st.touched[abs('A.md')] = T0 + 100000;
  write(use('t1', 'Read', { file_path: abs('A.md') }, 1), result('t1', 2));
  transcript.scan(file, st, { cwd });
  assert.equal(st.touched[abs('A.md')], T0 + 100000);
});

test('incremental scans read only what was appended', () => {
  write(prompt('hi', 0), use('t1', 'Read', { file_path: abs('A.md') }, 1), result('t1', 2));
  const st = seen.load(cfg.indexDir, 's1');
  const r1 = transcript.scan(file, st, { cwd });
  const size1 = fs.statSync(file).size;
  assert.equal(r1.start, 0);
  assert.equal(st.offset, size1);
  append(use('t2', 'Read', { file_path: abs('B.md') }, 3), result('t2', 4));
  const r2 = transcript.scan(file, st, { cwd });
  assert.equal(r2.start, size1);
  assert.equal(r2.bytes, fs.statSync(file).size - size1);
  assert.equal(r2.touches, 1);
  assert.deepEqual(st.touched, { [abs('A.md')]: T0 + 2000, [abs('B.md')]: T0 + 4000 });
  const r3 = transcript.scan(file, st, { cwd });
  assert.equal(r3.bytes, 0);
  assert.equal(r3.parsed, 0);
  // The offset survives a save and load.
  seen.save(cfg.indexDir, st);
  const back = seen.load(cfg.indexDir, 's1');
  append(use('t3', 'Read', { file_path: abs('C.md') }, 5), result('t3', 6));
  transcript.scan(file, back, { cwd });
  assert.deepEqual(Object.keys(back.touched).sort(), [abs('A.md'), abs('B.md'), abs('C.md')]);
});

test('a partial last line is never consumed', () => {
  const full = use('t1', 'Read', { file_path: abs('A.md') }, 1) + '\n';
  const res = result('t1', 2);
  fs.writeFileSync(file, full + res.slice(0, 40));
  const st = seen.load(cfg.indexDir, 's1');
  transcript.scan(file, st, { cwd });
  // The tool_use is the first line of this scan, so its own time is used; the offset stays before the partial line.
  assert.equal(st.offset, Buffer.byteLength(full));
  assert.equal(st.touched[abs('A.md')], T0 + 1000);
  fs.appendFileSync(file, res.slice(40));
  transcript.scan(file, st, { cwd });
  assert.equal(st.offset, Buffer.byteLength(full));
  fs.appendFileSync(file, '\n' + use('t2', 'Read', { file_path: abs('B.md') }, 3).slice(0, 20));
  transcript.scan(file, st, { cwd });
  assert.equal(st.offset, Buffer.byteLength(full + res + '\n'));
  assert.equal(st.touched[abs('B.md')], undefined);
});

test('a tool_use whose result is not written yet is picked up with the result time next scan', () => {
  write(
    prompt('go', 0),
    use('t1', 'Read', { file_path: abs('A.md') }, 1), result('t1', 2),
    use('t2', 'Write', { file_path: abs('A.md'), content: 'x' }, 3),
    prompt('meanwhile', 4),
  );
  const st = seen.load(cfg.indexDir, 's1');
  const r1 = transcript.scan(file, st, { cwd });
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const at = Buffer.byteLength(lines.slice(0, 3).join('\n') + '\n');
  assert.equal(r1.offset, at);
  assert.equal(st.touched[abs('A.md')], T0 + 2000);
  append(result('t2', 9));
  transcript.scan(file, st, { cwd });
  assert.equal(st.touched[abs('A.md')], T0 + 9000);
  assert.equal(st.offset, fs.statSync(file).size);
});

test('a result that never comes: the tool_use time is used on the next scan, so scans keep moving', () => {
  write(prompt('go', 0), use('t1', 'Read', { file_path: abs('A.md') }, 1), prompt('later', 2));
  const st = seen.load(cfg.indexDir, 's1');
  transcript.scan(file, st, { cwd });
  assert.equal(st.touched[abs('A.md')], undefined);
  const r2 = transcript.scan(file, st, { cwd });
  assert.equal(st.touched[abs('A.md')], T0 + 1000);
  assert.equal(r2.offset, fs.statSync(file).size);
});

test('a shrunk file resets the offset; an offset inside a line skips to the next line', () => {
  write(prompt('x'.repeat(5000), 0), use('t1', 'Read', { file_path: abs('A.md') }, 1), result('t1', 2));
  const st = seen.load(cfg.indexDir, 's1');
  transcript.scan(file, st, { cwd });
  write(use('t2', 'Read', { file_path: abs('B.md') }, 3), result('t2', 4));
  const r = transcript.scan(file, st, { cwd });
  assert.equal(r.start, 0);
  assert.equal(st.touched[abs('B.md')], T0 + 4000);
  // A different, longer file: the stored offset lands inside a line.
  const first = use('t3', 'Read', { file_path: abs('C.md') }, 5);
  write(first, result('t3', 6), use('t4', 'Read', { file_path: abs('D.md') }, 7), result('t4', 8));
  st.offset = 10;
  const r2 = transcript.scan(file, st, { cwd });
  assert.equal(r2.start, Buffer.byteLength(first) + 1);
  assert.equal(st.touched[abs('C.md')], undefined);
  assert.equal(st.touched[abs('D.md')], T0 + 8000);
});

test('lines longer than the read buffer and lines across buffer ends', () => {
  const lines = [prompt('start', 0)];
  for (let i = 0; i < 30; i++) {
    lines.push(use(`t${i}`, 'Read', { file_path: abs(`F${i}.md`) }, i * 2 + 1));
    lines.push(result(`t${i}`, i * 2 + 2, { content: 'é'.repeat(i * 37) }));
  }
  write(...lines);
  const a = seen.load(cfg.indexDir, 'a');
  const b = seen.load(cfg.indexDir, 'b');
  transcript.scan(file, a, { cwd });
  transcript.scan(file, b, { cwd, readBytes: 97 });
  assert.equal(Object.keys(a.touched).length, 30);
  assert.deepEqual(b.touched, a.touched);
  assert.equal(b.offset, a.offset);
  assert.equal(a.touched[abs('F29.md')], T0 + 60000);
});

test('the time budget stops the scan at a line boundary, and the next scan carries on', () => {
  write(prompt('go', 0), use('t1', 'Read', { file_path: abs('A.md') }, 1), result('t1', 2));
  const st = seen.load(cfg.indexDir, 's1');
  const r = transcript.scan(file, st, { cwd, budgetMs: 0 });
  assert.equal(r.stopped, 'budget');
  assert.equal(st.offset, 0);
  assert.deepEqual(st.touched, {});
  const r2 = transcript.scan(file, st, { cwd });
  assert.equal(r2.stopped, 'eof');
  assert.equal(st.touched[abs('A.md')], T0 + 2000);
});

test('a missing transcript changes nothing', () => {
  const st = seen.load(cfg.indexDir, 's1');
  st.offset = 500;
  const r = transcript.scan(path.join(home, 'none.jsonl'), st, { cwd });
  assert.equal(r.stopped, 'missing');
  assert.equal(st.offset, 500);
});

test('first scan of a 70 MB transcript reads only the last 64 MB, quickly', () => {
  const head = [prompt('start', 0), use('early', 'Read', { file_path: abs('early.md') }, 1), result('early', 2)];
  const filler = [];
  const big = 'x'.repeat(8000);
  const text = 'y'.repeat(2000);
  let size = 0;
  let i = 0;
  const target = 70 * 1024 * 1024;
  while (size < target) {
    const block = [
      use(`toolu_b${i}`, 'Bash', { command: `ls ${i}` }, 3),
      result(`toolu_b${i}`, 3, { content: big }),
      prompt(text, 3),
    ];
    if (i === 3000) block.push(use('mid', 'Read', { file_path: abs('mid.md') }, 4));
    if (i === 5000) block.push(result('mid', 5));
    for (const l of block) {
      filler.push(l);
      size += Buffer.byteLength(l) + 1;
    }
    i++;
  }
  const tail = [use('late', 'Read', { file_path: abs('late.md') }, 6), result('late', 7)];
  write(...head, ...filler, ...tail);
  const total = fs.statSync(file).size;
  assert.ok(total > 70 * 1024 * 1024);

  const st = seen.load(cfg.indexDir, 's1');
  const t = Date.now();
  const r = transcript.scan(file, st, { cwd });
  const ms = Date.now() - t;
  assert.equal(r.stopped, 'eof');
  assert.ok(ms < 3000, `scan took ${ms} ms`);
  assert.ok(r.start >= total - transcript.FIRST_BYTES);
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(1);
  fs.readSync(fd, b, 0, 1, r.start - 1);
  fs.closeSync(fd);
  assert.equal(b[0], 0x0a);
  assert.equal(st.offset, total);
  assert.deepEqual(st.touched, { [abs('mid.md')]: T0 + 5000, [abs('late.md')]: T0 + 7000 });

  // Nothing new: the next scan is immediate.
  const r2 = transcript.scan(file, st, { cwd });
  assert.equal(r2.bytes, 0);
});
