'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rmTree, limit } = require('./portable');

const secrets = require('../scripts/lib/secrets');
const { maskEmails } = require('../scripts/lib/mask');

let home;
let savedHome;

beforeEach(() => {
  savedHome = process.env.XCUE_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  process.env.XCUE_HOME = home;
  fs.mkdirSync(path.join(home, 'index'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.XCUE_HOME; else process.env.XCUE_HOME = savedHome;
  rmTree(home);
});

// Key-shaped values are built at run time, so the repository never holds a string that looks like a real key.
const r = (s, n) => s.repeat(n);
const KEYS = {
  'private-key': '-----' + 'BEGIN RSA PRIVATE' + ' KEY-----',
  'github-pat': 'gh' + 'p_' + r('aB3', 12),
  'github-fine-pat': 'github' + '_pat_' + r('aB3_', 16),
  'anthropic-key': 'sk-' + 'ant-' + 'api03-' + r('Ab9_-', 6),
  'openai-key': 'sk-' + r('Ab9', 10),
  'aws-access-key': 'AK' + 'IA' + r('A1B2', 4),
  'slack-token': 'xo' + 'xb-' + r('12-ab', 4),
  'client-secret': 'client' + '_secret: "' + r('Zx9-', 4) + '"',
  'jwt': 'ey' + 'J' + r('hbGciOiJ', 4) + '.' + 'eyJzdWIi',
  'google-oauth-secret': 'GOC' + 'SPX-' + r('aB3_-', 5),
  'google-api-key': 'AI' + 'za' + r('Sy0_-', 7),
  'github-token': 'gh' + 'o_' + r('aB3', 12),
  'stripe-key': 's' + 'k_live_' + r('aB3d', 5),
  'riot-key': 'RG' + 'API-' + '0a1b2c3d-' + '4e5f-' + '6a7b-' + '8c9d-' + '0e1f2a3b4c5d',
  'huggingface-token': 'h' + 'f_' + r('aB3', 11),
  // A Discord token's first part is the base64 of a decimal user id.
  'discord-bot-token': Buffer.from('1234567890' + '12345678').toString('base64') + '.' + 'GaBcDe' + '.' + r('aB3_-', 7),
  'gitlab-token': 'gl' + 'pat-' + r('aB3_-', 4),
  'npm-token': 'np' + 'm_' + r('aB3', 12),
  'pypi-token': 'py' + 'pi-' + 'AgEIcHlw' + 'aS5vcmc' + r('aB3_-', 12),
  'sendgrid-key': 'S' + 'G.' + r('aB3_-', 4) + 'aB' + '.' + r('aB3_-', 8) + 'aB3',
  'telegram-bot-token': '1234' + '56789' + ':A' + 'A' + r('aB3_-', 6) + 'aB3',
  'xai-key': 'x' + 'ai-' + r('aB3', 8),
  // 0.1.2
  'putty-key': 'PuTTY-User-Key' + '-File-3: ssh-ed25519',
  'minisign-key': 'untrusted comment: ' + 'rsign encrypted secret key',
  'minisign-key-b64': Buffer.from('untrusted comment: ' + 'minisign encrypted secret key\nRWQ').toString('base64'),
  'supabase-secret': 'sb_' + 'secret_' + r('aB3_-', 5),
  'stripe-webhook-secret': 'wh' + 'sec_' + r('aB3+/', 6),
  'discord-webhook': 'https://discord.com/api/web' + 'hooks/' + '1234567890' + '12345678/' + r('aB3_-', 14),
  'slack-webhook': 'https://hooks.slack' + '.com/services/' + 'T0000AAAA/' + 'B0000BBBB/' + r('aB3x', 6),
  // 0.1.3
  'ssh2-key': '---- ' + 'BEGIN SSH2 ENCRYPTED PRIVATE' + ' KEY ----',
  'private-key-b64': Buffer.from('-----' + 'BEGIN OPENSSH PRIVATE' + ' KEY-----\nb3Blbn').toString('base64'),
  'minisign-key-line': Buffer.from('Ed' + 'Sc' + 'B2' + r('\x01\x02\x03', 50)).toString('base64'),
  'age-key': 'AGE-' + 'SECRET-KEY-' + '1' + r('QPZRY9X8', 7) + 'GF',
  'supabase-pat': 'sb' + 'p_' + r('0a1b2c3d', 5),
  'openrouter-key': 'sk-' + 'or-v1-' + r('0a1b2c3d', 8),
  'groq-key': 'gs' + 'k_' + r('aB3d', 13),
  'ntfy-token': 't' + 'k_' + r('a1b2c', 5) + 'd3e4',
  'url-password': 'postgres://app' + ':' + 'hunter2Zx9' + '@db.example.com/main',
  // 0.1.4
  'credential-assignment': 'BETTER_AUTH' + '_SECRET=' + 'Zx9kQ2vR7tL0wZ4m',
  'google-oauth-token': 'ya' + '29.' + r('a0Bx9_', 5),
  'google-refresh-token': '1/' + '/0' + r('gAb9_', 6),
  'resend-key': 're' + '_' + r('Ab12Cd', 4),
  'bearer-token': 'Bea' + 'rer ' + r('aB3x9', 5),
  'basic-auth': 'Bas' + 'ic ' + Buffer.from('deploy:' + 'Zx9kq2Lw').toString('base64'),
  'telegram-bot-url': 'https://api.telegram.org/bot' + '1234' + '56789' + ':A' + 'A' + r('aB3_-', 6) + 'aB3',
  'openssh-key-body': 'b3BlbnNz' + 'aC1rZXktdjEA' + r('AAAAB', 4),
};

// More shapes per pattern: OpenAI project, service-account and admin keys, Stripe test and restricted keys, the other
// GitHub token kinds, a test.pypi.org token, the shortest and longest Discord ids.
const MORE = [
  ['openai-key', 'sk-' + 'proj-' + r('Ab9_-', 30)],
  ['openai-key', 'sk-' + 'svcacct-' + r('Ab9_-', 10)],
  ['openai-key', 'sk-' + 'admin-' + r('Ab9-_', 5)],
  ['stripe-key', 's' + 'k_test_' + r('aB3d', 6)],
  ['stripe-key', 'r' + 'k_live_' + r('aB3d', 25)],
  ['stripe-key', 'r' + 'k_test_' + r('aB3d', 4)],
  ['github-token', 'gh' + 'u_' + r('aB3', 12)],
  ['github-token', 'gh' + 's_' + r('aB3', 12)],
  ['github-token', 'gh' + 'r_' + r('aB3', 12)],
  ['github-pat', 'gh' + 'p_' + r('aB3', 12)],
  ['pypi-token', 'py' + 'pi-' + 'AgENdGVzdC5' + 'weXBpLm9yZw' + r('aB3_-', 12)],
  ['riot-key', 'RG' + 'API-' + 'ABCDEF01-' + '2345-' + '6789-' + 'abcd-' + 'ef0123456789'],
  ['discord-bot-token', Buffer.from('8' + r('0', 16)).toString('base64').replace(/=+$/, '') + '.' + 'Ab_-9z' + '.'
    + r('aB3_-', 6) + 'aB'],
  ['discord-bot-token', Buffer.from('9' + r('9', 19)).toString('base64').replace(/=+$/, '') + '.' + 'Ab_-9z' + '.'
    + r('aB3_-', 8)],
  ['telegram-bot-token', '1234' + '5678' + ':A' + 'A' + r('aB3_-', 6) + 'aB3'],
];

test('every built-in pattern catches a key-shaped value', () => {
  const names = secrets.PATTERNS.map(([n]) => n);
  assert.deepEqual(Object.keys(KEYS).sort(), names.slice().sort());
  for (const [name, value] of Object.entries(KEYS)) {
    const hit = secrets.scan('config line: ' + value + ' end', secrets.PATTERNS);
    assert.ok(hit, name);
    assert.equal(hit.pattern, name);
  }
});

test('more shapes: OpenAI project and admin keys, Stripe, GitHub token kinds, test PyPI, Discord id lengths', () => {
  for (const [name, value] of MORE) {
    const hit = secrets.scan('value: ' + value + ' end', secrets.PATTERNS);
    assert.ok(hit, value.slice(0, 8));
    assert.equal(hit.pattern, name, value.slice(0, 8));
  }
});

test('a hit holds the pattern name and position, never the value', () => {
  const text = 'abc ' + KEYS['github-pat'];
  const hit = secrets.scan(text);
  assert.deepEqual(Object.keys(hit).sort(), ['index', 'pattern']);
  assert.equal(hit.index, 4);
  assert.ok(!JSON.stringify(hit).includes('aB3'));
});

test('prose that only names a key format stays findable', () => {
  const prose = [
    'Anthropic keys start with sk-ant- and are long.',
    'use ghp_ tokens for the CI bot',
    'AWS keys begin with AKIA; rotate them yearly.',
    'Slack tokens look like xoxb- followed by digits.',
    'Set client_secret in the vault, never here.',
    'client_secret: see vault',
    'A JWT starts with eyJ and has three parts.',
    'Google OAuth secrets start with GOCSPX- too.',
    'API keys for Maps start with AIza.',
    'github_pat_ is the fine-grained prefix',
    'An sk- key is an OpenAI key.',
    'The header reads BEGIN PRIVATE KEY in a PEM file.',
    'OpenAI project keys start with sk-proj- and service accounts use sk-svcacct- or sk-admin-.',
    'Stripe secret keys begin with sk_live_ or sk_test_; restricted keys with rk_live_.',
    'Riot keys look like RGAPI- followed by a UUID.',
    'Hugging Face tokens start with hf_ and are read-only by default.',
    'GitHub also issues gho_, ghu_, ghs_ and ghr_ tokens.',
    'A Discord bot token has three parts joined by dots, the first starting with M, N or O.',
    'GitLab tokens start with glpat- and npm tokens with npm_.',
    'PyPI tokens start with pypi-AgEIcHlwaS5vcmc and are long.',
    'SendGrid keys start with SG. and a Telegram bot token is the bot id, a colon and AA.',
    'xAI keys start with xai- as well.',
    'ObservableCollectionHelpers.Config.ValidateAllRegisteredHandlersNow is a long dotted name.',
    'NotificationSettingsPanel.render.shouldComponentUpdateWithProps too.',
    'Call 0123456789:AA at the office, ext 12.',
    'the hf_hub_download helper and the npm_config_cache variable',
    'see the sk-proj-overview page and the rk_live_ toggle',
  ];
  for (const p of prose) assert.equal(secrets.scan(p), null, p);
});

test('a token boundary is required before the prefix', () => {
  assert.equal(secrets.scan('risk-assessmentframeworkoverview2026'), null);
  assert.equal(secrets.scan('the task-abcdefghijklmnopqrstuvwxyz plan'), null);
  assert.equal(secrets.scan('MYAKIA' + r('A1B2', 4)), null);
  assert.equal(secrets.scan('x' + KEYS['github-pat']), null);
  // 0.1.3: a distinctive prefix may follow - or _ (deploy-ghp_..., MAPS_KEY_AIza...); a short or ambiguous one may not.
  assert.equal(secrets.scan('x_' + KEYS['google-api-key']).pattern, 'google-api-key');
  assert.equal(secrets.scan('a-_' + KEYS['google-api-key']).pattern, 'google-api-key');
  assert.equal(secrets.scan('x_' + KEYS['openai-key']), null);
  assert.equal(secrets.scan('a-' + KEYS['openai-key']), null);
  const strict = ['discord-bot-token', 'sendgrid-key', 'telegram-bot-token'];
  for (const name of ['github-token', 'stripe-key', 'riot-key', 'huggingface-token', 'discord-bot-token', 'gitlab-token',
    'npm-token', 'pypi-token', 'sendgrid-key', 'telegram-bot-token', 'xai-key']) {
    assert.equal(secrets.scan('x' + KEYS[name]), null, name);
    if (strict.includes(name)) assert.equal(secrets.scan('-' + KEYS[name]), null, name);
    else assert.equal(secrets.scan('-' + KEYS[name]).pattern, name);
    assert.ok(secrets.scan('"' + KEYS[name] + '"'), name);
  }
  // A bot id of 11 digits is no Telegram bot id: the digits must start the token.
  assert.equal(secrets.scan('12' + KEYS['telegram-bot-token']), null);
  // A boundary character before the prefix keeps the hit.
  assert.ok(secrets.scan('key=' + KEYS['openai-key']));
  assert.ok(secrets.scan('(' + KEYS['aws-access-key'] + ')'));
});

test('content one character short of the key shape is not a hit', () => {
  const short = [
    'gh' + 'p_' + r('a', 35),
    'sk-' + 'ant-' + r('a', 19),
    'sk-' + r('a', 19),
    'AK' + 'IA' + r('A', 15),
    'xo' + 'xp-' + r('1', 9),
    'client' + '_secret=' + r('a', 7),
    'ey' + 'J' + r('a', 19) + '.',
    'GOC' + 'SPX-' + r('a', 19),
    'AI' + 'za' + r('a', 34),
    'github' + '_pat_' + r('a', 59),
    'gh' + 'o_' + r('a', 35),
    'sk-' + 'proj-' + r('a', 19),
    's' + 'k_live_' + r('a', 15),
    'RG' + 'API-' + '0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5',
    'h' + 'f_' + r('a', 29),
    Buffer.from('1234567890' + '12345678').toString('base64') + '.' + 'GaBcDe' + '.' + r('a', 26),
    Buffer.from('1234567890' + '12345678').toString('base64') + '.' + 'GaBcD' + '.' + r('a', 30),
    'gl' + 'pat-' + r('a', 19),
    'np' + 'm_' + r('a', 35),
    'py' + 'pi-' + 'AgEIcHlw' + 'aS5vcmc' + r('a', 49),
    'S' + 'G.' + r('a', 21) + '.' + r('a', 43),
    'S' + 'G.' + r('a', 22) + '.' + r('a', 42),
    '1234' + '567' + ':A' + 'A' + r('a', 33),
    '1234' + '56789' + ':A' + 'A' + r('a', 32),
    'x' + 'ai-' + r('a', 19),
  ];
  for (const s of short) assert.equal(secrets.scan(s + ' '), null, s);
  assert.equal(secrets.scan('ey' + 'J' + r('a', 40)), null, 'a JWT needs the dot');
});

test('compile adds user patterns; a bad pattern is skipped', () => {
  const pats = secrets.compile(['INTERNAL-[0-9]{6}', '(unclosed']);
  assert.equal(pats.length, secrets.PATTERNS.length + 1);
  const hit = secrets.scan('ticket INTERNAL-123456', pats);
  assert.equal(hit.pattern, 'extra-1');
  assert.equal(secrets.scan('ticket INTERNAL-123456', secrets.PATTERNS), null);
});

test('scanAll finds every hit, scan the first', () => {
  const text = KEYS['openai-key'] + ' and ' + KEYS['aws-access-key'] + ' and ' + KEYS['openai-key'];
  const all = secrets.scanAll(text);
  assert.deepEqual(all.map((h) => h.pattern).sort(), ['aws-access-key', 'openai-key', 'openai-key']);
  assert.equal(secrets.scanAll('', secrets.PATTERNS).length, 0);
  assert.equal(secrets.scan(''), null);
});

// ---- linear time on adversarial input ----

const MB = 1 << 20;
const fill = (unit, n = MB) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

function adversarial() {
  const prefixes = ['-----BEGIN ', 'ghp_', 'github_pat_', 'sk-ant-', 'sk-', 'AKIA', 'xoxb-', 'client_secret', 'eyJ',
    'GOCSPX-', 'AIza', 'client_secret="', 'sk-proj-', 'sk-svcacct-', 'sk-admin-', 'gho_', 'ghs_', 'sk_live_',
    'rk_test_', 'RGAPI-', 'RGAPI-0a1b2c3d-', 'hf_', 'MTIz', 'MTIzNDU2Nzg5MDEyMzQ1Njc4.', 'MTIzNDU2Nzg5MDEyMzQ1Njc4.aBcDeF.',
    'glpat-', 'npm_', 'pypi-AgEIcHlwaS5vcmc', 'SG.', 'SG.aaaaaaaaaaaaaaaaaaaaaa.', '123456789:AA', '123456789:', 'xai-'];
  const inputs = {
    'letters': fill('a'),
    'class run': fill('aZ9_-'),
    'upper and spaces': fill('A '),
    'private key header without end': '-----BEGIN ' + fill('A', MB - 11),
    'jwt without dot': 'eyJ' + fill('a', MB - 3),
    'client secret run': 'client_secret' + fill(' ', MB / 2) + fill('a', MB / 2),
    'digits': fill('1234567890'),
    'digits and colons': fill('123456789:'),
    'dotted base64 runs': fill('MTIzNDU2Nzg5MDEyMzQ1Njc4.'),
    'dotted base64 near miss': fill(' MTIzNDU2Nzg5MDEyMzQ1Njc4.aBcDeF.' + 'a'.repeat(26)),
    'many dots': fill('M.'),
    'uuid-like runs': fill('RGAPI-0a1b2c3d-4e5f-6a7b-8c9d-'),
  };
  for (const p of prefixes) {
    inputs['prefix repeated: ' + p] = fill(p);
    inputs['prefix spaced: ' + p] = fill(p + ' ');
    // Near misses: the prefix plus key-shaped content one character short, again and again.
    inputs['near miss: ' + p] = fill(' ' + p + 'a'.repeat(18) + ' ');
    inputs['near miss upper: ' + p] = fill(' ' + p + 'A'.repeat(15) + '!');
  }
  return inputs;
}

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

test('every pattern runs within 50 ms on 1 MB adversarial inputs', () => {
  const inputs = adversarial();
  for (const [label, text] of Object.entries(inputs)) {
    assert.ok(text.length >= MB - 16, label);
    const texts = secrets.variants(text);
    for (const p of secrets.PATTERNS) {
      const ms = patternMs(texts, p);
      assert.ok(ms < limit(50), `${p[0]} on "${label}": ${ms.toFixed(1)} ms`);
    }
  }
});

test('maskEmails runs within 50 ms on 1 MB adversarial inputs', () => {
  const inputs = {
    'letters': fill('a'),
    'at signs': fill('@'),
    'local then at': fill('a@'),
    'dots and at': fill('a.@'),
    'long local runs': fill('a'.repeat(300) + '@'),
    'long domains without tld': fill('x@' + 'b'.repeat(300) + ' '),
    'dotted domain': 'x@' + fill('a.', MB - 2),
    'domain digits after dot': fill('x@y.1'),
    'near miss one letter tld': fill('ab@cd.e '),
    'many real addresses': fill('ab@cd.ef '),
    'mixed': fill('a%b+c@d-e.f.gh.@.'),
  };
  for (const [label, text] of Object.entries(inputs)) {
    const ms = bestMs(() => maskEmails(text));
    assert.ok(ms < limit(50), `maskEmails on "${label}": ${ms.toFixed(1)} ms`);
  }
});
