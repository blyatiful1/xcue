'use strict';
// Regression tests for the cli area review (findings cli-1 to cli-13 and settled decisions D2, D4, D9).
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { linkDir, linkFile, native, rx, rmTree } = require('./portable');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'xcue.js');

delete process.env.XCUE_DRY;

// A temp folder holding XCUE_HOME, a notes source and a fake user home, so ~/.claude is never the real one.
function setup(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-regress-cli-'));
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

// ---- cli-1: --full with --limit-files would swap in a truncated index ----

test('cli-1: index --full --limit-files is a usage error and keeps every doc', (t) => {
  const env = setup(t);
  for (let i = 0; i < 4; i++) env.write(`NOTE-${i}.md`, `# Note ${i}\n\n${i === 3 ? 'wombat5 lives here' : 'plain words'}\n`);
  assert.match(env.run(['index']).out, /4 files, 4 indexed/);
  const r = env.run(['index', '--full', '--limit-files', '1']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.equal(r.out, '');
  assert.match(r.err, /--limit-files/);
  const f = env.run(['find', 'wombat5']);
  assert.equal(f.code, 0);
  // find shows a file pointer with this platform's separators (notes\NOTE-3.md on Windows).
  const first = new RegExp(`^1\\. ${rx(native('notes/NOTE-3.md'))}:`);
  assert.match(f.lines[0], first);
  // --changed with a limit stays a trial run that keeps unseen docs.
  const limited = env.run(['index', '--limit-files', '1']);
  assert.equal(limited.code, 0, limited.err);
  assert.match(env.run(['find', 'wombat5']).lines[0], first);
});

// ---- cli-9: a bare command name must not be looked up in the current folder on Windows ----

test('cli-9: the CLI turns off the current-folder lookup of bare command names for its children', () => {
  const env = { ...process.env };
  delete env.NoDefaultCurrentDirectoryInExePath;
  const r = spawnSync(process.execPath, ['--no-warnings', '-e',
    `require(${JSON.stringify(CLI)}); process.stdout.write(String(process.env.NoDefaultCurrentDirectoryInExePath));`], {
    env, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '1');
});

// ---- cli-5: verify must not pass when it could not read what it should check ----

test('cli-5: verify exits 1 when an indexed doc cannot be read, and names a failed git read by its cause', (t) => {
  const env = setup(t);
  env.write('NOTES-A.md', '# A\n\nalpha words\n');
  const repo = path.join(env.base, 'repo');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(repo, 'docs', 'RELEASE.md'), '# Release\n\nbeta words\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  env.writeConfig({ sources: [...env.raw.sources, { name: 'app', kind: 'git', repo, ref: 'main' }] });
  assert.equal(env.run(['index']).code, 0);
  assert.equal(env.run(['verify']).code, 0);

  // The repo moves away: its docs are kept by the next pass, so they are not "gone".
  fs.renameSync(repo, repo + '-moved');
  const g = env.run(['verify']);
  assert.equal(g.code, 1, g.out);
  assert.ok(!/RELEASE\.md: gone/.test(g.out), g.out);
  assert.match(g.out, /^not checked {2}.*RELEASE\.md: git source unreadable/m);
  assert.match(g.lines[g.lines.length - 1], /0 findings; 1 docs could not be read$/);
  fs.renameSync(repo + '-moved', repo);

  // A file replaced by a folder cannot be read: not a pass.
  const a = env.file('NOTES-A.md');
  fs.unlinkSync(a);
  fs.mkdirSync(a);
  const d = env.run(['verify']);
  assert.equal(d.code, 1, d.out);
  assert.match(d.out, new RegExp(`^not checked {2}${rx(native('notes/NOTES-A.md'))}: `, 'm'));
  fs.rmdirSync(a);

  // A file that is simply gone is still not a failure: nothing of it is left on disk to check.
  const gone = env.run(['verify']);
  assert.equal(gone.code, 0, gone.out);
  assert.match(gone.out, new RegExp(`not checked {2}${rx(native('notes/NOTES-A.md'))}: gone`));
});

// ---- cli-12: a failing background pass must leave a line in xcue.log ----

test('cli-12: a pass that fails writes one line to xcue.log, also with --quiet', (t) => {
  const env = setup(t);
  env.write('NOTES-A.md', '# A\n\nalpha\n');
  assert.equal(env.run(['index']).code, 0);
  const db = path.join(env.home, 'index', 'xcue.db');
  for (const s of ['-wal', '-shm']) fs.rmSync(db + s, { force: true });
  fs.writeFileSync(db, Buffer.alloc(4096, 7));
  const r = env.run(['index', '--changed', '--quiet']);
  assert.equal(r.code, 1);
  const logFile = path.join(env.home, 'logs', 'xcue.log');
  assert.ok(fs.existsSync(logFile), 'xcue.log written');
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\S+Z index .*not a database/);
  const d = env.run(['doctor']);
  assert.match(d.out, /^warn {2}other errors in the last 7 days: index 1/m);
});

// ---- cli-10: doctor always ends with the summary line ----

test('cli-10: doctor with a config that does not parse still checks the logs and prints the summary', (t) => {
  const env = setup(t);
  fs.writeFileSync(path.join(env.home, 'config.json'), '{');
  const r = env.run(['doctor']);
  assert.equal(r.code, 1);
  assert.match(r.out, /^FAIL {2}config /m);
  assert.match(r.out, /FTS errors in the last 7 days: 0/);
  assert.match(r.lines[r.lines.length - 1], /^\d+ problems, \d+ warnings$/);
  fs.rmSync(path.join(env.home, 'config.json'));
  const m = env.run(['doctor']);
  assert.equal(m.code, 1);
  assert.match(m.out, /^FAIL {2}config .*missing; run xcue init/m);
  assert.match(m.lines[m.lines.length - 1], /^\d+ problems, \d+ warnings$/);
});

// ---- cli-6: --names uses the DESIGN list, and only real dates count as dates ----

test('cli-6: weak names follow the section 3 list; a number that is no date is not "only a date"', () => {
  const { weakName, isDateOnly } = require('../scripts/xcue.js');
  assert.equal(weakName('README.md', 'docs'), null);
  assert.equal(weakName('logs.md', 'notes'), null);
  assert.equal(weakName('note.md', 'tmp'), null);
  assert.equal(weakName('100200.md', 'x'), null);
  assert.equal(weakName('123456.md', 'x'), null);
  assert.equal(isDateOnly('100200'), false);
  assert.equal(isDateOnly('2026-13-01'), false);
  assert.equal(isDateOnly('2026-11-31x'), false);
  for (const d of ['2026-11-30', '20261130', '2026_11', '2026-11-30 14-05', '30 Nov 2026', 'nov-30', 'November 30, 2026']) {
    assert.equal(isDateOnly(d), true, d);
  }
  assert.equal(weakName('todo.md', 'notes'), 'generic name in a generic folder');
  assert.equal(weakName('readme.md', 'misc'), 'generic name in a generic folder');
  assert.equal(weakName('untitled-2.md', 'scratch'), 'generic name in a generic folder');
  assert.equal(weakName('notes.md', '2026-11-30'), 'generic name in a generic folder');
  assert.equal(weakName('2026-11-30.md', 'x'), 'name is only a date');
});

// ---- cli-13: doctor lists the matches of each rule, a rule that matches nothing included ----

test('cli-13: doctor lists each record and header rule with its matches, and warns on a record rule that matched nothing', (t) => {
  const env = setup(t);
  env.write('JOURNAL.md', '# Journal\n\n## 2026\n\n30 Nov 2026: did a thing\n');
  env.write('HISTORY.md', '# History\n\n## 2026\n\n1 Dec 2026: did another\n');
  const tools = path.join(env.base, 'tools');
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, 'deploy.sh'), '#!/bin/sh\n# Deploy the site with rsync.\necho hi\n');
  env.writeConfig({
    records: [
      { type: 'log', match: 'JOURNAL.md' },
      { type: 'log', match: 'HISTORY.md' },
      { type: 'log', match: 'TYPO-NAME.md' },
    ],
    sources: [...env.raw.sources, { name: 'tools', kind: 'dir', root: tools, headers: ['*.sh', '*.ps1'] }],
  });
  assert.equal(env.run(['index']).code, 0);
  const r = env.run(['doctor']);
  assert.match(r.out, /^-- {4}log rule records\[0\] "JOURNAL\.md": 1 files$/m);
  assert.match(r.out, /^-- {4}log rule records\[1\] "HISTORY\.md": 1 files$/m);
  assert.match(r.out, /^warn {2}log rule records\[2\] "TYPO-NAME\.md": no file matched$/m);
  assert.match(r.out, /^-- {4}header rule source "tools" "\*\.sh": 1 files$/m);
  assert.match(r.out, /^-- {4}header rule source "tools" "\*\.ps1": no file matched$/m);
  assert.ok(r.out.includes(`        ${native('notes/JOURNAL.md')}\n`), r.out);
  assert.ok(r.out.includes(`        ${native('tools/deploy.sh')}\n`), r.out);
});

// ---- cli-7: front matter must be plain YAML ----

test('cli-7: skill front matter values that start with a YAML indicator are quoted', () => {
  for (const name of ['find', 'index', 'doctor']) {
    // Line ends set here, not taken from the checkout: git on Windows may check the file out with CRLF (finding 6).
    const text = fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(m, `${name}: front matter`);
    for (const line of m[1].split('\n')) {
      const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
      assert.ok(kv, `${name}: "${line}" is a key: value line`);
      const v = kv[2];
      // A plain scalar may not start with an indicator, and may not hold ": " or " #".
      if (/^[[\]{}&*!|>%@`,#?:-]/.test(v) || / #|: /.test(v)) {
        assert.match(v, /^"(?:[^"\\]|\\.)*"$/, `${name}: ${kv[1]} must be quoted`);
      }
    }
  }
});

// ---- cli-8: the config reference says includeDirs needs recursive ----

test('cli-8: docs/CONFIG.md says includeDirs works only with recursive: true', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'docs', 'CONFIG.md'), 'utf8');
  const at = readme.indexOf('`includeDirs`');
  assert.ok(at > 0);
  assert.match(readme.slice(at, at + 200), /`recursive: true`/);
});

// ---- D2: config warnings are doctor warnings ----

test('D2: doctor prints each config warning as a warn line, never FAIL', (t) => {
  const env = setup(t);
  env.writeConfig({ sources: [{ name: 'notes', kind: 'dir', root: env.notes, includeDirs: ['keep'] }] });
  const r = env.run(['doctor']);
  assert.match(r.out, /^warn {2}source "notes": includeDirs has no effect without "recursive": true$/m);
  assert.ok(!/^FAIL .*includeDirs/m.test(r.out));
  assert.match(r.out, /^ok {4}config /m);
});

// ---- D4: a source root that is a link is named with its target ----

// A real folder holding NOTES-X.md, for the D4 links to point at.
function linkTarget(env) {
  const real = path.join(env.base, 'real-notes');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'NOTES-X.md'), '# X\n\nx\n');
  return real;
}

// The folder link is a junction on Windows (no privilege needed there) and a plain symlink elsewhere; the file link
// is a test of its own, so a machine that cannot make one skips only that (owner finding 6).
test('D4: doctor warns about a dir root that is a symlink or junction, with its target', (t) => {
  const env = setup(t);
  const real = linkTarget(env);
  const link = path.join(env.base, 'linked-notes');
  linkDir(real, link);
  env.writeConfig({
    sources: [
      { name: 'linked', kind: 'dir', root: link, recursive: true },
      { name: 'notes', kind: 'dir', root: env.notes, recursive: true },
    ],
  });
  const r = env.run(['doctor']);
  const dirLine = r.lines.find((l) => l.includes('source "linked"'));
  assert.ok(dirLine, r.out);
  assert.match(dirLine, /^warn {2}/);
  assert.ok(dirLine.includes(link) && dirLine.includes(real), dirLine);
  assert.match(dirLine, /not followed.*configure the target path instead/);
  assert.match(r.out, /^ok {4}source "notes" \(dir\): /m);

  // A dangling link still gets its own line, and doctor does not throw.
  fs.rmSync(real, { recursive: true });
  const d = env.run(['doctor']);
  assert.match(d.out, /^warn {2}source "linked" \(dir\): .*symlink/m);
  assert.match(d.lines[d.lines.length - 1], /^\d+ problems, \d+ warnings$/);
});

test('D4: doctor warns about a file source that is a symlink, with its target', (t) => {
  const env = setup(t);
  const real = linkTarget(env);
  const fileLink = path.join(env.base, 'CLAUDE-LINK.md');
  if (!linkFile(t, path.join(real, 'NOTES-X.md'), fileLink)) return;
  env.writeConfig({
    sources: [
      { name: 'one', kind: 'file', path: fileLink },
      { name: 'notes', kind: 'dir', root: env.notes, recursive: true },
    ],
  });
  const r = env.run(['doctor']);
  const fileLine = r.lines.find((l) => l.includes('source "one"'));
  assert.ok(fileLine, r.out);
  assert.match(fileLine, /^warn {2}/);
  assert.ok(fileLine.includes(fileLink) && fileLine.includes(path.join(real, 'NOTES-X.md')), fileLine);
  assert.match(fileLine, /not followed.*configure the target path instead/);
  assert.match(r.out, /^ok {4}source "notes" \(dir\): /m);
});

// ---- eval (cli-2, cli-3, cli-11, D9) ----

const config = require('../scripts/lib/config');
const indexer = require('../scripts/lib/indexer');
const evl = require('../scripts/lib/eval');

function evalSetup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-regress-eval-'));
  const home = path.join(base, 'home');
  const notes = path.join(base, 'notes');
  const work = path.join(base, 'work');
  for (const d of [home, notes, work]) fs.mkdirSync(d);
  const before = process.env.XCUE_HOME;
  process.env.XCUE_HOME = home;
  const e = { base, home, notes, work };
  e.raw = {
    indexDir: path.join(home, 'index'),
    scopes: [path.join(base, 'scoped')],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }],
  };
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(e.raw));
  e.cfg = config.load();
  e.write = (rel, text) => {
    const f = path.join(notes, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  e.workFile = (name, text) => {
    const f = path.join(work, name);
    fs.writeFileSync(f, text);
    return f;
  };
  e.pass = () => {
    const r = indexer.runPass(e.cfg, { quiet: true });
    assert.deepEqual(r.errors, []);
  };
  e.write('SPEC-ENGINE.md', '# Engine\n\nintro\n\n## Ranking\n\nthe engine ranks with okapi weighting\nmore lines\n');
  e.write('other.md', '# Other\n\nnarwhal facts only\n');
  e.write('notes/OTHER.md', '# Other notes\n\ncapybara facts\n');
  e.pass();
  t.after(() => {
    if (before === undefined) delete process.env.XCUE_HOME;
    else process.env.XCUE_HOME = before;
    rmTree(base);
  });
  return e;
}

const jl = (o) => JSON.stringify(o);

function userRow(content, cwd, extra = {}) {
  return jl({ type: 'user', sessionId: 's1', cwd, message: { role: 'user', content }, ...extra });
}

test('cli-2: bash-mode rows are not typed prompts', (t) => {
  const e = evalSetup(t);
  const cwd = e.raw.scopes[0];
  const file = e.workFile('bash.jsonl', [
    userRow('<bash-input>cat notes/OTHER.md capybara</bash-input>', cwd),
    userRow('<bash-stdout>capybara facts okapi</bash-stdout><bash-stderr></bash-stderr>', cwd),
    userRow('<bash-stderr>okapi: not found</bash-stderr>', cwd),
    userRow('tell me about okapi weighting', cwd),
  ].join('\n') + '\n');
  const rep = evl.runPrompts(e.cfg, file, { hookSample: 0 });
  assert.equal(rep.prompts, 1);
  assert.equal(rep.byKind.prompt.prompts, 1);
  assert.equal(rep.byKind.prompt.spoke, 1);
  assert.deepEqual(rep.silent, {});
  assert.equal(evl.typedText('<bash-input>ls</bash-input>'), null);
  assert.equal(evl.typedText('<bash-stdout>x</bash-stdout><bash-stderr></bash-stderr>'), null);
});

test('cli-3: prompts delivered mid-turn as queued_command attachments are prompts', (t) => {
  const e = evalSetup(t);
  const cwd = e.raw.scopes[0];
  const queued = (prompt, commandMode, extra = {}) => jl({
    type: 'attachment', sessionId: 's1', cwd, timestamp: '2026-12-01T10:00:00.000Z',
    attachment: { type: 'queued_command', prompt, commandMode, origin: { kind: 'human' }, ...extra },
  });
  const file = e.workFile('queued.jsonl', [
    userRow('tell me about okapi weighting', cwd),
    queued('what about narwhal facts', 'prompt'),
    queued('<task-notification>okapi done</task-notification>', 'task-notification'),
    queued('capybara intent', 'prompt', { isMeta: true }),
    queued('narwhal facts again', 'prompt', { carriedByCompaction: true }),
    jl({ type: 'attachment', sessionId: 's1', cwd, attachment: { type: 'file', filename: 'x.md', content: 'capybara' } }),
  ].join('\n') + '\n');
  const rep = evl.runPrompts(e.cfg, file, { hookSample: 0 });
  assert.equal(rep.prompts, 3);
  assert.equal(rep.byKind.prompt.prompts, 2);
  assert.equal(rep.byKind.prompt.spoke, 2);
  assert.equal(rep.byKind.notification.prompts, 1);
  const rec = evl.recordOf(JSON.parse(queued('narwhal facts', 'prompt')), 'f');
  assert.equal(rec.prompt, 'narwhal facts');
  assert.equal(rec.session, 's1');
  assert.equal(rec.cwd, cwd);
  assert.equal(evl.recordOf(JSON.parse(queued('x', 'bash')), 'f'), null);
});

test('D9: eval --prompts is silent out of scope; an unknown cwd counts as in scope', (t) => {
  const e = evalSetup(t);
  const inside = path.join(e.raw.scopes[0], 'project');
  const file = e.workFile('scope.jsonl', [
    userRow('tell me about okapi weighting', inside),
    userRow('what about narwhal facts', '/elsewhere/project'),
    userRow('<task-notification>okapi</task-notification>', '/elsewhere/project'),
    jl({ prompt: 'capybara facts please', session_id: 's2' }),
  ].join('\n') + '\n');
  const rep = evl.runPrompts(e.cfg, file, { hookSample: 0 });
  assert.equal(rep.prompts, 4);
  assert.equal(rep.byKind.prompt.prompts, 3);
  assert.equal(rep.byKind.prompt.spoke, 2);
  assert.deepEqual(rep.silent, { 'out-of-scope': 1 });
  assert.deepEqual(rep.scope, { in: 1, out: 1, unknown: 1 });
  assert.equal(rep.latencyMs.n, 2);
  assert.match(evl.format(rep), /silent: out-of-scope 1/);
});

// Simulates win32 by stubbing process.platform: paths compare without letter case there.
function asWin32(fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...desc, value: 'win32' });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', desc);
  }
}

test('cli-11: on win32 eval finds and drops an indexed question set named in another letter case', (t) => {
  const e = evalSetup(t);
  // The index holds QUESTIONS.md; the user names it as questions.md (a second file here, as Linux is case-sensitive).
  e.write('QUESTIONS.md', '# okapi weighting\n\nokapi weighting okapi weighting okapi\n');
  e.pass();
  const lower = e.write('questions.md', JSON.stringify({ questions: [{ q: 'okapi weighting', answers: ['SPEC-ENGINE.md'] }] }));
  const rep = asWin32(() => evl.runEval(e.cfg, lower, {}));
  assert.equal(rep.removed, 1, JSON.stringify(rep.warnings));
  assert.ok(rep.rows[0].top.every((p) => !/QUESTIONS\.md/i.test(p)), rep.rows[0].top.join(' ; '));
  assert.equal(rep.rows[0].rank, 1);
});

test('cli-11: on win32 an excluded path in another letter case is still excluded', (t) => {
  const e = evalSetup(t);
  const store = require('../scripts/lib/store');
  const db = store.openRead(store.dbPath(e.cfg));
  try {
    const spec = path.join(e.notes, 'SPEC-ENGINE.md');
    const q = [{ id: '1', q: 'okapi weighting', answers: ['other.md'], exact: false }];
    const plain = evl.evaluate(e.cfg, db, q, { exclude: spec.toLowerCase() });
    const win = asWin32(() => evl.evaluate(e.cfg, db, q, { exclude: spec.toLowerCase() }));
    assert.ok(win.rows[0].top.every((p) => !p.includes('SPEC-ENGINE.md')), win.rows[0].top.join(' ; '));
    if (process.platform === 'win32') {
      // On Windows the stub changes nothing: the two spellings name one file, so the plain run excludes it too.
      assert.ok(plain.rows[0].top.every((p) => !p.includes('SPEC-ENGINE.md')), plain.rows[0].top.join(' ; '));
    } else {
      // Elsewhere the two paths are different files, so nothing is excluded.
      assert.ok(plain.rows[0].top.some((p) => p.includes('SPEC-ENGINE.md')));
    }
  } finally {
    db.close();
  }
});
