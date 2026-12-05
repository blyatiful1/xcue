#!/usr/bin/env node
'use strict';
// xcue command line (section 7): init, index, find, doctor, verify, stats, miss, eval.
// Exit codes: 0 success, 1 findings (verify) or errors, 2 usage errors.

// node:sqlite prints an ExperimentalWarning on Node 22, and a shebang cannot pass --no-warnings on every platform.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  if (/SQLite is an experimental feature/.test(String((warning && warning.message) || warning))) return undefined;
  return emitWarning.call(process, warning, ...rest);
};

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const config = require('./lib/config');

// On Windows a bare command name ("git", "claude") is looked up in the current folder before PATH, so a git.exe in
// the project folder would run. This variable turns that lookup off for this process and its children; Claude Code
// sets it for the processes it starts, and the CLI sets it when run by hand.
if (!('NoDefaultCurrentDirectoryInExePath' in process.env)) process.env.NoDefaultCurrentDirectoryInExePath = '1';

const NOTE = 'Hits are pointers, not facts: open the file at the lines shown before anything rests on them.';
// 22.16 is the first release whose built-in SQLite has FTS5 (22.13 to 22.15 have node:sqlite without it, and index
// fails there with "no such module: fts5"). doctor tests FTS5 itself too, whatever the version.
const MIN_NODE = [22, 16];
const DAY_MS = 24 * 3600 * 1000;
const SKILL_CUT_VERSION = '2.1.335';
const SKILL_CUT_CHARS = 20000;
const LINEAR_INPUT = 1024 * 1024;
const LINEAR_MS = 50;

const USAGE = `usage: xcue <command> [options]

  init [--force]                     write the config template to <XCUE_HOME>/config.json
  index [--changed|--full|--list] [--limit-files N] [--quiet]
                                     update the index (--changed, the default), rebuild it (--full),
                                     or list what a pass would read (--list)
  find <words> [--exact] [-k N] [--since YYYY-MM-DD] [--path part] [--source name] [--json]
                                     ranked hits with heading and snippet
  doctor [--names]                   check runtime, config and index; --names lists weak doc names
  verify                             deny and secret check of the stored index
  stats [--days N]                   how often the hook spoke and what was opened (default 7 days)
  miss "<question>" <path:lines> "<how found>"
                                     append a miss to <XCUE_HOME>/MISSES.md
  eval [<file>] [--misses] [--prompts <file> [--before-prompt]] [--json]
                                     retrieval eval, misses rerun, real-prompt dry run
                                     (--before-prompt: skip docs dated after each prompt)

XCUE_HOME defaults to ~/.xcue. XCUE=off turns every hook off.`;

class UsageError extends Error {}
class Fail extends Error {}

function out(s = '') {
  process.stdout.write(s + '\n');
}

function err(s) {
  process.stderr.write(s + '\n');
}

// ---- arguments ----

function optKey(name) {
  return name.replace(/^-+/, '').replace(/-([a-z])/g, (m, c) => c.toUpperCase());
}

// spec: {'--name': 'bool' | 'value'}. '--' ends the options; '--name=value' is accepted for value options.
function parseArgs(argv, spec) {
  const opts = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.length < 2 || a[0] !== '-') {
      pos.push(a);
      continue;
    }
    let name = a;
    let val;
    const eq = a.indexOf('=');
    if (eq > 0) {
      name = a.slice(0, eq);
      val = a.slice(eq + 1);
    }
    const type = spec[name];
    if (!type) throw new UsageError(`unknown option ${name}`);
    if (type === 'bool') {
      if (val !== undefined) throw new UsageError(`${name} takes no value`);
      opts[optKey(name)] = true;
      continue;
    }
    if (val === undefined) {
      if (i + 1 >= argv.length) throw new UsageError(`${name} needs a value`);
      val = argv[++i];
    }
    opts[optKey(name)] = val;
  }
  return { opts, pos };
}

function intArg(name, v, min) {
  if (!/^\d+$/.test(String(v)) || Number(v) < min) throw new UsageError(`${name} needs a whole number of at least ${min}`);
  return Number(v);
}

function noPositional(pos) {
  if (pos.length) throw new UsageError(`unexpected argument "${pos[0]}"`);
}

function loadConfig() {
  const file = config.configPath();
  let cfg;
  try {
    cfg = config.load({ file });
  } catch (e) {
    throw new Fail(`cannot read ${file}: ${e.message}`);
  }
  if (!cfg) throw new Fail(`no config at ${file}; run: xcue init`);
  return cfg;
}

// ---- small helpers ----

function int(n) {
  return String(Math.round(Number(n) || 0));
}

function pct(part, whole) {
  return whole ? `${int((100 * part) / whole)}%` : '-';
}

function ago(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'under 1 min ago';
  if (min < 120) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

// Nearest-rank percentile of a list of numbers.
function percentile(values, p) {
  if (!values.length) return null;
  const s = values.slice().sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[i];
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function samePath(a, b) {
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

function countNewlines(text, end) {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < end; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

// The location of a stored doc for output: git docs as repo@ref:relpath, files relative to the cwd when under it.
function docShow(doc, cwd) {
  const pointer = require('./lib/pointer');
  if (doc.kind === 'git') return pointer.quote(`${doc.repo}@${doc.ref || 'HEAD'}:${doc.relpath}`);
  return pointer.docDisplay(doc.path, cwd);
}

// ---- init ----

function cmdInit(argv) {
  const { opts, pos } = parseArgs(argv, { '--force': 'bool' });
  noPositional(pos);
  const r = config.writeTemplate(!!opts.force);
  if (!r.written) {
    out(`config exists: ${r.file} (use --force to overwrite)`);
    return 0;
  }
  out(`wrote ${r.file}`);
  out('next: edit scopes and sources, then run xcue index and xcue doctor');
  return 0;
}

// ---- index ----

function countBy(list, key) {
  const m = {};
  for (const x of list) m[x[key]] = (m[x[key]] || 0) + 1;
  return m;
}

function pairs(obj) {
  const e = Object.entries(obj || {}).filter(([, n]) => n);
  return e.length ? e.map(([k, n]) => `${k} ${int(n)}`).join(', ') : 'none';
}

function cmdIndex(argv) {
  const { opts, pos } = parseArgs(argv, {
    '--changed': 'bool', '--full': 'bool', '--list': 'bool', '--limit-files': 'value', '--quiet': 'bool',
    '--forget': 'value',
  });
  noPositional(pos);
  if (['changed', 'full', 'list', 'forget'].filter((m) => opts[m] !== undefined && opts[m] !== false).length > 1) {
    throw new UsageError('choose one of --changed, --full, --list and --forget');
  }
  if (opts.forget !== undefined) {
    if (opts.limitFiles !== undefined) throw new UsageError('--limit-files works with --changed only, not --forget');
    return forgetIndex(String(opts.forget), !!opts.quiet);
  }
  const limitFiles = opts.limitFiles === undefined ? undefined : intArg('--limit-files', opts.limitFiles, 1);
  // A --full pass builds a new index from what it reads, so a limit would swap in an index without the other docs.
  if (opts.full && limitFiles !== undefined) throw new UsageError('--limit-files works with --changed only, not --full');
  const cfg = loadConfig();
  const indexer = require('./lib/indexer');
  if (opts.list) return listIndex(cfg, indexer);

  // A pass that fails as a whole is logged to xcue.log by runPass itself, so a background pass leaves a trace.
  const res = indexer.runPass(cfg, { full: !!opts.full, limitFiles, quiet: !!opts.quiet, log: err });
  if (res.skipped === 'locked') {
    if (!opts.quiet) out('xcue index: another pass is running; nothing done');
    return 0;
  }
  const errors = res.errors || [];
  if (opts.quiet) return errors.length ? 1 : 0;
  const parts = [
    `${int(res.files)} files`, `${int(res.indexed)} indexed`, `${int(res.unchanged)} unchanged`,
    `${int(res.copies)} copies`, `${int(res.deleted)} deleted`, `${int(res.chunks)} chunks`,
    `${int(res.secretHits)} secret hits`, `${int(errors.length)} errors`, `${int(res.ms)} ms`,
  ];
  if (res.appended) parts.splice(2, 0, `${int(res.appended)} appended`);
  if (res.pending) parts.push(`${int(res.pending)} pending drained`);
  // A refused rebuild (the walk could not see docs the index holds) leaves no xcue.db.new.
  if (opts.full || res.rebuilt) {
    parts.push(res.swapped ? 'new index swapped in' : res.refused === 'incomplete-walk' ? 'old index kept'
      : 'new index kept as xcue.db.new');
  }
  // A changed pass that found an index built with other secret patterns rebuilt it (indexer.scanOutdated).
  if (res.rebuilt === 'secret-patterns') {
    parts.push(res.rescanned ? 'rescanned in place: the secret patterns changed and a source could not be read'
      : 'rebuilt: the secret patterns changed');
  }
  out(`xcue index: ${parts.join(', ')}`);
  for (const b of res.bounds || []) out(`walk bound hit: ${boundText(b)}`);
  if (res.secretHits) out('chunks with a secret pattern were not indexed; xcue doctor counts them, the log names none');
  if (!cfg.sources.length) out('no sources configured: edit ' + config.configPath());
  return errors.length ? 1 : 0;
}

function boundText(b) {
  return require('./lib/walk').boundText(b);
}

// index --forget <source>: the docs of a source whose folder is gone for good leave the index (indexer.forgetSource).
function forgetIndex(name, quiet) {
  if (!name.trim()) throw new UsageError('--forget needs a source name');
  const cfg = loadConfig();
  const res = require('./lib/indexer').forgetSource(cfg, name);
  if (res.skipped === 'no-index') throw new Fail(`no index at ${cfg.indexDir}; nothing to forget`);
  if (res.skipped === 'locked') {
    if (!quiet) out('xcue index: another pass is running; nothing done');
    return 1;
  }
  if (!res.removed && !res.configured) throw new Fail(`no source "${name}" in the config and no docs of it in the index`);
  if (quiet) return 0;
  out(`xcue index: forgot ${int(res.removed)} docs of source "${name}"${res.purged ? '; their text is merged out' : ''}`);
  if (res.configured) {
    out(`source "${name}" is still in the config: a pass reads its folder again once it exists; remove it from `
      + `${config.configPath()} if it is gone for good`);
  }
  return 0;
}

function listIndex(cfg, indexer) {
  const r = indexer.listPass(cfg);
  const { quote } = require('./lib/pointer');
  // A path whose name holds a secret is not printed: the pass drops its chunks for the same reason (the title scan).
  const patterns = require('./lib/secrets').compile(cfg.secrets && cfg.secrets.extra);
  for (const f of r.files) {
    const hit = require('./lib/secrets').scan(`${f.source}/${f.rel}\n${f.path}`, patterns);
    out(hit ? `[path withheld: its name holds a secret (${hit.pattern})]` : quote(f.path));
  }
  out(`${int(r.files.length)} files would be read (${pairs(countBy(r.files, 'source'))})`);
  out(`denied: ${pairs(r.denied)}`);
  const rules = r.rules || {};
  const n = (type) => int((rules[type] || []).length);
  out(`rule matches: log ${n('log')}, list ${n('list')}, header ${n('header')}`);
  for (const b of r.bounds || []) out(`walk bound hit: ${boundText(b)}`);
  for (const e of r.errors || []) err(`xcue index: ${e}`);
  return (r.errors || []).length ? 1 : 0;
}

// ---- find ----

// Indexed text as printed: control, format, bidi and other invisible characters as \uXXXX, line by line, so a file
// cannot reorder or hide what find shows (the same set pointers escape).
function shown(text) {
  const { escape } = require('./lib/pointer');
  return String(text || '').split('\n').map(escape).join('\n');
}

function snippetLines(text) {
  return String(text || '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
}

function cmdFind(argv) {
  const { opts, pos } = parseArgs(argv, {
    '--exact': 'bool', '-k': 'value', '--since': 'value', '--path': 'value', '--source': 'value', '--json': 'bool',
  });
  const text = pos.join(' ').trim();
  if (!text) throw new UsageError('find needs words to search for');
  const k = opts.k === undefined ? 8 : intArg('-k', opts.k, 1);
  if (opts.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.since)) throw new UsageError('--since needs YYYY-MM-DD');
  const cfg = loadConfig();
  const query = require('./lib/query');
  const pointer = require('./lib/pointer');
  const mask = require('./lib/mask').makeMasker(cfg);
  const res = query.run(cfg, text, {
    mode: 'find', exact: !!opts.exact, k, since: opts.since, pathPart: opts.path, source: opts.source,
  });
  const cwd = process.cwd();
  const hits = (res.hits || []).slice(0, k).map((h, i) => {
    const s = query.snippet(h, res.forms, cfg) || {};
    return {
      rank: i + 1, pointer: pointer.display(h, cwd), path: h.path, kind: h.kind, repo: h.repo || null,
      ref: h.ref || null, relpath: h.relpath, source: h.source, start: h.start, end: h.end, score: h.score,
      date: h.date || null, toolDate: h.toolDate || null, superseded: !!h.superseded,
      heading: shown(mask(s.heading || '')), snippet: shown(mask(s.snippet || '')),
    };
  });
  let problem = null;
  if (res.silent === 'no-index') problem = `no index at ${cfg.indexDir}; run: xcue index`;
  else if (res.silent === 'fts-error' || res.error) problem = `search failed: ${res.error || 'FTS error'}`;
  if (opts.json) {
    if (problem) err(`xcue find: ${problem}`);
    out(JSON.stringify({ hits, note: NOTE }, null, 2));
    return problem ? 1 : 0;
  }
  for (const h of hits) {
    out(`${h.rank}. ${h.pointer}`);
    if (h.heading) out(`   ${h.heading}`);
    for (const l of snippetLines(h.snippet)) out(`   ${l}`);
    out();
  }
  if (!hits.length) out(problem || (res.silent === 'no-forms' ? 'no searchable words' : 'no hits'));
  out(NOTE);
  return problem ? 1 : 0;
}

// ---- doctor ----

function reporter() {
  const r = { fails: 0, warns: 0 };
  r.line = (status, text) => {
    if (status === 'FAIL') r.fails++;
    if (status === 'warn') r.warns++;
    out(`${status.padEnd(4)}  ${text}`);
  };
  r.sub = (text) => out(`        ${text}`);
  return r;
}

function nodeOk(version) {
  const [maj, min] = String(version).split('.').map(Number);
  return maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
}

function sqlQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

// The tokenizer and table options of the index, on an in-memory table: one token for "0.9.0", porter stems,
// bm25 ranks a contentless table, rows can be deleted, fts5vocab works.
function ftsCheck(store) {
  const { DatabaseSync } = store.requireSqlite();
  const db = new DatabaseSync(':memory:');
  const failed = [];
  try {
    db.exec(`CREATE VIRTUAL TABLE t USING fts5(x, content='', contentless_delete=1, tokenize = ${sqlQuote(store.TOKENIZE)});
      CREATE VIRTUAL TABLE v USING fts5vocab(t, 'row');`);
    const ins = db.prepare('INSERT INTO t(rowid, x) VALUES (?, ?)');
    ins.run(1, 'rulings-0.9.0.md rulings 0.9.0 released');
    ins.run(2, 'release notes 0 9');
    ins.run(3, 'other words entirely');
    const match = (q) => db.prepare('SELECT rowid AS id, bm25(t) AS s FROM t WHERE t MATCH ? ORDER BY s').all(q);
    const version = match('"0.9.0"');
    if (!(version.length === 1 && version[0].id === 1)) failed.push('"0.9.0" is not one token');
    const stems = match('"release"');
    if (stems.length !== 2) failed.push('porter does not stem "released"');
    if (!stems.length || stems[0].s === 0) failed.push('bm25 does not rank');
    db.prepare('DELETE FROM t WHERE rowid = 1').run();
    if (match('"0.9.0"').length !== 0) failed.push('contentless delete');
    if (!(db.prepare('SELECT count(*) AS n FROM v').get().n > 0)) failed.push('fts5vocab');
  } finally {
    db.close();
  }
  return failed;
}

// Runs in a child process, so a pattern that backtracks without end cannot hang doctor.
function linearProbe() {
  const src = process.argv[process.argv.length - 1];
  const n = Number(process.argv[process.argv.length - 2]);
  let re;
  try {
    re = new RegExp(src, 'g');
  } catch (e) {
    process.stdout.write(JSON.stringify({ error: e.message }));
    return;
  }
  const literal = src.replace(/\\[dDwWsSbB]|[\\^$.*+?()[\]{}|]/g, '') || 'a';
  const units = ['a', '0', ' ', 'aA0_-', 'a ', literal, literal + ' '];
  let worst = 0;
  for (const u of units) {
    // A long run the pattern likes, then a character that ends it: the input that makes backtracking explode.
    const s = u.repeat(Math.ceil(n / u.length)).slice(0, n - 1) + '!';
    let best = Infinity;
    for (let i = 0; i < 2; i++) {
      const t0 = process.hrtime.bigint();
      re.lastIndex = 0;
      re.exec(s);
      best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    }
    worst = Math.max(worst, best);
  }
  process.stdout.write(JSON.stringify({ ms: worst }));
}

function probePattern(src) {
  const r = spawnSync(process.execPath, ['-e', `(${linearProbe.toString()})()`, '--', String(LINEAR_INPUT), src], {
    encoding: 'utf8', timeout: 2000, windowsHide: true,
  });
  if (r.error || r.signal) return { slow: true, ms: null };
  try {
    const v = JSON.parse(r.stdout);
    if (v.error) return { error: v.error };
    return { slow: v.ms > LINEAR_MS, ms: v.ms };
  } catch {
    return { error: (r.stderr || 'no result').trim().split('\n')[0] };
  }
}

// A source whose folder (or repo) is missing keeps its docs, and the hook still points at them: a pass cannot tell an
// unmounted drive from a folder deleted for good. Each such source with docs is named, with the way out.
function doctorMissingRoots(r, cfg, db) {
  const walk = require('./lib/walk');
  const gone = (p) => {
    try { fs.statSync(p); return false; } catch { return true; }
  };
  const missing = cfg.sources.filter((s) => (s.kind === 'dir' && s.root && gone(s.root))
    || (s.kind === 'file' && s.path && gone(path.dirname(s.path))) || (s.kind === 'git' && s.repo && gone(s.repo)));
  if (!missing.length) return;
  let rows;
  try {
    rows = db.prepare('SELECT source, kind, path, repo, ref, relpath FROM doc').all();
  } catch {
    return;
  }
  for (const src of missing) {
    const n = rows.filter((row) => row.source === src.name || walk.sourceHolds(src, row)).length;
    if (!n) continue;
    const where = src.kind === 'dir' ? src.root : src.kind === 'file' ? path.dirname(src.path) : src.repo;
    r.line('warn', `source "${src.name}": ${where} is missing, and the index keeps its ${int(n)} docs, which the hook `
      + `still points at. If it is gone for good: xcue index --forget ${shellWord(src.name)}, then remove the source `
      + 'from the config');
  }
}

function shellWord(s) {
  return /^[A-Za-z0-9._:/@+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`;
}

function sourceProblem(src) {
  const isDir = (p) => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  };
  if (src.kind === 'dir') return isDir(src.root) ? null : `${src.root} does not exist`;
  if (src.kind === 'file') return fs.existsSync(src.path) ? null : `${src.path} does not exist`;
  if (src.kind === 'git') {
    if (!isDir(src.repo)) return `${src.repo} does not exist`;
    // The pass's own check (a subfolder, a .git folder, a ref that names no commit), with git.js's cwd and env.
    try {
      require('./lib/git').checkSource(src.repo, src.ref);
      return null;
    } catch (e) {
      const stderr = e && e.stderr ? String(e.stderr).trim().split('\n')[0] : '';
      return stderr || String((e && e.message) || e).split('\n')[0];
    }
  }
  return null;
}

function sourceWhere(src) {
  if (src.kind === 'dir') return src.root;
  if (src.kind === 'file') return src.path;
  return `${src.repo}@${src.ref}`;
}

// The folder or file a source reads from, both as configured and as the file system spells it (the walk tests both).
function sourcePaths(src) {
  const p = src.kind === 'dir' ? src.root : src.kind === 'file' ? src.path : src.kind === 'git' ? src.repo : null;
  if (!p) return [];
  const real = require('./lib/deny').realSpelling(p);
  return real && real !== p ? [p, real] : [p];
}

// A source whose root or file falls under an always-denied path reads nothing there (section 5.2), and nothing in the
// config can lift it. Returns the warning text, or null.
function sourceAlways(src, deny) {
  const paths = sourcePaths(src);
  for (const p of paths) {
    const at = deny.alwaysDenied(p, src.kind !== 'file');
    if (!at) continue;
    const what = at.projects ? 'always denied but for the memory folders of its projects'
      : at.config ? 'Claude Code\'s config folder, where only *.md files directly in it and the skills, agents, '
        + 'commands, rules and output-styles folders are indexed' : 'always denied';
    return `${paths[0]} is under ${at.path}, which is ${what}, so nothing there is indexed`;
  }
  return null;
}

// A source at or above Claude Code's projects folder, or at a project folder in it, passes through it and indexes only
// the memory folders there. One at the folder or a project folder that does not recurse reads nothing: every file
// directly in them is denied. Returns [status, text], or null.
function sourceProjects(src, deny) {
  for (const p of sourcePaths(src)) {
    const at = deny.projectsLevel(p);
    if (!at) continue;
    const inside = at.find((a) => a.inside);
    if (inside && src.kind === 'dir' && !src.recursive) {
      return ['warn', `${p} is in ${inside.path}, where only the memory folders are indexed, but the source is not `
        + 'recursive, so it reads nothing; set "recursive": true or use the <project>/memory folder as the root'];
    }
    // Every projects folder the source holds, so the one Claude Code uses (it may be $CLAUDE_CONFIG_DIR's) is named.
    const where = at.map((a) => a.path).join(' and ');
    // A source at or above the config folder that holds the projects folder reads that config folder's allowed
    // parts too (deny.js configPasses), so the line names them.
    const { normPath } = require('./lib/deny');
    const configs = at.filter((a) => !a.inside && normPath(a.path) !== normPath(p)).map((a) => path.dirname(a.path));
    const config = configs.length ? `; in Claude Code's config folder ${configs.join(' and ')}, the *.md files directly `
      + 'in it (such as CLAUDE.md) and the skills, agents, commands, rules and output-styles folders are indexed, and '
      + 'nothing else' : '';
    return ['--', `only the memory folders below ${where} are indexed (<project>/memory); transcripts and other `
      + `session data stay denied${config}`];
  }
  return null;
}

// Projects folders the hooks recorded from Claude Code's environment that this process's environment does not name
// (a shell or scheduled run without Claude Code's CLAUDE_CONFIG_DIR). They stay denied all the same. Returns the
// info text, or null.
function projectsNotInEnv(cfg) {
  const deny = require('./lib/deny');
  const here = new Set(deny.envProjects().map(deny.normPath));
  const other = deny.recordedProjects(cfg.xcueHome).filter((f) => !here.has(deny.normPath(f)));
  if (!other.length) return null;
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const env = dir ? `CLAUDE_CONFIG_DIR is ${dir}` : 'CLAUDE_CONFIG_DIR is not set';
  return `Claude Code's projects folder ${other.join(', ')} (recorded by the hooks) is not this environment's (${env}); `
    + 'it stays denied but for its memory folders. Give a scheduled run the CLAUDE_CONFIG_DIR Claude Code has';
}

// A dir root or file source that is itself a symlink or junction is never followed (section 5.2), so the walk reads
// nothing there. Returns the warning text, or null.
function sourceLink(src) {
  const p = src.kind === 'dir' ? src.root : src.kind === 'file' ? src.path : null;
  if (!p) return null;
  let st;
  try { st = fs.lstatSync(p); } catch { return null; }
  if (!st.isSymbolicLink()) return null;
  let target = null;
  try {
    target = path.resolve(path.dirname(p), fs.readlinkSync(p));
  } catch {
    try { target = fs.realpathSync(p); } catch { target = null; }
  }
  return `${p} is a symlink or junction${target ? ` to ${target}` : ''}, which is not followed, so nothing there `
    + 'is read; configure the target path instead';
}

function readMeta(store, db, key) {
  try {
    return store.getMeta(db, key);
  } catch {
    return null;
  }
}

function doctorIndex(r, cfg, store) {
  const file = store.dbPath(cfg);
  let db = null;
  try {
    db = store.openRead(file);
  } catch (e) {
    r.line('FAIL', `index ${file}: ${e.message}`);
    return null;
  }
  if (!db) {
    r.line('warn', `index ${file}: not built yet; run xcue index`);
    return null;
  }
  try {
    const bytes = sizeOf(file) + sizeOf(file + '-wal');
    const last = readMeta(store, db, 'last_pass');
    const lastMs = Date.parse(last || '');
    const age = Number.isFinite(lastMs) ? Date.now() - lastMs : NaN;
    const status = Number.isFinite(age) && age < DAY_MS ? 'ok' : 'warn';
    r.line(status, `index ${file}: ${int(bytes)} bytes, last pass ${last || 'never'} (${ago(age)})`);
    if (fs.existsSync(file + '.new')) r.sub('xcue.db.new exists: a --full build is running or waits to be swapped in');
    const one = (sql) => db.prepare(sql).get().n;
    const docs = one('SELECT count(*) AS n FROM doc');
    const copies = one('SELECT count(*) AS n FROM doc WHERE dup_of IS NOT NULL');
    const superseded = one('SELECT count(*) AS n FROM doc WHERE superseded = 1');
    const chunks = one('SELECT count(*) AS n FROM chunk');
    const hits = one('SELECT count(*) AS n FROM secret_hit');
    r.line('--', `docs ${int(docs)} (copies ${int(copies)}, superseded ${int(superseded)}), chunks ${int(chunks)}, `
      + `chunks dropped by the secret scan ${int(hits)}`);
    const dfAt = readMeta(store, db, 'df_at');
    const dfMs = Date.parse(dfAt || '');
    const changed = Number(readMeta(store, db, 'chunks_changed') || 0);
    r.line(Number.isFinite(dfMs) ? 'ok' : 'warn',
      `df refreshed ${dfAt || 'never'} (${ago(Date.now() - dfMs)}), ${int(changed)} chunk changes since`);
    let ps = null;
    try { ps = JSON.parse(readMeta(store, db, 'pass_stats') || 'null'); } catch { ps = null; }
    if (ps) doctorPassStats(r, ps);
    try {
      doctorRules(r, cfg, db);
    } catch (e) {
      r.line('warn', `record and header rule matches: ${e.message}`);
    }
    return db;
  } catch (e) {
    r.line('FAIL', `index ${file}: ${e.message}`);
    db.close();
    return null;
  }
}

function doctorPassStats(r, ps) {
  r.line('--', `last pass read: ${pairs(ps.files)}`);
  r.line('--', `denied in the last pass: ${pairs(ps.denied)}`);
  const denied = ps.denied || {};
  if (denied.hardlink) {
    r.line('warn', `${int(denied.hardlink)} files were not indexed because they are hard links (more than one name); `
      + 'another name of the same file may be in a denied folder. Copy a note you want indexed instead of linking it');
  }
  if (denied.unsafeName) {
    r.line('warn', `${int(denied.unsafeName)} files or folders were not indexed because their name holds a control, `
      + 'bidi or zero-width character, which could reach the session as more than a path; rename them');
  }
  const bounds = Array.isArray(ps.bounds) ? ps.bounds : [];
  if (!bounds.length) r.line('ok', 'walk bounds: none hit');
  else {
    r.line('warn', `walk bounds hit: ${int(bounds.length)}`);
    for (const b of bounds) r.sub(boundText(b));
  }
}

// The config source a stored doc was walked from, or null.
function docSource(cfg, d) {
  const rel = String(d.relpath || '');
  return (cfg.sources || []).find((s) => {
    if (d.kind === 'git') return s.kind === 'git' && s.repo === d.repo && (s.ref || 'HEAD') === d.ref;
    return s.kind === 'dir' && !!rel && samePath(path.join(s.root, ...rel.split('/')), d.path);
  }) || null;
}

// Which indexed files each record rule and each headers glob matched (section 5.3). A doc goes to the rule the
// indexer gives it: a headers glob first, else the first record rule that matches. A record rule that matched no file
// is a warning, since a mistyped name looks just like that; a headers list often names languages a source lacks, so
// an unmatched glob is only shown.
function doctorRules(r, cfg, db) {
  const records = require('./lib/records');
  const walk = require('./lib/walk');
  const { matchRel } = require('./lib/deny');
  const rules = [];
  (cfg.records || []).forEach((rule, i) => {
    if (!rule || (rule.type !== 'log' && rule.type !== 'list') || typeof rule.match !== 'string') return;
    rules.push({ rule, label: `${rule.type} rule records[${i}] ${JSON.stringify(rule.match)}`, docs: [] });
  });
  for (const s of cfg.sources || []) {
    for (const g of Array.isArray(s.headers) ? s.headers : []) {
      rules.push({ src: s, glob: g, label: `header rule source "${s.name}" ${JSON.stringify(g)}`, docs: [] });
    }
  }
  if (!rules.length) {
    r.line('--', 'record and header rules: none configured');
    return;
  }
  for (const d of db.prepare('SELECT kind, source, path, repo, ref, relpath FROM doc ORDER BY path').all()) {
    const src = docSource(cfg, d);
    let hit = null;
    if (src && walk.headerFlag(src, d.relpath) === true) {
      hit = rules.find((x) => x.src === src && matchRel(x.glob, d.relpath));
    } else {
      const rule = records.findRule(cfg, { rel: d.relpath, source: d.source });
      if (rule) hit = rules.find((x) => x.rule === rule);
    }
    if (hit) hit.docs.push(d);
  }
  const cwd = process.cwd();
  for (const x of rules) {
    if (!x.docs.length) {
      r.line(x.rule ? 'warn' : '--', `${x.label}: no file matched`);
      continue;
    }
    r.line('--', `${x.label}: ${int(x.docs.length)} files`);
    for (const d of x.docs.slice(0, 20)) r.sub(docShow(d, cwd));
    if (x.docs.length > 20) r.sub(`... ${int(x.docs.length - 20)} more`);
  }
}

const LOCK_STALE_TEXT = {
  'no-heartbeat': 'no heartbeat for over 10 min', 'pid-gone': 'its process is gone',
  'pid-reused': 'its pid now belongs to another process', unreadable: 'unreadable for over 60 s',
};

function secondsAgo(ms) {
  if (!Number.isFinite(ms)) return 'unknown';
  return ms < 120000 ? `${int(Math.max(0, ms) / 1000)} s ago` : ago(ms);
}

// The index lock (section 5.8): the pass holding it, since when, and its last heartbeat (the lock's mtime, refreshed
// at least every 30 s while the pass runs). A stale lock is replaced by the next pass.
function doctorLock(r, cfg) {
  let info;
  try {
    info = require('./lib/indexer').lockInfo(cfg.indexDir);
  } catch (e) {
    r.line('warn', `index lock: ${e.message}`);
    return;
  }
  if (!info) {
    r.line('ok', 'index lock: free, no pass running');
    return;
  }
  const beat = `last heartbeat ${secondsAgo(info.heartbeatAgeMs)}`;
  let who = 'a pass whose lock cannot be read';
  if (info.pid !== null) {
    const host = info.host && info.host !== os.hostname() ? ` on ${info.host}` : '';
    const startMs = Date.parse(info.started || '');
    const since = Number.isFinite(startMs) ? ` since ${info.started} (${ago(Date.now() - startMs)})` : '';
    who = `pid ${int(info.pid)}${host}${since}`;
  }
  if (!info.stale) r.line('ok', `index lock: held by ${who}, ${beat}`);
  else r.line('warn', `index lock: stale, ${LOCK_STALE_TEXT[info.stale]}: ${who}, ${beat}; the next pass replaces it`);
}

function doctorLogs(r, cfg) {
  const log = require('./lib/log');
  const since = Date.now() - 7 * DAY_MS;
  const errors = log.readErrors(cfg.xcueHome, since);
  const fts = errors.filter((e) => e.where === 'fts-error');
  r.line(fts.length ? 'warn' : 'ok', `FTS errors in the last 7 days: ${int(fts.length)} (${log.errorFile(cfg.xcueHome)})`);
  const other = errors.filter((e) => e.where !== 'fts-error');
  if (!other.length) {
    r.line('ok', 'other errors in the last 7 days: 0');
    return;
  }
  r.line('warn', `other errors in the last 7 days: ${pairs(countBy(other, 'where'))}`);
  const lastErr = other[other.length - 1];
  r.sub(`last: ${lastErr.time} ${lastErr.where} ${lastErr.message.slice(0, 200)}`);
}

function matchesEmpty(src) {
  try { return new RegExp(src).test(''); } catch { return false; }
}

function doctorSecrets(r, cfg) {
  const extra = cfg.secrets.extra || [];
  r.line('ok', `secret patterns: ${int(require('./lib/secrets').PATTERNS.length)} built in, ${int(extra.length)} extra`);
  // An index built with other patterns, or by 0.1.0 (no stored signature), may still hold chunks the current ones drop.
  const indexer = require('./lib/indexer');
  if (indexer.scanOutdated(cfg, indexer.scanSignature(cfg))) {
    r.line('warn', 'secret patterns: the index was built with other patterns (or by xcue 0.1.0), so it may still hold '
      + 'chunks they now drop; the next index pass rebuilds it, or run: xcue index');
  }
  const rescan = indexer.rescanPending(cfg);
  if (rescan.length) {
    r.line('warn', `secret patterns: the docs of ${rescan.join(', ')} were scanned with older patterns and could not `
      + 'be read when they changed (an offline source); the first index pass that can read them rescans them');
  }
  extra.forEach((src, i) => {
    const res = probePattern(src);
    const label = `secrets.extra[${i}] ${JSON.stringify(src)}`;
    if (res.error) r.line('FAIL', `${label}: invalid pattern (${res.error}); it is ignored`);
    else if (matchesEmpty(src)) {
      // The indexer still applies it (it fails closed), so every chunk is dropped as a secret.
      r.line('FAIL', `${label}: matches the empty string, so it matches every text and every chunk is dropped as a secret`);
    } else if (res.slow) {
      const took = res.ms === null ? 'more than 2 s' : `${int(res.ms)} ms`;
      r.line('FAIL', `${label}: not linear, 1 MB took ${took} (limit ${LINEAR_MS} ms); avoid nested or unbounded repeats`);
    }
  });
}

function samplePrompt(db) {
  try {
    const row = db && db.prepare('SELECT relpath FROM doc WHERE n_chunks > 0 ORDER BY id DESC LIMIT 1').get();
    if (row && row.relpath) return `what does ${path.posix.basename(row.relpath)} say about the current plan`;
  } catch { /* fall through */ }
  return 'what does the release plan say about version 0.9.0';
}

function doctorHook(r, cfg, prompt) {
  const hook = path.join(__dirname, 'hook-prompt.js');
  if (!fs.existsSync(hook)) {
    r.line('--', 'hook latency: scripts/hook-prompt.js not found, skipped');
    return;
  }
  const scope = cfg.scopes.find((s) => fs.existsSync(s)) || cfg.scopes[0];
  const input = JSON.stringify({
    session_id: 'xcue-doctor', transcript_path: '', cwd: scope || process.cwd(), hook_event_name: 'UserPromptSubmit',
    prompt,
  });
  const env = { ...process.env, XCUE_DRY: '1' };
  delete env.XCUE;
  const times = [];
  let spoke = false;
  let failed = null;
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const res = spawnSync(process.execPath, ['--no-warnings', hook], {
      input, env, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    times.push(Date.now() - t0);
    if (res.error || res.status !== 0) failed = res.error ? res.error.message : `exit ${res.status}`;
    if ((res.stdout || '').trim()) spoke = true;
  }
  const p50 = percentile(times, 50);
  const what = scope ? (spoke ? 'spoke' : 'silent') : 'no scope, so the hook stopped before searching';
  const status = failed ? 'FAIL' : p50 < 100 ? 'ok' : 'warn';
  r.line(status, `hook latency, sample prompt with XCUE_DRY=1: ${times.map(int).join(' ms, ')} ms `
    + `(p50 ${int(p50)} ms, target p95 under 100 ms); ${failed || what}`);
}

function claudeVersion() {
  try {
    // From Node's own folder: on Windows a bare name is looked up in the cwd before PATH.
    const v = execFileSync('claude', ['--version'], {
      encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      cwd: path.dirname(process.execPath),
    });
    const m = /(\d+\.\d+\.\d+)/.exec(v);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// XCUE_DOCTOR_CLAUDE=off: doctor starts no claude process (a test run, a machine where it must not run). The test
// suite sets it for every doctor it runs, so `npm test` never starts the Claude binary (owner finding 7).
function claudeCheckOff() {
  return String(process.env.XCUE_DOCTOR_CLAUDE || '').trim().toLowerCase() === 'off';
}

// Another Claude Code version may cut a skill's kept copy elsewhere. That is worth knowing, not a problem: the model
// is kept, and the line says what to re-check, so it is an info line, never warn or FAIL. Skipping the version check
// is an info line too: nothing is wrong, the installed version is just not looked at.
function doctorSkillCut(r, cfg) {
  const chars = cfg.compact.skillCutChars;
  const base = `skill cut: compact.skillCutChars ${int(chars)}; the default ${SKILL_CUT_CHARS} matches Claude Code `
    + `${SKILL_CUT_VERSION} (5000 tokens x 4 chars, minus a 100-character marker)`;
  if (claudeCheckOff()) {
    r.line('--', base);
    r.line('info', 'Claude Code version check skipped (XCUE_DOCTOR_CLAUDE=off)');
    return;
  }
  const installed = claudeVersion();
  if (!installed) r.line('--', `${base}; installed Claude Code not found`);
  else if (installed === SKILL_CUT_VERSION) r.line('ok', `${base}; installed ${installed}`);
  else {
    r.line('info', `${base}; installed ${installed}, not the ${SKILL_CUT_VERSION} the skill-cut model was checked `
      + 'against: re-check compact.skillCutChars');
  }
}

function cmdDoctor(argv) {
  const { opts, pos } = parseArgs(argv, { '--names': 'bool' });
  noPositional(pos);
  if (opts.names) return doctorNames();
  const r = reporter();
  out('xcue doctor');
  const nodeVersion = process.versions.node;
  r.line(nodeOk(nodeVersion) ? 'ok' : 'FAIL', `node ${nodeVersion} (needs ${MIN_NODE.join('.')} or later)`);
  const store = require('./lib/store');
  let sqliteOk = false;
  try {
    const { DatabaseSync } = store.requireSqlite();
    const db = new DatabaseSync(':memory:');
    const v = db.prepare('SELECT sqlite_version() AS v').get().v;
    db.close();
    r.line('ok', `sqlite ${v}`);
    sqliteOk = true;
  } catch (e) {
    r.line('FAIL', `node:sqlite: ${e.message}`);
  }
  if (sqliteOk) {
    try {
      const failed = ftsCheck(store);
      if (failed.length) r.line('FAIL', `fts5 with tokenizer ${store.TOKENIZE}: ${failed.join('; ')}`);
      else {
        r.line('ok', `fts5 with tokenizer ${store.TOKENIZE}: "0.9.0" is one token, porter stems, bm25 ranks, `
          + 'contentless delete, fts5vocab');
      }
    } catch (e) {
      r.line('FAIL', `fts5: ${e.message}`);
    }
  }
  if (process.env.XCUE === 'off') r.line('warn', 'XCUE=off is set here: every hook is off');

  const file = config.configPath();
  let cfg = null;
  try {
    cfg = config.load({ file });
  } catch (e) {
    r.line('FAIL', `config ${file}: ${e.message}`);
  }
  if (!cfg) {
    if (!fs.existsSync(file)) r.line('FAIL', `config ${file}: missing; run xcue init`);
    // The logs need no config, and they may say what went wrong; the summary line always comes last.
    doctorLogs(r, { xcueHome: config.xcueHome() });
    r.line('--', 'index, scopes, sources, secret patterns and hook latency: not checked without a config');
    out(`${int(r.fails)} problems, ${int(r.warns)} warnings`);
    return 1;
  }
  r.line(cfg.errors.length ? 'FAIL' : 'ok', `config ${file}${cfg.errors.length ? `: ${int(cfg.errors.length)} errors` : ''}`);
  for (const e of cfg.errors) r.sub(e);
  for (const w of Array.isArray(cfg.warnings) ? cfg.warnings : []) r.line('warn', String(w));
  if (!cfg.scopes.length) r.line('warn', 'scopes: none, so the hook is active nowhere');
  else {
    r.line('ok', `scopes: ${int(cfg.scopes.length)}`);
    for (const s of cfg.scopes) r.sub(fs.existsSync(s) ? s : `${s} (does not exist)`);
  }
  if (!cfg.sources.length) r.line('warn', 'sources: none configured');
  const sourceDeny = require('./lib/deny').makeDeny(cfg, { always: require('./lib/indexer').evalSets(cfg) });
  for (const src of cfg.sources) {
    let problem = sourceLink(src) || sourceProblem(src) || sourceAlways(src, sourceDeny);
    let projects = problem ? null : sourceProjects(src, sourceDeny);
    // A source that reads nothing gets one warn line, not an ok line followed by a warning.
    if (projects && projects[0] === 'warn') [problem, projects] = [projects[1], null];
    r.line(problem ? 'warn' : 'ok', `source "${src.name}" (${src.kind}): ${problem || sourceWhere(src)}`);
    if (projects) r.line(projects[0], `source "${src.name}" (${src.kind}): ${projects[1]}`);
  }
  const notInEnv = projectsNotInEnv(cfg);
  if (notInEnv) r.line('info', notInEnv);

  const db = sqliteOk ? doctorIndex(r, cfg, store) : null;
  if (db) doctorMissingRoots(r, cfg, db);
  // The index is closed before the slow checks (pattern probes, three hook runs): on Windows an open reader makes the
  // swap of a --full fail.
  let prompt;
  try {
    prompt = samplePrompt(db);
  } finally {
    if (db) db.close();
  }
  doctorLock(r, cfg);
  doctorLogs(r, cfg);
  doctorSecrets(r, cfg);
  doctorHook(r, cfg, prompt);
  doctorSkillCut(r, cfg);
  out(`${int(r.fails)} problems, ${int(r.warns)} warnings`);
  return r.fails ? 1 : 0;
}

// ---- doctor --names (section 3) ----

// The generic list of section 3; a folder is generic when its name is on the same list or is only a date.
const GENERIC_NAMES = new Set(['notes', 'todo', 'log', 'draft', 'untitled', 'misc', 'temp', 'scratch', 'new', 'index',
  'readme']);
const MONTHS = 'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec';
// Numeric dates need a 19xx or 20xx year and a real month and day, so a plain number such as 100200 is no date.
const YEAR = '(?:19|20)\\d{2}';
const MONTH = '(?:0[1-9]|1[0-2])';
const DAY = '(?:0[1-9]|[12]\\d|3[01])';
const TIME = '(?:[01]\\d|2[0-3])[-:.h]?[0-5]\\d(?:[-:.]?[0-5]\\d)?';
const DATE_ONLY = new RegExp(
  `^(?:${YEAR}[-_.]?${MONTH}(?:[-_.]?${DAY})?(?:[ T_-]?${TIME})?`
  + `|\\d{1,2}[ _-]?(?:${MONTHS})[a-z]*(?:[ _-]?\\d{4})?|(?:${MONTHS})[a-z]*[ _-]?\\d{1,2}(?:[ _,-]+\\d{4})?)$`, 'i');

function isDateOnly(s) {
  return DATE_ONLY.test(String(s).trim());
}

// Why a doc name is weak (section 3), or null. name: the file name; folder: the name of the folder holding it.
function weakName(name, folder) {
  const stem = String(name).replace(/\.[^.]*$/, '');
  if (isDateOnly(stem)) return 'name is only a date';
  // "untitled-2", "notes (3)", "new1": a copy number does not make a name telling.
  const base = stem.toLowerCase().replace(/[\s._-]*\(?\d+\)?$/, '');
  const dir = String(folder || '').toLowerCase();
  if (GENERIC_NAMES.has(base) && (GENERIC_NAMES.has(dir) || isDateOnly(dir))) return 'generic name in a generic folder';
  return null;
}

function docNames(cfg) {
  const store = require('./lib/store');
  const db = store.openRead(store.dbPath(cfg));
  if (db) {
    try {
      return { from: 'index', docs: db.prepare('SELECT kind, path, repo, ref, relpath FROM doc ORDER BY path').all() };
    } finally {
      db.close();
    }
  }
  const files = require('./lib/indexer').listPass(cfg).files;
  return {
    from: 'sources (no index yet)',
    docs: files.map((f) => (f.kind === 'git'
      ? { kind: 'git', path: f.path, repo: f.repo, ref: f.ref, relpath: f.rel }
      : { kind: 'file', path: f.path })),
  };
}

function doctorNames() {
  const cfg = loadConfig();
  const { from, docs } = docNames(cfg);
  const cwd = process.cwd();
  const weak = [];
  for (const d of docs) {
    let name;
    let folder;
    if (d.kind === 'git') {
      const parts = String(d.relpath).split('/');
      name = parts.pop();
      folder = parts.length ? parts[parts.length - 1] : path.basename(d.repo);
    } else {
      name = path.basename(d.path);
      folder = path.basename(path.dirname(d.path));
    }
    const why = weakName(name, folder);
    if (why) weak.push({ show: docShow(d, cwd), why });
  }
  out(`weak doc names: ${int(weak.length)} of ${int(docs.length)} docs (from the ${from})`);
  const width = Math.min(60, Math.max(0, ...weak.map((w) => w.show.length)));
  for (const w of weak) out(`  ${w.show.padEnd(width)}  ${w.why}`);
  out('convention: KIND-TOPIC[-PART][-QUALIFIER][-YYYY-MM-DD].md, for example SPEC-SEARCH-ENGINE-2026-12-02.md');
  out('report only: xcue never renames a file');
  return 0;
}

// ---- verify (section 5.6) ----

const { decodeText } = require('./lib/chunk');

function readDocText(doc, gitBlobs) {
  if (doc.kind === 'git') {
    const blobs = gitBlobs.get(doc.repo);
    if (blobs instanceof Error) throw new Error(`git source unreadable: ${blobs.message.split('\n')[0]}`);
    const buf = blobs && blobs.get(doc.blob);
    return buf ? decodeText(buf) : null;
  }
  try {
    // Decoded as the indexer decodes it (a UTF-16LE BOM, else UTF-8), so the stored line ranges read the same text.
    return decodeText(fs.readFileSync(doc.path));
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

// Blobs per repo; a repo whose read failed maps to an Error, so its docs are reported as not read, never as gone.
function fetchBlobs(docs, chunksByDoc) {
  const git = require('./lib/git');
  const byRepo = new Map();
  for (const d of docs) {
    if (d.kind !== 'git' || !d.blob || !chunksByDoc.has(d.id)) continue;
    if (!byRepo.has(d.repo)) byRepo.set(d.repo, []);
    byRepo.get(d.repo).push(d.blob);
  }
  const result = new Map();
  for (const [repo, blobs] of byRepo) {
    try {
      result.set(repo, git.catFiles(repo, blobs));
    } catch (e) {
      result.set(repo, e instanceof Error ? e : new Error(String(e)));
    }
  }
  return result;
}

function cmdVerify(argv) {
  const { pos } = parseArgs(argv, {});
  noPositional(pos);
  const cfg = loadConfig();
  const store = require('./lib/store');
  const indexer = require('./lib/indexer');
  const secrets = require('./lib/secrets');
  const pointer = require('./lib/pointer');
  const { makeDeny } = require('./lib/deny');
  const { splitLines } = require('./lib/chunk');
  const file = store.dbPath(cfg);
  const db = store.openRead(file);
  if (!db) throw new Fail(`no index at ${file}; run: xcue index`);
  const cwd = process.cwd();
  const findings = [];
  const unreadable = [];
  let ranges = 0;
  let docs;
  let chunksByDoc;
  try {
    docs = db.prepare('SELECT id, source, kind, path, repo, ref, relpath, blob FROM doc ORDER BY id').all();
    chunksByDoc = new Map();
    for (const c of db.prepare('SELECT doc, line_start, line_end FROM chunk ORDER BY doc, line_start, line_end').all()) {
      if (!chunksByDoc.has(c.doc)) chunksByDoc.set(c.doc, []);
      chunksByDoc.get(c.doc).push(c);
    }
  } finally {
    db.close();
  }

  const deny = makeDeny(cfg, { always: indexer.evalSets(cfg) });
  for (const d of docs) {
    const abs = d.kind === 'git' ? path.join(d.repo, d.relpath) : d.path;
    const rel = d.relpath || path.basename(d.path);
    const rule = deny.check(abs, rel, false);
    if (rule) findings.push(`denied  ${docShow(d, cwd)}  rule ${rule}`);
  }

  const patterns = secrets.compile(cfg.secrets.extra);
  const gitBlobs = fetchBlobs(docs, chunksByDoc);
  let failed = 0;
  for (const d of docs) {
    const chunks = chunksByDoc.get(d.id);
    if (!chunks) continue;
    for (const h of secrets.scanAll(`${d.source}/${d.relpath}`, patterns)) {
      findings.push(`secret  ${docShow(d, cwd)}  in the title  pattern ${h.pattern}`);
    }
    let text;
    try {
      text = readDocText(d, gitBlobs);
    } catch (e) {
      // Not read is not checked: verify cannot pass on it (a doc that is simply gone is the exception below).
      failed++;
      unreadable.push(`${docShow(d, cwd)}: ${shown(e.message)}`);
      continue;
    }
    if (text === null) {
      unreadable.push(`${docShow(d, cwd)}: gone since it was indexed (the next pass removes it)`);
      continue;
    }
    const lines = splitLines(text);
    // Private-key blocks: their base64 body matches no pattern line by line, so a range inside one is a finding too,
    // as the indexer drops such a chunk (indexes built before it did may hold one).
    const spans = secrets.keySpans(lines);
    const seen = new Set();
    for (const c of chunks) {
      ranges++;
      const seg = lines.slice(c.line_start - 1, c.line_end).join('\n');
      const at = pointer.display({ ...d, start: c.line_start, end: c.line_end }, cwd);
      const report = (line, pattern) => {
        const key = `${line}\0${pattern}`;
        if (seen.has(key)) return;
        seen.add(key);
        findings.push(`secret  ${at}  line ${int(line)}  pattern ${pattern}`);
      };
      for (const h of secrets.scanAll(seg, patterns)) report(c.line_start + countNewlines(seg, h.index), h.pattern);
      const span = spans.find(([s, e]) => c.line_start <= e && c.line_end >= s);
      if (span) report(Math.max(c.line_start, span[0]), span[2] || 'private-key');
    }
  }
  for (const f of findings) out(f);
  for (const u of unreadable) out(`not checked  ${u}`);
  out(`xcue verify: ${int(docs.length)} docs, ${int(ranges)} line ranges checked; ${int(findings.length)} findings`
    + (failed ? `; ${int(failed)} docs could not be read` : ''));
  return findings.length || failed ? 1 : 0;
}

// ---- stats (section 10) ----

function projectsDir() {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  const base = dir ? config.resolvePath(dir) : path.join(os.homedir(), '.claude');
  return path.join(base, 'projects');
}

function findTranscript(sessionId, dirs) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) return null;
  for (const d of dirs) {
    const f = path.join(d, sessionId + '.jsonl');
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// Calls lines with the complete lines of a file, reading it in pieces so a large transcript is never one string.
function eachLine(file, fn) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
    let carry = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      const last = data.lastIndexOf(10);
      if (last === -1) {
        carry = Buffer.from(data);
        continue;
      }
      for (const line of data.toString('utf8', 0, last).split('\n')) fn(line);
      carry = Buffer.from(data.subarray(last + 1));
    }
    if (carry.length) fn(carry.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

const OPEN_TOOLS = new Set(['Read', 'Grep', 'Bash']);

// Tool calls that can open a doc, and the compactions that end an epoch, from one transcript.
function transcriptEvents(file) {
  const ev = { uses: [], boundaries: [], cwd: null };
  eachLine(file, (line) => {
    const use = line.includes('"tool_use"');
    if (!use && !line.includes('compact_boundary') && ev.cwd) return;
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (!obj || typeof obj !== 'object') return;
    if (!ev.cwd && typeof obj.cwd === 'string') ev.cwd = obj.cwd;
    if (obj.isSidechain === true) return;
    const ms = Date.parse(obj.timestamp);
    if (!Number.isFinite(ms)) return;
    if (obj.type === 'system' && obj.subtype === 'compact_boundary') ev.boundaries.push(ms);
    const content = obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content) ? obj.message.content : null;
    if (!use || !content) return;
    for (const b of content) {
      if (!b || b.type !== 'tool_use' || !OPEN_TOOLS.has(b.name)) continue;
      ev.uses.push({ ms, name: b.name, input: b.input && typeof b.input === 'object' ? b.input : {}, cwd: obj.cwd || ev.cwd });
    }
  });
  ev.boundaries.sort((a, b) => a - b);
  return ev;
}

// A pointer's doc as the stats need it: {abs} for a file, {gitRef: 'ref:relpath'} for a git doc.
function pointerTarget(p, cwd) {
  const doc = String(p.path || '');
  if (!doc) return null;
  // A git ref may hold "/" (origin/main) but never ":" or a backslash.
  const g = /^(.*)@([^@:\\]+):(.+)$/.exec(doc);
  if (g && path.isAbsolute(g[1]) && !fs.existsSync(doc)) return { gitRef: `${g[2]}:${g[3]}`, rel: g[3] };
  const abs = path.isAbsolute(doc) ? doc : path.resolve(cwd || process.cwd(), doc);
  return { abs };
}

function opens(use, target) {
  const input = use.input;
  if (target.gitRef) {
    return use.name === 'Bash' && typeof input.command === 'string'
      && (input.command.includes(target.gitRef) || input.command.includes(target.rel));
  }
  if (use.name === 'Bash') {
    if (typeof input.command !== 'string') return false;
    if (input.command.includes(target.abs)) return true;
    const rel = use.cwd ? path.relative(use.cwd, target.abs) : '';
    return !!rel && !rel.startsWith('..') && input.command.includes(rel);
  }
  const p = use.name === 'Read' ? input.file_path : input.path;
  if (typeof p !== 'string' || !p) return false;
  return samePath(path.resolve(use.cwd || '/', p), target.abs);
}

function pointersOf(rec) {
  return Array.isArray(rec.pointers) ? rec.pointers.filter((p) => p && typeof p === 'object') : [];
}

function latencyOf(rec) {
  for (const k of ['ms', 'latencyMs', 'latency']) if (Number.isFinite(rec[k])) return rec[k];
  return null;
}

function cmdStats(argv) {
  const { opts, pos } = parseArgs(argv, { '--days': 'value' });
  noPositional(pos);
  const days = opts.days === undefined ? 7 : intArg('--days', opts.days, 1);
  const log = require('./lib/log');
  const home = config.xcueHome();
  const since = Date.now() - days * DAY_MS;
  const recs = log.readPointers(home, since);
  if (!recs.length) {
    out(`xcue stats: no pointer records in the last ${int(days)} days (${log.pointerFile(home)})`);
    return 0;
  }
  const sessions = new Map();
  for (const rec of recs) {
    const id = String(rec.session || rec.session_id || '');
    if (!sessions.has(id)) sessions.set(id, []);
    sessions.get(id).push(rec);
  }
  out(`xcue stats: last ${int(days)} days, ${int(recs.length)} calls in ${int(sessions.size)} sessions`);

  const kinds = new Map();
  const silence = {};
  const epochChars = new Map();
  const latencies = [];
  const arms = new Map();
  const armOf = (rec) => {
    const a = typeof rec.arm === 'string' && rec.arm ? rec.arm : null;
    if (a && !arms.has(a)) {
      arms.set(a, { calls: 0, spoke: 0, chars: 0, would: 0, wouldChars: 0, given: 0, checked: 0, opened: 0 });
    }
    return a ? arms.get(a) : null;
  };
  for (const rec of recs) {
    const kind = String(rec.kind || 'unknown');
    const k = kinds.get(kind) || { calls: 0, spoke: 0 };
    // The off arm of an A/B run prints nothing: its pointers are what it would have given, and it injects nothing.
    const would = pointersOf(rec).length > 0;
    const spoke = would && !isOffArm(rec);
    k.calls++;
    if (spoke) k.spoke++;
    kinds.set(kind, k);
    if (!spoke) {
      const why = String(rec.silent || (would ? 'ab-off' : 'unknown'));
      silence[why] = (silence[why] || 0) + 1;
    }
    const chars = spoke ? Number(rec.chars) || 0 : 0;
    const ek = `${rec.session || rec.session_id || ''}\0${Number.isFinite(rec.epoch) ? rec.epoch : 0}`;
    epochChars.set(ek, (epochChars.get(ek) || 0) + chars);
    const lat = latencyOf(rec);
    if (lat !== null) latencies.push(lat);
    const arm = armOf(rec);
    if (arm) {
      arm.calls++;
      if (spoke) arm.spoke++;
      arm.chars += chars;
      if (would) {
        arm.would++;
        // Records written before wouldChars existed held the off arm's line length in chars.
        arm.wouldChars += Number(spoke ? rec.chars : rec.wouldChars ?? rec.chars) || 0;
      }
    }
  }
  out('by prompt kind:');
  for (const [kind, k] of [...kinds].sort((a, b) => b[1].calls - a[1].calls)) {
    out(`  ${kind.padEnd(14)} ${int(k.calls)} calls, spoke ${int(k.spoke)} (${pct(k.spoke, k.calls)})`);
  }
  const silenceList = Object.entries(silence).sort((a, b) => b[1] - a[1]);
  if (silenceList.length) {
    out('silence reasons:');
    for (const [why, n] of silenceList) out(`  ${why.padEnd(14)} ${int(n)}`);
  }
  const perEpoch = [...epochChars.values()];
  out(`characters per epoch: ${int(perEpoch.length)} epochs, p50 ${int(percentile(perEpoch, 50))}, `
    + `max ${int(Math.max(...perEpoch))}`);

  const opened = statsOpened(sessions, armOf);
  if (opened.given) {
    out(`pointers: ${int(opened.given)} given, ${int(opened.opened)} of ${int(opened.checked)} with a transcript `
      + `opened (${pct(opened.opened, opened.checked)}); transcripts found for ${int(opened.found)} of `
      + `${int(opened.spokeSessions)} sessions`);
  } else out('pointers: none given');
  if (latencies.length) {
    out(`latency ms: p50 ${int(percentile(latencies, 50))}, p95 ${int(percentile(latencies, 95))} `
      + `(${int(latencies.length)} calls)`);
  }
  if (arms.size) {
    out('arms:');
    for (const [name, a] of [...arms].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))) {
      const would = a.would !== a.spoke ? `; would have spoken ${int(a.would)} times, ${int(a.wouldChars)} chars` : '';
      out(`  ${name.padEnd(5)} ${int(a.calls)} calls, spoke ${int(a.spoke)}, ${int(a.chars)} chars, `
        + `${int(a.given)} pointers, ${int(a.opened)} of ${int(a.checked)} with a transcript opened${would}`);
    }
  }
  return 0;
}

function isOffArm(rec) {
  return rec.arm === 'off';
}

// A pointer counts as opened when the transcript shows a Read or Grep on that doc, or a Bash command naming it,
// after the call that gave it and before the next compaction. The totals count pointers given; the per-arm counts
// also hold the off arm's would-be pointers, so opens without a pointer can be compared.
function statsOpened(sessions, armOf) {
  const res = { given: 0, checked: 0, opened: 0, found: 0, spokeSessions: 0 };
  let dirs = null;
  for (const [id, recs] of sessions) {
    const spoken = recs.filter((r) => pointersOf(r).length);
    if (!spoken.length) continue;
    const printed = spoken.some((r) => !isOffArm(r));
    if (printed) res.spokeSessions++;
    if (!dirs) {
      const base = projectsDir();
      try {
        dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(base, d.name));
      } catch {
        dirs = [];
      }
    }
    const file = findTranscript(id, dirs);
    let ev = null;
    if (file) {
      try { ev = transcriptEvents(file); } catch { ev = null; }
    }
    if (ev && printed) res.found++;
    for (const rec of spoken) {
      const arm = armOf(rec);
      const total = isOffArm(rec) ? null : res;
      const t = Date.parse(rec.time);
      const end = ev ? ev.boundaries.find((b) => b > t) || Infinity : Infinity;
      for (const p of pointersOf(rec)) {
        if (total) total.given++;
        if (arm) arm.given++;
        if (!ev || !Number.isFinite(t)) continue;
        if (total) total.checked++;
        if (arm) arm.checked++;
        const target = pointerTarget(p, rec.cwd || ev.cwd);
        if (!target) continue;
        if (ev.uses.some((u) => u.ms >= t && u.ms < end && opens(u, target))) {
          if (total) total.opened++;
          if (arm) arm.opened++;
        }
      }
    }
  }
  return res;
}

// ---- miss ----

function field(s) {
  return String(s).replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
}

function cmdMiss(argv) {
  const { pos } = parseArgs(argv, {});
  if (pos.length !== 3) throw new UsageError('miss needs three arguments: "<question>" <path:lines> "<how found>"');
  const fields = pos.map(field);
  if (fields.some((f) => f === '')) throw new UsageError('miss: no argument may be empty');
  // MISSES.md is read by people and by eval; a key pasted into a question must not land in it.
  const secrets = require('./lib/secrets');
  let patterns;
  try {
    const cfg = config.load();
    patterns = secrets.compile(cfg && cfg.secrets && cfg.secrets.extra);
  } catch {
    patterns = secrets.PATTERNS;
  }
  const names = ['question', 'path:lines', 'how found'];
  for (const [i, f] of fields.entries()) {
    const hit = secrets.scan(f, patterns);
    if (hit) {
      throw new UsageError(`miss: the ${names[i]} argument holds what looks like a secret (${hit.pattern}); `
        + 'nothing written');
    }
  }
  const { fmtMs } = require('./lib/dates');
  const line = `${fmtMs(Date.now(), false)} | ${fields.join(' | ')}`;
  const home = config.xcueHome();
  const file = path.join(home, 'MISSES.md');
  fs.mkdirSync(home, { recursive: true });
  let prefix = '';
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, st.size - 1);
      fs.closeSync(fd);
      if (b[0] !== 10) prefix = '\n';
    }
  } catch { /* new file */ }
  fs.appendFileSync(file, prefix + line + '\n');
  out(`added to ${file}:`);
  out(line);
  return 0;
}

// ---- eval (section 10) ----

// runEval registers the question set as always denied and drops it from the index (section 5.1).
function cmdEval(argv) {
  const { opts, pos } = parseArgs(argv, {
    '--misses': 'bool', '--prompts': 'value', '--json': 'bool', '--before-prompt': 'bool',
  });
  if (pos.length > 1) throw new UsageError(`unexpected argument "${pos[1]}"`);
  const file = pos[0];
  if (!file && !opts.misses && opts.prompts === undefined) {
    throw new UsageError('eval needs a question file, --misses or --prompts <file>');
  }
  if (opts.beforePrompt && opts.prompts === undefined) throw new UsageError('--before-prompt needs --prompts <file>');
  for (const f of [file, opts.prompts]) {
    if (f !== undefined && !fs.existsSync(f)) throw new Fail(`no such file: ${f}`);
  }
  const cfg = loadConfig();
  const evalMod = require('./lib/eval');
  const evalOpts = { cwd: process.cwd() };
  const reports = [];
  if (file) reports.push(['eval', evalMod.runEval(cfg, path.resolve(file), evalOpts)]);
  if (opts.misses) reports.push(['misses', evalMod.runMisses(cfg, evalOpts)]);
  if (opts.prompts !== undefined) {
    const promptOpts = { ...evalOpts, beforePrompt: opts.beforePrompt === true };
    reports.push(['prompts', evalMod.runPrompts(cfg, path.resolve(opts.prompts), promptOpts)]);
  }
  if (opts.json) {
    out(JSON.stringify(Object.fromEntries(reports), null, 2));
    return 0;
  }
  reports.forEach(([, rep], i) => {
    if (i) out();
    out(String(evalMod.format(rep)).replace(/\n+$/, ''));
  });
  return 0;
}

// ---- main ----

const COMMANDS = {
  init: cmdInit, index: cmdIndex, find: cmdFind, doctor: cmdDoctor, verify: cmdVerify, stats: cmdStats,
  miss: cmdMiss, eval: cmdEval,
};

function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd) {
    err(USAGE);
    return 2;
  }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    out(USAGE);
    return 0;
  }
  const fn = COMMANDS[cmd];
  if (!fn) {
    err(`xcue: unknown command "${cmd}"`);
    err(USAGE);
    return 2;
  }
  const dash = rest.indexOf('--');
  const opts = dash < 0 ? rest : rest.slice(0, dash);
  if (opts.includes('--help') || opts.includes('-h')) {
    out(USAGE);
    return 0;
  }
  try {
    return fn(rest) || 0;
  } catch (e) {
    if (e instanceof UsageError) {
      err(`xcue ${cmd}: ${e.message}`);
      err('run xcue help for usage');
      return 2;
    }
    err(`xcue ${cmd}: ${e && e.message ? e.message : String(e)}`);
    if (process.env.XCUE_DEBUG && e && e.stack) err(e.stack);
    return 1;
  }
}

if (require.main === module) {
  process.stdout.on('error', (e) => {
    if (e.code === 'EPIPE') process.exit(0);
  });
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, parseArgs, weakName, isDateOnly, percentile, NOTE };
