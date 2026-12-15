#!/usr/bin/env node
// QC - acceptance criteria read straight from a Jira ticket, with no AI.
//
// Reads the markdown that `tracker.js get <KEY> --with-parent` writes (or the
// same layout saved by hand) and picks out criteria that are written in a
// form a person can test without interpretation:
//   - every list item in an acceptance criteria field
//   - list items under an "Acceptance criteria" (or "AC", "Definition of
//     done") heading or line inside a description
//   - Given / When / Then scenarios anywhere in a description or field
// Anything else stays for a person (or the agent) to read: free prose is not
// guessed at. Comments are never used, because anyone can write one.
'use strict';

const SECTION_SOURCES = [
  [/^##\s+Acceptance criteria \(field\)/i, 'field'],
  [/^###\s+Acceptance criteria \(parent field\)/i, 'field'],
  [/^##\s+Parent story\b/i, 'parent'],
  [/^##\s+Description\b/i, 'story'],
];
const SKIP_SECTION = /^##\s+(Comments|Linked issues|Sub-tasks|Attachments)\b|^###\s+Parent sub-tasks\b/i;
const AC_HEADING = /^\s*(?:#{1,6}\s*|\*\*|__)?\s*(acceptance criteria|acceptance criterion|a\.?c\.?s?|definition of done|dod)\b\s*[:.]?\s*(?:\*\*|__)?\s*$/i;
const OTHER_HEADING = /^\s*(?:#{1,6}\s+\S|\*\*[^*]+\*\*\s*:?\s*$)/;
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)]|[a-z][.)])\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/;
const GWT = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:\*\*|_)?(given|when|then|and|but)(?:\*\*|_)?\b[:\s]+(.*\S)\s*$/i;
const SCENARIO = /^\s*(?:#{1,6}\s*)?(?:\*\*)?scenario(?: outline)?\b[^:]*:?\s*(?:\*\*)?\s*(.*)$/i;
const OWN_ID = /^(?:\*\*)?((?:AC|A\.C\.)[\s-]?\d+[a-z]?)(?:\*\*)?\s*[:.)-]\s*(.+)$/i;

function clean(text) {
  return String(text || '')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Splits the tracker markdown into the parts criteria may come from.
function sections(markdown) {
  const out = [];
  let current = null;
  for (const line of String(markdown || '').split(/\r?\n/)) {
    if (/^#{2,3}\s/.test(line)) {
      const hit = SECTION_SOURCES.find(([re]) => re.test(line));
      if (hit) { current = { source: hit[1], field: hit[1] === 'field', lines: [] }; out.push(current); continue; }
      if (SKIP_SECTION.test(line) || /^##\s/.test(line)) { current = null; continue; }
    }
    if (current) current.lines.push(line);
  }
  // A file with no tracker headings is read as one description.
  if (!out.length && String(markdown || '').trim()) out.push({ source: 'story', field: false, lines: String(markdown).split(/\r?\n/) });
  return out;
}

// Given/When/Then blocks: a run of step lines that has at least a When or a Then.
function scenarios(lines) {
  const found = [];
  let steps = [];
  let title = '';
  const flush = () => {
    if (steps.some(s => /^(when|then)\b/i.test(s)) && steps.some(s => /^then\b/i.test(s))) {
      found.push(clean(`${title ? `${title}: ` : ''}${steps.join(' ')}`));
    }
    steps = [];
    title = '';
  };
  for (const line of lines) {
    const sc = SCENARIO.exec(line);
    if (sc && !GWT.test(line)) { flush(); title = clean(sc[1]); continue; }
    const m = GWT.exec(line);
    if (m) {
      const word = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
      if (word === 'Given' && steps.some(s => /^(when|then)\b/i.test(s))) flush();
      steps.push(`${word} ${clean(m[2])}`);
    } else if (line.trim()) {
      flush();
    }
  }
  flush();
  return found;
}

// Top-level list items, with their nested items folded into the text.
function listItems(lines) {
  const items = [];
  let base = null;
  for (const line of lines) {
    const m = LIST_ITEM.exec(line);
    if (!m) {
      if (line.trim() && base !== null && !/^\s/.test(line)) base = null;
      continue;
    }
    const depth = m[1].length;
    if (base === null || depth <= base) { base = depth; items.push(clean(m[2])); }
    else if (items.length) items[items.length - 1] += `; ${clean(m[2])}`;
  }
  return items;
}

// The lines that sit under an acceptance criteria heading in a description.
function acBlocks(lines) {
  const blocks = [];
  let block = null;
  for (const line of lines) {
    if (AC_HEADING.test(line)) { block = []; blocks.push(block); continue; }
    if (block && OTHER_HEADING.test(line) && !LIST_ITEM.test(line)) { block = null; continue; }
    // Once the list has started, an unindented line of prose ends it.
    if (block && line.trim() && !/^\s/.test(line) && !LIST_ITEM.test(line) && !GWT.test(line) &&
        block.some(l => LIST_ITEM.test(l))) { block = null; continue; }
    if (block) block.push(line);
  }
  return blocks;
}

function extract(markdown) {
  const criteria = [];
  const seen = new Set();
  const add = (text, source) => {
    let t = clean(text);
    let own = null;
    const m = OWN_ID.exec(t);
    if (m) { own = m[1].replace(/[\s.-]/g, '').toUpperCase(); t = clean(m[2]); }
    if (t.length < 4 || seen.has(t.toLowerCase())) return;
    seen.add(t.toLowerCase());
    criteria.push({ own, text: t, source });
  };
  for (const s of sections(markdown)) {
    const gwt = scenarios(s.lines);
    for (const g of gwt) add(g, s.source);
    const gwtLine = line => GWT.test(line);
    if (s.field) {
      const items = listItems(s.lines.filter(l => !gwtLine(l)));
      if (items.length) for (const i of items) add(i, s.source);
      else if (!gwt.length) {
        // A field written as one sentence per line.
        for (const l of s.lines) if (l.trim() && !gwtLine(l) && !/^\(empty\)$/.test(l.trim())) add(l, s.source);
      }
    } else {
      for (const block of acBlocks(s.lines)) {
        for (const i of listItems(block.filter(l => !gwtLine(l)))) add(i, s.source);
      }
    }
  }
  // Numbered in order; a criterion that already carries an id keeps it.
  const used = new Set(criteria.map(c => c.own).filter(Boolean));
  let n = 0;
  return criteria.map(c => {
    let id = c.own;
    if (!id || criteria.filter(x => x.own === id).length > 1) {
      do { n += 1; id = `AC${n}`; } while (used.has(id));
      used.add(id);
    }
    return { id, text: c.text, source: c.source };
  });
}

function format(key, list) {
  if (!list.length) {
    return `${key}: no list or Given/When/Then criteria found. Add them with uat.js criterion, or let the agent read the ticket.`;
  }
  return [`${key}: ${list.length} criteria`, ...list.map(c => `  ${c.id.padEnd(6)} [${c.source}] ${c.text}`)].join('\n');
}

module.exports = { extract, format, sections, scenarios, listItems };
