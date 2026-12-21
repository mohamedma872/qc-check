#!/usr/bin/env node
'use strict';

// Funnel checks for UAT: did the app send the analytics events a journey
// needs, in order, with the right parameters, and nothing it must not send?
//
// Events are read from a device log. Three sources are understood:
//   QC tap      QC_EVENT {"name":"add_to_cart","params":{...},"sdk":"ga4"}
//               printed by a debug-only wrapper around the analytics SDKs
//   Firebase    "Logging event (FE): add_to_cart(_add), Bundle[{currency=USD, value=10}]"
//               after `adb shell setprop log.tag.FA VERBOSE`
//   Adjust      "Event token: abc123" style lines, named through a token map
//   Viewer      an in-app analytics viewer's export (JSON records with time,
//               platform, kind, name, token and values), turned into QC_EVENT
//               lines by `funnel.js import`: every SDK it recorded is kept
//
// Funnels live in a JSON file (uat.funnelsFile in qc.uat.json, default
// qc.funnels.json):
//
//   { "funnels": [ {
//       "id": "checkout", "name": "Browse to purchase",
//       "steps": [
//         { "event": "add_to_cart", "params": { "item_id": "*" } },
//         { "event": "begin_checkout" },
//         { "event": "purchase", "params": { "currency": "*", "value": "*" }, "once": true }
//       ],
//       "forbid": [ { "event": "purchase_service", "params": { "service_flag": false } } ],
//       "noDuplicates": ["screen_view"]
//   } ] }
//
// A step may name its SDK ("source": "ga4" | "webengage" | "adjust", or a
// funnel-wide "source") and its kind ("kind": "user" for identity and user
// attribute calls; the default is "event"). Steps are in order per SDK: the
// order between two SDKs (or between events and user calls) is not checked.
// A step without a source takes the earliest unused matching record of any
// SDK, and is ordered within that record's SDK. One record satisfies at most
// one step. "once" and "noDuplicates" count within one SDK: the same event
// sent once by GA4 and once by WebEngage is not a duplicate.
// A journey with no analytics at all sets "events": false and no steps.
//
// Expected parameter values: a literal (compared as text), "*" (present and
// not empty), {"absent": true}, {"oneOf": [..]} or {"pattern": "regex"}.
//
//   node qc/funnel.js --help

const fs = require('fs');
const path = require('path');

const HELP = `funnel.js - analytics funnel checks for UAT.

Usage
  funnel.js parse <log> [--tokens <file>]              events found in a log, as JSON
  funnel.js verify --funnel <id> --log <file>          check one funnel against a log
        [--defs <file>] [--tokens <file>] [--ticket <KEY>] [--save]
  funnel.js list [--defs <file>]                       the funnels defined
  funnel.js import <file|-> [--name <label>] [--out <file>]
                                                       turn an in-app analytics viewer export
                                                       (GA4, WebEngage, Adjust records) into a
                                                       QC_EVENT log in <run>/events/
  funnel.js prepare [--serial <s>] [--package <pkg>]   turn on Firebase and Adjust verbose logs (Android)
  funnel.js mark [--name <n>] [--serial <s>]           bookmark the device log before a journey (Android)
  funnel.js collect [--since <n>] [--name <label>] [--serial <s>]
                                                       save analytics lines since the mark to <run>/events/

--app <id,id> names the apps whose Firebase upload blocks may fill a cut line;
by default every androidPackage and iosBundleId in qc.config.json.
A funnel parameter "items.item_id" matches any item_id inside items.

verify exits 0 when the funnel passes, 3 when it fails or can't be checked,
1 on a usage error.
--save writes <run>/events/funnel-<ticket>-<id>.json, which qc/uat.js check
takes as evidence together with the log itself.`;

// ------------------------------------------------------------------ parsing

function stripAlias(s) {
  return String(s).trim().replace(/\(_[A-Za-z0-9_]*\)$/, '').trim();
}

// "a=1, b=[x, y], c={d=2}" -> { a: '1', b: '[x, y]', c: '{d=2}' }
function parseBundle(text) {
  const out = {};
  let depth = 0;
  let cur = '';
  const parts = [];
  for (const ch of String(text)) {
    if (ch === '[' || ch === '{') depth += 1;
    if (ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = stripAlias(part.slice(0, i));
    if (key) out[key] = part.slice(i + 1).trim();
  }
  return out;
}

// Android logcat cuts long lines (Firebase's verbose line often stops near
// 240 characters), so the closing "}]" is not always there. Read what is
// left and drop the last value, which the cut may have shortened; the event
// is marked cut so a parameter missing from it reads as unknown, not wrong.
function bundleOf(line) {
  const m = /Bundle\[\{(.*)\}\]/.exec(line);
  if (m) return { params: parseBundle(m[1]), cut: false };
  const open = String(line).indexOf('Bundle[{');
  if (open < 0) return { params: {}, cut: false };
  const rest = String(line).slice(open + 'Bundle[{'.length);
  const lastComma = rest.lastIndexOf(',');
  return { params: lastComma < 0 ? {} : parseBundle(rest.slice(0, lastComma)), cut: true };
}

function firebaseEvent(base, name, line) {
  const { params, cut } = bundleOf(line);
  return { ...base, name: stripAlias(name), params, source: 'ga4', ...(cut ? { cut: true } : {}) };
}

const LOGCAT_EPOCH = /^\s*(\d{9,}\.\d+)\s/;

function tsOf(line) {
  const m = LOGCAT_EPOCH.exec(line);
  return m ? Number(m[1]) : null;
}

// Every app id this project ships (all flavors, Android and iOS), from
// qc.config.json: upload blocks from any other app on the device are ignored.
function projectApps() {
  try {
    // eslint-disable-next-line global-require
    const cfg = require('./config.js').loadConfigOptional() || {};
    return Object.values((cfg.app && cfg.app.flavors) || {})
      .flatMap(f => [f && f.androidPackage, f && f.iosBundleId]).filter(Boolean);
  } catch (_) {
    return [];
  }
}

function readTokens(file) {
  if (!file) return {};
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : raw;
}

// Firebase also logs every event in full when it uploads it, as indented
// blocks inside an upload bundle that names the app:
//   bundle {
//     app_id: com.example.app
//     event {
//       name: view_item
//       timestamp_millis: 1797857374329
//       param {
//         name: currency
//         string_value: SAR
//       }
//       param { name: items  param { param { name: item_id ... } } }
//     }
//   }
// Each event block becomes { name, ms, app, params, clipped }. Nested values
// (items) use the Bundle text a "Logging event:" line shows, so a funnel
// check reads the same either way: [Bundle[{item_id=1, price=2}], ...].
// A line that may itself have been cut (the old 240-character collector
// limit, or logcat's own ~4 KB limit) leaves that value unknown: its name goes
// in clipped, never a shortened value in params.
const CUT_AT = 240;
const LOGCAT_MAX = 4000;
const maybeCut = line => line.length === CUT_AT || line.length >= LOGCAT_MAX;

function uploadBlocks(lines) {
  const out = [];
  let app = null;
  let ev = null;
  let depth = 0;
  const stack = [];
  const finishParam = (top) => {
    const parent = stack[stack.length - 1];
    let value = top.value;
    if (value === undefined && top.children.length) {
      value = top.name
        ? `[${top.children.map(c => (c.startsWith('Bundle[') ? c : `Bundle[{${c}}]`)).join(', ')}]`
        : `Bundle[{${top.children.join(', ')}}]`;
    }
    if (top.clipped) {
      if (parent) parent.clipped = true; else if (top.name) ev.clipped.push(stripAlias(top.name));
      return;
    }
    if (parent) parent.children.push(top.name ? `${stripAlias(top.name)}=${value === undefined ? '' : value}` : value);
    else if (top.name) ev.params[stripAlias(top.name)] = value === undefined ? '' : value;
  };
  for (const raw of lines) {
    const m = /FA-SVC\s*:\s?(.*)$/.exec(raw);
    if (!m) continue;
    const body = m[1].trim();
    const cut = maybeCut(raw);
    if (!ev) {
      if (body === 'bundle {') app = null;
      const a = /^app_id:\s*(\S+)$/.exec(body);
      if (a && !cut) app = a[1];
      if (body === 'event {') { ev = { name: null, ms: null, app, params: {}, clipped: [] }; depth = 1; stack.length = 0; }
      continue;
    }
    const inline = /^param \{\s*name:\s*(\S+)\s+\w+_value:\s*(.*?)\s*\}$/.exec(body);
    if (inline) {
      const top = { name: inline[1], value: inline[2], children: [], clipped: cut };
      finishParam(top);
      continue;
    }
    if (body.endsWith('{')) {
      depth += 1;
      if (body === 'param {') stack.push({ depth, name: null, value: undefined, children: [], clipped: false });
      continue;
    }
    if (body === '}') {
      const top = stack[stack.length - 1];
      if (top && top.depth === depth) { stack.pop(); finishParam(top); }
      depth -= 1;
      if (depth === 0) { if (ev.name) out.push(ev); ev = null; }
      continue;
    }
    const kv = /^(\w+):\s?(.*)$/.exec(body);
    if (!kv) continue;
    const top = stack[stack.length - 1];
    if (top && top.depth === depth) {
      if (kv[1] === 'name') top.name = kv[2];
      else if (/_value$/.test(kv[1])) { top.value = kv[2]; if (cut) top.clipped = true; }
    } else if (depth === 1 && kv[1] === 'name') ev.name = stripAlias(kv[2]);
    else if (depth === 1 && kv[1] === 'timestamp_millis') ev.ms = Number(kv[2]);
  }
  return out;
}

// A cut Firebase line gets its missing values from the upload block of the
// same event: same name, within a few seconds, from this app. Firebase
// uploads events in the order it logged them, so for each event name the
// cut lines and the blocks are paired in order (an alignment that pairs as
// many as it can, then with the smallest total time gap): one event never
// takes the block another event needs, and pairs never cross. Blocks from an
// app outside `apps` are never used; with no `apps` given, blocks are used
// only when one app sent them all. A value the block itself had cut stays
// unknown and the event stays cut.
function alignInOrder(evs, bls, gapOf, windowMs) {
  const n = evs.length;
  const m = bls.length;
  // best[i][j]: [pairs, -totalGap] using the first i events and j blocks.
  const best = Array.from({ length: n + 1 }, () => Array(m + 1).fill(null));
  const better = (a, b) => (!b || a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]));
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (i === 0 || j === 0) { best[i][j] = [0, 0, null]; continue; }
      let cand = [...best[i - 1][j].slice(0, 2), 'e'];
      const skipB = [...best[i][j - 1].slice(0, 2), 'b'];
      if (better(skipB, cand)) cand = skipB;
      const gap = gapOf(evs[i - 1], bls[j - 1]);
      if (gap <= windowMs) {
        const take = [best[i - 1][j - 1][0] + 1, best[i - 1][j - 1][1] - gap, 'p'];
        if (better(take, cand)) cand = take;
      }
      best[i][j] = cand;
    }
  }
  const pairs = [];
  for (let i = n, j = m; i > 0 && j > 0;) {
    const step = best[i][j][2];
    if (step === 'p') { pairs.push([evs[i - 1], bls[j - 1]]); i -= 1; j -= 1; } else if (step === 'e') i -= 1; else j -= 1;
  }
  return pairs;
}

function fillCut(events, blocks, { windowMs = 5000, apps = [] } = {}) {
  const known = new Set(blocks.map(b => b.app).filter(Boolean));
  const ours = b => (apps.length ? apps.includes(b.app) : known.size <= 1);
  const names = new Set(events.filter(e => e.cut && e.ts !== null).map(e => e.name));
  for (const name of names) {
    const evs = events.filter(e => e.cut && e.ts !== null && e.name === name).sort((a, b) => a.ts - b.ts);
    const bls = blocks.filter(b => b.name === name && b.ms !== null && ours(b)).sort((a, b) => a.ms - b.ms);
    for (const [e, b] of alignInOrder(evs, bls, (x, y) => Math.abs(y.ms - x.ts * 1000), windowMs)) {
      e.params = { ...b.params, ...e.params };
      for (const k of b.clipped) if (!(k in e.params)) delete e.params[k];
      e.cut = b.clipped.some(k => !(k in e.params));
      e.filledFromUpload = true;
    }
  }
  return events;
}

// Every analytics event in the text, in log order.
function parseEvents(text, { tokens = {}, apps = [] } = {}) {
  const lines = String(text).split('\n');
  const hasFE = lines.some(l => /Logging event \(FE\):/.test(l));
  const events = [];
  lines.forEach((line, i) => {
    const base = { line: i + 1, ts: tsOf(line) };
    let m = /QC_EVENT\s+(\{.*\})\s*$/.exec(line);
    if (m) {
      try {
        const obj = JSON.parse(m[1]);
        if (obj && obj.name) {
          events.push({ ...base, name: String(obj.name), params: obj.params || {}, source: String(obj.sdk || obj.source || 'qc'),
            kind: String(obj.kind || 'event') });
        }
      } catch (_) { /* a broken line is not an event */ }
      return;
    }
    m = /Logging event \(FE\):\s*([^,]+),/.exec(line);
    if (m) {
      events.push(firebaseEvent(base, m[1], line));
      return;
    }
    m = /Logging event:\s*origin=[^,]*,name=([^,]+),params=/.exec(line);
    if (m && !hasFE) {
      events.push(firebaseEvent(base, m[1], line));
      return;
    }
    m = /Adjust.*?(?:event[_ ]token)\s*[:=]\s*'?([A-Za-z0-9]{6})\b/i.exec(line);
    if (m) {
      const token = m[1];
      events.push({ ...base, name: tokens[token] || `adjust:${token}`, params: { event_token: token }, source: 'adjust' });
    }
  });
  return events.some(e => e.cut) ? fillCut(events, uploadBlocks(lines), { apps }) : events;
}

// ------------------------------------------------------------------ matching

// "items.item_id" reads every item_id inside the items Bundle text and
// matches when one of them does.
function nestedValues(params, key) {
  const dot = key.indexOf('.');
  if (dot < 0 || !Object.prototype.hasOwnProperty.call(params, key.slice(0, dot))) return null;
  const child = key.slice(dot + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[{,\\s])${child}(?:\\(_[A-Za-z0-9_]*\\))?=([^,}\\]]*)`, 'g');
  const out = [];
  for (const m of String(params[key.slice(0, dot)]).matchAll(re)) out.push(m[1].trim());
  return out;
}

function valueMatches(expected, params, key) {
  const nested = Object.prototype.hasOwnProperty.call(params, key) ? null : nestedValues(params, key);
  if (nested) return nested.length > 0 && nested.some(v => valueMatches(expected, { [key]: v }, key));
  const has = Object.prototype.hasOwnProperty.call(params, key);
  const actual = has ? params[key] : undefined;
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if (expected.absent === true) return !has;
    if (Array.isArray(expected.oneOf)) return has && expected.oneOf.map(String).includes(String(actual));
    if (typeof expected.pattern === 'string') return has && new RegExp(expected.pattern).test(String(actual));
    return false;
  }
  if (expected === '*') return has && String(actual).trim() !== '' && String(actual) !== 'null';
  return has && String(actual) === String(expected);
}

function paramProblems(spec, event) {
  const want = spec.params || {};
  return Object.keys(want).filter(k => !valueMatches(want[k], event.params || {}, k));
}

// The SDK a source names. Browser captures of gtag, dataLayer and GA4 collect
// hits were labelled "web" before they were labelled "ga4": both mean GA4.
function sdkOf(source) {
  const s = String(source || '').trim().toLowerCase();
  return SDK_NAMES[s] || s;
}

function kindOf(x) {
  return String((x && x.kind) || 'event').toLowerCase();
}

// One ordering lane per SDK and kind.
function laneOf(event) {
  return `${sdkOf(event.source)}|${kindOf(event)}`;
}

function sameSource(spec, event) {
  return (!spec.source || sdkOf(spec.source) === sdkOf(event.source)) && kindOf(spec) === kindOf(event);
}

// An in-app analytics viewer's export, as events. The export is a JSON array
// or JSON objects one after another (newest first or not): each record has
// time, platform (GA4, WebEngage, Adjust), kind (event, screen, user), name,
// an optional token (the Adjust event token) and values.
const SDK_NAMES = { ga4: 'ga4', firebase: 'ga4', 'google analytics': 'ga4', web: 'ga4', webengage: 'webengage', adjust: 'adjust' };
function viewerRecords(text) {
  const src = String(text);
  const out = [];
  let i = 0;
  while (i < src.length) {
    const start = src.slice(i).search(/[[{]/);
    if (start < 0) break;
    i += start;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let j = i; j < src.length; j++) {
      const ch = src[j];
      if (inString) {
        if (ch === '\\') j += 1;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') depth += 1;
      else if (ch === '}' || ch === ']') { depth -= 1; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) break;
    try {
      const value = JSON.parse(src.slice(i, end + 1));
      for (const r of Array.isArray(value) ? value : [value]) if (r && typeof r === 'object' && r.name) out.push(r);
    } catch (_) { /* not a record */ }
    i = end + 1;
  }
  return out;
}

// Values that identify a person. The imported log goes into the run's QA
// bundle, so these are replaced by their length: a step can still check that
// the value is there ("*"), not what it is.
const PII_KEY = /user_?id|customer_?id|e-?mail|phone|mobile|msisdn|(?:first|last|full|user)[\s_-]?name|^name$|address|birth|^dob$|token|password|secret/i;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
function redactValues(values, recordName, kind) {
  const personal = kind === 'user' && PII_KEY.test(String(recordName));
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    const empty = v === null || v === undefined || String(v) === '';
    const hide = !empty && (personal || PII_KEY.test(k) || EMAIL.test(String(v))) && !/^<\d+ characters>$/.test(String(v));
    out[k] = hide ? `<redacted, ${String(v).length} characters>` : v;
  }
  return out;
}

function importViewer(text) {
  // Records with a readable time in time order, then those without one in the
  // order of the export (a total order, so the sort is stable and transitive).
  const records = viewerRecords(text)
    .map((r, n) => ({ r, n, t: Date.parse(r.time) }))
    .sort((a, b) => {
      const ua = Number.isNaN(a.t);
      const ub = Number.isNaN(b.t);
      if (ua !== ub) return ua ? 1 : -1;
      return (ua ? 0 : a.t - b.t) || a.n - b.n;
    });
  return records.map(({ r, t }) => {
    const platform = String(r.platform || r.sdk || '').trim().toLowerCase();
    const raw = r.values && typeof r.values === 'object' && !Array.isArray(r.values) ? r.values : { value: r.values };
    const values = redactValues(raw, r.name, String(r.kind || 'event').toLowerCase());
    const params = r.token ? { ...values, event_token: String(r.token) } : values;
    const line = `QC_EVENT ${JSON.stringify({ name: String(r.name), params, sdk: SDK_NAMES[platform] || platform || 'qc', kind: String(r.kind || 'event') })}`;
    return Number.isNaN(t) ? line : `${(t / 1000).toFixed(3)} ${line}`;
  });
}

function samePayload(a, b) {
  return a.name === b.name && JSON.stringify(a.params || {}) === JSON.stringify(b.params || {});
}

// The funnel against the events, in order. Fail-closed: a step not seen, a
// parameter that differs, a forbidden event or a duplicate fails the funnel.
function verify(funnel, events, { duplicateWindowSeconds = 2 } = {}) {
  if (!funnel || !Array.isArray(funnel.steps) || funnel.steps.length === 0) {
    throw new Error('a funnel needs at least one step');
  }
  const steps = [];
  const violations = [];
  const unreadable = [];
  // One position per SDK and kind (the lane of the record a step used): each
  // SDK's events are in order, and so are its user calls; SDKs among
  // themselves are not (each queues its own calls). A record used by one step
  // is not used again.
  const last = {};
  const used = new Set();
  const take = i => { used.add(i); last[laneOf(events[i])] = i; };
  const withSource = rule => (rule.source || !funnel.source ? rule : { ...rule, source: funnel.source });
  for (const raw of funnel.steps) {
    const spec = withSource(raw);
    let found = null;
    let nearMiss = null;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (used.has(i) || e.name !== spec.event || !sameSource(spec, e)) continue;
      if (i <= (last[laneOf(e)] ?? -1)) continue;
      const problems = paramProblems(spec, e);
      if (problems.length === 0) { found = { index: i, event: e }; break; }
      if (!nearMiss) nearMiss = { index: i, event: e, problems };
    }
    if (found) {
      const sdk = sdkOf(found.event.source);
      const entry = { event: spec.event, ...(spec.source ? { source: spec.source } : {}), status: 'pass', line: found.event.line, params: found.event.params };
      if (spec.once) {
        const count = events.filter(e => e.name === spec.event && sameSource(spec, e) && sdkOf(e.source) === sdk).length;
        if (count !== 1) {
          entry.status = 'duplicate';
          entry.count = count;
          violations.push(`${spec.event}${sdk ? ` (${sdk})` : ''} fired ${count} times, expected once`);
        }
      }
      steps.push(entry);
      take(found.index);
    } else if (spec.optional) {
      steps.push({ event: spec.event, status: 'skipped' });
    } else if (nearMiss && nearMiss.event.cut && nearMiss.problems.every(k => !(k in (nearMiss.event.params || {})))) {
      // The log line was cut before these parameters: they can't be read,
      // which is not the same as wrong. Accept the step so later steps are
      // matched after it, and report the row as not checkable.
      steps.push({ event: spec.event, status: 'cut', line: nearMiss.event.line, params: nearMiss.event.params, unread: nearMiss.problems });
      unreadable.push(`${spec.event} at line ${nearMiss.event.line}: the log line is cut off before ${nearMiss.problems.join(', ')}`);
      take(nearMiss.index);
    } else if (nearMiss) {
      steps.push({ event: spec.event, status: 'params', line: nearMiss.event.line, params: nearMiss.event.params, wrong: nearMiss.problems });
      violations.push(`${spec.event} at line ${nearMiss.event.line} has wrong or missing ${nearMiss.problems.join(', ')}`);
    } else {
      steps.push({ event: spec.event, status: 'missing' });
      violations.push(`${spec.event}${spec.source ? ` (${spec.source})` : ''} was not sent${steps.length > 1 ? ' after the previous step' : ''}`);
    }
  }
  for (const raw of funnel.forbid || []) {
    const rule = withSource(raw);
    for (const e of events) {
      if (e.name !== rule.event || !sameSource(rule, e)) continue;
      if (paramProblems(rule, e).length === 0) {
        violations.push(`forbidden ${rule.event} at line ${e.line}`);
      }
    }
  }
  for (const name of funnel.noDuplicates || []) {
    // Compared within one SDK and kind: GA4 and WebEngage each sending the
    // event once is one send per SDK, not a duplicate.
    const lanes = {};
    for (const e of events) if (e.name === name) (lanes[laneOf(e)] = lanes[laneOf(e)] || []).push(e);
    for (const list of Object.values(lanes)) {
      for (let i = 1; i < list.length; i++) {
        const a = list[i - 1];
        const b = list[i];
        const close = a.ts !== null && b.ts !== null ? b.ts - a.ts <= duplicateWindowSeconds : b.line - a.line <= 3;
        if (close && samePayload(a, b)) violations.push(`${name} sent twice at lines ${a.line} and ${b.line}`);
      }
    }
  }
  return {
    funnel: funnel.id,
    name: funnel.name || funnel.id,
    status: violations.length ? 'FAIL' : unreadable.length ? 'BLOCKED' : 'PASS',
    steps,
    violations,
    unreadable,
    eventsSeen: events.length,
  };
}

// ------------------------------------------------------------------ files

// A file written whole or not at all: the text goes to a temporary file
// beside it, which then takes its name.
function writeWhole(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// The next numbered log in dir (NNN-label.log), after the highest number
// there. The complete text is linked to its name, which fails if the name is
// taken, so two imports at once never share or overwrite a file and a reader
// never sees half a log. Returns the path.
function writeNumbered(dir, label, text) {
  const numbers = fs.readdirSync(dir).map(f => /^(\d{3,})-.*\.log$/.exec(f)).filter(Boolean).map(m => Number(m[1]));
  let n = numbers.length ? Math.max(...numbers) + 1 : 1;
  const tmp = path.join(dir, `.${label}.${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  try {
    for (;;) {
      const file = path.join(dir, `${String(n).padStart(3, '0')}-${label}.log`);
      try {
        fs.linkSync(tmp, file);
        return file;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        n += 1;
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function loadDefs(file) {
  if (!fs.existsSync(file)) throw new Error(`no funnel definitions at ${file}`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const funnels = Array.isArray(raw) ? raw : raw.funnels;
  if (!Array.isArray(funnels)) throw new Error(`${file} has no "funnels" list`);
  const ids = new Set();
  for (const f of funnels) {
    if (!f || typeof f.id !== 'string' || !f.id) throw new Error(`${file}: every funnel needs an id`);
    if (ids.has(f.id)) throw new Error(`${file}: funnel id "${f.id}" is used twice`);
    ids.add(f.id);
    if (f.events === false) {
      // A journey with no analytics: judged on business and UI only.
      if (Array.isArray(f.steps) && f.steps.length) throw new Error(`${file}: funnel "${f.id}" sets "events": false but lists steps`);
      continue;
    }
    if (!Array.isArray(f.steps) || !f.steps.length) throw new Error(`${file}: funnel "${f.id}" has no steps (set "events": false for a journey without analytics)`);
    for (const s of f.steps) {
      if (!s || typeof s.event !== 'string' || !s.event) throw new Error(`${file}: a step of "${f.id}" has no event`);
    }
  }
  return funnels;
}

function uatFile(root) {
  const file = path.join(root, 'qc.uat.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return {}; }
}

function defaultDefs(root) {
  const analytics = uatFile(root).analytics || {};
  return path.resolve(root, analytics.funnelsFile || 'qc.funnels.json');
}

function defaultTokens(root) {
  const analytics = uatFile(root).analytics || {};
  return analytics.adjustTokensFile ? path.resolve(root, analytics.adjustTokensFile) : null;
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

function runDirOrNull() {
  try {
    // eslint-disable-next-line global-require
    const run = require('./runs.js').currentRun();
    return run && run.dir ? run.dir : null;
  } catch (_) {
    return null;
  }
}

function eventsDir() {
  const dir = runDirOrNull();
  if (!dir) throw new Error('no UAT run in progress: start one with qc-check run uat <tickets>');
  const out = path.join(dir, 'events');
  fs.mkdirSync(out, { recursive: true });
  return out;
}

function deviceSerial(opts) {
  // eslint-disable-next-line global-require
  const device = require('./device.js');
  if (typeof opts.serial === 'string') return opts.serial;
  if (process.env.ANDROID_SERIAL) return process.env.ANDROID_SERIAL;
  const list = device.parseAdbDevices(device.adb(null, ['devices'], { timeout: 10000 })).filter(d => d.state === 'device');
  if (list.length !== 1) throw new Error(`pass --serial: ${list.length} devices are connected`);
  return list[0].serial;
}

function main(argv) {
  const args = parseArgv(argv);
  const cmd = args._[0];
  const root = process.cwd();
  if (!cmd || args.help || cmd === 'help') {
    console.log(HELP);
    return cmd ? 0 : 1;
  }
  const tokensFile = typeof args.tokens === 'string' ? path.resolve(args.tokens) : defaultTokens(root);
  const tokens = tokensFile && fs.existsSync(tokensFile) ? readTokens(tokensFile) : {};
  const apps = typeof args.app === 'string' ? args.app.split(',') : projectApps();

  if (cmd === 'parse') {
    const file = args._[1];
    if (!file) { console.error('parse needs a log file'); return 1; }
    console.log(JSON.stringify(parseEvents(fs.readFileSync(file, 'utf8'), { tokens, apps }), null, 2));
    return 0;
  }
  if (cmd === 'list') {
    const defs = loadDefs(typeof args.defs === 'string' ? path.resolve(args.defs) : defaultDefs(root));
    for (const f of defs) console.log(`${f.id}  ${f.name || ''}  (${f.events === false ? 'no analytics' : f.steps.map(s => (s.source ? `${s.source}:` : '') + s.event).join(' > ')})`);
    return 0;
  }
  if (cmd === 'import') {
    const from = args._[1];
    if (!from) { console.error('import needs the viewer export file, or - for standard input'); return 1; }
    const lines = importViewer(fs.readFileSync(from === '-' ? 0 : from, 'utf8'));
    const text = `${lines.join('\n')}\n`;
    let file;
    if (typeof args.out === 'string') {
      file = path.resolve(args.out);
      writeWhole(file, text);
    } else {
      const label = String(args.name || 'viewer').replace(/[^A-Za-z0-9._-]/g, '-');
      file = writeNumbered(eventsDir(), label, text);
    }
    const events = parseEvents(lines.join('\n'), { tokens, apps });
    const bySdk = {};
    for (const e of events) bySdk[e.source] = (bySdk[e.source] || 0) + 1;
    console.log(`OK: ${events.length} records (${Object.entries(bySdk).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}), saved ${file}`);
    if (!events.length) console.warn('WARN: no records found. Copy the viewer list again after the journey.');
    return 0;
  }
  if (cmd === 'verify') {
    if (typeof args.funnel !== 'string' || typeof args.log !== 'string') {
      console.error('verify needs --funnel <id> and --log <file>');
      return 1;
    }
    const defs = loadDefs(typeof args.defs === 'string' ? path.resolve(args.defs) : defaultDefs(root));
    const funnel = defs.find(f => f.id === args.funnel);
    if (!funnel) { console.error(`no funnel "${args.funnel}". Defined: ${defs.map(f => f.id).join(', ')}`); return 1; }
    const logFile = path.resolve(args.log);
    const result = verify(funnel, parseEvents(fs.readFileSync(logFile, 'utf8'), { tokens, apps }));
    result.log = logFile;
    for (const s of result.steps) {
      console.log(`  ${s.status.padEnd(9)} ${s.event}${s.line ? ` (line ${s.line})` : ''}`);
    }
    for (const v of result.violations) console.log(`  problem   ${v}`);
    if (args.save) {
      const ticket = String(args.ticket || 'batch').toUpperCase().replace(/[^A-Z0-9_-]/g, '_');
      const file = path.join(eventsDir(), `funnel-${ticket}-${funnel.id}.json`);
      fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
      console.log(`  saved     ${file}`);
    }
    console.log(`${result.status}: funnel ${funnel.id}, ${result.violations.length} problem(s), ${result.unreadable.length} unreadable, ${result.eventsSeen} events in the log`);
    for (const u of result.unreadable) console.log(`  can't check: ${u}`);
    return result.status === 'PASS' ? 0 : 3;
  }
  // eslint-disable-next-line global-require
  const device = require('./device.js');
  if (cmd === 'prepare') {
    const serial = deviceSerial(args);
    for (const tag of ['FA', 'FA-SVC', 'Adjust']) device.adb(serial, ['shell', 'setprop', `log.tag.${tag}`, 'VERBOSE']);
    if (typeof args.package === 'string') device.adb(serial, ['shell', 'setprop', 'debug.firebase.analytics.app', args.package]);
    console.log(`OK: verbose analytics logging on for ${serial}${args.package ? `, Firebase debug mode for ${args.package}` : ''}`);
    return 0;
  }
  if (cmd === 'mark') {
    const serial = deviceSerial(args);
    const epoch = Number(String(device.adb(serial, ['shell', 'date +%s.%N'], { timeout: 10000 })).trim()) ||
      Number(String(device.adb(serial, ['shell', 'date +%s'], { timeout: 10000 })).trim());
    const file = path.join(eventsDir(), 'marks.json');
    let marks = {};
    try { marks = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* first mark */ }
    const name = typeof args.name === 'string' ? args.name : 'default';
    marks[name] = { epoch, serial, at: new Date().toISOString() };
    marks.__last = name;
    fs.writeFileSync(file, `${JSON.stringify(marks, null, 2)}\n`);
    console.log(`OK: events mark "${name}" set on ${serial}`);
    return 0;
  }
  if (cmd === 'collect') {
    const dir = eventsDir();
    let marks = {};
    try { marks = JSON.parse(fs.readFileSync(path.join(dir, 'marks.json'), 'utf8')); } catch (_) { /* none */ }
    const name = typeof args.since === 'string' ? args.since : marks.__last;
    const mark = name && marks[name];
    if (!mark) { console.error('no events mark: run funnel.js mark before the journey'); return 1; }
    const serial = typeof args.serial === 'string' ? args.serial : mark.serial;
    const text = String(device.adb(serial, ['logcat', '-d', '-v', 'epoch'], { timeout: 60000 }));
    const keep = text.split('\n').filter(l => {
      const ts = tsOf(l);
      return ts !== null && ts >= mark.epoch && /QC_EVENT|Logging event|\bFA\b|FA-SVC|Adjust/.test(l);
    }).map(l => device.redactLine(l, { max: 16000 }));
    const label = String(args.name || name).replace(/[^A-Za-z0-9._-]/g, '-');
    const file = writeNumbered(dir, label, `${keep.join('\n')}\n`);
    const count = parseEvents(keep.join('\n'), { tokens, apps }).length;
    console.log(`OK: ${keep.length} analytics lines, ${count} events, saved ${file}`);
    if (count === 0) console.warn('WARN: no events found. Run funnel.js prepare first, or use a build with the QC event tap.');
    return 0;
  }
  console.error(`unknown command "${cmd}"\n\n${HELP}`);
  return 1;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  }
}

module.exports = { writeNumbered, writeWhole, parseEvents, parseBundle, uploadBlocks, fillCut, projectApps, verify, loadDefs, valueMatches, importViewer, viewerRecords, main };
