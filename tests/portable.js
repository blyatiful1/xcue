'use strict';
// Test helpers that keep the suite runnable on Windows (owner finding 6). Each one names the trap it avoids. This
// file is not a test file (the suite runs tests/*.test.js only).

const fs = require('fs');
const path = require('path');

const isWin = () => process.platform === 'win32';

// Makes os.tmpdir() give the temp folder by its real spelling. A child's process.cwd() is always the real spelling, and
// the deny rules know a folder by its configured and its real spelling, so a fixture path of a third spelling fails the
// tests that print pointers relative to the cwd or compare the two spellings.
// - macOS: TMPDIR is /var/folders/..., and /var is a link to /private/var.
// - Windows: TEMP may be an 8.3 short name (C:\Users\RUNNER~1\AppData\Local\Temp on a GitHub runner).
// Every fixture folder comes from os.tmpdir(), which reads the environment on each call (TMPDIR, or TEMP and TMP on
// Windows), so the variables are set once, when this file loads, for this process and its children.
function realTmpdir() {
  const os = require('os');
  let real;
  try { real = fs.realpathSync.native(os.tmpdir()); } catch { return; } // a folder that cannot be resolved stays
  if (real === os.tmpdir()) return;
  if (isWin()) {
    process.env.TEMP = real;
    process.env.TMP = real;
  } else {
    process.env.TMPDIR = real;
  }
}
realTmpdir();

// `--require <file>` for NODE_OPTIONS. Node reads a double-quoted value there with backslash escapes, so a quoted
// Windows path loses its separators ("C:\Users\me\spy.js" becomes "C:Usersmespy.js") and every child fails to start.
// On Windows the path is written with forward slashes, which require accepts. It is quoted only when it holds a space
// or a quote; inside the quotes a backslash or quote left over (a POSIX name may hold one) is escaped.
function requireOption(file, platform = process.platform) {
  let p = String(file);
  if (platform === 'win32') p = p.replace(/\\/g, '/');
  if (!/[\s"]/.test(p)) return `--require ${p}`;
  return `--require "${p.replace(/[\\"]/g, '\\$&')}"`;
}

// Removes a temp folder. On Windows a file stays busy for a moment after its last handle closed (a child that has
// just exited, the search indexer, antivirus), so the removal retries instead of failing the test.
function rmTree(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

// A folder link the walk must not follow. A junction needs no privilege on Windows (DESIGN 5.2 asks for the junction
// case to be tested there); elsewhere the type is ignored and this is a plain symlink.
function linkDir(target, link) {
  fs.symlinkSync(target, link, 'junction');
}

const NO_FILE_LINKS = 'Windows refused a file symlink (EPERM): creating one needs the symlink privilege or '
  + 'Developer Mode, so this file-link case cannot be set up here';

// A file symlink, or false when Windows refuses it for want of the privilege (EPERM): the caller then skips what
// needs it. Any other error, and EPERM on any other platform, is thrown as usual.
function tryLinkFile(target, link) {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (e) {
    if (isWin() && e.code === 'EPERM') return false;
    throw e;
  }
}

// tryLinkFile inside a test: a refused link skips the test with the reason.
function linkFile(t, target, link) {
  if (tryLinkFile(target, link)) return true;
  t.skip(NO_FILE_LINKS);
  return false;
}

// Whether the file system at dir folds letter case (NTFS and APFS by default do): probed with a file, not assumed
// from the platform, since Linux can mount a case-insensitive folder and Windows can mark one case-sensitive.
function caseFolds(dir) {
  const name = `xcue-case-probe-${process.pid}-${Date.now()}`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, '');
  try {
    return fs.existsSync(path.join(dir, name.toUpperCase()));
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// Whether a spawnSync child ended by process.kill(process.pid, 'SIGKILL'): no exit handler, no cleanup. POSIX reports
// the signal. Windows has no signals: libuv ends the process with TerminateProcess and exit code 1, which spawnSync
// reports as status 1 and no signal.
function killedHard(r, platform = process.platform) {
  if (platform === 'win32') return r.signal === null && r.status === 1;
  return r.signal === 'SIGKILL';
}

// A '/'-separated relative path as this platform prints it: pointers to files are relative paths with native
// separators (pointer.docDisplay), so Windows prints notes\A.md. Relpaths, git paths and rel stay '/' everywhere and
// never go through this.
function native(rel) {
  return rel.split('/').join(path.sep);
}

// A string matched literally inside a RegExp.
function rx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

// The linear-time tests time a regex over 1 MB and compare it with a limit measured on a developer machine. A
// shared CI runner is a few times slower, while a regex that backtracks is slower by orders of magnitude, so a
// limit four times wider on CI still catches it. XCUE_TIME_FACTOR sets the factor by hand.
const TIME_FACTOR = Number(process.env.XCUE_TIME_FACTOR) || (process.env.CI ? 4 : 1);
const limit = (ms) => ms * TIME_FACTOR;

// doctor's summary line, less the hook-latency warning. doctor times three runs of the prompt hook and warns at a
// median of 100 ms or more, which on a busy machine (a CI runner beside the rest of the suite) comes and goes
// between two runs of the same code. Tests that compare two summaries compare this.
function steadySummary(out) {
  const text = String(out);
  const last = text.trim().split('\n').at(-1) || '';
  const m = /^(\d+) problems, (\d+) warnings$/.exec(last);
  if (!m) return last;
  const slow = /^warn {2}hook latency, /m.test(text) ? 1 : 0;
  return `${m[1]} problems, ${Number(m[2]) - slow} warnings`;
}

module.exports = {
  TIME_FACTOR, limit, steadySummary,
  requireOption, rmTree, linkDir, tryLinkFile, linkFile, NO_FILE_LINKS, caseFolds, killedHard, native, rx,
};
