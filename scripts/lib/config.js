'use strict';
// Config: <XCUE_HOME>/config.json, merged over defaults, with "~" expanded in every path (section 5.1).

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULTS = {
  indexDir: '~/.xcue/index',
  scopes: [],
  sources: [],
  include: ['*.md'],
  chunk: { chars: 1500, overlap: 200, minChars: 300 },
  deny: { useDefaults: true, allow: [], nameAny: [], dirNames: [], fileNames: [], prefixes: [] },
  secrets: { extra: [] },
  mask: { email: true, phone: false },
  records: [],
  dates: { fromBody: [] },
  limits: { maxFilesPerSource: 200000, maxDepth: 32 },
  hook: {
    k: 3, maxChars: 500, epochCapChars: 3000, budget: 300000, rareDf: 0.01,
    maxPromptChars: 4000, notifications: 'off', skipTags: ['task-notification'],
    typo: false, ab: false, rarePair: false,
  },
  compact: { changedSinceRead: true, maxPaths: 5, skillCut: true, skillCutChars: 20000, maxSkillCuts: 5 },
};

const TEMPLATE = {
  indexDir: '~/.xcue/index',
  scopes: ['~/work/project-a'],
  sources: [
    { name: 'notes', kind: 'dir', root: '~/notes', recursive: true },
    { name: 'claude-md', kind: 'file', path: '~/.claude/CLAUDE.md' },
    { name: 'tools', kind: 'dir', root: '~/work/tools', headers: ['*.ps1', '*.py', '*.sh', '*.js'] },
    { name: 'app', kind: 'git', repo: '~/repos/app', ref: 'main' },
  ],
  include: DEFAULTS.include,
  chunk: DEFAULTS.chunk,
  deny: DEFAULTS.deny,
  secrets: DEFAULTS.secrets,
  mask: DEFAULTS.mask,
  records: [],
  dates: DEFAULTS.dates,
  limits: DEFAULTS.limits,
  hook: DEFAULTS.hook,
  compact: DEFAULTS.compact,
};

function homeDir() {
  return os.homedir();
}

function expandHome(p) {
  if (typeof p !== 'string' || p === '') return p;
  if (p === '~') return homeDir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir(), p.slice(2));
  return p;
}

// A drive-letter or UNC path is absolute on every platform, so a Windows config normalises the same anywhere.
function resolvePath(p) {
  const e = expandHome(p);
  if (/^[A-Za-z]:[\\/]/.test(e) || /^\\\\[^\\]/.test(e)) return path.win32.resolve(e);
  return path.resolve(e);
}

function xcueHome() {
  return process.env.XCUE_HOME ? resolvePath(process.env.XCUE_HOME) : path.join(homeDir(), '.xcue');
}

function configPath() {
  return path.join(xcueHome(), 'config.json');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function merge(defaults, value) {
  if (!isPlainObject(defaults)) return value === undefined ? defaults : value;
  const out = {};
  const src = isPlainObject(value) ? value : {};
  for (const k of Object.keys(defaults)) out[k] = merge(defaults[k], src[k]);
  for (const k of Object.keys(src)) if (!(k in out)) out[k] = src[k];
  return out;
}

function arr(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x !== '') : [];
}

// A drive-letter or UNC path counts as absolute on every platform, as in resolvePath.
function isAbsolute(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p) || path.isAbsolute(p);
}

// A configured path, "~" expanded and resolved, or null when it is not a string or not absolute: a relative path would
// resolve against the folder each hook or command happens to run in, and name another folder every time.
function absolutePath(v) {
  if (typeof v !== 'string' || v === '') return null;
  const e = expandHome(v);
  return isAbsolute(e) ? resolvePath(e) : null;
}

const NOT_ABSOLUTE = 'must be an absolute path or start with ~';

function absolutePaths(list, key, errors) {
  const out = [];
  for (const p of arr(list)) {
    const a = absolutePath(p);
    if (a) out.push(a);
    else errors.push(`${key}: "${p}" ${NOT_ABSOLUTE}`);
  }
  return out;
}

// Typed options other than hook numbers, chunk sizes and paths: a value of the wrong type is an error and the default
// is used, so a typo neither stops xcue nor changes what it does in silence.
const BOOLEANS = [['deny', 'useDefaults'], ['mask', 'email'], ['mask', 'phone'], ['hook', 'typo'], ['hook', 'ab'],
  ['hook', 'rarePair'], ['compact', 'changedSinceRead'], ['compact', 'skillCut']];
const WHOLE = [['limits', 'maxFilesPerSource', 1], ['limits', 'maxDepth', 0], ['compact', 'maxPaths', 0],
  ['compact', 'maxSkillCuts', 0]];

function checkTypes(cfg, errors) {
  for (const [sec, k] of BOOLEANS) {
    if (typeof cfg[sec][k] === 'boolean') continue;
    errors.push(`${sec}.${k} must be true or false`);
    cfg[sec][k] = DEFAULTS[sec][k];
  }
  for (const [sec, k, min] of WHOLE) {
    if (Number.isInteger(cfg[sec][k]) && cfg[sec][k] >= min) continue;
    errors.push(`${sec}.${k} must be a ${min ? 'positive' : 'non-negative'} whole number`);
    cfg[sec][k] = DEFAULTS[sec][k];
  }
  if (!(typeof cfg.compact.skillCutChars === 'number' && cfg.compact.skillCutChars >= 0)) {
    errors.push('compact.skillCutChars must be a non-negative number');
    cfg.compact.skillCutChars = DEFAULTS.compact.skillCutChars;
  }
  if (cfg.hook.notifications !== 'off' && cfg.hook.notifications !== 'on') {
    errors.push('hook.notifications must be "off" or "on"');
    cfg.hook.notifications = DEFAULTS.hook.notifications;
  }
}

// The folders Claude Code keeps its own data in: ~/.claude and $CLAUDE_CONFIG_DIR when set. Each with its real
// spelling too, so a folder reached through a link counts.
function claudeConfigDirs() {
  const { normPath, realSpelling } = require('./deny');
  const env = process.env.CLAUDE_CONFIG_DIR;
  const dirs = [path.join(homeDir(), '.claude')];
  if (typeof env === 'string' && env.trim()) {
    const e = expandHome(env.trim());
    dirs.push(isAbsolute(e) ? resolvePath(e) : path.resolve(e));
  }
  const out = new Map();
  for (const d of dirs) {
    out.set(normPath(d), d);
    const real = path.isAbsolute(d) ? realSpelling(d) : null;
    if (real && !out.has(normPath(real))) out.set(normPath(real), d);
  }
  return out;
}

// The Claude config folder dir is in or equal to, or null. xcue writes its index there and a pass removes old session
// files from <indexDir>/sessions; Claude Code has a sessions folder of its own in its config folder, so an index
// there is refused. Letter case is ignored on every platform, as deny rules do.
function insideClaudeConfig(dir) {
  const { normPath, realSpelling } = require('./deny');
  // A Windows path on another platform has no real spelling to look up.
  const real = path.isAbsolute(dir) ? realSpelling(dir) : null;
  const mine = [normPath(dir), ...(real ? [normPath(real)] : [])];
  for (const [n, show] of claudeConfigDirs()) {
    const below = n.endsWith('/') ? n : n + '/';
    if (mine.some((m) => m === n || m.startsWith(below))) return show;
  }
  return null;
}

// Normalise a raw config object. Returns { ...cfg, errors: [], warnings: [] }; doctor reports both, and only errors
// fail it. A warning is a setting that has no effect.
function normalize(raw, home) {
  const errors = [];
  const warnings = [];
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) errors.push('the config must be a JSON object');
  const input = isPlainObject(raw) ? raw : {};
  // A section of the wrong type is replaced by its default.
  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (input[k] === undefined || input[k] === null) continue;
    if (Array.isArray(v) && !Array.isArray(input[k])) errors.push(`${k} must be a list`);
    else if (isPlainObject(v) && !isPlainObject(input[k])) errors.push(`${k} must be an object`);
  }
  const cfg = merge(DEFAULTS, input);
  cfg.xcueHome = home || xcueHome();
  let indexDir = cfg.indexDir ? absolutePath(cfg.indexDir) : null;
  if (cfg.indexDir && !indexDir) errors.push(`indexDir ${NOT_ABSOLUTE}`);
  // Only a folder the config names is checked: the default is xcue's own.
  const claudeDir = indexDir && isPlainObject(raw) && raw.indexDir !== undefined ? insideClaudeConfig(indexDir) : null;
  if (claudeDir) {
    // The fallback is under this config's own XCUE_HOME, not the shared ~/.xcue/index: two homes with such a config
    // would otherwise share one index and delete each other's docs, and ~ may be on a drive the user moved away from.
    // An XCUE_HOME inside Claude Code's config folder has no such fallback: ~/.xcue/index is used then, when it is
    // outside, and the message says where the index went either way.
    const own = path.join(cfg.xcueHome, 'index');
    const shared = resolvePath(DEFAULTS.indexDir);
    const ownInside = insideClaudeConfig(own);
    indexDir = ownInside && !insideClaudeConfig(shared) ? shared : own;
    const where = insideClaudeConfig(indexDir)
      ? `xcue found no folder outside it to fall back to (XCUE_HOME ${cfg.xcueHome} is inside it too), so ${indexDir} `
        + 'is used, inside it'
      : `xcue keeps its index out of that folder, so ${indexDir} is used`
        + (ownInside ? ` (XCUE_HOME ${cfg.xcueHome} is inside it too)` : '');
    errors.push(`indexDir "${absolutePath(cfg.indexDir)}" is inside Claude Code's config folder ${claudeDir}; ${where}. `
      + 'Name a folder elsewhere');
  }
  cfg.indexDir = indexDir || resolvePath(DEFAULTS.indexDir);
  cfg.scopes = absolutePaths(cfg.scopes, 'scopes', errors);
  cfg.include = arr(cfg.include);
  if (cfg.include.length === 0) cfg.include = ['*.md'];
  const names = new Set();
  const sources = [];
  for (const [i, s] of (Array.isArray(cfg.sources) ? cfg.sources : []).entries()) {
    if (!isPlainObject(s)) { errors.push(`sources[${i}] is not an object`); continue; }
    const name = typeof s.name === 'string' && s.name ? s.name : `source${i + 1}`;
    if (names.has(name)) errors.push(`sources[${i}]: duplicate name "${name}"`);
    names.add(name);
    const kind = s.kind || (s.repo ? 'git' : s.path ? 'file' : 'dir');
    const src = { ...s, name, kind };
    const where = kind === 'dir' ? 'root' : kind === 'file' ? 'path' : kind === 'git' ? 'repo' : null;
    if (where) {
      if (!s[where]) { errors.push(`source "${name}": ${kind} source needs "${where}"`); continue; }
      src[where] = absolutePath(s[where]);
      if (!src[where]) { errors.push(`source "${name}": "${where}" ${NOT_ABSOLUTE}`); continue; }
    }
    if (kind === 'dir') {
      src.recursive = s.recursive === true;
      src.include = arr(s.include).length ? arr(s.include) : cfg.include;
      src.includeDirs = arr(s.includeDirs);
      src.headers = arr(s.headers);
      src.sourceByName = isPlainObject(s.sourceByName) ? s.sourceByName : {};
      if (src.includeDirs.length && !src.recursive) {
        warnings.push(`source "${name}": includeDirs has no effect without "recursive": true`);
      }
    } else if (kind === 'git') {
      src.ref = typeof s.ref === 'string' && s.ref ? s.ref : 'HEAD';
      src.include = arr(s.include).length ? arr(s.include) : cfg.include;
      src.headers = arr(s.headers);
      if (arr(s.includeDirs).length) {
        warnings.push(`source "${name}": includeDirs has no effect on a git source; use include globs such as `
          + '"docs/**/*.md"');
      }
    } else if (kind !== 'file') {
      errors.push(`source "${name}": unknown kind "${kind}"`);
      continue;
    }
    sources.push(src);
  }
  cfg.sources = sources;
  for (const key of ['allow', 'nameAny', 'dirNames', 'fileNames', 'prefixes']) cfg.deny[key] = arr(cfg.deny[key]);
  cfg.deny.allow = absolutePaths(cfg.deny.allow, 'deny.allow', errors);
  const prefixes = [];
  for (const p of cfg.deny.prefixes) {
    const e = expandHome(p);
    if (isAbsolute(e)) prefixes.push(e);
    else errors.push(`deny.prefixes: "${p}" ${NOT_ABSOLUTE}`);
  }
  cfg.deny.prefixes = prefixes;
  cfg.secrets.extra = arr(cfg.secrets.extra);
  cfg.dates.fromBody = arr(cfg.dates.fromBody);
  cfg.records = Array.isArray(cfg.records) ? cfg.records.filter(isPlainObject) : [];
  cfg.hook.skipTags = arr(cfg.hook.skipTags);
  for (const [k, v] of Object.entries(DEFAULTS.hook)) {
    if (typeof v === 'number' && !(typeof cfg.hook[k] === 'number' && cfg.hook[k] >= 0)) {
      errors.push(`hook.${k} must be a non-negative number`);
      cfg.hook[k] = v;
    }
  }
  for (const [k, v] of Object.entries(DEFAULTS.chunk)) {
    if (!(typeof cfg.chunk[k] === 'number' && cfg.chunk[k] > 0)) { errors.push(`chunk.${k} must be positive`); cfg.chunk[k] = v; }
  }
  checkTypes(cfg, errors);
  for (const r of cfg.records) {
    if (r.type !== 'log' && r.type !== 'list') errors.push(`records: unknown type "${r.type}"`);
    for (const key of ['entry', 'stamp']) {
      if (r[key] === undefined) continue;
      try { new RegExp(r[key]); } catch (e) { errors.push(`records ${key}: ${e.message}`); }
    }
  }
  cfg.errors = errors;
  cfg.warnings = warnings;
  return cfg;
}

// Load the config. Returns null when no config file exists (every hook is then inert).
function load(opts = {}) {
  const file = opts.file || configPath();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const raw = JSON.parse(text.replace(/^﻿/, ''));
  return normalize(raw, opts.home);
}

function isUnder(child, parent) {
  if (!child || !parent) return false;
  let c = path.resolve(child);
  let p = path.resolve(parent);
  if (process.platform === 'win32') { c = c.toLowerCase(); p = p.toLowerCase(); }
  if (c === p) return true;
  const rel = path.relative(p, c);
  // Only a ".." segment leads out: a name such as "..plan.md" is inside.
  const up = rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../');
  return rel !== '' && !up && !path.isAbsolute(rel);
}

function inScope(cfg, cwd) {
  if (!cfg || !cwd) return false;
  return cfg.scopes.some((s) => isUnder(cwd, s));
}

// The template's indexDir. With XCUE_HOME set elsewhere the index goes under it, so two homes do not share one index and
// deleting XCUE_HOME removes the index too. Not when XCUE_HOME is inside Claude Code's config folder, where an index is
// a config error. The default for a config that names no indexDir stays ~/.xcue/index: changing it would leave the
// index of an existing setup behind.
function templateIndexDir() {
  const own = path.join(xcueHome(), 'index');
  return own === resolvePath(TEMPLATE.indexDir) || insideClaudeConfig(own) ? TEMPLATE.indexDir : own;
}

function writeTemplate(force) {
  const file = configPath();
  if (fs.existsSync(file) && !force) return { file, written: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...TEMPLATE, indexDir: templateIndexDir() }, null, 2) + '\n');
  return { file, written: true };
}

module.exports = {
  DEFAULTS, TEMPLATE, load, normalize, xcueHome, configPath, expandHome, resolvePath,
  isUnder, inScope, writeTemplate, homeDir,
};
