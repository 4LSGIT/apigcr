// services/casey/knowledge.js — read-only search over the shipped YisraCase manual,
// behind Casey's search_docs tool (services/casey/tools/search_docs.js) and the MCP
// server's. Product knowledge without trusting pretraining or putting manuals in SQL.
// Was services/assistantKnowledgeService.js until v1 retired (Casey v2 S6).

'use strict';

const fs = require('fs');
const path = require('path');

const MANUAL_ROOT = path.join(__dirname, '..', '..', 'manual');
let cache = null;

function walk(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else if (ent.isFile() && ent.name.endsWith('.md') && ent.name !== 'README.md') out.push(full);
  }
  return out;
}

function docs() {
  if (cache) return cache;
  cache = walk(MANUAL_ROOT).map((file) => {
    const markdown = fs.readFileSync(file, 'utf8');
    const rel = path.relative(MANUAL_ROOT, file).replace(/\\/g, '/');
    const title = (markdown.match(/^#\s+(.+)$/m) || [null, rel])[1];
    const text = markdown
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      // An underscore INSIDE a word is part of an identifier (params_mapping,
      // office_alerts_to): queries keep it (termsOf), so the text must too —
      // stripping it made every snake_case name in the manual unfindable.
      .replace(/[#>*`|~-]/g, ' ')
      .replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g, ' ')
      .replace(/\s+/g, ' ').trim();
    return { rel, title, text, lower: `${title} ${text}`.toLowerCase() };
  });
  return cache;
}

// Filler words carry no topic: counted as substrings ("in", "to", "an") they
// matched thousands of times in the longest chapters and decided every search.
const STOP = new Set(('a an and are as at be by can do does for from get gets has have how i if in is it its me my of on or ' +
  'our so that the their them then there this to us use using was we what when where which who why will with without you your').split(' '));

const TERM_CAP = 6;

function termsOf(query) {
  const all = [...new Set(String(query || '').toLowerCase().match(/[a-z0-9_]{2,}/g) || [])];
  const kept = all.filter((t) => !STOP.has(t));
  return (kept.length ? kept : all).slice(0, 10);    // a query of only filler words still searches
}

function excerpt(doc, terms) {
  let at = -1;
  for (const term of terms) {
    const n = doc.lower.indexOf(term);
    if (n >= 0 && (at < 0 || n < at)) at = n;
  }
  if (at < 0) at = 0;
  const start = Math.max(0, at - 180);
  const end = Math.min(doc.text.length, start + 1200);
  return `${start ? '…' : ''}${doc.text.slice(start, end)}${end < doc.text.length ? '…' : ''}`;
}

function search(query, limit = 5) {
  const terms = termsOf(query);
  if (!terms.length) return [];
  return docs().map((doc) => {
    // Coverage beats volume: each term counts at most TERM_CAP times in the
    // body, so a chapter that speaks to every word of the question outranks a
    // very long one that repeats a single word (raw counts let the largest
    // chapter win every search — 2026-12-01).
    let score = 0;
    for (const term of terms) {
      if (doc.title.toLowerCase().includes(term)) score += 8;
      let at = 0, n = 0;
      while (n < TERM_CAP && (at = doc.lower.indexOf(term, at)) >= 0) { n += 1; at += term.length; }
      score += n;
    }
    return { doc, score };
  }).filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.doc.rel.localeCompare(b.doc.rel))
    .slice(0, Math.max(1, Math.min(Number(limit) || 5, 8)))
    .map(({ doc }) => ({ title: doc.title, manual_path: doc.rel.replace(/\.md$/, ''), excerpt: excerpt(doc, terms) }));
}

module.exports = { search, termsOf };
