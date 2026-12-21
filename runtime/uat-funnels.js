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
    const journey = uat.criticalJourneys?.find(j => (j.funnel || j.id) === f.id);
    return { ...f, critical: f.critical ?? !!journey, journey: f.journey || journey?.steps || [] };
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

function plan(t, policy, locales) {
  const text = [t.key, t.title, JSON.stringify(t.criteria)].join(' ');
  const defs = select(policy.defs, policy.scope, text, policy.failed);
  return defs.flatMap(f => policy.platforms.filter(platform => applies(f, platform)
  ).flatMap(platform => locales.map(locale => ({
    id: f.id, platform, locale, key: [f.id, platform, locale].join(':'),
  }))));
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
  for (const axis of axes) {
    const item = data[axis] || {};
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
    if (hash) check.hash = hash;
    if (axis === 'business' && t.key === 'LOCAL_FLOW') check.criterion = 'journey:' + f.id;
    details[axis] = check;
  }
  t.checks = t.checks.filter(c => !Object.values(details).some(d => d.id === c.id)).concat(Object.values(details));
  row.details = details;
  row.values = data.values || {};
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
      if (!c || !exists(c.evidence)) return 'blocked';
      // A log saved before hashes were kept cannot be shown unchanged.
      if (a === 'analytics' && !c.hash) return 'blocked';
      if (c.hash && dir && sha256(path.join(dir, c.evidence[0])) !== c.hash) return 'blocked';
      return c.status;
    });
    const [business, analytics, ui] = statuses;
    return { ticket: t.key, ...row, business, analytics, ui,
      verdict: statuses.includes('fail') ? 'REJECT' : statuses.includes('blocked') ? 'NEEDS HUMAN' : 'ACCEPT' };
  });
}

function compare(rows, defs) {
  const issues = [];
  for (const r of rows) {
    const fields = defs.find(f => f.id === r.id)?.compare || [];
    for (const field of fields) {
      const [stage, name] = field.split('.');
      const value = r.values?.[stage]?.[name];
      const peers = rows.filter(other => other.id === r.id && other.locale === r.locale && other.platform !== r.platform);
      if (value == null) { if (peers.length) issues.push('Missing ' + field + ' on ' + r.key); }
      else if (rows.some(other => other.id === r.id && other.locale === r.locale &&
        other.platform !== r.platform && other.values?.[stage]?.[name] != null &&
        other.values[stage][name] !== value)) issues.push(field + ' differs on ' + r.key);
    }
  }
  return issues;
}
module.exports = { PLATFORMS, catalog, select, previous, plan, applies, platformsFor, business, record, rows, compare, testData, screenPath };
