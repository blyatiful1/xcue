'use strict';
// Incremental transcript scan for changed-since-read (sections 2.2, 6.5): which files this session read and which
// skills it loaded, with the time of the last read or write of each. Transcripts can be hundreds of MB, so the scan
// works on bytes and parses only the lines that can matter: assistant lines holding a "tool_use" block, and result
// lines that answer a tool_use it is waiting for.

const fs = require('fs');
const os = require('os');
const path = require('path');

const FIRST_BYTES = 64 * 1024 * 1024;
const BUDGET_MS = 3000;
const READ_BYTES = 8 * 1024 * 1024;
const FILE_KEYS = {
  Read: 'file_path', Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path',
};
// Candidates are paths the session read or loaded (section 2.2); a write only moves the time of a path read before.
const WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const NL = 0x0a;
const QUOTE = 0x22;
// Matches both the value "tool_use" and the key "tool_use_id". Inside a JSON string every quote is escaped, so
// these byte patterns only occur as real keys and values.
const MARK = Buffer.from('"tool_use');

function readAt(fd, buf, len, pos) {
  let n = 0;
  while (n < len) {
    const r = fs.readSync(fd, buf, n, len - n, pos + n);
    if (r === 0) break;
    n += r;
  }
  return n;
}

// The first line start at or after pos, or -1 when no newline follows.
function lineStartFrom(fd, pos, size) {
  if (pos <= 0) return 0;
  const buf = Buffer.allocUnsafe(64 * 1024);
  if (readAt(fd, buf, 1, pos - 1) === 1 && buf[0] === NL) return pos;
  for (let p = pos; p < size;) {
    const n = readAt(fd, buf, Math.min(buf.length, size - p), p);
    if (n === 0) break;
    const i = buf.subarray(0, n).indexOf(NL);
    if (i !== -1) return p + i + 1;
    p += n;
  }
  return -1;
}

function readId(buf, k, end) {
  while (k < end && (buf[k] === 0x20 || buf[k] === 0x3a)) k++;
  if (buf[k] !== QUOTE) return null;
  const s = k + 1;
  let e = s;
  while (e < end && e - s < 256 && buf[e] !== QUOTE && buf[e] !== 0x5c) e++;
  return buf[e] === QUOTE && e > s ? buf.toString('latin1', s, e) : null;
}

function skillName(v) {
  if (typeof v !== 'string') return null;
  const name = v.trim().replace(/^\//, '');
  // Plugin skills ("plugin:name") are not files of this user; separators or dots would leave the skills folder.
  if (!name || name === '.' || name === '..' || /[:/\\]/.test(name)) return null;
  return name;
}

// On a name in both folders Claude Code loads the personal skill (checked in 2.1.335): its personal folder is
// $CLAUDE_CONFIG_DIR, else ~/.claude, and its skills come before the project's.
function skillPath(name, ctx) {
  if (ctx.skillPaths.has(name)) return ctx.skillPaths.get(name);
  let found = null;
  for (const dir of [ctx.configDir, ctx.cwd && path.join(ctx.cwd, '.claude')]) {
    if (!dir) continue;
    const p = path.join(dir, 'skills', name, 'SKILL.md');
    if (fs.existsSync(p)) { found = p; break; }
  }
  ctx.skillPaths.set(name, found);
  return found;
}

function isWinPath(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);
}

// A drive-letter or UNC path, or a relative path read in a session whose cwd is one, resolves with Windows rules on
// every platform, as config.resolvePath does: on Windows that is path.resolve itself, elsewhere it keeps a Windows
// transcript readable (and testable).
function resolveIn(cwd, p) {
  if (isWinPath(p) || (isWinPath(cwd) && !p.startsWith('/'))) return path.win32.resolve(cwd, p);
  return path.resolve(cwd, p);
}

function targetOf(block, ctx) {
  const input = block.input && typeof block.input === 'object' ? block.input : null;
  if (!input) return null;
  const key = FILE_KEYS[block.name];
  if (key) {
    const p = input[key];
    if (typeof p !== 'string' || !p) return null;
    const file = resolveIn(ctx.cwd, p);
    return WRITES.has(block.name) ? { file, write: true } : { file };
  }
  if (block.name === 'Skill') {
    const name = skillName(input.skill);
    return name ? { skill: name } : null;
  }
  return null;
}

function bump(map, key, ms) {
  if (!(map[key] >= ms)) map[key] = ms;
}

// A path read or loaded before (a key of state.touched). On win32, where paths are case-insensitive, a path under
// another letter case (a lower-case drive letter in Claude's tool input) finds the key it was stored under; the
// folded map is built from the saved keys on the first miss and then kept up to date by touch().
function touchedKey(ctx, file) {
  const { touched } = ctx.state;
  if (Object.hasOwn(touched, file)) return file;
  if (process.platform !== 'win32') return null;
  if (!ctx.folded) {
    ctx.folded = new Map();
    for (const k of Object.keys(touched)) ctx.folded.set(k.toLowerCase(), k);
  }
  return ctx.folded.get(file.toLowerCase()) || null;
}

function touch(ctx, key, ms) {
  bump(ctx.state.touched, key, ms);
  if (ctx.folded) ctx.folded.set(key.toLowerCase(), key);
}

function record(ctx, t, ms) {
  if (!Number.isFinite(ms)) return;
  const { state, stats } = ctx;
  if (t.file) {
    // A write only moves the time of a path read before, under the spelling it was read with. A read is kept only
    // when its path can be an indexed doc (opts.keep), so a denied path is never stored.
    const key = t.write ? touchedKey(ctx, t.file) : ctx.keep && !ctx.keep(t.file) ? null : t.file;
    if (!key) return;
    touch(ctx, key, ms);
    stats.touches++;
    return;
  }
  const p = skillPath(t.skill, ctx);
  if (!p) return;
  const prev = state.skills[t.skill];
  state.skills[t.skill] = { path: p, ms: prev && prev.path === p && prev.ms > ms ? prev.ms : ms };
  touch(ctx, p, ms);
  stats.skills++;
}

function handleLine(buf, ls, le, base, use, ids, ctx) {
  let obj;
  try {
    obj = JSON.parse(buf.toString('utf8', ls, le));
  } catch {
    return;
  }
  ctx.stats.parsed++;
  if (!obj || typeof obj !== 'object' || obj.isSidechain === true) return;
  const content = obj.message && Array.isArray(obj.message.content) ? obj.message.content : null;
  if (!content) return;
  const ms = Date.parse(obj.timestamp);
  if (use && obj.type === 'assistant') {
    for (const b of content) {
      if (!b || b.type !== 'tool_use') continue;
      const t = targetOf(b, ctx);
      if (!t) continue;
      if (typeof b.id === 'string' && b.id) ctx.pending.set(b.id, { ...t, ms, at: base + ls });
      else record(ctx, t, ms);
    }
  }
  if (ids && obj.type === 'user') {
    for (const b of content) {
      if (!b || b.type !== 'tool_result') continue;
      const p = ctx.pending.get(b.tool_use_id);
      if (!p) continue;
      ctx.pending.delete(b.tool_use_id);
      // A failed Read or Edit left nothing in the context.
      if (b.is_error === true) continue;
      record(ctx, p, Number.isFinite(ms) ? ms : p.ms);
    }
  }
}

// Scan the complete lines in buf[0, end). Returns how many bytes were consumed; less than end when the time budget
// ran out (always a line boundary).
function scanLines(buf, end, base, ctx) {
  let i = buf.indexOf(MARK);
  let ls = 0;
  let le = -1;
  let use = false;
  let ids = null;
  while (i !== -1 && i < end) {
    if (i > le) {
      if (use || ids) {
        handleLine(buf, ls, le, base, use, ids, ctx);
        if (Date.now() >= ctx.deadline) return le + 1;
      }
      ls = buf.lastIndexOf(NL, i) + 1;
      le = buf.indexOf(NL, i);
      use = false;
      ids = null;
    }
    const j = i + MARK.length;
    if (buf[j] === QUOTE) {
      use = true;
    } else if (ctx.pending.size && j + 4 <= le && buf[j] === 0x5f && buf[j + 1] === 0x69 && buf[j + 2] === 0x64
      && buf[j + 3] === QUOTE) {
      const id = readId(buf, j + 4, le);
      if (id && ctx.pending.has(id)) (ids || (ids = [])).push(id);
    }
    i = buf.indexOf(MARK, j);
  }
  if (use || ids) handleLine(buf, ls, le, base, use, ids, ctx);
  return end;
}

function nonNeg(v, dflt) {
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

// Paths below a dir source's root with "/" separators, or null when file is not below root. Windows rules (no letter
// case, either separator) on win32 or for Windows paths, as the walk applies them there.
function relBelow(file, root) {
  const win = process.platform === 'win32' || isWinPath(file) || isWinPath(root);
  const P = win ? path.win32 : path.posix;
  const rel = P.relative(root, file);
  // Only a ".." segment leads out, so "..plan.md" is inside, as in config.isUnder.
  if (!rel || rel === '..' || rel.startsWith('..' + P.sep) || P.isAbsolute(rel)) return null;
  return win ? rel.replace(/\\/g, '/') : rel;
}

function sameFile(a, b) {
  const win = process.platform === 'win32' || isWinPath(a) || isWinPath(b);
  return win ? path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase() : a === b;
}

// Whether the walk takes rel in a dir source by its folders and globs (recursive, includeDirs, include, headers).
function inDirSource(src, rel) {
  const { headerFlag } = require('./walk');
  const { matchRel } = require('./deny');
  const parts = rel.split('/');
  if (parts.length > 1) {
    if (!src.recursive) return false;
    const dirs = Array.isArray(src.includeDirs) ? src.includeDirs : [];
    if (dirs.length && !dirs.some((g) => matchRel(g, parts[0]))) return false;
  }
  return headerFlag(src, rel) !== null;
}

function isLink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// Whether two real spellings name the same path: letter case and the other Windows spellings folded on win32, exact
// elsewhere, where two names differing in case are two files (one may be a link to the other).
function sameReal(a, b) {
  const { normPath } = require('./deny');
  return process.platform === 'win32' ? normPath(a) === normPath(b) : path.normalize(a) === path.normalize(b);
}

// keep(abs) for scan: true when a pass could index the path, that is when it lies in a dir or file source as the walk
// takes it and the walk's deny rules allow it (git sources are read at a ref, never from these paths). Only such a
// path can be a changed doc, so a session file keeps no other path: none that is denied, and touched stays bounded
// by the sources. opts.always: the paths the indexer also denies always (the eval question sets).
// As in the walk, a source root or file is also checked by its real spelling (a link or junction in a parent folder,
// an 8.3 name): one realpath per source, made on first use. And as the walk and resolveFile, it never takes a path
// that passes through a link or junction below the root (a link to ~/.claude under the root, a session folder linked
// into memory): the path's real spelling must be the root's real spelling followed by rel. That costs one realpath
// per Read path the lexical rules keep, once per scan; a path that does not exist yet is compared below its deepest
// existing folder, and the rest of it by the lexical rules.
function keeper(cfg, opts = {}) {
  const walk = require('./walk');
  const { makeDeny, realSpelling } = require('./deny');
  const deny = makeDeny(cfg, { always: opts.always });
  const sources = ((cfg && cfg.sources) || []).filter((s) => s && (s.kind === 'dir' || s.kind === 'file'));
  const cache = new Map();
  const checks = new Map();
  const roots = new Map();
  // A root that is not absolute on this platform (a Windows path read on Linux) has no real spelling here.
  const checkOf = (root) => {
    if (!checks.has(root)) {
      checks.set(root, path.isAbsolute(root) ? walk.checkerFor(deny, root) : (a, r, d) => deny.check(a, r, d));
    }
    return checks.get(root);
  };
  // {link, real} per root: a root that is itself a link is never walked; real is null when it has no real spelling
  // here (missing, or a Windows path read on Linux), and then the lexical rules decide.
  const rootOf = (root) => {
    if (!roots.has(root)) {
      const here = path.isAbsolute(root);
      roots.set(root, { link: here && isLink(root), real: here && fs.existsSync(root) ? realSpelling(root) : null });
    }
    return roots.get(root);
  };
  const noLinkBelow = (root, abs, rel) => {
    const r = rootOf(root);
    if (r.link) return false;
    if (!r.real || !path.isAbsolute(abs)) return true;
    const real = realSpelling(abs);
    return !real || sameReal(real, path.join(r.real, ...rel.split('/')));
  };
  const decide = (abs) => {
    for (const src of sources) {
      if (src.kind === 'file') {
        if (!sameFile(abs, src.path)) continue;
        // A file source that is itself a link is never read (walk counts it as 'symlink').
        if (path.isAbsolute(src.path)) return !isLink(src.path) && !walk.fileDenied(deny, src.path);
        return deny.check(src.path, path.win32.basename(src.path), false) === null;
      }
      const rel = relBelow(abs, src.root);
      if (rel === null || !inDirSource(src, rel) || checkOf(src.root)(abs, rel, false) !== null) continue;
      if (noLinkBelow(src.root, abs, rel)) return true;
    }
    return false;
  };
  // A hard-linked file is never read by a pass (walk counts it as 'hardlink'), so it is not kept either.
  const linked = (abs) => {
    if (!path.isAbsolute(abs)) return false;
    try {
      return walk.hardLinked(fs.statSync(abs));
    } catch {
      return false;
    }
  };
  return (abs) => {
    if (typeof abs !== 'string' || !abs) return false;
    if (!cache.has(abs)) cache.set(abs, decide(abs) && !linked(abs));
    return cache.get(abs);
  };
}

// Paths kept from an older state file (or a config since narrowed) that keep refuses are dropped; skill files stay.
function prune(state, keep) {
  const skillFiles = new Set(Object.values(state.skills).map((s) => s && s.path));
  for (const k of Object.keys(state.touched)) if (!skillFiles.has(k) && !keep(k)) delete state.touched[k];
}

// Scan file from state.offset and record into state.touched ({abs: ms}) and state.skills ({name: {path, ms}}).
// opts: {cwd, home, configDir, budgetMs, firstBytes, readBytes, keep}; cwd and keep are normally given (keep: see
// keeper). A first scan (from offset 0) of a file over firstBytes starts that many bytes before its end, within the
// hook's 5 s timeout; state.scanSkipped keeps how many bytes it never read. Returns {start, offset, bytes, parsed,
// touches, skills, skipped, stopped: 'eof' | 'budget' | 'missing'}.
function scan(file, state, opts = {}) {
  const t0 = Date.now();
  const firstBytes = Math.max(1, nonNeg(opts.firstBytes, FIRST_BYTES));
  const readBytes = Math.max(1, nonNeg(opts.readBytes, READ_BYTES));
  if (!state.touched || typeof state.touched !== 'object') state.touched = {};
  if (!state.skills || typeof state.skills !== 'object') state.skills = {};
  const keep = typeof opts.keep === 'function' ? opts.keep : null;
  if (keep) prune(state, keep);
  const stats = { start: 0, offset: 0, bytes: 0, parsed: 0, touches: 0, skills: 0, skipped: 0, stopped: 'eof' };
  const ctx = {
    state, stats, pending: new Map(), skillPaths: new Map(), folded: null, keep,
    cwd: opts.cwd || process.cwd(),
    configDir: opts.configDir || process.env.CLAUDE_CONFIG_DIR || path.join(opts.home || os.homedir(), '.claude'),
    deadline: t0 + nonNeg(opts.budgetMs, BUDGET_MS),
  };
  let offset = Number.isSafeInteger(state.offset) && state.offset > 0 ? state.offset : 0;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    stats.stopped = 'missing';
    stats.start = stats.offset = offset;
    return stats;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (offset > size) offset = 0;
    // A first scan (a new or a shrunk file) of a long transcript reads only its end; how much it skipped is kept, so
    // the compact record can show that reads before it are not candidates.
    const first = offset === 0;
    const from = first && size > firstBytes ? size - firstBytes : offset;
    const start = lineStartFrom(fd, from, size);
    if (start === -1) {
      // No complete line after `from` yet: resume there next time.
      state.offset = stats.start = stats.offset = from;
      if (first) state.scanSkipped = stats.skipped = from;
      return stats;
    }
    stats.start = start;
    if (first) state.scanSkipped = stats.skipped = start;
    let pos = start;
    let want = readBytes;
    let buf = Buffer.allocUnsafe(Math.max(1, Math.min(readBytes, size - start)));
    while (pos < size) {
      if (Date.now() >= ctx.deadline) { stats.stopped = 'budget'; break; }
      const len = Math.min(want, size - pos);
      if (buf.length < len) buf = Buffer.allocUnsafe(len);
      const n = readAt(fd, buf, len, pos);
      if (n === 0) break;
      const view = buf.subarray(0, n);
      const last = view.lastIndexOf(NL);
      if (last === -1) {
        if (pos + n >= size) break; // a partial last line stays for the next scan
        want *= 2; // one line longer than the buffer
        continue;
      }
      want = readBytes;
      const done = scanLines(view, last + 1, pos, ctx);
      stats.bytes += done;
      pos += done;
      if (done < last + 1) { stats.stopped = 'budget'; break; }
    }
    // A tool_use whose result is not in yet: start there next time, so its time comes from the result (a Write's
    // own change must not look like a change since it was read). Rewinding only past this scan's start keeps
    // every scan moving; otherwise the tool_use time is used.
    let end = pos;
    for (const p of ctx.pending.values()) {
      if (p.at > start) end = Math.min(end, p.at);
      else record(ctx, p, p.ms);
    }
    state.offset = stats.offset = end;
    return stats;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { FIRST_BYTES, BUDGET_MS, scan, skillName, keeper };
