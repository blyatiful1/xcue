'use strict';
// Regression tests for owner findings 6 and 7 (0.1.1): the suite runs on Windows, and a test run never starts the
// Claude binary. The Windows traps are shown here on any platform where they can be: with path.win32, a stubbed
// process.platform or fs, and folder names Linux allows but Windows cannot hold.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  requireOption, killedHard, caseFolds, tryLinkFile, linkFile, NO_FILE_LINKS, native, rmTree, steadySummary,
} = require('./portable');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'xcue.js');
const isWin = process.platform === 'win32';

function tempDir(t, prefix = 'xcue-owner-tests-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
}

// An environment for a child node: no test-runner marker, so a nested `node --test` runs as a top-level one.
function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// ---- finding 6: NODE_OPTIONS ----

// A preload in a folder named folderName that leaves a marker, and a runner of `node -e ''` with a NODE_OPTIONS.
function preload(t, folderName) {
  const dir = path.join(tempDir(t), folderName);
  fs.mkdirSync(dir);
  const marker = path.join(dir, 'loaded');
  const spy = path.join(dir, 'spy.js');
  fs.writeFileSync(spy, `require('fs').writeFileSync(${JSON.stringify(marker)}, '');\n`);
  const run = (nodeOptions) => {
    fs.rmSync(marker, { force: true });
    const r = spawnSync(process.execPath, ['-e', ''], {
      env: childEnv({ NODE_OPTIONS: nodeOptions }), encoding: 'utf8', timeout: 30000,
    });
    return { ...r, loaded: fs.existsSync(marker) };
  };
  return { spy, run };
}

test('finding 6: a preload path with backslashes and a space reaches Node intact through requireOption', (t) => {
  // On Windows every path holds backslashes; elsewhere a folder name may hold one, which springs the same trap.
  const { spy, run } = preload(t, isWin ? 'pre load' : 'pre\\load x');
  // The 0.1.0 form: quoted, so Node read each backslash as an escape and looked for another file.
  const old = run(`--require "${spy}"`);
  assert.equal(old.loaded, false);
  assert.notEqual(old.status, 0);
  assert.match(old.stderr, /Cannot find module/);
  const now = run(requireOption(spy));
  assert.equal(now.status, 0, now.stderr);
  assert.equal(now.loaded, true);
});

test('finding 6: requireOption writes a Windows path with forward slashes, quoted only when it must be', () => {
  assert.equal(requireOption('C:\\Users\\Me\\spy.js', 'win32'), '--require C:/Users/Me/spy.js');
  assert.equal(requireOption('C:\\Users\\Me Two\\spy.js', 'win32'), '--require "C:/Users/Me Two/spy.js"');
  assert.equal(requireOption('\\\\server\\share\\spy.js', 'win32'), '--require //server/share/spy.js');
  assert.equal(requireOption('/home/me/spy.js', 'linux'), '--require /home/me/spy.js');
  // A POSIX name may hold a backslash or a quote: inside the quotes each is escaped.
  assert.equal(requireOption('/home/me/a "b"\\c.js', 'linux'), '--require "/home/me/a \\"b\\"\\\\c.js"');
  // The forward-slash form names the same file on Windows.
  assert.equal(path.win32.normalize('C:/Users/Me Two/spy.js'), 'C:\\Users\\Me Two\\spy.js');
});

// ---- finding 6: SIGKILL ----

test('finding 6: killedHard tells a hard kill on both platforms, and a real one here', () => {
  assert.equal(killedHard({ status: null, signal: 'SIGKILL' }, 'linux'), true);
  assert.equal(killedHard({ status: null, signal: 'SIGTERM' }, 'linux'), false);
  assert.equal(killedHard({ status: 1, signal: null }, 'linux'), false);
  // Windows has no signals: TerminateProcess ends the child with exit code 1.
  assert.equal(killedHard({ status: 1, signal: null }, 'win32'), true);
  assert.equal(killedHard({ status: 0, signal: null }, 'win32'), false);
  assert.equal(killedHard({ status: null, signal: 'SIGKILL' }, 'win32'), false);
  // A child that kills itself mid-way: its exit handler never runs.
  const child = "process.on('exit', () => console.log('cleanup'));\n"
    + "process.kill(process.pid, 'SIGKILL');\nsetTimeout(() => {}, 5000);\n";
  const r = spawnSync(process.execPath, ['-e', child], { env: childEnv(), encoding: 'utf8', timeout: 30000 });
  assert.ok(killedHard(r), `status ${r.status}, signal ${r.signal}`);
  assert.equal(r.stdout, '');
});

// ---- finding 6: symlinks ----

// Runs fn with process.platform and fs.symlinkSync stubbed: every symlink fails with code.
function refusedLinks(platform, code, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  const real = fs.symlinkSync;
  Object.defineProperty(process, 'platform', { ...desc, value: platform });
  fs.symlinkSync = () => { throw Object.assign(new Error(`${code}: symlink`), { code }); };
  try {
    return fn();
  } finally {
    fs.symlinkSync = real;
    Object.defineProperty(process, 'platform', desc);
  }
}

test('finding 6: a file link Windows refuses (EPERM) skips the test that needs it; any other refusal fails', (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'a.md');
  fs.writeFileSync(target, 'x');
  const skips = [];
  const fakeT = { skip: (why) => skips.push(why) };
  assert.equal(refusedLinks('win32', 'EPERM', () => linkFile(fakeT, target, path.join(dir, 'l1'))), false);
  assert.deepEqual(skips, [NO_FILE_LINKS]);
  assert.match(NO_FILE_LINKS, /EPERM.*symlink privilege or Developer Mode/);
  // Not skipped on another platform, nor for another error.
  assert.throws(() => refusedLinks('linux', 'EPERM', () => tryLinkFile(target, path.join(dir, 'l2'))),
    { code: 'EPERM' });
  assert.throws(() => refusedLinks('win32', 'EEXIST', () => linkFile(fakeT, target, path.join(dir, 'l3'))),
    { code: 'EEXIST' });
  assert.deepEqual(skips, [NO_FILE_LINKS]);
});

// ---- finding 6: letter case and separators ----

test('finding 6: caseFolds answers as two names differing only in case do, and leaves the folder as it was', (t) => {
  const dir = tempDir(t);
  const folds = caseFolds(dir);
  assert.equal(typeof folds, 'boolean');
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.writeFileSync(path.join(dir, 'probe'), 'a');
  fs.writeFileSync(path.join(dir, 'PROBE'), 'b');
  assert.equal(fs.readdirSync(dir).length, folds ? 1 : 2);
});

test('finding 6: a file pointer has the platform separators, so the tests expect native(rel)', () => {
  const pointer = require('../scripts/lib/pointer');
  // What Windows prints, shown with Windows paths on any platform.
  assert.equal(pointer.docDisplay('C:\\w\\notes\\A.md', 'C:\\w'), 'notes\\A.md');
  const cwd = path.join(os.tmpdir(), 'w');
  assert.equal(pointer.docDisplay(path.join(cwd, 'notes', 'A.md'), cwd), native('notes/A.md'));
  assert.equal(native('notes/A.md'), path.join('notes', 'A.md'));
  // Git pointers keep '/' everywhere.
  assert.equal(pointer.display({ kind: 'git', repo: 'C:\\r', ref: 'main', relpath: 'docs/a.md', start: 1, end: 2 }, ''),
    'C:\\r@main:docs/a.md:1-2');
});

// Source patterns that broke the suite on Windows, with what to use instead (tests/portable.js).
const TRAPS = [
  [/NODE_OPTIONS[^\n]*--require/, 'a literal --require in NODE_OPTIONS: use requireOption'],
  [/symlinkSync\((?![^\n]*'junction')/, 'a link other than a junction: linkDir, or tryLinkFile/linkFile for a file'],
  [/rmSync\([^\n]*\{ recursive: true, force: true \}\)/, 'a temp folder removal without retries: use rmTree'],
  [/signal, 'SIGKILL'\)|signal === 'SIGKILL'/, 'a hard kill checked by signal name: use killedHard'],
  [/(?:file_path|notebook_path): '\//, 'a POSIX absolute fixture path: join it onto os.tmpdir()'],
];

test('finding 6: no test file uses a pattern that breaks on Windows', () => {
  const found = [];
  for (const name of fs.readdirSync(__dirname).filter((n) => n.endsWith('.test.js')).sort()) {
    if (name === path.basename(__filename)) continue;
    fs.readFileSync(path.join(__dirname, name), 'utf8').split('\n').forEach((line, i) => {
      for (const [re, why] of TRAPS) if (re.test(line)) found.push(`${name}:${i + 1}: ${why}`);
    });
  }
  assert.deepEqual(found, []);
});

// ---- finding 7: no claude process in a test run ----

// execFileSync('claude') finds only an .exe or a .com on Windows, which a test cannot write; elsewhere a script does.
const NO_FAKE_CLAUDE = isWin && 'a fake claude would have to be an .exe on Windows';

// A fake claude first on PATH that appends to a marker file each time it runs.
function fakeClaude(t) {
  const dir = tempDir(t, 'xcue-fake-claude-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const marker = path.join(dir, 'claude-ran');
  fs.writeFileSync(path.join(bin, 'claude'),
    `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\necho "2.1.335 (Claude Code)"\n`, { mode: 0o755 });
  return { dir, marker, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

test('finding 7: XCUE_DOCTOR_CLAUDE=off: doctor starts no claude and says the check was skipped', {
  skip: NO_FAKE_CLAUDE,
}, (t) => {
  const fake = fakeClaude(t);
  const home = path.join(fake.dir, 'xcue-home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ indexDir: path.join(home, 'index') }));
  const doctor = (extra) => {
    const env = childEnv({ XCUE_HOME: home, HOME: fake.dir, USERPROFILE: fake.dir, PATH: fake.PATH, ...extra });
    for (const k of ['XCUE', 'XCUE_DRY', 'CLAUDE_CONFIG_DIR']) delete env[k];
    if (extra.XCUE_DOCTOR_CLAUDE === undefined) delete env.XCUE_DOCTOR_CLAUDE;
    const r = spawnSync(process.execPath, ['--no-warnings', CLI, 'doctor'], {
      cwd: fake.dir, env, encoding: 'utf8', timeout: 60000,
    });
    return { ...r, summary: steadySummary(r.stdout) };
  };
  // With the check on, doctor runs the first claude on PATH, the fake: a missing marker below means "not run".
  const on = doctor({});
  assert.ok(fs.existsSync(fake.marker), on.stdout + on.stderr);
  assert.match(on.stdout, /^ok {4}skill cut: .*; installed 2\.1\.335$/m);
  assert.doesNotMatch(on.stdout, /version check skipped/);
  for (const value of ['off', ' Off ']) {
    fs.rmSync(fake.marker, { force: true });
    const off = doctor({ XCUE_DOCTOR_CLAUDE: value });
    assert.match(off.stdout, /^-- {4}skill cut: compact\.skillCutChars 20000; the default 20000 matches Claude Code /m);
    assert.match(off.stdout, /^info {2}Claude Code version check skipped \(XCUE_DOCTOR_CLAUDE=off\)$/m);
    assert.equal(fs.existsSync(fake.marker), false, 'claude was not run');
    // An info line is neither a problem nor a warning.
    assert.equal(off.summary, on.summary);
    assert.equal(off.status, on.status);
  }
});

test('finding 7: the test files that run the CLI never start claude', { skip: NO_FAKE_CLAUDE }, (t) => {
  const fake = fakeClaude(t);
  // scripts/xcue.js is the only code that starts claude (doctor's version check), so these are the files to run.
  const self = path.basename(__filename);
  const files = fs.readdirSync(__dirname).filter((n) => n.endsWith('.test.js') && n !== self)
    .filter((n) => /xcue\.js'/.test(fs.readFileSync(path.join(__dirname, n), 'utf8'))).sort();
  assert.ok(files.includes('cli.test.js') && files.includes('regress-cli.test.js'), files.join(' '));
  // XCUE_DOCTOR_CLAUDE is unset, so each file must set it for the doctor runs it makes.
  const env = childEnv({ PATH: fake.PATH });
  delete env.XCUE_DOCTOR_CLAUDE;
  const r = spawnSync(process.execPath, ['--no-warnings', '--test', ...files.map((n) => path.join(__dirname, n))], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 300000,
  });
  // The failing child tests first (the tail of a TAP run is its summary), then that tail.
  const failed = String(r.stdout).split('\n').filter((l) => /^\s*not ok /.test(l)).join('\n');
  assert.equal(r.status, 0, `${failed}\n${String(r.stdout).slice(-3000)}${r.stderr}`);
  assert.equal(fs.existsSync(fake.marker), false, `a test started claude (${files.join(' ')})`);
});
