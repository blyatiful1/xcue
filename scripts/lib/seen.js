'use strict';
// Per-session state (section 6.5): pointers given this epoch, characters injected, the epoch number, and the
// transcript scan state of changed-since-read (section 2.2). One JSON file per session under <indexDir>/sessions.

const fs = require('fs');
const path = require('path');
const { isDry } = require('./log');

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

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
    v: 1, session: String(sessionId == null ? '' : sessionId), epoch: 0, chars: 0, pointers: [], offset: 0,
    touched: {}, skills: {}, reported: {}, updated: null,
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
  st.offset = count(raw.offset);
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

// After a compaction or /clear the pointers given before are gone from the context, so they may be given again.
function newEpoch(state) {
  state.epoch = count(state.epoch) + 1;
  state.pointers = [];
  state.chars = 0;
  return state;
}

// Remove session files (and stray tmp files) not written for maxAgeMs. Returns how many were removed.
function cleanup(indexDir, maxAgeMs = MAX_AGE_MS) {
  if (isDry()) return 0;
  const dir = sessionsDir(indexDir);
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.mtimeMs >= cutoff) continue;
      fs.unlinkSync(file);
      removed++;
    } catch { /* raced with another process */ }
  }
  return removed;
}

module.exports = { MAX_AGE_MS, sanitize, sessionsDir, fileFor, fresh, load, save, newEpoch, cleanup };
