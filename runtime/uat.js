#!/usr/bin/env node
'use strict';

// UAT acceptance: one batch of tickets, each ending ACCEPT, REJECT or
// NEEDS HUMAN, with every result tied to evidence on disk.
//
// The batch folder is the run folder `qc-check run uat <tickets>` opens
// (QC_RUN_DIR), so screenshots, recordings and api captures land beside it:
//
//   progress.json     the live state the dashboard reads (this script owns it)
//   dashboard.html    rebuilt on every change; `uat.js serve` serves it live
//   report.md/.json   the final report, grouped by issue category
//   jira/<KEY>.md     comment drafts, posted only by `uat.js publish --yes`
//   events/           analytics logs and funnel results (qc/funnel.js)
//
// The rule that holds everything together: no evidence, no issue. A check
// that passes or fails, and every issue, must name evidence files inside the
// batch folder, or it is refused.
//
//   node qc/uat.js --help

const fs = require('fs');
const path = require('path');
const http = require('http');
const flows = require('./uat-funnels');
function matrix(t, dir) {
  const rows = flows.rows(t, files => evidenceExists(dir, files), dir);
  const issues = flows.compare(rows.filter(r => r.business !== 'blocked' && !r.skipped), t.flowDefs || []);
  for (const r of rows) {
    if (r.skipped) { r.differences = []; continue; }
    r.differences = issues.filter(s => s.endsWith(' ' + r.key));
    if (r.differences.length) {
      r.business = r.differences.some(s => !s.startsWith('Missing ')) ? 'fail' : 'blocked';
      if (r.business === 'fail') r.verdict = 'REJECT';
      else if (r.verdict !== 'REJECT') r.verdict = 'NEEDS HUMAN';
    }
  }
  return rows;
}

// The saved business checks follow the matrix: a cross-platform difference
// found after a row passed on its own is written into that row's check, so the
// dashboard, the ticket checks and the verdict agree. The row's own result is
// kept in row.details and restored once the difference is gone.
function syncFlowChecks(t, dir) {
  for (const r of matrix(t, dir)) {
    for (const axis of ['business', 'analytics', 'ui']) {
      const own = r.details?.[axis];
      const check = t.checks.find(c => c.id === 'flow:' + r.key + ':' + axis);
      if (!own || !check) continue;
      const notes = [own.note];
      if (axis === 'business' && r.differences?.length) notes.push(...r.differences);
      else if (r[axis] !== own.status) notes.push(axis === 'analytics' ? 'log changed, missing or saved without a hash: observe again' : 'evidence missing: observe again');
      check.status = r[axis];
      check.note = notes.filter(Boolean).join(', ');
    }
  }
}

// Every command that changes progress.json holds this lock from load to save,
// so two processes never overwrite each other's update.
function locked(dir, fn) {
  // eslint-disable-next-line global-require
  return require('./concurrency.js').withLock(dir, fn, { name: 'progress.lock', what: 'progress.json', waitMs: 30000 });
}

const HELP = `uat.js - UAT acceptance batches: progress, verdicts, dashboard, report.

Usage
  uat.js prereqs [--tickets A,B]          what must be provided before a run, and what is missing
  uat.js devices [--save] [--android <id>] [--ios <id>]
                                          connected phones, emulators and simulators; --save
                                          writes them into qc.config.json
  uat.js install [--android <file.apk>] [--ios <file.ipa|file.app>] [--device <id>]
                                          install a build file on the connected devices, then
                                          check the version (builds)
  uat.js builds [--json]                  does every connected device run the build named in
                                          qc.uat.json? Saved as builds.json in the batch folder
  uat.js locale <tree.xml> --locale <code> [--base <tree.xml>] [--name <screen>]
                                          language and right-to-left scan of one screen's page
                                          source (dump-tree.js --save writes it); --base is the
                                          same screen in the main language. Saved in locale/
  uat.js security [--android <file.apk>] [--ios <file.ipa>] [--server <url>] [--fail-on high|warning]
                                          optional MobSF scan of the build files, grouped by
                                          OWASP category; key from MOBSF_API_KEY. Saved in the
                                          batch folder (security/) and shown in the report
  uat.js init <A,B,...>                   start (or resume) the batch for these tickets
  uat.js start <KEY> [--title <t>] [--app <name>]
  uat.js qa <KEY> <status>                the QA sub-task status as Jira shows it
  uat.js browser <KEY>                      execute planned browser rows
  uat.js plan <KEY>                         show mandatory funnel rows
  uat.js observe <KEY> --file <observation>  record one row from a batch JSON file
  uat.js criterion <KEY> <ID> --text <t> --source story|parent|field|comment|brd|figma
  uat.js criteria <KEY> --jira | --from <ticket.md> [--replace] [--dry-run]
                                          read list and Given/When/Then criteria from the
                                          ticket and its parent (tracker.js get --with-parent),
                                          no AI needed; prose is left for a person to read
  uat.js check <KEY> <ID> pass|fail|blocked --kind <kind> --title <t>
        [--criterion <ID>] [--evidence <file,file>] [--note <t>]
        [--locale <code>]   the language the app was in (default: the main language)
        kinds: ${'criterion, funnel, journey, race, compat, regression, locale'}
  uat.js issue <KEY> --title <t> --category <c> --severity critical|major|minor
        --evidence <file,file> [--check <ID>] [--row <row key>] [--expected <t>] [--actual <t>] [--steps <t>]
  uat.js issue <KEY> --waive <ID,ID> --reason <t>   set issues aside on a team decision: kept on record
                                          with the reason, no longer counted; --unwaive <ID,ID> undoes it
  uat.js skip <KEY> --journey <id> [--platform <p>] [--locale <l>] --reason <t>
                                          leave journey rows out of this run; they and their
                                          issues stop counting. --undo puts them back
  uat.js need <KEY> --note <what a person must do>     |  uat.js need --resolve <n>
  uat.js now <KEY> --text <what is running> [--screenshot <file>]
  uat.js finish <KEY>                     compute and store the ticket's verdict
  uat.js status [--json]
  uat.js report                           write report.md, report.json and jira/<KEY>.md drafts
  uat.js write-ups [--from <folder>]      copy the issue-style write-ups ("report" in each
                                          row file, default rows/) into the batch without
                                          observing again; then the dashboard shows them
  uat.js dashboard                        rebuild dashboard.html
  uat.js gates                            re-read releaseGates from qc.uat.json and show each
                                          gate met or not (they show under "Can we release?")
  uat.js export [--for product|qa|all] [--out <file>]
                                          share the run: product gets one HTML summary (verdict,
                                          journeys, serious problems with a screenshot each; prints
                                          to PDF); QA gets a zip with the dashboard, report and all
                                          evidence. Written to <batch>/exports/
  uat.js serve [--port 4780] [--record]   serve the live dashboard on 127.0.0.1; --record adds
                                          a tester form at /record to log checks, issues and
                                          screenshots from the browser, no command line
  uat.js publish <KEY> --yes              post the Jira draft (needs tracker.publish; approval first)

Options
  --dir <batch folder>   act on this batch instead of the current run (QC_RUN_DIR)

Evidence paths may be absolute, relative to the repository or relative to the
batch folder, and must point to files inside the batch folder.`;

const CHECK_KINDS = ['criterion', 'funnel', 'journey', 'race', 'compat', 'regression', 'locale'];
const CHECK_STATUS = ['pass', 'fail', 'blocked'];
const SEVERITIES = ['critical', 'major', 'minor'];
const CRITERION_SOURCES = ['story', 'parent', 'field', 'comment', 'brd', 'figma'];
const CATEGORIES = {
  functional: 'Functional',
  funnel: 'Funnel and analytics',
  journey: 'Critical journey',
  'race-condition': 'Race condition',
  compatibility: 'Backward and forward compatibility',
  ui: 'UI and copy',
  performance: 'Performance',
  crash: 'Crash or freeze',
  backend: 'Backend or API',
  data: 'Data and content',
  accessibility: 'Accessibility',
  localization: 'Language and right to left',
};
const VERDICTS = { ACCEPT: 'ACCEPT', REJECT: 'REJECT', NEEDS_HUMAN: 'NEEDS HUMAN' };
const QA_DONE = /^(done|closed|resolved|passed|qa passed|accepted|complete|completed)$/i;

// ------------------------------------------------------------------ store

function progressFile(dir) {
  return path.join(dir, 'progress.json');
}

function emptyProgress(batch, env) {
  const now = new Date().toISOString();
  return { version: 1, batch, env, startedAt: now, updatedAt: now, status: 'running', order: [], tickets: {}, needs: [], now: null, prereqs: null, log: [] };
}

function load(dir) {
  const file = progressFile(dir);
  if (!fs.existsSync(file)) throw new Error(`no UAT batch in ${dir}: run uat.js init <tickets> first`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// A temp file beside `file` with an unguessable name, created exclusively
// ('wx'): a planted file or symlink at that path makes the write fail instead
// of being followed.
function writeTemp(file, text) {
  // eslint-disable-next-line global-require
  const tmp = `${file}.${process.pid}.${require('node:crypto').randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  return tmp;
}

// Write through a temp file and rename, so a reader never sees half a file.
function writeAtomic(file, text) {
  fs.renameSync(writeTemp(file, text), file);
}

// dashboard.html is derived from progress.json. save() rebuilds it; status and
// serve rebuild it too, so a crash between the two writes heals on the next
// command of any kind.
function writeDashboard(dir, p) {
  try {
    // eslint-disable-next-line global-require
    writeAtomic(path.join(dir, 'dashboard.html'), require('./uat-dashboard.js').render(p, { dir }));
  } catch (err) {
    process.stderr.write(`WARN: dashboard not rebuilt: ${err.message}\n`);
  }
}

function save(dir, p, note) {
  p.updatedAt = new Date().toISOString();
  if (note) {
    p.log.push({ at: p.updatedAt, text: note });
    if (p.log.length > 200) p.log = p.log.slice(-200);
  }
  const allDone = p.order.length > 0 && p.order.every(k => p.tickets[k].status === 'done');
  p.status = allDone ? 'done' : 'running';
  const file = progressFile(dir);
  writeAtomic(file, `${JSON.stringify(p, null, 2)}\n`);
  writeDashboard(dir, p);
  return p;
}

function newTicket(key) {
  return { key, title: '', app: '', status: 'queued', qaStatus: null, criteria: [], checks: [], issues: [], verdict: null, reasons: [], startedAt: null, finishedAt: null };
}

function ticketOf(p, key) {
  const k = String(key || '').toUpperCase();
  const t = p.tickets[k];
  if (!t) throw new Error(`${k || '(none)'} is not in this batch: ${p.order.join(', ')}`);
  return t;
}

function parseTickets(value) {
  const list = String(value || '').split(/[\s,;]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
  return [...new Set(list)];
}

// ------------------------------------------------------------------ evidence

// Inside the batch folder and on disk, stored relative to the batch folder.
function evidencePaths(dir, value, { required }) {
  const list = String(value === true ? '' : value || '').split(',').map(s => s.trim()).filter(Boolean);
  if (required && list.length === 0) throw new Error('No evidence, no issue: pass --evidence <file,file> with files from this batch');
  const root = path.resolve(dir);
  return list.map((p) => {
    const candidates = path.isAbsolute(p) ? [p] : [path.resolve(process.cwd(), p), path.resolve(root, p)];
    const hit = candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
    if (!hit) throw new Error(`evidence file not found: ${p}`);
    // Compare real paths: a batch under a symlinked folder (macOS /var is
    // /private/var) is still the same folder.
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(hit));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`evidence must be inside the batch folder ${root}: ${p}`);
    return rel.split(path.sep).join('/');
  });
}

function evidenceExists(dir, list) {
  return Array.isArray(list) && list.length > 0 && list.every(rel => fs.existsSync(path.join(dir, rel)));
}

// Rows left out of the run with uat.js skip. Their checks and the issues tied
// to them (issue --row, or a title that starts with the row key) stay on
// record but count for nothing.
function skippedKeys(t) {
  return new Set((t.flowPlan || []).filter(r => r.skipped).map(r => r.key));
}
// Rows of P3 journeys: their results are reported, never held against the
// verdict. Problems written up on them still count by their severity.
function advisoryKeys(t) {
  return new Set((t.flowPlan || []).filter(r => r.priority === 'P3' && !r.skipped).map(r => r.key));
}
function checkAdvisory(t, c, keys = advisoryKeys(t)) {
  const m = /^flow:(.+):(business|analytics|ui)$/.exec(c.id || '');
  return !!m && keys.has(m[1]);
}
// Journeys whose rows are all P3: their journey criterion is advisory too.
function advisoryJourneys(t) {
  const rows = (t.flowPlan || []).filter(r => !r.skipped);
  return new Set(rows.filter(r => r.priority === 'P3').map(r => r.id)
    .filter(id => rows.every(r => r.id !== id || r.priority === 'P3')));
}

// A re-plan with the same rows takes the journeys' current priority, mode and
// needs. A row whose mode changed (a full run became a screen walk, or the
// other way) was judged on other axes: its result is dropped and it is
// observed again.
function refreshPlan(t, plan) {
  for (const [i, fresh] of plan.entries()) {
    const row = t.flowPlan[i];
    const modeChanged = (row.mode || 'full') !== (fresh.mode || 'full');
    for (const field of ['priority', 'needs', 'mode']) {
      if (fresh[field] === undefined) delete row[field];
      else row[field] = fresh[field];
    }
    if (modeChanged && row.details) {
      const prefix = 'flow:' + row.key + ':';
      t.checks = t.checks.filter(c => !String(c.id || '').startsWith(prefix));
      for (const field of ['details', 'values', 'testData', 'path', 'capturedAt']) delete row[field];
      t.verdict = null;
    }
  }
}

function checkSkipped(t, c, keys = skippedKeys(t)) {
  const m = /^flow:(.+):(business|analytics|ui)$/.exec(c.id || '');
  return !!m && keys.has(m[1]);
}
function issueSkipped(t, i, keys = skippedKeys(t)) {
  if (i.row) return keys.has(i.row);
  return [...keys].some(k => String(i.title || '').startsWith(k + ':'));
}

// ------------------------------------------------------------------ verdict

// REJECT beats NEEDS HUMAN beats ACCEPT. Every reason is kept, so the report
// says why, not only what.
function computeVerdict(t, { dir, needs = [], languages = null } = {}) {
  const reject = [];
  const human = [];
  if (t.flowRequired && !t.flowPlan?.length) human.push('Missing mandatory funnel plan');
  const skipped = skippedKeys(t);
  const advisory = advisoryKeys(t);
  const notes = [];
  for (const r of matrix(t, dir)) {
    if (r.advisory) {
      if (r.verdict === 'REJECT') notes.push(`${r.key} (P3, does not block) failed ${r.differences.join(', ')}`.trim());
      else if (r.verdict === 'NEEDS HUMAN') notes.push(`${r.key} (P3, does not block) not checked${r.needs ? `: needs ${r.needs}` : ''}`);
      continue;
    }
    if (r.verdict === 'REJECT') reject.push(r.key + ' failed ' + r.differences.join(', '));
    if (r.verdict === 'NEEDS HUMAN') human.push(r.key + ' incomplete ' + (r.needs && !r.details ? `(needs ${r.needs}) ` : '') + r.differences.join(', '));
  }
  const usable = c => (c.status === 'blocked' ? true : evidenceExists(dir, c.evidence));
  for (const c of t.checks) {
    if (checkSkipped(t, c, skipped) || checkAdvisory(t, c, advisory)) continue;
    if (!usable(c)) human.push(`${c.id}: its evidence is missing on disk`);
    else if (c.status === 'fail') reject.push(`${c.id} failed: ${c.title}`);
    else if (c.status === 'blocked') human.push(`${c.id} blocked: ${c.note || c.title}`);
  }
  for (const i of t.issues) {
    if (!evidenceExists(dir, i.evidence)) continue; // no evidence, no issue
    if (issueSkipped(t, i, skipped) || i.waived) continue;
    if (i.severity === 'critical' || i.severity === 'major') reject.push(`${i.id} ${i.severity}: ${i.title}`);
  }
  if (t.criteria.length === 0) human.push('no acceptance criteria were found in the ticket or its parent story');
  const advisoryJourney = advisoryJourneys(t);
  for (const cr of t.criteria) {
    const passed = t.checks.some(c => c.criterion === cr.id && c.status === 'pass' && evidenceExists(dir, c.evidence));
    const tried = t.checks.some(c => c.criterion === cr.id);
    // A P3 journey never blocks, observed or not.
    if (/^journey:/.test(cr.id) && advisoryJourney.has(cr.id.slice('journey:'.length))) continue;
    if (!passed && !tried) human.push(`criterion ${cr.id} has no check`);
  }
  // Every language of the batch needs at least one check on the ticket.
  const locales = languages && Array.isArray(languages.locales) ? languages.locales : [];
  if (locales.length > 1) {
    for (const l of locales) {
      if (!t.checks.some(c => (c.locale || locales[0]) === l)) human.push(`no check in ${l}${(languages.rtl || []).includes(l) ? ' (right to left)' : ''}`);
    }
  }
  if (t.qaStatus && !QA_DONE.test(String(t.qaStatus).trim())) human.push(`the QA sub-task is "${t.qaStatus}", not done`);
  for (const n of needs) if (n.ticket === t.key && !n.resolved) human.push(`waiting on a person: ${n.note}`);
  if (reject.length) return { verdict: VERDICTS.REJECT, reasons: [...reject, ...human, ...notes] };
  if (human.length) return { verdict: VERDICTS.NEEDS_HUMAN, reasons: [...human, ...notes] };
  return { verdict: VERDICTS.ACCEPT, reasons: [`${t.criteria.length} criteria and ${t.checks.length} checks passed with evidence`, ...notes] };
}

function overallOf(p) {
  const verdicts = p.order.map(k => p.tickets[k].verdict);
  if (verdicts.some(v => v === VERDICTS.REJECT)) return 'FAIL';
  if (verdicts.length && verdicts.every(v => v === VERDICTS.ACCEPT)) return 'PASS';
  return 'BLOCKED';
}

function counts(p) {
  const c = { accepted: 0, rejected: 0, needsHuman: 0, running: 0, queued: 0 };
  for (const k of p.order) {
    const t = p.tickets[k];
    if (t.status === 'queued') c.queued += 1;
    else if (t.status === 'running') c.running += 1;
    else if (t.verdict === VERDICTS.ACCEPT) c.accepted += 1;
    else if (t.verdict === VERDICTS.REJECT) c.rejected += 1;
    else c.needsHuman += 1;
  }
  return c;
}

// ------------------------------------------------------------------ report

// Checks per ticket per language, when the batch has more than one.
function languageCoverage(p) {
  const l = p.languages;
  if (!l || !Array.isArray(l.locales) || l.locales.length < 2) return null;
  const main = l.locales[0];
  const rows = p.order.map((k) => {
    const t = p.tickets[k];
    const cells = {};
    for (const loc of l.locales) {
      const list = t.checks.filter(c => (c.locale || main) === loc);
      cells[loc] = { pass: list.filter(c => c.status === 'pass').length, fail: list.filter(c => c.status === 'fail').length, blocked: list.filter(c => c.status === 'blocked').length };
    }
    return { key: k, cells, issues: t.issues.filter(i => i.category === 'localization' && !i.waived && !issueSkipped(t, i)).length };
  });
  return { locales: l.locales, rtl: l.rtl || [], main, rows };
}

function cellText(c) {
  const parts = [c.pass && `${c.pass} pass`, c.fail && `${c.fail} fail`, c.blocked && `${c.blocked} blocked`].filter(Boolean);
  return parts.length ? parts.join(', ') : 'no check';
}

function md(s) {
  return String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function links(list) {
  return (list || []).map(rel => `[${path.basename(rel)}](${encodeURI(rel)})`).join(', ');
}

const AXIS_NAMES = { business: 'How it works', ui: 'How it looks' };
const STATUS_WORDS = { pass: 'OK', fail: 'Problem', blocked: "Couldn't check" };

// The rows of a ticket that carry a write-up, one entry per axis: problems,
// then what could not be checked, then what passed, each in plan order.
function writeUpsOf(t, statuses = ['fail', 'blocked', 'pass']) {
  const out = [];
  for (const status of statuses) {
    for (const r of t.flowPlan || []) {
      if (r.skipped) continue;
      for (const axis of Object.keys(AXIS_NAMES)) {
        const d = (r.details || {})[axis];
        if (d && d.report && d.status === status) out.push({ ticket: t.key, key: r.key, axis, status, report: d.report });
      }
    }
  }
  return out;
}

function buildReport(dir, p) {
  const issues = [];
  const dropped = [];
  const skippedIssues = [];
  const waivedIssues = [];
  for (const k of p.order) {
    for (const i of p.tickets[k].issues) {
      if (i.waived) waivedIssues.push({ ...i, ticket: k });
      else if (issueSkipped(p.tickets[k], i)) skippedIssues.push({ ...i, ticket: k });
      else (evidenceExists(dir, i.evidence) ? issues : dropped).push({ ...i, ticket: k });
    }
  }
  const order = { critical: 0, major: 1, minor: 2 };
  const groups = {};
  for (const i of issues) (groups[i.category] = groups[i.category] || []).push(i);
  for (const g of Object.values(groups)) g.sort((a, b) => order[a.severity] - order[b.severity]);
  const c = counts(p);
  const overall = overallOf(p);
  const json = {
    batch: p.batch, env: p.env, startedAt: p.startedAt, finishedAt: p.status === 'done' ? p.updatedAt : null,
    overall, counts: c,
    tickets: p.order.map(k => {
      const t = p.tickets[k];
      return { key: k, title: t.title, app: t.app, verdict: t.verdict || 'NOT FINISHED', reasons: t.reasons, criteria: t.criteria, checks: t.checks, issues: t.issues.filter(i => evidenceExists(dir, i.evidence) && !issueSkipped(t, i) && !i.waived) };
    }),
    issuesByCategory: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v])),
    droppedForNoEvidence: dropped,
    skipped: p.order.flatMap(k => (p.tickets[k].flowPlan || []).filter(r => r.skipped).map(r => ({ ticket: k, key: r.key, ...r.skipped }))),
    skippedIssues,
    waivedIssues,
    needs: p.needs.filter(n => !n.resolved),
    security: securityOf(dir, p),
    languages: languageCoverage(p),
  };

  const out = [];
  out.push(`# UAT report: ${p.batch}`, '');
  out.push(`Environment ${p.env || '?'} · started ${p.startedAt} · ${p.order.length} ticket(s)`, '');
  out.push(`## Overall: ${overall}`, '');
  out.push(`${c.accepted} accepted, ${c.rejected} rejected, ${c.needsHuman} need a person${c.running + c.queued ? `, ${c.running + c.queued} not finished` : ''}.`, '');
  out.push('## Verdicts', '', '| Ticket | Title | Verdict | Why |', '|---|---|---|---|');
  for (const t of json.tickets) out.push(`| ${t.key} | ${md(t.title)} | ${t.verdict} | ${md((t.reasons || []).join('; '))} |`);
  if (json.languages) {
    const lc = json.languages;
    const head = lc.locales.map(l => `${l}${lc.rtl.includes(l) ? ' (RTL)' : ''}`);
    out.push('', '## Languages', '', `Every ticket is checked in each language; ${lc.main} is the main one.`, '');
    out.push(`| Ticket | ${head.join(' | ')} | Language issues |`, `|---|${head.map(() => '---|').join('')}---|`);
    for (const r of lc.rows) out.push(`| ${r.key} | ${lc.locales.map(l => cellText(r.cells[l])).join(' | ')} | ${r.issues} |`);
  }
  out.push('', '## Issues by category', '');
  if (!issues.length) out.push('No issues with evidence were found.', '');
  for (const [cat, list] of Object.entries(groups)) {
    out.push(`### ${CATEGORIES[cat] || cat} (${list.length})`, '');
    for (const i of list) {
      const detail = [i.expected && `expected ${i.expected}`, i.actual && `actual ${i.actual}`].filter(Boolean).join(', ');
      out.push(`- **${i.severity}** ${i.ticket} ${i.id}: ${i.title}${detail ? `. ${detail}` : ''}. Evidence: ${links(i.evidence)}`);
    }
    out.push('');
  }
  if (json.security) out.push(...securityMarkdown(json.security));
  const open = p.needs.filter(n => !n.resolved);
  if (open.length) {
    out.push('## Needs a person', '');
    for (const n of open) out.push(`- ${n.ticket}: ${n.note}`);
    out.push('');
  }
  out.push('## Ticket details', '');
  for (const k of p.order) {
    const t = p.tickets[k];
    out.push(`### ${k} ${t.title ? `${t.title} ` : ''}(${t.verdict || 'not finished'})`, '');
    if (t.qaStatus) out.push(`QA sub-task: ${t.qaStatus}`, '');
    if (t.criteria.length) {
      out.push('| Criterion | Source | Result | Evidence |', '|---|---|---|---|');
      for (const cr of t.criteria) {
        const list = t.checks.filter(ch => ch.criterion === cr.id);
        const result = list.length ? list.map(ch => `${ch.id}${ch.locale ? ` [${ch.locale}]` : ''} ${ch.status}`).join(', ') : 'no check';
        out.push(`| ${cr.id} ${md(cr.text)} | ${cr.source} | ${result} | ${links(list.flatMap(ch => ch.evidence || []))} |`);
      }
      out.push('');
    }
    const other = t.checks.filter(ch => !ch.criterion);
    if (other.length) {
      out.push('| Check | Kind | Result | Evidence |', '|---|---|---|---|');
      for (const ch of other) out.push(`| ${ch.id} ${md(ch.title)} | ${ch.kind}${ch.locale ? ` [${ch.locale}]` : ''} | ${ch.status}${ch.note ? `: ${md(ch.note)}` : ''} | ${links(ch.evidence)} |`);
      out.push('');
    }
  }
  if (json.skipped.length) {
    out.push('## Skipped', '', 'Left out of this run on purpose; they do not count toward the verdict:', '');
    for (const s of json.skipped) out.push(`- ${s.ticket} ${s.key}: ${md(s.reason)}`);
    if (skippedIssues.length) out.push('', `${skippedIssues.length} issue(s) found on skipped rows are kept in progress.json but not counted.`);
    out.push('');
  }
  if (waivedIssues.length) {
    out.push('## Set aside', '', 'Recorded, then set aside by the team; they do not count toward the verdict:', '');
    for (const i of waivedIssues) out.push(`- ${i.ticket} ${i.id} (${i.severity}): ${md(i.title)}. Why: ${md(i.waived.reason)}`);
    out.push('');
  }
  if (dropped.length) {
    out.push('## Not counted', '', 'These were recorded, but their evidence is no longer on disk, so they are not issues:', '');
    for (const i of dropped) out.push(`- ${i.ticket} ${i.id}: ${i.title}`);
    out.push('');
  }
  json.funnels = p.order.flatMap(k => matrix(p.tickets[k], dir));
  if (json.funnels.length) {
    out.push('## Funnel results', '', '| Ticket | Journey / platform / language | Business | Analytics | UI | Verdict | Differences |',
      '|---|---|---|---|---|---|---|');
    for (const r of json.funnels) out.push('| ' + [r.ticket, r.key, r.business, r.analytics, r.ui, r.verdict, r.differences.join(', ')].map(md).join(' | ') + ' |');
    out.push('');
  }
  const writeUps = p.order.flatMap(k => writeUpsOf(p.tickets[k]));
  if (writeUps.length) {
    out.push('## Write-ups', '', 'Each result written up like a tracker issue, problems first.', '');
    for (const w of writeUps) out.push(...flows.reportMarkdown(w.report, `### ${w.ticket} ${w.key} · ${AXIS_NAMES[w.axis]}: ${STATUS_WORDS[w.status] || w.status}`));
  }
  return { markdown: `${out.join('\n')}\n`, json };
}

// The MobSF scan, keeping only results whose report is still on disk.
function securityOf(dir, p) {
  if (!p.security) return null;
  const results = (p.security.results || []).filter(r => evidenceExists(dir, (r.evidence || []).slice(0, 1)));
  return { ...p.security, results };
}

function securityMarkdown(sec) {
  // eslint-disable-next-line global-require
  const { byOwasp } = require('./uat-security.js');
  const out = ['## Security (MobSF)', '', `MobSF static scan at ${sec.checkedAt}, grouped by ${sec.owaspList || 'OWASP Mobile Top 10'}. It does not change the ticket verdicts.`, ''];
  if (sec.results.length) {
    out.push('| Platform | File | Score | High | Warning | MobSF report |', '|---|---|---|---|---|---|');
    for (const r of sec.results) {
      const app = [r.app.name, r.app.version && `version ${r.app.version}`, r.app.build && `build ${r.app.build}`].filter(Boolean).join(', ');
      out.push(`| ${r.platform} | ${md(r.file)}${app ? ` (${md(app)})` : ''} | ${r.score == null ? '?' : r.score}/100 | ${r.counts.high} | ${r.counts.warning} | ${links(r.evidence)} |`);
    }
    out.push('');
  }
  for (const e of sec.errors || []) out.push(`- Not scanned: ${e.platform} ${e.file}: ${e.error}`);
  if ((sec.errors || []).length) out.push('');
  for (const g of byOwasp(sec.results)) {
    out.push(`### ${g.label} (${g.findings.length})`, '');
    for (const f of g.findings) {
      const meta = [f.section, f.mapped && 'OWASP mapped from the section', f.masvs, f.cwe].filter(Boolean).join(', ');
      out.push(`- **${f.severity}** ${f.platform}: ${f.title} (${meta})`);
    }
    out.push('');
  }
  return out;
}

function jiraDraft(p, t) {
  const lines = [`QC Agent UAT result for ${t.key}: ${t.verdict || 'not finished'}`, ''];
  for (const r of t.reasons || []) lines.push(`- ${r}`);
  const live = t.issues.filter(i => !issueSkipped(t, i) && !i.waived);
  if (live.length) {
    lines.push('', 'Issues:');
    for (const i of live) lines.push(`- [${i.severity}] ${i.title} (${CATEGORIES[i.category] || i.category}). Evidence: ${(i.evidence || []).join(', ')}`);
  }
  // Only what failed or could not be checked: a draft is for acting on.
  const writeUps = writeUpsOf(t, ['fail', 'blocked']);
  if (writeUps.length) {
    lines.push('', 'Write-ups:', '');
    for (const w of writeUps) lines.push(...flows.reportMarkdown(w.report, `#### ${w.key} · ${AXIS_NAMES[w.axis]}: ${STATUS_WORDS[w.status]}`));
  }
  lines.push('', `Batch ${p.batch} on ${p.env || '?'}. Evidence is in the batch folder and attached where uploaded.`);
  return `${lines.join('\n')}\n`;
}

function writeReport(dir, p) {
  const { markdown, json } = buildReport(dir, p);
  const jira = path.join(dir, 'jira');
  fs.mkdirSync(jira, { recursive: true });
  // Build every file first, then swap them in with report.json last: report.json
  // is what the quality gate reads, so it never points at a newer state than the
  // drafts and report.md beside it. Callers save progress.json first, so the
  // reports are built from the saved state and its timestamp; if this is cut
  // short, the gate sees report.json disagree with progress.json and
  // `uat.js report` rewrites the set.
  const files = [
    ...p.order.map(k => [path.join(jira, `${k}.md`), jiraDraft(p, p.tickets[k])]),
    [path.join(dir, 'report.md'), markdown],
    [path.join(dir, 'report.json'), `${JSON.stringify(json, null, 2)}\n`],
  ];
  const staged = [];
  try {
    for (const [file, text] of files) staged.push([writeTemp(file, text), file]);
    while (staged.length) {
      const [tmp, file] = staged[0];
      fs.renameSync(tmp, file);
      staged.shift();
    }
  } finally {
    for (const [tmp] of staged) fs.rmSync(tmp, { force: true });
  }
  return json;
}

// ------------------------------------------------------------------ serve

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.xml': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

// record: also serve the tester form (/record) and accept its saves (POST
// /api/...), guarded by token. Without it the server is read-only.
function createServer(dir, { record = false, token = '' } = {}) {
  const root = path.resolve(dir);
  // eslint-disable-next-line global-require
  const form = record ? require('./uat-form.js') : null;
  const secret = record ? (token || form.newToken()) : '';
  const server = http.createServer((req, res) => {
    let url;
    try { url = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); } catch (_) { url = '/'; }
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (form && req.method === 'POST' && url.startsWith('/api/')) {
      form.handleApi(req, res, { dir: root, token: secret, load }).catch(err => send(500, 'text/plain', err.message));
      return undefined;
    }
    if (req.method !== 'GET') return send(405, 'text/plain', record ? 'not here' : 'read-only');
    try {
      if (form && (url === '/record' || url === '/record.html')) {
        return send(200, TYPES['.html'], form.renderForm(load(root), { token: secret }));
      }
      if (url === '/export/summary' || url === '/export/qa') {
        // eslint-disable-next-line global-require
        const ex = require('./uat-export.js');
        const p = load(root);
        if (url === '/export/summary') {
          res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store',
            'content-disposition': `attachment; filename="${ex.slug(p.batch)}-summary.html"` });
          return res.end(ex.summary(p, root));
        }
        const made = ex.qaBundle(p, root);
        if (!made.zipped) return send(500, 'text/plain', `No zip tool found. The QA folder is at ${made.file}`);
        res.writeHead(200, { 'content-type': 'application/zip', 'cache-control': 'no-store',
          'content-disposition': `attachment; filename="${path.basename(made.file)}"` });
        return res.end(fs.readFileSync(made.file));
      }
      if (url === '/' || url === '/index.html' || url === '/dashboard.html') {
        // eslint-disable-next-line global-require
        return send(200, TYPES['.html'], require('./uat-dashboard.js').render(load(root), { dir: root, live: true, record }));
      }
      const file = path.resolve(root, `.${url}`);
      const rel = path.relative(root, file);
      const ext = path.extname(file).toLowerCase();
      if (rel.startsWith('..') || path.isAbsolute(rel) || !TYPES[ext] || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return send(404, 'text/plain', 'not found');
      }
      return send(200, TYPES[ext], fs.readFileSync(file));
    } catch (err) {
      return send(500, 'text/plain', err.message);
    }
  });
  server.recordToken = secret;
  return server;
}

// ------------------------------------------------------------------ cli

function parseArgv(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const next = argv[i + 1];
      out[a.slice(2)] = next !== undefined && !next.startsWith('--') ? (i++, next) : true;
    } else out._.push(a);
  }
  return out;
}

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function batchDir(args) {
  if (typeof args.dir === 'string') return path.resolve(args.dir);
  // eslint-disable-next-line global-require
  const run = require('./runs.js').currentRun();
  if (!run || !run.dir) throw new Error('no UAT batch in progress: start one with qc-check run uat <tickets>, or pass --dir');
  return run.dir;
}

function loadCfg() {
  try {
    // eslint-disable-next-line global-require
    return require('./config.js').loadConfigOptional() || {};
  } catch (_) {
    return {};
  }
}

function prereqs(tickets, webOnly = false) {
  const cfg = loadCfg();
  // eslint-disable-next-line global-require
  return require('./uat-prereqs.js').evaluate({ webOnly, root: cfg.repoRoot || process.cwd(), cfg, tickets, envName: process.env.QC_ENV || '' });
}

const out = (s) => process.stdout.write(`${s}\n`);

// Browser-only when every platform that gets a row is a browser. A global
// list that mixes web and native does not count when the chosen funnels apply
// to the web only.
function webOnlyFlow(flow) {
  if (typeof flow?.webOnly === 'boolean') return flow.webOnly;
  if (!flow?.platforms?.length) return false;
  // eslint-disable-next-line global-require
  const { isWeb } = require('./browser');
  let used = flow.platforms;
  try { used = flows.platformsFor(flow.defs || [], flow.scope || 'all', flow.platforms, flow.failed || []); } catch (_) { /* fall back to the list */ }
  return used.length > 0 && used.every(isWeb);
}

function cmdInit(args) {
  const tickets = parseTickets(args._.slice(1).join(','));
  if (!tickets.length) throw new Error('init needs the tickets: uat.js init ABC-101,ABC-102');
  const dir = batchDir(args);
  return locked(dir, () => initLocked(args, tickets, dir));
}

function initLocked(args, tickets, dir) {
  let p;
  try { p = load(dir); } catch (_) { p = emptyProgress(path.basename(path.dirname(path.dirname(dir))), process.env.QC_ENV || path.basename(path.dirname(dir))); }
  for (const k of tickets) {
    if (!p.tickets[k]) { p.tickets[k] = newTicket(k); p.order.push(k); }
  }
  const policy = path.join(dir, 'flow-policy.json');
  if (fs.existsSync(policy)) {
    const next = JSON.parse(fs.readFileSync(policy, 'utf8'));
    // webOnly comes from ticket text, which may be edited between resumes.
    const same = (a, b) => JSON.stringify({ ...a, webOnly: undefined }) === JSON.stringify({ ...b, webOnly: undefined });
    if (p.flow && !same(next, p.flow)) throw new Error('Funnel definitions changed. Start a fresh run.');
    p.flow = next;
    for (const k of tickets) p.tickets[k].flowRequired = true;
  }
  const pre = prereqs(tickets, webOnlyFlow(p.flow));
  p.prereqs = pre;
  {
    const cfg = loadCfg();
    // eslint-disable-next-line global-require
    const uatData = require('./uat-prereqs.js').readUat(cfg.repoRoot || process.cwd()).data || {};
    // eslint-disable-next-line global-require
    p.languages = require('./uat-locale.js').languagesOf({ uat: uatData, cfg });
    // eslint-disable-next-line global-require
    const gates = require('./uat-gates.js').normalize(uatData);
    if (gates) p.releaseGates = gates;
  }
  save(dir, p, `batch ready with ${p.order.length} ticket(s)`);
  out(`${pre.ready ? 'OK' : 'NOT READY'}: batch ${p.batch}, ${p.order.length} ticket(s), ${dir}`);
  if (!pre.ready) {
    // eslint-disable-next-line global-require
    out(require('./uat-prereqs.js').format(pre));
    return 4;
  }
  return 0;
}

function cmdBuilds(cmd, args, deps) {
  // eslint-disable-next-line global-require
  const B = require('./uat-builds.js');
  const exec = deps.exec || B.defaultExec;
  const list = B.listDevices({ exec, platform: deps.platform || process.platform });
  const cfg = deps.cfg || loadCfg();
  if (cmd === 'devices') {
    if (args.json) out(JSON.stringify(list, null, 2));
    else out(B.formatDevices(list));
    if (args.save !== true) return 0;
    if (!cfg.configPath) throw new Error('no qc.config.json here: run qc-check setup --uat first');
    const pick = B.chooseDevices(list, { android: str(args.android), ios: str(args.ios) });
    for (const pr of pick.problems) out(`WARN: ${pr}`);
    if (!Object.keys(pick.chosen).length) { out('NOT SAVED: no device to save'); return 1; }
    for (const line of B.saveDevices(cfg.configPath, pick.chosen)) out(`OK: saved ${line}`);
    if (pick.chosen.ios && pick.chosen.ios.kind === 'device') {
      out('NOTE: a real iPhone needs your Apple team id in devices.ios.teamId to sign the test driver (WebDriverAgent)');
    }
    return pick.problems.length ? 1 : 0;
  }
  let installs = [];
  if (cmd === 'install') {
    const files = { android: str(args.android), ios: str(args.ios) };
    if (!files.android && !files.ios) throw new Error('install needs --android <file.apk> and/or --ios <file.ipa|file.app>');
    installs = B.installBuild({ files, list, only: str(args.device), exec });
    for (const r of installs) out(`${r.ok ? 'OK:' : 'FAILED:'} ${r.platform}${r.device ? ` ${r.device}` : ''}: ${r.why}`);
  }
  // eslint-disable-next-line global-require
  const uat = deps.uat || require('./uat-prereqs.js').readUat(cfg.repoRoot || process.cwd()).data || {};
  const result = B.checkBuilds({ cfg, uat, list, exec });
  result.installs = installs;
  if (args.json) out(JSON.stringify(result, null, 2));
  else out(B.formatBuilds(result));
  const targets = [path.join(cfg.repoRoot || process.cwd(), (cfg.project && cfg.project.reportsDir) || 'qc-reports')];
  try {
    // eslint-disable-next-line global-require
    const run = deps.runDir ? { dir: deps.runDir } : require('./runs.js').currentRun();
    if (run && run.dir) targets.push(run.dir);
  } catch (_) { /* no batch running */ }
  for (const d of targets) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'builds.json'), `${JSON.stringify(result, null, 2)}\n`);
  }
  if (installs.some(r => !r.ok)) return 1;
  return result.ok ? 0 : 4;
}

// Optional MobSF scan. Async: main returns its promise.
async function cmdSecurity(args, deps) {
  // eslint-disable-next-line global-require
  const S = require('./uat-security.js');
  const env = deps.env || process.env;
  const cfg = deps.cfg || loadCfg();
  const root = cfg.repoRoot || process.cwd();
  // eslint-disable-next-line global-require
  const uat = deps.uat || require('./uat-prereqs.js').readUat(root).data || {};
  const files = {};
  for (const k of ['android', 'ios']) if (str(args[k])) files[k] = path.resolve(str(args[k]));
  const failOn = str(args['fail-on']);
  if (failOn && failOn !== 'high' && failOn !== 'warning') throw new Error('--fail-on takes high or warning');
  const server = S.resolveServer({ flag: str(args.server), uat, env });
  let dir = null;
  let p = null;
  try {
    dir = deps.runDir || batchDir(args);
    load(dir);
    p = true;
  } catch (_) {
    if (typeof args.dir === 'string') throw new Error(`no UAT batch in ${path.resolve(args.dir)}`);
    dir = null;
  }
  const outDir = dir || path.join(root, (cfg.project && cfg.project.reportsDir) || 'qc-reports');
  const summary = await S.scan({
    files, server, apiKey: env.MOBSF_API_KEY, outDir, request: deps.request, log: s => out(s),
    rel: f => path.relative(outDir, f).split(path.sep).join('/'),
  });
  out('');
  out(S.format(summary));
  out('');
  out(`Saved in ${path.join(outDir, 'security')}`);
  if (p) {
    // The scan runs without the lock (it can take minutes); its result is
    // merged into the latest progress under the lock, so updates saved
    // meanwhile are kept.
    locked(dir, () => {
      const latest = load(dir);
      // A platform that failed this time keeps its last good scan.
      const fresh = new Set(summary.results.map(r => r.platform));
      const kept = ((latest.security && latest.security.results) || []).filter(r => !fresh.has(r.platform));
      latest.security = { ...summary, results: [...summary.results, ...kept] };
      const t = summary.results.reduce((a, r) => ({ high: a.high + r.counts.high, warning: a.warning + r.counts.warning }), { high: 0, warning: 0 });
      save(dir, latest, `security scan: ${t.high} high, ${t.warning} warning${summary.errors.length ? `, ${summary.errors.length} not scanned` : ''}`);
      if (fs.existsSync(path.join(dir, 'report.md'))) writeReport(dir, latest);
    });
  } else {
    out('NOTE: no UAT batch is running, so the scan is not in a batch report. Run it again after uat.js init to add it.');
  }
  if (summary.errors.length) return 1;
  if (failOn) {
    const hit = summary.results.some(r => r.counts.high > 0 || (failOn === 'warning' && r.counts.warning > 0));
    if (hit) return 4;
  }
  return 0;
}

// Language and right-to-left scan of one screen. Candidates only: the agent
// looks at the screenshot before it records an issue.
function cmdLocale(args, deps) {
  // eslint-disable-next-line global-require
  const L = require('./uat-locale.js');
  const file = str(args._[1]);
  const locale = str(args.locale);
  if (!file || !locale) throw new Error('locale needs the page source and --locale: uat.js locale trees/003-cart.xml --locale ar --base trees/002-cart.xml');
  let dir = null;
  let p = null;
  try {
    dir = deps.runDir || batchDir(args);
    p = load(dir);
  } catch (_) {
    if (typeof args.dir === 'string') throw new Error(`no UAT batch in ${path.resolve(args.dir)}`);
    dir = null;
  }
  const cfg = deps.cfg || loadCfg();
  const root = cfg.repoRoot || process.cwd();
  const resolve = (f) => (path.isAbsolute(f) || !dir || fs.existsSync(path.resolve(f)) ? path.resolve(f) : path.join(dir, f));
  // eslint-disable-next-line global-require
  const uatData = deps.uat || require('./uat-prereqs.js').readUat(root).data || {};
  const langs = (p && p.languages) || L.languagesOf({ uat: uatData, cfg });
  if (langs.locales.length && !langs.locales.includes(locale)) out(`WARN: ${locale} is not one of the batch languages (${langs.locales.join(', ')})`);
  const name = (str(args.name) || path.basename(file).replace(/\.xml$/i, '')).replace(/[^\w.-]+/g, '-');
  const result = L.check({
    xml: L.readXml(resolve(file)),
    baseXml: str(args.base) ? L.readXml(resolve(str(args.base))) : null,
    locale, keepAsIs: langs.keepAsIs, screen: name,
  });
  const outDir = path.join(dir || path.join(root, (cfg.project && cfg.project.reportsDir) || 'qc-reports'), 'locale');
  fs.mkdirSync(outDir, { recursive: true });
  const saved = path.join(outDir, `${name}-${locale}.json`);
  fs.writeFileSync(saved, `${JSON.stringify(result, null, 2)}\n`);
  out(L.format(result));
  out(`Saved ${dir ? path.relative(dir, saved).split(path.sep).join('/') : saved}: attach it with the screenshot as evidence for a check or issue.`);
  return 0;
}

// The ticket and its parent as tracker.js writes them. Read-only: tracker.js
// get never writes to Jira.
function fetchTicketMarkdown(key) {
  // eslint-disable-next-line global-require
  const cp = require('child_process');
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'tracker.js'), 'get', key, '--with-parent'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not read ${key} from Jira: ${String(r.stderr || r.stdout || '').trim() || `exit ${r.status}`}`);
  return r.stdout;
}

async function runBrowserRows(p, ticket, dir) {
  const browser = require('./browser');
  if (!ticket.flowPlan?.length || !p.prereqs?.ready) throw new Error('A ready UAT batch and plan are required');
  const root = loadCfg().repoRoot || process.cwd();
  const rows = ticket.flowPlan.filter(row => browser.isWeb(row.platform));
  if (!rows.length) throw new Error('No web rows planned');
  // qc.web.json is read and checked once, before the first row, so every row
  // of the batch runs the same journeys. The snapshot is kept as evidence.
  const web = browser.readWeb(root);
  const snapshot = {};
  for (const platform of new Set(rows.map(r => r.platform))) snapshot[platform] = browser.settings(root, p.env, platform, p.flow.browser, web);
  fs.writeFileSync(path.join(dir, 'web-config-' + require('node:crypto').randomUUID() + '.json'), web.raw);
  for (const row of rows) {
    const settings = snapshot[row.platform];
    const observation = await browser.execute(settings, dir, row);
    const file = 'observation-' + require('node:crypto').randomUUID() + '.json';
    fs.writeFileSync(path.join(dir,file), JSON.stringify(observation,null,2));
    main(['observe',ticket.key,'--file',file,'--dir',dir]);
  }
  return 0;
}

function main(argv, deps = {}) {
  const args = parseArgv(argv);
  const cmd = args._[0];
  if (!cmd || args.help || cmd === 'help') { out(HELP); return cmd ? 0 : 1; }
  if (cmd === 'devices' || cmd === 'install' || cmd === 'builds') return cmdBuilds(cmd, args, deps);
  if (cmd === 'security') return cmdSecurity(args, deps);
  if (cmd === 'locale') return cmdLocale(args, deps);

  if (cmd === 'prereqs') {
    const result = prereqs(parseTickets(args.tickets), args.web === true);
    // eslint-disable-next-line global-require
    out(args.json ? JSON.stringify(result, null, 2) : require('./uat-prereqs.js').format(result));
    return result.ready ? 0 : 4;
  }
  if (cmd === 'init') return cmdInit(args);

  const dir = batchDir(args);
  if (cmd === 'serve') {
    locked(dir, () => writeDashboard(dir, load(dir)));
    const port = Number(args.port) || 4780;
    const record = args.record === true;
    const server = createServer(dir, { record });
    server.listen(port, '127.0.0.1', () => {
      out(`UAT dashboard: http://127.0.0.1:${server.address().port}/ (Ctrl-C to stop)`);
      if (record) out(`Tester form:   http://127.0.0.1:${server.address().port}/record (saves results into ${dir}; this computer only)`);
    });
    return null;
  }
  if (cmd === 'browser') { const p = load(dir); return runBrowserRows(p, ticketOf(p, args._[1]), dir); }
  return locked(dir, () => command(cmd, args, dir, deps));
}

function command(cmd, args, dir, deps) {
  const p = load(dir);
  const key = args._[1];

  switch (cmd) {
    case 'plan': {
      const t = ticketOf(p, key);
      if (!p.flow) throw new Error('Start with qc-check run uat');
      const locales = p.languages?.locales?.length ? p.languages.locales : ['default'];
      const plan = flows.plan(t, p.flow, locales);
      if (!plan.length) throw new Error('No applicable platforms');
      if (t.flowPlan && t.flowPlan.map(r => r.key).join() !== plan.map(r => r.key).join()) throw new Error('Scope changed. Start a fresh run.');
      if (t.flowPlan) refreshPlan(t, plan);
      t.flowPlan = t.flowPlan || plan;
      // Prerequisites follow the rows actually planned: browser-only rows
      // need no phone setup, and any native row needs it.
      // eslint-disable-next-line global-require
      const webRows = t.flowPlan.every(r => require('./browser').isWeb(r.platform));
      if (webOnlyFlow(p.flow) !== webRows) p.prereqs = prereqs(p.order, webRows);
      t.flowDefs = p.flow.defs.filter(f => plan.some(r => r.id === f.id));
      if (key === 'LOCAL_FLOW') {
        for (const f of t.flowDefs) {
          const id = 'journey:' + f.id;
          if (!t.criteria.some(c => c.id === id) && f.journey?.length)
            t.criteria.push({ id, text: JSON.stringify(f.journey), source: 'approved journey' });
        }
      }
      save(dir, p, key + ' planned funnels');
      out(JSON.stringify({ rows: t.flowPlan, definitions: t.flowDefs }, null, 2));
      return 0;
    }
    case 'observe': {
      const t = ticketOf(p, key);
      const file = evidencePaths(dir, args.file, { required: true })[0];
      const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const row = t.flowPlan?.find(r => r.key === data.key);
      if (!row) throw new Error('Unknown row. Run plan first.');
      const root = loadCfg().repoRoot || process.cwd();
      const tokensFile = require('./uat-prereqs').readUat(root).data?.analytics?.adjustTokensFile;
      const tokens = tokensFile ? JSON.parse(fs.readFileSync(path.resolve(root, tokensFile), 'utf8')) : {};
      flows.record(dir, t, row, t.flowDefs.find(f => f.id === row.id), data, files =>
        evidencePaths(dir, files.join(','), { required: files.length > 0 }), tokens.tokens || tokens,
        fs.statSync(path.join(dir, file)).mtime.toISOString(), Object.values(p.tickets));
      syncFlowChecks(t, dir);
      save(dir, p, key + ' observed ' + row.key);
      out(JSON.stringify(matrix(t, dir).find(r => r.key === row.key)));
      return 0;
    }
    case 'start': {
      const t = ticketOf(p, key);
      t.status = t.status === 'done' ? 'done' : 'running';
      t.startedAt = t.startedAt || new Date().toISOString();
      if (str(args.title)) t.title = str(args.title);
      if (str(args.app)) t.app = str(args.app);
      save(dir, p, `${t.key} started`);
      out(`OK: ${t.key} running`);
      return 0;
    }
    case 'qa': {
      const t = ticketOf(p, key);
      const status = args._.slice(2).join(' ').trim();
      if (!status) throw new Error('qa needs the status, for example: uat.js qa ABC-101 Done');
      t.qaStatus = status;
      save(dir, p, `${t.key} QA sub-task: ${status}`);
      out(`OK: ${t.key} QA sub-task ${status}`);
      return 0;
    }
    case 'criterion': {
      const t = ticketOf(p, key);
      const id = str(args._[2]);
      if (!id || !str(args.text)) throw new Error('criterion needs an id and --text');
      if (!CRITERION_SOURCES.includes(str(args.source))) {
        throw new Error(`--source must be one of ${CRITERION_SOURCES.join(', ')}. Criteria come from the ticket, its parent, a BRD or a design, never from the code`);
      }
      const entry = { id, text: str(args.text), source: str(args.source) };
      const i = t.criteria.findIndex(c => c.id === id);
      if (i >= 0) t.criteria[i] = entry; else t.criteria.push(entry);
      save(dir, p, `${t.key} criterion ${id}`);
      out(`OK: ${t.key} criterion ${id} (${t.criteria.length} in total)`);
      return 0;
    }
    case 'criteria': {
      const t = ticketOf(p, key);
      let markdown;
      let fromFile = '';
      if (str(args.from)) {
        fromFile = path.resolve(str(args.from));
        markdown = fs.readFileSync(fromFile, 'utf8');
      } else if (args.jira === true) {
        markdown = (deps.fetchTicket || fetchTicketMarkdown)(t.key);
      } else {
        throw new Error('criteria needs --jira (read the ticket through tracker.js) or --from <ticket.md>');
      }
      // eslint-disable-next-line global-require
      const C = require('./uat-criteria.js');
      const found = C.extract(markdown);
      out(C.format(t.key, found));
      if (args['dry-run'] === true || !found.length) return found.length ? 0 : 4;
      if (!fromFile) {
        const saved = path.join(dir, 'tickets', `${t.key}.md`);
        fs.mkdirSync(path.dirname(saved), { recursive: true });
        fs.writeFileSync(saved, markdown);
      }
      if (args.replace === true) t.criteria = t.criteria.filter(c => !['story', 'parent', 'field'].includes(c.source));
      let added = 0;
      for (const c of found) {
        if (t.criteria.some(x => x.id === c.id)) continue;
        t.criteria.push({ id: c.id, text: c.text, source: c.source, imported: true });
        added += 1;
      }
      save(dir, p, `${t.key}: ${added} criteria read from the ticket`);
      out(`OK: ${t.key} ${added} added, ${found.length - added} already there (${t.criteria.length} in total)`);
      return 0;
    }
    case 'check': {
      const t = ticketOf(p, key);
      const id = str(args._[2]);
      const status = str(args._[3]).toLowerCase();
      if (!id || !CHECK_STATUS.includes(status)) throw new Error(`check needs an id and one of ${CHECK_STATUS.join(', ')}`);
      const kind = str(args.kind) || (str(args.criterion) ? 'criterion' : '');
      if (!CHECK_KINDS.includes(kind)) throw new Error(`--kind must be one of ${CHECK_KINDS.join(', ')}`);
      if (str(args.criterion) && !t.criteria.some(c => c.id === str(args.criterion))) {
        throw new Error(`${t.key} has no criterion ${str(args.criterion)}: add it with uat.js criterion first`);
      }
      const evidence = evidencePaths(dir, args.evidence, { required: status !== 'blocked' });
      if (status === 'blocked' && !str(args.note)) throw new Error('a blocked check needs --note saying what blocked it');
      const locale = str(args.locale);
      const known = (p.languages && p.languages.locales) || [];
      if (locale && known.length && !known.includes(locale)) throw new Error(`--locale must be one of the batch languages: ${known.join(', ')}`);
      if (kind === 'locale' && !locale) throw new Error('a locale check needs --locale');
      const entry = { id, kind, title: str(args.title) || id, criterion: str(args.criterion) || null, status, evidence, note: str(args.note), at: new Date().toISOString() };
      if (locale) entry.locale = locale;
      const i = t.checks.findIndex(c => c.id === id);
      if (i >= 0) t.checks[i] = entry; else t.checks.push(entry);
      if (t.status === 'queued') { t.status = 'running'; t.startedAt = entry.at; }
      save(dir, p, `${t.key} ${id} ${status}`);
      out(`OK: ${t.key} ${id} ${status}${evidence.length ? ` (${evidence.length} evidence file(s))` : ''}`);
      return 0;
    }
    case 'issue': {
      const t = ticketOf(p, key);
      if (args.waive !== undefined || args.unwaive !== undefined) {
        const undo = args.unwaive !== undefined;
        const ids = str(undo ? args.unwaive : args.waive).split(',').map(x => x.trim()).filter(Boolean);
        if (!ids.length) throw new Error(`--${undo ? 'unwaive' : 'waive'} needs issue ids, e.g. I3,I7`);
        const list = ids.map((id) => {
          const i = t.issues.find(x => x.id === id);
          if (!i) throw new Error(`${t.key} has no issue ${id}`);
          return i;
        });
        if (!undo && !str(args.reason)) throw new Error('--waive needs --reason saying why the team sets these aside');
        for (const i of list) {
          if (undo) delete i.waived;
          else i.waived = { reason: str(args.reason), at: new Date().toISOString() };
        }
        if (t.status === 'done') {
          const v = computeVerdict(t, { dir, needs: p.needs, languages: p.languages });
          t.verdict = v.verdict;
          t.reasons = v.reasons;
        }
        save(dir, p, `${t.key} ${undo ? 'counts again' : 'set aside'}: ${ids.join(', ')}`);
        // A report written earlier would now disagree with progress.json (and the
        // quality gate would reject it), so write it again from the saved state.
        if (fs.existsSync(path.join(dir, 'report.json'))) writeReport(dir, p);
        out(`OK: ${t.key} ${ids.join(', ')} ${undo ? 'count again' : 'set aside'}`);
        return 0;
      }
      const evidence = evidencePaths(dir, args.evidence, { required: true });
      if (!str(args.title)) throw new Error('issue needs --title');
      if (!CATEGORIES[str(args.category)]) throw new Error(`--category must be one of ${Object.keys(CATEGORIES).join(', ')}`);
      if (!SEVERITIES.includes(str(args.severity))) throw new Error(`--severity must be one of ${SEVERITIES.join(', ')}`);
      if (str(args.check) && !t.checks.some(c => c.id === str(args.check))) throw new Error(`${t.key} has no check ${str(args.check)}`);
      if (str(args.row) && !(t.flowPlan || []).some(r => r.key === str(args.row))) throw new Error(`${t.key} has no planned row ${str(args.row)}`);
      const id = `I${t.issues.length + 1}`;
      t.issues.push({ id, title: str(args.title), category: str(args.category), severity: str(args.severity), check: str(args.check) || null,
        ...(str(args.row) ? { row: str(args.row) } : {}),
        expected: str(args.expected), actual: str(args.actual), steps: str(args.steps), evidence, at: new Date().toISOString() });
      save(dir, p, `${t.key} issue ${id} (${str(args.severity)})`);
      out(`OK: ${t.key} issue ${id} recorded with ${evidence.length} evidence file(s)`);
      return 0;
    }
    case 'skip': {
      const t = ticketOf(p, key);
      if (!str(args.journey)) throw new Error('skip needs --journey <id>');
      const hits = (t.flowPlan || []).filter(r => r.id === str(args.journey)
        && (!str(args.platform) || r.platform === str(args.platform)) && (!str(args.locale) || r.locale === str(args.locale)));
      if (!hits.length) throw new Error(`${t.key} has no planned row for ${[args.journey, args.platform, args.locale].filter(Boolean).join(' ')}`);
      if (args.undo) {
        for (const r of hits) delete r.skipped;
      } else {
        if (!str(args.reason)) throw new Error('skip needs --reason saying why the rows are left out');
        for (const r of hits) r.skipped = { reason: str(args.reason), at: new Date().toISOString() };
      }
      if (t.status === 'done') {
        const v = computeVerdict(t, { dir, needs: p.needs, languages: p.languages });
        t.verdict = v.verdict;
        t.reasons = v.reasons;
      }
      save(dir, p, `${t.key} ${args.undo ? 'put back' : 'skipped'} ${hits.map(r => r.key).join(', ')}`);
      out(`OK: ${hits.length} row(s) ${args.undo ? 'put back' : 'skipped'}: ${hits.map(r => r.key).join(', ')}`);
      return 0;
    }
    case 'need': {
      if (args.resolve !== undefined) {
        const n = p.needs[Number(args.resolve) - 1];
        if (!n) throw new Error(`no open item ${args.resolve}`);
        n.resolved = true;
        n.resolvedAt = new Date().toISOString();
        if (str(args.note)) n.answer = str(args.note);
        save(dir, p, `resolved: ${n.note}`);
        out(`OK: item ${args.resolve} resolved`);
        return 0;
      }
      const t = ticketOf(p, key);
      if (!str(args.note)) throw new Error('need needs --note saying what a person must do');
      p.needs.push({ ticket: t.key, note: str(args.note), at: new Date().toISOString(), resolved: false });
      save(dir, p, `${t.key} needs a person: ${str(args.note)}`);
      out(`OK: item ${p.needs.length} added for ${t.key}`);
      return 0;
    }
    case 'now': {
      const t = ticketOf(p, key);
      const shot = args.screenshot ? evidencePaths(dir, args.screenshot, { required: true })[0] : null;
      p.now = { ticket: t.key, text: str(args.text) || 'working', screenshot: shot, at: new Date().toISOString() };
      save(dir, p);
      out(`OK: now ${t.key}: ${p.now.text}`);
      return 0;
    }
    case 'finish': {
      const t = ticketOf(p, key);
      syncFlowChecks(t, dir);
      const v = computeVerdict(t, { dir, needs: p.needs, languages: p.languages });
      t.verdict = v.verdict;
      t.reasons = v.reasons;
      t.status = 'done';
      t.finishedAt = new Date().toISOString();
      if (p.now && p.now.ticket === t.key) p.now = null;
      save(dir, p, `${t.key} ${v.verdict}`);
      out(`${v.verdict}: ${t.key}`);
      for (const r of v.reasons) out(`  ${r}`);
      return 0;
    }
    case 'status': {
      writeDashboard(dir, p);
      const c = counts(p);
      if (args.json) { out(JSON.stringify({ batch: p.batch, status: p.status, counts: c, overall: overallOf(p) }, null, 2)); return 0; }
      out(`${p.batch} (${p.status}): ${c.accepted} accepted, ${c.rejected} rejected, ${c.needsHuman} need a person, ${c.running} running, ${c.queued} queued`);
      const lc = languageCoverage(p);
      if (lc) out(`  languages: ${lc.locales.map(l => `${l}${lc.rtl.includes(l) ? ' (right to left)' : ''}`).join(', ')}; main ${lc.main}${p.languages.switchHow ? `; switch: ${p.languages.switchHow}` : ''}`);
      for (const k of p.order) {
        const t = p.tickets[k];
        const tally = CHECK_STATUS.map(s => `${t.checks.filter(ch => ch.status === s).length} ${s}`).join(', ');
        const missing = lc ? lc.locales.filter(l => !t.checks.some(ch => (ch.locale || lc.main) === l)) : [];
        const aside = t.issues.filter(i => i.waived).length;
        const off = t.issues.filter(i => !i.waived && issueSkipped(t, i)).length;
        const open = t.issues.filter(i => !i.waived && !issueSkipped(t, i));
        out(`  ${k.padEnd(12)} ${(t.verdict || t.status).padEnd(12)} ${tally}, ${open.length} issue(s)${aside ? ` (+${aside} set aside)` : ''}${off ? ` (+${off} on skipped journeys)` : ''}${missing.length ? `, no check yet in ${missing.join(', ')}` : ''}`);
        const plan = (t.flowPlan || []).filter(r => !r.skipped);
        if (plan.some(r => r.priority || r.mode || r.needs)) {
          const by = flows.PRIORITIES.map(x => [x, plan.filter(r => r.priority === x).length]).filter(([, n]) => n).map(([x, n]) => `${n} ${x}`);
          const walks = plan.filter(r => r.mode === 'walk').length;
          const waiting = plan.filter(r => r.needs && !r.details);
          out(`               rows: ${plan.length}${by.length ? ` (${by.join(', ')})` : ''}${walks ? `, ${walks} screen walk(s)` : ''}${waiting.length ? `, ${waiting.length} waiting on data` : ''}`);
          for (const need of [...new Set(waiting.map(r => r.needs))]) {
            out(`               needs: ${need} (${[...new Set(waiting.filter(r => r.needs === need).map(r => r.id))].join(', ')})`);
          }
        }
      }
      return 0;
    }
    case 'report': {
      for (const t of Object.values(p.tickets)) if (t.flowPlan) syncFlowChecks(t, dir);
      for (const t of Object.values(p.tickets)) {
        if (t.flowRequired && t.status === 'done') Object.assign(t, computeVerdict(t, { dir, needs: p.needs, languages: p.languages }));
      }
      const unfinished = p.order.filter(k => p.tickets[k].status !== 'done');
      save(dir, p, 'report written');
      const json = writeReport(dir, p);
      out(`OK: report ${path.join(dir, 'report.md')} (overall ${json.overall})`);
      if (unfinished.length) out(`WARN: not finished: ${unfinished.join(', ')}`);
      return 0;
    }
    case 'export': {
      // eslint-disable-next-line global-require
      const ex = require('./uat-export.js');
      const who = str(args.for) || 'product';
      if (!['product', 'qa', 'all'].includes(who)) throw new Error('--for must be product, qa or all');
      if (who !== 'qa') out(`OK: summary for product ${ex.summaryFile(p, dir, { out: who === 'product' ? str(args.out) : '' }).file}`);
      if (who !== 'product') {
        const made = ex.qaBundle(p, dir, { out: who === 'qa' ? str(args.out) : '' });
        out(`OK: QA ${made.zipped ? 'zip' : 'folder (no zip tool found)'} ${made.file}`);
      }
      return 0;
    }
    case 'write-ups': {
      // Copy the issue-style write-ups ("report") from the row files into the
      // batch without observing again: statuses, notes and evidence stay.
      const from = path.resolve(dir, str(args.from) || 'rows');
      if (!fs.existsSync(from)) throw new Error(`no row folder ${from}`);
      const byKey = new Map();
      for (const t of Object.values(p.tickets)) for (const r of t.flowPlan || []) byKey.set(r.key, r);
      let rowsSeen = 0, written = 0, unknown = 0;
      for (const f of fs.readdirSync(from).filter(n => n.endsWith('.json')).sort()) {
        let data;
        try { data = JSON.parse(fs.readFileSync(path.join(from, f), 'utf8')); } catch (_) { continue; }
        if (!data || !data.key) continue;
        const row = byKey.get(data.key);
        if (!row || !row.details) { unknown++; continue; }
        rowsSeen++;
        for (const axis of ['business', 'ui']) {
          const rep = flows.cleanReport((data[axis] || {}).report);
          if (rep && row.details[axis]) { row.details[axis].report = rep; written++; }
        }
      }
      save(dir, p, `write-ups: ${written} from ${path.relative(dir, from) || '.'}`);
      out(`OK: ${written} write-up(s) from ${rowsSeen} row file(s)${unknown ? `, ${unknown} file(s) for rows this batch does not have` : ''}`);
      return 0;
    }
    case 'gates': {
      // Re-read releaseGates from qc.uat.json (a batch keeps the gates it
      // started with), then show each gate met or not.
      // eslint-disable-next-line global-require
      const gates = require('./uat-gates.js').normalize(require('./uat-prereqs.js').readUat(loadCfg().repoRoot || process.cwd()).data || {});
      if (gates) p.releaseGates = gates;
      else delete p.releaseGates;
      save(dir, p, gates ? `release gates: ${gates.map(g => g.id).join(', ')}` : 'release gates removed');
      // eslint-disable-next-line global-require
      const results = require('./uat-dashboard.js').gatesFor(p, dir);
      if (!results) { out(gates ? 'No journey rows in this batch: release gates apply to journey runs.' : 'No releaseGates in qc.uat.json: add "releaseGates": true for the six built-in gates.'); return 0; }
      // eslint-disable-next-line global-require
      out(require('./uat-gates.js').format(results));
      return 0;
    }
    case 'dashboard': {
      save(dir, p);
      out(`OK: ${path.join(dir, 'dashboard.html')}`);
      return 0;
    }
    case 'publish': {
      if (String(key).toUpperCase() === 'LOCAL_FLOW') throw new Error('Local funnels cannot publish');
      const t = ticketOf(p, key);
      if (args.yes !== true) throw new Error('publish writes to Jira: ask for approval first, then pass --yes');
      if (!t.verdict) throw new Error(`${t.key} has no verdict yet: run uat.js finish ${t.key}`);
      const draft = path.join(dir, 'jira', `${t.key}.md`);
      if (!fs.existsSync(draft)) throw new Error('no Jira draft: run uat.js report first');
      // Post what the batch says now, not a draft written before a later change
      // (a waived issue must never reach Jira as active).
      const fresh = jiraDraft(p, t);
      if (fs.readFileSync(draft, 'utf8') !== fresh) {
        writeAtomic(draft, fresh);
        out(`NOTE: ${t.key} draft was out of date and was rebuilt from progress.json before posting`);
      }
      // eslint-disable-next-line global-require
      const cp = require('child_process');
      const tracker = path.join(__dirname, 'tracker.js');
      const r = cp.spawnSync(process.execPath, [tracker, 'comment', t.key, '--file', draft], { encoding: 'utf8' });
      out(String(r.stdout || '').trim() || String(r.stderr || '').trim());
      if (r.status !== 0) return r.status || 1;
      // eslint-disable-next-line global-require
      const uatCfg = require('./uat-prereqs.js').readUat(loadCfg().repoRoot || process.cwd()).data || {};
      if (t.verdict === VERDICTS.ACCEPT && uatCfg.writeBack === 'comment-and-transition' && str(uatCfg.acceptStatus)) {
        const tr = cp.spawnSync(process.execPath, [tracker, 'transition', t.key, '--to', uatCfg.acceptStatus], { encoding: 'utf8' });
        out(String(tr.stdout || '').trim() || String(tr.stderr || '').trim());
        if (tr.status !== 0) return tr.status || 1;
      }
      p.log.push({ at: new Date().toISOString(), text: `${t.key} published to Jira` });
      save(dir, p);
      return 0;
    }
    default:
      throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

module.exports = {
  main, computeVerdict, buildReport, languageCoverage, cellText, jiraDraft, overallOf, counts, createServer, parseTickets, emptyProgress, newTicket, matrix, issueSkipped, refreshPlan,
  CATEGORIES, VERDICTS, CHECK_KINDS,
};

if (require.main === module) {
  try {
    const code = main(process.argv.slice(2));
    if (code && typeof code.then === 'function') {
      code.then((c) => { process.exitCode = c; }, (err) => {
        process.stderr.write(`ERROR: ${err && err.message ? err.message : err}\n`);
        process.exitCode = 1;
      });
    } else if (code !== null) process.exitCode = code;
  } catch (err) {
    process.stderr.write(`ERROR: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  }
}
