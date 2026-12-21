'use strict';
const fs = require('fs');
const path = require('path');
const { loadDefs, verify, parseEvents } = require('./funnel');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const axes = ['business', 'analytics', 'ui'];
function requireValue(ok, message) { if (!ok) throw new Error(message); }

function catalog(root) {
  const uat = read(path.join(root, 'qc.uat.json'));
  const defs = loadDefs(path.resolve(root, uat.analytics?.funnelsFile || 'qc.funnels.json'));
  return defs.map(f => {
    requireValue(/^[\w-]+$/.test(f.id), 'Use letters, digits, _ or - in funnel IDs');
    const journey = uat.criticalJourneys?.find(j => (j.funnel || j.id) === f.id);
    return { ...f, critical: f.critical ?? !!journey, journey: f.journey || journey?.steps || [] };
  });
}

function select(defs, scope, text, failed = []) {
  const hits = defs.filter(f => (f.impact || []).some(word =>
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

function plan(t, policy, locales) {
  const text = [t.key, t.title, JSON.stringify(t.criteria)].join(' ');
  const defs = select(policy.defs, policy.scope, text, policy.failed);
  return defs.flatMap(f => policy.platforms.filter(platform =>
    !f.platforms || platform === 'device' || f.platforms.includes(platform)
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

function record(dir, t, row, f, data, evidence, tokens = {}) {
  const { problems, missing } = business(f, data.values);
  const details = {};
  for (const axis of axes) {
    const item = data[axis] || {};
    let status = item.status || 'blocked';
    let note = item.note || '';
    let files = evidence(item.evidence || []);
    if (axis === 'analytics') {
      status = 'blocked';
      if (item.log) {
        const [log] = evidence([item.log]);
        files = [log];
        const events = parseEvents(fs.readFileSync(path.join(dir, log), 'utf8'), {tokens});
        if (events.length) {
          const result = verify(f, events);
          status = result.status.toLowerCase();
          note = result.violations.join(', ');
        } else note = 'No parseable events. Confirm capture.';
      }
    }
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
    if (axis === 'business' && t.key === 'LOCAL_FLOW') check.criterion = 'journey:' + f.id;
    details[axis] = check;
  }
  t.checks = t.checks.filter(c => !Object.values(details).some(d => d.id === c.id)).concat(Object.values(details));
  row.details = details;
  row.values = data.values || {};
  t.status = 'running';
  t.verdict = null;
}

function rows(t, exists) {
  return (t.flowPlan || []).map(row => {
    const statuses = axes.map(a => {
      const c = row.details?.[a];
      return c && exists(c.evidence) ? c.status : 'blocked';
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
      if (value == null) issues.push('Missing ' + field + ' on ' + r.key);
      else if (rows.some(other => other.id === r.id && other.locale === r.locale &&
        other.platform !== r.platform && other.values?.[stage]?.[name] != null &&
        other.values[stage][name] !== value)) issues.push(field + ' differs on ' + r.key);
    }
  }
  return issues;
}
module.exports = { catalog, select, previous, plan, business, record, rows, compare };
