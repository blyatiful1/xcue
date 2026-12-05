'use strict';
// File sources (section 5.2): walk dir and file sources with the deny rules, without following links.

const fs = require('fs');
const path = require('path');
const { matchRel, normPath, realSpelling } = require('./deny');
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

// A file with more than one name (a hard link) is not taken: the deny rules judge a path, and another name of the same
// file may be a transcript, a .env or a key in a denied folder. Neither realpath nor lstat tells which names a file
// has, so every one is skipped and counted as denied by 'hardlink', which doctor shows.
function hardLinked(st) {
  return st.nlink > 1;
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

// The configured path as the file system spells it, when that differs: reached through a link or junction in a parent
// folder, or written with an 8.3 short name. null when it is the same.
function aliasOf(p) {
  const real = realSpelling(p);
  return real && normPath(real) !== normPath(p) ? real : null;
}

// The deny check for paths below root. The rules on absolute paths (always, prefixes) are tested on the real spelling
// too, so a root such as D:\links\home\.claude, where D:\links\home is a junction, cannot reach an always-denied
// folder under another name. Names below the root come from the folder listing and are the same in both.
function checkerFor(deny, root) {
  const alias = aliasOf(root);
  if (!alias) return (abs, rel, isDir) => deny.check(abs, rel, isDir);
  return (abs, rel, isDir) => deny.check(abs, rel, isDir)
    || deny.check(rel ? path.join(alias, ...rel.split('/')) : alias, rel, isDir);
}

// A file source: its own path, and its real spelling with the real file name (an 8.3 name hides the name rules).
function fileDenied(deny, file) {
  const alias = aliasOf(file);
  return deny.check(file, path.basename(file), false) || (alias && deny.check(alias, path.basename(alias), false));
}

// A configured root or file that is itself a link is not followed either; it is counted as denied by 'symlink'
// so doctor shows it.
function walkDir(src, limits, deny, stats, out, seen) {
  const rootSt = lstatQuiet(src.root);
  if (!rootSt) return 0;
  if (rootSt.isSymbolicLink()) { countDenied(stats, 'symlink'); return 0; }
  if (!rootSt.isDirectory()) return 0;
  const check = checkerFor(deny, src.root);
  const rootRule = check(src.root, '', true);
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
    // A Claude Code config or project folder no session recorded is known by its entries, before any is checked.
    if (typeof deny.learn === 'function') deny.learn(dir.abs, dirents);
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
        const rule = check(abs, rel, true);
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
      const rule = check(abs, rel, false);
      if (rule) { countDenied(stats, rule); continue; }
      const st = lstatQuiet(abs);
      if (!st || !st.isFile()) continue;
      if (hardLinked(st)) { countDenied(stats, 'hardlink'); continue; }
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
  const rule = fileDenied(deny, src.path);
  if (rule) { countDenied(stats, rule); return 0; }
  if (hardLinked(st)) { countDenied(stats, 'hardlink'); return 0; }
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
  const check = checkerFor(deny, src.root);
  if (check(src.root, '', true)) return null;
  let dirAbs = src.root;
  for (let i = 0; i < folders; i++) {
    dirAbs = path.join(dirAbs, parts[i]);
    st = lstatQuiet(dirAbs);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    if (check(dirAbs, parts.slice(0, i + 1).join('/'), true)) return null;
  }
  if (check(file, rel, false)) return null;
  st = lstatQuiet(file);
  if (!st || !st.isFile() || hardLinked(st)) return null;
  const real = process.platform === 'win32' ? realTail(file, parts.length) : null;
  if (real && shortNameDenied(check, src.root, parts, real)) return null;
  // The walk's spelling: the configured root and the names on disk, so the doc is found under the path the walk
  // stored. On Windows a caller may write C:\Users\... for a root configured as c:/users/..., or a folder by its 8.3
  // short name (CLAUDE~1 for .claude), which would otherwise give the same file a second doc until the next pass.
  const names = real || parts;
  return dirEntryOf(src, path.join(src.root, ...names), names.join('/'), isHeader, st);
}

// The on-disk names of the last n parts of a path whose folders below the root are no links: the tail of its real
// path, or null on an error.
function realTail(file, n) {
  try {
    const names = fs.realpathSync.native(file).split(/[\\/]+/).slice(-n);
    return names.length === n ? names : null;
  } catch {
    return null;
  }
}

// On Windows a caller (an Edit's file_path, a pending line) may write a folder or file by its 8.3 short name, such as
// PROJEC~1 for projects or SECRET~1 for secrets, which no rule matches. When the names on disk differ by more than
// letter case, they are checked too, folder by folder.
function shortNameDenied(check, root, parts, names) {
  if (names.every((n, i) => normPath(n) === normPath(parts[i]))) return false;
  for (let i = 0; i < names.length; i++) {
    const isDir = i < names.length - 1;
    if (check(path.join(root, ...names.slice(0, i + 1)), names.slice(0, i + 1).join('/'), isDir)) return true;
  }
  return false;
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
      if (!st || !st.isFile() || hardLinked(st)) return null;
      if (fileDenied(deny, src.path)) return null;
      return fileEntryOf(src, st);
    }
    if (src.kind !== 'dir') continue;
    if (!isUnder(file, src.root) || samePath(file, path.resolve(src.root))) continue;
    const e = resolveInDir(src, file, limits, deny);
    if (e) return e;
  }
  return null;
}

// True when p lies under a dir source whose root is missing (an unmounted drive, a renamed folder), or is the file of
// a file source whose folder is missing: its doc is unseen, not gone, and is kept as a pass keeps it (indexer collect).
function missingRoot(cfg, p) {
  if (!p || typeof p !== 'string') return false;
  for (const src of (cfg && cfg.sources) || []) {
    if (src.kind === 'dir' && src.root && isUnder(p, src.root) && !lstatQuiet(src.root)) return true;
    if (src.kind === 'file' && src.path && samePath(path.resolve(p), path.resolve(src.path))
      && !lstatQuiet(path.dirname(src.path))) return true;
  }
  return false;
}

// The names a source stores its docs under: its own and those its sourceByName map gives.
function sourceNames(src) {
  const names = new Set([src.name]);
  const map = src.sourceByName;
  if (map && typeof map === 'object') for (const n of Object.values(map)) if (typeof n === 'string' && n) names.add(n);
  return names;
}

// True when a stored doc row came from src: stored under one of its names, and a file its walk takes (under a dir
// source's root and within its recursion, includeDirs and include or headers globs; the depth bound is not applied, as
// a pass keeps docs beyond it), a file source's file, or a blob of a git source's repo and ref that its globs take.
// Used by index --forget and doctor, which must also find the docs a sourceByName map renamed, and must not take the
// docs of another source below the same root (a non-recursive source above others, an outer source around a nested
// one).
function sourceHolds(src, row) {
  if (!src || !row || !sourceNames(src).has(row.source)) return false;
  if (src.kind === 'git') {
    if (row.kind !== 'git' || !src.repo || !row.repo || !samePath(path.resolve(row.repo), path.resolve(src.repo))) {
      return false;
    }
    if (row.ref !== (src.ref || 'HEAD')) return false;
    const rel = typeof row.relpath === 'string' ? row.relpath : null;
    return rel === null || !Array.isArray(src.include) || headerFlag(src, rel) !== null;
  }
  if (row.kind === 'git' || typeof row.path !== 'string') return false;
  if (src.kind === 'file') return !!src.path && samePath(path.resolve(row.path), path.resolve(src.path));
  if (src.kind !== 'dir' || !src.root || !isUnder(row.path, src.root) || samePath(path.resolve(row.path), path.resolve(src.root))) {
    return false;
  }
  const parts = path.relative(src.root, row.path).split(/[\\/]+/);
  if (parts.length > 1 && !enterable(src, parts[0], 0)) return false;
  return !Array.isArray(src.include) || headerFlag(src, parts.join('/')) !== null;
}

// False when a folder between a dir source's root and p (or the root itself) is now a link or junction, or not a
// folder: the path leads elsewhere than when it was indexed, and a pass would not walk it. A swap keeps size and mtime,
// so a stat of the file alone does not see it. True when no dir source holds p (a file source's file has only itself
// to check) or the root is missing (walk.missingRoot keeps those docs).
function linkFree(cfg, p) {
  if (!p || typeof p !== 'string') return true;
  let held = false;
  for (const src of (cfg && cfg.sources) || []) {
    if (src.kind !== 'dir' || !src.root || !isUnder(p, src.root) || samePath(path.resolve(p), path.resolve(src.root))) continue;
    held = true;
    let st = lstatQuiet(src.root);
    if (!st) return true;
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const parts = path.relative(src.root, p).split(/[\\/]+/);
    let dir = src.root;
    let ok = true;
    for (let i = 0; i < parts.length - 1 && ok; i++) {
      dir = path.join(dir, parts[i]);
      st = lstatQuiet(dir);
      ok = !!st && !st.isSymbolicLink() && st.isDirectory();
    }
    if (ok) return true;
  }
  return !held;
}

// One line for a stats.bounds entry, as the log, index and doctor show it.
function boundText(b) {
  if (b && b.kind === 'unreadable') return `source "${b.source}" could not read ${b.at} (${b.code || 'error'})`;
  return `source "${b.source}" stopped at the ${b.kind} limit (${b.at})`;
}

module.exports = {
  walkSources, resolveFile, effectiveSource, headerFlag, boundText, checkerFor, fileDenied, missingRoot, hardLinked,
  sourceHolds, sourceNames, linkFree,
};
