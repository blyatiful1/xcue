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

// On a name in both folders Claude Code loads the personal skill (checked in 2.1.334): its personal folder is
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

function targetOf(block, ctx) {
  const input = block.input && typeof block.input === 'object' ? block.input : null;
  if (!input) return null;
  const key = FILE_KEYS[block.name];
  if (key) {
    const p = input[key];
    if (typeof p !== 'string' || !p) return null;
    const file = path.resolve(ctx.cwd, p);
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
    // A write only moves the time of a path read before, under the spelling it was read with.
    const key = t.write ? touchedKey(ctx, t.file) : t.file;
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

// Scan file from state.offset and record into state.touched ({abs: ms}) and state.skills ({name: {path, ms}}).
// opts: {cwd, home, configDir, budgetMs, firstBytes, readBytes}; only cwd is normally given. Returns
// {start, offset, bytes, parsed, touches, skills, stopped: 'eof' | 'budget' | 'missing'}.
function scan(file, state, opts = {}) {
  const t0 = Date.now();
  const firstBytes = Math.max(1, nonNeg(opts.firstBytes, FIRST_BYTES));
  const readBytes = Math.max(1, nonNeg(opts.readBytes, READ_BYTES));
  if (!state.touched || typeof state.touched !== 'object') state.touched = {};
  if (!state.skills || typeof state.skills !== 'object') state.skills = {};
  const stats = { start: 0, offset: 0, bytes: 0, parsed: 0, touches: 0, skills: 0, stopped: 'eof' };
  const ctx = {
    state, stats, pending: new Map(), skillPaths: new Map(), folded: null,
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
    const from = offset === 0 && size > firstBytes ? size - firstBytes : offset;
    const start = lineStartFrom(fd, from, size);
    if (start === -1) {
      // No complete line after `from` yet: resume there next time.
      state.offset = stats.start = stats.offset = from;
      return stats;
    }
    stats.start = start;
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

module.exports = { FIRST_BYTES, BUDGET_MS, scan, skillName };
