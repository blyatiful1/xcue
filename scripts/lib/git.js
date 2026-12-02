'use strict';
// Git sources (section 5.8): files at a ref, read from the object store. The checkout is never changed.

const { execFileSync } = require('child_process');
const path = require('path');
const { matchRel } = require('./deny');

const BATCH = 500;
const MAX_BUFFER = 1024 * 1024 * 1024;
// Variables that would point git at another repository or index than the one named with -C.
const REDIRECTS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'];

// No network and no prompt: in a partial clone git would fetch each missing object from the remote (Git 2.44 and
// later honour GIT_NO_LAZY_FETCH), and a fetch could ask for credentials.
function gitEnv() {
  const env = {
    ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
  };
  for (const k of REDIRECTS) delete env[k];
  return env;
}

// git runs from Node's own folder, which always exists, not from the caller's cwd: on Windows a bare "git" is looked
// up in the child's cwd before PATH, and the cwd of a hook or a background pass is a project folder.
const SPAWN_CWD = path.dirname(process.execPath);

function git(repo, args, opts = {}) {
  return execFileSync('git', ['-C', repo, ...args], {
    maxBuffer: MAX_BUFFER, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: gitEnv(), cwd: SPAWN_CWD, ...opts,
  });
}

function checkRef(ref) {
  if (typeof ref !== 'string' || ref === '' || ref.startsWith('-')) throw new Error(`invalid git ref: ${ref}`);
}

// A git source names the top folder of a repository (or a bare repository) and a ref that names a commit: ls-tree
// paths are relative to the top folder, deny rules check <repo>/<rel>, and a pointer reads <ref>:<rel>. A subfolder
// or a tree-ish such as main:docs would check the wrong paths and store pointers git cannot read.
function checkSource(repo, ref) {
  checkRef(ref);
  let out;
  try {
    out = git(repo, ['rev-parse', '--show-prefix', '--is-inside-git-dir', '--is-bare-repository', '--verify', '--quiet',
      `${ref}^{commit}`], { encoding: 'utf8' });
  } catch (e) {
    // --quiet: status 1 is a ref that names no commit; anything else (no repository) keeps git's own message.
    if (e.status === 1) throw new Error(`git ref "${ref}" does not name a commit in ${repo}`);
    throw e;
  }
  const [prefix, inGitDir, bare] = out.split('\n');
  if (prefix) {
    throw new Error(`git source ${repo} is a subfolder (${prefix}) of its repository: name the repository's top folder `
      + `and choose files with include globs such as "${prefix}**/*.md"`);
  }
  if (inGitDir === 'true' && bare !== 'true') {
    throw new Error(`git source ${repo} is a .git folder: name the repository's top folder`);
  }
}

// Blobs at the ref, paths relative to the repository root. `mode` is kept so callers can skip links (120000). The
// size stays unknown (null): ls-tree -l reads every blob, which in a partial clone fetches each one from the remote.
function lsTree(repo, ref = 'HEAD') {
  checkRef(ref);
  const out = git(repo, ['ls-tree', '-r', '-z', '--full-tree', ref], { encoding: 'utf8' });
  const items = [];
  for (const rec of out.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, blob] = rec.slice(0, tab).trim().split(/\s+/);
    if (type !== 'blob') continue;
    items.push({ blob, size: null, path: rec.slice(tab + 1), mode });
  }
  return items;
}

// Contents by blob id, from one `git cat-file --batch` process per 500 blobs. Missing ids are left out.
function catFiles(repo, blobs) {
  const ids = [...new Set(blobs)].filter((b) => typeof b === 'string' && /^[0-9a-f]{4,64}$/i.test(b));
  const out = new Map();
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const buf = git(repo, ['cat-file', '--batch'], { input: batch.join('\n') + '\n' });
    let pos = 0;
    // Answers come in request order: "<oid> <type> <size>\n<content>\n" or "<name> missing\n".
    for (const id of batch) {
      const nl = buf.indexOf(10, pos);
      if (nl < 0) break;
      const head = buf.toString('utf8', pos, nl).split(' ');
      pos = nl + 1;
      if (head.length !== 3) continue;
      const size = Number(head[2]);
      out.set(id, buf.subarray(pos, pos + size));
      pos += size + 1;
    }
  }
  return out;
}

// Latest commit time (ms) per path, from one `git log` pass over the history of the ref.
function commitTimes(repo, ref = 'HEAD') {
  checkRef(ref);
  // --root and --no-show-signature keep a user's log.showRoot or log.showSignature from changing the output.
  const args = ['log', '--format=%x01%ct', '--name-only', '--no-renames', '--root', '--no-show-signature', '-z',
    ref, '--'];
  const out = git(repo, args, { encoding: 'utf8' });
  const times = new Map();
  let ms = 0;
  let afterHeader = false;
  // Records: "\x01<ct>", then, if the commit lists files, "\n<path>" and further "<path>" records.
  for (let rec of out.split('\0')) {
    if (rec.charCodeAt(0) === 1) {
      ms = Number(rec.slice(1)) * 1000;
      afterHeader = true;
      continue;
    }
    if (afterHeader && rec.charCodeAt(0) === 10) rec = rec.slice(1);
    afterHeader = false;
    if (rec === '') continue;
    const prev = times.get(rec);
    if (prev === undefined || ms > prev) times.set(rec, ms);
  }
  return times;
}

function effectiveSource(src, rel) {
  const map = src.sourceByName;
  if (map && typeof map === 'object') {
    for (const [glob, name] of Object.entries(map)) {
      if (typeof name === 'string' && name && matchRel(glob, rel)) return name;
    }
  }
  return src.name;
}

function anyMatch(globs, rel) {
  return Array.isArray(globs) && globs.some((g) => matchRel(g, rel));
}

// Entries of one git source. Files are deny-checked as <repo>/<rel>; a denied folder is counted once, as in a walk.
// As for a dir root, the rules on absolute paths are tested on the repo's real spelling too, so a repo reached through
// a link or junction in a parent folder cannot reach an always-denied folder under another name.
function gitEntries(src, deny, stats) {
  const check = require('./walk').checkerFor(deny, src.repo);
  const s = stats || {};
  if (!s.denied) s.denied = {};
  if (!s.files) s.files = {};
  const count = (rule) => { s.denied[rule] = (s.denied[rule] || 0) + 1; };
  const ref = src.ref || 'HEAD';
  const folderRule = new Map();
  const deniedFolder = (rel) => {
    let at = rel.indexOf('/');
    while (at >= 0) {
      const dir = rel.slice(0, at);
      let rule = folderRule.get(dir);
      if (rule === undefined) {
        rule = check(path.join(src.repo, dir), dir, true);
        folderRule.set(dir, rule);
        if (rule) count(rule);
      }
      if (rule) return true;
      at = rel.indexOf('/', at + 1);
    }
    return false;
  };
  checkSource(src.repo, ref);
  const out = [];
  for (const item of lsTree(src.repo, ref)) {
    if (item.mode === '120000') continue;
    const rel = item.path;
    if (deniedFolder(rel)) continue;
    const included = anyMatch(src.include, rel);
    if (!included && !anyMatch(src.headers, rel)) continue;
    const rule = check(path.join(src.repo, rel), rel, false);
    if (rule) { count(rule); continue; }
    out.push({
      source: effectiveSource(src, rel), sourceName: src.name, kind: 'git', repo: src.repo, ref, rel,
      abs: `${src.repo}@${ref}:${rel}`, blob: item.blob, size: item.size, isHeader: !included,
    });
  }
  s.files[src.name] = (s.files[src.name] || 0) + out.length;
  return out;
}

module.exports = { lsTree, catFiles, commitTimes, gitEntries, checkSource };
