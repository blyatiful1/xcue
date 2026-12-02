'use strict';
// Error log and pointer log under <XCUE_HOME>/logs (sections 4, 10). Nothing here ever throws: a hook that fails
// to log must still exit quietly.

const fs = require('fs');
const path = require('path');
const config = require('./config');

const MAX_BYTES = 10 * 1024 * 1024;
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

function append(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* no file yet */ }
  if (size > MAX_BYTES) fs.renameSync(file, file + '.1');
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
  MAX_BYTES, isDry, logsDir, errorFile, pointerFile, error, pointer, readPointers, readErrors,
};
