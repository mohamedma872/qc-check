'use strict';

// What has to be in place before a UAT batch can start. The per-app answers
// live in qc.uat.json at the repository root (see qc.uat.example.json). The
// file holds pointers and names, never secrets: accounts are credential
// profile names, cards are a reference to where the sandbox cards are kept.
//
// Each item says who provides it and how often (app, release or ticket).
// "required" items block the start; "when" items are needed only when a
// ticket touches that area, so a missing one is shown but does not block:
// a check that needs it ends blocked, which makes that ticket NEEDS HUMAN.

const fs = require('fs');
const path = require('path');

const GROUPS = ['Jira and tickets', 'Builds and environments', 'Accounts and payments', 'Test data', 'Funnels and analytics', 'Devices and people'];

function get(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

function filled(v) {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.values(v).some(filled);
  return v !== undefined && v !== null && String(v).trim() !== '';
}

// A value that reads like a relative file path must exist; anything else is
// taken as a description of where the data lives.
function looksLikePath(v) {
  return typeof v === 'string' && !/\s/.test(v) && /\.[A-Za-z0-9]{1,6}$/.test(v) && !/^https?:/.test(v);
}

function field(key) {
  return (ctx) => {
    const v = get(ctx.uat, key);
    if (!filled(v)) return { ok: false, detail: `set ${key} in qc.uat.json` };
    if (looksLikePath(v) && !fs.existsSync(path.resolve(ctx.root, v))) return { ok: false, detail: `${v} not found` };
    return { ok: true, detail: Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? 'set' : String(v) };
  };
}

function anyField(keys) {
  return (ctx) => {
    const results = keys.map(k => field(k)(ctx));
    const hit = results.find(r => r.ok);
    return hit || results[0];
  };
}

function jiraAccess(ctx) {
  const t = ctx.cfg.tracker || {};
  if (t.kind === 'jira' && t.rest && t.rest.enabled) {
    const names = [t.rest.baseUrlEnv || 'JIRA_BASE_URL', t.rest.emailEnv || 'JIRA_EMAIL', t.rest.tokenEnv || 'JIRA_API_TOKEN'];
    const missing = names.filter(n => !ctx.env[n]);
    return missing.length ? { ok: false, detail: `set ${missing.join(', ')} in the environment` } : { ok: true, detail: 'Jira REST, token from the environment' };
  }
  if (t.tools && filled(t.tools.getIssue)) return { ok: true, detail: `agent tool ${t.tools.getIssue}` };
  return { ok: false, detail: 'set tracker.kind "jira" with tracker.rest, or tracker.tools.getIssue, in qc.config.json' };
}

function ticketList(ctx) {
  if (!ctx.tickets || !ctx.tickets.length) return { ok: false, detail: 'pass the tickets: qc-check run uat ABC-101,ABC-102' };
  return { ok: true, detail: `${ctx.tickets.length} ticket(s)` };
}

function backend(ctx) {
  const b = ctx.cfg.backend || {};
  const url = (b.baseUrls || {})[ctx.env.QC_ENV || ctx.envName];
  if (url) return { ok: true, detail: `${ctx.envName}: ${url}` };
  return field('backend')(ctx);
}

function funnels(ctx) {
  const file = path.resolve(ctx.root, get(ctx.uat, 'analytics.funnelsFile') || 'qc.funnels.json');
  if (!fs.existsSync(file)) return { ok: false, detail: `${path.relative(ctx.root, file)} not found` };
  try {
    // eslint-disable-next-line global-require
    const list = require('./funnel.js').loadDefs(file);
    return { ok: true, detail: `${list.length} funnel(s): ${list.map(f => f.id).join(', ')}` };
  } catch (err) {
    return { ok: false, detail: err.message };
  }
}

function devices(ctx) {
  const d = ctx.cfg.devices || {};
  const on = ['android', 'android_tablet', 'ios'].filter(n => d[n] && d[n].enabled === true);
  return on.length ? { ok: true, detail: on.join(', ') } : { ok: false, detail: 'enable a device profile in qc.config.json' };
}

function journeys(ctx) {
  const list = get(ctx.uat, 'criticalJourneys');
  if (!Array.isArray(list) || !list.length) return { ok: false, detail: 'list criticalJourneys in qc.uat.json' };
  const bad = list.filter(j => !j || !j.id || !Array.isArray(j.steps) || !j.steps.length);
  if (bad.length) return { ok: false, detail: 'every critical journey needs an id and steps' };
  return { ok: true, detail: list.map(j => j.id).join(', ') };
}

function capture(ctx) {
  const v = get(ctx.uat, 'analytics.capture');
  const known = ['qc-tap', 'in-app-viewer', 'firebase-verbose'];
  if (!filled(v)) return { ok: false, detail: `set analytics.capture to one of ${known.join(', ')}` };
  if (!known.includes(v)) return { ok: false, detail: `analytics.capture "${v}" is not one of ${known.join(', ')}` };
  return { ok: true, detail: v };
}

function languages(ctx) {
  // eslint-disable-next-line global-require
  const l = require('./uat-locale.js').languagesOf({ uat: ctx.uat, cfg: ctx.cfg });
  const rtl = l.rtl.length ? ` (right to left: ${l.rtl.join(', ')})` : '';
  if (l.locales.length > 1 && !l.switchHow) return { ok: true, detail: `${l.locales.join(', ')}${rtl}; add languages.switch to say how to change the language in the app` };
  return { ok: true, detail: `${l.locales.join(', ')}${rtl}${l.locales.length > 1 ? `; switch: ${l.switchHow}` : ''}` };
}

function mobsf(ctx) {
  const url = (ctx.uat && ctx.uat.security && ctx.uat.security.mobsfUrl) || ctx.env.MOBSF_URL || 'http://127.0.0.1:8000';
  if (!ctx.env.MOBSF_API_KEY) return { ok: false, detail: 'set MOBSF_API_KEY and start MobSF to scan the build files (docs/UAT.md)' };
  return { ok: true, detail: `MobSF at ${url}, key from the environment` };
}

// group, id, label, who provides it, scope, need ('required' | 'when ...' | 'optional'), check
const ITEMS = [
  [0, 'jira-access', 'Read-only Jira access for a UAT account', 'Delivery lead', 'app', 'required', jiraAccess],
  [0, 'tickets', 'The tickets, each with acceptance criteria on the story and a finished QA sub-task', 'Product owner', 'ticket', 'required', ticketList],
  [0, 'write-back', 'Jira write-back choice: comment only, or also move accepted tickets', 'Product owner', 'app', 'optional', field('writeBack')],
  [1, 'uat-build', 'UAT build per app and platform, with version and build number', 'Mobile team', 'release', 'required', anyField(['builds.android', 'builds.ios'])],
  [1, 'store-build', 'Current store build, for backward and forward compatibility', 'Mobile team', 'release', 'when a ticket changes an API, stored data or a deep link', anyField(['builds.previousStore.android', 'builds.previousStore.ios'])],
  [1, 'backend', 'UAT backend address', 'Backend team', 'release', 'required', backend],
  [1, 'feature-flags', 'Feature flags and remote config values for the release', 'Backend team', 'release', 'required', field('featureFlags')],
  [1, 'security-scan', 'MobSF server and API key, for the optional security scan', 'Security or QA lead', 'app', 'optional', mobsf],
  [1, 'analytics-capture', 'Build with the QC event tap or the in-app analytics viewer', 'Mobile team', 'app', 'required', capture],
  [2, 'accounts', 'Test accounts per role (credential profile names, no passwords)', 'QA lead', 'app', 'required', field('accounts')],
  [2, 'otp', 'Test phone numbers with a fixed OTP, or OTP bypass', 'Backend team', 'app', 'required', field('otp')],
  [2, 'sandbox-cards', 'Sandbox cards: success, 3DS success, 3DS failure, declined', 'Payments or backend team', 'app', 'when a ticket touches checkout', field('payments.sandboxCards')],
  [2, 'cancel-orders', 'Who cancels UAT orders, and how', 'Delivery lead', 'app', 'when orders are placed', field('payments.cancelOrders')],
  [3, 'products', 'Products: in stock, out of stock, discounted, bundle, marketplace, sponsored', 'Product owner or catalog team', 'release', 'required', field('testData.products')],
  [3, 'addresses', 'Stores for pickup, delivery addresses and served cities', 'Product owner', 'release', 'required', field('testData.addresses')],
  [3, 'services', 'Services sold with a product, with and without the service', 'Product owner', 'release', 'when a ticket touches services', field('testData.services')],
  [3, 'coupons', 'Coupons and promotions valid on the UAT backend', 'Product owner', 'release', 'when a ticket touches pricing', field('testData.coupons')],
  [4, 'event-dictionary', 'Event dictionary: names, parameters and receiving tool', 'Analytics owner', 'app', 'required', field('analytics.eventDictionary')],
  [4, 'funnels', 'Funnel definitions for each critical journey', 'Analytics owner with product owner', 'app', 'required', funnels],
  [4, 'adjust-tokens', 'Adjust event token to event name map', 'Analytics owner or mobile team', 'app', 'when Adjust events are checked', field('analytics.adjustTokensFile')],
  [4, 'debug-access', 'Analytics debug view access for a person to confirm results', 'Analytics owner', 'app', 'optional', field('analytics.debugAccess')],
  [5, 'devices', 'Devices or emulators at the oldest supported and latest OS', 'QA or mobile team', 'app', 'required', devices],
  [5, 'languages', 'The languages the app ships, which read right to left, and how to switch', 'Product owner', 'app', 'required', languages],
  [5, 'critical-journeys', 'The critical journeys to run in every batch', 'Product owner with analytics owner', 'app', 'required', journeys],
  [5, 'contact', 'Who answers questions during the run and approves Jira write-back', 'Delivery lead', 'release', 'required', field('contact')],
];

function readUat(root) {
  const file = path.join(root, 'qc.uat.json');
  if (!fs.existsSync(file)) return { file, data: null, error: 'qc.uat.json not found (copy qc.uat.example.json)' };
  try {
    return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null };
  } catch (err) {
    return { file, data: null, error: `qc.uat.json is not valid JSON: ${err.message}` };
  }
}

// { ready, missing: [ids], items: [{ id, group, label, owner, scope, need, status, detail }] }
function evaluate({ root, webOnly = false, cfg = {}, tickets = [], env = process.env, envName = '' } = {}) {
  const uat = readUat(root);
  const ctx = { root, cfg, tickets, env, envName: envName || env.QC_ENV || '', uat: uat.data || {} };
  const mobileOnly = ['uat-build','store-build','devices','analytics-capture','security-scan'];
  if (tickets.length === 1 && tickets[0] === 'LOCAL_FLOW')
    mobileOnly.push('accounts','otp','products','addresses','backend','feature-flags');
  const items = ITEMS.filter(([, id]) => !webOnly || !mobileOnly.includes(id)).map(([g, id, label, owner, scope, need, check]) => {
    let r;
    if (id === 'jira-access' && tickets.length === 1 && tickets[0] === 'LOCAL_FLOW') r = { ok: true, detail: 'local funnel batch' };
    else try { r = check(ctx); } catch (err) { r = { ok: false, detail: err.message }; }
    const status = r.ok ? 'provided' : need === 'required' ? 'missing' : 'not set';
    return { id, group: GROUPS[g], label, owner, scope, need, status, detail: r.detail };
  });
  if (uat.error) items.unshift({ id: 'uat-file', group: GROUPS[0], label: 'The UAT setup file, qc.uat.json', owner: 'QA lead', scope: 'app', need: 'required', status: 'missing', detail: uat.error });
  const missing = items.filter(i => i.status === 'missing').map(i => i.id);
  return { ready: missing.length === 0, missing, items, checkedAt: new Date().toISOString() };
}

function format(result) {
  const out = [];
  let group = null;
  for (const i of result.items) {
    if (i.group !== group) { group = i.group; out.push('', group); }
    const mark = i.status === 'provided' ? 'ok     ' : i.status === 'missing' ? 'MISSING' : 'not set';
    out.push(`  ${mark}  ${i.label} (${i.owner}, per ${i.scope}${i.need === 'required' ? '' : `, ${i.need}`}): ${i.detail}`);
  }
  out.push('', result.ready ? 'Ready: every required item is provided.' : `Not ready: ${result.missing.length} required item(s) missing.`);
  return out.join('\n');
}

module.exports = { evaluate, format, GROUPS, ITEMS, readUat };
