'use strict';
// Secret scan (section 5.6). Patterns need key-shaped content after the prefix, so prose that only names a
// key format stays findable. Every pattern is linear: no nested quantifiers, and a fixed prefix or only bounded repeats
// before the first unbounded one.

const B = '(?<![A-Za-z0-9_-])'; // the prefix must start a token, so "risk-assessment..." is not "sk-..."

// Names are stable: secret_hit rows and verify output carry them. New shapes get new names.
const PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g],
  ['github-pat', new RegExp(B + 'ghp_[A-Za-z0-9]{36}', 'g')],
  ['github-fine-pat', new RegExp(B + 'github_pat_[A-Za-z0-9_]{60,}', 'g')],
  ['anthropic-key', new RegExp(B + 'sk-ant-[A-Za-z0-9_-]{20,}', 'g')],
  // Project, service-account and admin keys put a word and a dash after sk-, which the plain shape's class lacks, and
  // their body holds - and _.
  ['openai-key', new RegExp(B + 'sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})', 'g')],
  ['aws-access-key', new RegExp(B + 'AKIA[0-9A-Z]{16}', 'g')],
  ['slack-token', new RegExp(B + 'xox[abprs]-[A-Za-z0-9-]{10,}', 'g')],
  // The separator run is unbounded as in section 5.6, so column-aligned config lines match; it stays linear because
  // the literal prefix, the separators and the value share no character.
  ['client-secret', /client_secret["'\s:=]+[A-Za-z0-9_-]{8,}/g],
  ['jwt', new RegExp(B + 'eyJ[A-Za-z0-9_-]{20,}\\.', 'g')],
  ['google-oauth-secret', new RegExp(B + 'GOCSPX-[A-Za-z0-9_-]{20,}', 'g')],
  ['google-api-key', new RegExp(B + 'AIza[0-9A-Za-z_-]{35}', 'g')],
  // OAuth, user-to-server, server-to-server and refresh tokens; ghp_ keeps its own name.
  ['github-token', new RegExp(B + 'gh[ousr]_[A-Za-z0-9]{36}', 'g')],
  ['stripe-key', new RegExp(B + '[rs]k_(?:live|test)_[A-Za-z0-9]{16,}', 'g')],
  ['riot-key', new RegExp(B + 'RGAPI-' + [8, 4, 4, 4, 12].map((n) => `[0-9a-fA-F]{${n}}`).join('-'), 'g')],
  ['huggingface-token', new RegExp(B + 'hf_[A-Za-z0-9]{30,}', 'g')],
  // The user id in base64 (23 to 28 characters), a timestamp and an HMAC, joined by dots. The id is a decimal number,
  // so its first four characters encode three digits: M, N or O, then T, j, z or D, and so on. That keeps long
  // CamelCase names with dots out. Every repeat is bounded, so a long run costs a few dozen steps per token start.
  ['discord-bot-token', new RegExp(B + '[MNO][TjzD][AEIMQUYcgk][w-z0-5][A-Za-z0-9_-]{19,24}\\.[A-Za-z0-9_-]{6}\\.'
    + '[A-Za-z0-9_-]{27,40}', 'g')],
  ['gitlab-token', new RegExp(B + 'glpat-[A-Za-z0-9_-]{20,}', 'g')],
  ['npm-token', new RegExp(B + 'npm_[A-Za-z0-9]{36}', 'g')],
  // A PyPI token is a macaroon whose fixed start encodes the index's host (pypi.org or test.pypi.org).
  ['pypi-token', new RegExp(B + 'pypi-AgE(?:IcHlwaS5vcmc|NdGVzdC5weXBpLm9yZw)[A-Za-z0-9_-]{50,}', 'g')],
  ['sendgrid-key', new RegExp(B + 'SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}', 'g')],
  ['telegram-bot-token', new RegExp(B + '[0-9]{8,10}:AA[A-Za-z0-9_-]{33}', 'g')],
  ['xai-key', new RegExp(B + 'xai-[A-Za-z0-9]{20,}', 'g')],
];

function compile(extra) {
  const out = PATTERNS.slice();
  (extra || []).forEach((src, i) => {
    try {
      out.push([`extra-${i + 1}`, new RegExp(src, 'g')]);
    } catch {
      // A bad user pattern is reported by doctor; it never stops indexing.
    }
  });
  return out;
}

// Returns the first hit as { pattern, index } or null. Values are never returned.
function scan(text, patterns) {
  if (!text) return null;
  for (const [name, re] of patterns || PATTERNS) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) return { pattern: name, index: m.index };
  }
  return null;
}

// All hits, for verify.
function scanAll(text, patterns) {
  const hits = [];
  if (!text) return hits;
  for (const [name, re] of patterns || PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      hits.push({ pattern: name, index: m.index });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return hits;
}

// ---- private-key blocks ----

// Only the BEGIN line of a PEM block matches a pattern; its base64 body matches none line by line, and a block of a
// few kilobytes spans several chunks. These find the whole block so that no chunk of it is stored.
const KEY_BEGIN = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
const KEY_END = /-----END [A-Z ]{0,40}PRIVATE KEY-----/g;
const KEY_HEADER = /^(?:Proc-Type|DEK-Info|Comment):/;
const BASE64_RUN = /[A-Za-z0-9+/=]{20,}/;
const BASE64_LINE = /^[A-Za-z0-9+/=]+$/;

// A line that can sit inside a key block: blank, a PEM header, or base64 (possibly quoted, indented or prefixed).
function keyBody(line) {
  const t = line.trim();
  return t === '' || KEY_HEADER.test(t) || BASE64_RUN.test(t) || BASE64_LINE.test(t);
}

// Line spans [start, end] (1-based, inclusive) of private-key blocks in lines (a file split at newlines, CR removed):
// from a BEGIN line to its END line. Without an END line the block ends before the first line that is not key body,
// so prose that only quotes the BEGIN line does not take the rest of the file with it.
function keySpans(lines) {
  const spans = [];
  let open = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (open && !line.includes('PRIVATE KEY-----') && !keyBody(line)) {
      spans.push([open, i]);
      open = 0;
    }
    if (!line.includes('PRIVATE KEY-----')) continue;
    // BEGIN and END can alternate within one line (a key in a JSON string with escaped newlines).
    let pos = 0;
    for (;;) {
      const re = open ? KEY_END : KEY_BEGIN;
      re.lastIndex = pos;
      const m = re.exec(line);
      if (!m) break;
      pos = m.index + m[0].length;
      if (open) {
        spans.push([open, i + 1]);
        open = 0;
      } else open = i + 1;
    }
  }
  if (open) spans.push([open, lines.length]);
  return spans;
}

// A short hash of a compiled pattern set: each name, source and flags. The index stores the one it was built with, and
// a pass that finds another rebuilds the index, so a doc indexed before a pattern existed (or was widened) loses the
// chunks that pattern now drops, although the doc itself did not change.
function signature(patterns) {
  const text = (patterns || PATTERNS).map(([name, re]) => `${name}\u0000${re.source}\u0000${re.flags}`).join('\u0001');
  return require('crypto').createHash('sha256').update(text).digest('hex').slice(0, 16);
}

module.exports = { PATTERNS, compile, scan, scanAll, keySpans, signature };
