'use strict';
// Hook input and output, prompt classification (section 2.4) and the A/B arm (section 10, gate 7).

const { DEFAULTS } = require('./config');

// Resolves to the hook input object; {} for empty input or a terminal. Rejects on invalid JSON with an error that
// quotes none of the input.
function readInput(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    if (stream.isTTY) { resolve({}); return; }
    const chunks = [];
    stream.on('data', (c) => chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c));
    stream.on('error', reject);
    stream.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '').trim();
      if (!text) { resolve({}); return; }
      let v;
      try {
        v = JSON.parse(text);
      } catch {
        // V8's message quotes the input, and the input is the prompt: the error that gets logged carries no text.
        reject(new Error(`hook input is not valid JSON (${String(Buffer.byteLength(text, 'utf8'))} bytes)`));
        return;
      }
      resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    });
  });
}

// Print the hookSpecificOutput JSON. Prints nothing for an empty text. Resolves once the write is flushed, so a
// caller that exits explicitly can wait for it.
function emit(eventName, text, out = process.stdout) {
  if (typeof text !== 'string' || text === '') return Promise.resolve(false);
  const data = JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: text } }) + '\n';
  return new Promise((resolve) => {
    // A closed pipe must not turn into an uncaught error and a non-zero exit.
    if (typeof out.listenerCount === 'function' && out.listenerCount('error') === 0) out.on('error', () => {});
    out.write(data, () => resolve(true));
  });
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function startsWithTag(text, tags) {
  const head = text.trimStart();
  if (head[0] !== '<') return false;
  for (const raw of tags) {
    const tag = String(raw).replace(/[<>/\s]/g, '');
    if (tag && new RegExp('^<' + escapeRe(tag) + '(?=[\\s>/])', 'i').test(head)) return true;
  }
  return false;
}

// 'subagent' | 'notification' | 'slash' | 'empty' | 'prompt'. Only 'prompt' is searched; with
// hook.notifications 'on', notifications are searched too and come back as 'prompt'.
function classify(input, cfg) {
  const inp = input && typeof input === 'object' ? input : {};
  if (inp.agent_id) return 'subagent';
  const text = typeof inp.prompt === 'string' ? inp.prompt : '';
  if (!text.trim()) return 'empty';
  const hook = (cfg && cfg.hook) || DEFAULTS.hook;
  const tags = Array.isArray(hook.skipTags) ? hook.skipTags : DEFAULTS.hook.skipTags;
  if (text.includes('<task-notification>') || startsWithTag(text, tags)) {
    return hook.notifications === 'on' ? 'prompt' : 'notification';
  }
  // A command name has no second slash; "/home/me/notes.md explain" is a typed prompt.
  if (/^\/[^\s/]+(\s|$)/.test(text.trimStart())) return 'slash';
  return 'prompt';
}

// FNV-1a, 32 bits, over the UTF-8 bytes.
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(String(s), 'utf8')) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function arm(cfg, sessionId) {
  if (!(cfg && cfg.hook && cfg.hook.ab)) return 'on';
  return fnv1a(sessionId == null ? '' : sessionId) % 2 === 0 ? 'on' : 'off';
}

module.exports = { readInput, emit, classify, arm, fnv1a };
