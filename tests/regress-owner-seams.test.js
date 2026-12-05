'use strict';
process.env.TZ = 'UTC';
// Seams between the 0.1.1 fixes for the owner's test of 0.1.0 (FINDINGS-FOR-XCUE, 2 Dec 2026), where one fix meets
// another:
//   - item 1 checks a dir or file root by its real spelling too; git sources and the compaction keeper (item 11) must
//     do the same, or a link in a parent folder reaches session data there;
//   - the keeper must deny what the indexer always denies, the eval question sets included;
//   - doctor prints the new lines (projects note, index lock, version-check info) in one fixed order.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const config = require('../scripts/lib/config');
const indexer = require('../scripts/lib/indexer');
const git = require('../scripts/lib/git');
const seen = require('../scripts/lib/seen');
const transcript = require('../scripts/lib/transcript');
const walk = require('../scripts/lib/walk');
const { makeDeny } = require('../scripts/lib/deny');
const { linkDir, rmTree, requireOption, TIME_FACTOR } = require('./portable');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const CLI = path.join(SCRIPTS, 'xcue.js');
const START = path.join(SCRIPTS, 'hook-session-start.js');
const PROJECT = '-home-me-app';

// XCUE_HOME, a fake user home holding Claude Code's projects folder (os.homedir() follows HOME and USERPROFILE), a
// notes folder and base/via, a folder link to the user home: base/via/.claude/projects is the projects folder under
// another spelling.
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const env = { base, home: path.join(base, 'xcue-home'), user: path.join(base, 'user'), notes: path.join(base, 'notes') };
  for (const d of [env.home, env.user, env.notes]) fs.mkdirSync(d);
  env.claude = path.join(env.user, '.claude');
  env.P = path.join(env.claude, 'projects', PROJECT);
  env.via = path.join(base, 'via');
  const saved = {};
  for (const k of ['XCUE_HOME', 'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'XCUE_DRY']) saved[k] = process.env[k];
  process.env.XCUE_HOME = env.home;
  process.env.HOME = env.user;
  process.env.USERPROFILE = env.user;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.XCUE_DRY;
  env.put = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  env.config = (raw) => {
    env.raw = { indexDir: path.join(env.home, 'index'), scopes: [base], ...raw };
    fs.writeFileSync(path.join(env.home, 'config.json'), JSON.stringify(env.raw, null, 2));
    env.cfg = config.load();
    return env.cfg;
  };
  env.childEnv = () => {
    const e = { ...process.env, XCUE_HOME: env.home, HOME: env.user, USERPROFILE: env.user, TZ: 'UTC', XCUE_DOCTOR_CLAUDE: 'off' };
    for (const k of ['XCUE', 'XCUE_DRY', 'XCUE_DEBUG', 'CLAUDE_CONFIG_DIR', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT']) delete e[k];
    return e;
  };
  // The memory notes and the session data beside them, as Claude Code lays them out.
  env.put(path.join(env.P, 'memory', 'MEMORY.md'), '# Memory\n\n- [Build](build.md): quetzal build\n');
  env.put(path.join(env.P, 'memory', 'build.md'), '# Build\n\nThe quetzal build runs nightly.\n');
  env.put(path.join(env.P, 's1.jsonl'), '{"type":"user","message":"quetzal transcript"}\n');
  env.put(path.join(env.P, 's1', 'tool-results', 'out.md'), 'quetzal tool result\n');
  env.put(path.join(env.P, 'notes.md'), 'quetzal file in the project folder\n');
  linkDir(env.user, env.via);
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmTree(base);
  });
  return env;
}

function gitIn(repo, args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
}

function toolRows(id, file, ms) {
  const iso = (v) => new Date(v).toISOString();
  return [
    { type: 'assistant', timestamp: iso(ms), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } },
    { type: 'user', timestamp: iso(ms + 100), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } },
  ];
}

test('seam 1+git: a git repo reached through a linked parent folder lists the memory notes, never the session data', (t) => {
  const env = setup(t);
  gitIn(env.claude, ['init', '-q']);
  gitIn(env.claude, ['add', '-A']);
  gitIn(env.claude, ['commit', '-q', '-m', 'init']);
  // The repo as configured runs through base/via; its real spelling is the user's ~/.claude.
  const repo = path.join(env.via, '.claude');
  env.config({ sources: [{ name: 'dot', kind: 'git', repo, ref: 'HEAD', include: ['*.md', '*.jsonl'] }] });
  const stats = {};
  const rels = git.gitEntries(env.cfg.sources[0], makeDeny(env.cfg), stats).map((e) => e.rel).sort();
  assert.deepEqual(rels, [`projects/${PROJECT}/memory/MEMORY.md`, `projects/${PROJECT}/memory/build.md`]);
  assert.ok(stats.denied.always >= 3, JSON.stringify(stats.denied));
  // index --list goes the same way.
  assert.deepEqual(indexer.listPass(env.cfg).files.map((f) => f.path).sort(),
    rels.map((r) => `${repo}@HEAD:${r}`).sort());
});

test('seam 1+11: the keeper checks a source root by its real spelling, as the walk does', (t) => {
  const env = setup(t);
  // A dir source at the project folder, written through base/via: its paths do not start with ~/.claude/projects.
  const root = path.join(env.via, '.claude', 'projects', PROJECT);
  env.config({ sources: [{ name: 'proj', kind: 'dir', root, recursive: true }] });
  const keep = transcript.keeper(env.cfg);
  assert.equal(keep(path.join(root, 'memory', 'build.md')), true);
  assert.equal(keep(path.join(root, 's1', 'tool-results', 'out.md')), false);
  assert.equal(keep(path.join(root, 'notes.md')), false);
  // A file source written through the link is checked by its real spelling too.
  env.config({ sources: [{ name: 'one', kind: 'file', path: path.join(root, 'notes.md') },
    { name: 'mem', kind: 'file', path: path.join(root, 'memory', 'MEMORY.md') }] });
  const keepFiles = transcript.keeper(env.cfg);
  assert.equal(keepFiles(path.join(root, 'notes.md')), false);
  assert.equal(keepFiles(path.join(root, 'memory', 'MEMORY.md')), true);
});

test('seam 1+11: the keeper keeps no path that passes through a link below the root, as the walk never does', (t) => {
  const env = setup(t);
  // One source over the whole base: base/via links to the user home (so base/via/.claude is ~/.claude under another
  // name), and a link inside memory leads to the session folder.
  linkDir(path.join(env.P, 's1'), path.join(env.P, 'memory', 'sess-link'));
  env.put(path.join(env.user, 'n.md'), '# N\n\nquetzal\n');
  env.config({ sources: [{ name: 'all', kind: 'dir', root: env.base, recursive: true, include: ['*.md', '*.jsonl'] }] });
  const viaP = path.join(env.via, '.claude', 'projects', PROJECT);
  const keep = transcript.keeper(env.cfg);
  const deny = makeDeny(env.cfg);
  const reads = {
    [path.join(env.P, 'memory', 'build.md')]: true,
    [path.join(env.user, 'n.md')]: true,
    [path.join(env.P, 'memory', 'sess-link', 'tool-results', 'out.md')]: false,
    [path.join(viaP, 's1', 'tool-results', 'out.md')]: false,
    [path.join(viaP, 's1.jsonl')]: false,
    // Allowed by name, but the walk only ever stores it under its real path.
    [path.join(viaP, 'memory', 'build.md')]: false,
    [path.join(env.via, 'n.md')]: false,
  };
  for (const [p, want] of Object.entries(reads)) {
    assert.equal(keep(p), want, p);
    // The keeper and the walk agree on every file that exists.
    assert.equal(walk.resolveFile(env.cfg, p, deny) !== null, want, p);
  }
  // A path that does not exist yet: through a linked folder it is refused, in a real folder kept.
  assert.equal(keep(path.join(viaP, 'memory', 'later.md')), false);
  assert.equal(keep(path.join(env.P, 'memory', 'sess-link', 'later.md')), false);
  assert.equal(keep(path.join(env.notes, 'later.md')), true);
  // A root that is itself a link is never walked, so nothing below it is kept.
  env.config({ sources: [{ name: 'via', kind: 'dir', root: env.via, recursive: true }] });
  assert.equal(transcript.keeper(env.cfg)(path.join(env.via, 'n.md')), false);

  // The compaction stores none of the linked paths.
  env.config({ sources: [{ name: 'all', kind: 'dir', root: env.base, recursive: true, include: ['*.md', '*.jsonl'] }] });
  fs.mkdirSync(env.cfg.indexDir, { recursive: true });
  fs.writeFileSync(path.join(env.cfg.indexDir, 'index.last'), new Date().toISOString() + '\n');
  const t0 = Date.now() - 3600 * 1000;
  const rows = Object.keys(reads).flatMap((p, i) => toolRows(`r${i}`, p, t0 + i * 1000));
  const tr = env.put(path.join(env.base, 'session.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const r = spawnSync(process.execPath, ['--no-warnings', START], {
    input: JSON.stringify({ session_id: 'sess-1', transcript_path: tr, cwd: env.base, hook_event_name: 'SessionStart', source: 'compact' }),
    env: env.childEnv(), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const st = seen.load(env.cfg.indexDir, 'sess-1');
  assert.deepEqual(Object.keys(st.touched).sort(), Object.keys(reads).filter((p) => reads[p]).sort());
});

test('seam 11: the compaction keeps no read of an eval question set, which the indexer always denies', (t) => {
  const env = setup(t);
  env.config({ sources: [{ name: 'notes', kind: 'dir', root: env.notes, recursive: true }] });
  const plain = env.put(path.join(env.notes, 'plan.md'), '# Plan\n\nquetzal\n');
  const questions = env.put(path.join(env.notes, 'evalset.md'), '# Questions\n\nwhere is the quetzal plan?\n');
  indexer.addEvalSet(env.cfg, questions);
  assert.equal(transcript.keeper(env.cfg, { always: indexer.evalSets(env.cfg) })(questions), false);
  assert.equal(transcript.keeper(env.cfg, { always: indexer.evalSets(env.cfg) })(plain), true);

  // A recent pass: the compaction starts no background pass, which would outlive the test and could hold xcue.db open
  // while the temp folder is removed (on Windows that removal then fails with EBUSY).
  fs.mkdirSync(env.cfg.indexDir, { recursive: true });
  fs.writeFileSync(path.join(env.cfg.indexDir, 'index.last'), new Date().toISOString() + '\n');
  const t0 = Date.now() - 3600 * 1000;
  const rows = [...toolRows('r1', plain, t0), ...toolRows('r2', questions, t0 + 1000)];
  const tr = env.put(path.join(env.base, 'session.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const r = spawnSync(process.execPath, ['--no-warnings', START], {
    input: JSON.stringify({ session_id: 'sess-1', transcript_path: tr, cwd: env.base, hook_event_name: 'SessionStart', source: 'compact' }),
    env: env.childEnv(), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const st = seen.load(env.cfg.indexDir, 'sess-1');
  assert.deepEqual(Object.keys(st.touched), [plain]);
  assert.ok(!fs.readFileSync(seen.fileFor(env.cfg.indexDir, 'sess-1'), 'utf8').includes('evalset'));
});

test('seam doctor: the new lines come in a fixed order, the summary last', (t) => {
  const env = setup(t);
  env.put(path.join(env.notes, 'plan.md'), '# Plan\n\nquetzal plan\n');
  env.config({
    sources: [
      { name: 'notes', kind: 'dir', root: env.notes, recursive: true },
      { name: 'projects', kind: 'dir', root: path.join(env.claude, 'projects'), recursive: true },
      { name: 'session', kind: 'dir', root: path.join(env.P, 's1'), recursive: true },
    ],
  });
  const run = (args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
    cwd: env.base, env: env.childEnv(), encoding: 'utf8', timeout: 60000,
  });
  assert.equal(run(['index', '--quiet']).status, 0);
  // Doctor times three runs of the prompt hook and warns when their median is 100 ms or more. Beside the other test
  // files of the suite a run can take a little longer (106 ms was seen), which says nothing about the hook. So doctor
  // gets three tries, and the first without the latency warning is the one checked: a hook that is slow for real
  // warns in all three and still fails here. On a CI runner (TIME_FACTOR above 1) the median can stay above 100 ms
  // in all three; there the warning is allowed, since this test is about the order of the lines.
  let r;
  for (let i = 0; i < 3; i++) {
    r = run(['doctor']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    if (!/^warn {2}hook latency, /m.test(r.stdout)) break;
  }
  const lines = r.stdout.split('\n').filter((l) => l !== '');
  const slow = TIME_FACTOR > 1 && /^warn {2}hook latency, /m.test(r.stdout);
  const at = (re) => {
    const i = lines.findIndex((l) => re.test(l));
    assert.ok(i >= 0, `${re} not in:\n${r.stdout}`);
    return i;
  };
  const order = [
    at(/^ok {4}config /),
    at(/^ok {4}source "projects" \(dir\): /),
    at(/^-- {4}source "projects" \(dir\): only the memory folders below /),
    at(/^warn {2}source "session" \(dir\): .* always denied but for the memory folders/),
    at(/^ok {4}index /),
    at(/^ok {4}index lock: free, no pass running$/),
    at(/^ok {4}FTS errors /),
    at(/^ok {4}secret patterns: \d+ built in, 0 extra$/),
    at(slow ? /^warn {2}hook latency, / : /^ok {4}hook latency, /),
    at(/^-- {4}skill cut: /),
    at(/^info {2}Claude Code version check skipped \(XCUE_DOCTOR_CLAUDE=off\)$/),
    at(slow ? /^0 problems, 2 warnings$/ : /^0 problems, 1 warnings$/),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(order[order.length - 1], lines.length - 1);
  // The memory note was indexed through the projects source; the session folder's file was not.
  assert.match(r.stdout, /denied in the last pass: always \d+/);
});

test('seam latency: a searched prompt loads neither the secret patterns, the indexer nor the eval code', (t) => {
  const env = setup(t);
  env.put(path.join(env.notes, 'plan.md'), '# Plan\n\nThe quetzal plan says ship 0.9.0.\n');
  env.config({ sources: [{ name: 'notes', kind: 'dir', root: env.notes, recursive: true }] });
  indexer.runPass(env.cfg, { quiet: true });
  // A preload that writes the xcue modules loaded by the time the hook exits.
  const spy = env.put(path.join(env.base, 'spy.js'), `'use strict';
process.on('exit', () => {
  const mods = Object.keys(require.cache).filter((f) => f.includes('scripts')).map((f) => require('path').basename(f));
  require('fs').writeFileSync(process.env.XCUE_TEST_MODS, JSON.stringify(mods));
});
`);
  const mods = path.join(env.base, 'mods.json');
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(SCRIPTS, 'hook-prompt.js')], {
    input: JSON.stringify({ session_id: 's', transcript_path: '', cwd: env.base, hook_event_name: 'UserPromptSubmit', prompt: 'what does the quetzal plan say' }),
    env: { ...env.childEnv(), XCUE_DRY: '1', XCUE_TEST_MODS: mods, NODE_OPTIONS: requireOption(spy) },
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /plan\.md:1-3/);
  const loaded = JSON.parse(fs.readFileSync(mods, 'utf8'));
  assert.ok(loaded.includes('query.js') && loaded.includes('seen.js'), loaded.join(' '));
  for (const m of ['secrets.js', 'indexer.js', 'eval.js', 'walk.js', 'transcript.js']) assert.ok(!loaded.includes(m), m);
});
