'use strict';
// UserPromptSubmit (sections 2.1, 2.4, 6.4, 6.5, 10): one line of at most hook.k pointers into the indexed docs, or
// nothing. Silence is the normal case. The pointer log gets one record per in-scope call and never a prompt word.

const fs = require('fs');

const HOOK = 'hook-prompt';

function isOff() {
  return String(process.env.XCUE || '').trim().toLowerCase() === 'off';
}

// The latency includes Node's start: performance.now() counts from process start.
function elapsedMs() {
  return Math.round(performance.now());
}

// The same rules as eval.speak, which `xcue eval --prompts` uses to predict this hook; keep the two in step.
// eval.js is not required here because it loads the indexer, which a prompt rarely needs.
// The seen-set holds pointer.key (no cwd in it): the session's cwd moves with a cd, the location does not.
function choose(cfg, res, state, cwd, pointer) {
  const given = new Set(state.pointers);
  let cands = res.hits
    .map((hit, i) => ({ hit, rank: i + 1, item: pointer.display(hit, cwd), key: pointer.key(hit) }))
    .filter((c) => !given.has(c.key));
  if (!cands.length) return { silent: 'seen' };
  if (state.chars >= cfg.hook.epochCapChars) {
    cands = cands.filter((c) => c.hit.exactId);
    if (!cands.length) return { silent: 'epoch-cap' };
  }
  cands = cands.slice(0, cfg.hook.k);
  const line = pointer.line(pointer.PREFIX_PROMPT, cands.map((c) => c.item), cfg.hook.maxChars);
  if (!line) return { silent: 'too-long' };
  // pointer.line drops an item that does not fit; only the items in the line were given.
  const body = pointer.SEP + line.slice(pointer.PREFIX_PROMPT.length) + pointer.SEP;
  return { line, picks: cands.filter((c) => body.includes(pointer.SEP + c.item + pointer.SEP)) };
}

function logPointer(item, hit, rank) {
  return {
    path: item.slice(0, item.lastIndexOf(':')),
    doc: hit.path,
    lines: `${String(hit.start)}-${String(hit.end)}`,
    rank,
  };
}

async function main() {
  if (isOff()) return;
  const hookio = require('./lib/hookio');
  const input = await hookio.readInput();
  const config = require('./lib/config');
  const cfg = config.load();
  if (!cfg) return;
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  if (!config.inScope(cfg, cwd)) return;

  const log = require('./lib/log');
  const seen = require('./lib/seen');
  const session = input.session_id == null ? '' : String(input.session_id);
  const arm = hookio.arm(cfg, session);
  const kind = hookio.classify(input, cfg);
  const state = seen.load(cfg.indexDir, session);
  const rec = {
    session, epoch: state.epoch, kind, silent: null, forms: 0, rare: 0, pointers: [], chars: 0, ms: 0, arm,
    event: 'prompt', cwd,
  };
  let dirty = false;
  const finish = (silent) => {
    // A searched prompt's hash is kept even when it stays silent, so its repeats cost no search.
    if (dirty) seen.save(cfg.indexDir, state);
    rec.silent = silent;
    rec.ms = elapsedMs();
    log.pointer(cfg.xcueHome, rec);
  };
  // Skipped kinds exit before anything loads SQLite.
  if (kind !== 'prompt') return finish('skip-' + kind);
  // A prompt already searched this epoch (a scheduled check-in fired again, a prompt sent twice) is silent before any
  // query: it would only get the next hits for the same words, and an exact id in it would pass the epoch cap each
  // time (section 2.4).
  const key = seen.promptKey(input.prompt, seen.saltOf(state));
  if (seen.isRepeat(state, key)) return finish('repeat');
  seen.addPrompt(state, key);
  dirty = true;

  const query = require('./lib/query');
  const pointer = require('./lib/pointer');
  // Freshness (section 5.8, item 3) checks the files of the hits this prompt would show, after the seen-set and the
  // epoch cap, not the first k overall.
  const shown = (r) => {
    const said = choose(cfg, r, state, cwd, pointer);
    return said.picks ? said.picks.map((c) => c.hit) : [];
  };
  const res = query.run(cfg, input.prompt, { mode: 'hook', k: cfg.hook.k, shown });
  // Counts only: forms, rare, rarePair and typo hold prompt words.
  rec.forms = res.forms.length;
  rec.rare = res.rare.length;
  // 2 when no form was rare alone and two were rare together (query.js, rarePair); the field is absent otherwise.
  if (res.rarePair && res.rarePair.length) rec.pair = res.rarePair.length;
  if (res.silent) return finish(res.silent);
  const said = choose(cfg, res, state, cwd, pointer);
  if (said.silent) return finish(said.silent);

  // Saved before printing: a failed save prints nothing, as any error must.
  for (const c of said.picks) state.pointers.push(c.key);
  state.chars += said.line.length;
  seen.save(cfg.indexDir, state);
  dirty = false;
  // The off arm of an A/B run computes, records and logs the same, and prints nothing: its record keeps the pointers
  // it would have given (for counterfactual opens), injects 0 characters and keeps the line length as wouldChars.
  if (arm === 'on') await hookio.emit('UserPromptSubmit', said.line);
  rec.pointers = said.picks.map((c) => logPointer(c.item, c.hit, c.rank));
  if (arm === 'on') rec.chars = said.line.length;
  else rec.wouldChars = said.line.length;
  return finish(null);
}

function fail(err) {
  try {
    const config = require('./lib/config');
    // Without a config xcue is not set up here, and an inert plugin writes nothing.
    if (!fs.existsSync(config.configPath())) return;
    require('./lib/log').error(config.xcueHome(), HOOK, err);
  } catch { /* a hook never fails a prompt */ }
}

main().catch(fail);
