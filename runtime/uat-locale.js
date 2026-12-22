'use strict';

// Language and right-to-left checks for UAT, built by script so they cost no
// agent tokens. The agent dumps a screen's tree once per language
// (dump-tree.js --save also keeps the raw XML) and runs
//
//   uat.js locale <tree.xml> --locale ar [--base <tree in the main language>]
//
// which reads the XML and lists what to look at: text left untranslated, raw
// string keys or placeholders, cut-off text, overlapping text, mixed digit
// styles, and, for a right-to-left language compared with the main language,
// elements that did not move to the other side. These are candidates: the
// agent looks at the screenshot before recording an issue, and the JSON goes
// with the screenshot as evidence.

const fs = require('fs');
const path = require('path');

// Languages written right to left.
const RTL = ['ar', 'he', 'iw', 'fa', 'ur', 'ps', 'sd', 'ckb', 'yi', 'dv', 'ug'];

// Languages not written in Latin letters, with the letters they use.
const SCRIPTS = {
  ar: /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/, fa: null, ur: null, ps: null, sd: null, ckb: null, ug: null,
  he: /[֐-׿יִ-ﭏ]/, iw: null, yi: null,
  ru: /[Ѐ-ӿ]/, uk: null, bg: null, sr: null, kk: null,
  el: /[Ͱ-Ͽ]/,
  hi: /[ऀ-ॿ]/, mr: null, ne: null,
  bn: /[ঀ-৿]/, ta: /[஀-௿]/, te: /[ఀ-౿]/, ml: /[ഀ-ൿ]/,
  th: /[฀-๿]/,
  zh: /[㐀-鿿]/, ja: /[぀-ヿ㐀-鿿]/, ko: /[가-힯ᄀ-ᇿ]/,
  dv: /[ހ-޿]/,
};
const SHARED = { fa: 'ar', ur: 'ar', ps: 'ar', sd: 'ar', ckb: 'ar', ug: 'ar', iw: 'he', yi: 'he', uk: 'ru', bg: 'ru', sr: 'ru', kk: 'ru', mr: 'hi', ne: 'hi' };

function lang(locale) {
  return String(locale || '').toLowerCase().split(/[-_]/)[0];
}

function isRtl(locale) {
  return RTL.includes(lang(locale));
}

function scriptOf(locale) {
  const l = lang(locale);
  return SCRIPTS[SHARED[l] || l] || null;
}

// The languages of a batch: qc.uat.json languages.locales, else the config's
// project.locales. The first one is the main language.
function languagesOf({ uat, cfg }) {
  const fromUat = uat && uat.languages && Array.isArray(uat.languages.locales) ? uat.languages.locales : [];
  const fromCfg = cfg && cfg.project && Array.isArray(cfg.project.locales) ? cfg.project.locales : [];
  const locales = [...new Set((fromUat.length ? fromUat : fromCfg).map(s => String(s).trim()).filter(Boolean))];
  const rtlList = uat && uat.languages && Array.isArray(uat.languages.rtl) ? uat.languages.rtl
    : cfg && cfg.project && Array.isArray(cfg.project.rtlLocales) && cfg.project.rtlLocales.length ? cfg.project.rtlLocales : locales.filter(isRtl);
  return {
    locales: locales.length ? locales : ['en'],
    rtl: locales.filter(l => rtlList.includes(l) || isRtl(l)),
    switchHow: uat && uat.languages ? String(uat.languages.switch || '') : '',
    keepAsIs: uat && uat.languages && Array.isArray(uat.languages.keepAsIs) ? uat.languages.keepAsIs.map(String) : [],
  };
}

// ------------------------------------------------------------------ parse

function attr(s, name) {
  const m = s.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? decode(m[1]) : '';
}

function decode(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

const SYSTEM_PACKAGE = /^(?:android|com\.android\.[\w.]+|com\.google\.android\.(?:permissioncontroller|packageinstaller|inputmethod[\w.]*))$/;

// Appium page source (UiAutomator2 or XCUITest) -> { platform, width, elements }
function parseTree(xml) {
  const ios = /XCUIElementType/.test(xml);
  const elements = [];
  let width = 0;
  if (ios) {
    const re = /<(XCUIElementType\w+)([^>]*?)\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
      const s = m[0];
      const type = m[1].replace('XCUIElementType', '');
      const x = Number(attr(s, 'x')); const y = Number(attr(s, 'y'));
      const w = Number(attr(s, 'width')); const h = Number(attr(s, 'height'));
      if (!Number.isFinite(x) || !Number.isFinite(w)) continue;
      if (type === 'Application' || type === 'Window') width = Math.max(width, x + w);
      if (attr(s, 'visible') === 'false') continue;
      const label = attr(s, 'label');
      const value = attr(s, 'value');
      const name = attr(s, 'name');
      const text = ['StaticText', 'TextView', 'Button', 'TextField', 'Link'].includes(type) ? (label || value) : label;
      elements.push({ type, id: name && name !== label ? name : '', text: text || '', box: [x, y, x + w, y + h] });
    }
  } else {
    const re = /<(?:node|[\w$]+(?:\.[\w$]+)+)((?:[^>"]|"[^"]*")*?)\/?>/g;
    let m;
    while ((m = re.exec(xml))) {
      const s = m[0];
      if (s.startsWith('<hierarchy')) {
        const w = Number(attr(s, 'width'));
        if (w) width = Math.max(width, w);
        continue;
      }
      const b = attr(s, 'bounds').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
      if (!b) continue;
      const box = [+b[1], +b[2], +b[3], +b[4]];
      width = Math.max(width, box[2]);
      if (attr(s, 'visible-to-user') === 'false' || attr(s, 'displayed') === 'false') continue;
      // System dialogs over the app (permission prompts, the status bar)
      // follow the phone's language, not the app's.
      if (SYSTEM_PACKAGE.test(attr(s, 'package'))) continue;
      // Flutter (and other cross-platform toolkits) put a label's words in
      // content-desc and leave text empty, so that is the visible text too.
      const text = attr(s, 'text');
      const desc = attr(s, 'content-desc');
      elements.push({ type: (attr(s, 'class') || 'node').split('.').pop(), id: attr(s, 'resource-id'), text: text || desc || '', desc, ...(!text && desc ? { fromDesc: true } : {}), box });
    }
  }
  return { platform: ios ? 'ios' : 'android', width, elements: elements.filter(e => e.box[2] > e.box[0] && e.box[3] > e.box[1]) };
}

// ------------------------------------------------------------------ rules

const RAW_KEY = /^[a-z][a-z0-9]*(?:[._][a-z0-9]+){1,}$/i;
const PLACEHOLDER = /(\{\{?\s*[\w.]+\s*\}?\}|%(\d+\$)?[sdf@]|\$\{[\w.]+\})/;
const NOT_A_KEY = /^(?:https?:|www\.)|@|^\d|\.(?:com|net|org|sa|ae|eg|io)$/i;
const BROKEN = /^(null|undefined|NaN|\[object Object\])$/;
const CUT = /(…|\.\.\.)\s*$/;
const LATIN_WORD = /[A-Za-z]{2,}/;
const WESTERN = /[0-9]/;
const EASTERN = /[٠-٩۰-۹]/;

function center(b) { return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; }

function overlap(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const area = (x) => (x[2] - x[0]) * (x[3] - x[1]);
  return (w * h) / Math.min(area(a), area(b));
}

function contains(a, b) {
  return a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];
}

function keptAsIs(text, keep) {
  const t = text.toLowerCase();
  return keep.some(k => k && t.includes(String(k).toLowerCase()));
}

// Text that a translator should have changed: Latin words with none of the
// language's own letters, ignoring brand names in keepAsIs, codes and short
// all-capital abbreviations.
// A code, not words: one capitals-and-digits token with a digit (a coupon,
// order or product code).
const CODE = /^(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}$/;
// A count badge: a short number sitting on its icon or label.
const BADGE = /^\d{1,3}\+?$/;

function looksUntranslated(text, script, keep) {
  if (!script || !LATIN_WORD.test(text) || script.test(text) || keptAsIs(text, keep) || CODE.test(text.trim())) return false;
  if (NOT_A_KEY.test(text)) return false;
  const words = text.match(/[A-Za-z]+/g) || [];
  return words.some(w => w.length > 4 || (w.length > 1 && w !== w.toUpperCase()));
}

// { locale, rtl, base?, findings: [{ rule, level, text, id, detail }], mirroring? }
function check({ xml, locale, baseXml, keepAsIs = [], screen = '' }) {
  const tree = parseTree(xml);
  const rtl = isRtl(locale);
  const script = scriptOf(locale);
  const findings = [];
  // One finding per rule and text: a Flutter label also shows up merged into
  // its parent's label, and the same words must not be reported twice.
  const seenFinding = new Set();
  const add = (rule, level, e, detail, line) => {
    const text = line || (e && (e.text || e.desc)) || '';
    const key = `${rule}|${text}|${detail}`;
    if (seenFinding.has(key)) return;
    seenFinding.add(key);
    findings.push({ rule, level, text, id: (e && e.id) || '', detail });
  };
  const texts = tree.elements.filter(e => e.text && e.text.trim());

  for (const e of texts) {
    // A merged label holds one line per child: each line is judged alone.
    for (const t of e.text.split(/\n+/).map(x => x.trim()).filter(Boolean)) {
      if (BROKEN.test(t)) add('broken-text', 'fail', e, 'the screen shows a programming value instead of text', t);
      else if (PLACEHOLDER.test(t)) add('placeholder', 'fail', e, 'a placeholder was not filled in', t);
      else if (RAW_KEY.test(t) && !NOT_A_KEY.test(t) && !keptAsIs(t, keepAsIs)) add('raw-key', 'fail', e, 'looks like a translation key, not text', t);
      else if (looksUntranslated(t, script, keepAsIs)) add('untranslated', 'warn', e, `no ${lang(locale)} letters in this text`, t);
      if (CUT.test(t)) add('cut-off', 'warn', e, 'the text ends in an ellipsis: check it is not cut off', t);
    }
  }

  // Text on text: two labels whose boxes overlap, where neither holds the other.
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i].box; const b = texts[j].box;
      if (contains(a, b) || contains(b, a)) continue;
      if (BADGE.test(texts[i].text.trim()) || BADGE.test(texts[j].text.trim())) continue;
      if (overlap(a, b) > 0.3) add('overlap', 'warn', texts[i], `overlaps "${texts[j].text.slice(0, 60)}"`);
    }
  }

  const allText = texts.map(e => e.text).join(' ');
  if (WESTERN.test(allText) && EASTERN.test(allText)) add('mixed-digits', 'info', null, 'the screen mixes 0-9 and Arabic-Indic digits');

  const result = { screen, locale, rtl, platform: tree.platform, width: tree.width, elements: tree.elements.length, texts: texts.length, findings };

  if (baseXml) {
    const base = parseTree(baseXml);
    const W = tree.width || base.width;
    const byId = new Map();
    for (const e of base.elements) if (e.id && !byId.has(e.id)) byId.set(e.id, e);
    const sameText = [];
    const pairs = [];
    const seen = new Set();
    for (const e of tree.elements) {
      if (!e.id || seen.has(e.id) || !byId.has(e.id)) continue;
      seen.add(e.id);
      const b = byId.get(e.id);
      pairs.push([b, e]);
      const t = (e.text || '').trim();
      if (t && t === (b.text || '').trim() && LATIN_WORD.test(t) && t.length > 3 && !keptAsIs(t, keepAsIs) && !NOT_A_KEY.test(t)) sameText.push(e);
    }
    for (const e of sameText) {
      if (!findings.some(f => f.rule === 'untranslated' && f.id === e.id)) add('untranslated', 'warn', e, 'same text as in the main language');
    }
    if (rtl && W) {
      // Only elements off the middle and narrower than the screen can show a flip.
      const sided = pairs.filter(([b]) => {
        const cx = center(b.box)[0] / W;
        return Math.abs(cx - 0.5) > 0.12 && (b.box[2] - b.box[0]) < 0.8 * W;
      });
      const stuck = [];
      let flipped = 0;
      for (const [b, e] of sided) {
        const bx = center(b.box)[0]; const ex = center(e.box)[0];
        if (Math.abs(ex - (W - bx)) <= 0.1 * W) flipped += 1;
        else if (Math.abs(ex - bx) <= 0.05 * W) stuck.push(e);
      }
      for (const e of stuck) add('not-mirrored', 'fail', e, 'on the same side as in the main language; a right-to-left screen should mirror it');
      result.mirroring = { compared: sided.length, mirrored: flipped, notMirrored: stuck.length };
    }
    result.base = { platform: base.platform, elements: base.elements.length };
  } else if (rtl && tree.width) {
    // Without the main-language screen: a back button belongs on the right.
    for (const e of tree.elements) {
      const name = `${e.id} ${e.desc || ''} ${e.text}`;
      if (/(^|[^a-z])(back|navigate up|nav_back)([^a-z]|$)|رجوع|عودة/i.test(name) && center(e.box)[0] < 0.3 * tree.width) {
        add('not-mirrored', 'warn', e, 'the back button is on the left in a right-to-left language');
      }
    }
  }
  return result;
}

function format(r) {
  const out = [`${r.screen || 'screen'} in ${r.locale}${r.rtl ? ' (right to left)' : ''}: ${r.texts} text element(s)`];
  if (r.mirroring) out.push(`  mirroring: ${r.mirroring.mirrored} of ${r.mirroring.compared} side elements moved to the other side, ${r.mirroring.notMirrored} stayed`);
  if (!r.findings.length) out.push('  nothing to look at');
  for (const f of r.findings) out.push(`  ${f.level.toUpperCase()} ${f.rule}: ${f.text ? `"${f.text.slice(0, 80)}" ` : ''}${f.id ? `[${f.id}] ` : ''}${f.detail}`);
  return out.join('\n');
}

function readXml(file) {
  if (!fs.existsSync(file)) throw new Error(`tree not found: ${file}`);
  const xml = fs.readFileSync(file, 'utf8');
  if (!/<(hierarchy|XCUIElementType|node)/.test(xml)) {
    throw new Error(`${path.basename(file)} is not an Appium page source: use the .xml that dump-tree.js --save writes next to the .txt`);
  }
  return xml;
}

module.exports = { check, format, parseTree, languagesOf, isRtl, scriptOf, readXml, RTL };
