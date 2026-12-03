'use strict';
// Secret scan (section 5.6). Patterns need key-shaped content after the prefix, so prose that only names a
// key format stays findable. Every pattern is linear: no nested quantifiers, and a fixed prefix or only bounded repeats
// before the first unbounded one.

// Two token boundaries. Each is a single look-behind (see `unescaped` below for why).
// B, strict: for a short or ambiguous prefix (plain sk-, SG., tk_, a Discord or Telegram id), which must not follow a
// letter, digit, _ or -, so "task-..." and "risk_..." names stay findable.
// L, loose: for a distinctive prefix, which may also follow - or _ (deploy-ghp_..., ANTHROPIC_KEY_sk-ant-...). A
// letter or digit before it still refuses, so "risk-assessment..." is not "sk-...".
const B = '(?<![A-Za-z0-9_-])';
const L = '(?<![A-Za-z0-9])';

// A token also starts after an escape that ends in a letter or digit: a URL-encoded character, also encoded twice or
// more (key%3Dsk-..., key%253Dsk-...), a quoted-printable =3D, =20, =22 or =27, a JSON or C escape (\nsk-...,
// \u003dsk-..., and \" or \' so that client_secret\":\"... has plain separators), and after one to four
// underscores that follow no letter, digit, _ or - (__sk-...__, Markdown bold or italic). Text that holds one is
// scanned a second time with each such escape blanked out (same length, so indexes and line numbers stay), which
// keeps a boundary a single look-behind: an alternation of look-behinds at the start of every pattern made a scan
// fifty times slower. An escaped line end (\n, \r) is blanked with line ends, so that it separates as a real one
// does.
const ESCAPES = new RegExp('%(?:25)*[0-9A-Fa-f]{2}|=(?:3[Dd]|2[027])|\\\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|[a-z"\'])'
  + '|(?<![A-Za-z0-9_-])_{1,4}', 'g');
const MAY_ESCAPE = /[%\\_]|=(?:3[Dd]|2[027])/;

function blank(m) {
  return m === '\\n' || m === '\\r' ? '\n\n' : ' '.repeat(m.length);
}

function unescaped(text) {
  if (!MAY_ESCAPE.test(text)) return null;
  const out = text.replace(ESCAPES, blank);
  return out === text ? null : out;
}

// The base64 text that every encoding of a string holding `label` contains: one core per alignment of the label in
// the three-byte groups, without the characters that also depend on the bytes before or after it.
function b64Cores(label) {
  const cores = [];
  for (let pad = 0; pad < 3; pad++) {
    const all = Buffer.from('\u0000'.repeat(pad) + label, 'latin1').toString('base64').replace(/=+$/, '');
    const whole = Math.floor(((pad + label.length) * 8) / 6);
    cores.push(all.slice(Math.ceil((pad * 8) / 6), whole));
  }
  return cores;
}

// A PEM or OpenPGP first line in base64 (a key file stored as one base64 value, or a bundle whose key follows a
// certificate): "-----BEGIN " at any alignment, at most 64 characters (48 bytes of label), then PRIVATE KEY or
// SECRET KEY at any alignment.
const PEM_B64 = `(?:${b64Cores('-----BEGIN ').join('|')})[A-Za-z0-9+/]{0,64}`
  + `(?:${b64Cores('PRIVATE KEY').concat(b64Cores('SECRET KEY')).join('|')})`;

// A minisign secret key in base64 starts with the bytes "Ed", then "Sc" (scrypt) or two zero bytes, then "B2". A
// public key or a signature has random bytes after "Ed".
const MINISIGN_B64 = 'dW50cnVzdGVkIGNvbW1lbnQ6I(?:HJzaWdu|G1pbmlzaWdu)I(?:GVuY3J5cHRlZCBzZWNyZXQga2V5|HNlY3JldCBrZXk)';
const MINISIGN_LINE = '(?:RWRTY0Iy|RWQAAEIy)[A-Za-z0-9+/]{40,}';

// A password in a URL (scheme://user:password@host). Not one: a placeholder made of words such as user, password,
// secret, token, changeme, example, admin (with -, _ or . between them and digits after), a run of x, * or ., a number,
// an upper-case name (PASSWORD, DB_PASS), $VAR, %VAR%, %s, [..], the user name again (postgres:postgres), and anything
// holding < > { } (templates; a URL holds them encoded). An image digest (name:tag@sha256:) is none either. Every
// repeat is bounded and the pattern starts with the literal "://".
const ci = (w) => w.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const PLACEHOLDER_WORDS = ['password', 'passwd', 'passphrase', 'pass', 'pwd', 'pw', 'secret', 'token', 'apikey', 'api',
  'key', 'changeme', 'changeit', 'change', 'me', 'your', 'my', 'the', 'some', 'super', 'db', 'database', 'username',
  'user', 'example', 'testing', 'test', 'dummy', 'fake', 'sample', 'redacted', 'hidden', 'masked', 'here', 'admin',
  'root', 'guest', 'postgres', 'mysql', 'foo', 'bar', 'baz'];
const PLACEHOLDER = [
  `(?:(?:${PLACEHOLDER_WORDS.map(ci).join('|')})[-_.]?){1,5}[0-9]{0,4}`,
  '[xX]{1,40}', '\\*{1,40}', '\\.{1,40}', '[0-9.]{1,12}', '[A-Z][A-Z_]{2,40}', '\\$[A-Za-z_][A-Za-z0-9_]{0,40}',
  '%[A-Za-z_]{1,40}%?', '\\[[^\\]\\s@]{0,40}\\]', '\\1',
].join('|');
const URL_PASSWORD = `:\\/\\/([^\\s:@/?#<>{}"'\`]{0,64}):(?!(?:${PLACEHOLDER})@)[^\\s:@/<>{}"'\`]{3,100}@`
  + '(?!sha(?:256|512):)[A-Za-z0-9\\[]';

const PEM_FIRST = '-----BEGIN [A-Z0-9 ]{0,40}(?:PRIVATE|SECRET) KEY(?: BLOCK)?-----';
const SSH2_FIRST = '---- BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY ----';

// Names are stable: secret_hit rows and verify output carry them. New shapes get new names.
const PATTERNS = [
  // PEM (RSA, EC, OPENSSH, ENCRYPTED ...) and OpenPGP armour (PGP PRIVATE KEY BLOCK, and PGP SECRET KEY BLOCK of
  // older versions).
  ['private-key', new RegExp(PEM_FIRST, 'g')],
  ['github-pat', new RegExp(L + 'ghp_[A-Za-z0-9]{36}', 'g')],
  ['github-fine-pat', new RegExp(L + 'github_pat_[A-Za-z0-9_]{60,}', 'g')],
  ['anthropic-key', new RegExp(L + 'sk-ant-[A-Za-z0-9_-]{20,}', 'g')],
  // Project, service-account and admin keys put a word and a dash after sk-, which the plain shape's class lacks, and
  // their body holds - and _. They are distinctive and take the loose boundary; the plain shape keeps the strict one
  // by a second look-behind after the literal sk-, so the pattern still starts with one look-behind.
  ['openai-key', new RegExp(L + 'sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|(?<![_-]sk-)[A-Za-z0-9]{20,})', 'g')],
  ['aws-access-key', new RegExp(L + 'AKIA[0-9A-Z]{16}', 'g')],
  ['slack-token', new RegExp(L + 'xox[abprs]-[A-Za-z0-9-]{10,}', 'g')],
  // The separator run is unbounded as in section 5.6, so column-aligned config lines match; it stays linear because
  // the literal prefix, the separators and the value share no character. A separator is no line end: a line that
  // ends with client_secret says nothing about the word that starts the next one.
  // URL-encoded separators (%22, %27, %20, %3A, %3D) count too; a separator never starts with a value character.
  ['client-secret', /client_secret(?:["' \t:=]|%(?:2[027]|3[AaDd]))+[A-Za-z0-9_-]{8,}/g],
  ['jwt', new RegExp(L + 'eyJ[A-Za-z0-9_-]{20,}\\.', 'g')],
  ['google-oauth-secret', new RegExp(L + 'GOCSPX-[A-Za-z0-9_-]{20,}', 'g')],
  ['google-api-key', new RegExp(L + 'AIza[0-9A-Za-z_-]{35}', 'g')],
  // OAuth, user-to-server, server-to-server and refresh tokens; ghp_ keeps its own name.
  ['github-token', new RegExp(L + 'gh[ousr]_[A-Za-z0-9]{36}', 'g')],
  ['stripe-key', new RegExp(L + '[rs]k_(?:live|test)_[A-Za-z0-9]{16,}', 'g')],
  ['riot-key', new RegExp(L + 'RGAPI-' + [8, 4, 4, 4, 12].map((n) => `[0-9a-fA-F]{${n}}`).join('-'), 'g')],
  ['huggingface-token', new RegExp(L + 'hf_[A-Za-z0-9]{30,}', 'g')],
  // The user id in base64 (23 to 28 characters), a timestamp and an HMAC, joined by dots. The id is a decimal number,
  // so its first four characters encode three digits: M, N or O, then T, j, z or D, and so on. That keeps long
  // CamelCase names with dots out. Every repeat is bounded, so a long run costs a few dozen steps per token start.
  ['discord-bot-token', new RegExp(B + '[MNO][TjzD][AEIMQUYcgk][w-z0-5][A-Za-z0-9_-]{19,24}\\.[A-Za-z0-9_-]{6}\\.'
    + '[A-Za-z0-9_-]{27,40}', 'g')],
  ['gitlab-token', new RegExp(L + 'glpat-[A-Za-z0-9_-]{20,}', 'g')],
  ['npm-token', new RegExp(L + 'npm_[A-Za-z0-9]{36}', 'g')],
  // A PyPI token is a macaroon whose fixed start encodes the index's host (pypi.org or test.pypi.org).
  ['pypi-token', new RegExp(L + 'pypi-AgE(?:IcHlwaS5vcmc|NdGVzdC5weXBpLm9yZw)[A-Za-z0-9_-]{50,}', 'g')],
  ['sendgrid-key', new RegExp(B + 'SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}', 'g')],
  ['telegram-bot-token', new RegExp(B + '[0-9]{8,10}:AA[A-Za-z0-9_-]{33}', 'g')],
  ['xai-key', new RegExp(L + 'xai-[A-Za-z0-9]{20,}', 'g')],
  // 0.1.2. A PuTTY key file's first line; the rest of the file is a block (keySpans).
  ['putty-key', /PuTTY-User-Key-File-[0-9]{1,3}: *[A-Za-z0-9@.-]{3,}/g],
  // A minisign or rsign (Tauri updater) secret key file: this comment line, then the key line (keySpans). Signatures
  // ("untrusted comment: signature from minisign secret key") and public keys do not match.
  ['minisign-key', /untrusted comment: (?:rsign|minisign) (?:encrypted )?secret key/g],
  // The same file in base64, as TAURI_SIGNING_PRIVATE_KEY holds it: the encoded comment line names a secret key.
  ['minisign-key-b64', new RegExp(L + MINISIGN_B64, 'g')],
  ['supabase-secret', new RegExp(L + 'sb_secret_[A-Za-z0-9_-]{20,}', 'g')],
  ['stripe-webhook-secret', new RegExp(L + 'whsec_[A-Za-z0-9+/=]{24,}', 'g')],
  // A webhook URL is its own credential: anyone who has it can post. The id and token make it key-shaped. The API
  // version (/api/v10/webhooks/) is optional.
  ['discord-webhook', /discord(?:app)?\.com\/api\/(?:v[0-9]{1,3}\/)?webhooks\/[0-9]{15,22}\/[A-Za-z0-9_-]{40,}/g],
  ['slack-webhook', /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9]{8,}\/[A-Za-z0-9_/-]{16,}/g],
  // 0.1.3. An ssh.com (SECSH) private key file's first line; the block runs to its END line (keySpans).
  ['ssh2-key', new RegExp(SSH2_FIRST, 'g')],
  // No boundary: in a bundle the first line of the key sits in the middle of the base64 text.
  ['private-key-b64', new RegExp(PEM_B64, 'g')],
  // A minisign or rsign secret key line without its comment line.
  ['minisign-key-line', new RegExp(L + MINISIGN_LINE, 'g')],
  // An age identity, also the post-quantum kind. Bech32 in upper case.
  ['age-key', new RegExp(L + 'AGE-SECRET-KEY-(?:PQ-)?1[AC-HJ-NP-Z02-9]{50,}', 'g')],
  // A Supabase personal access token.
  ['supabase-pat', new RegExp(L + 'sbp_[A-Za-z0-9]{40}', 'g')],
  ['openrouter-key', new RegExp(L + 'sk-or-v1-[0-9a-fA-F]{64}', 'g')],
  ['groq-key', new RegExp(L + 'gsk_[A-Za-z0-9]{52}', 'g')],
  // An ntfy access token: tk_ and exactly 29 lower-case letters and digits. The prefix is short, so the strict
  // boundary and an end of token after it.
  ['ntfy-token', new RegExp(B + 'tk_[a-z0-9]{29}(?![A-Za-z0-9_])', 'g')],
  ['url-password', new RegExp(URL_PASSWORD, 'g')],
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
// few kilobytes spans several chunks. These find the whole block so that no chunk of it is stored. The kinds:
// PEM and OpenPGP armour (BEGIN to END), ssh.com keys (---- BEGIN SSH2 to ---- END SSH2), PuTTY key files (the
// PuTTY-User-Key-File line to Private-MAC), minisign or rsign secret key files (the comment line and the key line
// after it) and wrapped base64 (a line that starts a base64-encoded PEM or minisign key, and every pure base64 line
// after it).
const KEY_BEGIN = new RegExp(PEM_FIRST, 'g');
const KEY_END = /-----END [A-Z0-9 ]{0,40}(?:PRIVATE|SECRET) KEY(?: BLOCK)?-----/g;
const KEY_MARK = /(?:PRIVATE|SECRET) KEY(?: BLOCK)?-----/;
// PEM headers and OpenPGP armour headers.
const KEY_HEADER = /^(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset|MessageID):/;
const SSH2_BEGIN = new RegExp(SSH2_FIRST);
const SSH2_END = /---- END SSH2 (?:ENCRYPTED )?PRIVATE KEY ----/;
// RFC 4716 headers; a header line that ends with a backslash continues on the next line.
const SSH2_HEADER = /^(?:Comment|Subject|x-[A-Za-z0-9-]{1,60}):/i;
const PPK_BEGIN = /PuTTY-User-Key-File-[0-9]{1,3}:/;
const PPK_END = /Private-(?:MAC|Hash):/;
// Encryption, Comment, Public-Lines, Private-Lines, Key-Derivation, Argon2-* and the other "Name: value" lines.
const PPK_HEADER = /^[A-Za-z0-9-]{1,40}:/;
const MINISIGN = /untrusted comment: (?:rsign|minisign) (?:encrypted )?secret key/;
// The first line of a base64 value that may be wrapped, with the name its span takes.
const B64_FIRST = [
  ['private-key-b64', new RegExp(PEM_B64)],
  ['minisign-key-b64', new RegExp(L + MINISIGN_B64)],
  ['minisign-key-line', new RegExp(L + MINISIGN_LINE)],
];
// The fixed text each of them holds: one test for the many lines that start none.
const B64_ANY = new RegExp(`${b64Cores('-----BEGIN ').join('|')}|dW50cnVzdGVkIGNvbW1lbnQ6I|RWRTY0Iy|RWQAAEIy`);
const BASE64_RUN = /[A-Za-z0-9+/=]{20,}/;
const BASE64_LINE = /^[A-Za-z0-9+/=]+$/;
// A line of a wrapped base64 value: nothing but base64, padding only at its end. A full line has 20 characters or
// more; a shorter one is the value's last line.
const WRAPPED = /^[A-Za-z0-9+/]+={0,2}$/;
const FULL = 20;
// Markdown blockquote markers before a line ("> ", "> > "), which a quoted block carries on every line, also on its
// blank ones.
const QUOTE = /^[ \t]*(?:>[ \t]*)+/;
// The cheap test a caller makes before keySpans walks every line: the fixed text every first line holds.
const ANY_BLOCK = new RegExp('(?:PRIVATE|SECRET) KEY(?: BLOCK)?-----|PRIVATE KEY ----|PuTTY-User-Key-File-'
  + `|untrusted comment: (?:rsign|minisign)|${B64_ANY.source}`);

// A line that can sit inside a key block: blank, a header of the block's kind, or base64 (possibly quoted, indented or
// prefixed).
function keyBody(line, kind) {
  const t = line.trim();
  if (t === '' || BASE64_RUN.test(t) || BASE64_LINE.test(t)) return true;
  if (kind === 'ppk') return PPK_HEADER.test(t);
  return kind === 'ssh2' ? SSH2_HEADER.test(t) : KEY_HEADER.test(t);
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

function b64First(line) {
  if (!B64_ANY.test(line)) return null;
  for (const [name, re] of B64_FIRST) if (re.test(line)) return name;
  return null;
}

const SPAN_NAME = { pem: 'private-key', ppk: 'putty-key', ssh2: 'ssh2-key', minisign: 'minisign-key' };

// Line spans [start, end, pattern] (1-based, inclusive) of key blocks in lines (a file split at newlines, CR removed).
// A PEM or OpenPGP block runs from its BEGIN line to its END line, an ssh.com key likewise, a PuTTY key from its first
// line to its Private-MAC line. Without an end line the block ends before the first line that is not key body, so
// prose that only quotes a first line does not take the rest of the file with it. A minisign key is its comment line
// and the next line that is not blank. A base64-encoded PEM or minisign key is the line that starts it; when the
// value is wrapped, every pure base64 line after it belongs to it, up to and with the first line shorter than 20
// characters (the value's last one), and so do such lines after a minisign key line.
// Markdown blockquote markers are dropped from every line first, so a quoted block is one block.
function keySpans(lines) {
  const spans = [];
  let open = 0;
  let kind = null;
  let name = null; // of a wrapped base64 block
  let cont = false; // an ssh.com header continues on this line
  const close = (end) => {
    spans.push([open, end, kind === 'b64' ? name : SPAN_NAME[kind]]);
    open = 0;
    kind = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].includes('>') ? lines[i].replace(QUOTE, '') : lines[i];
    const t = line.trim();
    if (open && kind === 'minisign') {
      if (t === '' && i + 1 - open < 3) continue;
      if (t.length >= FULL && WRAPPED.test(t)) {
        // The key line; a wrapped key goes on.
        kind = 'b64';
        name = 'minisign-key';
        continue;
      }
      close(t === '' ? i : i + 1);
      continue;
    }
    if (open && kind === 'b64') {
      if (WRAPPED.test(t)) {
        if (t.length < FULL) close(i + 1);
        continue;
      }
      close(i);
    }
    if (open && kind === 'ppk') {
      if (PPK_END.test(line)) { close(i + 1); continue; }
      if (!keyBody(line, 'ppk')) close(i);
      else continue;
    }
    if (open && kind === 'ssh2') {
      if (SSH2_END.test(line)) { close(i + 1); continue; }
      const body = cont || keyBody(line, 'ssh2');
      cont = body && t.endsWith('\\');
      if (body) continue;
      close(i);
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
    if (!open && SSH2_BEGIN.test(line)) {
      open = i + 1;
      kind = 'ssh2';
      cont = false;
      if (SSH2_END.test(line)) close(i + 1);
      continue;
    }
    if (KEY_MARK.test(line)) {
      open = pemLine(line, i, open, spans);
      kind = open ? 'pem' : null;
      if (open) continue;
    }
    if (!open) {
      name = b64First(line);
      if (name) {
        open = i + 1;
        kind = 'b64';
      }
    }
  }
  if (open) close(kind === 'minisign' ? open : lines.length);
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
