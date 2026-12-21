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
  funnel.js prepare [--serial <s>] [--package <pkg>]   turn on Firebase and Adjust verbose logs (Android)
  funnel.js mark [--name <n>] [--serial <s>]           bookmark the device log before a journey (Android)
  funnel.js collect [--since <n>] [--name <label>] [--serial <s>]
                                                       save analytics lines since the mark to <run>/events/

verify exits 0 when the funnel passes, 3 when it fails, 1 on a usage error.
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

function readTokens(file) {
  if (!file) return {};
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : raw;
}

// Firebase also logs every event in full when it uploads it, as an
// indented block that logcat does not cut:
//   event {
//     name: view_item
//     timestamp_millis: 1797857374329
//     param {
//       name: currency
//       string_value: SAR
//     }
//     param { name: items  param { param { name: item_id ... } } }
//   }
// Each block becomes { name, ms, params }. A nested parameter (items) keeps
// its inner values as "key=value, ..." text, as the Bundle line shows them.
function uploadBlocks(lines) {
  const out = [];
  let ev = null;
  let depth = 0;
  const stack = [];
  for (const raw of lines) {
    const m = /FA-SVC\s*:\s?(.*)$/.exec(raw);
    if (!m) continue;
    const body = m[1].trim();
    if (!ev) {
      if (body === 'event {') { ev = { name: null, ms: null, params: {} }; depth = 1; stack.length = 0; }
      continue;
    }
    if (body.endsWith('{')) {
      depth += 1;
      if (body === 'param {') stack.push({ depth, name: null, value: undefined, inner: [] });
      continue;
    }
    if (body === '}') {
      const top = stack[stack.length - 1];
      if (top && top.depth === depth) {
        stack.pop();
        const parent = stack[stack.length - 1];
        const value = top.value !== undefined ? top.value : top.inner.join(', ');
        if (parent) {
          if (top.name) parent.inner.push(`${top.name}=${value}`);
          else if (top.inner.length) parent.inner.push(`{${top.inner.join(', ')}}`);
        } else if (top.name) ev.params[stripAlias(top.name)] = value;
      }
      depth -= 1;
      if (depth === 0) { if (ev.name) out.push(ev); ev = null; }
      continue;
    }
    const kv = /^(\w+):\s?(.*)$/.exec(body);
    if (!kv) continue;
    const top = stack[stack.length - 1];
    if (top && top.depth === depth) {
      if (kv[1] === 'name') top.name = kv[2];
      else if (/_value$/.test(kv[1])) top.value = kv[2];
    } else if (depth === 1 && kv[1] === 'name') ev.name = stripAlias(kv[2]);
    else if (depth === 1 && kv[1] === 'timestamp_millis') ev.ms = Number(kv[2]);
  }
  return out;
}

// A Firebase line that logcat cut gets its missing values from the upload
// block of the same event: same name, logged within a few seconds. Each
// block fills one event, the closest in time.
function fillCut(events, blocks, windowMs = 5000) {
  const used = new Set();
  for (const e of events) {
    if (!e.cut || e.ts === null) continue;
    let best = -1;
    let gap = Infinity;
    blocks.forEach((b, i) => {
      if (used.has(i) || b.name !== e.name || b.ms === null) return;
      const d = Math.abs(b.ms - e.ts * 1000);
      if (d <= windowMs && d < gap) { gap = d; best = i; }
    });
    if (best < 0) continue;
    used.add(best);
    e.params = { ...blocks[best].params, ...e.params };
    e.cut = false;
    e.filledFromUpload = true;
  }
  return events;
}

// Every analytics event in the text, in log order.
function parseEvents(text, { tokens = {} } = {}) {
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
          events.push({ ...base, name: String(obj.name), params: obj.params || {}, source: String(obj.sdk || obj.source || 'qc') });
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
  return events.some(e => e.cut) ? fillCut(events, uploadBlocks(lines)) : events;
}

// ------------------------------------------------------------------ matching

function valueMatches(expected, params, key) {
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

function sameSource(spec, event) {
  return !spec.source || String(spec.source).toLowerCase() === String(event.source).toLowerCase();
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
  let cursor = 0;
  for (const spec of funnel.steps) {
    let found = null;
    let nearMiss = null;
    for (let i = cursor; i < events.length; i++) {
      const e = events[i];
      if (e.name !== spec.event || !sameSource(spec, e)) continue;
      const problems = paramProblems(spec, e);
      if (problems.length === 0) { found = { index: i, event: e }; break; }
      if (!nearMiss) nearMiss = { event: e, problems };
    }
    if (found) {
      const entry = { event: spec.event, status: 'pass', line: found.event.line, params: found.event.params };
      if (spec.once) {
        const count = events.filter(e => e.name === spec.event && sameSource(spec, e)).length;
        if (count !== 1) {
          entry.status = 'duplicate';
          entry.count = count;
          violations.push(`${spec.event} fired ${count} times, expected once`);
        }
      }
      steps.push(entry);
      cursor = found.index + 1;
    } else if (spec.optional) {
      steps.push({ event: spec.event, status: 'skipped' });
    } else if (nearMiss && nearMiss.event.cut && nearMiss.problems.every(k => !(k in (nearMiss.event.params || {})))) {
      // The log line was cut before these parameters: they can't be read,
      // which is not the same as wrong. Accept the step so later steps are
      // matched after it, and report the row as not checkable.
      steps.push({ event: spec.event, status: 'cut', line: nearMiss.event.line, params: nearMiss.event.params, unread: nearMiss.problems });
      unreadable.push(`${spec.event} at line ${nearMiss.event.line}: the log line is cut off before ${nearMiss.problems.join(', ')}`);
      cursor = events.indexOf(nearMiss.event) + 1;
    } else if (nearMiss) {
      steps.push({ event: spec.event, status: 'params', line: nearMiss.event.line, params: nearMiss.event.params, wrong: nearMiss.problems });
      violations.push(`${spec.event} at line ${nearMiss.event.line} has wrong or missing ${nearMiss.problems.join(', ')}`);
    } else {
      steps.push({ event: spec.event, status: 'missing' });
      violations.push(`${spec.event} was not sent${steps.length > 1 ? ' after the previous step' : ''}`);
    }
  }
  for (const rule of funnel.forbid || []) {
    for (const e of events) {
      if (e.name !== rule.event || !sameSource(rule, e)) continue;
      if (paramProblems(rule, e).length === 0) {
        violations.push(`forbidden ${rule.event} at line ${e.line}`);
      }
    }
  }
  for (const name of funnel.noDuplicates || []) {
    const list = events.filter(e => e.name === name);
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1];
      const b = list[i];
      const close = a.ts !== null && b.ts !== null ? b.ts - a.ts <= duplicateWindowSeconds : b.line - a.line <= 3;
      if (close && samePayload(a, b)) violations.push(`${name} sent twice at lines ${a.line} and ${b.line}`);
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
    if (!Array.isArray(f.steps) || !f.steps.length) throw new Error(`${file}: funnel "${f.id}" has no steps`);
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

  if (cmd === 'parse') {
    const file = args._[1];
    if (!file) { console.error('parse needs a log file'); return 1; }
    console.log(JSON.stringify(parseEvents(fs.readFileSync(file, 'utf8'), { tokens }), null, 2));
    return 0;
  }
  if (cmd === 'list') {
    const defs = loadDefs(typeof args.defs === 'string' ? path.resolve(args.defs) : defaultDefs(root));
    for (const f of defs) console.log(`${f.id}  ${f.name || ''}  (${f.steps.map(s => s.event).join(' > ')})`);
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
    const result = verify(funnel, parseEvents(fs.readFileSync(logFile, 'utf8'), { tokens }));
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
    }).map(l => device.redactLine(l));
    const label = String(args.name || name).replace(/[^A-Za-z0-9._-]/g, '-');
    const taken = fs.readdirSync(dir).filter(f => /^\d{3}-.*\.log$/.test(f)).length;
    const file = path.join(dir, `${String(taken + 1).padStart(3, '0')}-${label}.log`);
    fs.writeFileSync(file, `${keep.join('\n')}\n`);
    const count = parseEvents(keep.join('\n'), { tokens }).length;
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

module.exports = { parseEvents, parseBundle, uploadBlocks, verify, loadDefs, valueMatches, main };
