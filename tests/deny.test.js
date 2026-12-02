'use strict';
process.env.TZ = 'UTC';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { normPath, globMatch, matchRel, makeDeny, DEFAULT_DENY } = require('../scripts/lib/deny');
const config = require('../scripts/lib/config');

let home;
let saved;

beforeEach(() => {
  saved = { XCUE_HOME: process.env.XCUE_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'xcue-'));
  // os.homedir() follows HOME, so "~/.claude/projects" lands inside the temporary folder.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XCUE_HOME = path.join(home, '.xcue');
  fs.mkdirSync(path.join(home, '.xcue', 'index'), { recursive: true });
  fs.writeFileSync(path.join(home, '.xcue', 'config.json'), JSON.stringify({ indexDir: path.join(home, '.xcue', 'index') }));
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(home, { recursive: true, force: true });
});

function cfgWith(deny, extra = {}) {
  return config.normalize({ indexDir: path.join(home, '.xcue', 'index'), deny, ...extra }, path.join(home, '.xcue'));
}

test('normPath: lower case, "/" separators, no doubled or trailing slash', () => {
  assert.equal(normPath('C:\\Users\\Me\\\\Notes\\'), 'c:/users/me/notes');
  assert.equal(normPath('/Home//Me/notes/'), '/home/me/notes');
  assert.equal(normPath('/'), '/');
  assert.equal(normPath('a\\b/c'), 'a/b/c');
});

test('globMatch: * and ? stay in one segment, ** crosses, case-insensitive', () => {
  assert.ok(globMatch('archive*', 'Archive-Old'));
  assert.ok(globMatch('*.md', 'README.MD'));
  assert.ok(!globMatch('*.md', 'a/b.md'));
  assert.ok(globMatch('**/*.md', 'a/b/c.md'));
  assert.ok(globMatch('**/*.md', 'c.md'));
  assert.ok(globMatch('a/**', 'a/b/c'));
  assert.ok(globMatch('?.md', 'x.md'));
  assert.ok(!globMatch('?.md', 'xy.md'));
  assert.ok(globMatch('a.b+c(1)', 'A.B+C(1)'), 'regex characters are literal');
  assert.ok(!globMatch('a.b', 'axb'));
});

test('matchRel: a glob without "/" matches the file name, else the whole relative path', () => {
  assert.ok(matchRel('STATUS*.md', 'team/STATUS-2026.md'));
  assert.ok(matchRel('JOURNAL.md', 'JOURNAL.md'));
  assert.ok(!matchRel('team/*.md', 'other/team/x.md'));
  assert.ok(matchRel('team/*.md', 'team/x.md'));
  assert.ok(matchRel('*.md', 'a\\b\\c.md'));
});

test('rule order: nameAny, then dirNames, then fileNames, then prefixes', () => {
  const root = path.join(home, 'notes');
  const deny = makeDeny(cfgWith({ prefixes: [root] }));
  const abs = (rel) => path.join(root, rel);
  // "secrets" matches nameAny (*secret*) and dirNames (secrets): nameAny is tested first.
  assert.equal(deny.check(abs('secrets/a.md'), 'secrets/a.md', false), 'nameAny');
  // "keys" is only a folder rule, tested before the prefix that also matches.
  assert.equal(deny.check(abs('keys/a.md'), 'keys/a.md', false), 'dirNames');
  assert.equal(deny.check(abs('docs/.env.local'), 'docs/.env.local', false), 'fileNames');
  assert.equal(deny.check(abs('docs/a.md'), 'docs/a.md', false), 'prefixes');
  // nameAny tests the file name too, before fileNames.
  assert.equal(deny.check(abs('docs/my-transcript.vtt'), 'docs/my-transcript.vtt', false), 'nameAny');
});

test('defaults: shipped entries, and useDefaults false drops them', () => {
  const root = path.join(home, 'notes');
  const on = makeDeny(cfgWith({}));
  const off = makeDeny(cfgWith({ useDefaults: false }));
  const cases = [
    ['node_modules/x/readme.md', 'dirNames'],
    ['.git/info.md', 'dirNames'],
    ['build/out.md', 'dirNames'],
    ['backup-2026/a.md', 'dirNames'],
    ['a/server.pem', 'fileNames'],
    ['a/api-token-list.md', 'fileNames'],
    ['a/rclone.conf', 'fileNames'],
    ['a/call.srt', 'fileNames'],
    ['a/my-credentials.md', 'fileNames'],
    ['a/client-secret.md', 'nameAny'],
  ];
  for (const [rel, rule] of cases) {
    assert.equal(on.check(path.join(root, rel), rel, false), rule, rel);
    assert.equal(off.check(path.join(root, rel), rel, false), null, rel);
  }
  assert.ok(DEFAULT_DENY.dirNames.includes('archive*'));
});

test('dirNames are globs: archive* denies archive-old, files are not folder-tested', () => {
  const root = path.join(home, 'notes');
  const deny = makeDeny(cfgWith({ dirNames: ['old-*'] }));
  assert.equal(deny.check(path.join(root, 'archive-old'), 'archive-old', true), 'dirNames');
  assert.equal(deny.check(path.join(root, 'Archive-Old/x.md'), 'Archive-Old/x.md', false), 'dirNames');
  assert.equal(deny.check(path.join(root, 'a/old-2025/x.md'), 'a/old-2025/x.md', false), 'dirNames');
  // A file named like a folder rule is not denied by it.
  assert.equal(deny.check(path.join(root, 'archive-notes.md'), 'archive-notes.md', false), null);
  // The source root itself (rel "") is never tested by name rules.
  assert.equal(deny.check(path.join(home, 'archive'), '', true), null);
});

test('always denied: XCUE_HOME, indexDir, ~/.claude/projects and opts.always, whatever the config says', () => {
  const indexDir = path.join(home, 'elsewhere', 'index');
  const evalSet = path.join(home, 'notes', 'questions.json');
  const cfg = config.normalize({ indexDir, deny: { useDefaults: false, allow: [home] } }, path.join(home, '.xcue'));
  const deny = makeDeny(cfg, { always: [evalSet] });
  assert.equal(deny.check(path.join(home, '.xcue'), '', true), 'always');
  assert.equal(deny.check(path.join(home, '.xcue', 'MISSES.md'), 'MISSES.md', false), 'always');
  assert.equal(deny.check(path.join(indexDir, 'notes.md'), 'notes.md', false), 'always');
  assert.equal(deny.check(path.join(home, '.claude', 'projects', 'p', 's.md'), 'p/s.md', false), 'always');
  assert.equal(deny.check(evalSet, 'questions.json', false), 'always');
  // Case and separators do not matter; a sibling with a longer name is not under the path.
  assert.equal(deny.check(path.join(home, '.XCUE', 'x.md').toUpperCase(), 'x.md', false), 'always');
  assert.equal(deny.check(path.join(home, '.xcue-notes', 'x.md'), 'x.md', false), null);
  assert.equal(deny.check(path.join(home, '.claude', 'skills', 'a', 'SKILL.md'), 'a/SKILL.md', false), null);
});

test('allow beats prefixes only, never a name or folder rule', () => {
  const data = path.join(home, 'data');
  const shared = path.join(data, 'team', 'shared');
  const deny = makeDeny(cfgWith({ prefixes: [data], allow: [shared] }));
  assert.equal(deny.check(path.join(data, 'team', 'x.md'), 'team/x.md', false), 'prefixes');
  assert.equal(deny.check(path.join(shared, 'x.md'), 'team/shared/x.md', false), null);
  assert.equal(deny.check(shared, 'team/shared', true), null);
  assert.equal(deny.check(path.join(shared, 'secrets', 'x.md'), 'team/shared/secrets/x.md', false), 'nameAny');
  assert.equal(deny.check(path.join(shared, 'tmp', 'x.md'), 'team/shared/tmp/x.md', false), 'dirNames');
  assert.equal(deny.check(path.join(shared, 'id.pem'), 'team/shared/id.pem', false), 'fileNames');
  // A folder on the way to the allowed path is entered, but its own files stay denied.
  assert.equal(deny.check(path.join(data, 'team'), 'team', true), null);
  assert.equal(deny.check(path.join(data, 'other'), 'other', true), 'prefixes');
});

test('prefix with * per level denies the path and anything below it', () => {
  const deny = makeDeny(cfgWith({ prefixes: [path.join(home, 'users', '*', 'private')] }));
  const u = (...p) => path.join(home, 'users', ...p);
  assert.equal(deny.check(u('bob', 'private'), 'bob/private', true), 'prefixes');
  assert.equal(deny.check(u('bob', 'private', 'a', 'b.md'), 'bob/private/a/b.md', false), 'prefixes');
  assert.equal(deny.check(u('Alice', 'Private', 'x.md'), 'Alice/Private/x.md', false), 'prefixes');
  assert.equal(deny.check(u('bob', 'public', 'x.md'), 'bob/public/x.md', false), null);
  assert.equal(deny.check(u('private', 'x.md'), 'private/x.md', false), null);
  assert.equal(deny.check(u('bob', 'private-notes', 'x.md'), 'bob/private-notes/x.md', false), null);
  assert.equal(deny.check(u('bob'), 'bob', true), null);
});

test('prefix with ~ is expanded to the home folder', () => {
  const deny = makeDeny(cfgWith({ prefixes: ['~/vault'] }));
  assert.equal(deny.check(path.join(home, 'vault', 'a.md'), 'a.md', false), 'prefixes');
  assert.equal(deny.check(path.join(home, 'vaults', 'a.md'), 'a.md', false), null);
});

test('Windows-style paths normalise: backslashes, drive letters, mixed case', () => {
  const cfg = {
    xcueHome: 'C:\\Users\\Me\\.xcue',
    indexDir: 'C:\\Users\\Me\\.xcue\\index',
    deny: { useDefaults: true, prefixes: ['D:\\Data\\*\\Private'], allow: ['d:/data/team/private/shared'] },
  };
  const deny = makeDeny(cfg);
  assert.equal(deny.check('c:\\users\\ME\\.XCUE\\config.json', 'config.json', false), 'always');
  assert.equal(deny.check('C:/Users/Me/.xcue/index/xcue.db', 'xcue.db', false), 'always');
  assert.equal(deny.check('D:\\DATA\\Team\\Private\\plan.md', 'Team\\Private\\plan.md', false), 'prefixes');
  assert.equal(deny.check('d:\\data\\team\\private\\shared\\plan.md', 'team\\private\\shared\\plan.md', false), null);
  assert.equal(deny.check('D:\\Data\\Team\\Public\\plan.md', 'Team\\Public\\plan.md', false), null);
  assert.equal(deny.check('C:\\Notes\\Archive-Old\\a.md', 'Archive-Old\\a.md', false), 'dirNames');
  assert.equal(deny.check('C:\\Notes\\sub\\.ENV', 'sub\\.ENV', false), 'fileNames');
  assert.equal(deny.check('C:\\Notes\\sub\\\\plan.md', 'sub\\\\plan.md', false), null);
  // The same config through config.normalize (allow is resolved there) gives the same answers.
  const viaConfig = makeDeny(config.normalize({ indexDir: 'C:\\Users\\Me\\.xcue\\index', deny: cfg.deny }, 'C:\\Users\\Me\\.xcue'));
  assert.equal(viaConfig.check('D:\\DATA\\Team\\Private\\plan.md', 'Team\\Private\\plan.md', false), 'prefixes');
  assert.equal(viaConfig.check('d:\\data\\team\\private\\shared\\plan.md', 'team\\private\\shared\\plan.md', false), null);
  assert.equal(viaConfig.check('C:\\Users\\Me\\.xcue\\logs\\xcue.log', 'logs\\xcue.log', false), 'always');
});

test('user entries add to the defaults and are case-insensitive', () => {
  const root = path.join(home, 'notes');
  const deny = makeDeny(cfgWith({ nameAny: ['*Answer-Key*'], fileNames: ['*.CSV'], dirNames: ['Data'] }));
  assert.equal(deny.check(path.join(root, 'blind/ANSWER-KEY.md'), 'blind/ANSWER-KEY.md', false), 'nameAny');
  assert.equal(deny.check(path.join(root, 'x/table.csv'), 'x/table.csv', false), 'fileNames');
  assert.equal(deny.check(path.join(root, 'data/x.md'), 'data/x.md', false), 'dirNames');
  assert.equal(deny.check(path.join(root, 'node_modules/x.md'), 'node_modules/x.md', false), 'dirNames');
});
