'use strict';
// Per-session state (section 6.5): pointers given this epoch, characters injected, the epoch number, the prompts
// searched this epoch (as hashes, never text), and the transcript scan state of changed-since-read (section 2.2). One
// JSON file per session under <indexDir>/sessions.

const fs = require('fs');
const path = require('path');
const { isDry } = require('./log');

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
// Prompt hashes kept per epoch. A weeks-long epoch holds hourly check-ins and the person's prompts; the oldest hash
// goes first, so a prompt repeated within the last MAX_PROMPTS stays a repeat and the file stays small (17 bytes each).
const MAX_PROMPTS = 2000;
const PROMPT_KEY = /^[0-9a-f]{16}$/;
// The session's random key for the prompt keys: 16 bytes, as 32 hex characters.
const SALT = /^[0-9a-f]{32}$/;

function sanitize(sessionId) {
  const s = String(sessionId == null ? '' : sessionId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
  return s || '_';
}

function sessionsDir(indexDir) {
  return path.join(indexDir, 'sessions');
}

function fileFor(indexDir, sessionId) {
  return path.join(sessionsDir(indexDir), sanitize(sessionId) + '.json');
}

function fresh(sessionId) {
  return {
    v: 1, session: String(sessionId == null ? '' : sessionId), epoch: 0, chars: 0, pointers: [], prompts: [],
    salt: null, offset: 0, scanSkipped: 0, touched: {}, skills: {}, reported: {}, updated: null,
  };
}

function count(v) {
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function msMap(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, ms] of Object.entries(v)) if (Number.isFinite(ms)) out[k] = ms;
  return out;
}

// A missing, unreadable or foreign file gives a fresh state; a session never fails on its own bookkeeping.
function load(indexDir, sessionId) {
  const st = fresh(sessionId);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(fileFor(indexDir, sessionId), 'utf8'));
  } catch {
    return st;
  }
  // Two ids can sanitise to the same name; the stored id tells them apart.
  if (!raw || raw.v !== 1 || raw.session !== st.session) return st;
  st.epoch = count(raw.epoch);
  st.chars = count(raw.chars);
  st.pointers = Array.isArray(raw.pointers) ? raw.pointers.filter((p) => typeof p === 'string') : [];
  // Keys made without the session's salt (a state written before it existed) can match nothing: they are dropped.
  st.salt = typeof raw.salt === 'string' && SALT.test(raw.salt) ? raw.salt : null;
  st.prompts = st.salt && Array.isArray(raw.prompts)
    ? raw.prompts.filter((p) => typeof p === 'string' && PROMPT_KEY.test(p)) : [];
  st.offset = count(raw.offset);
  st.scanSkipped = count(raw.scanSkipped);
  st.touched = msMap(raw.touched);
  st.reported = msMap(raw.reported);
  if (raw.skills && typeof raw.skills === 'object' && !Array.isArray(raw.skills)) {
    for (const [name, s] of Object.entries(raw.skills)) {
      if (s && typeof s.path === 'string' && Number.isFinite(s.ms)) st.skills[name] = { path: s.path, ms: s.ms };
    }
  }
  st.updated = typeof raw.updated === 'string' ? raw.updated : null;
  return st;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows refuses a rename over a file another process has open for a moment; retry briefly.
function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      sleep(25);
    }
  }
}

// Write tmp + rename, so a reader never sees half a file. Returns false under XCUE_DRY (nothing written).
function save(indexDir, state) {
  if (isDry()) return false;
  const file = fileFor(indexDir, state.session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  state.updated = new Date().toISOString();
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state));
    renameRetry(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  return true;
}

// After a compaction or /clear the pointers given before are gone from the context, so they may be given again, and
// a prompt searched before may be searched again. The salt stays: it belongs to the session, not the epoch.
function newEpoch(state) {
  state.epoch = count(state.epoch) + 1;
  state.pointers = [];
  state.prompts = [];
  state.chars = 0;
  return state;
}

// The session's salt for promptKey, made on first use and saved with the state (section 6.5).
function saltOf(state) {
  if (typeof state.salt !== 'string' || !SALT.test(state.salt)) {
    state.salt = require('crypto').randomBytes(16).toString('hex');
    // Keys made under another salt can match nothing now.
    state.prompts = [];
  }
  return state.salt;
}

// The key of a prompt for the repeat rule (section 2.4): HMAC-SHA256 of the normalized text under the session's
// random salt, first 16 hex characters. Never the text: a prompt can hold pasted secrets. The rule needs equal keys
// within one session only, so the salt keeps the same prompt from having the same key in two sessions (a session file
// cannot be linked to another by its prompts) and rules out a precomputed table of short prompts; it does not stop
// someone who holds the session file from testing guesses one by one. Normalized: trimmed, every run of white space
// one space. Claude Code 2.1.335 fires a scheduled task with its stored prompt as is (the fire time goes into a
// separate scheduled_task_fire row of the transcript, not into the prompt), so the repeats of a check-in have equal
// keys.
function promptKey(text, salt) {
  if (typeof salt !== 'string' || !SALT.test(salt)) throw new TypeError('promptKey needs a 32-hex-character salt');
  const norm = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  const mac = require('crypto').createHmac('sha256', Buffer.from(salt, 'hex'));
  return mac.update(norm, 'utf8').digest('hex').slice(0, 16);
}

function isRepeat(state, key) {
  return Array.isArray(state.prompts) && state.prompts.includes(key);
}

// Adds key to this epoch's prompts, dropping the oldest past MAX_PROMPTS.
function addPrompt(state, key) {
  if (!Array.isArray(state.prompts)) state.prompts = [];
  if (state.prompts.includes(key)) return state;
  state.prompts.push(key);
  if (state.prompts.length > MAX_PROMPTS) state.prompts.splice(0, state.prompts.length - MAX_PROMPTS);
  return state;
}

// The names this module writes, and no other: fileFor gives <sanitized id>.json, save writes it through
// <that name>.<pid>.<up to 8 base-36 characters>.tmp. cleanup deletes nothing else: indexDir is a configured folder,
// and its "sessions" folder may hold another program's files (Claude Code keeps one of that name in its config folder).
const SESSION_FILE = /^[A-Za-z0-9_-]{1,128}\.json$/;
const TEMP_FILE = /^[A-Za-z0-9_-]{1,128}\.json\.\d{1,10}\.[0-9a-z]{0,8}\.tmp$/;
// A state file is far smaller; a larger file is not read and stays.
const MAX_STATE_BYTES = 64 * 1024 * 1024;

// Whether the file holds a session state as save writes it under that name: version 1, a session id that sanitises
// to the file's name, and the counters and lists of fresh(). Anything else (another program's JSON, a file that does
// not parse) is not xcue's to delete.
function isOwnState(file, name, size) {
  if (size > MAX_STATE_BYTES) return false;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) && raw.v === 1
    && typeof raw.session === 'string' && sanitize(raw.session) + '.json' === name
    && Number.isFinite(raw.epoch) && Number.isFinite(raw.chars) && Array.isArray(raw.pointers)
    && typeof raw.updated === 'string';
}

const STATE_HEAD = '{"v":1,"session":"';

// A stray temp file is ours when it is empty (a write that failed first) or starts as save() writes the state of the
// session its name names; a file of another program with a name of the same shape is left alone.
function isOwnTemp(file, name, size) {
  if (size === 0) return true;
  if (size > MAX_STATE_BYTES) return false;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  // A write cut off before the session name is ours too: its text is a prefix of what every state starts with.
  if (STATE_HEAD.startsWith(text)) return true;
  const m = /^\{"v":1,"session":("(?:[^"\\]|\\.)*")/.exec(text);
  if (!m) return false;
  try {
    return sanitize(JSON.parse(m[1])) + '.json' === name.slice(0, name.indexOf('.json.') + 5);
  } catch {
    return false;
  }
}

// Remove session files (and stray tmp files) not written for maxAgeMs: only files named as this module names them,
// and only when their content is ours (isOwnState, isOwnTemp). Returns how many were removed.
function cleanup(indexDir, maxAgeMs = MAX_AGE_MS) {
  if (isDry()) return 0;
  const dir = sessionsDir(indexDir);
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of names) {
    const state = SESSION_FILE.test(name);
    if (!state && !TEMP_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.mtimeMs >= cutoff) continue;
      if (state ? !isOwnState(file, name, st.size) : !isOwnTemp(file, name, st.size)) continue;
      fs.unlinkSync(file);
      removed++;
    } catch { /* raced with another process */ }
  }
  return removed;
}

module.exports = {
  MAX_AGE_MS, MAX_PROMPTS, sanitize, sessionsDir, fileFor, fresh, load, save, newEpoch, saltOf, promptKey, isRepeat,
  addPrompt, cleanup,
};
