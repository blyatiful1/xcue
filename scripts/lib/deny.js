'use strict';
// Walk deny rules (section 5.2) and the small glob matcher every path rule uses.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { UNSAFE } = require('./pointer');

// Key stores and credential files by their usual names: SSH keys, KeePass, PKCS#12, PuTTY and Java key stores, and the
// netrc, PostgreSQL, PyPI and Cloudflare Workers (.dev.vars) credential files.
const DEFAULT_DENY = {
  nameAny: ['*secret*', '*transcript*', '*sealed*'],
  dirNames: ['secrets', 'keys', '.git', 'node_modules', 'tmp', 'build', 'archive*', 'backup*'],
  fileNames: ['.env*', '*.pem', '*.key', '*token*', '*credential*', 'rclone.conf', '*.vtt', '*.srt', '.dev.vars',
    'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'id_dsa*', '*.kdbx', '*.p12', '*.pfx', '*.ppk', '*.jks', '*.keystore',
    '.netrc', '.pgpass', '.pypirc'],
};

// One segment as Windows opens it: trailing dots and spaces dropped ("projects." opens "projects"). A segment of dots
// and spaces only is left as it is, so "." and ".." keep their meaning.
function trimSegment(seg) {
  return seg.replace(/(?<=[^. ])[. ]+$/, '');
}

// "." and ".." segments resolved; ".." never climbs above "/" or a drive letter.
function dropDots(s) {
  const lead = s.startsWith('/') ? '/' : '';
  const out = [];
  for (const raw of s.split('/')) {
    const seg = trimSegment(raw);
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      const last = out[out.length - 1];
      if (last !== undefined && last !== '..' && !/^[a-z]:$/.test(last)) out.pop();
      else if (!lead && (last === undefined || last === '..')) out.push('..');
      continue;
    }
    out.push(seg);
  }
  const joined = lead + out.join('/');
  return joined || (lead || '.');
}

let localHosts = null;

// The server names of a UNC path that mean this computer: \\localhost\c$, \\127.0.0.1\c$ (any loopback address, or
// ::1 as Windows writes it in a UNC name) and \\<its name>\c$ (also with a domain after the name).
// Also this computer's own network addresses (\\192.168.1.20\e$, or an IPv6 address in its ipv6-literal.net form).
function ownAddresses() {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (!a || typeof a.address !== 'string') continue;
        const addr = a.address.toLowerCase();
        out.push(a.family === 'IPv6' || a.family === 6 ? addr.replace(/:/g, '-').replace(/%/g, 's') + '.ipv6-literal.net' : addr);
      }
    }
  } catch { /* no interfaces to read */ }
  return out;
}

function isLocalHost(host) {
  if (!localHosts) {
    const name = os.hostname().toLowerCase();
    localHosts = new Set(['localhost', '0--1.ipv6-literal.net', name, name.split('.')[0], ...ownAddresses()]
      .filter(Boolean));
  }
  return localHosts.has(host) || localHosts.has(host.split('.')[0]) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

// Lower case, "/" as separator, no doubled or trailing slash, no "." or ".." segment, and the other spellings Windows
// opens as the same file folded together (a \\?\ or \\.\ prefix, trailing dots and spaces, and the drive's admin share
// on this computer: \\localhost\c$\Users is C:\Users), so a rule that denies a path denies every spelling of it.
function normPath(p) {
  let s = String(p).replace(/\\/g, '/').toLowerCase();
  s = s.replace(/^\/\/[?.]\/unc\//, '//').replace(/^\/\/[?.]\/(?=[a-z]:)/, '');
  s = s.replace(/^\/\/([^/]+)\/([a-z])\$(?=\/|$)/, (m, host, letter) => (isLocalHost(host) ? letter + ':' : m));
  s = s.replace(/\/{2,}/g, '/');
  // Most paths have no segment ending in a dot or a space; only those take the slower segment walk.
  if (/[. ](?:\/|$)/.test(s)) s = dropDots(s);
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

const globCache = new Map();

// Glob to RegExp. "*" and "?" stay inside one segment, "**" crosses segments. Matching is case-insensitive
// because both sides are lower-cased.
function globRegex(glob) {
  const key = glob;
  let re = globCache.get(key);
  if (re) return re;
  const g = String(glob).toLowerCase().replace(/\\/g, '/');
  let src = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; src += '(?:.*/)?'; } else src += '.*';
      } else src += '[^/]*';
    } else if (c === '?') src += '[^/]';
    else src += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  re = new RegExp('^' + src + '$', 's');
  globCache.set(key, re);
  return re;
}

function globMatch(glob, s) {
  return globRegex(glob).test(String(s).toLowerCase());
}

// Match a glob against a relative path: globs without a separator match the file name, others the whole path. A
// backslash is a separator in the glob too: docs\*.md is docs/*.md.
function matchRel(glob, rel) {
  const g = String(glob).replace(/\\/g, '/');
  const r = String(rel).replace(/\\/g, '/');
  if (!g.includes('/')) return globMatch(g, r.slice(r.lastIndexOf('/') + 1));
  return globMatch(g, r);
}

function segs(p) {
  return normPath(p).split('/').filter((s) => s !== '');
}

// A prefix pattern is an absolute path with "*" allowed per level; it denies the path itself or anything below it.
function prefixMatches(patternSegs, pathSegs) {
  if (pathSegs.length < patternSegs.length) return false;
  for (let i = 0; i < patternSegs.length; i++) {
    if (!globMatch(patternSegs[i], pathSegs[i])) return false;
  }
  return true;
}

// A drive-letter or UNC path is absolute on every platform, so Windows paths in a config normalise anywhere.
function absPath(p) {
  const s = String(p);
  if (/^[A-Za-z]:[\\/]/.test(s) || /^\\\\[^\\]/.test(s)) return path.win32.resolve(s);
  return path.resolve(s);
}

function plainUnder(pathN, baseN) {
  return pathN === baseN || pathN.startsWith(baseN.endsWith('/') ? baseN : baseN + '/');
}

// The path as the file system spells it: links and junctions in it resolved, and on Windows 8.3 short names expanded.
// A path that does not exist yet keeps its missing tail below the deepest folder that does. null when nothing of it
// can be resolved.
function realSpelling(p) {
  let head = p;
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return null;
      tail.unshift(path.basename(head));
      head = up;
    }
  }
  return null;
}

// A path and its real spelling when that differs, both normalised: a rule on a folder holds for every way to reach it.
function spellings(p) {
  const abs = absPath(p);
  const out = [{ n: normPath(abs), show: abs }];
  const real = realSpelling(abs);
  if (real && normPath(real) !== out[0].n) out.push({ n: normPath(real), show: abs });
  return out;
}

// Claude Code keeps everything of a session in its projects folder: transcripts (<project>/<session>.jsonl), the
// session folders beside them (subagents, tool results) and the auto-memory notes (<project>/memory/MEMORY.md and the
// notes it links). The folder stays denied but for the memory folders. The known memory layout is allowed rather than
// the session data denied piece by piece, so whatever Claude Code adds there later stays out by default.
// Inside memory, Claude Code reserves logs/, sessions/ and proposals/ for other data than notes (its own memory store
// refuses them, as it does names starting with a dot, such as its .consolidate-lock); team/ holds the team's notes.
const MEMORY = 'memory';
const MEMORY_RESERVED = new Set(['logs', 'sessions', 'proposals']);

// A name as Windows opens it: "x.jsonl:stream" and "x.jsonl." both open x.jsonl. Both readings are tested.
function nameForms(seg) {
  const colon = seg.indexOf(':');
  return colon < 0 ? [seg] : [seg, trimSegment(seg.slice(0, colon))];
}

// rest: the normalised segments below a projects folder. true when the path may pass the always rule.
function memoryPasses(rest, isDir) {
  if (rest.length <= 1) return isDir; // the projects folder or a project folder, walked through, never a file in them
  if (rest[1] !== MEMORY) return false; // session folders and files directly in a project folder
  if (rest.length === 2) return isDir;
  if (nameForms(rest[2]).some((f) => MEMORY_RESERVED.has(f))) return false;
  if (rest.slice(2).some((seg) => seg.startsWith('.'))) return false;
  return isDir || !nameForms(rest[rest.length - 1]).some((f) => f.endsWith('.jsonl'));
}

// Claude Code's config folder (~/.claude, $CLAUDE_CONFIG_DIR) holds more session data than its projects folder:
// history.jsonl (every prompt typed), plans, todos, shell snapshots, file history (copies of edited files), debug logs,
// settings and credentials. As in the projects folder, what users write as docs is allowed rather than the session
// data denied piece by piece: Markdown files directly in it (CLAUDE.md) and its skills, agents, commands, rules and
// output-styles folders. The projects folder keeps its own rule (memoryPasses). A config folder that is the home
// folder itself (CLAUDE_CONFIG_DIR=~) cannot be held to that: there only the known session data is denied.
const CONFIG_ALLOWED = new Set(['skills', 'agents', 'commands', 'rules', 'output-styles']);
const CONFIG_SESSION = new Set(['history.jsonl', 'plans', 'todos', 'shell-snapshots', 'file-history', 'session-env',
  'debug', 'statsig', 'ide', 'paste-cache', 'image-cache', 'telemetry', 'logs', '.credentials.json', 'settings.json',
  'settings.local.json', '.claude.json']);

// rest: the normalised segments below a config folder. true when the path may pass the always rule.
function configPasses(rest, isDir, isHome) {
  if (!rest.length) return isDir;
  const forms = nameForms(rest[0]);
  if (isHome) return !forms.some((f) => CONFIG_SESSION.has(f));
  if (rest.length === 1 && !isDir) return !rest[0].startsWith('.') && forms.every((f) => f.endsWith('.md'));
  return CONFIG_ALLOWED.has(rest[0]);
}

// ---- Claude Code's projects folders ----

// Claude Code's config dir is $CLAUDE_CONFIG_DIR when that is set, else ~/.claude (checked in 2.1.334); its projects
// folder holds the session data. A process outside Claude Code (a scheduled run, a shell) may not have the variable,
// so the SessionStart hook, which runs in Claude Code's environment, records the folder in this file under XCUE_HOME,
// and every deny checker keeps the recorded folders out too.
const PROJECTS_FILE = 'claude-projects.json';
// A few config dirs at most in practice; the cap only bounds a file nobody edits.
const MAX_RECORDED = 32;

function projectsFile(xcueHome) {
  return path.join(xcueHome, PROJECTS_FILE);
}

function expandHome(p) {
  const home = os.homedir();
  return p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(2)) : p;
}

// The projects folders this process's environment names: $CLAUDE_CONFIG_DIR/projects (when set) first, as it is the
// one Claude Code uses then, and ~/.claude/projects.
function envProjects() {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR;
  return [
    claudeDir && path.join(absPath(expandHome(claudeDir)), 'projects'),
    path.join(os.homedir(), '.claude', 'projects'),
  ].filter(Boolean);
}

// The projects folder Claude Code itself uses in this environment ($CLAUDE_CONFIG_DIR, else ~/.claude).
function claudeProjects() {
  return envProjects()[0];
}

// The folders the hooks recorded, as absolute paths; [] when there is no record or it cannot be read.
function recordedProjects(xcueHome) {
  if (!xcueHome) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(projectsFile(xcueHome), 'utf8'));
  } catch {
    return [];
  }
  const list = raw && Array.isArray(raw.folders) ? raw.folders : [];
  return list.filter((f) => typeof f === 'string' && f && (path.isAbsolute(f) || path.win32.isAbsolute(f)))
    .slice(0, MAX_RECORDED);
}

function uniqueFolders(list) {
  const seenN = new Set();
  const out = [];
  for (const f of list) {
    const n = normPath(f);
    if (seenN.has(n)) continue;
    seenN.add(n);
    out.push(f);
  }
  return out;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Adds folders to the record. Writes only when one is new (most session starts only read the small file), with a
// temp file and a rename, retried while Windows reports the file in use. Returns true when it wrote.
function recordProjects(xcueHome, folders) {
  const have = recordedProjects(xcueHome);
  const known = new Set(have.map(normPath));
  const add = uniqueFolders(folders.filter((f) => typeof f === 'string' && f)).filter((f) => !known.has(normPath(f)));
  if (!add.length) return false;
  const file = projectsFile(xcueHome);
  // The newest folders are kept when the cap is reached.
  const body = JSON.stringify({ v: 1, folders: [...have, ...add].slice(-MAX_RECORDED) }, null, 2) + '\n';
  fs.mkdirSync(xcueHome, { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    fs.writeFileSync(tmp, body);
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, file);
        break;
      } catch (e) {
        if (i >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
        sleepMs(25);
      }
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  return true;
}

// ---- Claude Code folders by their shape (0.1.4) ----
// A config folder no hooked session ever recorded (a second CLAUDE_CONFIG_DIR, a copy on another drive) is known by
// what is in it: history.jsonl beside a projects folder, or a projects folder whose project folders hold a transcript
// (<uuid>.jsonl) beside its session folder (<uuid>). A project folder is known the same way from inside it, when a walk
// starts below the config folder. The walk tells the checker each folder it lists (learn), before it checks what is
// in it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEEK_PROJECTS = 16;

// true when the names of one folder's entries show a Claude Code project folder.
function projectShape(entries) {
  const dirs = new Set();
  const transcripts = [];
  for (const e of entries) {
    const name = String(e.name);
    if (e.isDirectory()) dirs.add(name.toLowerCase());
    else if (name.toLowerCase().endsWith('.jsonl') && UUID.test(name.slice(0, -6))) transcripts.push(name.slice(0, -6));
  }
  return transcripts.some((u) => dirs.has(u.toLowerCase()));
}

function listQuiet(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// 'config', 'project' or null for a folder and its entries. Only a folder with a projects folder in it costs more
// than a look at its own entries: up to PEEK_PROJECTS of the project folders in it are listed.
function claudeShape(dir, entries) {
  const projectsDir = entries.find((e) => e.isDirectory() && String(e.name).toLowerCase() === 'projects');
  if (projectsDir) {
    if (entries.some((e) => !e.isDirectory() && String(e.name).toLowerCase() === 'history.jsonl')) return 'config';
    const sub = path.join(dir, String(projectsDir.name));
    const folders = listQuiet(sub).filter((e) => e.isDirectory()).slice(0, PEEK_PROJECTS);
    if (folders.some((f) => projectShape(listQuiet(path.join(sub, String(f.name)))))) return 'config';
  }
  return projectShape(entries) ? 'project' : null;
}

// The projects folders every deny checker keeps out: this environment's and the recorded ones.
function projectsFolders(cfg) {
  return uniqueFolders([...envProjects(), ...recordedProjects(cfg && cfg.xcueHome)]);
}

// Build the deny checker. opts.always: extra absolute paths that are always denied.
function makeDeny(cfg, opts = {}) {
  const d = (cfg && cfg.deny) || {};
  const useDefaults = d.useDefaults !== false;
  const list = (key) => [...(useDefaults ? DEFAULT_DENY[key] : []), ...(d[key] || [])].map((g) => String(g).toLowerCase());
  const nameAny = list('nameAny');
  const dirNames = list('dirNames');
  const fileNames = list('fileNames');
  const prefixes = (d.prefixes || []).map((p) => segs(absPath(expandHome(p))));
  const allow = (d.allow || []).map((p) => segs(absPath(expandHome(p))));
  // Both projects folders of this environment, and those the hooks recorded from Claude Code's (see recordProjects).
  const projectsList = projectsFolders(cfg);
  const projects = projectsList.flatMap(spellings);
  // The config folders that hold them; projects folders were named <config>/projects (envProjects, recordProjects).
  const homeN = normPath(os.homedir());
  const configs = uniqueFolders(projectsList.map((p) => path.dirname(absPath(p))))
    .flatMap(spellings).map((c) => ({ ...c, home: c.n === homeN }));
  const always = [
    cfg && cfg.xcueHome,
    cfg && cfg.indexDir,
    ...(opts.always || []),
  ].filter(Boolean).flatMap(spellings);

  // {path, projects}: the always-denied path that denies abs (as configured) and whether it is a projects folder; null
  // when no always rule denies it.
  function alwaysOf(absN, isDir) {
    for (const a of always) if (plainUnder(absN, a.n)) return { path: a.show, projects: false };
    for (const c of configs) {
      if (!plainUnder(absN, c.n)) continue;
      const rest = absN === c.n ? [] : absN.slice(c.n.length).split('/').filter((x) => x !== '');
      // The projects folder below it is decided by the projects rule.
      if (rest[0] === 'projects') continue;
      if (!configPasses(rest, isDir, c.home)) return { path: c.show, projects: false, config: true };
    }
    for (const r of projects) {
      if (!plainUnder(absN, r.n)) continue;
      const rest = absN === r.n ? [] : absN.slice(r.n.length).split('/').filter((x) => x !== '');
      if (!memoryPasses(rest, isDir)) return { path: r.show, projects: true };
    }
    return null;
  }

  // Returns null when allowed, else the name of the rule that denied it.
  // abs: absolute path. rel: path below the source root ("" for the root itself). isDir: folder or file.
  function check(abs, rel, isDir) {
    // A name with a control, bidi or zero-width character could reach the session as more than a path (a newline in a
    // git tree name ends the pointer line), so it is never indexed.
    if (UNSAFE.test(rel) || UNSAFE.test(abs)) return 'unsafeName';
    const absN = normPath(abs);
    if (alwaysOf(absN, isDir)) return 'always';
    const relSegs = rel ? segs(rel) : [];
    for (const s of relSegs) for (const g of nameAny) if (globMatch(g, s)) return 'nameAny';
    const folders = isDir ? relSegs : relSegs.slice(0, -1);
    for (const s of folders) for (const g of dirNames) if (globMatch(g, s)) return 'dirNames';
    if (!isDir && relSegs.length) {
      const f = relSegs[relSegs.length - 1];
      for (const g of fileNames) if (globMatch(g, f)) return 'fileNames';
    }
    if (prefixes.length) {
      const ps = absN.split('/').filter((s) => s !== '');
      if (prefixes.some((p) => prefixMatches(p, ps)) && !allow.some((a) => prefixMatches(a, ps))) {
        // A folder on the way to an allowed path is entered; its other contents stay denied.
        if (!(isDir && allow.some((a) => a.length > ps.length && ps.every((s, i) => globMatch(a[i], s))))) return 'prefixes';
      }
    }
    return null;
  }

  // For doctor: {path, projects} when an always rule denies a source root or file, else null.
  function alwaysDenied(abs, isDir) {
    return alwaysOf(normPath(abs), isDir);
  }

  // For doctor: every projects folder that a walk from abs passes through, reading only its memory folders, as
  // [{path, inside}] (inside: abs is the projects folder or a project folder in it; else abs is a folder above it);
  // null when there is none. A source can hold two, such as ~/.claude/projects and $CLAUDE_CONFIG_DIR/projects.
  function projectsLevel(abs) {
    const absN = normPath(abs);
    const out = [];
    for (const r of projects) {
      if (out.some((o) => o.path === r.show)) continue;
      if (plainUnder(absN, r.n) && !absN.slice(r.n.length + 1).includes('/')) out.push({ path: r.show, inside: true });
      else if (plainUnder(r.n, absN)) out.push({ path: r.show, inside: false });
    }
    return out.length ? out : null;
  }

  // A folder the walk lists: when its entries show a Claude Code config folder, the config and projects rules hold
  // for it from now on, and its projects folder is returned by learned() so the indexer records it (recordProjects)
  // for the hooks and later passes; a project folder makes its parent a projects folder for this checker. true when
  // the folder was new.
  const learnt = [];
  function learn(dir, entries) {
    if (!dir || !Array.isArray(entries) || !entries.length) return false;
    const shape = claudeShape(dir, entries);
    if (!shape) return false;
    const projectsDir = shape === 'config'
      ? path.join(dir, String(entries.find((e) => e.isDirectory() && String(e.name).toLowerCase() === 'projects').name))
      : path.dirname(dir);
    const n = normPath(absPath(projectsDir));
    if (projects.some((r) => r.n === n)) return false;
    projects.push(...spellings(projectsDir));
    if (shape === 'config') {
      configs.push(...spellings(dir).map((c) => ({ ...c, home: c.n === homeN })));
      learnt.push(absPath(projectsDir));
    }
    return true;
  }

  return { check, alwaysDenied, projectsLevel, nameAny, dirNames, fileNames, learn, learned: () => learnt.slice() };
}

module.exports = {
  DEFAULT_DENY, PROJECTS_FILE, normPath, globRegex, globMatch, matchRel, makeDeny, realSpelling, envProjects,
  claudeProjects, recordedProjects, recordProjects, claudeShape,
};
