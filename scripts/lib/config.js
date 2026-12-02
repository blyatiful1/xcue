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
    typo: false, ab: false,
  },
  compact: { changedSinceRead: true, maxPaths: 5, skillCut: true, skillCutChars: 20000 },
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

// Normalise a raw config object. Returns { ...cfg, errors: [] }; errors are reported by doctor.
function normalize(raw, home) {
  const errors = [];
  const cfg = merge(DEFAULTS, raw || {});
  cfg.xcueHome = home || xcueHome();
  cfg.indexDir = resolvePath(cfg.indexDir || DEFAULTS.indexDir);
  cfg.scopes = arr(cfg.scopes).map(resolvePath);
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
    if (kind === 'dir') {
      if (!s.root) { errors.push(`source "${name}": dir source needs "root"`); continue; }
      src.root = resolvePath(s.root);
      src.recursive = s.recursive === true;
      src.include = arr(s.include).length ? arr(s.include) : cfg.include;
      src.includeDirs = arr(s.includeDirs);
      src.headers = arr(s.headers);
      src.sourceByName = isPlainObject(s.sourceByName) ? s.sourceByName : {};
    } else if (kind === 'file') {
      if (!s.path) { errors.push(`source "${name}": file source needs "path"`); continue; }
      src.path = resolvePath(s.path);
    } else if (kind === 'git') {
      if (!s.repo) { errors.push(`source "${name}": git source needs "repo"`); continue; }
      src.repo = resolvePath(s.repo);
      src.ref = typeof s.ref === 'string' && s.ref ? s.ref : 'HEAD';
      src.include = arr(s.include).length ? arr(s.include) : cfg.include;
      src.headers = arr(s.headers);
    } else {
      errors.push(`source "${name}": unknown kind "${kind}"`);
      continue;
    }
    sources.push(src);
  }
  cfg.sources = sources;
  for (const key of ['allow', 'nameAny', 'dirNames', 'fileNames', 'prefixes']) cfg.deny[key] = arr(cfg.deny[key]);
  cfg.deny.allow = cfg.deny.allow.map(resolvePath);
  cfg.deny.prefixes = cfg.deny.prefixes.map(expandHome);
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
  for (const r of cfg.records) {
    if (r.type !== 'log' && r.type !== 'list') errors.push(`records: unknown type "${r.type}"`);
    for (const key of ['entry', 'stamp']) {
      if (r[key] === undefined) continue;
      try { new RegExp(r[key]); } catch (e) { errors.push(`records ${key}: ${e.message}`); }
    }
  }
  cfg.errors = errors;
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
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function inScope(cfg, cwd) {
  if (!cfg || !cwd) return false;
  return cfg.scopes.some((s) => isUnder(cwd, s));
}

function writeTemplate(force) {
  const file = configPath();
  if (fs.existsSync(file) && !force) return { file, written: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(TEMPLATE, null, 2) + '\n');
  return { file, written: true };
}

module.exports = {
  DEFAULTS, TEMPLATE, load, normalize, xcueHome, configPath, expandHome, resolvePath,
  isUnder, inScope, writeTemplate, homeDir,
};
