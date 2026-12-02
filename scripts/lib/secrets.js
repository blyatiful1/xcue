'use strict';
// Secret scan (section 5.6). Patterns need key-shaped content after the prefix, so prose that only names a
// key format stays findable. Every pattern is linear: no nested quantifiers, one fixed prefix per match.

const B = '(?<![A-Za-z0-9_-])'; // the prefix must start a token, so "risk-assessment..." is not "sk-..."

const PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g],
  ['github-pat', new RegExp(B + 'ghp_[A-Za-z0-9]{36}', 'g')],
  ['github-fine-pat', new RegExp(B + 'github_pat_[A-Za-z0-9_]{60,}', 'g')],
  ['anthropic-key', new RegExp(B + 'sk-ant-[A-Za-z0-9_-]{20,}', 'g')],
  ['openai-key', new RegExp(B + 'sk-[A-Za-z0-9]{20,}', 'g')],
  ['aws-access-key', new RegExp(B + 'AKIA[0-9A-Z]{16}', 'g')],
  ['slack-token', new RegExp(B + 'xox[abprs]-[A-Za-z0-9-]{10,}', 'g')],
  ['client-secret', /client_secret["'\s:=]{1,10}[A-Za-z0-9_-]{8,}/g],
  ['jwt', new RegExp(B + 'eyJ[A-Za-z0-9_-]{20,}\\.', 'g')],
  ['google-oauth-secret', new RegExp(B + 'GOCSPX-[A-Za-z0-9_-]{20,}', 'g')],
  ['google-api-key', new RegExp(B + 'AIza[0-9A-Za-z_-]{35}', 'g')],
];

function compile(extra) {
  const out = PATTERNS.slice();
  (extra || []).forEach((src, i) => {
    try {
      out.push([`extra-${i + 1}`, new RegExp(src, 'g')]);
    } catch {
      // A bad user pattern is reported by doctor; it never stops indexing.
    }
  });
  return out;
}

// Returns the first hit as { pattern, index } or null. Values are never returned.
function scan(text, patterns) {
  if (!text) return null;
  for (const [name, re] of patterns || PATTERNS) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) return { pattern: name, index: m.index };
  }
  return null;
}

// All hits, for verify.
function scanAll(text, patterns) {
  const hits = [];
  if (!text) return hits;
  for (const [name, re] of patterns || PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      hits.push({ pattern: name, index: m.index });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return hits;
}

module.exports = { PATTERNS, compile, scan, scanAll };
