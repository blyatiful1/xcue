'use strict';
// Regression tests for the compaction review (DESIGN 2.2, 6.5): the changed-docs lookup, the skill cut as the
// harness makes it, which skill file a name loads, and which paths are candidates.
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const seen = require('../scripts/lib/seen');
const transcript = require('../scripts/lib/transcript');
const hook = require('../scripts/hook-session-start');
const { requireOption, killedHard, rmTree } = require('./portable');

const START = path.join(__dirname, '..', 'scripts', 'hook-session-start.js');
const ENV_KEYS = ['XCUE_HOME', 'XCUE_DRY', 'XCUE', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'];

let base;
let cfg;
let cwd;
let saved;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ['XCUE_DRY', 'XCUE', 'CLAUDE_CONFIG_DIR']) delete process.env[k];
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  // Personal skills resolve under os.homedir(), which follows HOME: keep it inside the temporary folder.
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.XCUE_HOME = path.join(base, '.xcue');
  fs.mkdirSync(process.env.XCUE_HOME);
  cwd = path.join(base, 'proj');
  fs.mkdirSync(cwd);
  // The notes source holds the docs these tests index: a compaction scan keeps only paths a pass could index.
  fs.writeFileSync(path.join(process.env.XCUE_HOME, 'config.json'), JSON.stringify({
    indexDir: path.join(process.env.XCUE_HOME, 'index'), scopes: [cwd],
    sources: [{ name: 'notes', kind: 'dir', root: path.join(base, 'notes'), recursive: true }],
  }));
  cfg = config.load();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTree(base);
});

function withPlatform(platform, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...desc, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
}

// An index holding the given absolute paths as 'file' docs, written straight into the store's schema.
function indexPaths(paths) {
  const db = store.openBuild(store.dbPath(cfg));
  try {
    db.exec('BEGIN');
    const ins = db.prepare("INSERT INTO doc(source, kind, path) VALUES ('notes', 'file', ?)");
    for (const p of paths) ins.run(p);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function writeFile(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

function setMtime(p, ms) {
  fs.utimesSync(p, new Date(ms), new Date(ms));
}

// ---- changed docs: one lookup per compaction, and the latest touch of a doc counts (compact-1, compact-5) ----

test('win32: changed docs are found without a table scan per touched path', () => {
  const docs = Array.from({ length: 20000 }, (_, i) => path.join(base, 'notes', `D${i}.md`));
  const real = writeFile(docs[7], '# seven\n');
  indexPaths(docs);
  const now = Date.now();
  setMtime(real, now);
  const state = seen.fresh('s');
  // Most paths a session touches are not docs: source files, logs, scratch files.
  for (let i = 0; i < 2000; i++) state.touched[path.join(base, 'src', `f${i}.js`)] = now - 60000;
  state.touched[real.toUpperCase()] = now - 60000;
  const t0 = performance.now();
  const out = withPlatform('win32', () => hook.changedDocs(cfg, state));
  const ms = performance.now() - t0;
  assert.deepEqual(out.map((o) => o.path), [real]);
  assert.ok(ms < 1000, `changedDocs took ${Math.round(ms)} ms`);
});

test('win32: one doc touched under two letter cases counts its latest touch', () => {
  const a = writeFile(path.join(base, 'notes', 'A.md'), '# A\n');
  indexPaths([a]);
  const change = Date.now() - 600000;
  setMtime(a, change);
  const early = a.replace('notes', 'NOTES');
  const orders = [[[early, change - 60000], [a, change + 60000]], [[a, change + 60000], [early, change - 60000]]];
  for (const order of orders) {
    const state = seen.fresh('s');
    for (const [p, ms] of order) state.touched[p] = ms;
    assert.deepEqual(withPlatform('win32', () => hook.changedDocs(cfg, state)), [], JSON.stringify(order));
  }
  // Read only before the change, under either spelling: reported once, under the indexed path.
  const state = seen.fresh('s');
  state.touched[early] = change - 60000;
  state.touched[a.replace('A.md', 'a.MD')] = change - 30000;
  assert.deepEqual(withPlatform('win32', () => hook.changedDocs(cfg, state)).map((o) => o.path), [a]);
  // Elsewhere case is exact: the upper-case spelling is another file.
  assert.deepEqual(withPlatform('linux', () => hook.changedDocs(cfg, state)), []);
});

// ---- the skill cut as Claude Code makes it (compact-2) ----

// Claude Code 2.1.335 keeps, after a compaction, the text the skill was invoked with:
// 'Base directory for this skill: <dir>\n\n' plus SKILL.md after a leading BOM and the front matter, CRs kept.
// When Math.round(length / 4) is over 5,000 tokens it keeps the first 19,900 characters and a 100-character marker.
function harnessCut(file, cap = 20000) {
  const raw = fs.readFileSync(file, 'utf8');
  const noBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const fm = noBom.indexOf('---', 3) < 0 ? null : noBom.match(/^---\s*\n([\s\S]*?)---\s*\n?/);
  const body = fm ? noBom.slice(fm[0].length) : raw;
  const header = `Base directory for this skill: ${path.dirname(file)}\n\n`;
  if (Math.round((header.length + body.length) / 4) <= cap / 4) return null;
  return { raw, cutAt: raw.length - body.length + (cap - 100 - header.length) };
}

function lineOf(text, i) {
  return text.slice(0, Math.max(0, i)).split('\n').length;
}

function lastLine(text) {
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

function cutsFor(files) {
  const state = seen.fresh('s');
  files.forEach((p, i) => { state.skills[`s${i}`] = { path: p, ms: 1000 + i }; });
  return hook.skillCuts(cfg, state, new Set());
}

// The item starts 200 characters before the cut, so no line the copy lost is left out, and ends at the last line.
function assertCutItem(item, file) {
  const h = harnessCut(file);
  assert.ok(h, `${file} is cut by the harness`);
  assert.ok(item, `${file} has a cut item`);
  assert.equal(item.first, lineOf(h.raw, h.cutAt - 200));
  assert.ok(item.first <= lineOf(h.raw, h.cutAt), 'no line between the copy and the item');
  assert.equal(item.last, lastLine(h.raw));
}

function skillFile(name) {
  return path.join(cwd, '.claude', 'skills', name, 'SKILL.md');
}

test('skill cut: CRLF line ends count, so no line falls between the kept copy and the item', () => {
  const lines = Array.from({ length: 804 }, (_, i) => `L${i + 1} ${'x'.repeat(30)}`);
  const f = writeFile(skillFile('crlf'), lines.join('\r\n') + '\r\n');
  const [item] = cutsFor([f]);
  assertCutItem(item, f);
});

test('skill cut: the front matter is not in the copy, so a file just over the cut with one is not cut', () => {
  const f = skillFile('fm');
  const header = `Base directory for this skill: ${path.dirname(f)}\n\n`;
  const front = `---\nname: fm\ndescription: ${'d'.repeat(420)}\n---\n`;
  const bodyLen = 20000 - header.length - 20;
  const lines = [];
  for (let n = 0; n < bodyLen;) {
    const l = `step ${String(lines.length + 1).padStart(4, '0')} ${'y'.repeat(30)}\n`;
    lines.push(l.length + n <= bodyLen ? l : 'z'.repeat(bodyLen - n - 1) + '\n');
    n += lines.at(-1).length;
  }
  writeFile(f, front + lines.join(''));
  assert.ok(fs.readFileSync(f, 'utf8').length > 20000);
  assert.equal(harnessCut(f), null);
  assert.deepEqual(cutsFor([f]), []);
});

test('skill cut: a CRLF file under the cut without its CRs is still cut', () => {
  const lines = Array.from({ length: 640 }, (_, i) => `${String(i + 1).padStart(5, '0')} ${'w'.repeat(24)}`);
  const f = writeFile(skillFile('crlf-short'), lines.join('\r\n') + '\r\n');
  assert.ok(fs.readFileSync(f, 'utf8').replace(/\r/g, '').length <= 20000);
  const [item] = cutsFor([f]);
  assertCutItem(item, f);
});

test('skill cut: BOM, front matter and CRLF together; the threshold is Math.round(length / 4) over 5,000', () => {
  const lines = Array.from({ length: 900 }, (_, i) => `B${i + 1} ${'v'.repeat(28)}`);
  const front = '\ufeff---\r\nname: bom\r\ndescription: with a BOM\r\n---\r\n';
  const f = writeFile(skillFile('bom'), front + lines.join('\r\n') + '\r\n');
  const raw = fs.readFileSync(f, 'utf8');
  assert.equal(raw.charCodeAt(0), 0xfeff);
  const [item] = cutsFor([f]);
  assertCutItem(item, f);
  // The copy starts at the body, after the BOM and the front matter.
  const bomHeader = `Base directory for this skill: ${path.dirname(f)}\n\n`;
  assert.equal(item.first, lineOf(raw, raw.indexOf('B1 ') + 19900 - bomHeader.length - 200));

  // 20,001 characters with the header are kept whole; 20,002 are cut.
  const g = skillFile('edge');
  const header = `Base directory for this skill: ${path.dirname(g)}\n\n`;
  const body = (n) => 'e'.repeat(39).concat('\n').repeat(Math.floor(n / 40)) + 'f'.repeat(n % 40);
  writeFile(g, body(20001 - header.length));
  assert.deepEqual(cutsFor([g]), []);
  writeFile(g, body(20002 - header.length));
  const [edge] = cutsFor([g]);
  assertCutItem(edge, g);
});

// ---- which file a skill name loads (compact-3, D11) ----

function use(id, name, input, ms) {
  return JSON.stringify({ type: 'assistant', timestamp: new Date(ms).toISOString(),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
}

function result(id, ms) {
  return JSON.stringify({ type: 'user', timestamp: new Date(ms).toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
}

function scanLines(lines, state = seen.fresh('s')) {
  const file = path.join(base, 'session.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  transcript.scan(file, state, { cwd });
  return state;
}

test('a skill name loads the personal skill before the project one, as Claude Code does', () => {
  const T = Date.parse('2026-12-02T13:00:00.000Z');
  const project = writeFile(skillFile('ops'), '# project ops\n');
  const personal = writeFile(path.join(base, '.claude', 'skills', 'ops', 'SKILL.md'), '# personal ops\n');
  let st = scanLines([use('t1', 'Skill', { skill: 'ops' }, T), result('t1', T + 1000)]);
  assert.deepEqual(st.skills, { ops: { path: personal, ms: T + 1000 } });
  assert.deepEqual(Object.keys(st.touched), [personal]);

  // CLAUDE_CONFIG_DIR replaces ~/.claude as the personal folder.
  const cfgDir = path.join(base, 'config-dir');
  process.env.CLAUDE_CONFIG_DIR = cfgDir;
  st = scanLines([use('t1', 'Skill', { skill: 'ops' }, T), result('t1', T + 1000)]);
  assert.deepEqual(st.skills, { ops: { path: project, ms: T + 1000 } });
  const own = writeFile(path.join(cfgDir, 'skills', 'ops', 'SKILL.md'), '# config-dir ops\n');
  st = scanLines([use('t1', 'Skill', { skill: 'ops' }, T), result('t1', T + 1000)]);
  assert.deepEqual(st.skills, { ops: { path: own, ms: T + 1000 } });
});

// ---- candidates are paths read or loaded; writes only move the time (compact-4) ----

test('a path the session only wrote is not a candidate; a write after a read moves its time', () => {
  const T = Date.now() - 3600000;
  const w = writeFile(path.join(base, 'notes', 'W.md'), '# W\n');
  const a = writeFile(path.join(base, 'notes', 'A.md'), '# A\n');
  indexPaths([w, a]);
  const st = scanLines([
    use('t1', 'Write', { file_path: w, content: '# W\n' }, T), result('t1', T + 1000),
    use('t2', 'Read', { file_path: a }, T + 2000), result('t2', T + 3000),
    use('t3', 'Edit', { file_path: a, old_string: 'A', new_string: 'A2' }, T + 600000), result('t3', T + 601000),
    use('t4', 'MultiEdit', { file_path: path.join(base, 'notes', 'X.md'), edits: [] }, T + 5000),
    result('t4', T + 6000),
  ]);
  assert.deepEqual(st.touched, { [a]: T + 601000 });
  // W changes later: it was never read, so nothing is said. A changed before its edit: nothing either.
  setMtime(w, Date.now());
  setMtime(a, T + 300000);
  assert.deepEqual(hook.changedDocs(cfg, st), []);
  // The edit's own mtime can land a little after its result's time: within the 1 s slack nothing is said.
  setMtime(a, T + 601500);
  assert.deepEqual(hook.changedDocs(cfg, st), []);
  setMtime(a, Date.now());
  assert.deepEqual(hook.changedDocs(cfg, st).map((o) => o.path), [a]);
});

test('win32: a write under another letter case than the read moves the read time', () => {
  const T = Date.now() - 3600000;
  const a = writeFile(path.join(base, 'notes', 'A.md'), '# A\n');
  indexPaths([a]);
  const other = path.join(base, 'NOTES', 'a.md');
  const lines = [
    use('t1', 'Read', { file_path: a }, T), result('t1', T + 1000),
    use('t2', 'Edit', { file_path: other, old_string: 'A', new_string: 'A2' }, T + 600000), result('t2', T + 601000),
  ];
  // The edit's own change is not one since the read: nothing is said.
  setMtime(a, T + 601000);
  let st = withPlatform('win32', () => scanLines(lines));
  assert.deepEqual(st.touched, { [a]: T + 601000 });
  assert.deepEqual(withPlatform('win32', () => hook.changedDocs(cfg, st)), []);

  // Across scans too: the read came in an earlier scan, so the folded keys come from the saved state.
  st = withPlatform('win32', () => scanLines(lines.slice(0, 2)));
  const file = path.join(base, 'session.jsonl');
  fs.appendFileSync(file, lines.slice(2).join('\n') + '\n');
  withPlatform('win32', () => transcript.scan(file, st, { cwd }));
  assert.deepEqual(st.touched, { [a]: T + 601000 });
  assert.deepEqual(withPlatform('win32', () => hook.changedDocs(cfg, st)), []);

  // Elsewhere case is exact: the write is to another file, and A.md changed after it was read.
  st = withPlatform('linux', () => scanLines(lines));
  assert.deepEqual(st.touched, { [a]: T + 1000 });
  assert.deepEqual(withPlatform('linux', () => hook.changedDocs(cfg, st)).map((o) => o.path), [a]);
});

// ---- the new epoch survives a hook killed during the index lookup (compact-1) ----

test('compact: the new epoch is saved before the index is opened', () => {
  const a = writeFile(path.join(base, 'notes', 'A.md'), '# A\n');
  indexPaths([a]);
  const T = Date.now() - 3600000;
  const tr = path.join(base, 'session.jsonl');
  fs.writeFileSync(tr, [use('t1', 'Read', { file_path: a }, T), result('t1', T + 1000)].join('\n') + '\n');
  // Stands in for Claude Code ending the hook at its timeout while the index is being read: no exit handler, no
  // cleanup. The marker shows the kill came from there (on Windows a failed start also ends with status 1).
  const storeJs = JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'store.js'));
  const marker = path.join(base, 'killed-at-open');
  const kill = writeFile(path.join(base, 'kill.js'), `require(${storeJs}).openRead = () => {\n`
    + `  require('fs').writeFileSync(${JSON.stringify(marker)}, '');\n`
    + `  process.kill(process.pid, 'SIGKILL');\n};\n`);
  const env = { ...process.env, NODE_OPTIONS: requireOption(kill) };
  for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'CLAUDE_CONFIG_DIR']) delete env[k];
  const r = spawnSync(process.execPath, ['--no-warnings', START], {
    input: JSON.stringify({
      session_id: 'k1', transcript_path: tr, cwd, hook_event_name: 'SessionStart', source: 'compact',
    }),
    env, encoding: 'utf8', timeout: 30000,
  });
  assert.ok(killedHard(r), `killed: status ${r.status}, signal ${r.signal}, ${r.stderr}`);
  assert.ok(fs.existsSync(marker), 'killed while opening the index');
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, '');
  const st = seen.load(cfg.indexDir, 'k1');
  assert.equal(st.epoch, 1);
  assert.deepEqual(st.touched, { [a]: T + 1000 });
});
