'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadDefs, verify, parseEvents, projectApps } = require('./funnel');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const NATIVE = ['device', 'android', 'ios', 'huawei'];
// Every platform a funnel or a run may name; anything else is a typo that
// would silently drop coverage.
const PLATFORMS = [...NATIVE, 'web', 'mobile-web'];
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const axes = ['business', 'analytics', 'ui'];
const PRIORITIES = ['P1', 'P2', 'P3'];
// An axis a row does not judge (no analytics for the journey, or a screen
// walk that only looks at the screens): shown, never counted.
const NOT_JUDGED = 'n/a';
function requireValue(ok, message) { if (!ok) throw new Error(message); }

function catalog(root) {
  const uat = read(path.join(root, 'qc.uat.json'));
  const defs = loadDefs(path.resolve(root, uat.analytics?.funnelsFile || 'qc.funnels.json'));
  return defs.map(f => {
    requireValue(/^[\w-]+$/.test(f.id), 'Use letters, digits, _ or - in funnel IDs');
    requireValue(f.impact === undefined || (Array.isArray(f.impact) && f.impact.every(w => typeof w === 'string')),
      'Funnel ' + f.id + ': impact must be a list of words');
    requireValue(f.platforms === undefined || (Array.isArray(f.platforms) && f.platforms.length > 0 && f.platforms.every(x => PLATFORMS.includes(x))),
      'Funnel ' + f.id + ': platforms must be a non-empty list of ' + PLATFORMS.join(', '));
    requireValue(f.priority === undefined || PRIORITIES.includes(f.priority),
      'Funnel ' + f.id + ': priority must be one of ' + PRIORITIES.join(', '));
    requireValue(f.locales === undefined || (Array.isArray(f.locales) && f.locales.length > 0 && f.locales.every(l => typeof l === 'string' && l)),
      'Funnel ' + f.id + ': locales must be a non-empty list of language codes');
    requireValue(f.walk === undefined || (f.walk && typeof f.walk === 'object' && !Array.isArray(f.walk) &&
      Object.values(f.walk).every(list => Array.isArray(list) && list.length > 0 && list.every(x => PLATFORMS.includes(x)))),
      'Funnel ' + f.id + ': walk maps a language to a non-empty list of platforms (' + PLATFORMS.join(', ') + ')');
    requireValue(!f.walk || !f.locales || Object.keys(f.walk).every(l => !f.locales.includes(l)),
      'Funnel ' + f.id + ': a language is either run in full (locales) or walked (walk), not both');
    requireValue(f.blockedUnless === undefined || (typeof f.blockedUnless === 'string' && f.blockedUnless.trim()),
      'Funnel ' + f.id + ': blockedUnless must say what is needed');
    const journey = uat.criticalJourneys?.find(j => (j.funnel || j.id) === f.id);
    // P1 means key journey: it is in the critical scope whatever critical says.
    const critical = f.priority === 'P1' || (f.critical ?? (f.priority ? false : !!journey));
    return { ...f, critical, journey: f.journey || journey?.steps || [] };
  });
}

function select(defs, scope, text, failed = []) {
  const hits = defs.filter(f => (f.impact || []).some(word => typeof word === 'string' &&
    word.trim() && text.toLowerCase().includes(word.trim().toLowerCase())));
  let list;
  switch (scope) {
    case 'all': list = defs; break;
    case 'critical': list = defs.filter(f => f.critical); break;
    case 'failed': list = defs.filter(f => failed.includes(f.id)); break;
    case 'affected': list = hits.length ? hits : defs; break;
    case 'release': list = hits.length ? defs.filter(f => f.critical || hits.includes(f)) : defs; break;
    default: {
      const ids = scope.split(',');
      for (const id of ids) requireValue(defs.some(f => f.id === id), 'Unknown funnel ' + id);
      list = defs.filter(f => ids.includes(f.id));
    }
  }
  requireValue(list.length, 'No funnels matched ' + scope);
  return list;
}

function previous(root, env, from) {
  const files = [];
  function visit(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.isFile() && e.name === 'report.json') files.push(file);
    }
  }
  if (from) files.push(from);
  else visit(root);
  for (const file of files.sort((a,b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)) {
    const r = read(file);
    if (r.env === env && r.funnels?.length) return r.funnels.filter(x => x.verdict === 'REJECT').map(x => x.id);
  }
  throw new Error('No prior funnel report for this environment');
}

// A funnel without a platform list applies everywhere. `device` (any connected
// phone) applies only when the list names a native platform, so a web-only
// funnel never gets a device row.
function applies(f, platform) {
  if (!f.platforms) return true;
  if (platform === 'device') return f.platforms.some(x => NATIVE.includes(x));
  return f.platforms.includes(platform);
}

// Platforms that will get at least one row for this scope. Browser-only
// batches skip native prerequisites based on this, not on the global list.
// `text` is the batch's ticket keys, titles and criteria, so the affected and
// release scopes choose the same funnels here as plan does later.
function platformsFor(defs, scope, platforms, failed = [], text = '') {
  const chosen = select(defs, scope, text, failed);
  return platforms.filter(p => chosen.some(f => applies(f, p)));
}

// One row per journey, platform and language. A journey can name the
// languages it runs in full (locales, default: every batch language it does
// not walk) and the
// languages it only walks (walk: language -> platforms), where the screens
// are looked at for language and layout and nothing else. Rows carry the
// journey's priority and what they wait for (blockedUnless).
function plan(t, policy, locales) {
  const text = [t.key, t.title, JSON.stringify(t.criteria)].join(' ');
  const defs = select(policy.defs, policy.scope, text, policy.failed);
  return defs.flatMap((f) => {
    const extra = {
      ...(f.priority ? { priority: f.priority } : {}),
      ...(f.blockedUnless ? { needs: f.blockedUnless } : {}),
    };
    const walked = Object.keys(f.walk || {});
    const full = f.locales ? locales.filter(l => f.locales.includes(l)) : locales.filter(l => !walked.includes(l));
    const rows = policy.platforms.filter(platform => applies(f, platform)).flatMap(platform => full.map(locale => ({
      id: f.id, platform, locale, key: [f.id, platform, locale].join(':'), ...extra,
    })));
    for (const [locale, platforms] of Object.entries(f.walk || {})) {
      if (!locales.includes(locale) || full.includes(locale)) continue;
      for (const platform of policy.platforms.filter(x => platforms.includes(x) && applies(f, x))) {
        rows.push({ id: f.id, platform, locale, key: [f.id, platform, locale].join(':'), mode: 'walk', ...extra });
      }
    }
    return rows;
  });
}

// The axes a row is judged on: a screen walk looks at the UI only, and a
// journey without analytics is not judged on analytics.
function judgedAxes(f, row) {
  if (row && row.mode === 'walk') return ['ui'];
  return f && f.events === false ? ['business', 'ui'] : axes;
}

// Observed values are per checkpoint. Monetary values use integer minor units.
function business(f, values) {
  const problems = [];
  const missing = [];
  for (const [field, stages] of Object.entries(f.consistent || {})) {
    const data = stages.map(s => values?.[s]?.[field]);
    if (data.length < 2 || data.some(v => v == null || v === '')) missing.push(field);
    else if (data.some(v => v !== data[0])) problems.push(field + ' changed across ' + stages.join(', '));
  }
  for (const stage of f.totals || []) {
    const { price, quantity, discount, shipping, total } = values?.[stage] || {};
    if (![price, quantity, discount, shipping, total].every(Number.isSafeInteger)) missing.push(stage + ' amounts');
    else if (price * quantity - discount + shipping !== total) problems.push(stage + ' total mismatch');
  }
  return { problems, missing };
}

// What a person needs to repeat a row: the test data used (account, product,
// address, payment...) as short label/value text, and the screens visited.
// Anything that looks like a secret is dropped, never shown.
const SECRET_KEY = /pass(word)?|secret|token|cvv|cvc|pin\b|otp/i;
function testData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, 12)) {
    if (SECRET_KEY.test(k) || v == null || typeof v === 'object') continue;
    const text = String(v).trim().slice(0, 160);
    if (text) out[String(k).slice(0, 40)] = text;
  }
  return out;
}
function screenPath(raw) {
  return Array.isArray(raw) ? raw.map(s => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 12) : [];
}

// When the observation was captured: its capturedAt, else the file time the
// caller passes. An older observation never replaces a newer one.
// `batch` is every ticket of the batch: evidence proving a row of another
// ticket is refused too.
// A row axis's write-up in issue form: summary, preconditions, steps, expected
// and actual result, rules checked, links and cleanup. Optional; the plain
// note stays. Anything that is not text is dropped, lengths are capped, and a
// report without a summary and both results is ignored.
const RULE_STATUS = ['pass', 'fail', 'question', 'note'];
function cleanReport(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const text = (v, max = 600) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const list = (v, max = 40) => (Array.isArray(v) ? v.map(x => text(x)).filter(Boolean).slice(0, max) : []);
  const out = {
    summary: text(r.summary, 200),
    preconditions: list(r.preconditions),
    steps: Array.isArray(r.steps) ? r.steps.map(s => (s && typeof s === 'object' && !Array.isArray(s) ? (text(s.group, 120) ? { group: text(s.group, 120) } : null) : text(s)))
      .filter(Boolean).slice(0, 60) : [],
    expected: list(r.expected),
    actual: list(r.actual),
    rules: Array.isArray(r.rules) ? r.rules.filter(x => x && typeof x === 'object')
      .map(x => ({ ref: text(x.ref, 60), status: RULE_STATUS.includes(x.status) ? x.status : 'note', text: text(x.text, 300) }))
      .filter(x => x.ref || x.text).slice(0, 40) : [],
    links: list(r.links, 20),
    cleanup: text(r.cleanup),
  };
  if (!out.summary || !out.expected.length || !out.actual.length) return null;
  for (const k of Object.keys(out)) if (Array.isArray(out[k]) ? !out[k].length : !out[k]) delete out[k];
  return out;
}

// A write-up as Markdown lines, in the order of the dashboard view: summary,
// preconditions, numbered steps (numbers run on across groups), expected and
// actual result, rules checked, links and cleanup. `heading` goes first when
// given. Used by report.md, the tracker drafts and anything else that is text.
const RULE_WORD = { pass: 'Pass', fail: 'Fail', question: 'Question', note: 'Note' };
function reportMarkdown(rep, heading = '') {
  if (!rep) return [];
  const cell = s => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const out = [];
  if (heading) out.push(heading, '');
  out.push(`**${rep.summary}**`, '');
  const list = (title, items) => { if ((items || []).length) out.push(`${title}:`, '', ...items.map(x => `- ${x}`), ''); };
  list('Preconditions', rep.preconditions);
  if ((rep.steps || []).length) {
    out.push('Steps to reproduce:', '');
    let n = 0;
    for (const s of rep.steps) {
      if (typeof s === 'string') out.push(`${n += 1}. ${s}`);
      else out.push('', `*${s.group}*`, '');
    }
    out.push('');
  }
  list('Expected result', rep.expected);
  list('Actual result', rep.actual);
  if ((rep.rules || []).length) {
    out.push('Rules checked:', '', '| Rule | Result | What was checked |', '|---|---|---|');
    for (const r of rep.rules) out.push(`| ${cell(r.ref)} | ${RULE_WORD[r.status] || 'Note'} | ${cell(r.text)} |`);
    out.push('');
  }
  list('Linked', rep.links);
  if (rep.cleanup) out.push(`Cleanup: ${rep.cleanup}`, '');
  return out;
}

// The write-up that explains a problem found on a row: the axis that matches
// the problem's category first, then the other one, and only from an axis that
// failed or was blocked, so a passing write-up never stands for a problem.
const LOOK_CATEGORIES = ['ui', 'localization', 'accessibility'];
function issueReport(row, category) {
  if (!row || !row.details) return null;
  const order = LOOK_CATEGORIES.includes(category) ? ['ui', 'business'] : ['business', 'ui'];
  for (const axis of order) {
    const d = row.details[axis];
    if (d && d.report && ['fail', 'blocked'].includes(d.status)) return { axis, report: d.report };
  }
  return null;
}

function record(dir, t, row, f, data, evidence, tokens = {}, capturedAt = '', batch = [], apps = projectApps()) {
  const at = String(data.capturedAt || capturedAt || '');
  requireValue(!data.capturedAt || !Number.isNaN(Date.parse(data.capturedAt)), 'capturedAt must be an ISO time');
  if (row.capturedAt && at && Date.parse(at) < Date.parse(row.capturedAt))
    throw new Error('Stale observation for ' + row.key + ': captured ' + at + ', the row already holds ' + row.capturedAt);
  const { problems, missing } = business(f, data.values);
  // Evidence proves one row: a file already used by another row is refused.
  const owner = new Map();
  for (const ticket of [t, ...batch.filter(b => b && b !== t && b.key !== t.key)]) {
    for (const other of ticket.flowPlan || []) {
      if (ticket === t && other.key === row.key) continue;
      const label = ticket === t ? other.key : ticket.key + ' ' + other.key;
      for (const c of Object.values(other.details || {})) for (const e of c.evidence || []) owner.set(e, label);
    }
  }
  const details = {};
  const judged = judgedAxes(f, row);
  for (const axis of axes) {
    const item = data[axis] || {};
    if (!judged.includes(axis)) {
      details[axis] = { id: 'flow:' + row.key + ':' + axis, title: row.key + ' ' + axis, kind: axis, locale: row.locale,
        status: NOT_JUDGED, note: row.mode === 'walk' ? 'Screen walk: language and layout only' : 'No analytics for this journey',
        evidence: [], at: new Date().toISOString() };
      continue;
    }
    let status = item.status || 'blocked';
    let note = item.note || '';
    let files = evidence(item.evidence || []);
    let hash = '';
    if (axis === 'analytics') {
      status = 'blocked';
      files = [];
      if (item.log) {
        const [log] = evidence([item.log]);
        files = [log];
        hash = sha256(path.join(dir, log));
        const events = parseEvents(fs.readFileSync(path.join(dir, log), 'utf8'), {tokens, apps});
        if (events.length) {
          const result = verify(f, events);
          status = result.status.toLowerCase();
          note = result.violations.concat(result.unreadable || []).join(', ');
        } else note = 'No parseable events. Confirm capture.';
      }
    }
    for (const file of files) requireValue(!owner.has(file),
      'Evidence ' + file + ' already proves row ' + owner.get(file) + '. Capture separate evidence for ' + row.key);
    requireValue(['pass','fail','blocked'].includes(status), 'Invalid ' + axis + ' status');
    if (!files.length) status = 'blocked';
    if (axis === 'business' && status !== 'blocked') {
      if (problems.length) status = 'fail';
      else if (missing.length && status === 'pass') status = 'blocked';
      note = [note, ...problems, ...missing.map(m => 'Missing ' + m)].filter(Boolean).join(', ');
    }
    const id = 'flow:' + row.key + ':' + axis;
    const check = { id, title: row.key + ' ' + axis, kind: axis === 'business' ? 'journey' : axis,
      locale: row.locale, status, note, evidence: files, at: new Date().toISOString() };
    const report = axis === 'analytics' ? null : cleanReport(item.report);
    if (report) check.report = report;
    if (hash) check.hash = hash;
    if (axis === 'business' && t.key === 'LOCAL_FLOW') check.criterion = 'journey:' + f.id;
    details[axis] = check;
  }
  // Only judged axes become checks: a not-judged axis has no evidence to keep.
  t.checks = t.checks.filter(c => !Object.values(details).some(d => d.id === c.id))
    .concat(Object.values(details).filter(d => d.status !== NOT_JUDGED));
  row.details = details;
  // A screen walk judges the UI only: its values are not kept, so they can't
  // be compared with a full run's.
  row.values = row.mode === 'walk' ? {} : data.values || {};
  row.testData = testData(data.testData);
  row.path = screenPath(data.path || (data.business || {}).path);
  row.capturedAt = at || new Date().toISOString();
  t.status = 'running';
  t.verdict = null;
}

// The analytics log must be the file that was verified: a log appended to or
// edited after its observation counts as blocked until it is observed again.
function rows(t, exists, dir = '') {
  return (t.flowPlan || []).map(row => {
    // A row a person chose to leave out of this run: no result, no verdict.
    if (row.skipped) return { ticket: t.key, ...row, business: 'skipped', analytics: 'skipped', ui: 'skipped', verdict: 'SKIPPED' };
    const statuses = axes.map(a => {
      const c = row.details?.[a];
      if (c && c.status === NOT_JUDGED) return NOT_JUDGED;
      if (!c || !exists(c.evidence)) return 'blocked';
      // A log saved before hashes were kept cannot be shown unchanged.
      if (a === 'analytics' && !c.hash) return 'blocked';
      if (c.hash && dir && sha256(path.join(dir, c.evidence[0])) !== c.hash) return 'blocked';
      return c.status;
    });
    const [business, analytics, ui] = statuses;
    return { ticket: t.key, ...row, business, analytics, ui, advisory: row.priority === 'P3',
      verdict: statuses.includes('fail') ? 'REJECT' : statuses.includes('blocked') ? 'NEEDS HUMAN' : 'ACCEPT' };
  });
}

function compare(rows, defs) {
  const issues = [];
  for (const r of rows) {
    const fields = defs.find(f => f.id === r.id)?.compare || [];
    if (r.mode === 'walk') continue;
    for (const field of fields) {
      const [stage, name] = field.split('.');
      const value = r.values?.[stage]?.[name];
      // Screen walks are UI only: they are never a peer, for either check.
      const peers = rows.filter(other => other.id === r.id && other.locale === r.locale && other.platform !== r.platform && other.mode !== 'walk');
      if (value == null) { if (peers.length) issues.push('Missing ' + field + ' on ' + r.key); }
      else if (peers.some(other => other.values?.[stage]?.[name] != null &&
        other.values[stage][name] !== value)) issues.push(field + ' differs on ' + r.key);
    }
  }
  return issues;
}
module.exports = { cleanReport, reportMarkdown, issueReport, PLATFORMS, PRIORITIES, NOT_JUDGED, judgedAxes, catalog, select, previous, plan, applies, platformsFor, business, record, rows, compare, testData, screenPath };
