'use strict';
// Retrieval eval (section 10, items 4 to 6): question sets, the misses file, and a dry run of the prompt hook over
// real prompts. Reports are plain objects; format() renders one for the terminal. A prompts report never holds
// prompt text.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const store = require('./store');
const query = require('./query');
const indexer = require('./indexer');
const pointer = require('./pointer');
const hookio = require('./hookio');
const config = require('./config');
const seen = require('./seen');
const dates = require('./dates');

const K_MAIN = 8;
const K_SHORT = 3;
const HOOK_SAMPLE = 20;
const HOOK_TIMEOUT_MS = 10000;
const MISSES_FILE = 'MISSES.md';
const WALK_MAX_FILES = 10000;
const WALK_MAX_DEPTH = 6;
const HOOK_SCRIPT = path.join(__dirname, '..', 'hook-prompt.js');

// ---- small helpers ----

function round(x, places) {
  const f = 10 ** places;
  return Math.round(x * f) / f;
}

// Nearest-rank percentile.
function pct(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

function maxOf(values) {
  let m = null;
  for (const v of values) if (m === null || v > m) m = v;
  return m;
}

function spread(values, places = 1) {
  if (!values.length) return { n: 0, p50: null, p95: null, max: null };
  return {
    n: values.length,
    p50: round(pct(values, 50), places),
    p95: round(pct(values, 95), places),
    max: round(maxOf(values), places),
  };
}

function hookCfg(cfg) {
  return { ...config.DEFAULTS.hook, ...((cfg && cfg.hook) || {}) };
}

function openIndex(cfg) {
  const db = store.openRead(store.dbPath(cfg));
  if (!db) throw new Error(`no index at ${store.dbPath(cfg)}: run "xcue index" first`);
  return db;
}

function sinceStart(t0) {
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

// ---- the hook's choice for one search result (sections 2.1, 6.4, 6.5) ----

// state: {pointers: Set of pointer.key, chars}. Returns {silent} or {line, items, keys, hits}; the state is not
// changed. The seen-set is keyed without the cwd, as in hook-prompt.js.
function speak(cfg, res, state, cwd) {
  if (res.silent) return { silent: res.silent };
  const hook = hookCfg(cfg);
  let cands = res.hits.map((h) => ({ h, item: pointer.display(h, cwd), key: pointer.key(h) }))
    .filter((c) => !state.pointers.has(c.key));
  if (!cands.length) return { silent: 'seen' };
  if (state.chars >= hook.epochCapChars) {
    cands = cands.filter((c) => c.h.exactId);
    if (!cands.length) return { silent: 'epoch-cap' };
  }
  cands = cands.slice(0, hook.k);
  const line = pointer.line(pointer.PREFIX_PROMPT, cands.map((c) => c.item), hook.maxChars);
  if (!line) return { silent: 'too-long' };
  const body = pointer.SEP + line.slice(pointer.PREFIX_PROMPT.length) + pointer.SEP;
  const kept = cands.filter((c) => body.includes(pointer.SEP + c.item + pointer.SEP));
  return { line, items: kept.map((c) => c.item), keys: kept.map((c) => c.key), hits: kept.map((c) => c.h) };
}

// The search took two words that are rare together as its rare evidence (query.js, rarePair).
function byPair(res) {
  return Array.isArray(res.rarePair) && res.rarePair.length > 0;
}

// ---- answers ----

function parseAnswer(a) {
  const s = String(a).trim();
  const m = /^(.*\S):(\d+)(?:-(\d+))?$/.exec(s);
  if (!m) return { path: s, start: null, end: null };
  const a1 = Number(m[2]);
  const a2 = m[3] ? Number(m[3]) : a1;
  return { path: m[1], start: Math.min(a1, a2), end: Math.max(a1, a2) };
}

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

// The answer path as a suffix of the doc path (whole segments), '<source>/<relpath>', or the git doc path.
function pathMatches(hit, ansPath) {
  const a = norm(ansPath);
  if (!a) return false;
  const doc = norm(hit.path);
  if (doc === a || doc.endsWith('/' + a) || doc.endsWith(':' + a)) return true;
  if (hit.source && hit.relpath && norm(hit.source + '/' + hit.relpath) === a) return true;
  return hit.kind === 'git' && !!hit.repo && norm(`${hit.repo}@${hit.ref || 'HEAD'}:${hit.relpath}`) === a;
}

function answerMatches(hit, ans) {
  if (!pathMatches(hit, ans.path)) return false;
  return ans.start === null || (hit.start <= ans.end && ans.start <= hit.end);
}

function rankOf(hits, answers) {
  const i = hits.findIndex((h) => answers.some((a) => answerMatches(h, a)));
  return i < 0 ? null : i + 1;
}

// ---- question sets ----

function loadQuestions(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    throw new Error(`cannot read question set ${file}: ${e.message}`);
  }
  const list = raw && Array.isArray(raw.questions) ? raw.questions : null;
  if (!list) throw new Error(`${file}: expected {"questions": [{"q": "...", "answers": ["path:lines"]}]}`);
  const exact = new Set((Array.isArray(raw.exact) ? raw.exact : []).map(String));
  const questions = [];
  const warnings = [];
  list.forEach((q, i) => {
    const n = i + 1;
    if (!q || typeof q.q !== 'string' || !q.q.trim()) {
      warnings.push(`question ${n} has no "q" and is skipped`);
      return;
    }
    const answers = (Array.isArray(q.answers) ? q.answers : [q.answers])
      .filter((a) => typeof a === 'string' && a.trim());
    if (!answers.length) {
      warnings.push(`question ${n} has no answers and is skipped`);
      return;
    }
    const hasId = q.id !== undefined && q.id !== null && q.id !== '';
    const id = hasId ? String(q.id) : String(n);
    questions.push({ id, q: q.q, answers, exact: q.exact === true || (hasId && exact.has(id)) || exact.has(q.q) });
  });
  return { questions, warnings };
}

// Paths on Windows compare without letter case and separator kind, so a question set named as c:\notes\q.md is the
// doc the walk stored as C:\Notes\Q.md.
function samePath(a, b) {
  if (process.platform !== 'win32') return a === b;
  const n = (p) => String(p).replace(/\//g, '\\').toLowerCase();
  return n(a) === n(b);
}

function isExcluded(hit, exclude) {
  return !!exclude && (samePath(hit.path, exclude)
    || (hit.kind === 'git' && !!hit.repo && samePath(path.join(hit.repo, hit.relpath), exclude)));
}

// Recall and MRR at k (find, exact mode where asked) and the hook policy, per question.
function evaluate(cfg, db, questions, opts = {}) {
  const k = Number.isInteger(opts.k) && opts.k > 0 ? opts.k : K_MAIN;
  const cwd = opts.cwd || process.cwd();
  const hook = hookCfg(cfg);
  const rows = [];
  const silentBy = {};
  for (const q of questions) {
    const answers = q.answers.map(parseAnswer);
    const found = query.search(db, cfg, q.q, { mode: 'find', exact: q.exact });
    const hits = found.hits.filter((h) => !isExcluded(h, opts.exclude)).slice(0, Math.max(k, K_SHORT));
    const rank = rankOf(hits, answers);
    const hres = query.search(db, cfg, q.q, { mode: 'hook' });
    hres.hits = hres.hits.filter((h) => !isExcluded(h, opts.exclude));
    if (!hres.hits.length && !hres.silent) hres.silent = 'no-hits';
    const said = speak(cfg, hres, { pointers: new Set(), chars: 0 }, cwd);
    let outcome;
    if (said.silent) {
      outcome = 'silent';
      silentBy[said.silent] = (silentBy[said.silent] || 0) + 1;
    } else {
      outcome = rankOf(said.hits, answers) ? 'right' : 'wrong';
    }
    rows.push({
      id: q.id, q: q.q, exact: q.exact, rank, top: hits.slice(0, K_SHORT).map((h) => pointer.display(h, cwd)),
      hook: outcome, silent: said.silent || null, pair: byPair(hres), error: found.error || null,
    });
  }
  const metric = (kk) => {
    let n = 0;
    let rr = 0;
    for (const r of rows) {
      if (r.rank && r.rank <= kk) {
        n++;
        rr += 1 / r.rank;
      }
    }
    return { k: kk, found: n, n: rows.length, recall: rows.length ? round(n / rows.length, 3) : 0, mrr: rows.length ? round(rr / rows.length, 3) : 0 };
  };
  const count = (o) => rows.filter((r) => r.hook === o).length;
  const pair = (o) => rows.filter((r) => r.pair && r.hook === o).length;
  return {
    n: rows.length,
    metrics: [metric(k), metric(K_SHORT)],
    hook: {
      k: hook.k, right: count('right'), silent: count('silent'), wrong: count('wrong'), silentBy,
      // Of the counts above, the questions where no word was rare alone and two were rare together.
      pair: { right: pair('right'), silent: pair('silent'), wrong: pair('wrong') },
    },
    rows,
  };
}

function docIdsFor(db, abs) {
  // On win32 the case-folded comparison cannot use the path index, so the file docs are scanned.
  const ids = process.platform === 'win32'
    ? db.prepare("SELECT id, path FROM doc WHERE kind = 'file'").all().filter((r) => samePath(r.path, abs)).map((r) => r.id)
    : db.prepare('SELECT id FROM doc WHERE path = ?').all(abs).map((r) => r.id);
  for (const r of db.prepare("SELECT id, repo, relpath FROM doc WHERE kind = 'git'").all()) {
    if (r.repo && r.relpath && samePath(path.join(r.repo, r.relpath), abs)) ids.push(r.id);
  }
  return ids;
}

// A question set holds its questions word for word and would outrank the real answers (section 5.1).
function removeFromIndex(cfg, abs, warnings) {
  const file = store.dbPath(cfg);
  if (!fs.existsSync(file)) return 0;
  let db = null;
  try {
    db = store.openWrite(file);
    const before = docIdsFor(db, abs);
    if (!before.length) return 0;
    // Denied now, so indexPath removes a file doc; it also leaves this cfg's context for removeDoc.
    indexer.indexPath(db, cfg, abs);
    for (const id of docIdsFor(db, abs)) indexer.removeDoc(db, id);
    warnings.push('the question set was indexed; it has been removed from the index and is denied from now on');
    return before.length;
  } catch (e) {
    warnings.push(`the question set is indexed and could not be removed (${e.message}); its hits are ignored`);
    return 0;
  } finally {
    if (db) db.close();
  }
}

function runEval(cfg, file, opts = {}) {
  const abs = path.resolve(String(file));
  const { questions, warnings } = loadQuestions(abs);
  indexer.addEvalSet(cfg, abs);
  const removed = removeFromIndex(cfg, abs, warnings);
  const db = openIndex(cfg);
  try {
    return { type: 'eval', file: abs, removed, ...evaluate(cfg, db, questions, { ...opts, exclude: abs }), warnings };
  } finally {
    db.close();
  }
}

// ---- MISSES.md (section 10, item 5) ----

// "YYYY-MM-DD | question | path:lines | how found"; a question may itself hold " | ".
function parseMisses(text) {
  const questions = [];
  const warnings = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    const m = /^\s*(\d{4}-\d{2}-\d{2})\s*\|(.*)$/.exec(line);
    if (!m) return;
    const parts = m[2].split('|').map((s) => s.trim());
    let q;
    let answer;
    if (parts.length === 2) [q, answer] = parts;
    else if (parts.length > 2) {
      parts.pop();
      answer = parts.pop();
      q = parts.join(' | ');
    }
    if (!q || !answer) {
      warnings.push(`line ${i + 1}: expected "YYYY-MM-DD | question | path:lines | how found"`);
      return;
    }
    questions.push({ id: `line ${i + 1}`, q, answers: [answer], exact: false, date: m[1] });
  });
  return { questions, warnings };
}

function runMisses(cfg, opts = {}) {
  const file = path.join(cfg.xcueHome || config.xcueHome(), MISSES_FILE);
  let text = '';
  const warnings = [];
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    warnings.push(`no ${MISSES_FILE} in ${path.dirname(file)} yet ("xcue miss" adds lines)`);
  }
  const parsed = parseMisses(text);
  warnings.push(...parsed.warnings);
  const db = openIndex(cfg);
  try {
    return { type: 'misses', file, ...evaluate(cfg, db, parsed.questions, opts), warnings };
  } finally {
    db.close();
  }
}

// ---- real prompts (section 10, item 6) ----

// Lines of a file of any size, read in 1 MB pieces.
function* readLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let parts = [];
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      pos += n;
      const view = buf.subarray(0, n);
      let from = 0;
      for (let nl = view.indexOf(10, from); nl >= 0; nl = view.indexOf(10, from)) {
        const piece = view.subarray(from, nl);
        yield parts.length ? Buffer.concat([...parts, piece]) : piece;
        parts = [];
        from = nl + 1;
      }
      if (from < n) parts.push(Buffer.from(view.subarray(from)));
    }
    if (parts.length) yield Buffer.concat(parts);
  } finally {
    fs.closeSync(fd);
  }
}

// Only these lines can hold a typed prompt or an epoch boundary. Inside a JSON string every quote is escaped, so
// the byte patterns occur only as real keys and values.
const MARKS = ['"user"', '"prompt"', 'compact_boundary'].map((s) => Buffer.from(s));

function maybeRecord(buf) {
  return MARKS.some((m) => buf.includes(m));
}

// Rows the user did not submit as a prompt: local command output, interrupts, and `!` bash-mode input and output,
// which Claude Code runs without the UserPromptSubmit hook.
const NOT_TYPED = /^\s*(?:<local-command-(?:stdout|stderr|caveat)>|<bash-(?:input|stdout|stderr|exit-code)>|\[Request interrupted by user)/;

// A typed prompt as the hook sees it; a slash command recorded as <command-name> becomes "/name args".
function typedText(text) {
  if (NOT_TYPED.test(text)) return null;
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (!name) return text;
  const cmd = name[1].trim();
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  return (cmd.startsWith('/') ? cmd : '/' + cmd) + (args && args[1].trim() ? ' ' + args[1].trim() : '');
}

function userText(message) {
  if (!message || (message.role && message.role !== 'user')) return null;
  const c = message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c) || c.some((b) => b && b.type === 'tool_result')) return null;
  const texts = c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
  return texts.length ? texts.join('\n') : null;
}

// A prompt typed while a turn runs, or a task notification, delivered mid-turn: Claude Code writes it as a
// queued_command attachment instead of a user row. Meta rows and copies carried over a compaction are not prompts.
const QUEUED_MODES = new Set(['prompt', 'task-notification']);

function queuedRecord(obj, session, agent) {
  const a = obj.attachment;
  if (!a || a.type !== 'queued_command' || a.isMeta || a.carriedByCompaction) return null;
  if (a.commandMode !== undefined && !QUEUED_MODES.has(a.commandMode)) return null;
  const raw = typeof a.prompt === 'string' ? a.prompt : userText({ content: a.prompt });
  const text = raw === null ? null : typedText(raw);
  if (text === null) return null;
  return {
    prompt: text, session, agent, cwd: typeof obj.cwd === 'string' ? obj.cwd : null, epoch: null,
    time: timeOf(obj.timestamp), scheduled: false,
  };
}

// A scheduled task's fire (checked in Claude Code 2.1.335): its prompt row is a meta row that carries wakeupSource
// ('schedule_wakeup' or 'loop_wakeup'), scheduledTaskId and turnOrigin 'scheduled'. UserPromptSubmit runs for it
// with the task's prompt as is, and its hook input has no field that tells it from a typed prompt, so the hook
// searches it; the dry run must too.
function isScheduledRow(obj) {
  return (typeof obj.wakeupSource === 'string' && obj.wakeupSource !== '')
    || (typeof obj.scheduledTaskId === 'string' && obj.scheduledTaskId !== '') || obj.turnOrigin === 'scheduled';
}

// A row Claude Code wrote: every transcript row has a type. A prompt-record line ({prompt, session_id, ...}, the
// shape of the hook's input) has none. A transcript row is never read by its prompt field: the system row of a
// scheduled fire (subtype scheduled_task_fire) carries the first 200 characters of the task prompt there, next to the
// meta user row of the same fire, and the two texts differ, so the fire would count twice.
function isTranscriptRow(obj) {
  return typeof obj.type === 'string' || typeof obj.subtype === 'string';
}

// ms of an ISO time (or of ms given as a number), else null.
function timeOf(v) {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// One parsed line: {boundary, session} | {prompt, session, agent, cwd, epoch, time, scheduled} | null. time is the
// prompt's ms (null when unknown); scheduled marks a scheduled task's fire, which the transcript tells apart.
function recordOf(obj, fallbackSession) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.prompt === 'string' && !isTranscriptRow(obj)) {
    return {
      prompt: obj.prompt, session: obj.session_id ? String(obj.session_id) : fallbackSession,
      agent: obj.agent_id ? String(obj.agent_id) : null, cwd: typeof obj.cwd === 'string' ? obj.cwd : null,
      epoch: Number.isInteger(obj.epoch) ? obj.epoch : null, time: timeOf(obj.timestamp ?? obj.time),
      scheduled: obj.scheduled === true,
    };
  }
  const session = obj.sessionId ? String(obj.sessionId) : fallbackSession;
  const agent = obj.agentId ? String(obj.agentId) : obj.isSidechain ? 'sidechain' : null;
  if (obj.type === 'system' && obj.subtype === 'compact_boundary') return { boundary: true, session, agent };
  if (obj.type === 'attachment') return queuedRecord(obj, session, agent);
  if (obj.type !== 'user' || obj.isCompactSummary) return null;
  const scheduled = isScheduledRow(obj);
  if (obj.isMeta && !scheduled) return null;
  const raw = userText(obj.message);
  const text = raw === null ? null : typedText(raw);
  if (text === null) return null;
  return {
    prompt: text, session, agent, cwd: typeof obj.cwd === 'string' ? obj.cwd : null, epoch: null,
    time: timeOf(obj.timestamp), scheduled,
  };
}

function firstLine(file) {
  for (const b of readLines(file)) {
    const s = b.toString('utf8').trim();
    if (s) return s;
  }
  return '';
}

function isJsonl(file) {
  if (/\.jsonl$/i.test(file)) return true;
  const s = firstLine(file);
  if (!s.startsWith('{')) return false;
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

// Appends {prompt, key, cwd, agent, time, scheduled} to out; a session's epoch goes up at each compact_boundary.
function readPromptFile(file, out, stats) {
  const fallback = path.basename(file).replace(/\.[^.]*$/, '') || 'prompts';
  if (!isJsonl(file)) {
    for (const b of readLines(file)) {
      const text = b.toString('utf8').replace(/\r$/, '').trim();
      if (text) out.push({ prompt: text, key: file + '\0' + 0, cwd: null, agent: null, time: null, scheduled: false });
    }
    return;
  }
  const epochs = new Map();
  for (const b of readLines(file)) {
    if (!maybeRecord(b)) continue;
    let obj;
    try {
      obj = JSON.parse(b.toString('utf8'));
    } catch {
      stats.badLines++;
      continue;
    }
    const rec = recordOf(obj, fallback);
    if (!rec) continue;
    const who = rec.agent ? rec.session + '/' + rec.agent : rec.session;
    if (rec.boundary) {
      epochs.set(who, (epochs.get(who) || 0) + 1);
      continue;
    }
    const epoch = rec.epoch !== null ? rec.epoch : epochs.get(who) || 0;
    out.push({
      prompt: rec.prompt, key: who + '\0' + epoch, cwd: rec.cwd, agent: rec.agent, time: rec.time,
      scheduled: rec.scheduled,
    });
  }
}

function jsonlFiles(dir) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > WALK_MAX_DEPTH || out.length >= WALK_MAX_FILES) return;
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      if (out.length >= WALK_MAX_FILES || e.isSymbolicLink()) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && /\.jsonl$/i.test(e.name)) out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

function collectPrompts(abs) {
  const st = fs.statSync(abs);
  const files = st.isDirectory() ? jsonlFiles(abs) : [abs];
  const prompts = [];
  const stats = { badLines: 0 };
  for (const f of files) readPromptFile(f, prompts, stats);
  return { files, prompts, stats };
}

function hookCwd(cfg, cwd) {
  if (cwd && config.inScope(cfg, cwd)) return cwd;
  if (cfg.scopes && cfg.scopes.length) return cfg.scopes[0];
  return cwd || process.cwd();
}

function sample(list, n) {
  if (list.length <= n) return list.slice();
  return Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
}

// The real hook as Claude Code starts it: a fresh Node process, the prompt on stdin, XCUE_DRY so it writes nothing.
function measureHookProcess(cfg, prompts, opts) {
  const script = opts.hookScript || HOOK_SCRIPT;
  const max = Number.isInteger(opts.hookSample) && opts.hookSample >= 0 ? opts.hookSample : HOOK_SAMPLE;
  if (max === 0) return { skipped: 'disabled' };
  if (!fs.existsSync(script)) return { skipped: `${path.basename(script)} not found` };
  if (!prompts.length) return { skipped: 'no prompt to search' };
  const env = { ...process.env, XCUE_DRY: '1', XCUE_HOME: cfg.xcueHome || config.xcueHome() };
  delete env.XCUE;
  const times = [];
  let failures = 0;
  let spoke = 0;
  let inScope = 0;
  sample(prompts, max).forEach((p, i) => {
    const cwd = hookCwd(cfg, p.cwd);
    if (config.inScope(cfg, cwd)) inScope++;
    const input = JSON.stringify({
      session_id: `xcue-eval-${i}`, transcript_path: '', cwd, hook_event_name: 'UserPromptSubmit', prompt: p.prompt,
    });
    const t0 = process.hrtime.bigint();
    // The hook reads cwd from its input; a transcript's cwd may not exist on this machine.
    const r = spawnSync(process.execPath, ['--no-warnings', script], {
      input, env, encoding: 'utf8', timeout: HOOK_TIMEOUT_MS, windowsHide: true,
    });
    times.push(sinceStart(t0));
    if (r.error || r.status !== 0) failures++;
    else if (r.stdout && r.stdout.trim()) spoke++;
  });
  return { ...spread(times), failures, spoke, inScope };
}

// The local-time stored date of a hit's doc ("YYYY-MM-DD" or "YYYY-MM-DD HH:MM"): the chunk's date, else the
// file's modified time (git: the commit time).
function docDate(hit) {
  if (hit.date) return dates.comparable(hit.date);
  return Number.isFinite(hit.mtimeMs) && hit.mtimeMs > 0 ? dates.comparable(dates.fmtMs(hit.mtimeMs)) : '';
}

// The dry run uses today's index, so it can point at a doc written after the prompt (finding E12). A date-only doc
// date counts as 00:00 of its day (section 5.4), so a doc dated the prompt's own day never counts as later.
function isLater(hit, promptMs) {
  const d = docDate(hit);
  return !!d && promptMs !== null && d > dates.comparable(dates.fmtMs(promptMs));
}

// The hook's choice for one prompt, counting into later the pointers on docs dated after the prompt. With
// beforePrompt those hits are dropped first, so the next hits take their slots; later then counts the pointers that
// were replaced.
function sayBefore(cfg, res, ep, p, cwd, beforePrompt, later) {
  const plain = speak(cfg, res, ep, p.cwd || cwd);
  if (!Number.isFinite(p.time)) return plain;
  const n = plain.silent ? 0 : plain.hits.filter((h) => isLater(h, p.time)).length;
  later.pointers += n;
  if (n) later.prompts++;
  if (!beforePrompt || res.silent) return plain;
  const kept = res.hits.filter((h) => !isLater(h, p.time));
  if (kept.length === res.hits.length) return plain;
  return speak(cfg, { ...res, hits: kept, silent: kept.length ? null : 'no-hits' }, ep, p.cwd || cwd);
}

// opts: {cwd, hookSample, hookScript, beforePrompt}. beforePrompt drops hits on docs dated after their prompt, so
// the next hit takes the slot and the run approximates the index as it was.
function runPrompts(cfg, file, opts = {}) {
  const abs = path.resolve(String(file));
  const { files, prompts, stats } = collectPrompts(abs);
  const cwd = opts.cwd || process.cwd();
  const beforePrompt = opts.beforePrompt === true;
  const db = openIndex(cfg);
  const epochs = new Map();
  const byKind = {};
  const silent = {};
  const scope = { in: 0, out: 0, unknown: 0 };
  const later = { pointers: 0, prompts: 0, undated: 0, dropped: beforePrompt };
  const pair = { prompts: 0, spoke: 0 };
  const latencies = [];
  const searched = [];
  try {
    for (const p of prompts) {
      const kind = hookio.classify({ prompt: p.prompt, agent_id: p.agent || undefined }, cfg);
      // The hook cannot tell a scheduled fire from a typed prompt and searches it as one; the transcript can, so the
      // report counts it apart.
      const shown = kind === 'prompt' && p.scheduled ? 'scheduled' : kind;
      const k = byKind[shown] || (byKind[shown] = { prompts: 0, spoke: 0, pointers: 0, chars: 0 });
      k.prompts++;
      if (kind !== 'prompt') continue;
      // The hook stops at once outside every scope; a prompt with no known cwd counts as in scope.
      if (!p.cwd) scope.unknown++;
      else if (config.inScope(cfg, p.cwd)) scope.in++;
      else {
        scope.out++;
        silent['out-of-scope'] = (silent['out-of-scope'] || 0) + 1;
        continue;
      }
      let ep = epochs.get(p.key);
      // Each epoch has its own salt, as each session has in the hook; the keys stay in memory.
      if (!ep) epochs.set(p.key, (ep = { pointers: new Set(), chars: 0, prompts: new Set(), salt: seen.saltOf({}) }));
      // The hook's repeat rule: a prompt already searched this epoch is silent before any query.
      const pk = seen.promptKey(p.prompt, ep.salt);
      if (ep.prompts.has(pk)) {
        silent.repeat = (silent.repeat || 0) + 1;
        continue;
      }
      ep.prompts.add(pk);
      searched.push(p);
      if (p.time === null || p.time === undefined) later.undated++;
      const t0 = process.hrtime.bigint();
      const res = query.search(db, cfg, p.prompt, { mode: 'hook' });
      const said = sayBefore(cfg, res, ep, p, cwd, beforePrompt, later);
      latencies.push(sinceStart(t0));
      if (byPair(res)) {
        pair.prompts++;
        if (!said.silent) pair.spoke++;
      }
      if (said.silent) {
        silent[said.silent] = (silent[said.silent] || 0) + 1;
        continue;
      }
      k.spoke++;
      k.pointers += said.items.length;
      k.chars += said.line.length;
      ep.chars += said.line.length;
      for (const key of said.keys) ep.pointers.add(key);
    }
  } finally {
    db.close();
  }
  const perEpoch = [...epochs.values()].map((e) => e.chars);
  const warnings = [];
  if (stats.badLines) warnings.push(`${stats.badLines} lines were not valid JSON and were skipped`);
  if (!prompts.length) warnings.push('no prompts found');
  return {
    type: 'prompts',
    file: abs,
    files: files.length,
    sessions: new Set(prompts.map((p) => p.key.split('\0')[0])).size,
    prompts: prompts.length,
    byKind,
    silent,
    scope,
    later,
    pair,
    charsPerEpoch: { epochs: perEpoch.length, p50: pct(perEpoch, 50), max: maxOf(perEpoch) },
    latencyMs: spread(latencies),
    hookProcessMs: measureHookProcess(cfg, searched, opts),
    warnings,
  };
}

// ---- terminal output ----

function num(v, places) {
  if (v === null || v === undefined) return '-';
  return places === undefined ? String(v) : Number(v).toFixed(places);
}

function counts(obj) {
  const keys = Object.keys(obj || {}).sort();
  return keys.length ? keys.map((k) => `${k} ${num(obj[k])}`).join(', ') : 'none';
}

function cut(s, n) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 3) + '...' : t;
}

function formatQuestions(rep, title) {
  const out = [title];
  for (const m of rep.metrics) {
    out.push(`recall@${m.k}: ${m.found}/${m.n} = ${num(m.recall, 3)}   MRR@${m.k}: ${num(m.mrr, 3)}`);
  }
  const h = rep.hook;
  out.push(`hook policy (k=${h.k}): right ${h.right}, silent ${h.silent}, wrong ${h.wrong}` +
    (h.silent ? ` (silent: ${counts(h.silentBy)})` : ''));
  const hp = h.pair;
  if (hp && hp.right + hp.silent + hp.wrong) {
    out.push(`  of these, rare only as a word pair: right ${hp.right}, silent ${hp.silent}, wrong ${hp.wrong}`);
  }
  if (rep.rows.length) out.push('', 'id | rank | hook | question | top hits');
  for (const r of rep.rows) {
    const how = (r.silent ? `silent:${r.silent}` : r.hook) + (r.pair ? ' (pair)' : '');
    out.push([r.id + (r.exact ? ' (exact)' : ''), r.rank ? String(r.rank) : '-', how,
      cut(r.q, 60), r.top.join(' ; ') || '-'].join(' | '));
  }
  for (const w of rep.warnings || []) out.push(`warning: ${w}`);
  return out.join('\n');
}

function formatPrompts(rep) {
  const out = [`xcue eval --prompts ${rep.file}: ${rep.prompts} prompts, ${rep.sessions} sessions, ${rep.files} files`];
  const kinds = Object.keys(rep.byKind).sort();
  out.push('by kind: ' + (kinds.length ? kinds.map((k) => {
    const v = rep.byKind[k];
    return `${k} ${v.prompts} (spoke ${v.spoke}, pointers ${v.pointers}, chars ${v.chars})`;
  }).join('; ') : 'none'));
  out.push(`silent: ${counts(rep.silent)}`);
  if (rep.pair) out.push(`rare only as a word pair: ${rep.pair.prompts} searched prompts, ${rep.pair.spoke} spoke`);
  out.push(`cwd in scope: ${rep.scope.in}, out of scope: ${rep.scope.out}, unknown: ${rep.scope.unknown}`);
  const lt = rep.later;
  if (lt) {
    const given = kinds.reduce((n, k) => n + rep.byKind[k].pointers, 0);
    const undated = lt.undated ? `; ${lt.undated} searched prompts have no time and were not checked` : '';
    out.push(lt.dropped
      ? `docs dated after their prompt: ${lt.pointers} pointers on ${lt.prompts} prompts dropped (--before-prompt), `
        + `the next hits took their slots${undated}`
      : `docs dated after their prompt: ${lt.pointers} of ${given} pointers, on ${lt.prompts} prompts${undated}`
        + (lt.pointers ? ' (--before-prompt drops them)' : ''));
  }
  const c = rep.charsPerEpoch;
  out.push(`chars per epoch: p50 ${num(c.p50)}, max ${num(c.max)} (${c.epochs} epochs)`);
  const l = rep.latencyMs;
  out.push(`search in process: p50 ${num(l.p50)} ms, p95 ${num(l.p95)} ms, max ${num(l.max)} ms (${l.n} prompts)`);
  const hp = rep.hookProcessMs;
  out.push(hp.skipped ? `hook process: skipped (${hp.skipped})`
    : `hook process: p50 ${num(hp.p50)} ms, p95 ${num(hp.p95)} ms, max ${num(hp.max)} ms ` +
      `(${hp.n} sampled, ${hp.inScope} in scope, ${hp.spoke} spoke, ${hp.failures} failed)`);
  for (const w of rep.warnings || []) out.push(`warning: ${w}`);
  return out.join('\n');
}

function format(rep) {
  if (!rep) return '';
  if (rep.type === 'prompts') return formatPrompts(rep);
  if (rep.type === 'misses') return formatQuestions(rep, `xcue eval --misses ${rep.file}: ${rep.n} misses`);
  return formatQuestions(rep, `xcue eval ${rep.file}: ${rep.n} questions` + (rep.removed ? ' (removed from the index)' : ''));
}

module.exports = {
  runEval, runMisses, runPrompts, format, evaluate, speak, parseAnswer, pathMatches, answerMatches, loadQuestions,
  parseMisses, collectPrompts, recordOf, typedText, pct,
};
