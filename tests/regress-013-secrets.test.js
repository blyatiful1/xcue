'use strict';
// Owner test of 0.1.2 (3 Dec 2026), the secret-scan items: 2 (a key after - or WORD_), 3 (a key block quoted in
// Markdown), 4 (Discord webhook URLs with an API version), 6 (formats not covered) and the client-secret nit.
// Key-shaped values are built at run time, so the repository never holds a string that looks like a real key.
process.env.TZ = 'UTC';

const test = require('node:test');
const { limit } = require('./portable');
const assert = require('node:assert/strict');

const secrets = require('../scripts/lib/secrets');

const r = (s, n) => s.repeat(n);
const b64 = (s) => Buffer.from(s, 'latin1').toString('base64');
const name = (text) => {
  const hit = secrets.scan(text);
  return hit ? hit.pattern : null;
};
const hits = (text, pattern, label) => assert.equal(name(text), pattern, label || text.slice(0, 40));
const clean = (text, label) => assert.equal(name(text), null, label || text.slice(0, 60));
const wrap = (s, n) => s.match(new RegExp(`.{1,${n}}`, 'g'));

// ---- finding 2: a covered key after - or WORD_ ----

// Distinctive prefixes: they may follow - and _.
const LOOSE = {
  'github-pat': 'gh' + 'p_' + r('aB3', 12),
  'github-token': 'gh' + 's_' + r('aB3', 12),
  'github-fine-pat': 'github' + '_pat_' + r('aB3_', 16),
  'anthropic-key': 'sk-' + 'ant-' + 'api03-' + r('Ab9_-', 6),
  'openai-key': 'sk-' + 'proj-' + r('Ab9_-', 8),
  'gitlab-token': 'gl' + 'pat-' + r('aB3_-', 4),
  'slack-token': 'xo' + 'xb-' + r('12-ab', 4),
  'aws-access-key': 'AK' + 'IA' + r('A1B2', 4),
  'google-api-key': 'AI' + 'za' + r('Sy0_-', 7),
  'google-oauth-secret': 'GOC' + 'SPX-' + r('aB3_-', 5),
  'huggingface-token': 'h' + 'f_' + r('aB3', 11),
  'npm-token': 'np' + 'm_' + r('aB3', 12),
  'riot-key': 'RG' + 'API-' + '0a1b2c3d-' + '4e5f-' + '6a7b-' + '8c9d-' + '0e1f2a3b4c5d',
  'pypi-token': 'py' + 'pi-' + 'AgEIcHlw' + 'aS5vcmc' + r('aB3_-', 12),
  'supabase-secret': 'sb_' + 'secret_' + r('aB3_-', 5),
  'stripe-webhook-secret': 'wh' + 'sec_' + r('aB3+/', 6),
  'xai-key': 'x' + 'ai-' + r('aB3', 8),
  'stripe-key': 'r' + 'k_live_' + r('aB3d', 5),
  'jwt': 'ey' + 'J' + r('hbGciOiJ', 4) + '.' + 'eyJzdWIi',
  'minisign-key-b64': b64('untrusted comment: ' + 'rsign encrypted secret key\nRWQ'),
  'minisign-key-line': b64('Ed' + 'Sc' + 'B2' + r('\x01\x02\x03', 50)),
  'age-key': 'AGE-' + 'SECRET-KEY-' + '1' + r('QPZRY9X8', 7) + 'GF',
  'supabase-pat': 'sb' + 'p_' + r('0a1b2c3d', 5),
  'openrouter-key': 'sk-' + 'or-v1-' + r('0a1b2c3d', 8),
  'groq-key': 'gs' + 'k_' + r('aB3d', 13),
};

// Short or ambiguous prefixes: they keep the strict rule.
const STRICT = {
  'openai-key': 'sk-' + r('Ab9', 10),
  'sendgrid-key': 'S' + 'G.' + r('aB3_-', 4) + 'aB' + '.' + r('aB3_-', 8) + 'aB3',
  'discord-bot-token': b64('1234567890' + '12345678') + '.' + 'GaBcDe' + '.' + r('aB3_-', 7),
  'telegram-bot-token': '1234' + '56789' + ':A' + 'A' + r('aB3_-', 6) + 'aB3',
  'ntfy-token': 't' + 'k_' + r('a1b2c', 5) + 'd3e4',
};

test('finding 2: a distinctive prefix is caught after - and after WORD_', () => {
  for (const [pattern, key] of Object.entries(LOOSE)) {
    for (const before of ['-', '_', 'deploy-', 'MY_API_KEY_', 'a-_', 'x--', '=', '"', ' ', '']) {
      hits(before + key + ' end', pattern, `${JSON.stringify(before)} + ${pattern}`);
    }
    // A letter or digit before the prefix still makes it part of a longer word.
    for (const before of ['x', 'Z', '7']) clean(before + key + ' end', `${before} + ${pattern}`);
  }
  // The two cases of the report: a file name and an environment-style name.
  hits('deploy-' + LOOSE['github-pat'] + '.md', 'github-pat');
  hits('ANTHROPIC_KEY_' + LOOSE['anthropic-key'], 'anthropic-key');
});

test('finding 2: a short or ambiguous prefix keeps the strict boundary', () => {
  for (const [pattern, key] of Object.entries(STRICT)) {
    // (A digit before a Telegram token only makes its bot id longer.)
    for (const before of ['-', 'a_', 'deploy-', 'MY_KEY_', 'x', 'x7']) {
      clean(before + key + ' end', `${JSON.stringify(before)} + ${pattern}`);
    }
    for (const before of ['', ' ', '=', '"', '(', 'key: ']) hits(before + key + ' end', pattern, `${before} + ${pattern}`);
  }
  // Markdown underscores before a strict prefix still start a token (the second scan).
  hits('__' + STRICT['openai-key'] + '__', 'openai-key');
});

test('finding 2: prose, slugs and identifiers stay findable', () => {
  const prose = [
    'risk-assessmentframeworkoverview2026',
    'the risk-assessment-framework-overview-2026-final page',
    'a brisk-proj-' + r('walkthrough', 3) + ' title',
    'the task-' + r('abcdefghij', 3) + ' plan',
    'task_sk-' + r('abcdefghij', 3),
    'my-desk-' + r('Ab9', 10),
    'desk_live_' + r('aB3d', 5),
    'the load_hf_hub_download_helper_with_a_very_long_name function',
    'export npm_config_cache_directory_for_continuous_integration=1',
    'x-xai-' + 'short',
    'the-gsk_helper and the sbp_prefix and tk_inter and AGE-SECRET-KEY-1 named in prose',
    'OpenRouter keys start with sk-or-v1- and Groq keys with gsk_.',
    'deploy-ghp_notes.md and deploy-glpat-notes.md',
    'MAKIAVELLIANSCHEMESABCD',
    'the ' + 'gh' + 'p_' + r('a', 35) + '-short one',
  ];
  for (const p of prose) clean(p);
});

// ---- finding 3: a key block quoted in Markdown ----

const BEGIN = (kind) => '-----' + 'BEGIN ' + kind + ' KEY' + (kind.startsWith('PGP') ? ' BLOCK' : '') + '-----';
const END = (kind) => '-----' + 'END ' + kind + ' KEY' + (kind.startsWith('PGP') ? ' BLOCK' : '') + '-----';
const BODY = r('QUJD', 16);
const spans = (lines) => secrets.keySpans(lines);

test('finding 3: a quoted key block is one block, also with bare > lines', () => {
  const block = [BEGIN('PGP PRIVATE'), 'Version: GnuPG v2', '', BODY, BODY, '', BODY, '=AbCd', END('PGP PRIVATE')];
  assert.deepEqual(spans(['intro', ...block, 'after']), [[2, 10, 'private-key']]);
  // "> " on text lines, a bare ">" on the blank ones.
  const quoted = block.map((l) => (l === '' ? '>' : '> ' + l));
  assert.deepEqual(spans(['intro', ...quoted, '', 'after']), [[2, 10, 'private-key']]);
  for (const mark of ['>', '> > ', '>>', '   > ', '>\t']) {
    const q = block.map((l) => (l === '' ? mark.trimEnd() : mark + l));
    assert.deepEqual(spans(['intro', ...q, 'after']), [[2, 10, 'private-key']], JSON.stringify(mark));
  }
  // Without an END line the quoted block ends before the first quoted line that is prose.
  const open = ['> ' + BEGIN('PGP PRIVATE'), '>', '> ' + BODY, '>', '> ' + BODY, '> and this is prose again', '> more'];
  assert.deepEqual(spans(open), [[1, 5, 'private-key']]);
  // The other kinds.
  const ppk = ['PuTTY-User-Key' + '-File-3: ssh-ed25519', 'Encryption: none', 'Comment: k', 'Public-Lines: 2', BODY, BODY,
    'Private-Lines: 1', BODY, 'Private-MAC: ' + r('0a', 32)];
  assert.deepEqual(spans(['x', ...ppk.map((l) => '> ' + l), 'y']), [[2, 10, 'putty-key']]);
  const mini = ['> untrusted comment: ' + 'minisign encrypted secret key', '>', '> ' + LOOSE['minisign-key-line'], '> prose here'];
  assert.deepEqual(spans(mini), [[1, 3, 'minisign-key']]);
  // A quoted line that only names the format opens nothing lasting.
  assert.deepEqual(spans(['> the header reads BEGIN PRIVATE KEY', '> prose', '> ' + BODY]), []);
});

// ---- finding 4: Discord webhook URLs with an API version ----

test('finding 4: a Discord webhook URL with an API version', () => {
  const tail = '1234567890' + '12345678/' + r('aB3_-', 14);
  for (const base of ['discord.com/api/', 'discord.com/api/v10/', 'discordapp.com/api/v9/', 'canary.discord.com/api/v8/',
    'discord.com/api/v123/']) {
    hits('https://' + base + 'web' + 'hooks/' + tail, 'discord-webhook', base);
  }
  clean('https://discord.com/api/v10/web' + 'hooks/' + '1234567890' + '12345678/' + r('a', 39) + ' short token');
  clean('https://discord.com/api/vNext/web' + 'hooks/' + tail);
  clean('https://discord.com/api/v10/x/web' + 'hooks/' + tail);
  clean('POST discord.com/api/v10/webhooks/{webhook.id}/{webhook.token} posts a message.');
  clean('See https://discord.com/api/v10/webhooks for the list.');
});

// ---- finding 6: formats that were not covered ----

test('finding 6: old OpenPGP armour (PGP SECRET KEY BLOCK)', () => {
  hits(BEGIN('PGP SECRET'), 'private-key');
  hits(BEGIN('PGP PRIVATE'), 'private-key');
  hits(BEGIN('RSA PRIVATE'), 'private-key');
  const lines = ['intro', BEGIN('PGP SECRET'), 'Version: PGP 6.5', '', BODY, BODY, '=AbCd', END('PGP SECRET'), 'after'];
  assert.deepEqual(spans(lines), [[2, 8, 'private-key']]);
  assert.ok(secrets.mayHoldKey(lines.join('\n')));
  // Public keys, messages and signatures are not secret; prose names the format.
  clean('-----BEGIN PGP PUBLIC' + ' KEY BLOCK-----');
  clean('-----BEGIN PGP MESSAGE-----');
  clean('-----BEGIN PGP SIGNATURE-----');
  clean('-----BEGIN CERTIFICATE-----');
  clean('Old PGP versions wrote BEGIN PGP SECRET KEY BLOCK as the first line.');
  assert.deepEqual(spans(['-----BEGIN PGP PUBLIC' + ' KEY BLOCK-----', '', BODY, '-----END PGP PUBLIC' + ' KEY BLOCK-----']), []);
});

test('finding 6: an ssh.com private key', () => {
  const first = '---- ' + 'BEGIN SSH2 ENCRYPTED PRIVATE' + ' KEY ----';
  const last = '---- ' + 'END SSH2 ENCRYPTED PRIVATE' + ' KEY ----';
  hits(first, 'ssh2-key');
  hits('---- ' + 'BEGIN SSH2 PRIVATE' + ' KEY ----', 'ssh2-key');
  const key = [first, 'Subject: jo', 'Comment: "a 2048-bit dsa key of jo at the host, made on \\', 'Mon Jan 01 2001 \\',
    '10:00:00 +0100, kept here"', 'x-note: none', BODY, BODY, 'QUJD', last];
  assert.deepEqual(spans(['intro', ...key, 'after']), [[2, 11, 'ssh2-key']]);
  assert.deepEqual(spans(['intro', ...key.map((l) => '> ' + l), 'after']), [[2, 11, 'ssh2-key']]);
  assert.ok(secrets.mayHoldKey(key.join('\n')));
  // No END line: the block stops before the first line that is not a header, a continuation or base64.
  assert.deepEqual(spans([first, 'Comment: "one \\', 'two"', BODY, 'prose line here', BODY]), [[1, 4, 'ssh2-key']]);
  // In one line (a JSON string).
  assert.deepEqual(spans([`"${first}\\nQUJD\\n${last}\\n"`, 'after']), [[1, 1, 'ssh2-key']]);
  // The public key file of the same format, and prose.
  clean('---- BEGIN SSH2 PUBLIC KEY ----');
  clean('An ssh.com key file starts with BEGIN SSH2 ENCRYPTED PRIVATE KEY between dashes.');
  assert.deepEqual(spans(['---- BEGIN SSH2 PUBLIC KEY ----', 'Comment: "x"', BODY, '---- END SSH2 PUBLIC KEY ----']), []);
});

// The base64 text every encoding of a string that holds `label` shares, worked out the slow way: encode the label
// after 0, 1 and 2 bytes and before every kind of byte, and keep the characters that never change.
function coresOf(label) {
  const out = [];
  for (let pad = 0; pad < 3; pad++) {
    let same = null;
    for (const before of ['\x00', '\xff', 'a', '-']) {
      for (const after of ['\x00\x00\x00', '\xff\xff\xff', '---', 'zzz']) {
        const enc = b64(before.repeat(pad) + label + after);
        same = same === null ? enc.split('') : same.map((c, i) => (c === enc[i] ? c : null));
      }
    }
    out.push(same.join('|').replace(/^\|+/, '').split('||')[0].replace(/\|/g, ''));
  }
  return out;
}

test('finding 6: a PEM key in base64, at every alignment', () => {
  const src = secrets.PATTERNS.find(([n]) => n === 'private-key-b64')[1].source;
  for (const label of ['-----BEGIN ', 'PRIVATE KEY', 'SECRET KEY']) {
    const cores = coresOf(label);
    assert.equal(cores.length, 3);
    for (const c of cores) {
      assert.ok(c.length >= 10, `${label}: ${c}`);
      assert.ok(src.includes(c), `${label}: ${c}`);
    }
  }
  assert.ok(src.includes('LS0tLS1CRUdJTi'));
  const kinds = ['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED ', 'PGP '];
  for (const kind of kinds) {
    for (const word of ['PRIVATE', 'SECRET']) {
      const pem = '-----' + 'BEGIN ' + kind + word + ' KEY' + (kind === 'PGP ' ? ' BLOCK' : '') + '-----\n' + r('MIIEvQ', 20)
        + '\n';
      hits('KEY=' + b64(pem), 'private-key-b64', kind + word);
      hits(b64(pem).replace(/=+$/, ''), 'private-key-b64', kind + word);
      // In a bundle the key follows other text, at any alignment.
      for (const pad of ['x', 'xy', 'xyz', '-----END CERTIFICATE-----\n']) {
        hits('"' + b64(pad + pem) + '"', 'private-key-b64', `${pad.length} + ${kind}${word}`);
      }
    }
  }
  // Public keys, certificates and requests in base64 are no secrets; neither is the bare encoded BEGIN.
  for (const label of ['PUBLIC KEY', 'CERTIFICATE', 'CERTIFICATE REQUEST', 'RSA PUBLIC KEY', 'PGP PUBLIC KEY BLOCK',
    'PGP SIGNATURE', 'X509 CRL']) {
    clean(b64('-----' + 'BEGIN ' + label + '-----\n' + r('MIIBIjANBg', 12) + '\n'), label);
  }
  clean('A base64-encoded PEM file starts with LS0tLS1CRUdJTi, whatever it holds.');
  clean('LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0t' + r('QUJD', 30));
});

test('finding 6: wrapped base64 keys are blocks', () => {
  const pem = '-----' + 'BEGIN OPENSSH PRIVATE' + ' KEY-----\n' + r('b3BlbnNzaC1rZXktdjEAAAAA\n', 12) + '-----'
    + 'END OPENSSH PRIVATE' + ' KEY-----\n';
  for (const width of [64, 76]) {
    const body = wrap(b64(pem), width);
    assert.ok(body.length > 3);
    const n = body.length;
    assert.deepEqual(spans(['intro', ...body, '', 'after']), [[2, n + 1, 'private-key-b64']], `width ${width}`);
    assert.deepEqual(spans(['intro', ...body.map((l) => '> ' + l), '>', '> after']), [[2, n + 1, 'private-key-b64']]);
    assert.deepEqual(spans(['key: |', ...body.map((l) => '    ' + l), 'next: 1']), [[2, n + 1, 'private-key-b64']]);
    assert.deepEqual(spans(['KEY=' + body[0], ...body.slice(1), 'OTHER=1']), [[1, n, 'private-key-b64']]);
    assert.ok(secrets.mayHoldKey(body.join('\n')));
    // Every line after the first matches no pattern alone: the span is what keeps them out.
    for (const l of body.slice(1)) clean(l);
  }
  // A minisign key file in base64 (TAURI_SIGNING_PRIVATE_KEY), wrapped.
  const file = 'untrusted comment: ' + 'rsign encrypted secret key\n' + LOOSE['minisign-key-line'] + '\n';
  const mini = wrap(b64(file), 76);
  assert.ok(mini.length > 2);
  assert.deepEqual(spans(['x', ...mini, 'y z']), [[2, mini.length + 1, 'minisign-key-b64']]);
  assert.deepEqual(spans(['x', ...mini.map((l) => '> ' + l), '', 'y z']), [[2, mini.length + 1, 'minisign-key-b64']]);
  assert.ok(secrets.mayHoldKey(mini.join('\n')));
  // A minisign key line without its comment line, whole and wrapped; and wrapped below its comment line.
  const line = LOOSE['minisign-key-line'];
  assert.deepEqual(spans(['x', line, 'y z']), [[2, 2, 'minisign-key-line']]);
  const parts = wrap(line, 64);
  assert.ok(parts.length > 2);
  assert.deepEqual(spans(['x', ...parts, '', 'y']), [[2, parts.length + 1, 'minisign-key-line']]);
  assert.ok(secrets.mayHoldKey(parts.join('\n')));
  assert.deepEqual(spans(['untrusted comment: ' + 'minisign encrypted secret key', ...parts, 'prose here']),
    [[1, parts.length + 1, 'minisign-key']]);
  // One-line values end at their line; a block ends at the first line that is not pure base64.
  assert.deepEqual(spans([b64(pem), 'the next line is prose', BODY]), [[1, 1, 'private-key-b64']]);
  assert.deepEqual(spans(['a', b64(pem), '', BODY]), [[2, 2, 'private-key-b64']]);
  // A line shorter than 20 characters is the value's last one.
  assert.deepEqual(spans(['a', b64(pem), BODY, 'QUJDRA==', BODY, 'b']), [[2, 4, 'private-key-b64']]);
  assert.deepEqual(spans(['a', b64(pem), BODY, 'NAME=' + BODY, 'b']), [[2, 3, 'private-key-b64']]);
  // Wrapped base64 of something else is no block.
  assert.deepEqual(spans(wrap(b64('-----BEGIN CERTIFICATE-----\n' + r('MIIBIjANBg\n', 30)), 64)), []);
  assert.deepEqual(spans(['RWQ' + r('aB3+', 13) + 'a', BODY]), []);
});

test('finding 6: a minisign secret key line without its comment line', () => {
  const scrypt = b64('Ed' + 'Sc' + 'B2' + r('\x11\x22\x33', 50));
  const plain = b64('Ed' + '\x00\x00' + 'B2' + r('\x11\x22\x33', 50));
  assert.ok(scrypt.startsWith('RWRTY0Iy') && plain.startsWith('RWQAAEIy'));
  hits(scrypt, 'minisign-key-line');
  hits('TAURI_KEY=' + plain, 'minisign-key-line');
  hits('SIGN_' + scrypt, 'minisign-key-line');
  // A public key ("Ed", a key id, the key) and a signature ("Ed" or "ED", a key id, the signature) have random
  // bytes where a secret key names its algorithms.
  for (const id of ['\x01\xa2\xb3\xc4\xd5\xe6\xf7\x08', 'ScB3abcd', 'SdB2abcd', '\x00\x00B3abcd']) {
    clean(b64('Ed' + id + r('\x11\x22\x33\x44', 8)), 'public key');
    clean(b64('Ed' + id + r('\x11\x22\x33\x44', 16)), 'signature');
    clean(b64('ED' + id + r('\x11\x22\x33\x44', 16)), 'prehashed signature');
  }
  clean('RWQ' + r('aB3+', 13) + 'a');
  clean('RWRTY0Iy' + r('a', 39) + ' is one character short');
  clean('x' + scrypt);
  clean('A minisign secret key in base64 starts with RWRTY0Iy or RWQAAEIy.');
  clean('untrusted comment: signature from minisign secret key');
  clean('untrusted comment: minisign public key 1234ABCD');
});

test('finding 6: age, Supabase personal, OpenRouter, Groq and ntfy tokens', () => {
  const body = r('QPZRY9X8', 7) + 'GF';
  hits('AGE-' + 'SECRET-KEY-' + '1' + body, 'age-key');
  hits('AGE-' + 'SECRET-KEY-' + 'PQ-1' + r('QPZRY9X8', 40), 'age-key');
  hits('# created: 2026-01-01\nAGE-' + 'SECRET-KEY-' + '1' + body + '\n', 'age-key');
  clean('AGE-' + 'SECRET-KEY-' + '1' + r('Q', 49) + ' short');
  clean('AGE-' + 'SECRET-KEY-' + '1' + r('b', 58), 'lower case and b are not in the alphabet');
  clean('AGE-' + 'SECRET-KEY-' + '1' + r('QB', 29), 'B is not a bech32 character');
  clean('age1' + r('qpzry9x8', 7) + 'gf is a public key (a recipient)');
  clean('An age identity starts with AGE-SECRET-KEY-1 and is upper case.');

  hits('sb' + 'p_' + r('0a1b2c3d', 5), 'supabase-pat');
  hits('SUPABASE_ACCESS_TOKEN=sb' + 'p_' + r('Zx9', 13) + 'a', 'supabase-pat');
  clean('sb' + 'p_' + r('a', 39) + ' short');
  clean('xsb' + 'p_' + r('0a1b2c3d', 5));
  clean('Personal tokens start with sbp_ and publishable keys with sb_publishable_.');
  clean('sb_publishable_' + r('aB3_-', 8), 'a publishable key is public');

  hits('sk-' + 'or-v1-' + r('0a1b2c3d', 8), 'openrouter-key');
  hits('OPENROUTER_' + 'sk-' + 'or-v1-' + r('0A1B2C3D', 8), 'openrouter-key');
  clean('sk-' + 'or-v1-' + r('0a1b2c3d', 7) + '0a1b2c3 short');
  clean('sk-' + 'or-v1-' + r('g', 64), 'not hex');
  clean('risk-or-v1-' + r('0a1b2c3d', 8));

  hits('gs' + 'k_' + r('aB3d', 13), 'groq-key');
  hits('GROQ-gs' + 'k_' + r('aB3d', 13), 'groq-key');
  clean('gs' + 'k_' + r('a', 51) + ' short');
  clean('logs' + 'k_' + r('aB3d', 13));
  clean('the gsk_ prefix and gsk_client_helper_function_name_that_is_rather_long_indeed_yes');

  const ntfy = 't' + 'k_' + r('a1b2c', 5) + 'd3e4';
  assert.equal(ntfy.length, 32);
  hits(ntfy, 'ntfy-token');
  hits('Authorization: Bearer ' + ntfy, 'ntfy-token');
  hits('"' + ntfy + '"', 'ntfy-token');
  clean('t' + 'k_' + r('a', 28) + ' short');
  clean(ntfy + 'f', 'thirty characters are another thing');
  clean(ntfy + '_x');
  clean('t' + 'k_' + r('A1B2C', 5) + 'D3E4', 'upper case');
  clean('book-' + ntfy);
  clean('my_' + ntfy);
  clean('x' + ntfy);
  clean('tk_inter_widget_names_like_this_one_stay and tk_abcdefghijklmnopqrstuvwxyzabcdefgh too');
});

test('finding 6: a password in a URL', () => {
  const pw = 'hunter2' + 'Zx9';
  const real = [
    'postgres://app:' + pw + '@db.example.com:5432/main',
    'postgresql://app:' + pw + '@localhost/db',
    'mongodb+srv://svc:' + pw + '@cluster0.example.net/?retryWrites=true',
    'redis://:' + pw + '@10.0.0.5:6379/0',
    'https://jo:' + pw + '@git.example.com/repo.git',
    'amqps://bus:' + 'p%40ss%2Fw0rd-9' + '@mq.example.com',
    'smb://jo:' + 'Summer2026!' + '@nas/share',
    'ftp://jo:' + 'abc' + '@[2001:db8::1]/x',
    'mysql://root:' + 'password-is-n0t-this1' + '@127.0.0.1/app',
    'DATABASE_URL="postgres://app:' + pw + '@db/main"',
    'postgres://postgres:' + 'postgresX9k2' + '@db/main',
    // 0.1.4: a word with a capital or digits after it is a weak password, not a placeholder.
    'postgres://app:' + 'MyPassword123' + '@host/db',
    'postgres://app:' + 'Password1' + '@host/db',
    'postgres://app:' + 'Supersecret2024' + '@host/db',
  ];
  for (const u of real) hits('see ' + u + ' here', 'url-password', u.slice(0, 24));
  const placeholders = [
    'postgres://user:password@localhost/db',
    'postgres://user:pass@localhost/db',
    'mysql://root:passwd@host/db',
    'mysql://root:pwd@host/db',
    'redis://default:secret@host:6379',
    'postgres://app:changeme@db/main',
    'https://user:xxxxxxxx@example.com',
    'https://user:XXXX@example.com',
    'https://user:********@example.com',
    'https://user:...@example.com',
    'https://user:<password>@example.com',
    'https://<user>:<your password>@example.com',
    'postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}/db',
    'postgres://${DB_USER:-app}:${DB_PASSWORD:-x}@${DB_HOST}/db',
    'postgres://$DB_USER:$DB_PASSWORD@$DB_HOST/db',
    'postgres://{{user}}:{{password}}@{{host}}/db',
    'postgres://{user}:{password}@{host}/db',
    'postgres://[user]:[password]@host/db',
    'postgres://%DB_USER%:%DB_PASS%@host/db',
    'postgres://USER:PASSWORD@HOST:PORT/DB',
    'postgres://app:DB_PASSWORD@host/db',
    'postgres://app:YOUR_PASSWORD_HERE@host/db',
    'postgres://app:your-password@host/db',
    'postgres://app:your_password_here@host/db',
    'postgres://app:mysecretpassword@host/db',
    'postgres://postgres:postgres@localhost:5432/postgres',
    'amqp://guest:guest@localhost:5672/',
    'mongodb://admin:admin@localhost',
    'mongodb://root:example@mongo:27017/',
    'https://username:token@github.com/org/repo.git',
    'https://oauth2:TOKEN@gitlab.example.com/x.git',
    'https://x-access-token:$GITHUB_TOKEN@github.com/o/r',
    'https://user:api_key@example.com',
    'https://user:test@example.com',
    'https://user:redacted@example.com',
    'ftp://anonymous:foo@bar.example',
  ];
  for (const u of placeholders) clean('see ' + u + ' here');
  const none = [
    'https://example.com:8080/path@2x.png',
    'http://localhost:3000/@vite/client',
    'ssh://git@github.com:22/org/repo.git',
    'ssh://git@github.com/org/repo.git',
    'https://jo@example.com/x',
    'git+https://github.com/org/repo.git@v1.2.3',
    'https://cdn.example.com/npm/@scope/pkg@1.0.0/x.js',
    'docker://ubuntu:22.04@sha256:' + r('0a', 32),
    'docker://node:lts-alpine@sha256:' + r('0a', 32),
    'http://proxy:8080@',
    'https://example.com/a:b@c',
    'see https://example.com: note that jo@example.com wrote it',
    'https://example.com/?next=a:b and mail jo@example.com',
    'time 10:30:15@UTC and ratio 3:4@x',
    'jo:' + pw + '@example.com',
    'scheme://user:password@host is the shape of a URL with a password.',
    'https://jo:' + 'ab' + '@example.com',
  ];
  for (const u of none) clean(u);
});

test('finding 6: %253D and quoted-printable =3D before a key start a token', () => {
  const key = STRICT['openai-key'];
  const gh = LOOSE['github-pat'];
  for (const before of ['key%253D', 'key%25253D', 'key%2520', 'key=3D', 'key=3d', 'x=20', 'x=22', 'x=27', 'token=3D=22',
    'a%3D', 'a\\n', 'a\\u003d', 'a\\"']) {
    hits(before + key + ' end', 'openai-key', before);
    hits(before + gh + ' end', 'github-pat', before);
    hits(before + STRICT['ntfy-token'] + ' end', 'ntfy-token', before);
  }
  // The index is the key's place in the text as it is.
  assert.deepEqual(secrets.scan('key%253D' + key), { pattern: 'openai-key', index: 8 });
  assert.deepEqual(secrets.scan('key=3D' + key), { pattern: 'openai-key', index: 6 });
  assert.deepEqual(secrets.scanAll('a=3D' + key + ' b%253D' + key).map((h) => h.index), [4, 4 + key.length + 7]);
  // Other text after = or % starts none.
  clean('x=3E' + key);
  clean('x=2' + key);
  clean('x%2' + key);
  clean('x=3Dri' + key);
  clean('width=3Dheight and a%253Db in prose');
});

// ---- nit: client_secret at a line end ----

test('nit: client_secret at a line end does not take the next line as its value', () => {
  const cs = 'client' + '_secret';
  const v = r('Zx9-', 4);
  clean(`Then rotate the ${cs}\nimmediately afterwards.`);
  clean(`| ${cs}\n| authentication`);
  clean(`${cs}:\n  description_of_the_field: text`);
  clean(`${cs} =\r\nsomething_longer`);
  clean(`"note": "set the ${cs}\\nimmediately afterwards"`);
  clean(`${cs}\n\n${v}`);
  // On one line, with spaces, tabs, quotes or URL encoding between, it still is one.
  for (const s of [`${cs}: ${v}`, `${cs}\t\t= "${v}"`, `"${cs}": "${v}"`, `${cs}${r(' ', 12)}= ${v}`, `${cs}=${v}`,
    `${cs}%3D${v}`, `${cs}%22%3A%20%22${v}`, `${cs}%253D${v}`, `${cs}=3D${v}`, `${cs}\\u003d${v}`, `${cs}=\\"${v}\\"`]) {
    hits(s, 'client-secret', JSON.stringify(s.slice(13, 30)));
  }
});

// ---- linear time ----

const MB = 1 << 20;
const fill = (unit, n = MB) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

function bestMs(fn, runs = 3) {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    fn();
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (ms < best) best = ms;
  }
  return best;
}

function adversarial() {
  const core = b64('xPRIVATE KEY').slice(2, 14);
  const prefixes = ['---- BEGIN SSH2 ', '---- BEGIN SSH2 ENCRYPTED ', 'LS0tLS1CRUdJTi', '0tLS0tQkVHSU4g', 'tLS0tLUJFR0lOI',
    'LS0tLS1CRUdJTiB' + r('Q', 60), 'RWRTY0Iy', 'RWQAAEIy', 'RWQ', 'AGE-SECRET-KEY-1', 'AGE-SECRET-KEY-', 'AGE-', 'sbp_',
    'sk-or-v1-', 'sk-or-', 'gsk_', 'tk_', '://', '://a:', '://:', '://a:b@', '://a:password', '://a:passpasspasspasspass',
    '://user:user', '://$A:$B@', '://a:a.b-c_d', 'discord.com/api/v1/', 'discord.com/api/v10/webhooks/', 'sk-proj-', '-sk-',
    '_sk-', 'client_secret\n', core];
  const inputs = {
    'letters': fill('a'),
    'upper': fill('Q'),
    'hex': fill('0a1b2c3d'),
    'base64 run': fill('aB3+/'),
    'colons': fill(':'),
    'slashes and colons': fill('://'),
    'at signs': fill('@'),
    'user runs': fill('://' + r('a', 64)),
    'user and password runs': fill('://' + r('a', 64) + ':' + r('b', 100)),
    'password runs without at': fill('://a:' + r('b', 100) + ' '),
    'placeholder words': fill('://a:' + r('pass', 6) + 'x '),
    'placeholder words with separators': fill('://a:' + r('pass-', 6) + 'x '),
    'placeholder near miss': fill('://a:passwordpasswordpasswordpasswordpasswor '),
    'same user near miss': fill('://' + r('a', 60) + ':' + r('a', 59) + 'b '),
    'pem base64 start without label': 'LS0tLS1CRUdJTi' + fill('Q', MB - 14),
    'pem base64 starts': fill('LS0tLS1CRUdJTiB' + r('Q', 64)),
    'pem base64 near miss': fill('LS0tLS1CRUdJTiB' + core.slice(0, 11) + ' '),
    'minisign line near miss': fill('RWRTY0Iy' + r('a', 39) + ' '),
    'age near miss': fill('AGE-SECRET-KEY-1' + r('Q', 49) + ' '),
    'ntfy near miss': fill(' tk_' + r('a', 30)),
    'ntfy near miss short': fill(' tk_' + r('a', 28) + ' '),
    'groq near miss': fill(' gsk_' + r('a', 51) + ' '),
    'openrouter near miss': fill(' sk-or-v1-' + r('a', 63) + ' '),
    'quote marks': fill('> '),
    'equals': fill('='),
    'percent': fill('%'),
  };
  for (const p of prefixes) {
    inputs['prefix repeated: ' + JSON.stringify(p)] = fill(p);
    inputs['prefix spaced: ' + JSON.stringify(p)] = fill(p + ' ');
    inputs['near miss: ' + JSON.stringify(p)] = fill(' ' + p + r('a', 18) + ' ');
    inputs['near miss upper: ' + JSON.stringify(p)] = fill(' ' + p + r('A', 15) + '!');
  }
  return inputs;
}

// The time one pattern takes on every text a scan reads (the text and its decoded copies, made beforehand): the
// pattern's own cost, without the decoding, which 'the second scan' timing covers.
function patternMs(texts, p, runs = 3) {
  const [, re, check] = p;
  return bestMs(() => {
    for (const v of texts) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(v)) !== null) {
        if (check) check(m, v);
        if (m[0].length === 0) re.lastIndex++;
      }
    }
  }, runs);
}

const NEW = ['ssh2-key', 'private-key-b64', 'minisign-key-line', 'age-key', 'supabase-pat', 'openrouter-key', 'groq-key',
  'ntfy-token', 'url-password'];
// Patterns of 0.1.2 whose regex changed in 0.1.3 beyond the boundary.
const CHANGED = ['private-key', 'openai-key', 'client-secret', 'discord-webhook'];

test('every new or changed pattern runs within 50 ms on 1 MB adversarial inputs', () => {
  const patterns = secrets.PATTERNS.filter(([n]) => NEW.includes(n) || CHANGED.includes(n));
  assert.equal(patterns.length, NEW.length + CHANGED.length);
  for (const [label, text] of Object.entries(adversarial())) {
    assert.ok(text.length >= MB - 16, label);
    const texts = secrets.variants(text);
    for (const p of patterns) {
      const ms = patternMs(texts, p);
      assert.ok(ms < limit(50), `${p[0]} on ${label}: ${ms.toFixed(1)} ms`);
    }
  }
});

// Text full of escapes: every one is blanked for the second scan by one callback each, which costs more than a
// pattern does (about 50 ms per megabyte, as in 0.1.2), so these inputs have a test and a limit of their own. The
// patterns themselves are timed on them without the copy.
const ESCAPED = ['%25', '%2525', '%2525252', '%253D ', '=3D', '=20=22', '=2', '\\n', '\\u00', '\\"', '_', '__ ', 'a_',
  '%25%', '%41 '];

test('the second scan and keySpans stay linear', () => {
  const never = [['none', /\x00\x01\x02/g]];
  const patterns = secrets.PATTERNS.filter(([n]) => NEW.includes(n) || CHANGED.includes(n));
  for (const unit of ESCAPED) {
    const text = fill(unit);
    const ms = bestMs(() => secrets.scanAll(text, never));
    assert.ok(ms < limit(150), `blanking ${JSON.stringify(unit)}: ${ms.toFixed(1)} ms`);
    for (const [n, re] of patterns) {
      const one = bestMs(() => { re.lastIndex = 0; while (re.exec(text) !== null) { /* count only */ } });
      assert.ok(one < limit(50), `${n} on ${JSON.stringify(unit)}: ${one.toFixed(1)} ms`);
    }
  }
  const first = b64('-----' + 'BEGIN OPENSSH PRIVATE' + ' KEY-----\n' + r('b3Blbn', 4));
  const shapes = {
    'one line of quote marks': [fill('> ')],
    'one line of spaces': [fill(' ')],
    'one line of base64': [first + fill('QUJD')],
    'quote lines': fill('>\n').split('\n'),
    'quoted base64 lines': fill('> ' + BODY + '\n').split('\n'),
    'wrapped base64': (first + '\n' + fill(BODY + '\n')).split('\n'),
    'block starts': fill(first + '\nprose here\n').split('\n'),
    'ssh2 starts': fill('---- ' + 'BEGIN SSH2 ENCRYPTED PRIVATE' + ' KEY ----\nComment: x \\\nprose\nprose\n').split('\n'),
    'pem starts': fill(BEGIN('PGP SECRET') + '\nprose here\n').split('\n'),
    'minisign key line starts': fill(LOOSE['minisign-key-line'].slice(0, 60) + '\n').split('\n'),
  };
  for (const [label, lines] of Object.entries(shapes)) {
    const text = lines.join('\n');
    const ms = bestMs(() => { secrets.mayHoldKey(text); secrets.keySpans(lines); });
    assert.ok(ms < limit(250), `keySpans on ${label}: ${ms.toFixed(1)} ms`);
  }
});

test('names, count and signature: nine new patterns, none renamed', () => {
  const names = secrets.PATTERNS.map(([n]) => n);
  // 38 in 0.1.3; 0.1.4 adds eight after them (regress-014-secrets).
  assert.equal(names.length, 46);
  assert.equal(new Set(names).size, names.length);
  for (const n of NEW) assert.ok(names.includes(n), n);
  assert.deepEqual(names.slice(0, 29), ['private-key', 'github-pat', 'github-fine-pat', 'anthropic-key', 'openai-key',
    'aws-access-key', 'slack-token', 'client-secret', 'jwt', 'google-oauth-secret', 'google-api-key', 'github-token',
    'stripe-key', 'riot-key', 'huggingface-token', 'discord-bot-token', 'gitlab-token', 'npm-token', 'pypi-token',
    'sendgrid-key', 'telegram-bot-token', 'xai-key', 'putty-key', 'minisign-key', 'minisign-key-b64', 'supabase-secret',
    'stripe-webhook-secret', 'discord-webhook', 'slack-webhook']);
  assert.match(secrets.signature(), /^[0-9a-f]{16}$/);
  // keySpans names are pattern names, so secret_hit rows of blocks and of lines read alike.
  for (const n of ['private-key', 'putty-key', 'minisign-key', 'ssh2-key', 'private-key-b64', 'minisign-key-b64',
    'minisign-key-line']) assert.ok(names.includes(n), n);
});
