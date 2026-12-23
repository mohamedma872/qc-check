#!/usr/bin/env node
// QC - fixed journey scripts: replay a UAT journey on a phone with no AI.
//
// A script is a JSON file of steps (tap, type, expect, swipe, screenshot ...)
// that names elements by their on-screen label, in each app language. The
// player reads the screen through Appium, finds the label, taps its centre,
// checks what the journey expects, captures the analytics events and writes
// the same row file a person or an agent writes, so `uat.js observe` and the
// dashboard take it as is.
//
//   node qc/uat-script.js lint                       check every script
//   node qc/uat-script.js list                       journeys and their needs
//   node qc/uat-script.js run add-to-cart --platform android --locale en
//   node qc/uat-script.js run all --platform ios --locale ar --row
//   node qc/uat-script.js find "Add to (cart|Cart)"  debug a label on the live screen
//
// Files (in the project root, next to qc.config.json):
//   qc.scripts/<journey>.json   one journey: setup, steps, teardown
//   qc.scripts/flows.json       shared steps (go home, sign in, empty the cart ...)
//   qc.scripts/labels.json      { "en": { "key": "regex" }, "ar": { ... } }
//   qc.testdata.json            the test data: SKUs, addresses, cards, coupons
// Passwords and OTPs never go in these files: type a password with
// "credential" (driver.js reads it) and an OTP with "${env.NAME}".
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPTS_DIR = 'qc.scripts';
const DATA_FILE = 'qc.testdata.json';
const PART_FILE = /^(?:flows|labels)(?:\.[\w-]+)?\.json$/;
const PLATFORMS = ['android', 'ios'];
const ACTIONS = ['tap', 'tapAt', 'type', 'waitFor', 'expect', 'expectNot', 'swipe', 'back', 'key', 'wait',
  'shot', 'tree', 'openUrl', 'flow', 'if', 'repeat', 'remember', 'events', 'blocked', 'manual', 'note', 'hideKeyboard',
  'launch', 'restart'];
const MODIFIERS = ['only', 'android', 'ios', 'en', 'ar', 'optional', 'timeout', 'criterion', 'check', 'stop',
  'scroll', 'index', 'kind', 'into', 'text', 'credential', 'keys', 'clear', 'enter', 'with', 'then', 'else',
  'times', 'until', 'steps', 'regex', 'as', 'name', 'from', 'enabled', 'label', 'direction', 'x', 'y', 'ms', 'url', 'why',
  'within', 'pick', 'at'];

// A step's action. "wait" on another action is a pause after it, not an action.
function actionsOf(step) {
  const found = ACTIONS.filter(a => step[a] !== undefined);
  return found.length > 1 ? found.filter(a => a !== 'wait') : found;
}

class NeedsData extends Error {
  constructor(ref) { super('needs ' + ref); this.ref = ref; }
}
class StepFailed extends Error {}
// The Appium session is gone (timed out, Appium restarted, phone lost). Every
// later step would fail the same way, so the batch stops instead of saving
// "blocked" rows over earlier real results.
class SessionLost extends Error {}
const LOST = /invalid session id|no such session|session is either terminated|session.*not started|ECONNREFUSED|Failed to connect|Couldn't connect|could not connect/i;
class Blocked extends Error {}

// --- Files -------------------------------------------------------------------

function readJson(file, fallback) {
  if (!fs.existsSync(file)) {
    if (fallback !== undefined) return fallback;
    throw new Error('missing ' + file);
  }
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(file + ': ' + e.message); }
}

function loadProject(root, { dir, data } = {}) {
  const scriptsDir = path.resolve(root, dir || SCRIPTS_DIR);
  const journeys = {};
  if (fs.existsSync(scriptsDir)) {
    for (const f of fs.readdirSync(scriptsDir).sort()) {
      if (!f.endsWith('.json') || PART_FILE.test(f)) continue;
      const j = readJson(path.join(scriptsDir, f));
      j.id = j.id || f.replace(/\.json$/, '');
      j.file = path.join(path.basename(scriptsDir), f);
      journeys[j.id] = j;
    }
  }
  // flows.json and labels.json may be split: flows.cart.json, labels.cart.json ...
  // A flow or label defined twice is an error, so a split never hides one.
  const flows = {};
  const labels = {};
  const parts = fs.existsSync(scriptsDir) ? fs.readdirSync(scriptsDir).filter(f => PART_FILE.test(f)).sort() : [];
  for (const f of parts) {
    const content = readJson(path.join(scriptsDir, f));
    if (f.startsWith('flows')) {
      for (const [k, v] of Object.entries(content)) {
        if (k.startsWith('_')) continue;
        if (flows[k]) throw new Error(`flow "${k}" is defined twice (${f})`);
        flows[k] = v;
      }
    } else {
      for (const [locale, map] of Object.entries(content)) {
        if (locale.startsWith('_')) continue;
        labels[locale] = labels[locale] || {};
        for (const [k, v] of Object.entries(map)) {
          if (labels[locale][k] !== undefined && JSON.stringify(labels[locale][k]) !== JSON.stringify(v)) {
            throw new Error(`label "${k}" (${locale}) is defined twice with different text (${f})`);
          }
          labels[locale][k] = v;
        }
      }
    }
  }
  return { root, scriptsDir, journeys, flows, labels, data: readJson(path.resolve(root, data || DATA_FILE), {}) };
}

// Test data: "common" first, then the platform's block on top.
function dataFor(data, platform) {
  const merge = (a, b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return b === undefined ? a : b;
    const out = { ...(a && typeof a === 'object' && !Array.isArray(a) ? a : {}) };
    for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v);
    return out;
  };
  const { common, android, ios, ...rest } = data || {};
  return merge(merge(rest, common || {}), (platform === 'ios' ? ios : android) || {});
}

// --- Values ------------------------------------------------------------------

function lookup(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);
}

// "${data.sku.cheap}" -> value. A missing value throws NeedsData, so the row is
// blocked with what it needs instead of typing "undefined" into the app.
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function interpolate(value, ctx, { regex = false } = {}) {
  if (typeof value !== 'string') return value;
  const whole = value.match(/^\$\{([^}]+)\}$/);
  const get = ref => {
    const [scope, ...rest] = ref.trim().split('.');
    const key = rest.join('.');
    let v;
    if (scope === 'env') v = process.env[key];
    else if (scope === 'data') v = lookup(ctx.data, key);
    else if (scope === 'arg') v = lookup(ctx.args, key);
    else if (scope === 'vars') v = lookup(ctx.vars, key);
    else if (scope === 'platform') v = ctx.platform;
    else if (scope === 'locale') v = ctx.locale;
    // A stamp for one-off data (a new sign-up email): MMDDHHmm, fixed for the run.
    else if (scope === 'now') v = ctx.now || (ctx.now = new Date().toISOString().replace(/\D/g, '').slice(4, 12));
    else throw new Error('unknown value ${' + ref + '}');
    if (v === undefined || v === null || v === '') throw new NeedsData(ref.trim());
    if (typeof v === 'string' && v !== value) v = interpolate(v, ctx);
    return v;
  };
  // In a label (a regex) a value is literal text: "125*46*79cm" is not a pattern.
  if (whole && !regex) return get(whole[1]);
  return value.replace(/\$\{([^}]+)\}/g, (_, ref) => (regex ? escapeRe(get(ref)) : String(get(ref))));
}

function labelSource(key, ctx) {
  const own = (ctx.labels[ctx.locale] || {})[key];
  const v = own !== undefined ? own : (ctx.labels['*'] || {})[key];
  if (v === undefined) throw new Error(`label @${key} has no "${ctx.locale}" text in labels.json`);
  return (Array.isArray(v) ? v : [v]).map(s => `(?:${interpolate(s, ctx, { regex: true })})`).join('|');
}

// A label: "@key" from labels.json in the run's language, "@a|@b", or a regex
// (which may also name "@key" alternatives). labels.json values are a regex
// or a list of them (any one matches).
function labelPattern(spec, ctx) {
  if (typeof spec !== 'string') throw new Error('a label must be text, got ' + JSON.stringify(spec));
  const raw = interpolate(spec, ctx, { regex: true });
  const withKeys = raw.replace(/(^|\|)@([A-Za-z]\w*)/g, (_, bar, key) => `${bar}(?:${labelSource(key, ctx)})`);
  return new RegExp(withKeys.normalize('NFC'), 'iu');
}

function target(step, ctx) {
  const t = step.into !== undefined && step.tap === undefined && step.waitFor === undefined && step.expect === undefined &&
    step.expectNot === undefined && step.remember === undefined ? step.into : (step.tap ?? step.waitFor ?? step.expect ?? step.expectNot ?? step.remember ?? step.from);
  if (t === null || t === undefined) return null;
  const spec = typeof t === 'string' ? { label: t } : t;
  const within = spec.within === undefined ? null : typeof spec.within === 'string' ? { label: spec.within } : spec.within;
  return {
    pattern: labelPattern(spec.label === undefined ? '^$' : spec.label, ctx),
    source: spec.label === undefined ? `${spec.kind || 'element'} with no label` : spec.label,
    // A step-level "kind" / "enabled" (next to a string target) counts like a
    // step-level "index" does; the target's own value wins.
    kind: (spec.kind ?? step.kind) ? new RegExp(`^(?:${spec.kind ?? step.kind})$`, 'i') : null,
    index: spec.index !== undefined ? Number(spec.index) : Number(step.index || 0),
    enabled: spec.enabled ?? step.enabled,
    // An element with no label, found by where it sits: inside the card that
    // holds a label, and the one at an edge of it (start/end follow the
    // language's direction).
    within: within ? { pattern: labelPattern(within.label, ctx), index: Number(within.index || 0), source: within.label } : null,
    pick: spec.pick || step.pick || null,
    // Where to tap on it: a check box that toggles only from its start edge.
    at: spec.at || step.at || 'center',
    rtl: RTL_LOCALES.includes(String(ctx.locale).split('-')[0]),
  };
}

const RTL_LOCALES = ['ar', 'he', 'fa', 'ur'];

// The point to tap on an element: its centre, or 12 px in from an edge.
function tapPoint(el, t) {
  const side = t.at === 'start' ? (t.rtl ? 'right' : 'left') : t.at === 'end' ? (t.rtl ? 'left' : 'right') : t.at;
  if (side === 'left') return [el.box[0] + Math.min(12, (el.box[2] - el.box[0]) / 2), el.cy];
  if (side === 'right') return [el.box[2] - Math.min(12, (el.box[2] - el.box[0]) / 2), el.cy];
  return [el.cx, el.cy];
}

// --- Screen ------------------------------------------------------------------

function decode(s) {
  return String(s || '')
    .replace(/&#10;|&#xa;|&#xA;/g, '\n')
    .replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

// NFC: Flutter writes Arabic marks as shadda + fatha, an editor (and iOS)
// as fatha + shadda; both sides are compared in one canonical order.
function attr(s, name) {
  const m = s.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? decode(m[1]).normalize('NFC') : '';
}

const SYSTEM_PACKAGE = /^(?:com\.android\.systemui)$/;

// Page source -> [{ kind, label, id, enabled, box, cx, cy }], visible ones only.
function parseScreen(xml) {
  const els = [];
  let screen = [0, 0, 0, 0];
  if (/XCUIElementType/.test(xml)) {
    const re = /<XCUIElementType(\w+)([^>]*?)\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
      const s = m[0];
      const kind = m[1];
      const x = Number(attr(s, 'x')), y = Number(attr(s, 'y'));
      const w = Number(attr(s, 'width')), h = Number(attr(s, 'height'));
      if (!Number.isFinite(x) || !Number.isFinite(w)) continue;
      if (kind === 'Application') { screen = [x, y, x + w, y + h]; continue; }
      if (attr(s, 'visible') === 'false') continue;
      const label = attr(s, 'label') || attr(s, 'name') || attr(s, 'value');
      els.push({ kind, label, value: attr(s, 'value'), id: attr(s, 'name'), enabled: attr(s, 'enabled') !== 'false', box: [x, y, x + w, y + h] });
    }
  } else {
    const re = /<(?:node|[\w$]+(?:\.[\w$]+)+)((?:[^>"]|"[^"]*")*?)\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
      const s = m[0];
      if (s.startsWith('<hierarchy')) continue;
      const b = attr(s, 'bounds').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
      if (!b) continue;
      const box = [+b[1], +b[2], +b[3], +b[4]];
      if (box[2] > screen[2] || box[3] > screen[3]) screen = [0, 0, Math.max(screen[2], box[2]), Math.max(screen[3], box[3])];
      if (attr(s, 'displayed') === 'false' || SYSTEM_PACKAGE.test(attr(s, 'package'))) continue;
      const text = attr(s, 'text');
      const desc = attr(s, 'content-desc');
      els.push({ kind: (attr(s, 'class') || 'node').split('.').pop(), label: desc || text, value: text, hint: attr(s, 'hint'),
        id: attr(s, 'resource-id'), enabled: attr(s, 'enabled') !== 'false', box });
    }
  }
  const [sx0, sy0, sx1, sy1] = screen;
  return els
    .map(e => ({ ...e, cx: Math.round((e.box[0] + e.box[2]) / 2), cy: Math.round((e.box[1] + e.box[3]) / 2) }))
    .filter(e => e.box[2] > e.box[0] && e.box[3] > e.box[1])
    .filter(e => !sx1 || (e.cx >= sx0 && e.cx <= sx1 && e.cy >= sy0 && e.cy <= sy1));
}

function match(els, t) {
  const hits = els.filter(e => (t.pattern.test(e.label) || (e.value && t.pattern.test(e.value)) || (e.id && t.pattern.test(e.id)) ||
    (e.hint && t.pattern.test(e.hint))) && (!t.kind || t.kind.test(e.kind)) && (t.enabled === undefined || e.enabled === t.enabled));
  // A Flutter parent's label holds its children's, so a card matches its own
  // button's text: drop every match that contains another match.
  const seen = new Set();
  const unique = hits.filter(e => { const k = e.box.join(','); if (seen.has(k)) return false; seen.add(k); return true; });
  const inside = (a, b) => a !== b && b.box[0] <= a.box[0] && b.box[1] <= a.box[1] && b.box[2] >= a.box[2] && b.box[3] >= a.box[3];
  const innermost = unique.filter(e => !unique.some(o => inside(o, e)));
  // Keep screen order (top to bottom, then start to end) among the matches for --index.
  return innermost.sort((a, b) => a.cy - b.cy || a.cx - b.cx);
}

// --- The phone ---------------------------------------------------------------

// curl exit 28 (operation timed out): Appium or the phone stalled, the
// session is usually still there. Other errors (refused, ...) are not retried.
function retryStall(fn, tries = 2) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) {
      const stalled = e.status === 28 || /\(28\)|timed out/i.test(String(e.stderr || ''));
      if (!stalled || i >= tries) throw e;
    }
  }
}

// GET /source, tried again when UiAutomator2 could not reach the window's
// root node in time (a busy UI thread: a carousel or an animation). Any other
// answer that is not a page fails at once.
function pageSource(get, pause = () => {}, tries = 3) {
  for (let i = 1; ; i++) {
    const r = get();
    if (typeof r.value === 'string') return r.value;
    const msg = JSON.stringify(r).slice(0, 200);
    if (i >= tries || !/root AccessibilityNodeInfo|hogging the main UI/i.test(msg)) throw new Error('no page source: ' + msg);
    pause();
  }
}

// "dumpsys input_method" -> is the soft keyboard on screen?
function imeShown(dump) { return /\bmInputShown=true\b/.test(String(dump || '')); }
// Keyevents that empty a focused Android field: the tap that focused it can
// leave the cursor mid-text, so jump to the end (MOVE_END) before deleting.
// A position tap. On Android it is a real adb touch: Appium's pointer action
// waits for the UI to go idle, which never happens while a live Google map is
// on screen, so the call stalls and the session looks lost.
function touchCommand(platform, serialNo, x, y) {
  if (platform === 'android') return { cmd: 'adb', args: ['-s', serialNo, 'shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))] };
  return { cmd: 'driver', args: ['tap', '--x', String(x), '--y', String(y)] };
}
function clearKeyBatches(deletes = 60, batch = 30) {
  const out = [];
  for (let left = deletes; left > 0; left -= batch) out.push(Array(Math.min(batch, left)).fill('67'));
  out[0].unshift('123');
  return out;
}

// The real phone, through driver.js and Appium. Tests pass their own.
function realDevice(root) {
  const qc = __dirname;
  const runRaw = (args, opts = {}) => execFileSync(process.execPath, [path.join(qc, 'driver.js'), ...args],
    { cwd: root, encoding: 'utf8', timeout: opts.timeout || 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  // Defined below `lost`, which needs `http`; hoisted through a wrapper.
  const run = (args, opts) => lost(runRaw)(args, opts);
  // eslint-disable-next-line global-require
  const config = require('./config.js');
  const session = () => readJson(config.sessionFile());
  const http = (method, p, body) => {
    const s = session();
    let out;
    try {
      // A loaded host can stall one call past curl's 60 s; try once more
      // before calling the session lost.
      out = retryStall(() => execFileSync('curl', ['-sS', '-m', '60', '-X', method, `http://${s.host || '127.0.0.1'}:${s.port || 4723}/session/${s.sessionId}${p}`,
        '-H', 'Content-Type: application/json', ...(body ? ['-d', JSON.stringify(body)] : [])], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch (e) {
      throw new SessionLost(`Appium is not reachable (${String(e.stderr || e.message).trim().slice(0, 120)})`);
    }
    const r = JSON.parse(out);
    const err = r && r.value && r.value.error ? `${r.value.error}: ${r.value.message || ''}` : '';
    if (err && LOST.test(err)) throw new SessionLost(err.slice(0, 160));
    return r;
  };
  // driver.js failures that mean the session is gone become SessionLost too.
  const lost = fn => (...a) => {
    try { return fn(...a); } catch (e) {
      const text = `${e.stdout || ''}${e.stderr || ''}${e.message || ''}`;
      if (LOST.test(text)) throw new SessionLost(text.trim().split('\n').pop().slice(0, 160));
      throw e;
    }
  };
  const serial = () => session().serial || (session().deviceIds || [])[0];
  const appId = () => {
    const s = session();
    const caps = config.capsFor(s.profile || s.platform, s.flavor);
    const id = caps['appium:appPackage'] || caps['appium:bundleId'];
    if (!id) throw new Error('no app id (appium:appPackage or appium:bundleId) for ' + (s.profile || s.platform));
    return s.platform === 'ios' ? { bundleId: id } : { appId: id };
  };
  const udid = () => session().udid || (session().deviceIds || [])[0];
  function typeActive(text) {
    const active = http('GET', '/element/active');
    const id = active.value && (active.value.ELEMENT || active.value['element-6066-11e4-a52e-4f735466cecf']);
    if (!id) throw new StepFailed('no field has the focus to type into ("into": null)');
    const r = http('POST', `/element/${id}/value`, { text, value: String(text).split('') });
    if (r.value && r.value.error) throw new StepFailed(`typing into the focused field failed (${r.value.error})`);
  }
  return {
    platform: () => session().platform,
    source: () => pageSource(() => http('GET', '/source'), () => execFileSync('sleep', ['2'])),
    tap: (x, y) => run(['tap', '--x', String(x), '--y', String(y)]),
    touch: (x, y) => {
      const c = touchCommand(session().platform, session().platform === 'android' ? serial() : null, x, y);
      return c.cmd === 'adb' ? execFileSync('adb', c.args, { encoding: 'utf8' }) : run(c.args);
    },
    type: (x, y, { text, credential }) => {
      if (x !== null) return run(['input', '--x', String(x), '--y', String(y), ...(credential ? ['--credential', credential] : ['--text', text])]);
      // "into": null types into the field that has the focus now.
      if (credential) throw new Error('a credential step needs "into" (the field to type it into)');
      return typeActive(text);
    },
    // Return on the focused field: adb ENTER on Android, a newline on iOS.
    enter: () => (session().platform === 'ios' ? typeActive('\n') : run(['key', '--code', 'ENTER'])),
    // Real key presses: some web forms (card fields) ignore Appium's set-text.
    keys: text => execFileSync('adb', ['-s', serial(), 'shell', 'input', 'text', String(text).replace(/ /g, '%s')], { encoding: 'utf8' }),
    clearField: () => { for (const keys of clearKeyBatches()) execFileSync('adb', ['-s', serial(), 'shell', 'input', 'keyevent', ...keys]); },
    swipe: dir => run(['swipe', '--direction', dir]),
    // iOS has no back key and Flutter's app-bar arrow has no label there:
    // swipe in from the leading screen edge, as a person does.
    back: () => {
      if (session().platform !== 'ios') return run(['back']);
      const { width = 390, height = 844 } = (http('GET', '/window/rect') || {}).value || {};
      return http('POST', '/actions', { actions: [{ type: 'pointer', id: 'edge', parameters: { pointerType: 'touch' }, actions: [
        { type: 'pointerMove', duration: 0, x: 2, y: Math.round(height / 2) },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerMove', duration: 300, x: Math.round(width * 0.75), y: Math.round(height / 2) },
        { type: 'pointerUp', button: 0 }] }] });
    },
    key: code => run(['key', '--code', code]),
    hideKeyboard: () => {
      // iOS keyboards close through their own key (Done, Return, a search or
      // tick key); the plain endpoint often leaves them up.
      if (session().platform === 'ios') {
        const r = http('POST', '/execute/sync', { script: 'mobile: hideKeyboard',
          args: [{ keys: ['Done', 'done', 'Return', 'return', 'Search', 'search', 'Go', 'go', 'Next', 'next', '\u2713'] }] });
        if (!(r.value && r.value.error)) return;
      }
      if (session().platform !== 'ios') {
        // Appium's hide_keyboard sends ESCAPE, then BACK while the keyboard
        // still looks open. Flutter reads ESCAPE as "dismiss": it closed the
        // card sheet and the recipient sheet, and BACK then left Checkout.
        // A single BACK while the keyboard is up only closes the keyboard.
        const ime = execFileSync('adb', ['-s', serial(), 'shell', 'dumpsys', 'input_method'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        if (imeShown(ime)) execFileSync('adb', ['-s', serial(), 'shell', 'input', 'keyevent', '4']);
        return;
      }
      try { http('POST', '/appium/device/hide_keyboard', {}); } catch (e) { if (e instanceof SessionLost) throw e; /* no keyboard */ }
    },
    // Paths may hold spaces ("My Projects/app"): read them up to the extension.
    screenshot: name => (run(['screenshot', '--name', name]).match(/screenshot saved: (.+?\.png)/) || [])[1] || '',
    tree: name => (execFileSync(process.execPath, [path.join(qc, 'dump-tree.js'), '--save', name], { cwd: root, encoding: 'utf8' })
      .match(/page source: (.+?\.xml)\)/) || [])[1] || '',
    openUrl: url => run(['open-url', '--url', url]),
    clipboard: () => {
      if (session().platform === 'ios') return execFileSync('xcrun', ['simctl', 'pbpaste', udid()], { encoding: 'utf8' });
      const r = http('POST', '/appium/device/get_clipboard', { contentType: 'plaintext' });
      return typeof r.value === 'string' ? Buffer.from(r.value, 'base64').toString('utf8') : '';
    },
    importEvents: (text, name) => {
      const tmp = path.join(require('os').tmpdir(), `qc-events-${process.pid}.txt`);
      fs.writeFileSync(tmp, text);
      try {
        const out = execFileSync(process.execPath, [path.join(qc, 'funnel.js'), 'import', tmp, '--name', name], { cwd: root, encoding: 'utf8' });
        return (out.match(/, saved (.+?\.log)\s*$/m) || [])[1] || '';
      } finally { fs.rmSync(tmp, { force: true }); }
    },
    sleep: ms => execFileSync('sleep', [String(ms / 1000)]),
    // Bring the app to the front, or force-stop it and start it again.
    launch: () => http('POST', '/appium/device/activate_app', appId()),
    restart: () => {
      http('POST', '/appium/device/terminate_app', appId());
      execFileSync('sleep', ['1']);
      http('POST', '/appium/device/activate_app', appId());
    },
  };
}

// --- Player ------------------------------------------------------------------

function applies(step, ctx) {
  const only = step.only ? [].concat(step.only) : [];
  return only.every(o => o === ctx.platform || o === ctx.locale || o === `${ctx.platform}:${ctx.locale}`);
}

// Platform or language specific values: { "tap": "@back", "ios": { "tap": "@close" } }.
function resolveStep(step, ctx) {
  let s = { ...step };
  for (const k of [ctx.platform, ctx.locale, `${ctx.platform}:${ctx.locale}`]) {
    if (step[k] && typeof step[k] === 'object') s = { ...s, ...step[k] };
  }
  return s;
}

function relative(ctx, file) {
  if (!file) return '';
  return ctx.runDir && path.isAbsolute(file) ? path.relative(ctx.runDir, file) : file;
}

function makeContext(project, { platform, locale, device, runDir, journey, log }) {
  return {
    project, platform, locale, device, runDir, journey,
    data: dataFor(project.data, platform),
    labels: project.labels,
    args: {},
    vars: {},
    log: log || (() => {}),
    checks: [], // { check: business|ui, text, status, criterion, evidence }
    evidence: { business: [], ui: [] },
    events: null,
    needs: [],
    manual: [],
    notes: [],
    path: [],
    screen: null,
    shotCount: 0,
  };
}

function screen(ctx, fresh) {
  if (fresh || !ctx.screen) ctx.screen = parseScreen(ctx.device.source());
  return ctx.screen;
}

function find(ctx, t, { timeout = 0, scroll = 0 } = {}) {
  const start = Date.now();
  let swipes = 0;
  for (;;) {
    const els = screen(ctx, true);
    let hits = match(els, t);
    if (t.within) {
      const anchor = match(els, { pattern: t.within.pattern })[t.within.index];
      hits = !anchor ? [] : els.filter(e => e !== anchor && (t.pattern.test(e.label) || (e.id && t.pattern.test(e.id))) &&
        (!t.kind || t.kind.test(e.kind)) && e.cx >= anchor.box[0] && e.cx <= anchor.box[2] && e.cy >= anchor.box[1] && e.cy <= anchor.box[3]);
    }
    if (t.pick) {
      const side = t.pick === 'start' ? (t.rtl ? 'right' : 'left') : t.pick === 'end' ? (t.rtl ? 'left' : 'right') : t.pick;
      const key = { left: e => e.cx, right: e => -e.cx, top: e => e.cy, bottom: e => -e.cy }[side];
      if (!key) throw new Error(`pick must be start, end, left, right, top or bottom, not "${t.pick}"`);
      hits = [...hits].sort((a, b) => key(a) - key(b));
    }
    if (hits[t.index]) return hits[t.index];
    overTime(ctx);
    if (scroll && swipes < scroll) { ctx.device.swipe('up'); ctx.device.sleep(SETTLE_MS); swipes++; continue; }
    if (Date.now() - start >= timeout) return null;
    ctx.device.sleep(500);
  }
}

function shot(ctx, name, as = 'business') {
  ctx.shotCount++;
  const label = `${ctx.platform === 'ios' ? 'ios' : 'and'}-${ctx.journey}-${ctx.locale}-${String(ctx.shotCount).padStart(2, '0')}-${name}`
    .replace(/[^A-Za-z0-9._-]/g, '-');
  const file = relative(ctx, ctx.device.screenshot(label));
  if (file) ctx.evidence[as === 'ui' ? 'ui' : 'business'].push(file);
  return file;
}

function record(ctx, step, status, text) {
  const check = step.check === 'ui' ? 'ui' : 'business';
  const entry = { check, status, text, ...(step.criterion ? { criterion: step.criterion } : {}) };
  if (status === 'fail') {
    const file = shot(ctx, 'fail-' + (step.criterion || 'check'), check);
    if (file) entry.evidence = file;
  }
  ctx.checks.push(entry);
  ctx.log(`  ${status === 'pass' ? 'ok  ' : 'FAIL'} ${text}${step.criterion ? ` [${step.criterion}]` : ''}`);
}

function describe(t) { return typeof t.source === 'string' ? t.source : String(t.pattern); }

// Flutter keeps flinging after a drag ends: a tap straight after a swipe lands
// where the element was, so swipes wait this long before the next step.
const SETTLE_MS = 800;
const JOURNEY_MINUTES = 15;
const TEARDOWN_MINUTES = 3;

// A journey (or its teardown) that runs past its time limit stops, so one
// stuck screen (an ANR dialog loop, a hung tap) cannot hold the batch forever.
function overTime(ctx) {
  if (ctx.deadline && Date.now() > ctx.deadline.at) throw new StepFailed(`ran past its ${ctx.deadline.minutes}-minute time limit`);
}

function runSteps(steps, ctx, depth = 0) {
  if (depth > 12) throw new Error('flows nest too deep (a flow calls itself?)');
  for (const raw of steps || []) {
    if (!applies(raw, ctx)) continue;
    overTime(ctx);
    const step = resolveStep(raw, ctx);
    try {
      runStep(step, ctx, depth);
      const [action] = actionsOf(step);
      if (step.wait !== undefined && !['wait', 'launch', 'restart'].includes(action)) {
        ctx.device.sleep(Number(step.wait));
        ctx.screen = null;
      }
    } catch (e) {
      if (step.optional && !(e instanceof NeedsData) && !(e instanceof Blocked) && !(e instanceof SessionLost)) {
        ctx.log(`  skip ${e.message} (optional)`);
        continue;
      }
      throw e;
    }
  }
}

function runStep(step, ctx, depth) {
  const d = ctx.device;
  const timeout = step.timeout !== undefined ? Number(step.timeout) : 10000;
  if (step.flow !== undefined) {
    const name = interpolate(step.flow, ctx);
    const flow = ctx.project.flows[name];
    if (!flow) throw new Error(`no flow "${name}" in flows.json`);
    const saved = ctx.args;
    const args = {};
    for (const [k, v] of Object.entries(step.with || {})) args[k] = interpolate(v, ctx);
    ctx.args = { ...saved, ...args };
    try { runSteps(Array.isArray(flow) ? flow : flow.steps, ctx, depth + 1); } finally { ctx.args = saved; }
    return;
  }
  if (step.if !== undefined) {
    const cond = step.if;
    let ok = true;
    if (cond.platform) ok = ok && [].concat(cond.platform).includes(ctx.platform);
    if (cond.locale) ok = ok && [].concat(cond.locale).includes(ctx.locale);
    if (cond.has) { try { interpolate('${' + cond.has + '}', ctx); } catch (e) { if (e instanceof NeedsData) ok = false; else throw e; } }
    // "see" and "notSee" together must both hold (the timeout waits for "see").
    if (ok && cond.see) ok = Boolean(find(ctx, target({ expect: cond.see }, ctx), { timeout: Number(cond.timeout || 0) }));
    if (ok && cond.notSee) ok = !find(ctx, target({ expect: cond.notSee }, ctx), { timeout: cond.see ? 0 : Number(cond.timeout || 0) });
    runSteps(ok ? step.then : step.else, ctx, depth + 1);
    return;
  }
  if (step.repeat !== undefined) {
    const times = Number(interpolate(step.times ?? step.repeat, ctx)) || 1;
    for (let i = 0; i < times; i++) {
      if (step.until) {
        const hit = find(ctx, target({ expect: step.until }, ctx));
        if (hit) break;
      }
      runSteps(step.steps, ctx, depth + 1);
    }
    return;
  }
  if (step.tap !== undefined) {
    const t = target(step, ctx);
    const el = find(ctx, t, { timeout, scroll: Number(step.scroll || 0) });
    if (!el) throw new StepFailed(`no "${describe(t)}"${t.within ? ` inside "${t.within.source}"` : ''} on the screen to tap`);
    const [x, y] = tapPoint(el, t);
    d.tap(Math.round(x), Math.round(y));
    ctx.screen = null;
    ctx.log(`  tap  ${el.label.split('\n')[0].slice(0, 60)}`);
    return;
  }
  if (step.tapAt !== undefined) {
    const p = step.tapAt;
    (d.touch || d.tap)(Number(p.x), Number(p.y));
    ctx.screen = null;
    return;
  }
  if (step.type !== undefined) {
    let x = null, y = null;
    if (step.into !== undefined && step.into !== null) {
      const t = target({ into: step.into, index: step.index }, ctx);
      const el = find(ctx, t, { timeout, scroll: Number(step.scroll || 0) });
      if (!el) throw new StepFailed(`no field "${describe(t)}" to type into`);
      x = el.cx; y = el.cy;
    }
    const credential = step.credential ? interpolate(step.credential, ctx) : null;
    const text = credential ? null : String(interpolate(step.type, ctx));
    if (step.keys && ctx.platform === 'android') {
      if (x !== null) d.tap(x, y);
      if (step.clear) d.clearField();
      d.keys(text);
    } else {
      d.type(x, y, { text, credential });
    }
    if (step.enter) { if (d.enter) d.enter(); else d.key('ENTER'); }
    ctx.screen = null;
    // Never log what was typed: it may be a code or an account.
    ctx.log(`  type ${credential ? 'credential ' + credential : typeof step.type === 'string' && step.type.startsWith('${') ? step.type : 'text'}`);
    return;
  }
  if (step.waitFor !== undefined) {
    const t = target(step, ctx);
    if (!find(ctx, t, { timeout, scroll: Number(step.scroll || 0) })) {
      throw new StepFailed(`"${describe(t)}" did not appear within ${timeout} ms`);
    }
    return;
  }
  if (step.expect !== undefined || step.expectNot !== undefined) {
    const t = target(step, ctx);
    const hit = find(ctx, t, { timeout: step.expect !== undefined ? timeout : 0, scroll: Number(step.scroll || 0) });
    const ok = step.expect !== undefined ? Boolean(hit) : !hit;
    const text = step.why || `${step.expect !== undefined ? 'shows' : 'does not show'} "${describe(t)}"`;
    record(ctx, step, ok ? 'pass' : 'fail', text);
    if (!ok && step.stop) throw new StepFailed(text);
    return;
  }
  if (step.remember !== undefined) {
    const t = target(step, ctx);
    const el = find(ctx, t, { timeout });
    if (!el) throw new StepFailed(`no "${describe(t)}" to read`);
    const m = step.regex ? el.label.match(new RegExp(step.regex, 'u')) : null;
    ctx.vars[step.as || step.name] = m ? (m[1] !== undefined ? m[1] : m[0]) : el.label;
    return;
  }
  if (step.swipe !== undefined) { d.swipe(step.swipe); if (step.wait === undefined) d.sleep(SETTLE_MS); ctx.screen = null; return; }
  // Before "wait": { "restart": true, "wait": 5000 } restarts, then waits 5 s.
  if (step.launch !== undefined) { d.launch(); d.sleep(Number(step.wait || 2000)); ctx.screen = null; return; }
  if (step.restart !== undefined) { d.restart(); d.sleep(Number(step.wait || 4000)); ctx.screen = null; return; }
  if (step.back !== undefined) { d.back(); ctx.screen = null; return; }
  if (step.key !== undefined) { d.key(step.key); ctx.screen = null; return; }
  if (step.hideKeyboard !== undefined) { d.hideKeyboard(); ctx.screen = null; return; }
  if (step.wait !== undefined) { d.sleep(Number(step.wait)); ctx.screen = null; return; }
  if (step.shot !== undefined) { shot(ctx, interpolate(step.shot, ctx), step.as); ctx.path.push(interpolate(step.shot, ctx)); return; }
  if (step.tree !== undefined) {
    const file = d.tree(`${ctx.journey}-${interpolate(step.tree, ctx)}-${ctx.locale}`);
    if (file) ctx.notes.push(`tree ${relative(ctx, file)}`);
    return;
  }
  if (step.openUrl !== undefined) { d.openUrl(interpolate(step.openUrl, ctx)); ctx.screen = null; return; }
  if (step.events !== undefined) {
    const what = step.events;
    if (what === 'clear') { runSteps(flowSteps(ctx, 'events-clear'), ctx, depth + 1); return; }
    if (what === 'capture') {
      runSteps(flowSteps(ctx, 'events-copy'), ctx, depth + 1);
      const text = d.clipboard();
      if (!text || !text.trim()) throw new StepFailed('the event viewer copy is empty');
      ctx.events = relative(ctx, d.importEvents(text, `${ctx.platform === 'ios' ? 'ios' : 'and'}-${ctx.journey}-${ctx.locale}`));
      runSteps(flowSteps(ctx, 'events-close', true), ctx, depth + 1);
      return;
    }
    throw new Error('events must be "clear" or "capture"');
  }
  if (step.blocked !== undefined) throw new Blocked(interpolate(step.blocked, ctx));
  if (step.manual !== undefined) { ctx.manual.push(interpolate(step.manual, ctx)); return; }
  if (step.note !== undefined) { ctx.notes.push(interpolate(step.note, ctx)); return; }
  throw new Error('unknown step ' + JSON.stringify(step).slice(0, 120));
}

function flowSteps(ctx, name, optional) {
  const f = ctx.project.flows[name];
  if (!f) { if (optional) return []; throw new Error(`the events step needs a "${name}" flow in flows.json`); }
  return Array.isArray(f) ? f : f.steps;
}

// Plays one journey and returns the row (the same shape a person writes).
function play(project, id, { platform, locale, device, runDir, log, mode } = {}) {
  const j = project.journeys[id];
  if (!j) throw new Error(`no script for "${id}". Scripts: ${Object.keys(project.journeys).join(', ')}`);
  const ctx = makeContext(project, { platform, locale, device, runDir, journey: id, log });
  const key = `${id}:${platform}:${locale}`;
  let outcome = 'done';
  let reason = '';
  const started = new Date().toISOString();
  log && log(`${key} (${j.file || id})`);
  try {
    if ((j.platforms && !j.platforms.includes(platform)) || (j.locales && !j.locales.includes(locale))) {
      throw new Blocked(`the script does not run on ${platform} ${locale}`);
    }
    for (const need of j.needs || []) interpolate('${' + need + '}', ctx);
    const minutes = Number(j.timeLimit || JOURNEY_MINUTES);
    ctx.deadline = { at: Date.now() + minutes * 60000, minutes };
    // The project's "ensure-locale" flow puts the app in this run's language
    // before every journey: a journey's own restore (or the one before it)
    // may have switched it back.
    if (project.flows['ensure-locale']) runSteps(flowSteps(ctx, 'ensure-locale'), ctx);
    const manualBefore = ctx.manual.length;
    runSteps(j.setup, ctx);
    if (ctx.manual.length > manualBefore) {
      throw new Blocked(`the setup needs a person first: ${ctx.manual.slice(manualBefore).join('; ')}`);
    }
    runSteps(mode === 'walk' && j.walk ? j.walk : j.steps, ctx);
  } catch (e) {
    if (e instanceof SessionLost) {
      log && log(`  LOST: ${e.message}`);
      return toRow(j, ctx, { key, outcome: 'lost', reason: e.message, started, mode });
    }
    if (e instanceof NeedsData) { outcome = 'blocked'; reason = `needs ${e.ref}`; ctx.needs.push(e.ref); }
    else if (e instanceof Blocked) { outcome = 'blocked'; reason = e.message; }
    else if (e instanceof StepFailed) { outcome = 'failed'; reason = e.message; shot(ctx, 'stopped'); }
    else { outcome = 'error'; reason = e.message; try { shot(ctx, 'error'); } catch (_) { /* phone gone */ } }
    log && log(`  ${outcome.toUpperCase()}: ${reason}`);
  }
  ctx.deadline = { at: Date.now() + TEARDOWN_MINUTES * 60000, minutes: TEARDOWN_MINUTES };
  try { runSteps(j.teardown, ctx); } catch (e) {
    if (e instanceof SessionLost) {
      log && log(`  LOST in teardown: ${e.message}`);
      return toRow(j, ctx, { key, outcome: 'lost', reason: e.message, started, mode });
    }
    ctx.notes.push('teardown: ' + e.message); log && log(`  teardown: ${e.message}`);
  }
  return toRow(j, ctx, { key, outcome, reason, started, mode });
}

function toRow(j, ctx, { key, outcome, reason, started, mode }) {
  const of = check => ctx.checks.filter(c => c.check === check);
  const failed = list => list.filter(c => c.status === 'fail');
  const line = c => `${c.status === 'pass' ? 'ok' : 'FAIL'}: ${c.text}${c.criterion ? ` [${c.criterion}]` : ''}`;
  const biz = of('business');
  const ui = of('ui');
  let bStatus;
  if (outcome === 'blocked' || outcome === 'lost') bStatus = 'blocked';
  else if (outcome === 'error') bStatus = 'blocked';
  else if (outcome === 'failed' || failed(biz).length) bStatus = 'fail';
  else bStatus = ctx.manual.length ? 'blocked' : 'pass';
  const head = `Fixed script ${j.file || j.id}${mode === 'walk' ? ' (walk)' : ''}, ${ctx.platform} ${ctx.locale}.`;
  const bNote = [head,
    outcome === 'failed' ? `Stopped: ${reason}.` : '',
    outcome === 'error' ? `Script error (not an app result): ${reason}.` : '',
    outcome === 'blocked' ? `Blocked: ${reason}.` : '',
    ...biz.map(line),
    ...ctx.manual.map(m => 'For a person: ' + m),
    ...ctx.notes].filter(Boolean).join(' ');
  const evidence = (list, extra) => [...new Set([...list, ...extra.flatMap(c => c.evidence ? [c.evidence] : [])])];
  const bizFiles = evidence(ctx.evidence.business, biz);
  const uiFiles = evidence(ctx.evidence.ui, ui);
  const testData = { ...(j.testData ? interpolateSoft(j.testData, ctx) : {}), Platform: ctx.platform, Language: ctx.locale };
  const row = {
    key,
    source: 'script',
    business: { status: bizFiles.length ? bStatus : 'blocked', note: bizFiles.length ? bNote : bNote + ' No screenshot taken.', evidence: bizFiles },
    ui: {
      status: !uiFiles.length ? 'blocked' : failed(ui).length ? 'fail' : 'pass',
      note: [`Checked by the script: ${ui.length ? ui.map(line).join(' ') : 'no layout checks'}.`,
        'A person still looks at the screenshots for alignment and clipping.'].join(' '),
      evidence: uiFiles,
    },
    analytics: ctx.events ? { log: ctx.events, note: 'Captured by the script from the in-app event viewer.' }
      : { note: 'No events captured' + (outcome !== 'done' ? ' (the script stopped first).' : '.') },
    testData,
    path: ctx.path,
    script: { file: j.file, outcome, reason, started, finished: new Date().toISOString(),
      checks: ctx.checks.map(c => ({ ...c })), needs: ctx.needs, manual: ctx.manual },
  };
  if (ctx.needs.length) row.needs = ctx.needs.join(', ');
  row.business.report = scriptReport(j, ctx, biz, { outcome, reason, status: row.business.status, testData });
  row.ui.report = scriptReport(j, ctx, ui, { outcome, reason, status: row.ui.status, testData });
  return row;
}

// The issue-style write-up of one axis, built from the script's own checks.
function scriptReport(j, ctx, list, { outcome, reason, status, testData }) {
  const title = j.title || j.id;
  const failed = list.filter(c => c.status === 'fail');
  const summary = outcome === 'blocked' ? `${title}: blocked, ${reason}`
    : outcome === 'error' ? `${title}: the script hit an error (not an app result): ${reason}`
      : outcome === 'failed' ? `${title}: stopped, ${reason}`
        : failed.length ? `${title}: ${failed[0].text}${failed.length > 1 ? ` (+${failed.length - 1} more)` : ''}`
          : status === 'blocked' ? `${title}: every automated check passed; a person still has a check`
            : `${title}: all ${list.length} check(s) passed`;
  const expected = list.length ? list.map(c => c.text) : ['The journey runs to the end'];
  const actual = [
    ...list.map(c => `${c.status === 'pass' ? 'As expected' : 'Not as expected'}: ${c.text}`),
    ...(outcome === 'failed' ? [`Stopped: ${reason}`] : outcome === 'blocked' ? [`Blocked: ${reason}`] : outcome === 'error' ? [`Script error: ${reason}`] : []),
    ...ctx.manual.map(m => `For a person: ${m}`),
  ];
  return {
    summary,
    preconditions: Object.entries(testData).map(([k, v]) => `${k}: ${v}`),
    expected,
    actual: actual.length ? actual : ['Ran to the end'],
    rules: list.filter(c => c.criterion).map(c => ({ ref: c.criterion, status: c.status === 'pass' ? 'pass' : 'fail', text: c.text })),
    links: [`Fixed script ${j.file || j.id}`],
  };
}

function interpolateSoft(obj, ctx) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    try { out[k] = String(interpolate(v, ctx)); } catch (e) { out[k] = e instanceof NeedsData ? `missing (${e.ref})` : String(v); }
  }
  return out;
}

// --- Lint --------------------------------------------------------------------

// Checks every script without a phone: known actions, flows that exist, labels
// in each language, data that resolves (missing data is a warning: the row
// is blocked with "needs ..." when it runs).
function lint(project, { platforms = PLATFORMS } = {}) {
  const errors = [];
  const warnings = [];
  const locales = Object.keys(project.labels).filter(k => k !== '*');
  const visit = (steps, where, ctx, seen) => {
    for (const raw of steps || []) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push(`${where}: a step must be an object`); continue; }
      const action = actionsOf(raw);
      if (action.length !== 1) { errors.push(`${where}: a step needs exactly one action of ${ACTIONS.join(', ')}; got ${JSON.stringify(raw).slice(0, 80)}`); continue; }
      for (const k of Object.keys(raw)) {
        if (!ACTIONS.includes(k) && !MODIFIERS.includes(k) && !k.includes(':')) warnings.push(`${where}: unknown key "${k}" in ${action[0]}`);
      }
      if (!applies(raw, ctx)) continue;
      const step = resolveStep(raw, ctx);
      const label = v => {
        if (v && typeof v === 'object' && v.within !== undefined) label(v.within);
        const spec = typeof v === 'string' ? v : v && (v.label === undefined && (v.within !== undefined || v.kind) ? '^$' : v.label);
        if (typeof spec !== 'string') return;
        try { labelPattern(spec, ctx); } catch (e) {
          if (e instanceof NeedsData) warnings.push(`${where} (${ctx.platform} ${ctx.locale}): needs ${e.ref}`);
          else errors.push(`${where} (${ctx.platform} ${ctx.locale}): ${e.message}`);
        }
      };
      const value = v => {
        if (typeof v !== 'string') return;
        try { interpolate(v, ctx); } catch (e) {
          if (e instanceof NeedsData) { if (!/^arg\./.test(e.ref)) warnings.push(`${where} (${ctx.platform}): needs ${e.ref}`); } else errors.push(`${where}: ${e.message}`);
        }
      };
      for (const k of ['tap', 'waitFor', 'expect', 'expectNot', 'remember', 'into', 'until']) if (step[k] !== undefined && step[k] !== null) label(step[k]);
      if (step.type !== undefined && !step.credential) value(step.type);
      if (step.openUrl) value(step.openUrl);
      if (step.flow !== undefined) {
        const f = project.flows[step.flow];
        if (!f) errors.push(`${where}: no flow "${step.flow}" in flows.json`);
        else if (!seen.has(step.flow)) {
          const saved = ctx.args;
          ctx.args = { ...saved };
          for (const [k, v] of Object.entries(step.with || {})) { try { ctx.args[k] = interpolate(v, ctx); } catch (e) { ctx.args[k] = 'x'; value(v); } }
          visit(Array.isArray(f) ? f : f.steps, `flow ${step.flow}`, ctx, new Set([...seen, step.flow]));
          ctx.args = saved;
        }
      }
      if (step.events === 'clear' && !project.flows['events-clear']) errors.push(`${where}: events clear needs an "events-clear" flow`);
      if (step.events === 'capture' && !project.flows['events-copy']) errors.push(`${where}: events capture needs an "events-copy" flow`);
      if (step.if) { visit(step.then, where + ' if', ctx, seen); visit(step.else, where + ' else', ctx, seen); if (step.if.see) label(step.if.see); }
      if (step.repeat !== undefined) visit(step.steps, where + ' repeat', ctx, seen);
      if (step.criterion && !/^[A-Za-z][\w-]*(?:-\d+)?(?:[ /§][\w.§ -]+)?$/.test(String(step.criterion))) warnings.push(`${where}: odd criterion "${step.criterion}"`);
    }
  };
  for (const j of Object.values(project.journeys)) {
    if (!Array.isArray(j.steps) || !j.steps.length) errors.push(`${j.file}: no steps`);
    for (const platform of j.platforms || platforms) {
      for (const locale of j.locales || locales) {
        const ctx = makeContext(project, { platform, locale, device: null, journey: j.id });
        // Fake arguments so flows that take one still lint.
        ctx.args = new Proxy({}, { get: (o, k) => (k in o ? o[k] : 'x') });
        for (const part of ['setup', 'steps', 'walk', 'teardown']) visit(j[part], `${j.file} ${part}`, ctx, new Set());
        for (const need of j.needs || []) { try { interpolate('${' + need + '}', ctx); } catch (e) { warnings.push(`${j.file} (${platform}): needs ${need}`); } }
      }
    }
    if (!(j.steps || []).some(s => s.shot !== undefined) && !JSON.stringify(j.steps || []).includes('"shot"')) warnings.push(`${j.file}: no screenshot, so the row will be blocked`);
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

// --- CLI ---------------------------------------------------------------------

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) out[k] = true; else { out[k] = v; i++; }
    } else out._.push(a);
  }
  return out;
}

const HELP = `QC fixed journey scripts - replay UAT journeys with no AI

Usage:
  node qc/uat-script.js lint [--dir qc.scripts] [--data qc.testdata.json]
  node qc/uat-script.js list
  node qc/uat-script.js run <journey,...|all> --platform android|ios --locale <code>
        [--row] [--walk] [--continue]
  node qc/uat-script.js find "<label regex or @key>" [--locale <code>]

run    plays each journey on the connected phone (driver.js connect first).
       --row writes RUN/rows/<platform>-<id>-<locale>.json for uat.js observe
       (needs QC_RUN_DIR). Without it the result is only printed.
       --walk plays a journey's "walk" steps (a language-only screen walk).
       --continue goes on to the next journey after one fails (default: yes
       for "all", and a journey always runs its teardown).
Exit codes: 0 every journey passed, 3 one failed, 2 one blocked or errored,
1 the scripts could not be read.`;

function main(argv, { device, out = console.log, root = process.cwd() } = {}) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  if (!cmd || args.help || cmd === 'help') { out(HELP); return 0; }
  let project;
  try { project = loadProject(root, { dir: args.dir, data: args.data }); } catch (e) { out('ERROR: ' + e.message); return 1; }
  if (cmd === 'lint') {
    const { errors, warnings } = lint(project);
    for (const w of warnings) out('warn  ' + w);
    for (const e of errors) out('ERROR ' + e);
    out(`${errors.length ? 'FAIL' : 'OK'}: ${Object.keys(project.journeys).length} scripts, ${Object.keys(project.flows).length} flows, ` +
      `${errors.length} error(s), ${warnings.length} warning(s)`);
    return errors.length ? 1 : 0;
  }
  if (cmd === 'list') {
    for (const j of Object.values(project.journeys)) {
      const needs = (j.needs || []).filter(n => { try { interpolate('${' + n + '}', makeContext(project, { platform: 'android', locale: 'en' })); return false; } catch (_) { return true; } });
      out(`${j.id.padEnd(26)} ${(j.platforms || PLATFORMS).join('+').padEnd(12)} ${(j.title || '').slice(0, 60)}${needs.length ? `  (needs ${needs.join(', ')})` : ''}`);
    }
    return 0;
  }
  const dev = device || realDevice(root);
  if (cmd === 'find') {
    const ctx = makeContext(project, { platform: args.platform || dev.platform(), locale: args.locale || 'en', device: dev });
    const t = target({ expect: args._[1] }, ctx);
    const hits = match(screen(ctx, true), t);
    for (const e of hits) out(`${e.kind} "${e.label.replace(/\n/g, ' | ').slice(0, 90)}" enabled=${e.enabled} center ${e.cx},${e.cy}`);
    out(`${hits.length} match(es)`);
    return hits.length ? 0 : 3;
  }
  if (cmd === 'run') {
    const platform = args.platform || dev.platform();
    const locale = args.locale;
    if (!PLATFORMS.includes(platform) || typeof locale !== 'string') { out('run needs --platform android|ios and --locale <code>'); return 1; }
    const ids = String(args._[1] || '') === 'all' ? Object.keys(project.journeys) : String(args._[1] || '').split(',').filter(Boolean);
    if (!ids.length) { out('run needs a journey id, a comma list or "all"'); return 1; }
    const unknown = ids.filter(id => !project.journeys[id]);
    if (unknown.length) { out(`no script for ${unknown.join(', ')}. Scripts: ${Object.keys(project.journeys).join(', ')}`); return 1; }
    const runDir = process.env.QC_RUN_DIR || '';
    if (args.row && !runDir) { out('--row needs QC_RUN_DIR'); return 1; }
    let worst = 0;
    for (const [n, id] of ids.entries()) {
      const row = play(project, id, { platform, locale, device: dev, runDir, log: out, mode: args.walk ? 'walk' : '' });
      if (row.script.outcome === 'lost') {
        // No row is saved: an earlier real result for this journey stays.
        const rest = ids.slice(n);
        out(`STOPPED: the Appium session is gone (${row.script.reason}).`);
        out(`  Nothing saved for ${id}. Connect again (driver.js connect), then run the rest:`);
        out(`  node qc/uat-script.js run ${rest.join(',')} --platform ${platform} --locale ${locale}${args.row ? ' --row' : ''}${args.walk ? ' --walk' : ''}`);
        return 2;
      }
      const b = row.business.status;
      out(`${b.toUpperCase()}: ${row.key} business ${b}, ui ${row.ui.status}${row.analytics.log ? `, events ${row.analytics.log}` : ''}`);
      if (args.row) {
        const file = path.join(runDir, 'rows', `${platform}-${id}-${locale}.json`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(row, null, 2)}\n`);
        out(`  saved ${path.relative(runDir, file)}`);
      }
      worst = Math.max(worst, b === 'fail' ? 3 : b === 'blocked' ? 2 : 0);
      if (b === 'fail' && ids.length > 1 && args.continue === 'false') break;
    }
    return worst;
  }
  out(`unknown command "${cmd}"\n\n${HELP}`);
  return 1;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error('ERROR: ' + e.message); process.exitCode = 1; }
}

module.exports = { main, play, lint, loadProject, parseScreen, match, interpolate, labelPattern, dataFor, retryStall, imeShown, clearKeyBatches, touchCommand, pageSource, NeedsData, SessionLost };
