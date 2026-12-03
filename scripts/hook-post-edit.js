'use strict';
// PostToolUse on Write, Edit and MultiEdit (section 5.8, item 1): reindex the written file inline when it belongs
// to a source, or queue it in <indexDir>/pending when the index is busy. Runs for subagents too: the index should
// know a file whoever wrote it. Prints nothing.

const fs = require('fs');
const path = require('path');

const HOOK = 'hook-post-edit';
// A file over this size is not read inside the hook (a 40 MB file took half of the 10 s timeout): it is queued for
// the next pass, as a file is when the index is busy.
const MAX_INLINE_BYTES = 8 * 1024 * 1024;

function sizeOf(abs) {
  try {
    return fs.statSync(abs).size;
  } catch {
    return 0;
  }
}

function isOff() {
  return String(process.env.XCUE || '').trim().toLowerCase() === 'off';
}

// A cheap test before anything heavy loads: most edits are code files no source indexes.
function mayBeIndexed(cfg, abs) {
  if (/\.md$/i.test(abs)) return true;
  const base = path.basename(abs).toLowerCase();
  for (const src of cfg.sources) {
    if (src.kind === 'file' && path.basename(src.path).toLowerCase() === base) return true;
    if (Array.isArray(src.headers) && src.headers.length) return true;
    if (src.kind === 'dir' && src.include.some((g) => !/\.md$/i.test(g))) return true;
  }
  return false;
}

async function main() {
  if (isOff()) return;
  const hookio = require('./lib/hookio');
  const input = await hookio.readInput();
  const config = require('./lib/config');
  const cfg = config.load();
  if (!cfg) return;
  if (require('./lib/log').isDry()) return;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const raw = typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
  if (!raw) return;
  const abs = path.resolve(typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd(), raw);
  if (!mayBeIndexed(cfg, abs)) return;

  // Not in a source, denied, or not a regular file: nothing to do, and neither the indexer nor SQLite loads. The
  // eval question sets are left out of this deny list; reindexOrPend checks again with them.
  const walk = require('./lib/walk');
  const { makeDeny } = require('./lib/deny');
  if (!walk.resolveFile(cfg, abs, makeDeny(cfg))) return;
  const indexer = require('./lib/indexer');
  if (sizeOf(abs) > MAX_INLINE_BYTES) {
    // The pass that drains the queue checks the path again (sources, deny rules, the eval question sets).
    fs.mkdirSync(cfg.indexDir, { recursive: true });
    fs.appendFileSync(indexer.pendingPath(cfg.indexDir), abs + '\n');
    return;
  }
  indexer.reindexOrPend(cfg, abs);
}

function fail(err) {
  try {
    const config = require('./lib/config');
    // Without a config xcue is not set up here, and an inert plugin writes nothing.
    if (!fs.existsSync(config.configPath())) return;
    require('./lib/log').error(config.xcueHome(), HOOK, err);
  } catch { /* a hook never fails an edit */ }
}

main().catch(fail);
