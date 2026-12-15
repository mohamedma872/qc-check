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
//   summary          everything report.md says up front: overall, totals,
//                    times, and links to report.md, report.json, Jira drafts
//   tickets          one row per ticket with progress, verdict and why
//   issues           grouped by category, each with its evidence
//   screenshots      every image and recording in the run, grouped by
//                    ticket and labelled with the check or issue it proves;
//                    a click opens it full size
//   ticket details   criteria, checks, issues, evidence and the draft Jira
//                    comment per ticket
//   not counted      issues whose evidence is gone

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
    if (VIDEO.test(rel)) return `<video class="clip" src="${href(rel)}" controls preload="metadata" title="${name}"></video>`;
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
    for (const c of t.checks) for (const rel of c.evidence || []) add(rel, k, `${c.id} ${c.title || c.criterion || ''}`.trim(), c.status);
    for (const i of t.issues) for (const rel of i.evidence || []) add(rel, k, `${i.id} ${i.title}`, i.severity);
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
        add(rel, null, 'Not linked to a check or issue', 'unlinked');
      }
    }
  }
  return shots;
}

function gallerySection(p, dir) {
  const shots = collectShots(p, dir);
  const groups = [...p.order, null].map(k => ({ key: k, list: shots.filter(s => s.ticket === k) })).filter(g => g.list.length);
  let n = 0;
  const boxes = [];
  const body = groups.map(g => `
      <h3>${g.key ? esc(g.key) : 'Other captures'} <span class="pill">${g.list.length}</span></h3>
      <div class="gallery">${g.list.map((s) => {
        n += 1;
        const id = `shot-${n}`;
        const name = esc(path.basename(s.rel));
        const caption = `<figcaption><span class="st ${esc(s.status)}">${esc(s.status)}</span> ${s.labels.map(esc).join('<br>')}<div class="meta">${name}</div></figcaption>`;
        if (!s.there) return `<figure class="shot gone-shot"><div class="missing">File missing</div>${caption}</figure>`;
        if (VIDEO.test(s.rel)) return `<figure class="shot"><video src="${href(s.rel)}" controls preload="metadata"></video>${caption}</figure>`;
        boxes.push(`<div class="lightbox" id="${id}"><a class="close" href="#screenshots" aria-label="Close">✕</a><img src="${href(s.rel)}" alt="${name}"><p>${s.labels.map(esc).join(' · ')} <a href="${href(s.rel)}" target="_blank" rel="noopener">Open file</a></p></div>`);
        return `<figure class="shot"><a href="#${id}"><img src="${href(s.rel)}" alt="${name}" loading="lazy"></a>${caption}</figure>`;
      }).join('')}
      </div>`).join('');
  return `
  <section class="card" id="screenshots"><h2>Screenshots and recordings <span class="pill">${shots.length}</span></h2>
    <p class="meta">Every capture in this run, grouped by ticket. Click a screenshot to see it full size.</p>
    ${shots.length ? body : '<p class="meta">No screenshots or recordings yet.</p>'}
    ${boxes.join('')}</section>`;
}

function reportSection(p, dir, overall, c) {
  const files = [['report.md', 'Report (Markdown)'], ['report.json', 'Report (JSON)'], ['progress.json', 'Raw progress']]
    .filter(([f]) => !dir || fs.existsSync(path.join(dir, f)))
    .map(([f, label]) => `<a href="${href(f)}" target="_blank" rel="noopener">${label}</a>`);
  const drafts = p.order.filter(k => !dir || fs.existsSync(path.join(dir, 'jira', `${k}.md`)))
    .map(k => `<a href="${href(`jira/${k}.md`)}" target="_blank" rel="noopener">${esc(k)}</a>`);
  const left = c.running + c.queued;
  return `
  <section class="card" id="summary"><h2>Summary</h2>
    <p><span class="badge ${overall === 'PASS' ? 'ok' : overall === 'FAIL' ? 'bad' : overall === 'BLOCKED' ? 'warn' : 'run'}">Overall: ${esc(overall)}</span>
      ${c.accepted} accepted, ${c.rejected} rejected, ${c.needsHuman} need a person${left ? `, ${left} not finished` : ''}.</p>
    <div class="facts">
      <div><span class="meta">Environment</span><b>${esc(p.env || '?')}</b></div>
      <div><span class="meta">Started</span><b>${esc(p.startedAt)}</b></div>
      <div><span class="meta">${p.status === 'done' ? 'Finished' : 'Last update'}</span><b>${esc(p.updatedAt)}</b></div>
      <div><span class="meta">Tickets</span><b>${p.order.length}</b></div>
    </div>
    <p class="meta">${files.length ? `Files: ${files.join(' · ')}` : 'report.md is written when the batch finishes.'}${drafts.length ? ` · Draft Jira comments: ${drafts.join(', ')}` : ''}</p></section>`;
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
          <strong>${esc(i.ticket)}</strong> <span class="meta">${esc(i.id)}</span> ${esc(i.title)}
          ${i.expected || i.actual ? `<div class="meta">${i.expected ? `Expected: ${esc(i.expected)}` : ''}${i.expected && i.actual ? ' · ' : ''}${i.actual ? `Actual: ${esc(i.actual)}` : ''}</div>` : ''}
          <div class="evidence">${evidenceLinks(i.evidence, dir)}</div></li>`).join('')}
      </ul>`).join('')
    : '<p class="meta">No issues with evidence yet.</p>';
  const gone = dropped.length
    ? `<h3>Not counted <span class="pill">${dropped.length}</span></h3><p class="meta">Recorded, but their evidence is no longer on disk, so they are not issues.</p><ul class="reasons">${dropped.map(i => `<li>${esc(`${i.ticket} ${i.id}: ${i.title}`)}</li>`).join('')}</ul>`
    : '';
  return `
  <section class="card" id="issues"><h2>Issues by category</h2>
    <p class="meta">No evidence, no issue: every issue here links the files that prove it.</p>${body}${gone}</section>`;
}

function languagesSection(p) {
  // eslint-disable-next-line global-require
  const { languageCoverage, cellText } = require('./uat.js');
  const lc = languageCoverage(p);
  if (!lc) return '';
  const head = lc.locales.map(l => `<th>${esc(l)}${lc.rtl.includes(l) ? ' <span class="meta">RTL</span>' : ''}</th>`).join('');
  const rows = lc.rows.map(r => `<tr><td><a href="#t-${esc(r.key)}">${esc(r.key)}</a></td>${lc.locales.map((l) => {
    const c = r.cells[l];
    const cls = c.fail ? 'fail' : c.blocked ? 'blocked' : c.pass ? 'pass' : 'none';
    return `<td><span class="st ${cls}">${esc(cellText(c))}</span></td>`;
  }).join('')}<td>${r.issues}</td></tr>`).join('');
  return `
  <section class="card" id="languages"><h2>Languages</h2>
    <p class="meta">Every ticket is checked in each language; ${esc(lc.main)} is the main one. A ticket with no check in a language needs a person.</p>
    <table><thead><tr><th>Ticket</th>${head}<th>Language issues</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function securitySection(p, dir) {
  const sum = p.security;
  if (!sum || (!(sum.results || []).length && !(sum.errors || []).length)) return '';
  // eslint-disable-next-line global-require
  const { byOwasp } = require('./uat-security.js');
  const live = (sum.results || []).filter(r => !dir || ((r.evidence || []).length && fs.existsSync(path.join(dir, r.evidence[0]))));
  const rows = live.map(r => {
    const app = [r.app && r.app.name, r.app && r.app.version && `version ${r.app.version}`, r.app && r.app.build && `build ${r.app.build}`].filter(Boolean).join(', ');
    return `<tr><td>${esc(r.platform)}</td><td>${esc(r.file)}<div class="meta">${esc(app)}</div></td><td><strong>${r.score == null ? '?' : esc(r.score)}</strong>/100</td><td><span class="sev high">${r.counts.high} high</span> <span class="sev warning">${r.counts.warning} warning</span> <span class="meta">${r.counts.info} info</span></td><td class="evidence">${evidenceLinks(r.evidence, dir)}</td></tr>`;
  }).join('');
  const failed = (sum.errors || []).map(e => `<li><strong>${esc(e.platform)}</strong> ${esc(e.file)}: ${esc(e.error)}</li>`).join('');
  const groups = byOwasp(live).map(g => `
      <h3>${esc(g.label)} <span class="pill">${g.findings.length}</span></h3>
      <ul class="issues">${g.findings.map(f => `
        <li><span class="sev ${esc(f.severity)}">${esc(f.severity)}</span>
          <strong>${esc(f.platform)}</strong> ${esc(f.title)}
          <div class="meta">${esc(f.section)}${f.mapped ? ' · OWASP mapped from the section' : ''}${f.masvs ? ` · ${esc(f.masvs)}` : ''}${f.cwe ? ` · ${esc(f.cwe)}` : ''}</div></li>`).join('')}
      </ul>`).join('');
  return `
  <section class="card" id="security"><h2>Security (MobSF)</h2>
    <p class="meta">MobSF static scan of the build files, ${esc(sum.checkedAt)}. Grouped by ${esc(sum.owaspList || 'OWASP Mobile Top 10')}. It does not change the ticket verdicts.</p>
    ${rows ? `<table><thead><tr><th>Platform</th><th>File</th><th>Score</th><th>Findings</th><th>MobSF report</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
    ${failed ? `<h4>Not scanned</h4><ul class="reasons">${failed}</ul>` : ''}
    ${groups || (rows ? '<p class="meta">MobSF reported no high or warning findings.</p>' : '')}</section>`;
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
        <td>${t.issues.length}</td><td>${badge(t)}</td>
        <td class="why">${(t.reasons || []).length ? `<ul>${t.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : '<span class="meta">Not finished</span>'}</td></tr>`;
}

function ticketDetail(p, t, dir, jiraDraft) {
  const crit = t.criteria.map(cr => {
    const checks = t.checks.filter(c => c.criterion === cr.id);
    const res = checks.length ? checks.map(c => `<span class="st ${esc(c.status)}">${esc(c.id)}${c.locale ? ` [${esc(c.locale)}]` : ''} ${esc(c.status)}</span>${c.note ? `<div class="meta">${esc(c.note)}</div>` : ''}`).join(' ') : '<span class="st none">no check yet</span>';
    return `<tr><td>${esc(cr.id)}</td><td>${esc(cr.text)}<div class="meta">from ${esc(cr.source)}</div></td><td>${res}</td><td class="evidence">${evidenceLinks(checks.flatMap(c => c.evidence || []), dir)}</td></tr>`;
  }).join('');
  const other = t.checks.filter(c => !c.criterion).map(c => `<tr><td>${esc(c.id)}</td><td>${esc(c.title)}<div class="meta">${esc(c.kind)}${c.locale ? ` · ${esc(c.locale)}` : ''}${c.note ? ` · ${esc(c.note)}` : ''}</div></td><td><span class="st ${esc(c.status)}">${esc(c.status)}</span></td><td class="evidence">${evidenceLinks(c.evidence, dir)}</td></tr>`).join('');
  return `
  <details class="card" id="t-${esc(t.key)}">
    <summary><h3>${esc(t.key)} ${esc(t.title)}</h3> ${badge(t)}</summary>
    ${t.qaStatus ? `<p class="meta">QA sub-task: ${esc(t.qaStatus)}</p>` : ''}
    ${(t.reasons || []).length ? `<ul class="reasons">${t.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
    <table><thead><tr><th>Id</th><th>Acceptance criterion or check</th><th>Result</th><th>Evidence</th></tr></thead>
    <tbody>${crit}${other || ''}${crit || other ? '' : '<tr><td colspan="4" class="meta">Nothing checked yet.</td></tr>'}</tbody></table>
    ${t.issues.length ? `<h4>Issues</h4><table><thead><tr><th>Id</th><th>Issue</th><th>Severity</th><th>Evidence</th></tr></thead><tbody>${t.issues.map(i => `<tr><td>${esc(i.id)}</td><td>${esc(i.title)}<div class="meta">${esc(i.category)}${i.expected ? ` · Expected: ${esc(i.expected)}` : ''}${i.actual ? ` · Actual: ${esc(i.actual)}` : ''}</div></td><td><span class="sev ${esc(i.severity)}">${esc(i.severity)}</span></td><td class="evidence">${evidenceLinks(i.evidence, dir)}</td></tr>`).join('')}</tbody></table>` : ''}
    ${t.status === 'done' ? `<h4>Draft Jira comment</h4><pre class="draft">${esc(jiraDraft(p, t))}</pre><p class="meta">Posted only after approval, with uat.js publish --yes.</p>` : ''}
  </details>`;
}

function render(p, { dir = null, live = false, record = false } = {}) {
  // eslint-disable-next-line global-require
  const { counts, overallOf, CATEGORIES, jiraDraft } = require('./uat.js');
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
  .sev.critical, .sev.major, .sev.high { color:var(--bad); } .sev.minor, .sev.warning { color:var(--warn); }
  .st { font-size:12px; font-weight:600; margin-right:6px; }
  .st.pass { color:var(--ok); } .st.fail { color:var(--bad); } .st.blocked, .st.none { color:var(--warn); }
  .evidence { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-top:4px; }
  .thumb img { height:84px; border:1px solid var(--line); border-radius:4px; display:block; }
  .gone { color:var(--bad); font-size:12px; text-decoration:line-through; }
  .needs { border-color:var(--warn); }
  .needs ul, .reasons { margin:6px 0 0; padding-left:18px; }
  nav.jump { display:flex; flex-wrap:wrap; gap:6px 14px; font-size:13px; margin:-4px 0 4px; }
  a { color:var(--run); }
  .facts { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:10px; margin:8px 0; }
  .facts b { display:block; font-weight:600; word-break:break-word; }
  td.why ul { margin:0; padding-left:16px; font-size:12px; }
  .card h4 { font-size:13px; margin:14px 0 4px; }
  pre.draft { white-space:pre-wrap; background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:8px 10px; font:12px/1.45 ui-monospace, Menlo, monospace; }
  .gallery { display:grid; grid-template-columns:repeat(auto-fill, minmax(180px,1fr)); gap:12px; margin:6px 0 10px; }
  .shot { margin:0; border:1px solid var(--line); border-radius:8px; overflow:hidden; background:var(--bg); }
  .shot img, .shot video { width:100%; height:220px; object-fit:contain; display:block; background:#000; }
  .shot figcaption { padding:6px 8px; font-size:12px; word-break:break-word; }
  .shot .missing { height:220px; display:flex; align-items:center; justify-content:center; color:var(--bad); }
  .clip { height:120px; border:1px solid var(--line); border-radius:4px; }
  .st.running { color:var(--run); } .st.unlinked { color:var(--muted); } .st.critical, .st.major { color:var(--bad); } .st.minor { color:var(--warn); }
  .lightbox { display:none; position:fixed; inset:0; background:rgba(0,0,0,.88); z-index:10; padding:40px 16px 16px; text-align:center; }
  .lightbox:target { display:block; }
  .lightbox img { max-width:100%; max-height:calc(100vh - 110px); object-fit:contain; }
  .lightbox p { color:#eee; font-size:13px; }
  .lightbox .close { position:absolute; top:8px; right:16px; color:#fff; font-size:22px; text-decoration:none; }
  code { font-family:ui-monospace, Menlo, monospace; font-size:12px; }
  @media (max-width:700px) { .counters, .facts { grid-template-columns:repeat(2, minmax(0,1fr)); } td:nth-child(3), th:nth-child(3) { display:none; } }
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
  <nav class="jump">${record && live ? '<a href="/record"><strong>Record a result</strong></a>' : ''}<a href="#summary">Summary</a><a href="#tickets">Tickets</a>${p.languages && (p.languages.locales || []).length > 1 ? '<a href="#languages">Languages</a>' : ''}<a href="#issues">Issues</a><a href="#screenshots">Screenshots</a>${p.security ? '<a href="#security">Security</a>' : ''}<a href="#details">Ticket details</a></nav>
  ${setupSection(p)}
  <section class="counters" aria-label="Totals">
    <div class="counter ok"><b>${c.accepted}</b>✓ Accepted</div>
    <div class="counter bad"><b>${c.rejected}</b>✕ Rejected</div>
    <div class="counter warn"><b>${c.needsHuman}</b>! Needs a person</div>
    <div class="counter run"><b>${c.running}</b>◐ Running</div>
    <div class="counter"><b>${c.queued}</b>○ Queued</div>
  </section>
  ${reportSection(p, dir, overall, c)}
  ${needs}
  ${now}
  <section class="card" id="tickets"><h2>Tickets</h2>
    <table><thead><tr><th>Ticket</th><th>Title</th><th>App</th><th>Progress</th><th>Issues</th><th>Verdict</th><th>Why</th></tr></thead>
    <tbody>${p.order.map(k => ticketRow(p.tickets[k])).join('')}</tbody></table></section>
  ${languagesSection(p)}
  ${issuesSection(p, dir, CATEGORIES)}
  ${gallerySection(p, dir)}
  ${securitySection(p, dir)}
  <div id="details">${p.order.map(k => ticketDetail(p, p.tickets[k], dir, jiraDraft)).join('')}</div>
  ${recent ? `<section class="card"><h2>Recent activity</h2><ul class="reasons">${recent}</ul></section>` : ''}
  <p class="meta">${p.status === 'done' ? 'Batch finished. This page shows everything in report.md, which is in this folder.' : 'The verdicts are final only when each ticket is finished.'} Nothing is written to Jira from this page.</p>
</main></body>
</html>
`;
}

module.exports = { render, esc, collectShots };
