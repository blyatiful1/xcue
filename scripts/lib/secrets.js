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

// A password in a URL (scheme://user:password@host). Not one: a placeholder made of lower-case words such as user,
// password, secret, token, changeme, example, admin (with -, _ or . between them), a run of x, * or ., a number, an
// upper-case name (PASSWORD, DB_PASS, YOUR-PASSWORD), $VAR, %VAR%, %s, [..], the user name again (postgres:postgres),
// and anything holding < > { } (templates; a URL holds them encoded). An image digest (name:tag@sha256:) is none
// either. 0.1.4: a word with a capital or digits after it is a password, not a placeholder (Password1,
// Supersecret2024, MyPassword123): weak passwords are written that way. Every repeat is bounded and the pattern starts
// with the literal "://".
const PLACEHOLDER_WORDS = ['password', 'passwd', 'passphrase', 'pass', 'pwd', 'pw', 'secret', 'token', 'apikey', 'api',
  'key', 'changeme', 'changeit', 'change', 'me', 'your', 'my', 'the', 'some', 'super', 'db', 'database', 'username',
  'user', 'example', 'testing', 'test', 'dummy', 'fake', 'sample', 'redacted', 'hidden', 'masked', 'here', 'admin',
  'root', 'guest', 'postgres', 'mysql', 'foo', 'bar', 'baz'];
const PLACEHOLDER_ALTS = [
  `(?:(?:${PLACEHOLDER_WORDS.join('|')})[-_.]?){1,5}`,
  '[xX]{1,40}', '\\*{1,40}', '\\.{1,40}', '[0-9.]{1,12}', '[A-Z][A-Z_-]{2,40}', '\\$[A-Za-z_][A-Za-z0-9_]{0,40}',
  '%[A-Za-z_]{1,40}%?', '\\[[^\\]\\s@]{0,40}\\]',
];
const PLACEHOLDER = [...PLACEHOLDER_ALTS, '\\1'].join('|');
// The same placeholders as a whole value, for the rules that judge a value in code (credential-assignment, Basic).
const PLACEHOLDER_VALUE = new RegExp(`^(?:${PLACEHOLDER_ALTS.join('|')})$`);
const URL_PASSWORD = `:\\/\\/([^\\s:@/?#<>{}"'\`]{0,64}):(?!(?:${PLACEHOLDER})@)[^\\s:@/<>{}"'\`]{3,100}@`
  + '(?!sha(?:256|512):)[A-Za-z0-9\\[]';

// ---- values judged in code ----
// A few rules match a shape that code and prose share (a name such as SECRET= or token: and what follows, Bearer and a
// word); their match is kept only when its value looks like a secret. A pattern entry is [name, regex, check]: check(m,
// text) gets the match and the text scanned, and a match it refuses is skipped.

const VERSION = /^v?[0-9]+(?:\.[0-9]+)+(?:[-+][0-9A-Za-z.-]*)?$/;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}/;
const PATH_LIKE = /^(?:(?:~|\.{1,2})\/|\/(?:home|usr|etc|var|opt|tmp|Users|mnt|srv|run|root|data|private|Volumes|app|workspace)\/)/;
const DOTTED = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;
// Names, not values: snake, kebab, camel, Pascal and upper-case words with at most a short number after them
// (github_token_v2, generateRandomToken, AUTH_SECRET_2).
const WORDY = [
  /^[a-z]+(?:[_-][a-z]+)*(?:[_-]?v?[0-9]{1,3})?$/,
  /^[a-z]*(?:[A-Z][a-z]+)+(?:V?[0-9]{1,3})?$/,
  /^[A-Z]+(?:[_-][A-Z]+)*(?:[_-]?V?[0-9]{1,3})?$/,
];

function randomPart(s) {
  return s.length >= 16 && /[0-9]/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s);
}

// True when v looks like a secret rather than a name, a reference, a number, a date, a version or a path. loose: the
// value of a password, where a word with a digit (Password1) counts.
function looksSecret(v, loose) {
  if (PLACEHOLDER_VALUE.test(v) || /^[0-9]+$/.test(v) || VERSION.test(v) || DATE.test(v) || PATH_LIKE.test(v)) {
    return false;
  }
  if (DOTTED.test(v) && !v.split('.').some(randomPart)) return false;
  if (!loose && WORDY.some((re) => re.test(v))) return false;
  const digit = /[0-9]/.test(v);
  const letter = /[A-Za-z]/.test(v);
  if (digit) return letter;
  // No digit: random base64, or mixed case with capitals together, as names rarely have them.
  if (v.length >= 16 && /[a-z]/.test(v) && /[A-Z]/.test(v) && /[+/]|[A-Z]{2}/.test(v)) return true;
  return loose && letter && /[!@#*^~?+/]/.test(v);
}

// A value assigned to a credential-like name: NAME=, name:, "name": , name =>, name := in env files, YAML, TOML, JSON,
// INI and code. The name ends in secret, password, passwd, passphrase, token, api key, access key, private key, auth
// key or pass (DB_PASS; not bypass), with at most two short suffixes (SECRET_KEY_BASE, password2, api_key_v2); a name
// that goes on (token_type, tokenizer, passwordHash, secret_name) is none. The value is a run of up to 256 characters
// without spaces, quotes, brackets, $, %, :, =, &, |, , or ; (so ${VAR}, <placeholder>, URLs and function calls end it
// early), at least 12 long (8 for a password) and not followed by "(". The lookahead and back reference take the run
// whole, so the pattern stays linear.
const CRED_VALUE = '[^\\s"\'`<>{}()\\[\\]$%,;:|\\\\&=]';
const CREDENTIAL = '(secret|passw(?:or)?d|passphrase|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key'
  + '|(?<![a-z])pass)(?:[_-]?(?:key|base|value|b64|base64|hex|v?[0-9]{1,2})){0,2}'
  + `["'\`]?[ \\t]{0,8}(?:=>|:=|[:=])[ \\t]{0,8}["'\`]?(?=(${CRED_VALUE}{8,256}))\\2(?!\\()`;

function credentialValue(m) {
  const loose = /^pass/i.test(m[1]);
  return m[2].length >= (loose ? 8 : 12) && looksSecret(m[2], loose);
}

// Basic credentials are user:password in base64; prose such as "Basic configuration" decodes to no such text.
function basicValue(m) {
  const raw = Buffer.from(m[1], 'base64').toString('latin1');
  if (!/^[\x20-\x7e]+$/.test(raw)) return false;
  const at = raw.indexOf(':');
  if (at < 0) return false;
  const pass = raw.slice(at + 1);
  return pass.length >= 3 && pass !== raw.slice(0, at) && !PLACEHOLDER_VALUE.test(pass);
}

// A distinctive prefix right after _ or - (load_hf_..., provider-xai-...) is also the end of a longer name; there the
// token must hold a digit, as a key does and a CamelCase name does not.
function digitAfterJoin(m, text) {
  const c = text[m.index - 1];
  return (c !== '_' && c !== '-') || /[0-9]/.test(m[0]);
}

// A Resend key has upper- and lower-case letters and digits after re_; snake_case names starting with re_ do not.
function mixedBody(m) {
  const body = m[0].slice(3);
  return /[0-9]/.test(body) && /[a-z]/.test(body) && /[A-Z]/.test(body);
}

// The fixed start of an OpenSSH private key's body ("openssh-key-v1" and a zero byte, base64).
const OPENSSH_B64 = 'b3BlbnNzaC1rZXktdjEA';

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
  ['huggingface-token', new RegExp(L + 'hf_[A-Za-z0-9]{30,}', 'g'), digitAfterJoin],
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
  ['xai-key', new RegExp(L + 'xai-[A-Za-z0-9]{20,}', 'g'), digitAfterJoin],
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
  // 0.1.4. A value assigned to a credential-like name, whatever its format (BETTER_AUTH_SECRET=, "clientSecret": ,
  // CLOUDFLARE_API_TOKEN=, password2 = in an rclone dump, aws_secret_access_key = , _authToken=, session_token=).
  ['credential-assignment', new RegExp(CREDENTIAL, 'gi'), credentialValue],
  // Google OAuth access tokens and refresh tokens.
  ['google-oauth-token', new RegExp(L + 'ya29\\.[A-Za-z0-9_-]{20,}', 'g')],
  ['google-refresh-token', new RegExp(L + '1\\/\\/0[A-Za-z0-9_-]{20,}', 'g')],
  ['resend-key', new RegExp(B + 're_[A-Za-z0-9_]{20,}', 'g'), mixedBody],
  // HTTP credentials: a Bearer token that looks random, and Basic user:password.
  ['bearer-token', new RegExp(L + '[Bb]earer[ \\t]{1,8}(?=([A-Za-z0-9._~+/-]{20,512}))\\1', 'g'),
    (m) => looksSecret(m[1], false)],
  ['basic-auth', new RegExp(L + '[Bb]asic[ \\t]{1,8}(?=([A-Za-z0-9+/]{8,1024}={0,2}))\\1(?![A-Za-z0-9+/=])', 'g'),
    basicValue],
  // A Telegram bot token in its API URL (/bot<id>:<token>/), where a letter comes before the id.
  ['telegram-bot-url', /\/bot[0-9]{8,10}:AA[A-Za-z0-9_-]{33}/g],
  // The body of an OpenSSH private key without its BEGIN line; its wrapped lines are a block (keySpans).
  ['openssh-key-body', new RegExp(L + OPENSSH_B64 + '[A-Za-z0-9+/]{16,}', 'g')],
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
  for (const [name, re, check] of patterns || PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!check || check(m, text)) return { pattern: name, index: m.index };
      re.lastIndex = m.index + 1;
    }
  }
  return null;
}

// ---- encoded and split keys (0.1.4) ----
// A key can be written so that no pattern sees it as it stands: with an HTML entity, %-, \u-, \x- or quoted-printable
// encoding in it, with an invisible character (U+200B, U+00AD, a variation selector) or fullwidth letters in it, wrapped
// over two lines, or in base64. Text that may hold one is scanned again in a decoded copy. A hit's index is mapped back
// to the text as it stands, so line numbers stay right.

// Replacements [{at, len, rep}] (in order, not overlapping) applied to text: {text, from(i)}, where from maps an index
// of the new text to one of the old.
function edited(text, edits, from0) {
  if (!edits.length) return null;
  const parts = [];
  const outAt = [];
  const inAt = [];
  let last = 0;
  let len = 0;
  for (const e of edits) {
    parts.push(text.slice(last, e.at));
    len += e.at - last;
    outAt.push(len);
    inAt.push(e.at);
    parts.push(e.rep);
    len += e.rep.length;
    last = e.at + e.len;
    outAt.push(len);
    inAt.push(last);
  }
  parts.push(text.slice(last));
  const from = (i) => {
    let lo = 0;
    let hi = outAt.length - 1;
    let k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (outAt[mid] <= i) { k = mid; lo = mid + 1; } else hi = mid - 1;
    }
    // Inside a replacement its start; after one, the same distance from its end.
    const at = k < 0 ? i : k % 2 === 0 && outAt[k + 1] > i ? inAt[k] : inAt[k] + (i - outAt[k]);
    return from0 ? from0(at) : at;
  };
  return { text: parts.join(''), from };
}

// %XX of an ASCII character (%DB_USER% stays a name), entities, \u, \x, \/, a quoted-printable =3D, and a
// quoted-printable soft line break (= at a line end) inside a token. A text whose only escapes are such %XX is decoded
// by unescape(), at native speed, with the same result.
const DECODE = new RegExp('&#[0-9]{1,7};|&#[xX][0-9A-Fa-f]{1,6};|&[A-Za-z]{2,8};|%[0-7][0-9A-Fa-f]'
  + '|\\\\u\\{[0-9A-Fa-f]{1,6}\\}|\\\\u[0-9A-Fa-f]{4}|\\\\x[0-9A-Fa-f]{2}|\\\\/|=3[Dd]'
  + '|(?<=[A-Za-z0-9+/_.-])=\\r?\\n(?=[A-Za-z0-9+/_.-])', 'g');
const MAY_DECODE = /&#|&[A-Za-z]{2,8};|%[0-7][0-9A-Fa-f]|\\[ux/]|=3[Dd]|=\r?\n/;
const NOT_PERCENT = /[&\\=]|%(?:[89A-Fa-f][0-9A-Fa-f]|u[0-9A-Fa-f]{4})/;
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", lowbar: '_', hyphen: '-', dash: '-', minus: '-', period: '.',
  colon: ':', equals: '=', sol: '/', bsol: '\\', plus: '+', num: '#', percnt: '%', commat: '@', excl: '!', nbsp: ' ',
  tilde: '~', ast: '*', dollar: '$', lpar: '(', rpar: ')', comma: ',', semi: ';', quest: '?', verbar: '|',
};

function codePoint(n) {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : null;
}

function decodeOne(t) {
  if (t.startsWith('&#x') || t.startsWith('&#X')) return codePoint(parseInt(t.slice(3, -1), 16));
  if (t.startsWith('&#')) return codePoint(parseInt(t.slice(2, -1), 10));
  if (t[0] === '&') return ENTITIES[t.slice(1, -1).toLowerCase()] || null;
  if (t[0] === '%') return String.fromCharCode(parseInt(t.slice(1), 16));
  if (t.startsWith('\\u{')) return codePoint(parseInt(t.slice(3, -1), 16));
  if (t.startsWith('\\u') || t.startsWith('\\x')) return codePoint(parseInt(t.slice(2), 16));
  if (t === '\\/') return '/';
  if (t[0] === '=') return t.length === 3 && t[1] === '3' ? '=' : '';
  return null;
}

// One rewrite of text: every match of re replaced by rep(match, index, text), or kept when rep returns null. Without
// map the new text, or null when nothing changed; with map {text, from} (see edited), from0 mapping further back.
function rewrite(text, re, rep, map, from0) {
  re.lastIndex = 0;
  if (!map) {
    const out = text.replace(re, (m, ...a) => {
      const r = rep(m, a[a.length - 2], text);
      return r === null ? m : r;
    });
    return out === text ? null : out;
  }
  const edits = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    const r = rep(m[0], m.index, text);
    if (r !== null && r !== m[0]) edits.push({ at: m.index, len: m[0].length, rep: r });
  }
  return edited(text, edits, from0);
}

const decodeRep = (t) => decodeOne(t);

// Invisible characters (Default_Ignorable_Code_Point: zero-width characters, the soft hyphen, variation selectors,
// fillers, tag characters) are dropped; fullwidth ASCII and mathematical letters and digits become ASCII.
const WIDE = /\p{Default_Ignorable_Code_Point}|[！-～]|[\u{1D400}-\u{1D7FF}]/gu;
const MAY_WIDE = /\p{Default_Ignorable_Code_Point}|[！-～]|[\u{1D400}-\u{1D7FF}]/u;

function wideRep(c) {
  const cp = c.codePointAt(0);
  if (cp >= 0xff01 && cp <= 0xff5e) return String.fromCharCode(cp - 0xfee0);
  return cp >= 0x1d400 && cp <= 0x1d7ff ? c.normalize('NFKC') : '';
}

// A line end inside a token (a key wrapped over lines, also indented or quoted): the line before ends in a run of key
// characters and the next starts with one, together at least 16 long and holding a letter and a digit. Prose lines
// rarely end and start that way; a wrapped key nearly always does. Each run is walked at most 256 characters.
const WRAP = /(?<=[A-Za-z0-9_+/=.-])\r?\n[ \t>]*(?=[A-Za-z0-9_+/=.-])/g;
const KEYCH = /[A-Za-z0-9_+/=.-]/;

function wrapRep(m, at, text) {
  let a = at;
  while (a > 0 && at - a < 256 && KEYCH.test(text[a - 1])) a--;
  const end = at + m.length;
  let b = end;
  while (b < text.length && b - end < 256 && KEYCH.test(text[b])) b++;
  const run = text.slice(a, at) + text.slice(end, b);
  return run.length >= 16 && /[0-9]/.test(run) && /[A-Za-z]/.test(run) ? '' : null;
}

// The decoded text: entities, %XX (twice encoded too: %2541), \u, \x and quoted-printable decoded, invisible characters
// dropped, fullwidth letters made ASCII, wrapped tokens joined. map: also the index map back to text.
function normalize(text, map) {
  let t = text;
  let from = null;
  let changed = false;
  const step = (re, rep) => {
    const r = rewrite(t, re, rep, map, from);
    if (!r) return false;
    if (map) {
      t = r.text;
      from = r.from;
    } else t = r;
    changed = true;
    return true;
  };
  for (let i = 0; i < 3 && MAY_DECODE.test(t); i++) {
    if (!map && !NOT_PERCENT.test(t)) {
      // Only %-escapes of ASCII characters: unescape decodes them as DECODE does.
      const u = unescape(t);
      if (u === t) break;
      t = u;
      changed = true;
    } else if (!step(DECODE, decodeRep)) break;
  }
  if (MAY_WIDE.test(t)) step(WIDE, wideRep);
  if (t.includes('\n')) step(WRAP, wrapRep);
  if (!changed) return null;
  return map ? { text: t, from } : t;
}

// {text, from} or null when nothing in text decodes. The index map is built only when a hit asks for it.
function normalized(text) {
  const t = normalize(text, false);
  if (t === null) return null;
  let mapped = null;
  return {
    text: t,
    from: (i) => {
      if (!mapped) mapped = normalize(text, true);
      return mapped ? mapped.from(i) : i;
    },
  };
}

// Runs of base64 (or base64url) of 24 characters or more that decode to printable text are scanned decoded, all of
// them joined in one text; a hit's index is its run's start. Hashes, ids and binary data decode to bytes that are not
// text.
const B64_TEXT_RUN = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{24,}/g;

function printable(buf) {
  for (const b of buf) if (b < 32 ? b !== 9 && b !== 10 && b !== 13 : b > 126) return false;
  return true;
}

// {text, from} of the decoded runs, or null when there is none.
function b64Decoded(text) {
  if (text.length < 24) return null;
  const parts = [];
  const outAt = [];
  const inAt = [];
  let len = 0;
  B64_TEXT_RUN.lastIndex = 0;
  let m;
  while ((m = B64_TEXT_RUN.exec(text)) !== null) {
    const run = m[0];
    if (run.length > (1 << 20) || (/[+/]/.test(run) && /[_-]/.test(run))) continue;
    const buf = Buffer.from(run, 'base64');
    if (buf.length < 16 || !printable(buf)) continue;
    const d = buf.toString('latin1');
    outAt.push(len);
    inAt.push(m.index);
    parts.push(d);
    len += d.length + 1;
  }
  if (!parts.length) return null;
  const from = (i) => {
    let lo = 0;
    let hi = outAt.length - 1;
    let k = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (outAt[mid] <= i) { k = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return inAt[k];
  };
  return { text: parts.join('\n'), from };
}

// Returns the first hit as { pattern, index } or null. Values are never returned.
function scan(text, patterns) {
  if (!text) return null;
  const hit = firstHit(text, patterns);
  if (hit) return hit;
  const plain = unescaped(text);
  const plainHit = plain ? firstHit(plain, patterns) : null;
  if (plainHit) return plainHit;
  const norm = normalized(text);
  const normHit = norm ? firstHit(norm.text, patterns) : null;
  if (normHit) return { pattern: normHit.pattern, index: norm.from(normHit.index) };
  const dec = b64Decoded(text);
  const decHit = dec ? firstHit(dec.text, patterns) : null;
  return decHit ? { pattern: decHit.pattern, index: dec.from(decHit.index) } : null;
}

function allHits(text, patterns, hits, seen, from) {
  for (const [name, re, check] of patterns || PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!check || check(m, text)) {
        const index = from ? from(m.index) : m.index;
        const key = name + '\u0000' + index;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({ pattern: name, index });
        }
        if (m[0].length === 0) re.lastIndex++;
      } else re.lastIndex = m.index + 1;
    }
  }
}

// The texts a scan reads: the text, then the decoded copies that exist (escapes blanked, decoded, base64 runs). For
// tests that time a pattern on all of them.
function variants(text) {
  if (!text) return [];
  const norm = normalized(text);
  const dec = b64Decoded(text);
  return [text, unescaped(text), norm && norm.text, dec && dec.text].filter((v) => typeof v === 'string');
}

// All hits, for verify.
function scanAll(text, patterns) {
  const hits = [];
  if (!text) return hits;
  const seen = new Set();
  allHits(text, patterns, hits, seen);
  const plain = unescaped(text);
  if (plain) allHits(plain, patterns, hits, seen);
  const norm = normalized(text);
  if (norm) allHits(norm.text, patterns, hits, seen, norm.from);
  const dec = b64Decoded(text);
  if (dec) allHits(dec.text, patterns, hits, seen, dec.from);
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
  ['openssh-key-body', new RegExp(L + OPENSSH_B64)],
];
// The fixed text each of them holds: one test for the many lines that start none.
const B64_ANY = new RegExp(`${b64Cores('-----BEGIN ').join('|')}|dW50cnVzdGVkIGNvbW1lbnQ6I|RWRTY0Iy|RWQAAEIy|${OPENSSH_B64}`);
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

// A PEM or OpenPGP END line with no BEGIN line before it (0.1.4): the key body above it, every line pure base64 (full
// length, but the last) or a PEM header up to the first line that is not, is a block with it. An END line quoted in prose, with no body above
// it, is none. The lines walked back are a body no earlier block took, so the walk stays linear.
function endOnly(lines, line, i, spans) {
  KEY_END.lastIndex = 0;
  const end = KEY_END.exec(line);
  if (!end) return;
  KEY_BEGIN.lastIndex = 0;
  const begin = KEY_BEGIN.exec(line);
  if (begin && begin.index < end.index) return;
  let j = i;
  while (j > 0) {
    const prev = lines[j - 1].includes('>') ? lines[j - 1].replace(QUOTE, '') : lines[j - 1];
    const t = prev.trim();
    // Only the last body line, right above the END line, may be shorter than a full one.
    const body = WRAPPED.test(t) && (j === i || t.length >= FULL);
    if (t === '' || KEY_MARK.test(prev) || !(body || KEY_HEADER.test(t))) break;
    j--;
  }
  if (j < i) spans.push([j + 1, i + 1, 'private-key']);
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
      if (!open) endOnly(lines, line, i, spans);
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
  // A check's source is part of it: a check that changes what it keeps changes the index as a regex does.
  const text = (patterns || PATTERNS).map(([name, re, check]) => `${name}\u0000${re.source}\u0000${re.flags}`
    + (check ? `\u0000${check.toString()}` : '')).join('\u0001');
  return require('crypto').createHash('sha256').update(text).digest('hex').slice(0, 16);
}

module.exports = {
  PATTERNS, compile, scan, scanAll, keySpans, mayHoldKey, signature, looksSecret, normalized, variants,
};
