'use strict';
// Error log and pointer log under <XCUE_HOME>/logs (sections 4, 10). Nothing here ever throws: a hook that fails
// to log must still exit quietly.

const fs = require('fs');
const path = require('path');
const config = require('./config');

const MAX_BYTES = 10 * 1024 * 1024;
// A rotation takes milliseconds; a marker this old was left by a process that died while rotating.
const ROTATE_STALE_MS = 60 * 1000;
const MAX_MESSAGE = 2000;
const ERROR_FILE = 'xcue.log';
const POINTER_FILE = 'pointers.jsonl';

function isDry() {
  const v = process.env.XCUE_DRY;
  return !!v && v !== '0' && v.toLowerCase() !== 'false';
}

function logsDir(home) {
  return path.join(home || config.xcueHome(), 'logs');
}

function errorFile(home) {
  return path.join(logsDir(home), ERROR_FILE);
}

function pointerFile(home) {
  return path.join(logsDir(home), POINTER_FILE);
}

function sizeOf(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

// Takes the rotation marker, or false when another process holds it. A marker left by a process that died while
// rotating is removed once it is older than ROTATE_STALE_MS, and the marker is tried once more.
function takeMarker(marker) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.closeSync(fs.openSync(marker, 'wx'));
      return true;
    } catch (e) {
      // Anything but EEXIST (a marker being deleted on Windows answers EPERM) also means: do not rotate now.
      if (e.code !== 'EEXIST' || attempt > 0) return false;
    }
    let age = 0;
    try { age = Date.now() - fs.statSync(marker).mtimeMs; } catch { /* just removed by its holder */ }
    if (age <= ROTATE_STALE_MS) return false;
    try { fs.unlinkSync(marker); } catch { return false; }
  }
  return false;
}

// Two processes that both saw the file past the limit would both rename it, and the second rename would put the
// first one's fresh, small file over the rotated one. Only the holder of an exclusive marker rotates, after checking
// the size again; a process that finds the marker appends to the file as it is.
function rotate(file) {
  const marker = file + '.rotating';
  if (!takeMarker(marker)) return;
  try {
    // Another process may have rotated between this one's size check and its marker.
    if (sizeOf(file) > MAX_BYTES) fs.renameSync(file, file + '.1');
  } catch {
    // On Windows a reader without delete sharing makes the rename fail: the line still goes in, and a later append
    // rotates.
  } finally {
    try { fs.unlinkSync(marker); } catch { /* a stale-marker sweep took it */ }
  }
}

function append(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (sizeOf(file) > MAX_BYTES) rotate(file);
  fs.appendFileSync(file, text);
}

function flat(s) {
  return String(s).replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

// "TypeError: x is not a function (/path/file.js:12:5)": the first stack frame makes a hook error findable.
function describe(err) {
  if (err instanceof Error) {
    const name = err.name && err.name !== 'Error' ? err.name + ': ' : '';
    const frame = /\n\s+at (?:.*?\()?([^()\n]+:\d+:\d+)\)?/.exec(err.stack || '');
    return name + (err.message || '') + (frame ? ` (${frame[1]})` : '');
  }
  if (err && typeof err === 'object') {
    try { return JSON.stringify(err); } catch { return String(err); }
  }
  return String(err);
}

function error(home, where, err) {
  if (isDry()) return;
  try {
    const w = flat(where || '-').replace(/\s+/g, '_') || '-';
    let msg = flat(describe(err));
    if (msg.length > MAX_MESSAGE) msg = msg.slice(0, MAX_MESSAGE) + '...';
    append(errorFile(home), `${new Date().toISOString()} ${w} ${msg}\n`);
  } catch { /* logging must never fail a hook */ }
}

function pointer(home, record) {
  if (isDry()) return;
  try {
    const rec = record && typeof record === 'object' && !Array.isArray(record) ? record : {};
    const line = rec.time ? rec : { time: new Date().toISOString(), ...rec };
    append(pointerFile(home), JSON.stringify(line) + '\n');
  } catch { /* logging must never fail a hook */ }
}

function readLines(file) {
  const files = [file + '.1', file];
  const out = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) if (line.trim()) out.push(line);
  }
  return out;
}

// Pointer records at or after sinceMs (all when sinceMs is 0 or missing), the rotated file first. Bad lines are
// skipped.
function readPointers(home, sinceMs) {
  const out = [];
  try {
    for (const line of readLines(pointerFile(home))) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      if (sinceMs && !(Date.parse(rec.time) >= sinceMs)) continue;
      out.push(rec);
    }
  } catch { /* unreadable log: no records */ }
  return out;
}

// Error lines as {time, where, message}, for doctor's counts (e.g. where = 'fts-error').
function readErrors(home, sinceMs) {
  const out = [];
  try {
    for (const line of readLines(errorFile(home))) {
      const m = /^(\S+) (\S+) ?(.*)$/.exec(line);
      if (!m) continue;
      const t = Date.parse(m[1]);
      if (!Number.isFinite(t)) continue;
      if (sinceMs && !(t >= sinceMs)) continue;
      out.push({ time: m[1], where: m[2], message: m[3] });
    }
  } catch { /* unreadable log: no records */ }
  return out;
}

module.exports = {
  MAX_BYTES, ROTATE_STALE_MS, isDry, logsDir, errorFile, pointerFile, error, pointer, readPointers, readErrors,
};
