'use strict';
// File sources (section 5.2): walk dir and file sources with the deny rules, without following links.

const fs = require('fs');
const path = require('path');
const { matchRel } = require('./deny');
const { isUnder } = require('./config');

const DEFAULT_LIMITS = { maxFilesPerSource: 200000, maxDepth: 32 };

function limitsOf(cfg) {
  const l = (cfg && cfg.limits) || {};
  return {
    maxFilesPerSource: Number.isFinite(l.maxFilesPerSource) ? l.maxFilesPerSource : DEFAULT_LIMITS.maxFilesPerSource,
    maxDepth: Number.isFinite(l.maxDepth) ? l.maxDepth : DEFAULT_LIMITS.maxDepth,
  };
}

function initStats(stats) {
  const s = stats || {};
  if (!s.denied) s.denied = {};
  if (!s.bounds) s.bounds = [];
  if (!s.files) s.files = {};
  return s;
}

function countDenied(stats, rule) {
  stats.denied[rule] = (stats.denied[rule] || 0) + 1;
}

function anyMatch(globs, rel) {
  return Array.isArray(globs) && globs.some((g) => matchRel(g, rel));
}

// null when the file is not part of the source, else whether only a headers glob took it.
function headerFlag(src, rel) {
  if (anyMatch(src.include, rel)) return false;
  if (anyMatch(src.headers, rel)) return true;
  return null;
}

function effectiveSource(src, rel) {
  const map = src.sourceByName;
  if (map && typeof map === 'object') {
    for (const [glob, name] of Object.entries(map)) {
      if (typeof name === 'string' && name && matchRel(glob, rel)) return name;
    }
  }
  return src.name;
}

function enterable(src, name, depth) {
  if (!src.recursive) return false;
  if (depth === 0 && Array.isArray(src.includeDirs) && src.includeDirs.length) {
    return src.includeDirs.some((g) => matchRel(g, name));
  }
  return true;
}

function pathKey(abs) {
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function lstatQuiet(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function dirEntryOf(src, abs, rel, isHeader, st) {
  return {
    source: effectiveSource(src, rel), sourceName: src.name, kind: 'file', abs, rel, root: src.root, isHeader,
    size: st.size, mtimeMs: st.mtimeMs,
  };
}

function fileEntryOf(src, st) {
  return {
    source: src.name, sourceName: src.name, kind: 'file', abs: src.path, rel: path.basename(src.path),
    root: path.dirname(src.path), isHeader: false, size: st.size, mtimeMs: st.mtimeMs,
  };
}

// A configured root or file that is itself a link is not followed either; it is counted as denied by 'symlink'
// so doctor shows it.
function walkDir(src, limits, deny, stats, out, seen) {
  const rootSt = lstatQuiet(src.root);
  if (!rootSt) return 0;
  if (rootSt.isSymbolicLink()) { countDenied(stats, 'symlink'); return 0; }
  if (!rootSt.isDirectory()) return 0;
  const rootRule = deny.check(src.root, '', true);
  if (rootRule) { countDenied(stats, rootRule); return 0; }

  let filesSeen = 0;
  let taken = 0;
  let depthRecorded = false;
  const stack = [{ abs: src.root, rel: '', depth: 0 }];
  while (stack.length) {
    const dir = stack.pop();
    let dirents;
    try {
      dirents = fs.readdirSync(dir.abs, { withFileTypes: true });
    } catch (e) {
      // A folder that cannot be read (EACCES, EPERM, EBUSY, EIO on a share) leaves the walk incomplete: it is recorded
      // like a bound, so it is logged, shows in doctor, and the pass keeps the source's docs. One that is gone is not.
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
        stats.bounds.push({ source: src.name, kind: 'unreadable', at: dir.rel || '.', code: e.code || 'error' });
      }
      continue;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs = [];
    for (const d of dirents) {
      const abs = path.join(dir.abs, d.name);
      const rel = dir.rel ? dir.rel + '/' + d.name : d.name;
      let isDir = d.isDirectory();
      let isFile = d.isFile();
      if (d.isSymbolicLink()) {
        // On Windows readdir calls every reparse point a link, OneDrive placeholders and deduplicated files included;
        // lstat calls only symlinks and junctions links, and the rest ordinary files and folders, as resolveFile does.
        const st = lstatQuiet(abs);
        if (!st || st.isSymbolicLink()) continue;
        isDir = st.isDirectory();
        isFile = st.isFile();
      }
      if (isDir) {
        if (!enterable(src, d.name, dir.depth)) continue;
        const rule = deny.check(abs, rel, true);
        if (rule) { countDenied(stats, rule); continue; }
        if (dir.depth + 1 > limits.maxDepth) {
          if (!depthRecorded) stats.bounds.push({ source: src.name, kind: 'depth', at: rel });
          depthRecorded = true;
          continue;
        }
        subdirs.push({ abs, rel, depth: dir.depth + 1 });
        continue;
      }
      if (!isFile) continue;
      // The bound counts every file the walk meets, not only the ones it takes: it limits the walk's cost.
      if (++filesSeen > limits.maxFilesPerSource) {
        stats.bounds.push({ source: src.name, kind: 'files', at: rel });
        return taken;
      }
      const isHeader = headerFlag(src, rel);
      if (isHeader === null) continue;
      const rule = deny.check(abs, rel, false);
      if (rule) { countDenied(stats, rule); continue; }
      const st = lstatQuiet(abs);
      if (!st || !st.isFile()) continue;
      const key = pathKey(abs);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(dirEntryOf(src, abs, rel, isHeader, st));
      taken++;
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]);
  }
  return taken;
}

function walkFile(src, deny, stats, out, seen) {
  const st = lstatQuiet(src.path);
  if (!st) return 0;
  if (st.isSymbolicLink()) { countDenied(stats, 'symlink'); return 0; }
  if (!st.isFile()) return 0;
  const rule = deny.check(src.path, path.basename(src.path), false);
  if (rule) { countDenied(stats, rule); return 0; }
  const key = pathKey(src.path);
  if (seen.has(key)) return 0;
  seen.add(key);
  out.push(fileEntryOf(src, st));
  return 1;
}

// Entries of every dir and file source, in config order. A file reachable from two sources belongs to the first.
function walkSources(cfg, deny, stats) {
  const s = initStats(stats);
  const limits = limitsOf(cfg);
  const out = [];
  const seen = new Set();
  for (const src of cfg.sources || []) {
    let n;
    if (src.kind === 'dir') n = walkDir(src, limits, deny, s, out, seen);
    else if (src.kind === 'file') n = walkFile(src, deny, s, out, seen);
    else continue;
    s.files[src.name] = (s.files[src.name] || 0) + n;
  }
  return out;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// The walk's decision for one file of a dir source, without walking: same recursion, includeDirs, depth, include
// and deny rules, and no link on the way from the root.
function resolveInDir(src, file, limits, deny) {
  const parts = path.relative(src.root, file).split(path.sep);
  const rel = parts.join('/');
  const folders = parts.length - 1;
  if (folders > 0 && !enterable(src, parts[0], 0)) return null;
  if (folders > limits.maxDepth) return null;
  const isHeader = headerFlag(src, rel);
  if (isHeader === null) return null;
  let st = lstatQuiet(src.root);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  if (deny.check(src.root, '', true)) return null;
  let dirAbs = src.root;
  for (let i = 0; i < folders; i++) {
    dirAbs = path.join(dirAbs, parts[i]);
    st = lstatQuiet(dirAbs);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    if (deny.check(dirAbs, parts.slice(0, i + 1).join('/'), true)) return null;
  }
  if (deny.check(file, rel, false)) return null;
  st = lstatQuiet(file);
  if (!st || !st.isFile()) return null;
  // The walk's spelling, the configured root and the names on disk, so the doc is found under the path the walk
  // stored: on Windows a caller may write C:\Users\... for a root configured as c:/users/... .
  const names = process.platform === 'win32' ? diskNames(file, parts) : parts;
  return dirEntryOf(src, path.join(src.root, ...names), names.join('/'), isHeader, st);
}

// The on-disk names of the last parts of a path whose folders below the root are no links: the tail of its real path.
// The caller's names when that cannot be told (an 8.3 short name, an error).
function diskNames(file, parts) {
  try {
    const names = fs.realpathSync.native(file).split(/[\\/]+/).slice(-parts.length);
    const same = names.length === parts.length && names.every((n, i) => n.toLowerCase() === parts[i].toLowerCase());
    if (same) return names;
  } catch {
    // keep the caller's names
  }
  return parts;
}

// The entry for one absolute path (post-edit, the pending drain, query-time refresh), or null when it belongs to no
// dir or file source, is denied, or is not a regular file (a missing file included).
function resolveFile(cfg, abs, deny) {
  if (!abs || typeof abs !== 'string') return null;
  const file = path.resolve(abs);
  const limits = limitsOf(cfg);
  for (const src of cfg.sources || []) {
    if (src.kind === 'file') {
      if (!samePath(file, path.resolve(src.path))) continue;
      const st = lstatQuiet(src.path);
      if (!st || !st.isFile()) return null;
      if (deny.check(src.path, path.basename(src.path), false)) return null;
      return fileEntryOf(src, st);
    }
    if (src.kind !== 'dir') continue;
    if (!isUnder(file, src.root) || samePath(file, path.resolve(src.root))) continue;
    const e = resolveInDir(src, file, limits, deny);
    if (e) return e;
  }
  return null;
}

// One line for a stats.bounds entry, as the log, index and doctor show it.
function boundText(b) {
  if (b && b.kind === 'unreadable') return `source "${b.source}" could not read ${b.at} (${b.code || 'error'})`;
  return `source "${b.source}" stopped at the ${b.kind} limit (${b.at})`;
}

module.exports = { walkSources, resolveFile, effectiveSource, headerFlag, boundText };
