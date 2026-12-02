'use strict';
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { native, rx, rmTree } = require('./portable');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'xcue.js');
const NOTE = 'Hits are pointers, not facts: open the file at the lines shown before anything rests on them.';

const SPEC = 'SPEC-SEARCH-ENGINE-2026-12-02.md';

// A temp folder holding XCUE_HOME, a notes source and a fake user home, so ~/.claude is never the real one.
function setup(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const env = {
    base,
    home: path.join(base, 'xcue-home'),
    notes: path.join(base, 'notes'),
    user: path.join(base, 'user'),
  };
  for (const d of [env.home, env.notes, env.user]) fs.mkdirSync(d);
  env.raw = {
    indexDir: path.join(env.home, 'index'),
    scopes: [base],
    sources: [{ name: 'notes', kind: 'dir', root: env.notes, recursive: true }],
  };
  env.writeConfig = (patch = {}) => {
    env.raw = { ...env.raw, ...patch };
    fs.writeFileSync(path.join(env.home, 'config.json'), JSON.stringify(env.raw, null, 2));
  };
  if (opts.config !== false) env.writeConfig();
  env.file = (rel) => path.join(env.notes, ...rel.split('/'));
  env.write = (rel, text) => {
    const f = env.file(rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  env.run = (args, o = {}) => {
    // XCUE_DOCTOR_CLAUDE=off: a doctor run here starts no claude process (owner finding 7).
    const childEnv = {
      ...process.env, XCUE_HOME: env.home, HOME: env.user, USERPROFILE: env.user, TZ: 'UTC', XCUE_DOCTOR_CLAUDE: 'off',
    };
    for (const k of ['XCUE', 'XCUE_DRY', 'XCUE_DEBUG', 'CLAUDE_CONFIG_DIR']) delete childEnv[k];
    const r = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
      cwd: o.cwd || base, env: childEnv, encoding: 'utf8', timeout: 60000,
    });
    const lines = r.stdout.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return { code: r.status, out: r.stdout, err: r.stderr, lines };
  };
  t.after(() => rmTree(base));
  return env;
}

function fixtures(env) {
  env.write(SPEC, '# Search engine\n\n## Ranking\n\nThe zebrafinch ranking uses bm25 for release 0.9.0.\n'
    + 'Ask someone@example.com about the tie-break.\n');
  env.write('notes/todo.md', '# Todo\n\n- feed the quokka\n');
  env.write('2026-11-30.md', '# Day\n\nquokka sighting at the lake\n');
  env.write('secrets/hidden.md', '# Hidden\n\nnever read\n');
  env.write('build/out.md', '# Out\n\nbuild output\n');
  env.write('api-token.md', '# Token\n\nnever read either\n');
  env.write('data.txt', 'not markdown\n');
}

test('usage errors exit 2, help exits 0', (t) => {
  const env = setup(t);
  const cases = [
    [], ['bogus'], ['find'], ['index', '--full', '--list'], ['index', '--nope'], ['index', 'extra'],
    ['index', '--limit-files', '0'], ['find', '-k', 'x', 'word'], ['find', '--since', '2026-1-1', 'word'],
    ['miss', 'a', 'b'], ['stats', '--days', '0'], ['eval'], ['doctor', '--names=1'],
  ];
  for (const args of cases) {
    const r = env.run(args);
    assert.equal(r.code, 2, `xcue ${args.join(' ')}: ${r.err}`);
    assert.equal(r.out, '', `xcue ${args.join(' ')} prints nothing on stdout`);
    assert.ok(r.err.length > 0);
  }
  const h = env.run(['help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /^usage: xcue <command>/);
  assert.equal(env.run(['find', '--help']).code, 0);
});

test('init writes the template, keeps an existing config, --force overwrites', (t) => {
  const env = setup(t, { config: false });
  const file = path.join(env.home, 'config.json');
  const r = env.run(['init']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes(file));
  const tpl = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(tpl.scopes) && Array.isArray(tpl.sources));
  assert.equal(tpl.hook.k, 3);

  fs.writeFileSync(file, '{}\n');
  const again = env.run(['init']);
  assert.equal(again.code, 0);
  assert.match(again.out, /exists/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n');

  const forced = env.run(['init', '--force']);
  assert.equal(forced.code, 0);
  assert.ok(Array.isArray(JSON.parse(fs.readFileSync(file, 'utf8')).sources));
});

test('commands that need a config say so and exit 1', (t) => {
  const env = setup(t, { config: false });
  for (const args of [['index'], ['find', 'word'], ['verify'], ['doctor', '--names']]) {
    const r = env.run(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, /no config at .*xcue init/);
  }
  const d = env.run(['doctor']);
  assert.equal(d.code, 1);
  assert.match(d.out, /FAIL {2}config .*missing; run xcue init/);
});

test('index --list prints what would be read and the deny counts, and reads nothing', (t) => {
  const env = setup(t);
  fixtures(env);
  const r = env.run(['index', '--list']);
  assert.equal(r.code, 0, r.err);
  for (const rel of [SPEC, 'notes/todo.md', '2026-11-30.md']) assert.ok(r.lines.includes(env.file(rel)), rel);
  for (const rel of ['secrets/hidden.md', 'build/out.md', 'api-token.md', 'data.txt']) {
    assert.ok(!r.out.includes(env.file(rel)), rel);
  }
  assert.match(r.out, /^3 files would be read \(notes 3\)$/m);
  const denied = r.lines.find((l) => l.startsWith('denied: '));
  assert.match(denied, /nameAny 1/);
  assert.match(denied, /dirNames 1/);
  assert.match(denied, /fileNames 1/);
  assert.match(r.out, /rule matches: log 0, list 0, header 0/);
  assert.ok(!fs.existsSync(path.join(env.home, 'index', 'xcue.db')));
});

test('index: changed by default, unchanged on a rerun, --full rebuilds, --quiet prints nothing', (t) => {
  const env = setup(t);
  fixtures(env);
  const first = env.run(['index']);
  assert.equal(first.code, 0, first.err);
  assert.equal(first.lines.length, 1);
  assert.match(first.out, /^xcue index: 3 files, 3 indexed, 0 unchanged, 0 copies, 0 deleted, \d+ chunks, 0 secret hits, 0 errors, \d+ ms$/m);
  assert.ok(fs.existsSync(path.join(env.home, 'index', 'xcue.db')));

  const second = env.run(['index', '--changed']);
  assert.match(second.out, /3 files, 0 indexed, 3 unchanged/);

  fs.unlinkSync(env.file('2026-11-30.md'));
  const third = env.run(['index']);
  assert.match(third.out, /2 files, 0 indexed, 2 unchanged, 0 copies, 1 deleted/);

  const full = env.run(['index', '--full']);
  assert.equal(full.code, 0, full.err);
  assert.match(full.out, /2 files, 2 indexed, .*new index swapped in/);
  assert.ok(!fs.existsSync(path.join(env.home, 'index', 'xcue.db.new')));

  env.write('NOTES-EXTRA.md', '# Extra\n\nmore words\n');
  const quiet = env.run(['index', '--quiet']);
  assert.equal(quiet.code, 0);
  assert.equal(quiet.out, '');
  assert.match(env.run(['index']).out, /3 files, 0 indexed, 3 unchanged/);

  const limited = env.run(['index', '--limit-files', '1']);
  assert.match(limited.out, /^xcue index: 1 files,/);
});

test('find: text output, masked snippet, the closing note, --json', (t) => {
  const env = setup(t);
  fixtures(env);
  assert.equal(env.run(['index']).code, 0);

  const r = env.run(['find', 'zebrafinch', 'ranking']);
  assert.equal(r.code, 0, r.err);
  // A file pointer has this platform's separators (notes\SPEC-... on Windows).
  assert.match(r.lines[0], new RegExp(`^1\\. ${rx(native(`notes/${SPEC}`))}:\\d+-\\d+$`));
  assert.ok(r.lines[1].startsWith('   '));
  assert.ok(r.out.includes('[email]'));
  assert.ok(!r.out.includes('someone@example.com'));
  assert.equal(r.lines[r.lines.length - 1], NOTE);

  // Pointers are relative to the current folder only when the doc is under it.
  const elsewhere = env.run(['find', 'zebrafinch'], { cwd: env.user });
  assert.ok(elsewhere.lines[0].startsWith(`1. ${env.file(SPEC)}:`));

  const j = env.run(['find', '--json', '-k', '1', 'quokka']);
  assert.equal(j.code, 0, j.err);
  const data = JSON.parse(j.out);
  assert.deepEqual(Object.keys(data), ['hits', 'note']);
  assert.equal(data.note, NOTE);
  assert.equal(data.hits.length, 1);
  const hit = data.hits[0];
  assert.equal(hit.rank, 1);
  const either = [native('notes/notes/todo.md'), native('notes/2026-11-30.md')].map(rx).join('|');
  assert.match(hit.pointer, new RegExp(`^(${either}):\\d+-\\d+$`));
  assert.equal(typeof hit.snippet, 'string');
  assert.ok(hit.snippet.includes('quokka'));

  const none = env.run(['find', 'nonexistentword']);
  assert.equal(none.code, 0);
  assert.deepEqual(none.lines, ['no hits', NOTE]);
});

test('find without an index exits 1 and still ends with the note', (t) => {
  const env = setup(t);
  const r = env.run(['find', 'anything']);
  assert.equal(r.code, 1);
  assert.equal(r.lines[r.lines.length - 1], NOTE);
  assert.match(r.out, /no index/);
  const j = env.run(['find', '--json', 'anything']);
  assert.equal(j.code, 1);
  assert.deepEqual(JSON.parse(j.out), { hits: [], note: NOTE });
});

test('verify: a clean index exits 0; a stored doc that is now denied, or a secret on disk, exits 1', (t) => {
  const env = setup(t);
  fixtures(env);
  assert.equal(env.run(['index']).code, 0);
  const clean = env.run(['verify']);
  assert.equal(clean.code, 0, clean.out + clean.err);
  assert.match(clean.out, /xcue verify: 3 docs, \d+ line ranges checked; 0 findings/);

  env.writeConfig({ deny: { fileNames: ['SPEC-*'] } });
  const denied = env.run(['verify']);
  assert.equal(denied.code, 1);
  assert.ok(denied.lines.includes(`denied  ${native(`notes/${SPEC}`)}  rule fileNames`), denied.out);
  assert.match(denied.out, /1 findings/);

  env.writeConfig({ deny: {} });
  const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  env.write('notes/todo.md', `# Todo\n\n- feed ${token}\n`);
  const secret = env.run(['verify']);
  assert.equal(secret.code, 1);
  const todoShown = rx(native('notes/notes/todo.md'));
  assert.match(secret.out, new RegExp(`^secret {2}${todoShown}:\\d+-\\d+ {2}line 3 {2}pattern github-pat$`, 'm'));
  assert.ok(!secret.out.includes(token));
  assert.ok(!secret.out.includes('A1b2C3d4'));

  fs.unlinkSync(env.file('notes/todo.md'));
  const gone = env.run(['verify']);
  assert.equal(gone.code, 0);
  assert.match(gone.out, new RegExp(`not checked {2}${todoShown}: gone`));
});

test('git sources: --list, verify, doctor and find read the ref, not the checkout', (t) => {
  const env = setup(t);
  const repo = path.join(env.base, 'repo');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  const doc = path.join(repo, 'docs', 'RELEASE.md');
  fs.writeFileSync(doc, '# Release\n\nTag the wombat build with v0.9.0 and push.\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  env.writeConfig({ sources: [{ name: 'app', kind: 'git', repo, ref: 'main' }] });

  const list = env.run(['index', '--list']);
  assert.ok(list.lines.includes(`${repo}@main:docs/RELEASE.md`), list.out);
  assert.equal(env.run(['index']).code, 0);
  const v = env.run(['verify']);
  assert.equal(v.code, 0, v.out);
  assert.match(v.out, /1 docs, 1 line ranges checked; 0 findings/);

  // Only the checkout changes; the blob at the ref is what was indexed and what verify reads.
  fs.writeFileSync(doc, '# Release\n\nghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8\n');
  assert.equal(env.run(['verify']).code, 0);

  const d = env.run(['doctor']);
  assert.match(d.out, new RegExp(`^ok {4}source "app" \\(git\\): .*@main$`, 'm'));
  const f = env.run(['find', 'wombat']);
  assert.equal(f.lines[0], `1. ${repo}@main:docs/RELEASE.md:1-3`);
  assert.ok(f.out.includes('Tag the wombat build'));
});

test('a git ref with a slash: find, doctor --names before any index, and stats', (t) => {
  const env = setup(t);
  const repo = path.join(env.base, 'repo');
  fs.mkdirSync(path.join(repo, 'notes'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/team/main');
  fs.writeFileSync(path.join(repo, 'notes', 'todo.md'), '# Todo\n\nfeed the capybara\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  env.writeConfig({ sources: [{ name: 'app', kind: 'git', repo, ref: 'team/main' }] });
  const doc = `${repo}@team/main:notes/todo.md`;

  // No index yet: the names come from the sources, and the git doc keeps its own folder.
  const n = env.run(['doctor', '--names']);
  assert.equal(n.code, 0, n.err);
  assert.match(n.out, /^weak doc names: 1 of 1 docs \(from the sources \(no index yet\)\)$/m);
  assert.ok(n.out.includes(`${doc}  generic name in a generic folder`), n.out);

  assert.equal(env.run(['index']).code, 0);
  const f = env.run(['find', 'capybara']);
  assert.equal(f.lines[0], `1. ${doc}:1-3`);

  // The pointer to a git doc is opened by a git show of ref:relpath.
  const t1 = Date.now() - 3600e3;
  const iso = (ms) => new Date(ms).toISOString();
  fs.mkdirSync(path.join(env.home, 'logs'));
  fs.writeFileSync(path.join(env.home, 'logs', 'pointers.jsonl'), JSON.stringify({
    time: iso(t1), session: 'sess-g', epoch: 0, kind: 'prompt', pointers: [{ path: doc, lines: '1-3', rank: 1 }],
    chars: 90, ms: 30, arm: 'on', cwd: env.base,
  }) + '\n');
  const proj = path.join(env.user, '.claude', 'projects', '-tmp-proj');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess-g.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: iso(t1 + 5000), cwd: env.base, sessionId: 'sess-g',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash',
      input: { command: `git -C ${repo} show team/main:notes/todo.md` } }] },
  }) + '\n');
  const r = env.run(['stats']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^pointers: 1 given, 1 of 1 with a transcript opened \(100%\); transcripts found for 1 of 1 sessions$/m);
});

test('verify without an index exits 1', (t) => {
  const env = setup(t);
  const r = env.run(['verify']);
  assert.equal(r.code, 1);
  assert.match(r.err, /no index/);
});

test('miss appends one line per call, with | replaced', (t) => {
  const env = setup(t, { config: false });
  const file = path.join(env.home, 'MISSES.md');
  const r = env.run(['miss', 'where | is the ranking rule?', 'notes/SPEC.md:3-5', 'grep for\nbm25']);
  assert.equal(r.code, 0, r.err);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(fs.readFileSync(file, 'utf8'), `${today} | where / is the ranking rule? | notes/SPEC.md:3-5 | grep for bm25\n`);
  fs.appendFileSync(file, 'no newline at the end');
  assert.equal(env.run(['miss', 'q2', 'a.md:1-2', 'read it']).code, 0);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[2], `${today} | q2 | a.md:1-2 | read it`);
  assert.equal(lines[3], '');
});

test('doctor runs and exits 0; --names lists weak names only', (t) => {
  const env = setup(t);
  fixtures(env);
  assert.equal(env.run(['index']).code, 0);
  const r = env.run(['doctor']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^ok {4}node \d+\.\d+\.\d+/m);
  assert.match(r.out, /^ok {4}sqlite 3\.\d+/m);
  assert.match(r.out, /^ok {4}fts5 with tokenizer porter unicode61/m);
  assert.match(r.out, /^-- {4}docs 3 \(copies 0, superseded 0\), chunks \d+/m);
  assert.match(r.out, /^-- {4}denied in the last pass: /m);
  assert.match(r.out, /^ok {4}FTS errors in the last 7 days: 0/m);
  assert.match(r.out, /skill cut: compact\.skillCutChars 20000/);
  // The test run starts no claude process (owner finding 7).
  assert.match(r.out, /^info {2}Claude Code version check skipped \(XCUE_DOCTOR_CLAUDE=off\)$/m);
  assert.match(r.lines[r.lines.length - 1], /^0 problems, \d+ warnings$/);
  assert.ok(!/\d,\d{3}/.test(r.out), 'no locale-formatted numbers');

  const n = env.run(['doctor', '--names']);
  assert.equal(n.code, 0, n.err);
  assert.match(n.out, /^weak doc names: 2 of 3 docs/m);
  assert.match(n.out, new RegExp(`${rx(native('notes/notes/todo.md'))} +generic name in a generic folder`));
  assert.match(n.out, new RegExp(`${rx(native('notes/2026-11-30.md'))} +name is only a date`));
  assert.ok(!n.out.includes(native(`notes/${SPEC}`)));
  assert.ok(!n.out.includes('sqlite'));
});

test('doctor reports config errors, missing sources and a slow secret pattern, and exits 1', (t) => {
  const env = setup(t);
  env.writeConfig({
    scopes: [],
    sources: [{ name: 'gone', kind: 'dir', root: path.join(env.base, 'nothere') }, { name: 'bad', kind: 'dir' }],
    secrets: { extra: ['(a+)+$', 'MYKEY-[A-Z0-9]{10}'] },
  });
  const r = env.run(['doctor']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^FAIL {2}config .*: 1 errors$/m);
  assert.match(r.out, /dir source needs "root"/);
  assert.match(r.out, /^warn {2}scopes: none/m);
  assert.match(r.out, /^warn {2}source "gone" \(dir\): .*nothere does not exist/m);
  assert.match(r.out, /^FAIL {2}secrets\.extra\[0\] "\(a\+\)\+\$": not linear/m);
  assert.ok(!r.out.includes('secrets.extra[1]'));
  assert.match(r.out, /^warn {2}index .*not built yet/m);
});

test('stats: an empty log, then a small one with transcripts', (t) => {
  const env = setup(t);
  const empty = env.run(['stats']);
  assert.equal(empty.code, 0, empty.err);
  assert.match(empty.out, /no pointer records in the last 7 days/);

  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const spec = env.file(SPEC);
  const todo = env.file('notes/todo.md');
  const t1 = now - 3600e3;
  const recs = [
    { time: iso(now - 30 * 86400e3), session: 'old', epoch: 0, kind: 'prompt', pointers: [{ path: spec, lines: '1-6', rank: 1 }], chars: 99, ms: 99 },
    { time: iso(t1), session: 'sess-1', epoch: 0, kind: 'prompt', forms: 3, rare: 1, pointers: [{ path: spec, lines: '1-6', rank: 1 }], chars: 80, ms: 20, arm: 'on' },
    { time: iso(t1 + 1000), session: 'sess-1', epoch: 0, kind: 'prompt', silent: 'no-rare', forms: 2, rare: 0, chars: 0, ms: 10, arm: 'on' },
    { time: iso(t1 + 2000), session: 'sess-1', epoch: 0, kind: 'notification', silent: 'kind', chars: 0, ms: 5, arm: 'on' },
    { time: iso(t1 + 3000), session: 'sess-2', epoch: 1, kind: 'prompt', pointers: [{ path: todo, lines: '1-3', rank: 1 }], chars: 60, ms: 30, arm: 'off' },
    { time: iso(t1 + 4000), session: 'sess-3', epoch: 0, kind: 'prompt', pointers: [{ path: 'notes/notes/todo.md', lines: '1-3', rank: 1 }], chars: 70, ms: 40, arm: 'off' },
  ];
  fs.mkdirSync(path.join(env.home, 'logs'));
  fs.writeFileSync(path.join(env.home, 'logs', 'pointers.jsonl'), recs.map((x) => JSON.stringify(x)).join('\n') + '\n');

  const proj = path.join(env.user, '.claude', 'projects', '-tmp-proj');
  fs.mkdirSync(proj, { recursive: true });
  const line = (o) => JSON.stringify(o);
  const use = (ms, name, input) => line({
    type: 'assistant', timestamp: iso(ms), cwd: env.base, sessionId: 'x',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu' + ms, name, input }] },
  });
  // sess-1 reads the doc after the pointer: opened.
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), [
    line({ type: 'user', timestamp: iso(t1 - 1000), cwd: env.base, message: { role: 'user', content: 'hi' } }),
    use(t1 - 500, 'Read', { file_path: spec }),
    use(t1 + 60e3, 'Read', { file_path: spec }),
  ].join('\n') + '\n');
  // sess-3 reads it (by a relative pointer) only after a compaction: not opened in that epoch.
  fs.writeFileSync(path.join(proj, 'sess-3.jsonl'), [
    line({ type: 'system', subtype: 'compact_boundary', timestamp: iso(t1 + 30e3), cwd: env.base }),
    use(t1 + 60e3, 'Bash', { command: `cat ${todo}` }),
  ].join('\n') + '\n');

  const r = env.run(['stats']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^xcue stats: last 7 days, 5 calls in 3 sessions$/m);
  // The off arm printed nothing: it did not speak and injected nothing, and only its per-arm line shows the pointers
  // it would have given (records written before wouldChars held that length in chars).
  assert.match(r.out, /^ {2}prompt +4 calls, spoke 1 \(25%\)$/m);
  assert.match(r.out, /^ {2}notification +1 calls, spoke 0 \(0%\)$/m);
  assert.match(r.out, /^ {2}ab-off +2$/m);
  assert.match(r.out, /^ {2}no-rare +1$/m);
  assert.match(r.out, /^ {2}kind +1$/m);
  assert.match(r.out, /^characters per epoch: 3 epochs, p50 0, max 80$/m);
  assert.match(r.out, /^pointers: 1 given, 1 of 1 with a transcript opened \(100%\); transcripts found for 1 of 1 sessions$/m);
  assert.match(r.out, /^latency ms: p50 20, p95 40 \(5 calls\)$/m);
  assert.match(r.out, /^ {2}on +3 calls, spoke 1, 80 chars, 1 pointers, 1 of 1 with a transcript opened$/m);
  assert.match(r.out, new RegExp('^ {2}off +2 calls, spoke 0, 0 chars, 2 pointers, 0 of 1 with a transcript opened; '
    + 'would have spoken 2 times, 130 chars$', 'm'));

  const wide = env.run(['stats', '--days', '60']);
  assert.match(wide.out, /6 calls in 4 sessions/);
});

test('eval registers the question set as always denied and prints the report', (t) => {
  const env = setup(t);
  fixtures(env);
  // Written as Markdown first, so the pass indexes it; eval must drop it again.
  const qfile = env.write('QUESTIONS.md', '# zebrafinch ranking\n\nzebrafinch ranking zebrafinch\n');
  assert.equal(env.run(['index']).code, 0);
  fs.writeFileSync(qfile, JSON.stringify({ questions: [{ q: 'zebrafinch ranking', answers: [`notes/${SPEC}`] }], exact: [] }));
  const r = env.run(['eval', qfile]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.lines[0].startsWith(`xcue eval ${qfile}: 1 questions`), r.out);
  assert.match(r.out, /^recall@8: 1\/1/m);
  const sets = JSON.parse(fs.readFileSync(path.join(env.home, 'eval-sets.json'), 'utf8'));
  assert.ok(sets.includes(qfile));
  assert.ok(!env.run(['index', '--list']).lines.includes(qfile));

  const j = env.run(['eval', '--json', qfile, '--misses']);
  assert.equal(j.code, 0, j.err);
  const data = JSON.parse(j.out);
  assert.deepEqual(Object.keys(data), ['eval', 'misses']);
  assert.equal(data.eval.n, 1);

  assert.equal(env.run(['eval', path.join(env.base, 'missing.json')]).code, 1);
});
