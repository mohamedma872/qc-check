'use strict';

// The UAT dashboard: one self-contained HTML page built from progress.json.
// uat.js rewrites dashboard.html on every change, and `uat.js serve` renders
// it per request so an open tab follows the run. Nothing here reaches the
// network: images and links point to evidence files in the batch folder.
//
// Screens, top to bottom:
//   run setup        the prerequisites checklist; the run is held while a
//                    required item is missing
//   header strip     batch, environment, overall state, last update
//   counters         Accepted, Rejected, Needs a person, Running, Queued
//   needs a person   what only a person can unblock
//   now running      the current step and its latest screenshot
//   tickets          one row per ticket with progress and verdict
//   issues           grouped by category, each with its evidence
//   ticket details   criteria, checks and evidence per ticket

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

const VERDICT_STYLE = {
  ACCEPT: { cls: 'ok', icon: '✓', word: 'Accepted' },
  REJECT: { cls: 'bad', icon: '✕', word: 'Rejected' },
  'NEEDS HUMAN': { cls: 'warn', icon: '!', word: 'Needs a person' },
};

function badge(t) {
  if (t.status === 'queued') return '<span class="badge muted">○ Queued</span>';
  if (t.status === 'running') return '<span class="badge run">◐ Running</span>';
  const v = VERDICT_STYLE[t.verdict] || VERDICT_STYLE['NEEDS HUMAN'];
  return `<span class="badge ${v.cls}">${v.icon} ${v.word}</span>`;
}

function evidenceLinks(list, dir) {
  return (list || []).map((rel) => {
    const there = !dir || fs.existsSync(path.join(dir, rel));
    const name = esc(path.basename(rel));
    if (!there) return `<span class="gone" title="file missing">${name} (missing)</span>`;
    if (IMAGE.test(rel)) return `<a class="thumb" href="${href(rel)}" target="_blank" rel="noopener"><img src="${href(rel)}" alt="${name}" loading="lazy"></a>`;
    return `<a href="${href(rel)}" target="_blank" rel="noopener">${name}</a>`;
  }).join(' ');
}

function setupSection(p) {
  const pre = p.prereqs;
  if (!pre) return '';
  const started = p.order.some(k => p.tickets[k].status !== 'queued');
  const groups = [];
  for (const i of pre.items) {
    let g = groups.find(x => x.name === i.group);
    if (!g) { g = { name: i.group, items: [] }; groups.push(g); }
    g.items.push(i);
  }
  const provided = pre.items.filter(i => i.status === 'provided').length;
  const rows = groups.map(g => `
      <h3>${esc(g.name)}</h3>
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
  const state = pre.ready
    ? '<p class="ready ok">✓ Ready: every required item is in. The run can start.</p>'
    : `<p class="ready bad">✕ Not ready: ${pre.missing.length} required item(s) missing. <code>qc-check run uat</code> stays held until they are in qc.uat.json.</p>`;
  return `
  <details class="card setup" ${pre.ready && started ? '' : 'open'}>
    <summary><h2>1. Run setup</h2><span class="pill">${provided} of ${pre.items.length} provided</span></summary>
    ${state}
    <button type="button" ${pre.ready ? '' : 'disabled aria-disabled="true"'} title="Start the batch from the terminal with qc-check run uat">${pre.ready ? 'Ready to start' : 'Start is held'}</button>
    <div class="groups">${rows}</div>
    <p class="meta">Checked ${esc(pre.checkedAt)}. Run <code>node qc/uat.js prereqs</code> to check again.</p>
  </details>`;
}

function issuesSection(p, dir, CATEGORIES) {
  const live = [];
  const dropped = [];
  for (const k of p.order) {
    for (const i of p.tickets[k].issues) {
      const ok = !dir || ((i.evidence || []).length && i.evidence.every(rel => fs.existsSync(path.join(dir, rel))));
      (ok ? live : dropped).push({ ...i, ticket: k });
    }
  }
  const sev = { critical: 0, major: 1, minor: 2 };
  const groups = {};
  for (const i of live) (groups[i.category] = groups[i.category] || []).push(i);
  const body = Object.keys(groups).length
    ? Object.entries(groups).map(([cat, list]) => `
      <h3>${esc(CATEGORIES[cat] || cat)} <span class="pill">${list.length}</span></h3>
      <ul class="issues">${list.sort((a, b) => sev[a.severity] - sev[b.severity]).map(i => `
        <li><span class="sev ${esc(i.severity)}">${esc(i.severity)}</span>
          <strong>${esc(i.ticket)}</strong> ${esc(i.title)}
          ${i.expected || i.actual ? `<div class="meta">${i.expected ? `Expected: ${esc(i.expected)}` : ''}${i.expected && i.actual ? ' · ' : ''}${i.actual ? `Actual: ${esc(i.actual)}` : ''}</div>` : ''}
          <div class="evidence">${evidenceLinks(i.evidence, dir)}</div></li>`).join('')}
      </ul>`).join('')
    : '<p class="meta">No issues with evidence yet.</p>';
  const gone = dropped.length
    ? `<p class="meta">${dropped.length} recorded issue(s) lost their evidence and are not counted: ${dropped.map(i => esc(`${i.ticket} ${i.title}`)).join('; ')}.</p>`
    : '';
  return `
  <section class="card"><h2>Issues by category</h2>
    <p class="meta">No evidence, no issue: every issue here links the files that prove it.</p>${body}${gone}</section>`;
}

function ticketRow(t) {
  const total = Math.max(t.criteria.length, 1) + t.checks.filter(c => !c.criterion).length;
  const done = t.checks.length;
  const pct = t.status === 'done' ? 100 : Math.min(95, Math.round((done / Math.max(total, 1)) * 100));
  const tally = ['pass', 'fail', 'blocked'].map(s => `${t.checks.filter(c => c.status === s).length} ${s}`).join(' · ');
  return `
      <tr><td><a href="#t-${esc(t.key)}">${esc(t.key)}</a></td><td>${esc(t.title)}</td><td>${esc(t.app)}</td>
        <td><div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>
          <div class="meta">${tally}</div></td>
        <td>${t.issues.length}</td><td>${badge(t)}</td></tr>`;
}

function ticketDetail(t, dir) {
  const crit = t.criteria.map(cr => {
    const checks = t.checks.filter(c => c.criterion === cr.id);
    const res = checks.length ? checks.map(c => `<span class="st ${esc(c.status)}">${esc(c.id)} ${esc(c.status)}</span>`).join(' ') : '<span class="st none">no check yet</span>';
    return `<tr><td>${esc(cr.id)}</td><td>${esc(cr.text)}<div class="meta">from ${esc(cr.source)}</div></td><td>${res}</td><td class="evidence">${evidenceLinks(checks.flatMap(c => c.evidence || []), dir)}</td></tr>`;
  }).join('');
  const other = t.checks.filter(c => !c.criterion).map(c => `<tr><td>${esc(c.id)}</td><td>${esc(c.title)}<div class="meta">${esc(c.kind)}${c.note ? ` · ${esc(c.note)}` : ''}</div></td><td><span class="st ${esc(c.status)}">${esc(c.status)}</span></td><td class="evidence">${evidenceLinks(c.evidence, dir)}</td></tr>`).join('');
  return `
  <details class="card" id="t-${esc(t.key)}">
    <summary><h3>${esc(t.key)} ${esc(t.title)}</h3> ${badge(t)}</summary>
    ${t.qaStatus ? `<p class="meta">QA sub-task: ${esc(t.qaStatus)}</p>` : ''}
    ${(t.reasons || []).length ? `<ul class="reasons">${t.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    <table><thead><tr><th>Id</th><th>Acceptance criterion or check</th><th>Result</th><th>Evidence</th></tr></thead>
    <tbody>${crit}${other || ''}${crit || other ? '' : '<tr><td colspan="4" class="meta">Nothing checked yet.</td></tr>'}</tbody></table>
  </details>`;
}

function render(p, { dir = null, live = false } = {}) {
  // eslint-disable-next-line global-require
  const { counts, overallOf, CATEGORIES } = require('./uat.js');
  const c = counts(p);
  const overall = p.status === 'done' ? overallOf(p) : 'IN PROGRESS';
  const open = p.needs.map((n, i) => ({ ...n, n: i + 1 })).filter(n => !n.resolved);
  const now = p.now && p.status !== 'done' ? `
  <section class="card now"><h2>Now running</h2>
    <p><strong>${esc(p.now.ticket)}</strong> ${esc(p.now.text)} <span class="meta">since ${esc(p.now.at)}</span></p>
    ${p.now.screenshot ? `<div class="evidence">${evidenceLinks([p.now.screenshot], dir)}</div>` : ''}</section>` : '';
  const needs = open.length ? `
  <section class="card needs"><h2>Needs a person <span class="pill">${open.length}</span></h2>
    <ul>${open.map(n => `<li><strong>${esc(n.ticket)}</strong> ${esc(n.note)} <span class="meta">#${n.n}, since ${esc(n.at)}</span></li>`).join('')}</ul></section>` : '';
  const recent = p.log.slice(-8).reverse().map(l => `<li><span class="meta">${esc(l.at.slice(11, 19))}</span> ${esc(l.text)}</li>`).join('');
  const refresh = p.status === 'done' ? '' : `<meta http-equiv="refresh" content="${live ? 5 : 15}">`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh}
<title>UAT ${esc(p.batch)}</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --text:#1b1f24; --muted:#5b6470; --line:#dfe3e8; --ok:#1a7f37; --bad:#c0392b; --warn:#b26a00; --run:#2563eb; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1216; --card:#171b21; --text:#e6e9ee; --muted:#9aa4b2; --line:#2a3039; --ok:#4cc26a; --bad:#ff6b5e; --warn:#f0a63a; --run:#6aa0ff; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  main { max-width:1180px; margin:0 auto; padding:16px; }
  header.strip { display:flex; flex-wrap:wrap; gap:8px 20px; align-items:baseline; margin-bottom:12px; }
  header.strip h1 { font-size:20px; margin:0; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; margin:12px 0; }
  .card h2 { font-size:16px; margin:0 0 8px; display:inline; }
  .card h3 { font-size:14px; margin:12px 0 6px; display:inline-block; }
  summary { cursor:pointer; list-style:none; display:flex; gap:10px; align-items:center; }
  summary::-webkit-details-marker { display:none; }
  .meta { color:var(--muted); font-size:12px; }
  .pill { background:var(--line); border-radius:999px; padding:1px 8px; font-size:12px; }
  .counters { display:grid; grid-template-columns:repeat(5, minmax(0,1fr)); gap:10px; }
  .counter { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 12px; }
  .counter b { display:block; font-size:26px; }
  .counter.ok b { color:var(--ok); } .counter.bad b { color:var(--bad); } .counter.warn b { color:var(--warn); } .counter.run b { color:var(--run); }
  .badge { white-space:nowrap; font-weight:600; font-size:12px; }
  .ok { color:var(--ok); } .bad { color:var(--bad); } .warn { color:var(--warn); } .run { color:var(--run); } .muted { color:var(--muted); }
  table { width:100%; border-collapse:collapse; margin-top:8px; }
  th, td { text-align:left; padding:6px 8px; border-top:1px solid var(--line); vertical-align:top; }
  th { font-size:12px; color:var(--muted); font-weight:600; }
  .bar { height:6px; background:var(--line); border-radius:3px; overflow:hidden; min-width:90px; }
  .bar span { display:block; height:100%; background:var(--run); }
  .checklist { list-style:none; padding:0; margin:0; display:grid; grid-template-columns:repeat(auto-fill, minmax(320px,1fr)); gap:6px 16px; }
  .checklist li { display:flex; gap:8px; padding:4px 0; }
  .checklist li .mark { font-weight:700; width:14px; }
  .checklist li strong { color:var(--text); font-weight:500; }
  .checklist li .detail { color:var(--muted); font-size:12px; word-break:break-word; }
  .ready { font-weight:600; margin:10px 0; }
  button { font:inherit; padding:6px 14px; border-radius:6px; border:1px solid var(--line); background:var(--ok); color:#fff; }
  button[disabled] { background:var(--line); color:var(--muted); cursor:not-allowed; }
  .issues { list-style:none; padding:0; margin:0; }
  .issues li { padding:8px 0; border-top:1px solid var(--line); }
  .sev { font-size:11px; text-transform:uppercase; font-weight:700; margin-right:6px; }
  .sev.critical, .sev.major { color:var(--bad); } .sev.minor { color:var(--warn); }
  .st { font-size:12px; font-weight:600; margin-right:6px; }
  .st.pass { color:var(--ok); } .st.fail { color:var(--bad); } .st.blocked, .st.none { color:var(--warn); }
  .evidence { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:4px; }
  .thumb img { height:84px; border:1px solid var(--line); border-radius:4px; display:block; }
  .gone { color:var(--bad); font-size:12px; text-decoration:line-through; }
  .needs { border-color:var(--warn); }
  .needs ul, .reasons { margin:6px 0 0; padding-left:18px; }
  code { font-family:ui-monospace, Menlo, monospace; font-size:12px; }
  @media (max-width:700px) { .counters { grid-template-columns:repeat(2, minmax(0,1fr)); } td:nth-child(3), th:nth-child(3) { display:none; } }
</style>
</head>
<body><main>
  <header class="strip">
    <h1>UAT ${esc(p.batch)}</h1>
    <span>Environment <strong>${esc(p.env || '?')}</strong></span>
    <span>${p.order.length} ticket(s)</span>
    <span class="badge ${overall === 'PASS' ? 'ok' : overall === 'FAIL' ? 'bad' : overall === 'BLOCKED' ? 'warn' : 'run'}">${esc(overall)}</span>
    <span class="meta">Updated ${esc(p.updatedAt)}${p.status === 'done' ? '' : ' · refreshes on its own'}</span>
  </header>
  ${setupSection(p)}
  <section class="counters" aria-label="Totals">
    <div class="counter ok"><b>${c.accepted}</b>✓ Accepted</div>
    <div class="counter bad"><b>${c.rejected}</b>✕ Rejected</div>
    <div class="counter warn"><b>${c.needsHuman}</b>! Needs a person</div>
    <div class="counter run"><b>${c.running}</b>◐ Running</div>
    <div class="counter"><b>${c.queued}</b>○ Queued</div>
  </section>
  ${needs}
  ${now}
  <section class="card"><h2>Tickets</h2>
    <table><thead><tr><th>Ticket</th><th>Title</th><th>App</th><th>Progress</th><th>Issues</th><th>Verdict</th></tr></thead>
    <tbody>${p.order.map(k => ticketRow(p.tickets[k])).join('')}</tbody></table></section>
  ${issuesSection(p, dir, CATEGORIES)}
  ${p.order.map(k => ticketDetail(p.tickets[k], dir)).join('')}
  ${recent ? `<section class="card"><h2>Recent activity</h2><ul class="reasons">${recent}</ul></section>` : ''}
  <p class="meta">${p.status === 'done' ? 'Batch finished. The full report is report.md in this folder.' : 'The verdicts are final only when each ticket is finished.'} Nothing is written to Jira from this page.</p>
</main></body>
</html>
`;
}

module.exports = { render, esc };
