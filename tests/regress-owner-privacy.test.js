'use strict';
process.env.TZ = 'UTC';
// Regressions for the owner's test of 0.1.0 (FINDINGS-FOR-XCUE, 2 Dec 2026), privacy items:
//   1  memory notes in ~/.claude/projects/<project>/memory could never be indexed;
//   2  the secret scan missed common key shapes (secrets.test.js holds the per-pattern cases);
//   5  the default deny list lacked key stores and credential files;
//   8  find showed a doc of 1 MB or more without a freshness check, and printed live text without the secret scan.
// Key-shaped values are built at run time, so the repository never holds a string that looks like a real key.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const walk = require('../scripts/lib/walk');
const git = require('../scripts/lib/git');
const query = require('../scripts/lib/query');
const deny = require('../scripts/lib/deny');
const transcript = require('../scripts/lib/transcript');
const { linkDir, tryLinkFile, NO_FILE_LINKS, rmTree } = require('./portable');

const { makeDeny, normPath } = deny;

const CLI = path.join(__dirname, '..', 'scripts', 'xcue.js');
const PROJECT = '-home-me-app';
const r = (s, n) => s.repeat(n);
const FAKE_KEY = 'sk-' + 'ant-' + 'api03-' + r('Ab9_-', 8);

// A temp folder with XCUE_HOME, a fake user home (os.homedir() follows HOME, so ~/.claude/projects is inside it) and
// a notes folder. env.config(raw) writes the config and returns it loaded.
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const env = {
    base,
    home: path.join(base, 'xcue-home'),
    user: path.join(base, 'user'),
    notes: path.join(base, 'notes'),
  };
  for (const d of [env.home, env.user, env.notes]) fs.mkdirSync(d);
  env.claude = path.join(env.user, '.claude');
  env.R = path.join(env.claude, 'projects');
  env.P = path.join(env.R, PROJECT);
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
  env.dir = (name, root, extra = {}) => ({ name, kind: 'dir', root, recursive: true, ...extra });
  env.run = (args, o = {}) => {
    // XCUE_DOCTOR_CLAUDE=off: doctor starts no claude process in a test run (owner finding 7).
    const childEnv = {
      ...process.env, XCUE_HOME: env.home, HOME: env.user, USERPROFILE: env.user, TZ: 'UTC', XCUE_DOCTOR_CLAUDE: 'off',
    };
    for (const k of ['XCUE', 'XCUE_DRY', 'XCUE_DEBUG', 'CLAUDE_CONFIG_DIR']) delete childEnv[k];
    const res = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
      cwd: o.cwd || base, env: childEnv, encoding: 'utf8', timeout: 60000,
    });
    return { code: res.status, out: res.stdout, err: res.stderr, lines: res.stdout.split('\n').filter((l) => l !== '') };
  };
  env.listed = (cfg) => indexer.listPass(cfg || env.cfg).files.map((f) => f.path).sort();
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmTree(base);
  });
  return env;
}

// Claude Code's layout for one project: the auto-memory notes and the session data beside them.
function projectTree(env) {
  const P = env.P;
  env.put(path.join(P, 'memory', 'MEMORY.md'), '# Memory\n\n- [Build](build.md): quetzal build steps\n');
  env.put(path.join(P, 'memory', 'build.md'), '# Build\n\nThe quetzal build runs nightly.\n');
  env.put(path.join(P, 'memory', 'team', 'shared.md'), '# Team\n\nThe quetzal team rule.\n');
  env.put(path.join(P, 'memory', 'logs', '2026', '12', '2026-12-01.md'), 'quetzal log entry\n');
  env.put(path.join(P, 'memory', 'sessions', 'a.md'), 'quetzal session summary\n');
  env.put(path.join(P, 'memory', 'proposals', 'skill.md'), 'quetzal proposal\n');
  env.put(path.join(P, 'memory', '.hidden.md'), 'quetzal hidden\n');
  env.put(path.join(P, 'memory', 'copy.jsonl'), '{"quetzal":"copied transcript line"}\n');
  env.put(path.join(P, 's1.jsonl'), '{"type":"user","message":"quetzal transcript"}\n');
  env.put(path.join(P, 's1', 'subagents', 'agent-a.jsonl'), '{"message":"quetzal subagent"}\n');
  env.put(path.join(P, 's1', 'tool-results', 'out.md'), 'quetzal tool result\n');
  env.put(path.join(P, 's1', 'memory', 'MEMORY.md'), 'quetzal memory inside a session folder\n');
  env.put(path.join(P, 'notes.md'), 'quetzal file in the project folder\n');
  env.put(path.join(env.R, 'top.md'), 'quetzal file in the projects folder\n');
  env.put(path.join(env.claude, 'CLAUDE.md'), '# User\n\nquetzal user instructions\n');
}

const MEMORY_DOCS = (env) => [
  path.join(env.P, 'memory', 'MEMORY.md'),
  path.join(env.P, 'memory', 'build.md'),
  path.join(env.P, 'memory', 'team', 'shared.md'),
].sort();

function gitIn(repo, args) {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
    '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
}

// ---- item 1: memory notes ----

test('owner-1: a source at the projects folder, a project folder, its memory folder or ~/.claude indexes the memory notes only', (t) => {
  const env = setup(t);
  projectTree(env);
  const include = ['*.md', '*.jsonl', '*.txt'];
  for (const root of [env.R, env.P, path.join(env.P, 'memory')]) {
    env.config({ sources: [env.dir('mem', root, { include })] });
    assert.deepEqual(env.listed(), MEMORY_DOCS(env), root);
  }
  env.config({ sources: [env.dir('claude', env.claude, { include })] });
  assert.deepEqual(env.listed(), [...MEMORY_DOCS(env), path.join(env.claude, 'CLAUDE.md')].sort());
  // A session folder, or a memory folder inside one, is no source of memory notes.
  for (const root of [path.join(env.P, 's1'), path.join(env.P, 's1', 'memory')]) {
    env.config({ sources: [env.dir('sess', root, { include })] });
    const list = indexer.listPass(env.cfg);
    assert.deepEqual(list.files, [], root);
    assert.equal(list.denied.always, 1, root);
  }

  // Indexed and found; nothing of the session data is.
  env.config({ sources: [env.dir('mem', env.R, { include })] });
  const res = indexer.runPass(env.cfg, { quiet: true });
  assert.deepEqual(res.errors, []);
  const db = store.openRead(store.dbPath(env.cfg));
  try {
    const hits = query.search(db, env.cfg, 'quetzal', { mode: 'find' }).hits.map((h) => h.path).sort();
    assert.deepEqual(hits, MEMORY_DOCS(env));
    assert.equal(db.prepare('SELECT count(*) AS n FROM doc').get().n, 3);
  } finally {
    db.close();
  }
});

test('owner-1: post-edit, the pending drain and query-time refresh take memory notes and never session data', (t) => {
  const env = setup(t);
  projectTree(env);
  env.config({ sources: [env.dir('proj', env.P, { include: ['*.md', '*.jsonl'] })] });
  const deny = makeDeny(env.cfg, { always: indexer.evalSets(env.cfg) });
  const build = path.join(env.P, 'memory', 'build.md');
  assert.ok(walk.resolveFile(env.cfg, build, deny));
  for (const p of [
    path.join(env.P, 's1', 'tool-results', 'out.md'),
    path.join(env.P, 's1', 'memory', 'MEMORY.md'),
    path.join(env.P, 'memory', '..', 's1', 'tool-results', 'out.md'),
    path.join(env.P, 'memory', 'copy.jsonl'),
    path.join(env.P, 'memory', 'logs', '2026', '12', '2026-12-01.md'),
    path.join(env.P, 'notes.md'),
  ]) {
    assert.equal(walk.resolveFile(env.cfg, p, deny), null, p);
  }
  indexer.runPass(env.cfg, { quiet: true });
  // Post-edit (and the pending drain, which goes through the same call).
  fs.appendFileSync(build, '\nThe axolotl step comes first.\n');
  assert.equal(indexer.reindexOrPend(env.cfg, build), 'indexed');
  assert.equal(indexer.reindexOrPend(env.cfg, path.join(env.P, 's1', 'tool-results', 'out.md')), 'skipped');
  // Query-time refresh.
  fs.appendFileSync(build, '\nThe capybara step comes last.\n');
  const found = query.run(env.cfg, 'capybara quetzal');
  assert.equal(found.hits[0].path, build);
  assert.ok(found.hits.every((h) => MEMORY_DOCS(env).includes(h.path)));
  const db = store.openRead(store.dbPath(env.cfg));
  try {
    assert.equal(query.search(db, env.cfg, 'capybara', { mode: 'find' }).hits[0].path, build);
  } finally {
    db.close();
  }
});

test('owner-1: links are never followed, and a root reached through a linked parent cannot reach session data', (t) => {
  const env = setup(t);
  projectTree(env);
  const mem = path.join(env.P, 'memory');
  linkDir(path.join(env.P, 's1'), path.join(mem, 'linked'));
  // A file symlink needs a privilege on Windows; a junction does not. Without it the junction cases still run.
  if (!tryLinkFile(path.join(env.P, 's1', 'tool-results', 'out.md'), path.join(mem, 'link.md'))) {
    t.diagnostic(NO_FILE_LINKS);
  }
  env.config({ sources: [env.dir('mem', mem)] });
  assert.deepEqual(env.listed(), MEMORY_DOCS(env));

  // base/alias -> user/.claude: the walk's paths do not start with ~/.claude/projects, their real ones do.
  const alias = path.join(env.base, 'alias');
  linkDir(env.claude, alias);
  const viaAlias = path.join(alias, 'projects', PROJECT);
  env.config({ sources: [env.dir('proj', viaAlias, { include: ['*.md', '*.jsonl'] })] });
  assert.deepEqual(env.listed(), MEMORY_DOCS(env).map((p) => path.join(viaAlias, path.relative(env.P, p))).sort());
  const deny = makeDeny(env.cfg);
  assert.equal(walk.resolveFile(env.cfg, path.join(viaAlias, 's1', 'tool-results', 'out.md'), deny), null);
  assert.ok(walk.resolveFile(env.cfg, path.join(viaAlias, 'memory', 'build.md'), deny));
  // A source rooted at the session folder through the alias is denied as a whole.
  env.config({ sources: [env.dir('sess', path.join(viaAlias, 's1'), { include: ['*.md'] })] });
  assert.deepEqual(env.listed(), []);
});

test('owner-1: on Windows an 8.3 short name in an edited path is checked by its long name', (t) => {
  const env = setup(t);
  // Folders named as Windows' short names would show them; realpath.native gives the long names, as on Windows.
  const shortFile = env.put(path.join(env.claude, 'PROJEC~1', PROJECT, 's1', 'out.md'), 'quetzal\n');
  const shortSecret = env.put(path.join(env.notes, 'SECRET~1', 'plan.md'), 'quetzal\n');
  const longOf = new Map([
    [shortFile, path.join(env.claude, 'projects', PROJECT, 's1', 'out.md')],
    [shortSecret, path.join(env.notes, 'secrets', 'plan.md')],
  ]);
  env.config({ sources: [env.dir('claude', env.claude), env.dir('notes', env.notes)] });
  const deny = makeDeny(env.cfg);
  const realNative = fs.realpathSync.native;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  fs.realpathSync.native = (p, ...rest) => longOf.get(p) || realNative(p, ...rest);
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    assert.equal(walk.resolveFile(env.cfg, shortFile, deny), null);
    assert.equal(walk.resolveFile(env.cfg, shortSecret, deny), null);
    // A plain note still resolves.
    assert.ok(walk.resolveFile(env.cfg, env.put(path.join(env.notes, 'plan.md'), 'quetzal\n'), deny));
  } finally {
    fs.realpathSync.native = realNative;
    Object.defineProperty(process, 'platform', platform);
  }
});

test('owner-1: a git source holding ~/.claude lists the memory notes, not the session data', (t) => {
  const env = setup(t);
  projectTree(env);
  gitIn(env.claude, ['init', '-q']);
  gitIn(env.claude, ['add', '-A']);
  gitIn(env.claude, ['commit', '-q', '-m', 'init']);
  const src = { name: 'dot', kind: 'git', repo: env.claude, ref: 'HEAD', include: ['*.md', '*.jsonl'] };
  env.config({ sources: [src] });
  const stats = {};
  const rels = git.gitEntries(env.cfg.sources[0], makeDeny(env.cfg), stats).map((e) => e.rel).sort();
  assert.deepEqual(rels, ['CLAUDE.md', `projects/${PROJECT}/memory/MEMORY.md`, `projects/${PROJECT}/memory/build.md`,
    `projects/${PROJECT}/memory/team/shared.md`]);
  assert.ok(stats.denied.always >= 5);
});

test('owner-1: doctor warns about a source under an always-denied path and notes the memory-only projects folder', (t) => {
  const env = setup(t);
  projectTree(env);
  env.config({
    sources: [
      env.dir('mem', path.join(env.P, 'memory')),
      env.dir('proj', env.P),
      env.dir('sess', path.join(env.P, 's1')),
      env.dir('own', env.home),
      { name: 'flat', kind: 'dir', root: env.P },
    ],
  });
  const d = env.run(['doctor']);
  const line = (name) => d.lines.filter((l) => l.includes(`source "${name}"`));
  assert.equal(line('mem').length, 1);
  assert.match(line('mem')[0], /^\s*ok\b/);
  assert.equal(line('proj').length, 2, d.out);
  assert.match(line('proj')[0], /^\s*ok\b/);
  assert.ok(line('proj')[1].includes(`only the memory folders below ${env.R} are indexed`), line('proj')[1]);
  assert.match(line('sess')[0], /^\s*warn\b/);
  assert.ok(line('sess')[0].includes(`is under ${env.R}, which is always denied but for the memory folders`), line('sess')[0]);
  assert.match(line('own')[0], /^\s*warn\b/);
  assert.ok(line('own')[0].includes(`is under ${env.home}, which is always denied, so nothing there is indexed`));
  // A project folder without recursion reads nothing: every file directly in it is denied. One warn line, no ok line.
  assert.equal(line('flat').length, 1, d.out);
  assert.match(line('flat')[0], /^\s*warn\b.*the source is not recursive, so it reads nothing/);

  // index --list prints the memory notes and counts the rest as denied.
  env.config({ sources: [env.dir('proj', env.P, { include: ['*.md', '*.jsonl'] })] });
  const l = env.run(['index', '--list']);
  assert.equal(l.code, 0, l.err);
  for (const p of MEMORY_DOCS(env)) assert.ok(l.lines.includes(p), p);
  assert.ok(l.lines.includes('3 files would be read (proj 3)'), l.out);
  assert.ok(!l.out.includes(path.join(env.P, 's1')), l.out);
});

// A run of the SessionStart hook in Claude Code's environment, which has CLAUDE_CONFIG_DIR=cfgDir (none when null).
function startHook(env, cfgDir, extra = {}) {
  const childEnv = { ...process.env, XCUE_HOME: env.home, HOME: env.user, USERPROFILE: env.user, TZ: 'UTC', ...extra };
  for (const k of ['XCUE', 'XCUE_DEBUG', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT']) delete childEnv[k];
  if (!extra.XCUE_DRY) delete childEnv.XCUE_DRY;
  if (cfgDir) childEnv.CLAUDE_CONFIG_DIR = cfgDir; else delete childEnv.CLAUDE_CONFIG_DIR;
  // A recent pass, so the hook starts no background pass that would outlive the test.
  fs.mkdirSync(env.cfg.indexDir, { recursive: true });
  fs.writeFileSync(path.join(env.cfg.indexDir, 'index.last'), new Date().toISOString() + '\n');
  const tr = path.join(cfgDir || env.claude, 'projects', '-w', 'sess-1.jsonl');
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(__dirname, '..', 'scripts', 'hook-session-start.js')], {
    input: JSON.stringify({ session_id: 'sess-1', transcript_path: tr, cwd: env.base, source: 'startup' }),
    cwd: env.base, env: childEnv, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r;
}

test('owner-1: Claude Code\'s projects folder stays denied in a run without its CLAUDE_CONFIG_DIR (a scheduled run)', (t) => {
  const env = setup(t);
  // Claude Code runs with CLAUDE_CONFIG_DIR=<base>/ccd/cfg; one source covers <base>/ccd.
  const ccd = path.join(env.base, 'ccd');
  const cfgDir = path.join(ccd, 'cfg');
  const P = path.join(cfgDir, 'projects', '-w');
  const note = env.put(path.join(P, 'memory', 'MEMORY.md'), '# Memory\n\nquetzal note\n');
  env.put(path.join(P, 's1.jsonl'), '{"type":"user","message":"quetzal transcript"}\n');
  env.put(path.join(P, 's1', 'tool-results', 't.md'), 'quetzal tool result\n');
  const plan = env.put(path.join(ccd, 'plan.md'), '# Plan\n\nquetzal plan\n');
  env.config({ sources: [env.dir('all', ccd, { include: ['*.md', '*.jsonl'] })] });
  const recorded = () => deny.recordedProjects(env.home);

  // Before any session started, a run without the variable cannot know the folder (the docs say to set it).
  assert.ok(env.listed().includes(path.join(P, 's1.jsonl')));
  // A session start records the folder from Claude Code's own environment, so a run without the variable (this
  // process has none) keeps the session data out, in every path rule.
  startHook(env, cfgDir);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, undefined);
  assert.deepEqual(env.listed(), [note, plan].sort());
  assert.deepEqual(recorded(), [path.join(cfgDir, 'projects')]);
  const file = path.join(env.home, deny.PROJECTS_FILE);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('quetzal'));
  const l = env.run(['index', '--list']);
  assert.equal(l.code, 0, l.err);
  assert.ok(l.lines.includes('2 files would be read (all 2)'), l.out);
  assert.equal(transcript.keeper(env.cfg)(path.join(P, 's1', 'tool-results', 't.md')), false);
  assert.equal(transcript.keeper(env.cfg)(note), true);
  // Doctor names the projects folder the source holds and says the recorded one is not this environment's; an info
  // line is no warning.
  const d = env.run(['doctor']);
  const projLine = d.lines.find((x) => /source "all" \(dir\): only the memory folders below/.test(x));
  assert.ok(projLine && projLine.includes(path.join(cfgDir, 'projects')), d.out);
  const info = d.lines.filter((x) => /recorded by the hooks/.test(x));
  assert.equal(info.length, 1, d.out);
  assert.match(info[0], /^info {2}Claude Code's projects folder .* is not this environment's \(CLAUDE_CONFIG_DIR is not set\)/);
  assert.ok(info[0].includes(path.join(cfgDir, 'projects')), info[0]);
  // With the variable set as Claude Code has it, there is nothing to say.
  const withVar = spawnSync(process.execPath, ['--no-warnings', CLI, 'doctor'], {
    cwd: env.base, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, XCUE_HOME: env.home, HOME: env.user, USERPROFILE: env.user, XCUE_DOCTOR_CLAUDE: 'off',
      CLAUDE_CONFIG_DIR: cfgDir },
  });
  assert.match(withVar.stdout, /only the memory folders below/);
  assert.doesNotMatch(withVar.stdout, /recorded by the hooks/);

  // A later session start with the same folder writes nothing; under XCUE_DRY nothing is recorded.
  const old = Date.now() - 60000;
  fs.utimesSync(file, old / 1000, old / 1000);
  const mtime = fs.statSync(file).mtimeMs;
  startHook(env, cfgDir);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  startHook(env, path.join(env.base, 'other-cfg'), { XCUE_DRY: '1' });
  assert.deepEqual(recorded(), [path.join(cfgDir, 'projects')]);
  // Another config dir is added; a session without the variable adds ~/.claude/projects.
  startHook(env, path.join(env.base, 'other-cfg'));
  startHook(env, null);
  assert.deepEqual(recorded(), [path.join(cfgDir, 'projects'), path.join(env.base, 'other-cfg', 'projects'), env.R]);
});

test('owner-1: doctor names every projects folder a source holds, $CLAUDE_CONFIG_DIR\'s first', (t) => {
  const env = setup(t);
  const cfgDir = path.join(env.user, 'cfg');
  env.put(path.join(cfgDir, 'projects', '-w', 'memory', 'MEMORY.md'), '# M\n\nquetzal\n');
  projectTree(env);
  env.config({ sources: [env.dir('user', env.user)] });
  process.env.CLAUDE_CONFIG_DIR = cfgDir;
  assert.deepEqual(makeDeny(env.cfg).projectsLevel(env.user),
    [{ path: path.join(cfgDir, 'projects'), inside: false }, { path: env.R, inside: false }]);
  const d = spawnSync(process.execPath, ['--no-warnings', CLI, 'doctor'], {
    cwd: env.base, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, XCUE_HOME: env.home, HOME: env.user, USERPROFILE: env.user, XCUE_DOCTOR_CLAUDE: 'off' },
  });
  assert.ok(d.stdout.includes(`only the memory folders below ${path.join(cfgDir, 'projects')} and ${env.R} are indexed`),
    d.stdout);
});

test('owner-1: the projects folder spelled through the drive\'s admin share (\\\\localhost\\c$) is denied too', (t) => {
  setup(t);
  // os.homedir() follows HOME, so this is a Windows home on any platform.
  process.env.HOME = 'C:\\Users\\Me';
  process.env.USERPROFILE = 'C:\\Users\\Me';
  const d = makeDeny({ deny: {} });
  const tail = '\\Users\\Me\\.claude\\projects\\C--app';
  for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', os.hostname(), '?\\UNC\\localhost', '.\\UNC\\127.0.0.1']) {
    for (const share of ['c$', 'C$']) {
      const p = `\\\\${host}\\${share}${tail}`;
      assert.equal(d.check(`${p}\\s1.jsonl`, '', false), 'always', p);
      assert.equal(d.check(`${p}\\s1\\tool-results\\out.md`, '', false), 'always', p);
      assert.equal(d.check(`${p}\\memory\\MEMORY.md`, '', false), null, p);
    }
  }
  assert.equal(normPath('\\\\localhost\\c$'), 'c:');
  assert.equal(normPath('\\\\localhost\\c$\\Users\\Me\\..\\Me\\.claude'), 'c:/users/me/.claude');
  // Another computer's share, or a share that is not a drive's, is another folder.
  assert.equal(d.check(`\\\\fileserver\\c$${tail}\\s1.jsonl`, '', false), null);
  assert.equal(d.check('\\\\localhost\\Users\\Me\\.claude\\projects\\C--app\\s1.jsonl', '', false), null);
});

// ---- item 5: the default deny list ----

test('owner-5: key stores, credential files and sealed notes are denied by default; useDefaults false lifts it', (t) => {
  const env = setup(t);
  const names = ['sealed-bid.md', 'id_rsa', 'id_rsa.pub', 'id_ed25519', 'id_ecdsa', 'id_dsa', '.dev.vars', '.netrc',
    '.pgpass', '.pypirc', 'vault.kdbx', 'cert.p12', 'cert.pfx', 'putty.ppk', 'store.jks', 'app.keystore',
    'sealed/plan.md'];
  for (const n of names) env.put(path.join(env.notes, ...n.split('/')), 'zebu\n');
  env.put(path.join(env.notes, 'plan.md'), 'zebu\n');
  env.config({ sources: [env.dir('notes', env.notes, { include: ['*'] })] });
  assert.deepEqual(env.listed(), [path.join(env.notes, 'plan.md')]);
  // allow beats prefixes only, never a name rule.
  env.config({ sources: [env.dir('notes', env.notes, { include: ['*'] })], deny: { allow: [env.notes] } });
  assert.deepEqual(env.listed(), [path.join(env.notes, 'plan.md')]);
  env.config({ sources: [env.dir('notes', env.notes, { include: ['*.md'] })], deny: { useDefaults: false } });
  assert.deepEqual(env.listed(), ['plan.md', 'sealed-bid.md', 'sealed/plan.md'].map((n) => path.join(env.notes, n)).sort());
});

// ---- item 8: find's freshness and live text ----

test('owner-8: a doc of 1 MB or more with a key appended by a plain write never shows the key in find', (t) => {
  const env = setup(t);
  env.config({ sources: [env.dir('notes', env.notes)] });
  const big = path.join(env.notes, 'big.md');
  const filler = Array.from({ length: 30000 }, (_, i) => `line ${i} filler words about gardening`).join('\n');
  env.put(big, '# Big\n\n## Keys\n\nthe pangolin key is below\n\n' + filler + '\n');
  assert.ok(fs.statSync(big).size >= 1024 * 1024);
  assert.equal(env.run(['index']).code, 0);
  fs.writeFileSync(big, fs.readFileSync(big, 'utf8').replace('the pangolin key is below', 'the pangolin key is ' + FAKE_KEY));
  for (const args of [['find', 'pangolin'], ['find', '--json', 'pangolin']]) {
    const f = env.run(args);
    assert.equal(f.code, 0, f.err);
    assert.ok(!f.out.includes(FAKE_KEY), args.join(' '));
    assert.ok(!f.out.includes('api03'), args.join(' '));
  }
  // find reindexed the doc: the chunk with the key was dropped and recorded by pattern name.
  const db = store.openRead(store.dbPath(env.cfg));
  try {
    const rows = db.prepare('SELECT pattern FROM secret_hit').all();
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((x) => x.pattern === 'anthropic-key'));
  } finally {
    db.close();
  }
});

// A write that keeps the size and the modified time looks unchanged to the freshness check; the live text must still
// be scanned before find prints it.
function sameStatWrite(file, from, to) {
  const st = fs.statSync(file);
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(from.length, to.length);
  fs.writeFileSync(file, text.replace(from, to));
  fs.utimesSync(file, st.atime, st.mtime);
}

test('owner-8: live text with a secret is withheld in find and find --json; the hit stays listed', (t) => {
  const env = setup(t);
  env.config({ sources: [env.dir('notes', env.notes)], secrets: { extra: ['INTERNAL-[0-9]{6}'] } });
  const placeholder = r('x', FAKE_KEY.length);
  const doc = env.put(path.join(env.notes, 'keys.md'), '# Keys\n\nthe ocelot key is ' + placeholder + '\nmail bob@example.com\n');
  const ticket = env.put(path.join(env.notes, 'ticket.md'), '# Ticket\n\nthe ocelot ticket is TICKET-00000000\n');
  const plain = env.put(path.join(env.notes, 'plain.md'), '# Plain\n\nthe ocelot notes for bob@example.com\n');
  assert.equal(env.run(['index']).code, 0);
  sameStatWrite(doc, placeholder, FAKE_KEY);
  sameStatWrite(ticket, 'TICKET-00000000', 'INTERNAL-123456');

  const f = env.run(['find', 'ocelot']);
  assert.equal(f.code, 0, f.err);
  assert.ok(!f.out.includes(FAKE_KEY) && !f.out.includes('INTERNAL-123456'), f.out);
  assert.ok(!f.out.includes('bob@example.com'), f.out);
  const at = (file) => f.lines.findIndex((l) => l.includes(path.relative(env.base, file)));
  for (const file of [doc, ticket]) {
    const i = at(file);
    assert.ok(i >= 0, `${file} is listed`);
    assert.match(f.lines[i + 2], /^ {3}\[snippet withheld: secret in lines \d+-\d+\]$/);
  }
  assert.ok(f.lines[at(plain) + 2].includes('[email]'));

  const j = JSON.parse(env.run(['find', '--json', 'ocelot']).out);
  const hit = j.hits.find((h) => h.path === doc);
  assert.equal(hit.snippet, `[snippet withheld: secret in lines ${hit.start}-${hit.end}]`);
  assert.ok(!JSON.stringify(j).includes(FAKE_KEY));
});

test('owner-8: a heading trail, a private-key body and a moved git ref are scanned too', (t) => {
  const env = setup(t);
  env.config({ sources: [env.dir('notes', env.notes)] });
  // The heading line is outside the hit's range: only the trail shows it.
  const head = env.put(path.join(env.notes, 'head.md'), '# Setup ' + FAKE_KEY + '\n\nthe ocelot text\n');
  const s = query.snippet({ kind: 'file', path: head, start: 3, end: 3 }, ['ocelot'], env.cfg);
  assert.equal(s.heading, '[heading withheld: secret]');
  assert.equal(s.snippet, 'the ocelot text');

  // A range inside a private-key block holds base64 only, which no pattern matches line by line.
  const body = Array.from({ length: 6 }, (_, i) => r(String.fromCharCode(65 + i) + 'b9+', 16)).join('\n');
  const pem = env.put(path.join(env.notes, 'pem.md'),
    '# Key\n\n' + '-----' + 'BEGIN PRIVATE' + ' KEY-----\n' + body + '\n-----' + 'END PRIVATE' + ' KEY-----\n');
  const k = query.snippet({ kind: 'file', path: pem, start: 5, end: 6 }, [], env.cfg);
  assert.equal(k.snippet, '[snippet withheld: secret in lines 5-6]');

  // A git doc is read at its ref, which may have moved since the index read it.
  const repo = path.join(env.base, 'repo');
  fs.mkdirSync(repo);
  gitIn(repo, ['init', '-q']);
  const placeholder = r('x', FAKE_KEY.length);
  fs.writeFileSync(path.join(repo, 'RUN.md'), '# Run\n\nrun the iguana script with ' + placeholder + '\n');
  gitIn(repo, ['add', '.']);
  gitIn(repo, ['commit', '-q', '-m', 'one']);
  env.config({ sources: [{ name: 'app', kind: 'git', repo, ref: 'HEAD' }] });
  indexer.runPass(env.cfg, { quiet: true });
  fs.writeFileSync(path.join(repo, 'RUN.md'), '# Run\n\nrun the iguana script with ' + FAKE_KEY + '\n');
  gitIn(repo, ['commit', '-q', '-am', 'two']);
  const f = env.run(['find', 'iguana']);
  assert.equal(f.code, 0, f.err);
  assert.ok(!f.out.includes(FAKE_KEY), f.out);
  assert.match(f.out, /RUN\.md:\d+-\d+\n {3}Run\n {3}\[snippet withheld: secret in lines \d+-\d+\]/);
});

test('owner-8: find checks the freshness of every hit it shows, also those a refresh moved up', (t) => {
  const env = setup(t);
  env.config({ sources: [env.dir('notes', env.notes)] });
  const a = env.put(path.join(env.notes, 'a.md'), '# A\n\nwalrus walrus walrus walrus\n');
  const b = env.put(path.join(env.notes, 'b.md'), '# B\n\nwalrus walrus walrus and more\n');
  const c = env.put(path.join(env.notes, 'c.md'), '# C\n\nwalrus with a lot of other words in this line\n');
  indexer.runPass(env.cfg, { quiet: true });
  const db = store.openRead(store.dbPath(env.cfg));
  try {
    assert.deepEqual(query.search(db, env.cfg, 'walrus', { mode: 'find' }).hits.map((h) => h.path), [a, b, c]);
  } finally {
    db.close();
  }
  // a and b no longer hold the word; with k = 1 the first refresh moves b up, which must be checked in turn.
  fs.writeFileSync(a, '# A\n\nnothing here now\n');
  fs.writeFileSync(b, '# B\n\nnothing here either\n');
  const res = query.run(env.cfg, 'walrus', { k: 1 });
  assert.deepEqual(res.hits.map((h) => h.path), [c]);
});
