'use strict';
// Walk deny rules (section 5.2) and the small glob matcher every path rule uses.

const path = require('path');
const os = require('os');

const DEFAULT_DENY = {
  nameAny: ['*secret*', '*transcript*'],
  dirNames: ['secrets', 'keys', '.git', 'node_modules', 'tmp', 'build', 'archive*', 'backup*'],
  fileNames: ['.env*', '*.pem', '*.key', '*token*', '*credential*', 'rclone.conf', '*.vtt', '*.srt'],
};

// Lower case, "/" as separator, no doubled or trailing slash.
function normPath(p) {
  let s = String(p).replace(/\\/g, '/').toLowerCase();
  s = s.replace(/\/{2,}/g, '/');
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

// Build the deny checker. opts.always: extra absolute paths that are always denied.
function makeDeny(cfg, opts = {}) {
  const d = (cfg && cfg.deny) || {};
  const useDefaults = d.useDefaults !== false;
  const list = (key) => [...(useDefaults ? DEFAULT_DENY[key] : []), ...(d[key] || [])].map((g) => String(g).toLowerCase());
  const nameAny = list('nameAny');
  const dirNames = list('dirNames');
  const fileNames = list('fileNames');
  const home = os.homedir();
  const expand = (p) => (p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(2)) : p);
  const prefixes = (d.prefixes || []).map((p) => segs(absPath(expand(p))));
  const allow = (d.allow || []).map((p) => segs(absPath(expand(p))));
  // Session transcripts and memory notes live in <config dir>/projects, and Claude Code's config dir is
  // CLAUDE_CONFIG_DIR when that is set.
  const claudeDir = process.env.CLAUDE_CONFIG_DIR;
  const always = [
    cfg && cfg.xcueHome,
    cfg && cfg.indexDir,
    path.join(home, '.claude', 'projects'),
    claudeDir && path.join(absPath(expand(claudeDir)), 'projects'),
    ...(opts.always || []),
  ].filter(Boolean).map((p) => normPath(absPath(p)));

  // Returns null when allowed, else the name of the rule that denied it.
  // abs: absolute path. rel: path below the source root ("" for the root itself). isDir: folder or file.
  function check(abs, rel, isDir) {
    const absN = normPath(abs);
    for (const a of always) if (plainUnder(absN, a)) return 'always';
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
  return { check, nameAny, dirNames, fileNames };
}

module.exports = { DEFAULT_DENY, normPath, globRegex, globMatch, matchRel, makeDeny };
