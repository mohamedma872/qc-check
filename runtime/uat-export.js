'use strict';

// Sharing a UAT batch with people who were not at the run.
//
//   summary (for product)  one self-contained HTML file: the verdict, what
//                          needs a decision, every journey on every phone and
//                          language, and the serious problems with one
//                          screenshot each and the steps to see them again
//                          (from the row's write-up), built into the file. It opens
//                          anywhere, mails as one attachment and prints to
//                          PDF. No ids, logs or file names.
//   qa (for QA)            a zip with the full dashboard as index.html, the
//                          report (Markdown and JSON), the Jira drafts and all
//                          evidence (screenshots, recordings, event logs,
//                          security reports). Unzipped, it works offline.
//
// Exports are written to <batch>/exports/. Neither one holds credentials:
// event logs are redacted when collected, and the summary carries no logs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const D = require('./uat-dashboard.js');
const flows = require('./uat-funnels.js');

const { esc } = D;
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const MAX_EMBED = 2 * 1024 * 1024; // a screenshot bigger than this is left out of the summary
const EVIDENCE_DIRS = ['screenshots', 'recordings', 'events', 'security', 'jira'];

function slug(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'uat';
}

function embed(dir, rel) {
  const mime = MIME[path.extname(rel).toLowerCase()];
  const file = path.join(dir, rel);
  if (!mime || !fs.existsSync(file)) return null;
  const size = fs.statSync(file).size;
  if (size > MAX_EMBED) return null;
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}


// ------------------------------------------------------------------ summary

// How to see a problem again, from the write-up of the row it was found on:
// its preconditions and numbered steps. Rule and ticket references stay in the
// QA export; the summary carries no ids.
function reproduce(rep) {
  if (!rep) return '';
  const text = s => esc(String(s).replace(/`([^`]+)`/g, '"$1"'));
  const before = (rep.preconditions || []).length
    ? `<dt>Before you start</dt><dd><ul>${rep.preconditions.map(x => `<li>${text(x)}</li>`).join('')}</ul></dd>` : '';
  const steps = (rep.steps || []).filter(x => typeof x === 'string');
  // Numbers run on across groups; a group heading takes no number.
  let n = 0;
  const list = steps.length ? `<dt>Steps</dt><dd><ol>${rep.steps.map(x => (typeof x === 'string' ? `<li value="${n += 1}">${text(x)}</li>` : `<li class="grp">${text(x.group)}</li>`)).join('')}</ol></dd>` : '';
  return before + list;
}

function summary(p, dir) {
  // eslint-disable-next-line global-require
  const { counts, overallOf, CATEGORIES, issueSkipped } = require('./uat.js');
  const c = counts(p);
  const overall = p.status === 'done' ? overallOf(p) : 'IN PROGRESS';
  const names = D.journeyNames(p);
  const rows = D.journeyData(p, dir);
  const open = p.needs.filter(n => !n.resolved);
  const status = D.statusOf(p, overall, c, rows, open.length);
  const app = p.order.map(k => p.tickets[k].app).find(Boolean) || '';
  const tickets = p.order.filter(k => !D.isLocal(k));
  const devices = D.useDevices(dir);

  const issues = [];
  let skippedIssues = 0;
  const waived = [];
  for (const k of p.order) {
    for (const i of p.tickets[k].issues) {
      if (i.waived) { waived.push({ ...i, ...D.issueParts(i, names) }); continue; }
      if (issueSkipped(p.tickets[k], i)) { skippedIssues += 1; continue; }
      if (!(i.evidence || []).length || !i.evidence.every(rel => fs.existsSync(path.join(dir, rel)))) continue;
      const row = rows.find(r => r.ticket.key === k && r.key === D.issueRow(i));
      const planned = (p.tickets[k].flowPlan || []).find(r => r.key === D.issueRow(i));
      const writeUp = flows.issueReport(planned, i.category);
      issues.push({ ...i, ticket: k, ...D.issueParts(i, names), data: row ? D.rowData(row) : [], writeUp: writeUp && writeUp.report });
    }
  }
  const bySev = sev => issues.filter(i => i.severity === sev);

  const columns = [];
  for (const r of rows) if (!columns.some(x => x.platform === r.platform && x.locale === r.locale)) columns.push({ platform: r.platform, locale: r.locale });
  const journeys = [];
  for (const r of rows) if (!journeys.some(j => j.id === r.id && j.ticket === r.ticket.key)) journeys.push({ id: r.id, ticket: r.ticket.key, def: r.def });
  const cell = (r) => {
    if (!r) return '<td class="na">–</td>';
    const parts = ['pass', 'none', 'skipped'].includes(r.state) ? ''
      : Object.keys(D.AXIS).filter(a => r[a] !== 'pass' && r[a] !== 'n/a').map(a => `${D.AXIS[a]}`).join(', ');
    // An axis not judged on this row is said so, never left out silently.
    const notJudged = Object.keys(D.AXIS).filter(a => r[a] === 'n/a').map(a => D.AXIS[a]).join(', ');
    const scope = r.mode === 'walk' ? `Screen walk${notJudged ? `, not judged: ${notJudged}` : ''}`
      : notJudged ? `Not judged: ${notJudged}` : '';
    const walk = scope ? `<div class="why">${esc(scope)}</div>` : '';
    return `<td><span class="st ${r.state}"><i></i>${D.STATUS[r.state]}</span>${parts ? `<div class="why">${esc(parts)}</div>` : ''}${walk}</td>`;
  };
  const journeyTable = rows.length ? `
  <h2>Journeys</h2>
  <p class="meta">Each journey on every phone and language. Under a problem: which part failed (how it works, how it looks, or the tracking).</p>
  <table class="grid"><thead><tr><th>Journey</th>${columns.map(x => `<th>${esc(D.platform(x.platform))}<div class="meta">${esc(D.language(x.locale))}</div></th>`).join('')}</tr></thead>
  <tbody>${journeys.map(j => `<tr><th scope="row">${esc(j.def.name || j.id)}${j.def.priority ? ` <span class="tag">${esc(j.def.priority)}</span>` : j.def.critical ? ' <span class="tag">Key</span>' : ''}</th>${columns.map(x => cell(rows.find(r => r.id === j.id && r.ticket.key === j.ticket && r.platform === x.platform && r.locale === x.locale))).join('')}</tr>`).join('')}</tbody></table>` : '';

  const serious = sev => {
    const list = bySev(sev);
    if (!list.length) return '';
    return `
  <h2><span class="sev ${sev}">${esc(D.SEVERITY[sev])}</span> <span class="count">${list.length}</span></h2>
  ${list.map((i) => {
    const shot = (i.evidence || []).map(rel => embed(dir, rel)).find(Boolean);
    return `
  <article class="problem ${sev}">
    <div class="ptext">
      <h3>${esc(i.title)}</h3>
      <div class="meta">${[i.where, CATEGORIES[i.category] || i.category, D.isLocal(i.ticket) ? '' : i.ticket].filter(Boolean).map(esc).join(' · ')}</div>
      <dl>${i.expected ? `<dt>Expected</dt><dd>${esc(i.expected)}</dd>` : ''}${i.actual ? `<dt>What happened</dt><dd>${esc(i.actual)}</dd>` : ''}${i.data.length ? `<dt>Test data</dt><dd>${esc(i.data.map(([k, v]) => `${k}: ${v}`).join(' · '))}</dd>` : ''}${reproduce(i.writeUp)}</dl>
    </div>
    ${shot ? `<img src="${shot}" alt="Screenshot: ${esc(i.title)}">` : ''}
  </article>`;
  }).join('')}`;
  };
  const minor = bySev('minor');
  // Minor problems, one table grouped by journey (in journey order), so a
  // reader scans a journey at a time and sees the device and language in a
  // column of its own instead of at the end of a wrapped sentence.
  const minorGroups = [];
  for (const i of minor) {
    const name = i.journey || 'Other';
    let g = minorGroups.find(x => x.name === name);
    if (!g) minorGroups.push(g = { name, list: [] });
    g.list.push(i);
  }
  const known = Object.values(names);
  const rank = n => (n === 'Other' ? 2 : known.includes(n) ? 0 : 1) * 1e6 + Math.max(known.indexOf(n), 0);
  minorGroups.sort((a, b) => rank(a.name) - rank(b.name));
  const skippedRows = rows.filter(r => r.state === 'skipped');
  const skippedJourneys = [...new Set(skippedRows.map(r => r.def.name || r.id))];

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(app ? `${app} acceptance test` : 'Acceptance test')} · summary</title>
<style>
  * { box-sizing:border-box; }
  body { margin:0; font:14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color:#16191d; background:#fff; }
  main { max-width:980px; margin:0 auto; padding:28px 22px 40px; }
  h1 { font-size:24px; margin:0; } h2 { font-size:17px; margin:28px 0 8px; } h3 { font-size:14px; margin:0 0 2px; }
  .meta { color:#5d6672; font-size:12.5px; }
  .verdict { display:flex; justify-content:space-between; align-items:center; gap:16px; border:1px solid #e1e4e9; border-left:6px solid #1f5fd6; border-radius:10px; padding:16px 18px; margin:18px 0; }
  .verdict.ok { border-left-color:#17803d; } .verdict.bad { border-left-color:#c0352b; } .verdict.warn { border-left-color:#9a5b00; }
  .verdict h2 { margin:0; font-size:22px; } .verdict.bad h2 { color:#c0352b; } .verdict.ok h2 { color:#17803d; } .verdict.warn h2 { color:#9a5b00; }
  .verdict p { margin:2px 0 0; }
  .counters { display:flex; gap:8px; flex-wrap:wrap; }
  .counter { min-width:82px; border-radius:8px; padding:6px 10px; background:#eef0f3; font-size:12px; }
  .counter b { display:block; font-size:20px; }
  .counter.ok b { color:#17803d; } .counter.bad b { color:#c0352b; } .counter.warn b { color:#9a5b00; }
  ul.asks { margin:6px 0; padding-left:18px; } ul.asks li { margin:4px 0; }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:7px 8px; border-top:1px solid #e1e4e9; vertical-align:top; }
  thead th { color:#5d6672; font-size:12px; font-weight:600; border-top:0; }
  th[scope=row] { font-weight:600; width:30%; }
  .st { font-weight:600; font-size:12.5px; white-space:nowrap; } .st i { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; background:#9aa4b2; }
  .st.pass { color:#17803d; } .st.pass i { background:#17803d; } .st.fail { color:#c0352b; } .st.fail i { background:#c0352b; }
  .st.blocked { color:#9a5b00; } .st.blocked i { background:#9a5b00; } .st.skipped, .st.none { color:#5d6672; } .st.skipped i { background:transparent; border:1px solid #5d6672; }
  .why { font-size:11.5px; color:#5d6672; }
  .tag { font-size:10.5px; font-weight:600; color:#1f5fd6; background:#e8effc; border-radius:4px; padding:0 5px; }
  .sev { text-transform:uppercase; letter-spacing:.03em; font-size:13px; } .sev.critical, .sev.major { color:#c0352b; } .sev.minor { color:#9a5b00; }
  .count { background:#eef0f3; border-radius:999px; padding:0 8px; font-size:12px; color:#5d6672; }
  .problem { display:grid; grid-template-columns:minmax(0,1fr) 150px; gap:16px; border:1px solid #e1e4e9; border-left:4px solid #e07a2e; border-radius:8px; padding:12px 14px; margin:8px 0; break-inside:avoid; }
  .problem.critical { border-left-color:#c0352b; }
  .problem img { width:150px; border:1px solid #e1e4e9; border-radius:6px; }
  .problem dl { display:grid; grid-template-columns:110px minmax(0,1fr); gap:4px 10px; margin:8px 0 0; }
  .problem dt { color:#5d6672; font-size:12.5px; } .problem dd { margin:0; }
  .problem dd ul, .problem dd ol { margin:0; padding-left:18px; } .problem dd li { margin:1px 0; }
  .problem dd li.grp { list-style:none; margin:6px 0 2px -18px; font-weight:600; font-size:12.5px; color:#5d6672; }
  table.minor { margin-top:4px; } table.minor td { padding:6px 8px; }
  table.minor .place { width:1%; white-space:nowrap; color:#5d6672; font-size:12.5px; }
  table.minor tr.grp th { border-top:0; padding:16px 8px 4px; font-size:13.5px; color:#16191d; }
  table.minor tbody:first-of-type tr.grp th { padding-top:4px; }
  table.minor tr { break-inside:avoid; }
  footer { margin-top:32px; border-top:1px solid #e1e4e9; padding-top:10px; }
  @media (max-width:700px) { .problem { grid-template-columns:1fr; } table.minor .place { white-space:normal; width:30%; } .verdict { display:block; } }
  @media print { main { padding:0; } h2 { break-after:avoid; } a { color:inherit; } }
</style>
</head>
<body><main>
  <h1>${esc(app ? `${app} acceptance test` : 'Acceptance test')}</h1>
  <div class="meta">${esc(tickets.length ? `${tickets.length} ticket${tickets.length === 1 ? '' : 's'}` : 'Whole-app journeys')} · test server: ${esc(p.env || '?')} · ${esc(D.when(p.updatedAt))}</div>
  ${devices.length ? `<div class="meta">Tested on: ${devices.map(d => esc(D.deviceLine(d))).join(' — ')}</div>` : ''}

  <section class="verdict ${status.cls}">
    <div><h2>${esc(status.title)}</h2><p>${esc(status.text)}</p></div>
    <div class="counters">${D.counters(c, rows).map(([cls, v, label]) => `<div class="counter ${cls}"><b>${v}</b>${esc(label)}</div>`).join('')}</div>
  </section>

  ${open.length ? `<h2>Needs a decision <span class="count">${open.length}</span></h2>
  <ul class="asks">${open.map(n => `<li>${esc(D.humanize(n.note, names))}</li>`).join('')}</ul>` : ''}

  ${journeyTable}
  ${serious('critical')}
  ${serious('major')}
  ${minor.length ? `
  <h2><span class="sev minor">Minor</span> <span class="count">${minor.length}</span></h2>
  <p class="meta">Small issues that do not stop the release, grouped by journey.</p>
  <table class="minor"><thead><tr><th>Problem</th><th class="place">Where</th></tr></thead>
  ${minorGroups.map(g => `<tbody>
    <tr class="grp"><th colspan="2">${esc(g.name)} <span class="count">${g.list.length}</span></th></tr>
    ${g.list.map(i => `<tr><td>${esc(i.title)}</td><td class="place">${esc(i.place || '')}</td></tr>`).join('')}
  </tbody>`).join('')}
  </table>` : ''}
  ${skippedJourneys.length ? `
  <h2>Left out of this run</h2>
  <ul class="asks">${skippedJourneys.map(n => `<li>${esc(n)}: ${esc((skippedRows.find(r => (r.def.name || r.id) === n).skipped || {}).reason || '')}</li>`).join('')}</ul>
  ${skippedIssues ? `<p class="meta">${skippedIssues} problem${skippedIssues === 1 ? '' : 's'} found there ${skippedIssues === 1 ? 'is' : 'are'} not counted.</p>` : ''}` : ''}
  ${waived.length ? `
  <h2>Set aside by the team <span class="count">${waived.length}</span></h2>
  <p class="meta">Recorded during testing, then set aside; they do not count toward the result.</p>
  <ul class="asks">${waived.map(i => `<li>${esc(i.title)}${i.where ? ` <span class="meta">${esc(i.where)}</span>` : ''}<div class="meta">Why: ${esc(i.waived.reason)}</div></li>`).join('')}</ul>` : ''}
  ${issues.length ? '' : waived.length ? '<p>No open problems; the ones above were set aside by the team.</p>' : !rows.length ? '<p>No problems were found.</p>' : ''}

  <footer class="meta">Batch ${esc(p.batch)}. Every problem here was seen on a device and has a screenshot or log; the full evidence is in the QA export.</footer>
</main></body>
</html>
`;
}

// ------------------------------------------------------------------ qa bundle

function copyDir(from, to) {
  if (!fs.existsSync(from)) return 0;
  let n = 0;
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const a = path.join(from, name);
    const b = path.join(to, name);
    const st = fs.lstatSync(a);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) n += copyDir(a, b);
    else { fs.copyFileSync(a, b); n += 1; }
  }
  return n;
}

function zipFolder(folder, zipFile) {
  fs.rmSync(zipFile, { force: true });
  const parent = path.dirname(folder);
  const name = path.basename(folder);
  const tries = process.platform === 'win32'
    ? [['powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${folder}' -DestinationPath '${zipFile}'`]]]
    : [['zip', ['-qr', zipFile, name], { cwd: parent }], ['ditto', ['-c', '-k', '--keepParent', folder, zipFile]]];
  for (const [cmd, args, opts] of tries) {
    try {
      execFileSync(cmd, args, { stdio: 'ignore', ...(opts || {}) });
      if (fs.existsSync(zipFile)) return true;
    } catch (_) { /* try the next tool */ }
  }
  return false;
}

// Builds <batch>/exports/<name>-qa.zip; with no zip tool, leaves the folder.
function qaBundle(p, dir, { out } = {}) {
  // eslint-disable-next-line global-require
  const { buildReport } = require('./uat.js');
  const exportsDir = path.join(dir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });
  const name = `${slug(p.batch)}-qa`;
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'uat-export-'));
  const folder = path.join(stage, name);
  fs.mkdirSync(folder);
  let files = 0;
  for (const sub of EVIDENCE_DIRS) files += copyDir(path.join(dir, sub), path.join(folder, sub));
  const report = buildReport(dir, p);
  fs.writeFileSync(path.join(folder, 'report.md'), report.markdown);
  fs.writeFileSync(path.join(folder, 'report.json'), `${JSON.stringify(report.json, null, 2)}\n`);
  fs.writeFileSync(path.join(folder, 'summary.html'), summary(p, dir));
  fs.writeFileSync(path.join(folder, 'index.html'), D.render(p, { dir }).replace(/<meta http-equiv="refresh"[^>]*>/, ''));
  if (fs.existsSync(path.join(dir, 'builds.json'))) fs.copyFileSync(path.join(dir, 'builds.json'), path.join(folder, 'builds.json'));
  fs.writeFileSync(path.join(folder, 'README.txt'), [
    `UAT ${p.batch} (${p.env || '?'})`, '',
    'Open index.html for the full dashboard, summary.html for the one-page summary.',
    'report.md / report.json hold every result and problem; screenshots/, recordings/ and events/ the evidence.', '',
  ].join('\n'));
  const zip = out ? path.resolve(out) : path.join(exportsDir, `${name}.zip`);
  if (zipFolder(folder, zip)) {
    fs.rmSync(stage, { recursive: true, force: true });
    return { file: zip, files: files + 5, zipped: true };
  }
  const keep = path.join(exportsDir, name);
  fs.rmSync(keep, { recursive: true, force: true });
  copyDir(folder, keep);
  fs.rmSync(stage, { recursive: true, force: true });
  return { file: keep, files: files + 5, zipped: false };
}

function summaryFile(p, dir, { out } = {}) {
  const file = out ? path.resolve(out) : path.join(dir, 'exports', `${slug(p.batch)}-summary.html`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, summary(p, dir));
  return { file };
}

module.exports = { summary, summaryFile, qaBundle, zipFolder, slug };
