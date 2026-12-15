'use strict';

// Optional security scan of the UAT build files with MobSF (Mobile Security
// Framework), grouped by OWASP Mobile Top 10 category.
//
// MobSF runs on the tester's own computer or a team server (for example the
// opensecurity/mobile-security-framework-mobsf docker image). The build file
// goes only to that server. The API key comes from the MOBSF_API_KEY
// environment variable and is never written to disk or printed.
//
// The scan is script-built: upload, scan, then read MobSF's JSON report and
// scorecard. No agent tokens are spent on it. Findings are MobSF's own: the
// scorecard (high, warning, info) gives the list, and each finding keeps the
// OWASP label MobSF gave it. MobSF labels code findings with the 2016 OWASP
// Mobile Top 10, so qc-check uses that list. A few sections MobSF leaves
// unlabelled are mapped by section, and marked as mapped.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const DEFAULT_SERVER = 'http://127.0.0.1:8000';

const OWASP_2016 = {
  M1: 'Improper Platform Usage',
  M2: 'Insecure Data Storage',
  M3: 'Insecure Communication',
  M4: 'Insecure Authentication',
  M5: 'Insufficient Cryptography',
  M6: 'Insecure Authorization',
  M7: 'Client Code Quality',
  M8: 'Code Tampering',
  M9: 'Reverse Engineering',
  M10: 'Extraneous Functionality',
};

// Sections MobSF does not label, mapped by what the section checks.
const SECTION_OWASP = { manifest: 'M1', permissions: 'M1', network: 'M3' };

const NOT_MAPPED = 'Not mapped to OWASP by MobSF';

const ACCEPTS = {
  android: ['.apk', '.aab', '.xapk', '.apks'],
  ios: ['.ipa'],
};

// ------------------------------------------------------------------ http

// A small request helper on node's http module, so a long scan is not cut
// off by fetch's five-minute header timeout.
function defaultRequest({ method, url, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs || 60 * 60 * 1000, () => req.destroy(new Error(`no answer from MobSF after ${Math.round((timeoutMs || 3600000) / 60000)} minutes`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function multipart(field, filename, data) {
  const boundary = `----qccheck${crypto.randomBytes(12).toString('hex')}`;
  const safe = String(filename).replace(/["\r\n]/g, '_');
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safe}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([head, data, tail]), type: `multipart/form-data; boundary=${boundary}` };
}

function client({ server, apiKey, request = defaultRequest, timeoutMs }) {
  const base = server.replace(/\/+$/, '');
  async function call(endpoint, { form, file, binary } = {}) {
    const headers = { Authorization: apiKey };
    let body = null;
    if (file) {
      const mp = multipart('file', file.name, file.data);
      body = mp.body;
      headers['Content-Type'] = mp.type;
    } else {
      body = Buffer.from(new URLSearchParams(form || {}).toString());
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    headers['Content-Length'] = String(body.length);
    let res;
    try {
      res = await request({ method: 'POST', url: `${base}${endpoint}`, headers, body, timeoutMs });
    } catch (err) {
      throw new Error(`could not reach MobSF at ${originOf(server)}: ${err.message}`);
    }
    if (res.status === 401 || res.status === 403) throw new Error('MobSF refused the API key: check MOBSF_API_KEY');
    if (binary) {
      if (res.status !== 200) throw new Error(`MobSF ${endpoint} answered ${res.status}`);
      return res.body;
    }
    let json;
    try { json = JSON.parse(res.body.toString('utf8')); } catch (_) {
      throw new Error(`MobSF ${endpoint} answered ${res.status} without JSON`);
    }
    if (res.status !== 200 || (json && json.error)) {
      throw new Error(`MobSF ${endpoint} answered ${res.status}: ${String((json && json.error) || 'error').slice(0, 200)}`);
    }
    return json;
  }
  return { call };
}

// ------------------------------------------------------------------ parse

function originOf(server) {
  try { return new URL(server).origin; } catch (_) { return String(server); }
}

function clean(s, max = 300) {
  const t = String(s == null ? '' : s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function norm(s) {
  return clean(s, 10000).toLowerCase();
}

// "M3: Insecure Communication", "m3" or "" -> { code, label } or null
function owaspOf(raw) {
  const s = String(raw || '').trim();
  const m = /^m(10|[1-9])\b\s*[:\-]?\s*(.*)$/i.exec(s);
  if (!m) return null;
  const code = `M${m[1]}`;
  return { code, label: `${code}: ${m[2] ? m[2].trim() : OWASP_2016[code]}` };
}

// Every object in the report that carries an owasp-mobile label, keyed by its
// description, so a scorecard item can find its label, MASVS and CWE.
function labelIndex(report) {
  const index = new Map();
  const seen = new Set();
  (function walk(node, depth) {
    if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
    seen.add(node);
    if (!Array.isArray(node) && Object.prototype.hasOwnProperty.call(node, 'owasp-mobile')) {
      const meta = {
        owasp: owaspOf(node['owasp-mobile']),
        masvs: clean(node.masvs, 60),
        cwe: clean(node.cwe, 120),
      };
      for (const key of [node.description, node.detailed_desc, node.title, node.name]) {
        if (key) index.set(norm(key), meta);
      }
      return;
    }
    for (const v of Array.isArray(node) ? node : Object.values(node)) walk(v, depth + 1);
  })(report, 0);
  return index;
}

function lookup(index, item) {
  const t = norm(item.title);
  const d = norm(item.description);
  if (index.has(t)) return index.get(t);
  for (const [k, v] of index) {
    if (k && (k === d || (d && d.startsWith(k)) || (t && k.startsWith(t)))) return v;
  }
  return null;
}

const SEVERITY = { high: 'high', warning: 'warning', info: 'info' };

// MobSF report_json (+ its scorecard) -> { app, score, counts, findings }
function parseReport(report, scorecard) {
  const card = scorecard || (report && report.appsec) || {};
  const index = labelIndex(report || {});
  const findings = [];
  const seen = new Set();
  for (const sev of Object.keys(SEVERITY)) {
    for (const item of card[sev] || []) {
      const title = clean(item.title, 200);
      const section = String(item.section || '').toLowerCase();
      const key = `${section}|${norm(title)}`;
      if (!title || seen.has(key)) continue;
      seen.add(key);
      const meta = lookup(index, item);
      let owasp = meta && meta.owasp;
      let mapped = false;
      if (!owasp && SECTION_OWASP[section]) {
        owasp = owaspOf(SECTION_OWASP[section]);
        mapped = true;
      }
      findings.push({
        severity: SEVERITY[sev],
        title,
        section: section || 'other',
        owasp: owasp ? owasp.code : null,
        owaspLabel: owasp ? owasp.label : NOT_MAPPED,
        mapped,
        masvs: (meta && meta.masvs) || '',
        cwe: (meta && meta.cwe) || '',
        // A secrets finding lists the secrets in its description: keep it out.
        description: section === 'secrets' ? 'Strings that look like keys or passwords were found. Open the MobSF report to see them.' : clean(item.description),
      });
    }
  }
  const r = report || {};
  const counts = { high: 0, warning: 0, info: 0, secure: (card.secure || []).length };
  for (const f of findings) counts[f.severity] += 1;
  const score = Number.isFinite(Number(card.security_score)) && card.security_score !== '' ? Number(card.security_score) : null;
  return {
    app: {
      name: clean(r.app_name || card.app_name, 120),
      id: clean(r.package_name || r.bundle_id, 160),
      version: clean(r.version_name || r.app_version || card.version_name, 60),
      build: clean(r.version_code || r.build, 60),
    },
    score,
    counts,
    findings,
  };
}

// Findings of one or more results, grouped by OWASP label, high first.
function byOwasp(results) {
  const groups = {};
  for (const r of results || []) {
    for (const f of r.findings || []) {
      if (f.severity === 'info') continue;
      (groups[f.owaspLabel] = groups[f.owaspLabel] || []).push({ ...f, platform: r.platform });
    }
  }
  const rank = (label) => {
    const m = /^M(\d+)/.exec(label);
    return m ? Number(m[1]) : 99;
  };
  const sev = { high: 0, warning: 1 };
  return Object.keys(groups).sort((a, b) => rank(a) - rank(b)).map(label => ({
    label,
    findings: groups[label].sort((a, b) => sev[a.severity] - sev[b.severity]),
  }));
}

// ------------------------------------------------------------------ scan

function resolveServer({ flag, uat, env }) {
  const s = flag || (uat && uat.security && uat.security.mobsfUrl) || (env || process.env).MOBSF_URL || DEFAULT_SERVER;
  let u;
  try { u = new URL(s); } catch (_) { throw new Error(`MobSF address "${s}" is not a web address`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`MobSF address must be a web address (http or https), not ${u.protocol}`);
  if (u.username || u.password) throw new Error('put the MobSF API key in MOBSF_API_KEY, not in the address');
  return s;
}

function checkFile(platform, file) {
  if (!fs.existsSync(file)) throw new Error(`${platform} build file not found: ${file}`);
  if (fs.statSync(file).isDirectory()) throw new Error(`${file} is a folder. MobSF needs the ${platform === 'ios' ? '.ipa' : '.apk'} file`);
  const ext = path.extname(file).toLowerCase();
  if (!ACCEPTS[platform].includes(ext)) {
    throw new Error(`MobSF scans ${ACCEPTS[platform].join(', ')} for ${platform}, not ${ext || 'a file without an extension'}${platform === 'ios' && ext === '.app' ? ' (a simulator .app has no App Store build to scan: use the .ipa)' : ''}`);
  }
}

// files: { android, ios } paths. outDir: where security/ evidence is written.
// Returns { checkedAt, server, results: [...], errors: [...] }.
async function scan({ files, server, apiKey, outDir, rel = (p) => p, request, timeoutMs, log = () => {} }) {
  if (!apiKey) throw new Error('set MOBSF_API_KEY to your MobSF API key (shown on the API docs page of your MobSF)');
  const platforms = Object.keys(ACCEPTS).filter(p => files && files[p]);
  if (!platforms.length) throw new Error('security needs --android <file.apk> and/or --ios <file.ipa>');
  for (const p of platforms) checkFile(p, files[p]);
  const api = client({ server, apiKey, request, timeoutMs });
  const dir = path.join(outDir, 'security');
  fs.mkdirSync(dir, { recursive: true });
  const summary = { checkedAt: new Date().toISOString(), server: originOf(server), tool: 'MobSF', owaspList: 'OWASP Mobile Top 10 2016, as MobSF labels its findings', results: [], errors: [] };

  for (const platform of platforms) {
    const file = files[platform];
    try {
      const data = fs.readFileSync(file);
      const sha256 = crypto.createHash('sha256').update(data).digest('hex');
      log(`${platform}: uploading ${path.basename(file)} to MobSF at ${originOf(server)}`);
      const up = await api.call('/api/v1/upload', { file: { name: path.basename(file), data } });
      if (!up.hash) throw new Error('MobSF upload gave no hash');
      log(`${platform}: scanning (large apps can take several minutes)`);
      await api.call('/api/v1/scan', { form: { hash: up.hash } });
      const report = await api.call('/api/v1/report_json', { form: { hash: up.hash } });
      let card = null;
      try { card = await api.call('/api/v1/scorecard', { form: { hash: up.hash } }); } catch (_) { card = report.appsec || null; }
      const jsonFile = path.join(dir, `${platform}-mobsf.json`);
      fs.writeFileSync(jsonFile, `${JSON.stringify(report, null, 2)}\n`);
      const evidence = [rel(jsonFile)];
      try {
        const pdf = await api.call('/api/v1/download_pdf', { form: { hash: up.hash }, binary: true });
        if (pdf.slice(0, 4).toString() === '%PDF') {
          const pdfFile = path.join(dir, `${platform}-mobsf.pdf`);
          fs.writeFileSync(pdfFile, pdf);
          evidence.push(rel(pdfFile));
        }
      } catch (_) { /* the PDF is a bonus: MobSF may lack its PDF tools */ }
      const parsed = parseReport(report, card);
      summary.results.push({ platform, file: path.basename(file), sha256, mobsfHash: up.hash, ...parsed, evidence });
      log(`${platform}: score ${parsed.score == null ? '?' : parsed.score}/100, ${parsed.counts.high} high, ${parsed.counts.warning} warning`);
    } catch (err) {
      summary.errors.push({ platform, file: path.basename(file), error: err.message });
      log(`${platform}: FAILED: ${err.message}`);
    }
  }
  fs.writeFileSync(path.join(dir, 'security.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

function format(summary) {
  const out = [`Security scan (MobSF at ${summary.server}, ${summary.checkedAt})`];
  for (const r of summary.results) {
    const app = [r.app.name, r.app.version && `version ${r.app.version}`, r.app.build && `build ${r.app.build}`].filter(Boolean).join(', ');
    out.push(`  ${r.platform} ${r.file}${app ? ` (${app})` : ''}: score ${r.score == null ? '?' : r.score}/100, ${r.counts.high} high, ${r.counts.warning} warning, ${r.counts.info} info`);
  }
  for (const e of summary.errors) out.push(`  FAILED ${e.platform} ${e.file}: ${e.error}`);
  for (const g of byOwasp(summary.results)) {
    out.push('', `  ${g.label} (${g.findings.length})`);
    for (const f of g.findings) out.push(`    ${f.severity.toUpperCase()} ${f.platform}: ${f.title}${f.mapped ? ' [mapped by section]' : ''}`);
  }
  return out.join('\n');
}

module.exports = { scan, parseReport, byOwasp, format, resolveServer, owaspOf, multipart, OWASP_2016, NOT_MAPPED, DEFAULT_SERVER };
