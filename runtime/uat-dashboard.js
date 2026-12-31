'use strict';

// The UAT dashboard: one self-contained HTML page built from progress.json.
// uat.js rewrites dashboard.html on every change, and `uat.js serve` renders
// it per request so an open tab follows the run. Nothing here reaches the
// network: images and links point to evidence files in the batch folder.
//
// It is written for anyone on the team, not only QA, so it speaks in plain
// words: "Passed", "Problem", "Couldn't check", "How it works", "How it looks",
// "Tracking", "iOS · Arabic". Ids, file names and internal states live in
// one collapsed "Technical details" section at the bottom.
//
// Top to bottom:
//   before testing    only while a required setup item is missing
//   status            one sentence and a progress bar, then the counters
//   needs a decision  what only a person can unblock
//   testing now       the current step and its latest screenshot
//   journeys          a grid: each journey by phone and language; a click
//                     opens what was checked and its screenshots
//   problems found    one card per issue: how serious, where, expected and
//                     actual, screenshots
//   tickets           for ticket batches: result and why, per ticket
//   languages         for ticket batches with more than one language
//   security          MobSF results, when a scan ran
//   all screenshots   collapsed: every capture, grouped
//   technical details collapsed: setup checklist, ids, checks, files,
//                     draft Jira comments, recent activity

const fs = require('fs');
const path = require('path');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Evidence paths are relative to the batch folder; encode each segment so a
// file name can't break out of the attribute.
function href(rel) {
  return String(rel).split('/').map(encodeURIComponent).join('/');
}

const IMAGE = /\.(png|jpe?g)$/i;
const VIDEO = /\.(mp4|webm)$/i;
const SHOT_DIRS = ['screenshots', 'recordings'];
const MAX_UNLINKED = 300;

// ------------------------------------------------------------------ words

const PLATFORM = { device: 'Phone', android: 'Android', ios: 'iOS', huawei: 'Huawei', web: 'Website', 'mobile-web': 'Mobile website' };
const AXIS = { business: 'How it works', ui: 'How it looks', analytics: 'Tracking' };
const STATUS = { pass: 'OK', fail: 'Problem', blocked: "Couldn't check", none: 'Not yet', skipped: 'Skipped', 'n/a': 'Not judged here' };
// CSS class of a status ('n/a' is not a usable class name).
const cls = s => (s === 'n/a' ? 'na' : s);
// A row's place, marked when the row is only a screen walk.
const rowPlace = r => `${place(r.platform, r.locale)}${r.mode === 'walk' ? ' · screen walk' : ''}`;
// The journey's priority tag, or the older Key journey tag.
const journeyTag = (def, key = 'Key journey') => (def.priority
  ? ` <span class="tag" title="${def.priority === 'P3' ? 'Reported, does not block the verdict' : 'Release priority'}">${esc(def.priority)}</span>`
  : def.critical ? ` <span class="tag">${key}</span>` : '');
const SEVERITY = { critical: 'Blocks release', major: 'Must fix', minor: 'Minor' };
const TICKET_RESULT = {
  ACCEPT: { cls: 'ok', word: 'Passed' },
  REJECT: { cls: 'bad', word: 'Failed' },
  'NEEDS HUMAN': { cls: 'warn', word: 'Needs your decision' },
};
const KIND = { criterion: 'Requirement', funnel: 'Tracking', journey: 'Journey', race: 'Fast taps and timing', compat: 'Upgrade and old versions', regression: 'Regression', locale: 'Language', analytics: 'Tracking', ui: 'How it looks' };

let languageNames = null;
function language(code) {
  if (!code || code === 'default') return 'Default language';
  try {
    languageNames = languageNames || new Intl.DisplayNames(['en'], { type: 'language' });
    const name = languageNames.of(code);
    if (name && name !== code) return name;
  } catch (_) { /* fall back to the code */ }
  return code;
}
const platform = p => PLATFORM[p] || p;

// The devices the run was tested on, from builds.json (uat.js builds). When
// qc.config.json names the device for a platform only that one is listed, so a
// spare emulator that happens to be connected is left out.
const KIND_WORD = { emulator: 'emulator', simulator: 'simulator', device: 'real device' };
function testedOn(dir) {
  if (!dir) return [];
  let rows;
  try {
    rows = (JSON.parse(fs.readFileSync(path.join(dir, 'builds.json'), 'utf8')).rows || []).filter(r => r.installed);
  } catch (_) {
    return [];
  }
  const out = [];
  for (const plat of [...new Set(rows.map(r => r.platform))]) {
    const all = rows.filter(r => r.platform === plat);
    out.push(...(all.some(r => r.used === true) ? all.filter(r => r.used === true) : all));
  }
  return out;
}
const deviceLine = r => [r.os || platform(r.platform), [KIND_WORD[r.kind] || r.kind, r.device].filter(Boolean).join(' '), `build ${r.installed}`].join(' · ');

// Result labels name the OS version ("Android 16") when the run used a
// single OS version on that platform; otherwise just the platform.
let osNames = {};
function useDevices(dir) {
  const list = testedOn(dir);
  osNames = {};
  for (const plat of [...new Set(list.map(r => r.platform))]) {
    const os = [...new Set(list.filter(r => r.platform === plat).map(r => r.os).filter(Boolean))];
    if (os.length === 1) osNames[plat] = os[0];
  }
  return list;
}
const place = (p, l) => `${osNames[p] || platform(p)} · ${language(l)}`;

function when(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const LOCAL = 'LOCAL_FLOW';
const isLocal = k => k === LOCAL;
const ticketName = t => (isLocal(t.key) ? 'Whole-app journeys' : t.key);

// Internal row keys (checkout:ios:en) and check ids read as words.
function humanize(text, names) {
  return String(text == null ? '' : text)
    .replace(/\b([\w-]+):(device|android|ios|huawei|web|mobile-web):([A-Za-z0-9_-]+)\b/g,
      (_, id, p, l) => `${names[id] || id} on ${place(p, l)}`)
    .replace(/\bjourney:([\w-]+)/g, (_, id) => names[id] || id)
    .replace(/\b(\w+)\.(\w+) differs on [^,]+/g, '$1 $2 is different from the other phone')
    .replace(/\bMissing (\w+)\.(\w+) on [^,]+/g, 'Missing $1 $2')
    .replace(/\bincomplete\b\s*$/g, 'not finished');
}

// ------------------------------------------------------------------ pieces

// Thumbnails open full size in a lightbox (CSS :target, no script).
function lightboxes() {
  const boxes = [];
  let n = 0;
  const thumb = (rel, dir, caption, size = 'small') => {
    const name = esc(path.basename(rel));
    if (dir && !fs.existsSync(path.join(dir, rel))) return `<span class="gone">File missing: ${name}</span>`;
    if (VIDEO.test(rel)) return `<video class="clip ${size}" src="${href(rel)}" controls preload="metadata" title="${name}"></video>`;
    if (!IMAGE.test(rel)) return `<a class="file" href="${href(rel)}" target="_blank" rel="noopener">${name}</a>`;
    n += 1;
    const id = `shot-${n}`;
    boxes.push(`<div class="lightbox" id="${id}"><a class="close" href="#_" aria-label="Close">✕</a><img src="${href(rel)}" alt="${name}" loading="lazy"><p>${esc(caption || '')} <a href="${href(rel)}" target="_blank" rel="noopener">Open file</a></p></div>`);
    return `<a class="thumb ${size}" href="#${id}" title="${esc(caption || name)}"><img src="${href(rel)}" alt="${name}" loading="lazy"></a>`;
  };
  return { thumb, html: () => boxes.join('') };
}

function setupItems(pre) {
  const groups = [];
  for (const i of pre.items) {
    let g = groups.find(x => x.name === i.group);
    if (!g) { g = { name: i.group, items: [] }; groups.push(g); }
    g.items.push(i);
  }
  return groups.map(g => `
      <h4>${esc(g.name)}</h4>
      <ul class="checklist">${g.items.map(i => {
        const cls = i.status === 'provided' ? 'ok' : i.status === 'missing' ? 'bad' : 'muted';
        const icon = i.status === 'provided' ? '✓' : i.status === 'missing' ? '✕' : '○';
        const need = i.need === 'required' ? 'Required' : i.need === 'optional' ? 'Optional' : `Needed ${esc(i.need)}`;
        return `
        <li class="${cls}"><span class="mark" aria-hidden="true">${icon}</span>
          <div><strong>${esc(i.label)}</strong>
          <div class="meta">${need} · from ${esc(i.owner)} · once per ${esc(i.scope)}</div>
          <div class="detail">${esc(i.detail)}</div></div></li>`;
      }).join('')}
      </ul>`).join('');
}

// Shown at the top only while testing cannot start.
function setupBlocker(p) {
  const pre = p.prereqs;
  if (!pre || pre.ready) return '';
  const missing = pre.items.filter(i => i.status === 'missing');
  return `
  <section class="card blocker" id="setup"><h2>Before testing can start</h2>
    <p>${missing.length} thing${missing.length === 1 ? '' : 's'} still needed. Testing waits until they are in place.</p>
    <ul class="plain">${missing.map(i => `<li><strong>${esc(i.label)}</strong> <span class="meta">from ${esc(i.owner)}</span></li>`).join('')}</ul>
    <button type="button" disabled aria-disabled="true">Waiting for setup</button>
    <details><summary>Full setup checklist</summary>${setupItems(pre)}</details>
  </section>`;
}

// ------------------------------------------------------------------ journeys

function journeyData(p, dir) {
  // eslint-disable-next-line global-require
  const { matrix } = require('./uat.js');
  const out = [];
  for (const k of p.order) {
    const t = p.tickets[k];
    if (!t.flowPlan || !t.flowPlan.length) continue;
    const defs = t.flowDefs || [];
    for (const r of matrix(t, dir)) {
      r.state = r.skipped ? 'skipped' : !r.details ? 'none' : r.verdict === 'ACCEPT' ? 'pass' : r.verdict === 'REJECT' ? 'fail' : 'blocked';
      r.ticket = t;
      r.def = defs.find(f => f.id === r.id) || { id: r.id };
      out.push(r);
    }
  }
  return out;
}

function journeyNames(p) {
  const names = {};
  for (const k of p.order) for (const f of p.tickets[k].flowDefs || []) names[f.id] = f.name || f.id;
  return names;
}

function rowId(r) {
  return `${r.ticket.key}-${r.key}`.replace(/[^A-Za-z0-9_-]/g, '-');
}
const anchor = (ticket, key) => `${ticket}-${key}`.replace(/[^A-Za-z0-9_-]/g, '-');
const issueAnchor = i => `issue-${anchor(i.ticket, i.id)}`;

// The journey row a problem was found on: from its title prefix
// (checkout:ios:en: ...) or the --row it was recorded with.
function issueRow(i) {
  const m = ROW.exec(i.title || '');
  return m ? `${m[1]}:${m[2]}:${m[3]}` : String(i.row || '');
}

// Test data of a row as [label, value] pairs: what the tester wrote, plus the
// product code and cart total the row recorded, when not already given.
function rowData(r) {
  const out = Object.entries(r.testData || {});
  const has = re => out.some(([k]) => re.test(k));
  const v = r.values || {};
  const sku = (v.product && v.product.sku) || (v.cart && v.cart.sku) || (v.list && v.list.sku);
  if (sku && !has(/sku|product|code/i)) out.push(['Product code', String(sku)]);
  const total = v.cart && v.cart.total;
  if (Number.isSafeInteger(total) && !has(/total/i)) out.push(['Cart total', (total / 100).toFixed(2)]);
  return out;
}
const dataList = pairs => (pairs.length ? `<dl class="tdata">${pairs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>` : '');

// Live problems (not set aside, not on a skipped journey) by journey row key.
function problemsByRow(p, issueSkipped) {
  const map = {};
  for (const k of p.order) {
    for (const i of p.tickets[k].issues) {
      if (i.waived || issueSkipped(p.tickets[k], i)) continue;
      const key = issueRow(i);
      if (key) (map[`${k}|${key}`] = map[`${k}|${key}`] || []).push({ ...i, ticket: k });
    }
  }
  return map;
}

// Above the three results of a row: the test data, the screens visited and
// the problems written up for it, each linking to its card.
function rowFacts(r, found, names) {
  const data = rowData(r);
  const pathLine = (r.path || []).length ? `<p class="steps"><span class="meta">Screens</span> ${r.path.map(esc).join(' <span class="arrow">→</span> ')}</p>` : '';
  const probs = found.length ? `<div class="found"><span class="meta">${found.length === 1 ? 'Problem' : `${found.length} problems`} written up</span><ul>${found.map(i => `<li><a href="#${esc(issueAnchor(i))}"><span class="sev ${esc(i.severity)}">${esc(SEVERITY[i.severity] || i.severity)}</span> ${esc(issueParts(i, names).title)}</a></li>`).join('')}</ul></div>`
    : r.state === 'fail' ? '<div class="found"><span class="meta">The problem here is not written up yet; it is added to Problems found once reviewed.</span></div>' : '';
  if (!data.length && !pathLine && !probs) return '';
  return `<div class="rowfacts">${data.length ? `<div><span class="meta">Test data</span>${dataList(data)}</div>` : ''}${pathLine}${probs}</div>`;
}

// A row axis's write-up in issue form (Jira style): summary, preconditions,
// numbered steps, expected and actual result side by side, rules checked,
// links and cleanup. Text in `backticks` is text quoted from the screen.
const RULE_MARK = { pass: ['Pass', 'pass'], fail: ['Fail', 'fail'], question: ['Question', 'blocked'], note: ['Note', 'na'] };
function reportBlock(rep, state, attachments, note) {
  const inline = t => esc(t).replace(/`([^`]{1,200})`/g, '<q>$1</q>');
  const list = a => `<ul>${a.map(x => `<li>${inline(x)}</li>`).join('')}</ul>`;
  const sec = (title, body) => (body ? `<h5>${title}</h5>${body}` : '');
  let n = 0;
  const steps = (rep.steps || []).length ? `<ol class="rsteps">${rep.steps.map(s => (typeof s === 'object'
    ? `<li class="grp">${esc(s.group)}</li>` : `<li><span class="num">${++n}</span><span>${inline(s)}</span></li>`)).join('')}</ol>` : '';
  const rules = (rep.rules || []).length ? `<table class="rrules">${rep.rules.map(r => `<tr><td class="ref">${esc(r.ref)}</td><td><span class="mark ${RULE_MARK[r.status][1]}">${RULE_MARK[r.status][0]}</span></td><td>${inline(r.text)}</td></tr>`).join('')}</table>` : '';
  const act = state === 'pass' ? 'ok' : state === 'fail' ? 'bad' : 'warn';
  return `<div class="report">
    <p class="rsum">${inline(rep.summary)}</p>
    ${sec('Preconditions', (rep.preconditions || []).length && list(rep.preconditions))}
    ${sec('Steps to reproduce', steps)}
    <div class="rea"><div class="rexp"><h5>Expected result</h5>${list(rep.expected)}</div><div class="ract ${act}"><h5>Actual result</h5>${list(rep.actual)}</div></div>
    ${sec('Rules checked', rules)}
    ${sec('Linked', (rep.links || []).length && list(rep.links))}
    ${sec('Cleanup', rep.cleanup && `<p>${inline(rep.cleanup)}</p>`)}
    ${attachments ? `<h5>Attachments</h5>${attachments}` : ''}
    ${note ? `<details class="rnote"><summary>Tester's note</summary><p>${esc(note)}</p></details>` : ''}
  </div>`;
}

// One check's detail: what a square of the journey map opens in the side
// panel (and what "Found in" links to).
function checkPanel(r, j, box, dir, found, names) {
  const steps = (j.def.journey || []).map(s => esc(typeof s === 'string' ? s : JSON.stringify(s)));
  return `
      <section class="place cellpanel ${r.state}" id="row-${esc(rowId(r))}">
        <header><span><strong>${esc(j.def.name || j.id)}</strong> <span class="meta">${esc(rowPlace(r))}</span></span><span class="hright">${Object.values(r.details || {}).some(d => d && d.report) ? '<button type="button" class="widen" aria-pressed="false">Full view</button>' : ''}<span class="chip ${r.state}">${STATUS[r.state]}</span></span></header>
        ${steps.length ? `<p class="steps pad"><span class="meta">Steps</span> ${steps.join(' <span class="arrow">→</span> ')}</p>` : ''}
        ${j.def.priority === 'P3' ? '<p class="meta pad">Priority P3: results are reported but do not block the verdict.</p>' : ''}
        ${r.state === 'skipped' ? `<p class="meta pad">Skipped on purpose: ${esc(r.skipped.reason)}</p>` : r.state === 'none' ? `<p class="meta pad">Not tested yet.${r.needs ? ` Waiting for: ${esc(r.needs)}` : ''}</p>` : `
        ${rowFacts(r, found, names)}
        <div class="aspects">${Object.keys(AXIS).map((a) => {
          const d = r.details[a] || {};
          const note = [d.note, a === 'business' ? (r.differences || []).join(', ') : ''].filter(Boolean).join(', ');
          return `<div class="aspect">
            <div class="aname">${AXIS[a]}</div>
            <div><span class="mark ${cls(r[a])}">${STATUS[r[a]] || r[a]}</span></div>
            <div class="anote">${(() => {
              const shots = (d.evidence || []).map(rel => box.thumb(rel, dir, `${j.def.name || j.id} · ${place(r.platform, r.locale)} · ${AXIS[a]}`)).join(' ');
              if (d.report) return reportBlock(d.report, r[a], shots ? `<div class="evidence">${shots}</div>` : '', note ? humanize(note, {}) : '');
              return `${note ? `<p>${esc(humanize(note, {}))}</p>` : ''}<div class="evidence">${shots}</div>`;
            })()}</div>
          </div>`;
        }).join('')}</div>`}
      </section>`;
}

// What a square of the journey map says: its state, and how many bugs were
// written up on it, by the worst one.
function cellLabel(r, found) {
  const n = found.length;
  const worst = ['critical', 'major'].find(sev => found.some(i => i.severity === sev));
  if (r.state === 'none') return { cls: r.mode === 'walk' ? 'walk' : 'none', text: r.mode === 'walk' ? 'Look only' : '–' };
  if (r.state === 'skipped') return { cls: 'skipped', text: 'Skipped' };
  if (r.state === 'blocked') return { cls: 'blocked', text: n ? `Couldn't check · ${n} bug${n === 1 ? '' : 's'}` : "Couldn't check" };
  if (r.state === 'pass') return { cls: 'pass', text: n ? `OK · ${n} note${n === 1 ? '' : 's'}` : 'OK' };
  if (worst === 'critical') return { cls: 'fail critical', text: `Blocks release · ${n}` };
  if (worst === 'major') return { cls: 'fail major', text: `Must fix · ${n}` };
  return { cls: 'fail', text: n ? `${n} bug${n === 1 ? '' : 's'}` : 'Problem' };
}

// The journey map: every journey against every phone and language, one
// square per check. A square opens that check in the side panel.
function journeysSection(rows, box, dir, byRow = {}, names = {}) {
  if (!rows.length) return '';
  const journeys = [];
  for (const r of rows) if (!journeys.some(j => j.id === r.id && j.ticket === r.ticket.key)) journeys.push({ id: r.id, ticket: r.ticket.key, def: r.def });
  const columns = [];
  for (const r of rows) if (!columns.some(c => c.platform === r.platform && c.locale === r.locale)) columns.push({ platform: r.platform, locale: r.locale });
  // Grouped by phone, then language, each in the order the plan has them.
  const firstOf = key => rows.findIndex(r => key(r));
  columns.sort((a, b) => firstOf(r => r.platform === a.platform) - firstOf(r => r.platform === b.platform)
    || firstOf(r => r.locale === a.locale) - firstOf(r => r.locale === b.locale));
  const many = new Set(rows.map(x => x.ticket.key)).size > 1;
  const foundOf = r => byRow[`${r.ticket.key}|${r.key}`] || [];
  const lines = journeys.map((j) => {
    const list = rows.filter(r => r.id === j.id && r.ticket.key === j.ticket);
    const flags = [list.some(r => r.state === 'fail' || foundOf(r).length) ? 'hb' : '', list.some(r => r.state === 'blocked') ? 'hc' : '',
      j.def.priority === 'P1' || (!j.def.priority && j.def.critical) ? 'key' : ''].filter(Boolean).join(' ');
    const cells = columns.map((c) => {
      const r = list.find(x => x.platform === c.platform && x.locale === c.locale);
      if (!r) return '<td><span class="cell planned">Not planned</span></td>';
      const l = cellLabel(r, foundOf(r));
      const why = r.needs && r.state === 'none' ? `Waiting for: ${r.needs}` : STATUS[r.state];
      return `<td><a class="cell ${l.cls}" href="#row-${esc(rowId(r))}" title="${esc(`${j.def.name || j.id} · ${rowPlace(r)}: ${why}`)}">${esc(l.text)}</a></td>`;
    }).join('');
    const needs = j.def.blockedUnless ? ` <span class="needtag" title="${esc(`Waiting for: ${j.def.blockedUnless}`)}">Needs data</span>` : '';
    const ticket = many ? `<span class="meta">${esc(isLocal(j.ticket) ? 'Whole app' : j.ticket)}</span>` : '';
    return `<tr class="${flags}"><th scope="row"><span class="jname">${esc(j.def.name || j.id)}${journeyTag(j.def)}${needs}</span>${ticket}</th>${cells}</tr>`;
  }).join('');
  const panels = [];
  for (const j of journeys) for (const r of rows.filter(x => x.id === j.id && x.ticket.key === j.ticket)) panels.push(checkPanel(r, j, box, dir, foundOf(r), names));
  const n = st => rows.filter(r => r.state === st).length;
  const filters = [['all', `All ${journeys.length}`], ['hb', 'With bugs'], ['hc', "Couldn't check"], ['key', 'Key journeys']]
    .map(([id, label], i) => `<input type="radio" name="jf" id="jf-${id}" class="sr"${i ? '' : ' checked'}><label for="jf-${id}">${esc(label)}</label>`).join('');
  return `
  <section class="card" id="journeys"><h2>Journey map</h2>
    <p class="meta">Each square is one check: a journey on one phone in one language. Choose a square to see how it works, how it looks, the tracking, the test data and the screenshots.</p>
    <ul class="legend">
      <li><span class="cell pass">OK</span> everything checked is fine</li>
      <li><span class="cell fail">2 bugs</span> something is wrong</li>
      <li><span class="cell blocked">Couldn't check</span> missing data or access</li>
      <li><span class="cell none">–</span> not tested yet</li>
      ${rows.some(r => r.mode === 'walk') ? '<li><span class="cell walk">Look only</span> screen walk in that language</li>' : ''}
      ${n('skipped') ? '<li><span class="cell skipped">Skipped</span> left out of this run on purpose</li>' : ''}
    </ul>
    <div class="jmapwrap">
      <div class="jmap">
        <div class="jfilters" role="group" aria-label="Show journeys">${filters}</div>
        <div class="scroll"><table class="grid jgrid"><thead><tr><th scope="col">Journey</th>${columns.map(c => `<th scope="col">${esc(place(c.platform, c.locale))}</th>`).join('')}</tr></thead>
        <tbody>${lines}</tbody></table></div>
      </div>
      <aside class="jpanel" aria-label="Selected check">
        <p class="meta jhint">Choose a square on the map to see that check here.</p>
        ${panels.join('')}
      </aside>
    </div>
  </section>`;
}

// Open problems that are the same bug seen on more than one phone or
// language: same journey, and titles that share most of their words.
const STOP = new Set(['the', 'and', 'for', 'with', 'shows', 'show', 'instead', 'from', 'not', 'are', 'its', 'when', 'than', 'this', 'that', 'has', 'into', 'out', 'after']);
function words(title) {
  return new Set(String(title).toLowerCase().replace(/\((?:r\d+\s+)?i\d+\)/g, ' ').replace(/['"‘’“”]/g, '')
    .split(/[^a-z0-9_.]+/).map(w => w.replace(/^\.+|\.+$/g, '')).filter(w => w.length > 2 && !STOP.has(w)));
}
function bugGroups(live, names) {
  const items = live.map(i => ({ i, row: issueRow(i), id: issueRow(i).split(':')[0], words: words(issueParts(i, names).title) }));
  const parent = items.map((_, n) => n);
  const root = n => (parent[n] === n ? n : (parent[n] = root(parent[n])));
  for (let a = 0; a < items.length; a++) {
    for (let b = a + 1; b < items.length; b++) {
      const x = items[a];
      const y = items[b];
      if (!x.id || x.id !== y.id || x.row === y.row || x.i.ticket !== y.i.ticket) continue;
      const shared = [...x.words].filter(w => y.words.has(w)).length;
      const union = new Set([...x.words, ...y.words]).size;
      if (union && shared / union >= 0.5) parent[root(b)] = root(a);
    }
  }
  const groups = new Map();
  items.forEach((it, n) => {
    const k = root(n);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it.i);
  });
  const rank = { critical: 0, major: 1, minor: 2 };
  return [...groups.values()].map((list) => {
    const sorted = list.slice().sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3));
    return { first: sorted[0], severity: sorted[0].severity, list, places: [...new Set(list.map(i => issueParts(i, names).place).filter(Boolean))] };
  });
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The top of a journey run: can we release, how far testing is, the bugs by
// what they mean for the release, and what to fix first.
function releaseSection(p, overall, rows, live, names, open, CATEGORIES, gates = null) {
  const counted = rows.filter(r => r.state !== 'skipped');
  const total = counted.length;
  const n = st => counted.filter(r => r.state === st).length;
  const done = total - n('none');
  const pct = total ? Math.round((done / total) * 100) : 0;
  const groups = bugGroups(live, names);
  const by = sev => groups.filter(g => g.severity === sev);
  const [crit, maj, min] = ['critical', 'major', 'minor'].map(sev => by(sev).length);
  const shared = groups.filter(g => g.list.length > 1).length;
  let cls = 'run';
  let head;
  let text;
  if (p.status === 'done') {
    if (overall === 'PASS') { cls = 'ok'; head = 'Yes. Every check passed.'; text = 'Every journey works on every phone and language tested.'; }
    else if (overall === 'FAIL' && !groups.length) {
      // Failed checks with no bug filed yet: the answer waits for triage, it is not "0 bugs".
      cls = 'warn'; head = "Not yet. Triage isn't finished.";
      text = `${plural(n('fail'), 'check')} found a problem, but none is filed as a bug yet. Sort them into app bugs, test data and script faults, and this answer will update.`;
    } else if (overall === 'FAIL') { cls = 'bad'; head = crit ? `No. ${plural(crit, 'bug')} ${crit === 1 ? 'blocks' : 'block'} the release.` : `No. ${plural(maj || min, 'bug')} must be fixed first.`; text = 'The bugs to fix are listed below, the worst first.'; }
    else { cls = 'warn'; head = 'Not yet. A decision is needed.'; text = `${plural(open || 1, 'thing')} need${open === 1 ? 's' : ''} an answer from the team before this can be accepted.`; }
  } else {
    head = `Not yet. Testing is ${pct}% done.`;
    text = `So far ${plural(crit, 'bug')} ${crit === 1 ? 'blocks' : 'block'} the release and ${plural(maj, 'bug')} must be fixed. ${total - done} of ${total} checks still have to run, so this answer can still change.`;
  }
  if (gates && gates.length && p.status === 'done') text = `${gates.filter(g => g.met).length} of ${plural(gates.length, 'release gate')} met. ${text}`;
  const seg = (st, color) => (n(st) ? `<span class="seg ${color}" style="width:${((n(st) / (total || 1)) * 100).toFixed(2)}%"></span>` : '');
  const legend = [['pass', 'ok', 'OK'], ['fail', 'bad', 'with a problem'], ['blocked', 'warn', "couldn't check"], ['none', 'muted', 'not yet']]
    .filter(([st]) => st !== 'blocked' || n(st)).map(([st, color, label]) => `<li><i class="${color}"></i>${n(st)} ${label}</li>`).join('');
  const card = (sev, count, note) => `<a class="bugcard ${sev}${count ? ' has' : ''}" href="#issues"><b>${count}</b><span>${esc(SEVERITY[sev])}</span><span class="meta">${note}</span></a>`;
  const groupWhere = g => [...new Set(g.list.map(i => issueParts(i, names).journey).filter(Boolean))].join(', ');
  const top = groups.filter(g => g.severity !== 'minor').sort((a, b) => (a.severity === 'critical' ? -1 : 0) - (b.severity === 'critical' ? -1 : 0));
  const byCat = {};
  for (const g of by('minor')) (byCat[g.first.category] = byCat[g.first.category] || []).push(g);
  const cats = Object.entries(byCat).sort((a, b) => b[1].length - a[1].length).slice(0, 4);
  const fix = [
    ...top.slice(0, 5).map(g => `<li class="fix ${esc(g.severity)}"><span class="sev ${esc(g.severity)}">${esc(SEVERITY[g.severity])}</span><div><a href="#${esc(issueAnchor(g.first))}"><strong>${esc(issueParts(g.first, names).title)}</strong></a><div class="meta">${esc([groupWhere(g), g.places.join(', ')].filter(Boolean).join(' · '))}</div></div></li>`),
    ...cats.map(([cat, list]) => `<li class="fix minor"><span class="sev minor">Minor × ${list.length}</span><div><strong>${esc(CATEGORIES[cat] || cat)}</strong><div class="meta">${esc(list.slice(0, 3).map(g => issueParts(g.first, names).title).join(' · '))}${list.length > 3 ? ` · and ${list.length - 3} more` : ''}</div></div></li>`),
  ].join('');
  return `
  <section class="status release ${cls}" id="summary">
    <div class="ask">Can we release?</div>
    <h2>${esc(head)}</h2>
    <p>${esc(text)}</p>
    <div class="progress">
      <div class="pline"><strong>${done} of ${total} checks done</strong><span class="meta">A check is one journey, on one phone, in one language</span></div>
      <div class="sbar" role="img" aria-label="${esc(`${n('pass')} OK, ${n('fail')} with a problem, ${n('blocked')} could not check, ${n('none')} not yet`)}">${seg('pass', 'ok')}${seg('fail', 'bad')}${seg('blocked', 'warn')}</div>
      <ul class="slegend">${legend}</ul>
    </div>
  </section>${gatesSection(p, gates)}
  <section class="card bugs" id="bugs">
    <div class="bhead"><h2>${plural(groups.length, 'bug')} found</h2><span class="meta">${shared ? `A bug seen on more than one phone or language counts once (${shared} ${shared === 1 ? 'is' : 'are'})` : 'Each bug counts once'}</span></div>
    <div class="bugcards">${card('critical', crit, 'Crash, lost money, a journey that can’t finish')}${card('major', maj, 'Works, but wrong for the customer')}${card('minor', min, 'Text, layout, tracking gaps')}</div>
    ${fix ? `<h3>Fix first</h3><ul class="fixlist">${fix}</ul><a class="more" href="#issues">All ${plural(groups.length, 'bug')}, with screenshots</a>` : ''}
  </section>`;
}

// Release gates (qc.uat.json releaseGates, saved into progress.json): each
// rule met or not, with the reason. They sit under the answer and never change it.
function gateResults(p, { rows, live, issues, open, dir, names }) {
  if (!rows.length || !Array.isArray(p.releaseGates) || !p.releaseGates.length) return null;
  // eslint-disable-next-line global-require
  return require('./uat-gates.js').evaluate(p.releaseGates, {
    rows, groups: bugGroups(live, names), issues, open, dir, names,
    platformName: pl => osNames[pl] || platform(pl),
    journeyOf: i => issueRow(i).split(':')[0],
    titleOf: i => issueParts(i, names).title,
    dateOf: when,
  });
}

function gatesSection(p, gates) {
  if (!gates) return '';
  const met = gates.filter(g => g.met).length;
  const all = met === gates.length;
  return `
  <section class="card gates" id="gates">
    <div class="bhead"><h2>Release gates</h2><span class="pill ${all ? 'ok' : 'bad'}">${met} of ${gates.length} met${p.status === 'done' ? '' : ' so far'}</span></div>
    <p class="meta">The rules a release must meet, agreed once in qc.uat.json and judged the same way on every run.</p>
    <ul class="gatelist">${gates.map(g => `<li class="${g.met ? 'met' : 'unmet'}"><i aria-hidden="true">${g.met ? '✓' : '✕'}</i><strong>${esc(g.label)}<span class="sr"> (${g.met ? 'met' : 'not met'})</span></strong><span class="why">${esc(g.value)}</span></li>`).join('')}</ul>
  </section>`;
}

// ------------------------------------------------------------------ problems

// A problem's short title and where it happened. Titles recorded from a
// journey row start with its key (checkout:ios:en: ...); that becomes the
// journey, phone and language instead.
const ROW = /^([\w-]+):(device|android|ios|huawei|web|mobile-web):([A-Za-z0-9_-]+):\s*/;
function issueParts(i, names) {
  const m = ROW.exec(i.title || '');
  const [id, plat, loc] = m ? [m[1], m[2], m[3]] : String(i.row || '').split(':');
  const title = m ? i.title.slice(m[0].length) : String(i.title || '');
  const journey = plat ? `${names[id] || id}` : '';
  const at = plat ? place(plat, loc) : '';
  return { title: humanize(title.charAt(0).toUpperCase() + title.slice(1), names),
    where: [journey, at].filter(Boolean).join(' · '), journey, place: at };
}

function problemsSection(p, dir, CATEGORIES, box, names, issueSkipped, rows = []) {
  const live = [];
  const dropped = [];
  let skipped = 0;
  const waived = [];
  for (const k of p.order) {
    for (const i of p.tickets[k].issues) {
      if (i.waived) { waived.push(i); continue; }
      if (issueSkipped(p.tickets[k], i)) { skipped += 1; continue; }
      const ok = !dir || ((i.evidence || []).length && i.evidence.every(rel => fs.existsSync(path.join(dir, rel))));
      (ok ? live : dropped).push({ ...i, ticket: k });
    }
  }
  const split = i => issueParts(i, names);
  const item = (i) => {
    const { title, journey, place: at } = split(i);
    const key = issueRow(i);
    const row = rows.find(r => r.ticket.key === i.ticket && r.key === key);
    const where = journey ? (row ? `<a href="#row-${esc(rowId(row))}">${esc(journey)} · ${esc(at)}</a>` : esc([journey, at].join(' · '))) : '';
    const data = row ? rowData(row) : [];
    const ev = i.evidence || [];
    const count = (n, one) => (n ? `${n} ${one}${n === 1 ? '' : 's'}` : '');
    const proof = [count(ev.filter(rel => IMAGE.test(rel)).length, 'screenshot'), count(ev.filter(rel => VIDEO.test(rel)).length, 'recording'),
      count(ev.filter(rel => !IMAGE.test(rel) && !VIDEO.test(rel)).length, 'file')].filter(Boolean).join(', ');
    return `
      <details class="prow ${esc(i.severity)}" id="${esc(issueAnchor(i))}">
        <summary>
          <span class="pmain"><strong>${esc(title)}</strong>
            <span class="meta">${[where ? `Found in ${where}` : '', ...[CATEGORIES[i.category] || i.category, isLocal(i.ticket) ? '' : i.ticket].filter(Boolean).map(esc)].filter(Boolean).join(' · ')}</span></span>
          <span class="meta pcount">${esc(proof)}</span>
          <span class="chev" aria-hidden="true"></span>
        </summary>
        <div class="pbody">
          <dl class="facts2">
            ${i.expected ? `<dt>Expected</dt><dd>${esc(i.expected)}</dd>` : ''}
            ${i.actual ? `<dt>What happened</dt><dd>${esc(i.actual)}</dd>` : ''}
            ${i.steps ? `<dt>How to see it</dt><dd>${esc(i.steps)}</dd>` : ''}
            ${data.length ? `<dt>Test data</dt><dd>${dataList(data)}</dd>` : ''}
          </dl>
          <div class="evidence">${(i.evidence || []).map(rel => box.thumb(rel, dir, title, 'medium')).join(' ')}</div>
        </div>
      </details>`;
  };
  const NOTE = { critical: 'Stops the release until fixed.', major: 'Should be fixed before release.', minor: 'Small issues: copy, translation, images.' };
  const cards = ['critical', 'major', 'minor'].map((sev) => {
    const list = live.filter(i => i.severity === sev);
    if (!list.length) return '';
    return `
    <details class="pgroup ${sev}"${sev === 'minor' && live.length > list.length ? '' : ' open'}>
      <summary><span class="sev ${sev}">${esc(SEVERITY[sev])}</span><span class="pill">${list.length}</span><span class="meta">${NOTE[sev]}</span><span class="chev" aria-hidden="true"></span></summary>
      <div class="plist">${list.map(item).join('')}</div>
    </details>`;
  }).join('');
  const gone = dropped.length
    ? `<details><summary class="meta">${dropped.length} more not counted: their screenshots are missing</summary><ul class="plain">${dropped.map(i => `<li>${esc(humanize(i.title, names))}</li>`).join('')}</ul></details>`
    : '';
  return `
  <section class="card" id="issues"><h2>Problems found <span class="pill">${live.length}</span></h2>
    ${live.length ? `<p class="meta">Open a problem to see what was expected, what happened, the test data and the proof. "Found in" opens the journey result it came from.</p>${cards}` : rows.some(r => r.state === 'fail') ? `<p class="meta">${rows.filter(r => r.state === 'fail').length} journey results show a problem that is not written up here yet. Each one is added once QA reviews the result.</p>` : (waived.length ? '<p class="meta">No open problems. The ones below were set aside by the team.</p>' : '<p class="meta">No problems found so far. Every problem listed here comes with a screenshot or log that shows it.</p>')}${gone}
    ${waived.length ? `<details class="aside"><summary class="meta">${waived.length} set aside by the team, not counted</summary><ul class="plain">${waived.map(i => `<li>${esc(split(i).title)}${split(i).where ? ` <span class="meta">${esc(split(i).where)}</span>` : ''}<div class="meta">Why: ${esc(i.waived.reason)}</div></li>`).join('')}</ul></details>` : ''}
    ${skipped ? `<p class="meta">${skipped} more found on skipped journeys are not counted.</p>` : ''}</section>`;
}

// ------------------------------------------------------------------ tickets

function ticketResult(t) {
  if (t.status === 'queued') return '<span class="chip none">Not started</span>';
  if (t.status === 'running') return '<span class="chip run">Testing</span>';
  const v = TICKET_RESULT[t.verdict] || TICKET_RESULT['NEEDS HUMAN'];
  return `<span class="chip ${v.cls}">${v.word}</span>`;
}

// Reasons in words; per-row check failures are already in the journey grid.
function reasons(t, names) {
  return (t.reasons || []).filter(r => !/^flow:/.test(r)).map(r => humanize(r, names));
}

function ticketsSection(p, names) {
  const real = p.order.filter(k => !isLocal(k));
  if (!real.length) return '';
  const rows = real.map((k) => {
    const t = p.tickets[k];
    const why = reasons(t, names);
    return `
      <tr><td><a href="#t-${esc(k)}">${esc(k)}</a></td><td>${esc(t.title)}</td><td>${ticketResult(t)}</td>
        <td class="why">${why.length ? `<ul>${why.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : `<span class="meta">${t.status === 'done' ? '' : 'Not finished'}</span>`}</td></tr>`;
  }).join('');
  return `
  <section class="card" id="tickets"><h2>Tickets</h2>
    <table><thead><tr><th>Ticket</th><th>What it is</th><th>Result</th><th>Why</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function languagesSection(p) {
  if (!p.order.some(k => !isLocal(k))) return '';
  // eslint-disable-next-line global-require
  const { languageCoverage } = require('./uat.js');
  const lc = languageCoverage(p);
  if (!lc) return '';
  const head = lc.locales.map(l => `<th>${esc(language(l))}${lc.rtl.includes(l) ? ' <span class="meta">right to left</span>' : ''}</th>`).join('');
  const rows = lc.rows.filter(r => !isLocal(r.key)).map(r => `<tr><td><a href="#t-${esc(r.key)}">${esc(r.key)}</a></td>${lc.locales.map((l) => {
    const c = r.cells[l];
    const state = c.fail ? 'fail' : c.blocked ? 'blocked' : c.pass ? 'pass' : 'none';
    return `<td><span class="chip ${state}">${STATUS[state]}</span></td>`;
  }).join('')}<td>${r.issues || '–'}</td></tr>`).join('');
  return `
  <section class="card" id="languages"><h2>Languages</h2>
    <p class="meta">Each ticket is checked in every language the app ships.</p>
    <table><thead><tr><th>Ticket</th>${head}<th>Language problems</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function securitySection(p, dir, box) {
  const sum = p.security;
  if (!sum || (!(sum.results || []).length && !(sum.errors || []).length)) return '';
  // eslint-disable-next-line global-require
  const { byOwasp } = require('./uat-security.js');
  const live = (sum.results || []).filter(r => !dir || ((r.evidence || []).length && fs.existsSync(path.join(dir, r.evidence[0]))));
  const rows = live.map(r => {
    const app = [r.app && r.app.name, r.app && r.app.version && `version ${r.app.version}`, r.app && r.app.build && `build ${r.app.build}`].filter(Boolean).join(', ');
    return `<tr><td>${esc(platform(r.platform))}</td><td>${esc(r.file)}<div class="meta">${esc(app)}</div></td><td><strong>${r.score == null ? '?' : esc(r.score)}</strong> / 100</td><td><span class="sev high">${r.counts.high} serious</span> <span class="sev warning">${r.counts.warning} to review</span></td><td class="evidence">${(r.evidence || []).map(rel => box.thumb(rel, dir, 'MobSF report')).join(' ')}</td></tr>`;
  }).join('');
  const failed = (sum.errors || []).map(e => `<li><strong>${esc(platform(e.platform))}</strong> ${esc(e.file)}: ${esc(e.error)}</li>`).join('');
  const groups = byOwasp(live).map(g => `
      <h4>${esc(g.label)} <span class="pill">${g.findings.length}</span></h4>
      <ul class="plain">${g.findings.map(f => `
        <li><span class="sev ${esc(f.severity)}">${f.severity === 'high' ? 'Serious' : f.severity === 'warning' ? 'Review' : esc(f.severity)}</span>
          <strong>${esc(platform(f.platform))}</strong> ${esc(f.title)}
          <div class="meta">${esc(f.section)}${f.mapped ? ' · OWASP mapped from the section' : ''}${f.masvs ? ` · ${esc(f.masvs)}` : ''}${f.cwe ? ` · ${esc(f.cwe)}` : ''}</div></li>`).join('')}
      </ul>`).join('');
  return `
  <details class="card" id="security"><summary><h2>Security scan</h2><span class="pill">${live.reduce((a, r) => a + r.counts.high, 0)} serious</span></summary>
    <p class="meta">An automatic scan of the app files (MobSF), ${esc(when(sum.checkedAt))}, grouped by ${esc(sum.owaspList || 'OWASP Mobile Top 10')}. It does not change the test results.</p>
    ${rows ? `<table><thead><tr><th>Platform</th><th>File</th><th>Score</th><th>Findings</th><th>Report</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
    ${failed ? `<h4>Not scanned</h4><ul class="plain">${failed}</ul>` : ''}
    ${groups || (rows ? '<p class="meta">No serious findings.</p>' : '')}</details>`;
}

// ------------------------------------------------------------------ screenshots

// Every image and recording the run holds: first the ones a check, an issue or
// the live step points to, labelled with what they prove, then any other file
// in screenshots/ or recordings/ so nothing captured is hidden.
function collectShots(p, dir) {
  const shots = [];
  const seen = new Map();
  const add = (rel, ticket, label, status) => {
    if (!IMAGE.test(rel) && !VIDEO.test(rel)) return;
    if (seen.has(rel)) { seen.get(rel).labels.push(label); return; }
    const s = { rel, ticket, labels: [label], status, there: !dir || fs.existsSync(path.join(dir, rel)) };
    seen.set(rel, s);
    shots.push(s);
  };
  for (const k of p.order) {
    const t = p.tickets[k];
    for (const c of t.checks) for (const rel of c.evidence || []) add(rel, k, c.title || c.criterion || c.id, c.status);
    for (const i of t.issues) for (const rel of i.evidence || []) add(rel, k, i.title, i.severity);
  }
  if (p.now && p.now.screenshot) add(p.now.screenshot, p.now.ticket, `Now: ${p.now.text}`, 'running');
  if (dir) {
    let extra = 0;
    for (const sub of SHOT_DIRS) {
      const folder = path.join(dir, sub);
      if (!fs.existsSync(folder)) continue;
      for (const name of fs.readdirSync(folder).sort()) {
        const rel = `${sub}/${name}`;
        if (seen.has(rel) || !(IMAGE.test(name) || VIDEO.test(name))) continue;
        if (extra >= MAX_UNLINKED) break;
        extra += 1;
        add(rel, null, 'Extra capture', 'unlinked');
      }
    }
  }
  return shots;
}

function gallerySection(p, dir, box, names) {
  const shots = collectShots(p, dir);
  if (!shots.length) return '';
  const linked = shots.filter(s => s.status !== 'unlinked');
  const extra = shots.filter(s => s.status === 'unlinked');
  const figure = (s) => {
    const caption = s.status === 'unlinked' ? 'Extra capture' : s.labels.map(l => humanize(l, names)).join(' · ');
    if (!s.there) return `<figure class="shot"><div class="missing">File missing</div><figcaption>${esc(caption)}</figcaption></figure>`;
    return `<figure class="shot">${box.thumb(s.rel, null, caption, 'large')}<figcaption>${esc(caption)}<div class="meta">${esc(path.basename(s.rel))}</div></figcaption></figure>`;
  };
  return `
  <details class="card" id="screenshots"><summary><h2>All screenshots</h2><span class="pill">${shots.length}</span></summary>
    <p class="meta">Screenshots that prove a result are also shown with it above. This is every capture of the run.</p>
    ${linked.length ? `<h4>Used as proof <span class="pill">${linked.length}</span></h4><div class="gallery">${linked.map(figure).join('')}</div>` : ''}
    ${extra.length ? `<h4>Extra captures <span class="pill">${extra.length}</span></h4><p class="meta">Taken during testing but not attached to a result.</p><div class="gallery">${extra.map(figure).join('')}</div>` : ''}
  </details>`;
}

// ------------------------------------------------------------------ technical

function ticketDetail(p, t, dir, jiraDraft, box) {
  const crit = t.criteria.map(cr => {
    const checks = t.checks.filter(c => c.criterion === cr.id);
    const res = checks.length ? checks.map(c => `<span class="st ${esc(c.status)}">${esc(c.id)}${c.locale ? ` [${esc(c.locale)}]` : ''} ${esc(c.status)}</span>${c.note ? `<div class="meta">${esc(c.note)}</div>` : ''}`).join(' ') : '<span class="st none">no check yet</span>';
    return `<tr><td>${esc(cr.id)}</td><td>${esc(cr.text)}<div class="meta">from ${esc(cr.source)}</div></td><td>${res}</td><td class="evidence">${checks.flatMap(c => c.evidence || []).map(rel => box.thumb(rel, dir, cr.id)).join(' ')}</td></tr>`;
  }).join('');
  const other = t.checks.filter(c => !c.criterion).map(c => `<tr><td>${esc(c.id)}</td><td>${esc(c.title)}<div class="meta">${esc(KIND[c.kind] || c.kind)}${c.locale ? ` · ${esc(c.locale)}` : ''}${c.note ? ` · ${esc(c.note)}` : ''}</div></td><td><span class="st ${esc(c.status)}">${esc(c.status)}</span></td><td class="evidence">${(c.evidence || []).map(rel => box.thumb(rel, dir, c.id)).join(' ')}</td></tr>`).join('');
  return `
  <details class="sub" id="t-${esc(t.key)}">
    <summary><strong>${esc(ticketName(t))}</strong> ${esc(isLocal(t.key) ? '' : t.title)} ${ticketResult(t)}</summary>
    ${t.qaStatus ? `<p class="meta">QA sub-task: ${esc(t.qaStatus)}</p>` : ''}
    ${(t.reasons || []).length ? `<p class="meta">Why</p><ul class="plain">${t.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    <table><thead><tr><th>Id</th><th>Requirement or check</th><th>Result</th><th>Evidence</th></tr></thead>
    <tbody>${crit}${other || ''}${crit || other ? '' : '<tr><td colspan="4" class="meta">Nothing checked yet.</td></tr>'}</tbody></table>
    ${t.issues.length ? `<h4>Issues</h4><table><thead><tr><th>Id</th><th>Issue</th><th>Severity</th></tr></thead><tbody>${t.issues.map(i => `<tr><td>${esc(i.id)}</td><td>${esc(i.title)}<div class="meta">${esc(i.category)}</div></td><td><span class="sev ${esc(i.severity)}">${esc(i.severity)}</span>${i.waived ? `<div class="meta">Set aside, not counted: ${esc(i.waived.reason)}</div>` : ''}</td></tr>`).join('')}</tbody></table>` : ''}
    ${t.status === 'done' && !isLocal(t.key) ? `<h4>Draft Jira comment</h4><pre class="draft">${esc(jiraDraft(p, t))}</pre><p class="meta">Posted only after approval, with uat.js publish --yes.</p>` : ''}
  </details>`;
}

function technicalSection(p, dir, jiraDraft, box, overall) {
  const files = [['report.md', 'Report (Markdown)'], ['report.json', 'Report (JSON)'], ['progress.json', 'Progress data']]
    .filter(([f]) => !dir || fs.existsSync(path.join(dir, f)))
    .map(([f, label]) => `<a href="${href(f)}" target="_blank" rel="noopener">${label}</a>`);
  const drafts = p.order.filter(k => !isLocal(k) && (!dir || fs.existsSync(path.join(dir, 'jira', `${k}.md`))))
    .map(k => `<a href="${href(`jira/${k}.md`)}" target="_blank" rel="noopener">${esc(k)}</a>`);
  const recent = p.log.slice(-12).reverse().map(l => `<li><span class="meta">${esc(when(l.at))}</span> ${esc(l.text)}</li>`).join('');
  const pre = p.prereqs;
  return `
  <details class="card tech" id="details"><summary><h2>Technical details</h2><span class="meta">for QA and developers</span></summary>
    <div class="facts">
      <div><span class="meta">Batch</span><b>${esc(p.batch)}</b></div>
      <div><span class="meta">Environment</span><b>${esc(p.env || '?')}</b></div>
      <div><span class="meta">Result code</span><b>Overall: ${esc(overall)}</b></div>
      <div><span class="meta">Started</span><b>${esc(when(p.startedAt))}</b></div>
    </div>
    <p class="meta">To share: <code>node qc/uat.js export --for product</code> (one HTML page) or <code>--for qa</code> (zip with all evidence).</p>
    <p class="meta">${files.length ? `Files: ${files.join(' · ')}` : 'report.md is written when testing finishes.'}${drafts.length ? ` · Draft Jira comments: ${drafts.join(', ')}` : ''}</p>
    ${pre ? `<details class="sub"><summary><strong>Setup checklist</strong> <span class="pill">${pre.items.filter(i => i.status === 'provided').length} of ${pre.items.length} ready</span></summary>${setupItems(pre)}<p class="meta">Checked ${esc(when(pre.checkedAt))}. Run node qc/uat.js prereqs to check again.</p></details>` : ''}
    ${p.order.map(k => ticketDetail(p, p.tickets[k], dir, jiraDraft, box)).join('')}
    ${recent ? `<details class="sub"><summary><strong>Recent activity</strong></summary><ul class="plain">${recent}</ul></details>` : ''}
  </details>`;
}

// ------------------------------------------------------------------ page

function statusOf(p, overall, c, rows, open) {
  const counted = rows.filter(r => r.state !== 'skipped');
  const done = counted.filter(r => r.state !== 'none').length;
  const total = counted.length;
  const tickets = p.order.filter(k => !isLocal(k)).length;
  if (p.status === 'done') {
    if (overall === 'PASS') return { cls: 'ok', title: 'Passed', text: total ? 'Every journey works on every phone and language.' : 'Every ticket passed its checks.' };
    if (overall === 'FAIL') return { cls: 'bad', title: 'Not accepted', text: 'Problems were found. They are listed below.' };
    return { cls: 'warn', title: 'Waiting on you', text: `${open || 'Some'} thing${open === 1 ? '' : 's'} need${open === 1 ? 's' : ''} a decision before this can be accepted.` };
  }
  const pct = total ? Math.round((done / total) * 100) : null;
  const what = total ? `${done} of ${total} journey results done` : `${c.accepted + c.rejected + c.needsHuman} of ${tickets || p.order.length} tickets done`;
  return { cls: 'run', title: 'Testing in progress', text: what, pct };
}

function counters(c, rows) {
  if (rows.length) {
    const n = s => rows.filter(r => r.state === s).length;
    // These count journey results, not bugs: one result can hold several bugs
    // and one bug can show in several results, so the words say "results".
    const list = [['ok', n('pass'), 'Results passed'], ['bad', n('fail'), 'Results with a problem'], ['warn', n('blocked'), "Couldn't check"], ['muted', n('none'), 'Not tested yet']];
    return n('skipped') ? list.concat([['muted', n('skipped'), 'Skipped']]) : list;
  }
  return [['ok', c.accepted, 'Passed'], ['bad', c.rejected, 'Failed'], ['warn', c.needsHuman, 'Needs your decision'], ['run', c.running, 'Testing'], ['muted', c.queued, 'Not started']];
}

// Open problems (not set aside, not on a skipped journey): all of them, and
// the live ones - the same count as the Problems found heading, with their proof.
function openProblems(p, dir, issueSkipped) {
  const all = p.order.flatMap(k => p.tickets[k].issues.filter(i => !i.waived && !issueSkipped(p.tickets[k], i)).map(i => ({ ...i, ticket: k })));
  const live = all.filter(i => !dir || ((i.evidence || []).length && i.evidence.every(rel => fs.existsSync(path.join(dir, rel)))));
  return { all, live };
}

// The release gates of a batch, for `uat.js gates`: null when it has none.
function gatesFor(p, dir) {
  // eslint-disable-next-line global-require
  const { issueSkipped } = require('./uat.js');
  useDevices(dir);
  const { live, all } = openProblems(p, dir, issueSkipped);
  const open = p.needs.filter(n => !n.resolved);
  return gateResults(p, { rows: journeyData(p, dir), live, issues: all, open, dir, names: journeyNames(p) });
}

function render(p, { dir = null, live = false, record = false } = {}) {
  // eslint-disable-next-line global-require
  const { counts, overallOf, CATEGORIES, jiraDraft, issueSkipped } = require('./uat.js');
  const c = counts(p);
  const overall = p.status === 'done' ? overallOf(p) : 'IN PROGRESS';
  const open = p.needs.map((n, i) => ({ ...n, n: i + 1 })).filter(n => !n.resolved);
  const box = lightboxes();
  const devices = useDevices(dir);
  const { live: liveIssues, all: openIssues } = openProblems(p, dir, issueSkipped);
  const names = journeyNames(p);
  const rows = journeyData(p, dir);
  const gates = gateResults(p, { rows, live: liveIssues, issues: openIssues, open, dir, names });
  const status = statusOf(p, overall, c, rows, open.length);
  const app = p.order.map(k => p.tickets[k].app).find(Boolean) || '';
  const tickets = p.order.filter(k => !isLocal(k));
  const subject = tickets.length ? `${tickets.length} ticket${tickets.length === 1 ? '' : 's'}${rows.length ? ' and their journeys' : ''}` : 'Whole-app journeys';
  const needs = open.length ? `
  <section class="card needs" id="needs"><h2>Needs your decision <span class="pill">${open.length}</span></h2>
    <p class="meta">Testing cannot go further on these without an answer from someone on the team.</p>
    <ul class="asks">${open.map(n => `<li><p>${esc(humanize(n.note, names))}</p><div class="meta">${isLocal(n.ticket) ? '' : `${esc(n.ticket)} · `}Waiting since ${esc(when(n.at))}</div></li>`).join('')}</ul></section>` : '';
  const now = p.now && p.status !== 'done' ? `
  <section class="card now"><h2>Testing now</h2>
    <p>${esc(humanize(p.now.text, names))} <span class="meta">since ${esc(when(p.now.at))}</span></p>
    ${p.now.screenshot ? `<div class="evidence">${box.thumb(p.now.screenshot, dir, p.now.text, 'medium')}</div>` : ''}</section>` : '';
  const refresh = p.status === 'done' ? '' : `<meta http-equiv="refresh" content="${live ? 10 : 30}">`;
  const body = [
    setupBlocker(p),
    rows.length ? releaseSection(p, overall, rows, liveIssues, names, open.length, CATEGORIES, gates) : `<section class="status ${status.cls}" id="summary">
      <div><h2>${esc(status.title)}</h2><p>${esc(status.text)}</p>
      ${status.pct != null ? `<div class="bar" role="progressbar" aria-valuenow="${status.pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${status.pct}%"></span></div>` : ''}</div>
      <div class="counters" aria-label="Totals">${counters(c, rows).map(([cls, v, label]) => `<div class="counter ${cls}"><b>${v}</b>${esc(label)}</div>`).join('')}</div>
    </section>`,
    needs,
    now,
    journeysSection(rows, box, dir, problemsByRow(p, issueSkipped), names),
    problemsSection(p, dir, CATEGORIES, box, names, issueSkipped, rows),
    ticketsSection(p, names),
    languagesSection(p),
    securitySection(p, dir, box),
    gallerySection(p, dir, box, names),
    technicalSection(p, dir, jiraDraft, box, overall),
  ].join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh}
<title>${esc(app ? `${app} acceptance test` : 'Acceptance test')} · ${esc(p.batch)}</title>
<style>
  :root { --bg:#f5f6f8; --card:#fff; --text:#16191d; --muted:#5d6672; --line:#e1e4e9; --ok:#17803d; --ok-bg:#e6f4ea; --bad:#c0352b; --bad-bg:#fbe9e7; --warn:#9a5b00; --warn-bg:#fdf1dc; --run:#1f5fd6; --run-bg:#e8effc; --none:#6b7380; --none-bg:#eef0f3; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1216; --card:#171b21; --text:#e8ebef; --muted:#9aa4b2; --line:#2a3039; --ok:#57c779; --ok-bg:#143220; --bad:#ff7b6e; --bad-bg:#3a1a17; --warn:#f0b14f; --warn-bg:#3a2a10; --run:#7aa7ff; --run-bg:#172744; --none:#9aa4b2; --none-bg:#222831; } }
  * { box-sizing:border-box; }
  body { margin:0; font:15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  main { max-width:1180px; margin:0 auto; padding:20px 16px 40px; }
  header.top { display:flex; flex-wrap:wrap; gap:4px 16px; align-items:baseline; justify-content:space-between; margin-bottom:14px; }
  header.top h1 { font-size:22px; margin:0; }
  .share { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin:0 0 10px; }
  .btn { display:inline-block; font-size:13px; font-weight:600; text-decoration:none; border:1px solid var(--line); border-radius:8px; padding:5px 12px; background:var(--card); color:var(--run); }
  .btn:hover { background:var(--run-bg); }
  nav.jump { display:flex; flex-wrap:wrap; gap:6px 16px; font-size:14px; margin:0 0 6px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px 18px; margin:14px 0; }
  .card h2 { font-size:17px; margin:0 0 6px; display:inline; }
  .card h3 { font-size:15px; margin:18px 0 6px; }
  .card h4 { font-size:14px; margin:14px 0 6px; }
  details > summary { cursor:pointer; list-style:none; display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  details > summary::-webkit-details-marker { display:none; }
  details > summary::before { content:'▸'; color:var(--muted); font-size:12px; }
  details[open] > summary::before { content:'▾'; }
  .meta { color:var(--muted); font-size:13px; }
  .pill { background:var(--none-bg); color:var(--muted); border-radius:999px; padding:1px 9px; font-size:12px; font-weight:600; }
  .status { display:grid; grid-template-columns:1fr auto; gap:16px; align-items:center; border-radius:12px; padding:18px 20px; margin:14px 0; border:1px solid var(--line); background:var(--card); border-left:6px solid var(--run); }
  .status.ok { border-left-color:var(--ok); } .status.bad { border-left-color:var(--bad); } .status.warn { border-left-color:var(--warn); }
  .status h2 { margin:0; font-size:22px; } .status p { margin:2px 0 8px; font-size:16px; }
  .counters { display:flex; gap:10px; flex-wrap:wrap; }
  .counter { min-width:104px; border-radius:10px; padding:8px 12px; background:var(--none-bg); font-size:13px; }
  .counter b { display:block; font-size:24px; line-height:1.2; }
  .counter.ok { background:var(--ok-bg); } .counter.ok b { color:var(--ok); }
  .counter.bad { background:var(--bad-bg); } .counter.bad b { color:var(--bad); }
  .counter.warn { background:var(--warn-bg); } .counter.warn b { color:var(--warn); }
  .counter.run { background:var(--run-bg); } .counter.run b { color:var(--run); }
  a.counter.bugs { background:var(--card); border:1px solid var(--line); color:var(--text); text-decoration:none; } a.counter.bugs b { color:var(--bad); } a.counter.bugs:hover { border-color:var(--run); }
  .bar { height:8px; background:var(--none-bg); border-radius:4px; overflow:hidden; max-width:420px; }
  .bar span { display:block; height:100%; background:var(--run); }
  .chip { display:inline-block; white-space:nowrap; font-weight:600; font-size:13px; border-radius:999px; padding:2px 10px; text-decoration:none; }
  .chip.skipped { background:transparent; color:var(--muted); border:1px dashed var(--line); }
  .chip.pass, .chip.ok { background:var(--ok-bg); color:var(--ok); }
  .chip.fail, .chip.bad { background:var(--bad-bg); color:var(--bad); }
  .chip.blocked, .chip.warn { background:var(--warn-bg); color:var(--warn); }
  .chip.none { background:var(--none-bg); color:var(--none); }
  .chip.run { background:var(--run-bg); color:var(--run); }
  .tag { font-size:11px; font-weight:600; color:var(--run); background:var(--run-bg); border-radius:4px; padding:1px 6px; margin-left:6px; white-space:nowrap; }
  table { width:100%; border-collapse:collapse; margin-top:8px; }
  th, td { text-align:left; padding:8px 10px; border-top:1px solid var(--line); vertical-align:top; }
  thead th { font-size:13px; color:var(--muted); font-weight:600; border-top:0; }
  .scroll { overflow-x:auto; }
  .why { font-size:12px; color:var(--muted); margin-top:3px; }
  td.why ul { margin:0; padding-left:16px; font-size:13px; }
  .legend { list-style:none; padding:0; margin:12px 0 0; font-size:13px; color:var(--muted); display:flex; flex-wrap:wrap; gap:8px 22px; }
  .legend li { display:flex; align-items:center; gap:8px; white-space:nowrap; }
  .legend { margin:6px 0 12px; }
  .jlist { border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  details.jrow + details.jrow { border-top:1px solid var(--line); }
  details.jrow > summary, details.prow > summary { display:grid; grid-template-columns:minmax(220px,1fr) auto 20px; gap:12px; align-items:center; padding:12px 14px; }
  details.jrow > summary::before, details.prow > summary::before, details.pgroup > summary::before { content:none; }
  details.jrow > summary:hover, details.prow > summary:hover { background:var(--bg); }
  details.jrow[open] > summary { background:var(--bg); border-bottom:1px solid var(--line); }
  .jname { font-weight:600; }
  .jplaces { display:flex; flex-wrap:wrap; gap:6px; justify-content:flex-end; }
  .dot-pill { display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--muted); border:1px solid var(--line); border-radius:999px; padding:2px 10px 2px 8px; white-space:nowrap; background:var(--card); }
  .dot-pill i { width:8px; height:8px; border-radius:50%; background:var(--none); }
  .dot-pill.pass i { background:var(--ok); } .dot-pill.fail i { background:var(--bad); } .dot-pill.blocked i { background:var(--warn); }
  .dot-pill.skipped { border-style:dashed; } .dot-pill.skipped i { background:transparent; border:1px solid var(--muted); }
  .chev { width:8px; height:8px; border-right:2px solid var(--muted); border-bottom:2px solid var(--muted); transform:rotate(-45deg); justify-self:center; transition:transform .15s; }
  details[open] > summary .chev { transform:rotate(45deg); }
  .jbody { padding:14px; display:grid; gap:12px; }
  .release { display:block; border-left-width:6px; }
  .release .ask { font-size:12px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; color:var(--muted); }
  .release h2 { font-size:28px; line-height:1.2; margin:6px 0 4px; }
  .release p { margin:0 0 14px; max-width:780px; color:var(--text); }
  .progress .pline { display:flex; flex-wrap:wrap; justify-content:space-between; gap:6px 16px; font-size:14px; margin-bottom:8px; }
  .sbar { display:flex; height:12px; border-radius:6px; overflow:hidden; background:var(--none-bg); }
  .sbar .seg.ok, .slegend i.ok { background:var(--ok); } .sbar .seg.bad, .slegend i.bad { background:var(--bad); } .sbar .seg.warn, .slegend i.warn { background:var(--warn); } .slegend i.muted { background:#c4cad3; }
  .slegend { list-style:none; padding:0; margin:10px 0 0; display:flex; flex-wrap:wrap; gap:6px 20px; font-size:14px; }
  .slegend li { display:flex; align-items:center; gap:6px; } .slegend i { width:10px; height:10px; border-radius:3px; display:inline-block; }
  .bugs .bhead { display:flex; flex-wrap:wrap; gap:6px 16px; align-items:baseline; justify-content:space-between; }
  .bugcards { display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:10px; margin:12px 0 4px; }
  .bugcard { display:flex; flex-direction:column; gap:2px; border:1px solid var(--line); border-radius:12px; padding:14px 16px; text-decoration:none; color:var(--text); }
  .bugcard b { font-size:28px; line-height:1.1; } .bugcard > span:not(.meta) { font-weight:600; }
  .bugcard.critical.has { background:var(--bad-bg); border-color:var(--bad); } .bugcard.critical.has b { color:var(--bad); }
  .bugcard.major.has { background:var(--warn-bg); } .bugcard.major.has b { color:var(--warn); }
  .bugcard:hover { border-color:var(--run); }
  .gates .bhead { display:flex; flex-wrap:wrap; gap:6px 16px; align-items:baseline; justify-content:space-between; }
  .gates .bhead h2 { margin:0; }
  .pill.ok { background:var(--ok-bg); color:var(--ok); }
  .pill.bad { background:var(--bad-bg); color:var(--bad); }
  .gatelist { list-style:none; padding:0; margin:8px 0 0; }
  .gatelist li { display:flex; flex-wrap:wrap; align-items:center; gap:4px 12px; padding:9px 0; border-top:1px solid var(--line); }
  .gatelist li:first-child { border-top:0; }
  .gatelist i { font-style:normal; font-weight:700; width:22px; height:22px; border-radius:50%; display:inline-flex; align-items:center; justify-content:center; font-size:12px; flex:none; }
  .gatelist .met i { background:var(--ok-bg); color:var(--ok); }
  .gatelist .unmet i { background:var(--bad-bg); color:var(--bad); }
  .gatelist strong { flex:1 1 260px; }
  .gatelist .why { color:var(--muted); }
  .gatelist .unmet .why { color:var(--bad); }
  .sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; }
  .fixlist { list-style:none; padding:0; margin:6px 0 10px; display:grid; gap:8px; }
  .fix { display:flex; gap:12px; align-items:flex-start; padding:10px 12px; border-radius:10px; background:var(--bg); }
  .fix.critical { background:var(--bad-bg); } .fix.major { background:var(--warn-bg); }
  .fix > .sev { flex:none; } .fix a { color:var(--text); }
  .more { font-weight:600; font-size:14px; }
  .jmapwrap { display:flex; flex-wrap:wrap; gap:16px; align-items:flex-start; }
  .jmap { flex:999 1 540px; min-width:0; }
  .jpanel { flex:1 1 400px; min-width:0; position:sticky; top:12px; max-height:calc(100vh - 24px); overflow:auto; }
  .jmapwrap.wide .jmap { display:none; }
  .jmapwrap.wide .jpanel { flex-basis:100%; position:static; max-height:none; overflow:visible; }
  .jmapwrap.wide .jpanel .aspect { grid-template-columns:120px 130px minmax(0,1fr); }
  .jmapwrap.wide .jpanel .anote { grid-column:auto; }
  .hright { display:inline-flex; gap:8px; align-items:center; }
  .widen { font:inherit; font-size:12.5px; font-weight:600; color:var(--run); background:var(--card); border:1px solid var(--line); border-radius:7px; padding:3px 10px; cursor:pointer; }
  .jfilters { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:10px; }
  .sr { position:absolute; opacity:0; width:1px; height:1px; }
  .jfilters label { cursor:pointer; font-size:13px; font-weight:600; border:1px solid var(--line); border-radius:999px; padding:7px 14px; background:var(--card); }
  .jfilters .sr:checked + label { background:var(--text); color:var(--card); border-color:var(--text); }
  .jfilters .sr:focus-visible + label { outline:2px solid var(--run); outline-offset:2px; }
  .jmap:has(#jf-hb:checked) tbody tr:not(.hb), .jmap:has(#jf-hc:checked) tbody tr:not(.hc), .jmap:has(#jf-key:checked) tbody tr:not(.key) { display:none; }
  table.jgrid th[scope="row"] { min-width:180px; } table.jgrid th[scope="row"] .meta { display:block; font-weight:400; }
  table.jgrid td { padding:6px; }
  .cell { display:flex; align-items:center; justify-content:center; min-height:34px; min-width:92px; padding:4px 8px; border-radius:8px; font-size:13px; font-weight:600; text-decoration:none; white-space:nowrap; background:var(--none-bg); color:var(--none); border:1px solid transparent; }
  .legend .cell { display:inline-flex; min-height:24px; min-width:0; }
  .cell.pass { background:var(--ok-bg); color:var(--ok); } .cell.fail { background:var(--bad-bg); color:var(--bad); }
  .cell.fail.major { border-color:var(--warn); } .cell.fail.critical { background:var(--bad); color:#fff; }
  .cell.blocked { background:var(--warn-bg); color:var(--warn); } .cell.walk { background:transparent; border:1px dashed var(--line); }
  .cell.skipped { background:transparent; border:1px dashed var(--line); } .cell.planned { background:transparent; font-weight:400; }
  a.cell:hover, a.cell.sel { outline:2px solid var(--run); outline-offset:1px; }
  .cellpanel { display:none; } .cellpanel.on, .cellpanel:target { display:block; }
  .jpanel.js .cellpanel:target:not(.on) { display:none; }
  .jpanel:has(.cellpanel.on) .jhint, .jpanel:has(.cellpanel:target) .jhint { display:none; }
  .jpanel .aspect { grid-template-columns:110px minmax(0,1fr); } .jpanel .anote { grid-column:1 / -1; }
  .pad { padding:8px 14px; margin:0; }
  .needtag { font-size:11px; font-weight:600; color:var(--warn); background:var(--warn-bg); border-radius:4px; padding:1px 6px; margin-left:6px; white-space:nowrap; cursor:help; }
  p.steps { margin:0; font-size:14px; } p.steps .meta { margin-right:6px; } .arrow { color:var(--muted); margin:0 4px; }
  section.place { border:1px solid var(--line); border-radius:10px; overflow:hidden; background:var(--card); }
  section.place > header { display:flex; justify-content:space-between; align-items:center; padding:8px 14px; background:var(--bg); border-bottom:1px solid var(--line); border-left:4px solid var(--none); }
  section.place.pass > header { border-left-color:var(--ok); } section.place.fail > header { border-left-color:var(--bad); }
  section.place.blocked > header { border-left-color:var(--warn); }
  .pad { padding:10px 14px; margin:0; }
  .aspects { display:grid; }
  .aspect { display:grid; grid-template-columns:120px 130px minmax(0,1fr); gap:12px; padding:10px 14px; align-items:start; }
  .aspect + .aspect { border-top:1px solid var(--line); }
  .aname { font-weight:600; font-size:14px; }
  .mark { display:inline-block; font-size:13px; font-weight:600; }
  .mark::before { content:''; display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; background:var(--none); vertical-align:1px; }
  .mark.pass { color:var(--ok); } .mark.pass::before { background:var(--ok); }
  .mark.fail { color:var(--bad); } .mark.fail::before { background:var(--bad); }
  .mark.blocked { color:var(--warn); } .mark.blocked::before { background:var(--warn); }
  .mark.na { color:var(--muted); font-weight:500; } .mark.na::before { background:transparent; border:1px solid var(--muted); }
  .anote p { margin:0 0 6px; font-size:14px; }
  .report { font-size:14px; }
  .report .rsum { font-size:15.5px; font-weight:600; margin:0 0 8px; line-height:1.35; }
  .report h5 { font-size:11.5px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); margin:14px 0 4px; }
  .report ul { margin:0; padding-left:18px; } .report li { margin:2px 0; }
  .report q { quotes:none; background:var(--none-bg); border-radius:4px; padding:0 4px; unicode-bidi:isolate; }
  .rsteps { list-style:none; margin:0; padding:0; }
  .rsteps li { display:flex; gap:8px; padding:4px 0; border-bottom:1px solid var(--line); }
  .rsteps li.grp { font-weight:600; color:var(--muted); border:0; padding:8px 0 0; }
  .rsteps .num { flex:0 0 20px; height:20px; border-radius:50%; background:var(--run-bg); color:var(--run); font-size:11.5px; font-weight:700; display:flex; align-items:center; justify-content:center; margin-top:1px; }
  .rea { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; margin-top:12px; }
  .rea > div { border:1px solid var(--line); border-radius:8px; padding:8px 12px; }
  .rea h5 { margin-top:0; } .rea > div, .rea li { color:var(--text); } .ract.ok { background:var(--ok-bg); } .ract.bad { background:var(--bad-bg); } .ract.warn { background:var(--warn-bg); }
  .rrules { border-collapse:collapse; width:100%; } .rrules td { padding:4px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  .rrules td.ref { font-weight:600; white-space:nowrap; color:var(--run); }
  .rnote summary { cursor:pointer; color:var(--muted); font-size:13px; margin-top:10px; } .rnote p { color:var(--muted); font-size:13px; }
  .rowfacts { display:grid; gap:8px; padding:10px 14px; border-bottom:1px solid var(--line); background:var(--bg); font-size:14px; }
  dl.tdata { display:flex; flex-wrap:wrap; gap:6px; margin:4px 0 0; }
  dl.tdata > div { display:flex; gap:6px; border:1px solid var(--line); border-radius:8px; padding:2px 8px; background:var(--card); }
  dl.tdata dt { color:var(--muted); margin:0; } dl.tdata dd { margin:0; font-weight:600; }
  .found ul { list-style:none; margin:4px 0 0; padding:0; display:grid; gap:4px; }
  .found a, .pmain a { color:var(--run); text-decoration:none; } .found a:hover, .pmain a:hover { text-decoration:underline; }
  .flash { outline:3px solid var(--run); outline-offset:2px; transition:outline-color 1.4s; }
  details.pgroup { margin-top:14px; }
  details.pgroup > summary { display:flex; gap:10px; align-items:center; padding:6px 0; }
  details.pgroup > summary .sev { font-size:13px; }
  details.pgroup > summary .chev { margin-left:4px; }
  .plist { border:1px solid var(--line); border-radius:10px; overflow:hidden; margin-top:6px; }
  details.prow { border-left:4px solid var(--warn); }
  details.prow.critical { border-left-color:var(--bad); } details.prow.major { border-left-color:#e07a2e; }
  details.prow + details.prow { border-top:1px solid var(--line); }
  details.prow[open] > summary { background:var(--bg); }
  .pmain { display:grid; gap:2px; } .pmain strong { font-weight:600; font-size:14px; }
  .pcount { white-space:nowrap; }
  .pbody { padding:4px 14px 14px; }
  dl.facts2 { display:grid; grid-template-columns:130px minmax(0,1fr); gap:6px 12px; margin:8px 0 10px; font-size:14px; }
  dl.facts2 dt { color:var(--muted); font-size:13px; } dl.facts2 dd { margin:0; }
  ul.plain { margin:6px 0; padding-left:18px; } ul.plain li { margin:3px 0; }
  .sev { font-size:12px; font-weight:700; margin-right:6px; text-transform:uppercase; letter-spacing:.02em; }
  .sev.critical, .sev.major, .sev.high { color:var(--bad); } .sev.minor, .sev.warning { color:var(--warn); }
  .st { font-size:12px; font-weight:600; margin-right:6px; }
  .st.pass { color:var(--ok); } .st.fail { color:var(--bad); } .st.blocked, .st.none { color:var(--warn); }
  .evidence { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:4px; }
  .thumb img { display:block; border:1px solid var(--line); border-radius:6px; background:#000; object-fit:contain; }
  .thumb.small img { height:72px; } .thumb.medium img { height:140px; } .thumb.large img { width:100%; height:200px; }
  .thumb.large { display:block; }
  .clip.small { height:72px; } .clip.medium { height:140px; } .clip.large { width:100%; height:200px; }
  .file { font-size:13px; }
  .gone { color:var(--bad); font-size:12px; }
  .needs { border-color:var(--warn); border-left:6px solid var(--warn); }
  ul.asks { list-style:none; padding:0; margin:10px 0 0; display:grid; gap:10px; }
  ul.asks li { border-top:1px solid var(--line); padding-top:10px; }
  ul.asks li:first-child { border-top:0; padding-top:0; }
  ul.asks p { margin:0 0 2px; }
  .blocker { border-color:var(--bad); border-left:6px solid var(--bad); }
  .gallery { display:grid; grid-template-columns:repeat(auto-fill, minmax(150px,1fr)); gap:10px; margin:6px 0 10px; }
  .shot { margin:0; } .shot figcaption { font-size:12px; padding:4px 2px; word-break:break-word; }
  .shot .missing { height:200px; display:flex; align-items:center; justify-content:center; color:var(--bad); border:1px dashed var(--line); border-radius:6px; }
  .checklist { list-style:none; padding:0; margin:0; display:grid; grid-template-columns:repeat(auto-fill, minmax(320px,1fr)); gap:6px 16px; }
  .checklist li { display:flex; gap:8px; padding:4px 0; }
  .checklist li .mark { font-weight:700; width:14px; }
  .checklist li .detail { color:var(--muted); font-size:12px; word-break:break-word; }
  .ok { color:var(--ok); } .bad { color:var(--bad); } .muted { color:var(--muted); }
  button { font:inherit; padding:6px 14px; border-radius:8px; border:1px solid var(--line); background:var(--ok); color:#fff; }
  button[disabled] { background:var(--none-bg); color:var(--muted); cursor:not-allowed; }
  .tech { background:transparent; }
  details.sub { border-top:1px solid var(--line); padding:10px 0; }
  .facts { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:10px; margin:10px 0; }
  .facts b { display:block; font-weight:600; word-break:break-word; font-size:14px; }
  pre.draft { white-space:pre-wrap; background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:8px 10px; font:12px/1.45 ui-monospace, Menlo, monospace; }
  a { color:var(--run); }
  .lightbox { display:none; position:fixed; inset:0; background:rgba(0,0,0,.9); z-index:10; padding:44px 16px 16px; text-align:center; }
  .lightbox:target { display:block; }
  .lightbox img { max-width:100%; max-height:calc(100vh - 120px); object-fit:contain; }
  .lightbox p { color:#eee; font-size:14px; }
  .lightbox .close { position:absolute; top:8px; right:18px; color:#fff; font-size:24px; text-decoration:none; }
  @media (max-width:760px) { .aspect { grid-template-columns:1fr; } details.jrow > summary, details.prow > summary { grid-template-columns:1fr 20px; } .jplaces, .pcount { grid-column:1; justify-content:flex-start; } dl.facts2 { grid-template-columns:1fr; } .status { grid-template-columns:1fr; } .facts { grid-template-columns:repeat(2, minmax(0,1fr)); } }
</style>
</head>
<body><main>
  <header class="top">
    <div><h1>${esc(app ? `${app} acceptance test` : 'Acceptance test')}</h1>
      <div class="meta">${esc(subject)} · test server: ${esc(p.env || '?')}</div>
      ${devices.length ? `<div class="meta tested">Tested on: ${devices.map(d => esc(deviceLine(d))).join(' — ')}</div>` : ''}</div>
    <div class="meta">Updated ${esc(when(p.updatedAt))}${p.status === 'done' ? ' · finished' : ' · this page refreshes by itself'}</div>
  </header>
  ${live ? `<div class="share"><span class="meta">Share</span><a class="btn" href="/export/summary" download>Summary for product</a><a class="btn" href="/export/qa" download>Everything for QA (zip)</a></div>` : ''}
  <nav class="jump">${record && live ? '<a href="/record"><strong>Record a result</strong></a>' : ''}${rows.length ? '<a href="#journeys">Journeys</a>' : ''}<a href="#issues">Problems</a>${tickets.length ? '<a href="#tickets">Tickets</a>' : ''}${p.security ? '<a href="#security">Security</a>' : ''}<a href="#screenshots">Screenshots</a><a href="#details">Technical details</a></nav>
  ${body}
  <p class="meta">${p.status === 'done' ? 'Testing finished. The full report is report.md in this folder.' : 'Results are final only when testing finishes.'} Nothing is posted to Jira from this page.</p>
  ${box.html()}
<script>
// Links between a journey result and its problems open the closed sections
// on the way, and survive the page's own refresh through the address hash.
(function () {
  // The journey map's side panel shows one check at a time.
  var panel = document.querySelector('.jpanel');
  function select(el, quiet) {
    var all = document.querySelectorAll('.cellpanel.on, a.cell.sel');
    for (var i = 0; i < all.length; i++) all[i].classList.remove('on', 'sel');
    el.classList.add('on');
    var cell = document.querySelector('a.cell[href="#' + el.id + '"]');
    if (cell) cell.classList.add('sel');
    if (!quiet && window.matchMedia('(max-width: 900px)').matches) el.scrollIntoView({ block: 'start' });
  }
  if (panel) {
    // "Full view" gives a write-up the whole width: the map hides until
    // "Back to the map".
    panel.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.widen');
      if (!b) return;
      var wrap = panel.closest('.jmapwrap');
      var on = wrap && wrap.classList.toggle('wide');
      var all = panel.querySelectorAll('.widen');
      for (var i = 0; i < all.length; i++) { all[i].textContent = on ? 'Back to the map' : 'Full view'; all[i].setAttribute('aria-pressed', on ? 'true' : 'false'); }
      if (on) panel.scrollIntoView({ block: 'start' });
    });
    panel.classList.add('js');
    var first = panel.querySelector('.cellpanel.fail') || panel.querySelector('.cellpanel.blocked') || panel.querySelector('.cellpanel.pass');
    if (first && !(location.hash && location.hash.indexOf('#row-') === 0)) select(first, true);
  }
  function openTo(hash) {
    var el = hash && hash.length > 1 && document.getElementById(hash.slice(1));
    if (!el) return;
    for (var d = el; d; d = d.parentElement) if (d.tagName === 'DETAILS') d.open = true;
    if (el.classList.contains('cellpanel')) { select(el); return; }
    el.scrollIntoView({ block: 'start' });
    el.classList.add('flash');
    setTimeout(function () { el.classList.remove('flash'); }, 1600);
  }
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href^="#row-"], a[href^="#issue-"]');
    if (!a) return;
    e.preventDefault();
    history.replaceState(null, '', a.getAttribute('href'));
    openTo(a.getAttribute('href'));
  });
  openTo(location.hash);
})();
</script>
</main></body>
</html>
`;
}

module.exports = { gatesFor, bugGroups, issueRow, rowData, render, esc, href, collectShots, humanize, language, place, platform, testedOn, useDevices, deviceLine, when, journeyData, journeyNames, issueParts, statusOf, counters, STATUS, SEVERITY, AXIS, IMAGE, VIDEO, isLocal };
