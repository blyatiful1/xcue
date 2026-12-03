'use strict';
// SessionStart (sections 2.2, 5.8 item 2, 6.5). startup, resume, clear, compact: start a background index pass unless
// one is running or one ended less than 10 minutes ago; clear also starts a new epoch. compact: start a new epoch and
// point at indexed docs the session read that changed since, and at the part of long skills cut from its copy.

const fs = require('fs');
const path = require('path');

const HOOK = 'hook-session-start';
const PASS_GAP_MS = 10 * 60 * 1000;
// A file written by the session itself has an mtime a little before the tool result's timestamp.
const TOUCH_SLACK_MS = 1000;
// The cut item starts this many characters before the cut, so the line holding the cut is included.
const CUT_OVERLAP = 200;
// The hook's timeout in hooks/hooks.json. Claude Code stops the hook there, and its line is lost.
const HOOK_TIMEOUT_MS = 5000;
// The transcript scan stops this long before the timeout, at the latest: the state is saved twice, the index and
// the touched files are looked up and the line is printed after it.
const AFTER_SCAN_MS = 1500;
// The most the index read waits on a locked index, and what must remain after that wait.
const BUSY_MAX_MS = 300;
const AFTER_READ_MS = 700;

function isOff() {
  return String(process.env.XCUE || '').trim().toLowerCase() === 'off';
}

function elapsedMs() {
  return Math.round(performance.now());
}

// What the transcript scan may take, from the time this process has run: its own budget, less when the process
// started slowly (a cold disk, a loaded machine), 0 when too little is left. A scan stopped at its budget resumes
// from its offset at the next compaction.
function scanBudgetMs(elapsed) {
  const left = HOOK_TIMEOUT_MS - elapsed - AFTER_SCAN_MS;
  return Math.max(0, Math.min(require('./lib/transcript').BUDGET_MS, Number.isFinite(left) ? Math.floor(left) : 0));
}

// How long the index read may wait on a lock: short, and 0 when the timeout is near.
function busyTimeoutMs(elapsed) {
  const left = HOOK_TIMEOUT_MS - elapsed - AFTER_READ_MS;
  return Math.max(0, Math.min(BUSY_MAX_MS, Number.isFinite(left) ? Math.floor(left) : 0));
}

// ---- the background pass (startup, resume, clear, compact) ----

function startPass(cfg, log) {
  if (log.isDry()) return false;
  const indexer = require('./lib/indexer');
  // Both read small files only; SQLite is never loaded here.
  if (indexer.lockHeld(cfg.indexDir)) return false;
  const age = Date.now() - indexer.lastPassMs(cfg.indexDir);
  if (age >= 0 && age < PASS_GAP_MS) return false;
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, ['--no-warnings', path.join(__dirname, 'xcue.js'), 'index', '--changed', '--quiet'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.on('error', (e) => log.error(cfg.xcueHome, HOOK, e));
  child.unref();
  return true;
}

// ---- Claude Code's projects folder ----

// Records the projects folder Claude Code uses, as its own environment names it ($CLAUDE_CONFIG_DIR, else ~/.claude)
// and as the transcript path shows it (<projects>/<project>/<session>.jsonl), so a pass run without Claude Code's
// CLAUDE_CONFIG_DIR (a shell, a scheduled run) keeps that folder's session data out as well (deny.recordProjects).
// Most session starts only read the small record.
function recordProjects(cfg, input) {
  const log = require('./lib/log');
  if (log.isDry()) return;
  try {
    const deny = require('./lib/deny');
    const folders = [deny.claudeProjects()];
    const tp = input.transcript_path;
    const projects = typeof tp === 'string' && tp ? path.dirname(path.dirname(path.resolve(tp))) : '';
    if (projects && path.basename(projects).toLowerCase() === 'projects') folders.push(projects);
    deny.recordProjects(cfg.xcueHome, folders);
  } catch (e) {
    log.error(cfg.xcueHome, HOOK, e);
  }
}

// ---- compact ----

// Indexed file docs the session touched whose file changed more than TOUCH_SLACK_MS after the touch and that were
// not already reported at that mtime. Newest change first. opts.busyTimeout (ms) replaces the store's wait on a
// locked index; opts.onBusy is called with the error when the index stays locked, and there are no items then (the
// docs are reported at the next compaction if they still differ).
function changedDocs(cfg, state, opts = {}) {
  const touched = Object.entries(state.touched || {});
  if (!touched.length) return [];
  const store = require('./lib/store');
  let db = null;
  let rows;
  try {
    db = store.openRead(store.dbPath(cfg));
    if (!db) return [];
    if (Number.isFinite(opts.busyTimeout) && opts.busyTimeout >= 0) {
      db.exec(`PRAGMA busy_timeout=${String(Math.floor(opts.busyTimeout))}`);
    }
    // One read of the doc paths: a lookup per touched path would scan the table on win32, where the case-folded
    // comparison cannot use the path index.
    rows = db.prepare("SELECT path FROM doc WHERE kind = 'file'").all();
  } catch (e) {
    if (!store.isBusy(e)) throw e;
    if (typeof opts.onBusy === 'function') opts.onBusy(e);
    return [];
  } finally {
    if (db) db.close();
  }
  // Drive letter and other letter case in Claude's tool input can differ from the walk's.
  const fold = process.platform === 'win32' ? (p) => p.toLowerCase() : (p) => p;
  const docs = new Map();
  for (const r of rows) if (typeof r.path === 'string') docs.set(fold(r.path), r.path);
  // A doc touched under several spellings counts its latest touch.
  const last = new Map();
  for (const [p, ms] of touched) {
    const doc = docs.get(fold(p));
    if (doc !== undefined && !(last.get(doc) >= ms)) last.set(doc, ms);
  }
  const out = [];
  for (const [doc, ms] of last) {
    let st;
    try { st = fs.statSync(doc); } catch { continue; }
    const mtime = Math.round(st.mtimeMs);
    if (!(mtime > ms + TOUCH_SLACK_MS)) continue;
    if (state.reported && state.reported[doc] === mtime) continue;
    out.push({ type: 'changed', path: doc, mtime });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// 1-based number of the line holding character index i.
function lineAt(text, i) {
  let n = 1;
  for (let j = text.indexOf('\n'); j !== -1 && j < i; j = text.indexOf('\n', j + 1)) n++;
  return n;
}

// The copy Claude Code keeps after a compaction (checked in 2.1.334) is the text the skill was invoked with:
// 'Base directory for this skill: <dir>\n\n' and SKILL.md after a leading BOM and the front matter, CRs kept. It
// is cut when Math.round(length / 4) tokens exceed skillCutChars / 4, to its first skillCutChars - 100 characters
// and a 100-character marker. Returns the index in the file text where the copy ends, or -1 when it is not cut.
const FRONT_MATTER = /^---\s*\n([\s\S]*?)---\s*\n?/;
const CUT_MARKER_CHARS = 100;

function skillCopyEnd(text, skillPath, limit) {
  const noBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const fm = noBom.indexOf('---', 3) < 0 ? null : noBom.match(FRONT_MATTER);
  // Claude Code drops a leading BOM whether or not front matter follows.
  const body = fm ? noBom.slice(fm[0].length) : noBom;
  const header = `Base directory for this skill: ${path.dirname(skillPath)}\n\n`;
  if (!(Math.round((header.length + body.length) / 4) > limit / 4)) return -1;
  const kept = Math.max(0, Math.floor(limit) - CUT_MARKER_CHARS - header.length);
  return text.length - body.length + Math.min(kept, body.length);
}

// Skills whose kept copy is cut: the lines after the cut, starting CUT_OVERLAP characters before it. Last loaded
// first.
function skillCuts(cfg, state, skip) {
  const limit = cfg.compact.skillCutChars;
  const out = [];
  for (const s of Object.values(state.skills || {})) {
    if (!s || typeof s.path !== 'string' || skip.has(s.path) || out.some((o) => o.path === s.path)) continue;
    let text;
    try { text = fs.readFileSync(s.path, 'utf8'); } catch { continue; }
    const end = skillCopyEnd(text, s.path, limit);
    if (end < 0) continue;
    let last = text.split('\n').length;
    if (text.endsWith('\n')) last--;
    const first = Math.min(lineAt(text, Math.max(0, end - CUT_OVERLAP)), last);
    out.push({ type: 'cut', path: s.path, first, last, ms: s.ms });
  }
  return out.sort((a, b) => b.ms - a.ms);
}

function cap(n) {
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

function itemText(it, display, withSuffix) {
  if (it.type === 'changed') return display;
  return `${display}:${String(it.first)}-${String(it.last)}${withSuffix ? ' (cut from your copy)' : ''}`;
}

function compact(cfg, input, cwd, hookio, log) {
  const seen = require('./lib/seen');
  const pointer = require('./lib/pointer');
  const session = input.session_id == null ? '' : String(input.session_id);
  const arm = hookio.arm(cfg, session);
  const state = seen.load(cfg.indexDir, session);
  // The new epoch must start even when the scan or the index fails.
  if (typeof input.transcript_path === 'string' && input.transcript_path) {
    try {
      const transcript = require('./lib/transcript');
      // Only paths a pass could index are kept: never a denied one (finding 11).
      // The eval question sets are always denied, as in the indexer (indexer loads no SQLite by itself).
      const always = require('./lib/indexer').evalSets(cfg);
      const keep = transcript.keeper(cfg, { always });
      // The budget is taken last, after the config, the state and the keeper are loaded.
      transcript.scan(input.transcript_path, state, { cwd, keep, budgetMs: scanBudgetMs(elapsedMs()) });
    } catch (e) {
      log.error(cfg.xcueHome, HOOK, e);
    }
  }
  seen.newEpoch(state);
  // Saved now as well, so the new epoch holds even when the hook is stopped at its timeout during the lookups below.
  seen.save(cfg.indexDir, state);

  let items = [];
  try {
    // A locked index means no changed docs this time, never a hook that waits into its timeout.
    const changed = cfg.compact.changedSinceRead
      ? changedDocs(cfg, state, { busyTimeout: busyTimeoutMs(elapsedMs()), onBusy: (e) => log.error(cfg.xcueHome, HOOK, e) })
      : [];
    const cuts = cfg.compact.skillCut ? skillCuts(cfg, state, new Set(changed.map((c) => c.path))) : [];
    // Each kind has its own cap, so many changed docs never crowd out the cut skills, nor these the docs.
    items = changed.slice(0, cap(cfg.compact.maxPaths)).concat(cuts.slice(0, cap(cfg.compact.maxSkillCuts)));
  } catch (e) {
    log.error(cfg.xcueHome, HOOK, e);
  }
  const shown = items.map((it) => pointer.docDisplay(it.path, cwd));
  const anyChanged = items.some((it) => it.type === 'changed');
  const line = items.length
    ? pointer.line(anyChanged ? pointer.PREFIX_CHANGED : pointer.PREFIX_CUT,
      items.map((it, i) => itemText(it, shown[i], anyChanged)))
    : null;

  for (const it of items) if (it.type === 'changed') state.reported[it.path] = it.mtime;
  if (line) state.chars += line.length;
  seen.save(cfg.indexDir, state);
  return {
    line,
    arm,
    rec: {
      session, epoch: state.epoch, kind: 'compact', silent: line ? null : 'no-changes',
      pointers: items.map((it, i) => ({
        path: shown[i], doc: it.path, ...(it.type === 'cut' ? { lines: `${String(it.first)}-${String(it.last)}` } : {}),
        rank: i + 1, type: it.type,
      })),
      // The off arm of an A/B run prints nothing, so it injects 0 characters (wouldChars: what the line would be).
      chars: line && arm === 'on' ? line.length : 0, ...(line && arm !== 'on' ? { wouldChars: line.length } : {}),
      // The first scan of a transcript over 64 MB read only its end: reads in the bytes before are no candidates.
      ...(state.scanSkipped > 0 ? { scanSkipped: state.scanSkipped } : {}),
      ms: 0, arm, event: 'compact', cwd,
    },
  };
}

async function main() {
  if (isOff()) return;
  const hookio = require('./lib/hookio');
  const input = await hookio.readInput();
  const config = require('./lib/config');
  const cfg = config.load();
  if (!cfg) return;
  if (input.agent_id) return;
  // Before the scope check: the folder is the same for every session of this Claude Code, in scope or not.
  recordProjects(cfg, input);
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  if (!config.inScope(cfg, cwd)) return;
  const log = require('./lib/log');
  const source = String(input.source || '');

  if (source === 'compact') {
    const out = compact(cfg, input, cwd, hookio, log);
    // The off arm of an A/B run computes, records and logs the same, and prints nothing.
    if (out.line && out.arm === 'on') await hookio.emit('SessionStart', out.line);
    out.rec.ms = elapsedMs();
    log.pointer(cfg.xcueHome, out.rec);
    // A session that runs for weeks starts few sessions but compacts often: compaction also starts the pass, so files
    // written by shell commands or other processes are found within one epoch (finding 3). Started last, after the
    // epoch is saved and the line is out, so the compaction output never waits on it.
    startPass(cfg, log);
    return;
  }
  if (source !== 'startup' && source !== 'resume' && source !== 'clear') return;
  if (source === 'clear') {
    const seen = require('./lib/seen');
    const state = seen.load(cfg.indexDir, input.session_id);
    seen.newEpoch(state);
    seen.save(cfg.indexDir, state);
  }
  startPass(cfg, log);
}

function fail(err) {
  try {
    const config = require('./lib/config');
    // Without a config xcue is not set up here, and an inert plugin writes nothing.
    if (!fs.existsSync(config.configPath())) return;
    require('./lib/log').error(config.xcueHome(), HOOK, err);
  } catch { /* a hook never fails a session */ }
}

// Run as a hook; required (by tests) it only exports its parts.
if (require.main === module) main().catch(fail);

module.exports = { changedDocs, skillCuts, compact, scanBudgetMs, busyTimeoutMs, HOOK_TIMEOUT_MS };
