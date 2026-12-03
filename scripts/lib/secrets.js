'use strict';
// Secret scan (section 5.6). Patterns need key-shaped content after the prefix, so prose that only names a
// key format stays findable. Every pattern is linear: no nested quantifiers, and a fixed prefix or only bounded repeats
// before the first unbounded one.

const B = '(?<![A-Za-z0-9_-])'; // the prefix must start a token, so "risk-assessment..." is not "sk-..."

// A token also starts after an escape that ends in a letter or digit: a URL-encoded character (key%3Dsk-...), a JSON or
// C escape (\nsk-..., \u003dsk-...), and after one to four underscores that follow no letter, digit, _ or - (__sk-...__,
// Markdown bold or italic). Text that holds one is scanned a second time with each such escape blanked out (same
// length, so indexes and line numbers stay), which keeps B a single look-behind: an alternation of look-behinds at the
// start of every pattern made a scan fifty times slower.
const ESCAPES = /%[0-9A-Fa-f]{2}|\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|[a-z])|(?<![A-Za-z0-9_-])_{1,4}/g;
const MAY_ESCAPE = /[%\\_]/;

function unescaped(text) {
  if (!MAY_ESCAPE.test(text)) return null;
  const out = text.replace(ESCAPES, (m) => ' '.repeat(m.length));
  return out === text ? null : out;
}

// Names are stable: secret_hit rows and verify output carry them. New shapes get new names.
const PATTERNS = [
  // PEM (RSA, EC, OPENSSH, ENCRYPTED ...) and OpenPGP armour (PGP PRIVATE KEY BLOCK).
  ['private-key', /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g],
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
  // URL-encoded separators (%22, %27, %20, %3A, %3D) count too; a separator never starts with a value character.
  ['client-secret', /client_secret(?:["'\s:=]|%(?:2[027]|3[AaDd]))+[A-Za-z0-9_-]{8,}/g],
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
  // 0.1.2. A PuTTY key file's first line; the rest of the file is a block (keySpans).
  ['putty-key', /PuTTY-User-Key-File-[0-9]{1,3}: *[A-Za-z0-9@.-]{3,}/g],
  // A minisign or rsign (Tauri updater) secret key file: this comment line, then the key line (keySpans). Signatures
  // ("untrusted comment: signature from minisign secret key") and public keys do not match.
  ['minisign-key', /untrusted comment: (?:rsign|minisign) (?:encrypted )?secret key/g],
  // The same file in base64, as TAURI_SIGNING_PRIVATE_KEY holds it: the encoded comment line names a secret key.
  ['minisign-key-b64', new RegExp(B + 'dW50cnVzdGVkIGNvbW1lbnQ6I(?:HJzaWdu|G1pbmlzaWdu)I'
    + '(?:GVuY3J5cHRlZCBzZWNyZXQga2V5|HNlY3JldCBrZXk)', 'g')],
  ['supabase-secret', new RegExp(B + 'sb_secret_[A-Za-z0-9_-]{20,}', 'g')],
  ['stripe-webhook-secret', new RegExp(B + 'whsec_[A-Za-z0-9+/=]{24,}', 'g')],
  // A webhook URL is its own credential: anyone who has it can post. The id and token make it key-shaped.
  ['discord-webhook', /discord(?:app)?\.com\/api\/webhooks\/[0-9]{15,22}\/[A-Za-z0-9_-]{40,}/g],
  ['slack-webhook', /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9]{8,}\/[A-Za-z0-9_/-]{16,}/g],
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

function firstHit(text, patterns) {
  for (const [name, re] of patterns || PATTERNS) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) return { pattern: name, index: m.index };
  }
  return null;
}

// Returns the first hit as { pattern, index } or null. Values are never returned.
function scan(text, patterns) {
  if (!text) return null;
  const hit = firstHit(text, patterns);
  if (hit) return hit;
  const plain = unescaped(text);
  return plain ? firstHit(plain, patterns) : null;
}

function allHits(text, patterns, hits, seen) {
  for (const [name, re] of patterns || PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const key = name + '\u0000' + m.index;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({ pattern: name, index: m.index });
      }
      if (m[0].length === 0) re.lastIndex++;
    }
  }
}

// All hits, for verify.
function scanAll(text, patterns) {
  const hits = [];
  if (!text) return hits;
  const seen = new Set();
  allHits(text, patterns, hits, seen);
  const plain = unescaped(text);
  if (plain) allHits(plain, patterns, hits, seen);
  return hits;
}

// ---- private-key blocks ----

// Only the first line of a key block matches a pattern; its base64 body matches none line by line, and a block of a
// few kilobytes spans several chunks. These find the whole block so that no chunk of it is stored. Three kinds:
// PEM and OpenPGP armour (BEGIN to END), PuTTY key files (the PuTTY-User-Key-File line to Private-MAC) and minisign
// or rsign secret key files (the comment line and the key line after it).
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_MARK = /PRIVATE KEY(?: BLOCK)?-----/;
// PEM headers and OpenPGP armour headers.
const KEY_HEADER = /^(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset|MessageID):/;
const PPK_BEGIN = /PuTTY-User-Key-File-[0-9]{1,3}:/;
const PPK_END = /Private-(?:MAC|Hash):/;
// Encryption, Comment, Public-Lines, Private-Lines, Key-Derivation, Argon2-* and the other "Name: value" lines.
const PPK_HEADER = /^[A-Za-z0-9-]{1,40}:/;
const MINISIGN = /untrusted comment: (?:rsign|minisign) (?:encrypted )?secret key/;
const BASE64_RUN = /[A-Za-z0-9+/=]{20,}/;
const BASE64_LINE = /^[A-Za-z0-9+/=]+$/;
// The cheap test a caller makes before keySpans walks every line.
const ANY_BLOCK = /PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-|untrusted comment: (?:rsign|minisign)/;

// A line that can sit inside a key block: blank, a header of the block's kind, or base64 (possibly quoted, indented or
// prefixed).
function keyBody(line, kind) {
  const t = line.trim();
  if (t === '' || BASE64_RUN.test(t) || BASE64_LINE.test(t)) return true;
  return kind === 'ppk' ? PPK_HEADER.test(t) : KEY_HEADER.test(t);
}

// True when text may hold a key block, so a caller can skip keySpans for the many docs that hold none.
function mayHoldKey(text) {
  return typeof text === 'string' && ANY_BLOCK.test(text);
}

// The PEM and OpenPGP blocks of one line: BEGIN and END can alternate within it (a key in a JSON string with escaped
// newlines). Returns the new open line (0 when closed) and pushes closed spans.
function pemLine(line, i, open, spans) {
  let pos = 0;
  let at = open;
  for (;;) {
    const re = at ? KEY_END : KEY_BEGIN;
    re.lastIndex = pos;
    const m = re.exec(line);
    if (!m) break;
    pos = m.index + m[0].length;
    if (at) {
      spans.push([at, i + 1, 'private-key']);
      at = 0;
    } else at = i + 1;
  }
  return at;
}

// Line spans [start, end, pattern] (1-based, inclusive) of key blocks in lines (a file split at newlines, CR removed).
// A PEM or OpenPGP block runs from its BEGIN line to its END line, a PuTTY key from its first line to its Private-MAC
// line. Without an end line the block ends before the first line that is not key body, so prose that only quotes a
// first line does not take the rest of the file with it. A minisign key is its comment line and the next line that is
// not blank.
function keySpans(lines) {
  const spans = [];
  let open = 0;
  let kind = null;
  const close = (end) => {
    spans.push([open, end, kind === 'ppk' ? 'putty-key' : 'private-key']);
    open = 0;
    kind = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (open && kind === 'minisign') {
      if (line.trim() === '' && i + 1 - open < 3) continue;
      spans.push([open, line.trim() === '' ? i : i + 1, 'minisign-key']);
      open = 0;
      kind = null;
      continue;
    }
    if (open && kind === 'ppk') {
      if (PPK_END.test(line)) { close(i + 1); continue; }
      if (!keyBody(line, 'ppk')) close(i);
      else continue;
    }
    if (open && kind === 'pem' && !KEY_MARK.test(line) && !keyBody(line, 'pem')) close(i);
    if (!open && PPK_BEGIN.test(line)) {
      open = i + 1;
      kind = 'ppk';
      if (PPK_END.test(line)) close(i + 1);
      continue;
    }
    if (!open && MINISIGN.test(line)) {
      open = i + 1;
      kind = 'minisign';
      continue;
    }
    if (!KEY_MARK.test(line)) continue;
    open = pemLine(line, i, open, spans);
    kind = open ? 'pem' : null;
  }
  if (open) {
    if (kind === 'minisign') spans.push([open, open, 'minisign-key']);
    else close(lines.length);
  }
  return spans;
}

// A short hash of a compiled pattern set: each name, source and flags. The index stores the one it was built with, and
// a pass that finds another rebuilds the index, so a doc indexed before a pattern existed (or was widened) loses the
// chunks that pattern now drops, although the doc itself did not change.
function signature(patterns) {
  const text = (patterns || PATTERNS).map(([name, re]) => `${name}\u0000${re.source}\u0000${re.flags}`).join('\u0001');
  return require('crypto').createHash('sha256').update(text).digest('hex').slice(0, 16);
}

module.exports = { PATTERNS, compile, scan, scanAll, keySpans, mayHoldKey, signature };
