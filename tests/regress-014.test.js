'use strict';
// Owner test of 0.1.3 (3 Dec 2026, FINDINGS-FOR-XCUE-0.1.3): 1 (credentials without a known prefix), 2 (index --forget
// overreach), 3 (the prompt hook's freshness budget), 4 (split and encoded keys, key bodies without their BEGIN line,
// weak URL passwords, Telegram API URLs), 5 (seven invisible code points), 6 (a junction swapped under a source root,
// a doc that became a hard link), 7 (a Claude config folder no session recorded) and the nits.
// Key-shaped values are built at run time, so the repository never holds a string that looks like a real key.
process.env.TZ = 'UTC';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const config = require('../scripts/lib/config');
const store = require('../scripts/lib/store');
const indexer = require('../scripts/lib/indexer');
const query = require('../scripts/lib/query');
const secrets = require('../scripts/lib/secrets');
const pointer = require('../scripts/lib/pointer');
const deny = require('../scripts/lib/deny');
const walk = require('../scripts/lib/walk');
const { rmTree, limit } = require('./portable');

delete process.env.XCUE_DRY;
delete process.env.XCUE;

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'xcue.js');
const PROMPT = path.join(ROOT, 'scripts', 'hook-prompt.js');
const PREFIX = 'xcue pointers (unverified until read): ';

const r = (s, n) => s.repeat(n);
const b64 = (s) => Buffer.from(s, 'latin1').toString('base64');
const name = (text) => {
  const hit = secrets.scan(text);
  return hit ? hit.pattern : null;
};
const hits = (text, pattern, label) => assert.equal(name(text), pattern, label || JSON.stringify(text.slice(0, 50)));
const caught = (text, label) => assert.notEqual(name(text), null, label || JSON.stringify(text.slice(0, 60)));
const clean = (text, label) => assert.equal(name(text), null, label || JSON.stringify(text.slice(0, 60)));

// A random-looking value of n characters: letters of both cases and digits.
const RND = 'Xk9pQ2vR7tL0wZ4mN8bC1dF6hJ3sY5uA';
const rnd = (n) => r(RND, Math.ceil(n / RND.length)).slice(0, n);

function setup(t, patch = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  const home = path.join(base, 'home');
  const proj = path.join(base, 'proj');
  const notes = path.join(proj, 'notes');
  for (const d of [home, notes]) fs.mkdirSync(d, { recursive: true });
  process.env.XCUE_HOME = home;
  const env = { base, home, proj, notes };
  env.raw = {
    indexDir: path.join(home, 'index'), scopes: [proj],
    sources: [{ name: 'notes', kind: 'dir', root: notes, recursive: true }], ...patch,
  };
  env.reload = (more = {}) => {
    env.raw = { ...env.raw, ...more };
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(env.raw));
    env.cfg = config.load();
    env.dbFile = store.dbPath(env.cfg);
    return env.cfg;
  };
  env.reload();
  env.write = (rel, text, root = notes) => {
    const f = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  env.pass = (opts = {}) => indexer.runPass(env.cfg, { quiet: true, ...opts });
  env.db = (fn) => {
    const db = store.openRead(env.dbFile);
    try { return fn(db); } finally { db.close(); }
  };
  env.docs = () => env.db((db) => db.prepare('SELECT path FROM doc ORDER BY path').all().map((x) => x.path));
  env.childEnv = (extra = {}) => {
    const e = { ...process.env, XCUE_HOME: home, HOME: base, USERPROFILE: base, XCUE_DOCTOR_CLAUDE: 'off', ...extra };
    for (const k of ['XCUE', 'XCUE_DRY', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'CLAUDE_CONFIG_DIR']) delete e[k];
    return e;
  };
  env.cli = (args, extra = {}) => {
    const x = spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
      encoding: 'utf8', env: env.childEnv(extra), timeout: 60000, cwd: base,
    });
    return { code: x.status, out: x.stdout || '', err: x.stderr || '' };
  };
  env.prompt = (prompt, session = 'sess-1') => {
    const x = spawnSync(process.execPath, ['--no-warnings', PROMPT], {
      input: JSON.stringify({ session_id: session, transcript_path: '', cwd: proj, hook_event_name: 'UserPromptSubmit',
        prompt }),
      env: env.childEnv(), encoding: 'utf8', timeout: 30000,
    });
    assert.equal(x.status, 0, x.stderr);
    return x.stdout ? JSON.parse(x.stdout).hookSpecificOutput.additionalContext : '';
  };
  t.after(() => rmTree(base));
  return env;
}

// Same size, same mtime: what a stat of the file alone cannot tell apart.
function sameStat(file, from) {
  const st = fs.statSync(from);
  fs.utimesSync(file, st.atime, st.mtime);
}

// ---- item 1: credentials without a known prefix ----

test('item 1: values assigned to credential-like names are caught, in every format of the finding', () => {
  const v = rnd(32);
  const cases = [
    'BETTER_AUTH_SECRET=' + v,
    'DISCORD_CLIENT_SECRET=' + v,
    'discord_client_secret: "' + v + '"',
    '"clientSecret": "' + v + '"',
    'CLOUDFLARE_API_TOKEN=' + v,
    'TAURI_SIGNING_PRIVATE_KEY_PASSWORD=' + 'hunter2' + 'Zx9q',
    'RESEND_API_KEY=' + 're_' + 'Ab12Cd34_' + rnd(24),
    'aws_secret_access_key = ' + 'wJalrXUtnFEMI/K7MDENG/' + 'bPxRfiCYEXAMPLEKEY',
    '//registry.npmjs.org/:_authToken=' + '0a1b2c3d-4e5f-' + '6a7b-8c9d-0e1f2a3b4c5d',
    'Cookie: better-auth.session_token=' + rnd(32) + '.' + rnd(43),
    'export GITHUB_TOKEN=\'' + v + '\'',
    'secret_key_base: ' + rnd(64),
    'api-key: ' + v,
    '$env:API_KEY = "' + v + '"',
    "'password' => '" + 'Summer2026' + "!'",
    'token := "' + v + '"',
    'DB_PASS=' + 'Tr0ub4dor3x',
    'password2 = ' + rnd(20),
  ];
  for (const c of cases) caught(c);
  // An rclone config dump: token JSON, obscured password and password2.
  const rclone = [
    '[gdrive]', 'type = drive', 'client_id = 1234-abc.apps.googleusercontent.com',
    'token = {"access_token":"' + 'ya' + '29.' + 'a0Af' + rnd(40) + '","token_type":"Bearer","refresh_token":"' + '1/'
      + '/0g' + rnd(40) + '","expiry":"2026-12-03T10:00:00Z"}',
    '', '[crypt]', 'type = crypt', 'password = ' + 'cMH6Y8lmxS9kuU-4JMnKUWqNakiQTVxRV0',
    'password2 = ' + 'Zq8kLm3Np0Rs7TuVw2Xy',
  ];
  for (const line of rclone.slice(3)) if (line.includes('=') && !line.startsWith('type')) caught(line);
  // Each alone, as the finding lists them.
  hits('ya' + '29.' + 'a0AfH6SMBx' + r('Q9z_', 8), 'google-oauth-token');
  hits('"1/' + '/0g' + rnd(40) + '"', 'google-refresh-token');
  hits('use ' + 're_' + 'Ab12Cd34_' + rnd(24) + ' here', 'resend-key');
  hits('Authorization: Bearer ' + rnd(40), 'bearer-token');
  hits('Authorization: Basic ' + b64('deploy:' + 'Zx9kq2Lw'), 'basic-auth');
  hits('curl -H "authorization: bearer ' + rnd(40) + '"', 'bearer-token');
});

test('item 1: names, references, placeholders and prose stay findable', () => {
  const none = [
    'secret: process.env.BETTER_AUTH_SECRET',
    'secret: env("BETTER_AUTH_SECRET")',
    'BETTER_AUTH_SECRET=${BETTER_AUTH_SECRET}',
    'BETTER_AUTH_SECRET=<generate with openssl rand -base64 32>',
    'token: generateRandomToken',
    'token: accessToken',
    'clientSecret: discordClientSecret',
    'token_type: Bearer',
    'tokenizer: bert-base-uncased-v2',
    'passwordHash: varchar(255)',
    'TOKEN_URL=https://oauth2.googleapis.com/token',
    'token_uri: "https://oauth2.googleapis.com/token"',
    'password: <your-password>',
    'password: ********',
    'api_key: YOUR_API_KEY_HERE',
    'secret_key: your-secret-key-here',
    'max_tokens = 4096',
    'token_expiry: 2026-12-03T10:00:00Z',
    'private_key: ~/.ssh/id_ed25519',
    'private_key: /home/user/.ssh/id_ed25519',
    'compass: north-north-west-2',
    'bypass: enabled_for_admins_v2',
    'token: github_token_v2',
    'API_KEY = AUTH_SECRET_2',
    'secret_name: prod_db_password_v2',
    'password: required',
    'version: 1.2.3 token: 1.2.3',
    'Basic configuration options for internationalization',
    'Bearer authentication is described in RFC 6750',
    'Authorization: Bearer YOUR_ACCESS_TOKEN_HERE',
    'Authorization: Bearer ${TOKEN}',
    'Authorization: Basic ' + b64('user:password'),
    're_render_components_on_every_change',
    'the tokens: input and output are counted',
  ];
  for (const c of none) clean(c);
});

test('item 1: the generic rule is linear on adversarial input', () => {
  const MB = 1 << 20;
  const fill = (u) => u.repeat(Math.ceil(MB / u.length)).slice(0, MB);
  const re0 = secrets.PATTERNS.find(([n]) => n === 'credential-assignment');
  const others = secrets.PATTERNS.filter(([n]) => ['bearer-token', 'basic-auth', 'resend-key', 'google-oauth-token',
    'google-refresh-token', 'telegram-bot-url', 'openssh-key-body'].includes(n));
  const inputs = [fill('secret='), fill('token:'), fill('token: a'), fill('secret' + r(' ', 9)), fill('password'),
    fill('token_key_key='), fill('secret: ' + r('a', 300) + ' '), fill('passpass: x '), fill('Bearer '),
    fill('Bearer ' + r('a', 19) + ' '), fill('Basic ' + r('QUJD', 3) + ' '), fill('re_' + r('a', 19) + ' '),
    fill('ya29.'), fill('1//0'), fill('/bot123456789:AA'), fill('b3BlbnNzaC1rZXktdjEA ')];
  for (const text of inputs) {
    // The pattern's own cost on every text a scan reads (the decoded copies made beforehand), checks included.
    const texts = secrets.variants(text);
    for (const [n, re, check] of [re0, ...others]) {
      let best = Infinity;
      for (let i = 0; i < 2; i++) {
        const t0 = process.hrtime.bigint();
        for (const v of texts) {
          re.lastIndex = 0;
          let m;
          while ((m = re.exec(v)) !== null) if (check && !check(m, v)) re.lastIndex = m.index + 1;
        }
        best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
      }
      assert.ok(best < limit(50), `${n} on ${JSON.stringify(text.slice(0, 20))}: ${best.toFixed(1)} ms`);
    }
  }
});

test('the decoding behind the second and third scans stays linear', () => {
  const MB = 1 << 20;
  const fill = (u) => u.repeat(Math.ceil(MB / u.length)).slice(0, MB);
  const never = [['none', /\x00\x01\x02/g]];
  for (const unit of ['a\u200B', '\uFF41', '&#95;', '&lowbar;', '%5F', '%255F', '\\u005f', '\\x5f', 'ab12cd34ef\n',
    '> ab12cd34\n> ef', 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldY\n', 'a=\n', '\uD835\uDC00']) {
    const text = fill(unit);
    let best = Infinity;
    for (let i = 0; i < 2; i++) {
      const t0 = process.hrtime.bigint();
      secrets.scanAll(text, never);
      best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
    }
    assert.ok(best < limit(250), `${JSON.stringify(unit)}: ${best.toFixed(1)} ms`);
  }
});

// ---- item 4: split and encoded keys ----

test('item 4: a key split by an invisible character, a line wrap, an entity, %- or \\u encoding, fullwidth or base64', () => {
  const ghp = 'gh' + 'p_' + r('aB3', 12);
  const variants = {
    'zero-width space': ghp.slice(0, 10) + '​' + ghp.slice(10),
    'soft hyphen': ghp.slice(0, 10) + '­' + ghp.slice(10),
    'word joiner': ghp.slice(0, 10) + '⁠' + ghp.slice(10),
    'line wrap': 'key:\n' + ghp.slice(0, 20) + '\n' + ghp.slice(20),
    'indented wrap': 'key:\n    ' + ghp.slice(0, 20) + '\n    ' + ghp.slice(20),
    'quoted wrap': '> key:\n> ' + ghp.slice(0, 20) + '\n> ' + ghp.slice(20),
    'decimal entity': 'gh' + 'p&#95;' + r('aB3', 12),
    'hex entity': '&#x67;' + 'hp_' + r('aB3', 12),
    'named entity': 'gh' + 'p&lowbar;' + r('aB3', 12),
    'percent': 'gh' + 'p%5F' + r('aB3', 12),
    'percent twice': 'gh' + 'p%255F' + r('aB3', 12),
    'json unicode': '\\u0067' + 'hp_' + r('aB3', 12),
    'hex escape': '\\x67' + 'hp_' + r('aB3', 12),
    'fullwidth': 'ｇｈｐ＿' + r('ａＢ３', 12),
    'base64': 'stored as ' + b64(ghp) + ' here',
    'base64url': 'stored as ' + Buffer.from('token=' + ghp).toString('base64url') + ' here',
    'quoted-printable soft break': ghp.slice(0, 20) + '=\n' + ghp.slice(20),
  };
  for (const [label, text] of Object.entries(variants)) hits(text, 'github-pat', label);
  // The hit's index points into the text as it stands, so verify and secret_hit rows name the right line.
  const text = 'line one\nline two\nkey: gh' + 'p&#95;' + r('aB3', 12) + '\n';
  const hit = secrets.scan(text);
  assert.equal(text.slice(0, hit.index).split('\n').length, 3);
  const wrapped = 'a\nb\nkey:\n' + ghp.slice(0, 20) + '\n' + ghp.slice(20);
  assert.equal(wrapped.slice(0, secrets.scan(wrapped).index).split('\n').length, 4);
  // Prose with line ends, words and ordinary entities is not joined into keys.
  clean('the configuration\ninternationalization guide &amp; notes\nversion 2\nnext line');
  clean('see https://example.com/a%20b and &lt;tag&gt; and \\u00e9');
  clean(b64('just some printable words that are no secret at all'));
});

test('item 4: a PEM body with its END line only, and a bare OpenSSH body, are blocks', () => {
  const body = r(r('MIIEowIBAAKCAQEA', 4) + '\n', 6);
  const lines = ('# notes\n\nsome prose\n' + body + 'QUJD\n-----END RSA PRIVATE' + ' KEY-----\nmore prose\n').split('\n');
  assert.deepEqual(secrets.keySpans(lines), [[4, 11, 'private-key']]);
  // A quoted END line with no body above is not one.
  assert.deepEqual(secrets.keySpans(['the file ends with', '-----END RSA PRIVATE' + ' KEY-----', 'and that is all']), []);
  const first = 'b3BlbnNz' + 'aC1rZXktdjEA' + r('AAAAB', 10);
  const ossh = ['prose', first, r('Q', 70), r('Q', 70), 'QQ==', '', 'after'];
  hits(first, 'openssh-key-body');
  assert.deepEqual(secrets.keySpans(ossh), [[2, 5, 'openssh-key-body']]);
  assert.ok(secrets.mayHoldKey(ossh.join('\n')));
});

test('item 4: weak URL passwords and a Telegram token in its API URL are caught', () => {
  for (const pw of ['Supersecret2024', 'Password1', 'MyPassword123', 'password1', 'Changeme']) {
    hits('postgres://app:' + pw + '@db.example.com/main', 'url-password', pw);
  }
  for (const pw of ['password', 'mysecretpassword', 'changeme', 'YOUR-PASSWORD', 'your_password_here']) {
    clean('postgres://app:' + pw + '@db.example.com/main', pw);
  }
  hits('https://api.telegram.org/bot' + '1234567890' + ':AA' + r('Hx9_-', 6) + 'Abc/sendMessage', 'telegram-bot-url');
});

// ---- item 5: invisible code points ----

test('item 5: U+034F, U+17B4, U+17B5, U+180B to U+180D and U+180F are unsafe and escaped', () => {
  for (const c of ['͏', '឴', '឵', '᠋', '᠌', '᠍', '᠏']) {
    const n = 'no' + c + 'tes.md';
    assert.ok(pointer.UNSAFE.test(n), c.codePointAt(0).toString(16));
    assert.equal(pointer.escape(n), 'no\\u' + c.codePointAt(0).toString(16).padStart(4, '0') + 'tes.md');
    assert.equal(deny.makeDeny({}).check('/x/' + n, n, false), 'unsafeName');
  }
  assert.equal(pointer.UNSAFE.test('Grüße é 日本 ñ'), false);
});

// ---- item 2: index --forget ----

test('item 2: --forget of a non-recursive source above other sources takes only its own docs', (t) => {
  const env = setup(t);
  const data = path.join(env.base, 'data');
  env.reload({
    sources: [
      { name: 'records', kind: 'dir', root: data, recursive: false },
      { name: 'matches', kind: 'dir', root: path.join(data, 'matches'), recursive: true },
      { name: 'coach', kind: 'dir', root: path.join(data, 'coach'), recursive: true },
    ],
  });
  env.write('README.md', '# Records\n\nlanternmoss top\n', data);
  env.write('matches/m1.md', '# M1\n\nlanternmoss match\n', data);
  env.write('coach/c1.md', '# C1\n\nlanternmoss coach\n', data);
  env.write('coach/deep/c2.md', '# C2\n\nlanternmoss deeper\n', data);
  env.pass();
  assert.equal(env.docs().length, 4);
  const res = indexer.forgetSource(env.cfg, 'records');
  assert.equal(res.removed, 1);
  assert.deepEqual(env.docs().map((p) => path.relative(data, p).split(path.sep).join('/')).sort(),
    ['coach/c1.md', 'coach/deep/c2.md', 'matches/m1.md']);
  // walk.sourceHolds by itself: recursion, includeDirs and include.
  const row = (p, source) => ({ source, kind: 'file', path: path.join(data, ...p.split('/')) });
  const records = env.cfg.sources[0];
  assert.equal(walk.sourceHolds(records, row('README.md', 'records')), true);
  assert.equal(walk.sourceHolds(records, row('coach/c1.md', 'coach')), false);
  assert.equal(walk.sourceHolds(records, row('coach/c1.md', 'records')), false);
  const outer = { name: 'outer', kind: 'dir', root: data, recursive: true, includeDirs: ['coach'], include: ['*.md'] };
  assert.equal(walk.sourceHolds(outer, row('coach/c1.md', 'outer')), true);
  assert.equal(walk.sourceHolds(outer, row('matches/m1.md', 'outer')), false);
  assert.equal(walk.sourceHolds(outer, row('coach/c1.txt', 'outer')), false);
  assert.equal(walk.sourceHolds(outer, row('coach/c1.md', 'coach')), false, 'a nested source keeps its docs');
});

test('item 2: doctor counts each missing source by its own docs when a drive drops out', (t) => {
  const env = setup(t);
  const data = path.join(env.base, 'drive');
  env.reload({
    sources: [
      { name: 'records', kind: 'dir', root: data, recursive: false },
      { name: 'coach', kind: 'dir', root: path.join(data, 'coach'), recursive: true },
    ],
  });
  env.write('top.md', '# Top\n\nembergrove top\n', data);
  env.write('coach/a.md', '# A\n\nembergrove a\n', data);
  env.write('coach/b.md', '# B\n\nembergrove b\n', data);
  env.pass();
  fs.rmSync(data, { recursive: true });
  const out = env.cli(['doctor']).out;
  assert.match(out, /^warn {2}source "records": .* keeps its 1 docs/m);
  assert.match(out, /^warn {2}source "coach": .* keeps its 2 docs/m);
});

// ---- item 3: the hook's freshness budget ----

test('item 3: with the budget spent, stale hits go to the pending list and are not shown', (t) => {
  const env = setup(t);
  const a = env.write('a.md', '# A\n\nharrowmint first\n');
  const b = env.write('b.md', '# B\n\nharrowmint second\n');
  env.pass();
  fs.writeFileSync(a, '# A\n\nharrowmint first, longer now\n');
  fs.writeFileSync(b, '# B\n\nharrowmint second, longer now\n');
  const res = query.run(env.cfg, 'harrowmint', { mode: 'hook', k: 3, budgetMs: 0 });
  assert.deepEqual(res.hits, []);
  assert.equal(res.silent, 'no-hits');
  const pending = fs.readFileSync(indexer.pendingPath(env.cfg.indexDir), 'utf8').split('\n').filter(Boolean);
  assert.deepEqual(pending.sort(), [a, b].sort());
  // With the budget they are reindexed inline and shown.
  const fresh = query.run(env.cfg, 'harrowmint', { mode: 'hook', k: 3 });
  assert.deepEqual(fresh.hits.map((h) => h.path).sort(), [a, b].sort());
  assert.equal(query.REFRESH_BUDGET_MS, 1500);
});

test('item 3: a hit the last round moved into the shown ones is checked before it is shown', (t) => {
  const env = setup(t);
  const files = [];
  for (let i = 1; i <= 5; i++) files.push(env.write(`d${i}.md`, `# D${i}\n\nbriarvault note ${i}\n`));
  env.pass();
  // Every file loses the word: each round's reindex drops the shown hit and moves the next one up.
  for (const f of files) fs.writeFileSync(f, '# gone\n\nnothing of that word here any more\n');
  const res = query.run(env.cfg, 'briarvault', { mode: 'hook', k: 1 });
  assert.deepEqual(res.hits, []);
  // find (no budget) reindexes as before.
  assert.deepEqual(query.run(env.cfg, 'briarvault', { mode: 'find' }).hits, []);
});

// ---- item 6: links under a source ----

test('item 6: a folder swapped for a link (same size and mtime) is neither printed by find nor pointed at', (t) => {
  const env = setup(t);
  const inside = env.write('sub/plan.md', '# Plan\n\nthistlecrown plan inside\n');
  env.write('other.md', '# Other\n\nunrelated words\n');
  env.pass();
  const outside = path.join(env.base, 'outside');
  const swapped = path.join(outside, 'plan.md');
  fs.mkdirSync(outside);
  fs.writeFileSync(swapped, '# Plan\n\nthistlecrown PLAN OUTSIDE\n');
  sameStat(swapped, inside);
  fs.renameSync(path.join(env.notes, 'sub'), path.join(env.base, 'sub-away'));
  try {
    fs.symlinkSync(outside, path.join(env.notes, 'sub'), 'junction');
  } catch {
    t.skip('no links here');
    return;
  }
  assert.equal(walk.linkFree(env.cfg, inside), false);
  assert.equal(env.prompt('thistlecrown plan'), '');
  const r = env.cli(['find', 'thistlecrown', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /OUTSIDE/);
  assert.deepEqual(JSON.parse(r.out).hits.filter((h) => h.path === inside), []);
  assert.ok(!env.docs().includes(inside));
});

test('item 6: the hook drops the pointer to a doc that became a hard link', (t) => {
  const env = setup(t);
  const target = env.write('target.md', '# Target\n\nmossgable target note\n');
  env.pass();
  assert.ok(env.prompt('mossgable target').startsWith(PREFIX));
  try {
    fs.linkSync(target, path.join(env.base, 'elsewhere.md'));
  } catch {
    t.skip('no hard links here');
    return;
  }
  assert.equal(env.prompt('mossgable target', 'sess-2'), '');
  assert.ok(!env.docs().includes(target));
});

// ---- item 7: Claude config folders by their shape ----

function claudeTree(root, { history = true } = {}) {
  const uuid = '0a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d';
  const files = {
    'CLAUDE.md': '# Claude\n\ncinderwell rules\n',
    'skills/s/SKILL.md': '# Skill\n\ncinderwell skill\n',
    'plans/plan.md': '# Plan\n\ncinderwell plan\n',
    'todos/t.md': '# Todo\n\ncinderwell todo\n',
    [`projects/p/${uuid}.jsonl`]: '{}\n',
    [`projects/p/${uuid}/tool-results/out.md`]: '# Out\n\ncinderwell tool result\n',
    'projects/p/memory/MEMORY.md': '# Memory\n\ncinderwell memory\n',
    'projects/p/session.md': '# Session\n\ncinderwell session\n',
  };
  if (history) files['history.jsonl'] = '{}\n';
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
}

for (const history of [true, false]) {
  test(`item 7: an unrecorded config folder is known by its shape (${history ? 'history.jsonl' : 'transcripts only'})`, (t) => {
    const env = setup(t);
    const cc = path.join(env.base, 'second-claude');
    claudeTree(cc, { history });
    env.reload({ sources: [{ name: 'cc', kind: 'dir', root: cc, recursive: true }] });
    env.pass();
    assert.deepEqual(env.docs().map((p) => path.relative(cc, p).split(path.sep).join('/')).sort(),
      ['CLAUDE.md', 'projects/p/memory/MEMORY.md', 'skills/s/SKILL.md']);
    // Recorded, so the hooks and later checkers know it without a walk.
    assert.deepEqual(deny.recordedProjects(env.home).map(deny.normPath), [deny.normPath(path.join(cc, 'projects'))]);
    const fresh = deny.makeDeny(env.cfg);
    assert.equal(fresh.check(path.join(cc, 'plans', 'plan.md'), 'plans/plan.md', false), 'always');
  });
}

test('item 7: a walk that starts at a projects folder keeps to the memory folders', (t) => {
  const env = setup(t);
  const cc = path.join(env.base, 'cc');
  claudeTree(cc, { history: false });
  env.reload({ sources: [{ name: 'proj', kind: 'dir', root: path.join(cc, 'projects'), recursive: true }] });
  env.pass();
  assert.deepEqual(env.docs().map((p) => path.relative(cc, p).split(path.sep).join('/')), ['projects/p/memory/MEMORY.md']);
  // A folder of the user's that only has a .jsonl named like a uuid, without a session folder, is no project folder.
  assert.equal(deny.claudeShape(env.notes, [{ name: '0a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d.jsonl', isDirectory: () => false }]),
    null);
});

// ---- nits ----

test('nit: hf_ and xai- after _ or - in a CamelCase name are no keys; with a digit they are', () => {
  clean('load_hf_' + 'LoadSomeCamelCaseIdentifierNameHere');
  clean('provider-xai-' + 'SomeCamelCaseProviderNameIdentifier');
  hits('deploy_hf_' + r('aB3', 11), 'huggingface-token');
  hits('provider-xai-' + r('aB3', 8), 'xai-key');
  hits('h' + 'f_' + 'SomeCamelCaseIdentifierNameHereXYZ', 'huggingface-token', 'at a token start no digit is needed');
});

test('nit: with XCUE_HOME inside the Claude config folder the refused indexDir goes elsewhere, and the message says so', () => {
  const claude = path.join(os.homedir(), '.claude');
  const home = path.join(claude, 'xcue-home');
  const cfg = config.normalize({ indexDir: path.join(claude, 'xcue-index') }, home);
  assert.equal(cfg.indexDir, path.join(os.homedir(), '.xcue', 'index'));
  assert.equal(cfg.errors.length, 1, cfg.errors.join('\n'));
  assert.ok(cfg.errors[0].includes(`so ${cfg.indexDir} is used (XCUE_HOME ${home} is inside it too)`), cfg.errors[0]);
});

test('nit: xcue miss refuses an argument with a secret; index --list withholds a name with one', (t) => {
  const env = setup(t);
  const key = 'gh' + 'p_' + r('aB3', 12);
  const r1 = env.cli(['miss', 'where is ' + key, 'notes/a.md:1', 'grep']);
  assert.notEqual(r1.code, 0);
  assert.match(r1.err, /the question argument holds what looks like a secret \(github-pat\); nothing written/);
  assert.equal(fs.existsSync(path.join(env.home, 'MISSES.md')), false);
  const r2 = env.cli(['miss', 'where is the plan', 'notes/a.md:1', 'grep']);
  assert.equal(r2.code, 0, r2.err);
  env.write(`${key}.md`, '# K\n\nkeyed\n');
  env.write('plain.md', '# P\n\nplain\n');
  const list = env.cli(['index', '--list']);
  assert.equal(list.code, 0, list.err);
  assert.doesNotMatch(list.out, new RegExp(key));
  assert.match(list.out, /^\[path withheld: its name holds a secret \(github-pat\)\]$/m);
  assert.match(list.out, /plain\.md$/m);
});

test('the pattern set: 46 patterns, unique names, checks in the signature', () => {
  const names = secrets.PATTERNS.map(([n]) => n);
  assert.equal(names.length, 46);
  assert.equal(new Set(names).size, 46);
  assert.deepEqual(names.slice(38), ['credential-assignment', 'google-oauth-token', 'google-refresh-token', 'resend-key',
    'bearer-token', 'basic-auth', 'telegram-bot-url', 'openssh-key-body']);
  const withCheck = secrets.PATTERNS.map(([n, re, c]) => [n, re]);
  assert.notEqual(secrets.signature(withCheck), secrets.signature());
});
