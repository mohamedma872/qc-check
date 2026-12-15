// QC - the tester form: record UAT results from a browser, with no command line
// and no AI. Served by `uat.js serve --record` on 127.0.0.1 only.
//
// Every save goes through the same uat.js commands a person or the agent would
// run (criterion, check, issue, finish, report), so the rules are identical:
// no evidence, no pass or issue. Screenshots chosen in the form are saved into
// the batch folder first (screenshots/manual-...), then named as evidence.
//
// Writes need the token printed when the server starts (it is embedded in the
// form page), a request from 127.0.0.1 or localhost, and a JSON body: another
// web site open in the same browser cannot post results.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { esc } = require('./uat-dashboard.js');

const MAX_BODY = 40 * 1024 * 1024;
const FILE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/quicktime': '.mov' };
const ACTIONS = ['criterion', 'check', 'issue', 'finish', 'report'];
const LOCAL_HOSTS = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function newToken() {
  return crypto.randomBytes(18).toString('hex');
}

function options(list, selected) {
  return list.map(v => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(v)}</option>`).join('');
}

function renderForm(p, { token }) {
  // eslint-disable-next-line global-require
  const { CATEGORIES, CHECK_KINDS } = require('./uat.js');
  const locales = (p.languages && p.languages.locales) || [];
  const tickets = p.order.map(k => p.tickets[k]);
  const data = {
    tickets: tickets.map(t => ({
      key: t.key, title: t.title || '', verdict: t.verdict || '',
      criteria: t.criteria.map(c => ({ id: c.id, text: c.text })),
      checks: t.checks.map(c => ({ id: c.id, status: c.status, criterion: c.criterion, locale: c.locale || '' })),
    })),
  };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Record UAT results: ${esc(p.batch)}</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --text:#1b1f24; --muted:#5b6470; --line:#dfe3e8; --ok:#1a7f37; --bad:#c0392b; --warn:#b26a00; --run:#2563eb; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1216; --card:#171b21; --text:#e6e9ee; --muted:#9aa4b2; --line:#2a3039; --ok:#4cc26a; --bad:#ff6b5e; --warn:#f0a63a; --run:#6aa0ff; } }
  * { box-sizing:border-box; }
  body { margin:0; font:15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  main { max-width:860px; margin:0 auto; padding:16px; }
  h1 { font-size:20px; margin:4px 0 2px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; margin:14px 0; }
  .card h2 { font-size:16px; margin:0 0 10px; }
  label { display:block; font-size:13px; color:var(--muted); margin:10px 0 4px; }
  input[type=text], textarea, select { width:100%; font:inherit; padding:8px 10px; border:1px solid var(--line); border-radius:6px; background:var(--bg); color:var(--text); }
  textarea { min-height:64px; }
  .row { display:grid; grid-template-columns:repeat(auto-fit, minmax(180px,1fr)); gap:0 12px; }
  .status { display:flex; gap:8px; flex-wrap:wrap; }
  .status label { display:flex; gap:6px; align-items:center; margin:0; padding:8px 14px; border:1px solid var(--line); border-radius:8px; color:var(--text); font-size:15px; cursor:pointer; }
  button { font:inherit; padding:9px 18px; border-radius:8px; border:0; background:var(--run); color:#fff; margin-top:12px; cursor:pointer; }
  button.secondary { background:var(--line); color:var(--text); }
  .meta { color:var(--muted); font-size:13px; }
  .result { white-space:pre-wrap; font:13px/1.45 ui-monospace, Menlo, monospace; margin-top:10px; }
  .result.ok { color:var(--ok); } .result.bad { color:var(--bad); }
  ul.crit { margin:6px 0 0; padding-left:18px; }
  ul.crit li span { font-size:12px; font-weight:600; margin-left:6px; }
  .pass { color:var(--ok); } .fail { color:var(--bad); } .blocked, .none { color:var(--warn); }
  a { color:var(--run); }
</style>
</head>
<body><main>
  <p class="meta"><a href="/">Back to the dashboard</a></p>
  <h1>Record UAT results</h1>
  <p class="meta">Batch ${esc(p.batch)}, environment ${esc(p.env || '?')}. Each save is checked like the command line: a pass or an issue needs a screenshot or recording. Nothing is sent to Jira from here.</p>

  <section class="card">
    <label for="ticket">Ticket</label>
    <select id="ticket">${tickets.map(t => `<option value="${esc(t.key)}">${esc(t.key)}${t.title ? ` - ${esc(t.title)}` : ''}</option>`).join('')}</select>
    <div id="criteria"></div>
  </section>

  <section class="card">
    <h2>1. Add an acceptance criterion</h2>
    <p class="meta">Take it from the ticket, its parent story, the BRD or the design. Never from the code.</p>
    <form data-action="criterion">
      <div class="row">
        <div><label>ID</label><input type="text" name="id" placeholder="AC1" required></div>
        <div><label>Where it comes from</label><select name="source">${options(['story', 'parent', 'field', 'brd', 'figma', 'comment'], 'story')}</select></div>
      </div>
      <label>What must be true</label><textarea name="text" required></textarea>
      <button>Save criterion</button><div class="result"></div>
    </form>
  </section>

  <section class="card">
    <h2>2. Record a check</h2>
    <form data-action="check">
      <div class="row">
        <div><label>Criterion</label><select name="criterion"><option value="">(none: a journey, funnel or other check)</option></select></div>
        <div><label>Kind</label><select name="kind">${options(CHECK_KINDS, 'criterion')}</select></div>
        ${locales.length > 1 ? `<div><label>App language</label><select name="locale">${options(locales, locales[0])}</select></div>` : ''}
      </div>
      <label>What you checked</label><input type="text" name="title" required placeholder="Added two items, badge shows 2">
      <label>Result</label>
      <div class="status">
        <label><input type="radio" name="status" value="pass" required> Pass</label>
        <label><input type="radio" name="status" value="fail"> Fail</label>
        <label><input type="radio" name="status" value="blocked"> Blocked</label>
      </div>
      <label>Screenshots or recording (needed for pass and fail)</label><input type="file" name="files" multiple accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime">
      <label>Note (needed when blocked: what stopped you)</label><textarea name="note"></textarea>
      <button>Save check</button><div class="result"></div>
    </form>
  </section>

  <section class="card">
    <h2>3. Log an issue</h2>
    <form data-action="issue">
      <label>Title</label><input type="text" name="title" required>
      <div class="row">
        <div><label>Category</label><select name="category">${Object.entries(CATEGORIES).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('')}</select></div>
        <div><label>Severity</label><select name="severity">${options(['critical', 'major', 'minor'], 'major')}</select></div>
        <div><label>Found by check</label><select name="check"><option value="">(none)</option></select></div>
      </div>
      <label>Expected</label><textarea name="expected"></textarea>
      <label>Actual</label><textarea name="actual"></textarea>
      <label>Steps</label><textarea name="steps"></textarea>
      <label>Screenshots or recording (needed)</label><input type="file" name="files" multiple required accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime">
      <button>Save issue</button><div class="result"></div>
    </form>
  </section>

  <section class="card">
    <h2>4. Finish</h2>
    <p class="meta">Finishing works out the ticket's verdict from what is recorded. You can record more and finish again.</p>
    <form data-action="finish"><button>Finish this ticket</button><div class="result"></div></form>
    <form data-action="report"><button class="secondary">Write the batch report</button><div class="result"></div></form>
  </section>
</main>
<script>
const TOKEN = ${JSON.stringify(token)};
const DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')};
const $ = s => document.querySelector(s);
const ticket = () => DATA.tickets.find(t => t.key === $('#ticket').value) || DATA.tickets[0];
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function refresh() {
  const t = ticket();
  if (!t) return;
  const list = t.criteria.map(c => {
    const runs = t.checks.filter(x => x.criterion === c.id);
    const st = runs.length ? runs[runs.length - 1].status : 'none';
    return '<li>' + esc(c.id) + ': ' + esc(c.text) + '<span class="' + st + '">' + (st === 'none' ? 'no check yet' : st) + '</span></li>';
  }).join('');
  $('#criteria').innerHTML = (t.verdict ? '<p class="meta">Verdict so far: <strong>' + esc(t.verdict) + '</strong></p>' : '') +
    (list ? '<ul class="crit">' + list + '</ul>' : '<p class="meta">No criteria yet. Add them below, or read them from Jira with uat.js criteria.</p>');
  const crit = document.querySelector('form[data-action=check] select[name=criterion]');
  crit.innerHTML = '<option value="">(none: a journey, funnel or other check)</option>' + t.criteria.map(c => '<option value="' + esc(c.id) + '">' + esc(c.id) + ': ' + esc(c.text.slice(0, 70)) + '</option>').join('');
  const chk = document.querySelector('form[data-action=issue] select[name=check]');
  chk.innerHTML = '<option value="">(none)</option>' + t.checks.map(c => '<option value="' + esc(c.id) + '">' + esc(c.id) + ' (' + esc(c.status) + ')</option>').join('');
}
function read(file) {
  return new Promise((ok, bad) => {
    const r = new FileReader();
    r.onload = () => ok({ name: file.name, type: file.type, data: String(r.result).split(',')[1] || '' });
    r.onerror = () => bad(r.error);
    r.readAsDataURL(file);
  });
}
for (const form of document.querySelectorAll('form[data-action]')) {
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const out = form.querySelector('.result');
    const button = form.querySelector('button');
    button.disabled = true;
    out.className = 'result'; out.textContent = 'Saving...';
    try {
      const body = { ticket: ticket().key };
      for (const el of form.elements) {
        if (!el.name || el.type === 'file' || (el.type === 'radio' && !el.checked)) continue;
        body[el.name] = el.value;
      }
      const picker = form.querySelector('input[type=file]');
      body.files = picker ? await Promise.all([...picker.files].map(read)) : [];
      const res = await fetch('/api/' + form.dataset.action, { method: 'POST', headers: { 'content-type': 'application/json', 'x-qc-token': TOKEN }, body: JSON.stringify(body) });
      const j = await res.json();
      out.className = 'result ' + (j.ok ? 'ok' : 'bad');
      out.textContent = j.output || (j.ok ? 'Saved' : 'Not saved');
      if (j.ok && j.ticket) {
        const i = DATA.tickets.findIndex(t => t.key === j.ticket.key);
        if (i >= 0) DATA.tickets[i] = j.ticket;
        if (form.dataset.action !== 'finish' && form.dataset.action !== 'report') form.reset();
        refresh();
      }
    } catch (e) {
      out.className = 'result bad'; out.textContent = String(e);
    } finally { button.disabled = false; }
  });
}
$('#ticket').addEventListener('change', refresh);
refresh();
</script>
</body>
</html>
`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large: keep screenshots under 40 MB per save')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

// Saves the chosen files into the batch and returns their batch-relative paths.
function saveFiles(dir, key, files) {
  const list = Array.isArray(files) ? files : [];
  const folder = path.join(dir, 'screenshots');
  fs.mkdirSync(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  return list.map((f, i) => {
    const ext = FILE_TYPES[f && f.type];
    if (!ext) throw new Error(`only PNG, JPEG, WebP, MP4 or MOV files can be evidence, not ${(f && f.type) || 'this file'}`);
    const data = Buffer.from(String(f.data || ''), 'base64');
    if (!data.length) throw new Error(`the file ${str(f.name) || i + 1} is empty`);
    const name = `manual-${key.replace(/[^A-Za-z0-9-]/g, '')}-${stamp}-${crypto.randomBytes(3).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(folder, name), data, { flag: 'wx' });
    return `screenshots/${name}`;
  });
}

// The uat.js arguments for one form save. Values are passed as separate argv
// entries to a child process (no shell), so nothing in them is interpreted.
function argvFor(action, body, evidence, p) {
  const key = str(body.ticket);
  if (!p.tickets[key]) throw new Error(`unknown ticket ${key || '(none)'}`);
  const t = p.tickets[key];
  const flag = (name, value) => (str(value) ? [`--${name}=${str(value)}`] : []);
  switch (action) {
    case 'criterion':
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(str(body.id))) throw new Error('the criterion ID takes letters, digits, dots and dashes, like AC1');
      return ['criterion', key, str(body.id), ...flag('text', body.text), ...flag('source', body.source)];
    case 'check': {
      if (!['pass', 'fail', 'blocked'].includes(str(body.status))) throw new Error('choose Pass, Fail or Blocked');
      let n = t.checks.length + 1;
      while (t.checks.some(c => c.id === `C${n}`)) n += 1;
      return ['check', key, `C${n}`, str(body.status), ...flag('kind', body.kind), ...flag('title', body.title),
        ...flag('criterion', body.criterion), ...flag('locale', body.locale), ...flag('note', body.note),
        ...(evidence.length ? [`--evidence=${evidence.join(',')}`] : [])];
    }
    case 'issue':
      return ['issue', key, ...flag('title', body.title), ...flag('category', body.category), ...flag('severity', body.severity),
        ...flag('check', body.check), ...flag('expected', body.expected), ...flag('actual', body.actual), ...flag('steps', body.steps),
        ...(evidence.length ? [`--evidence=${evidence.join(',')}`] : [])];
    case 'finish':
      return ['finish', key];
    case 'report':
      return ['report'];
    default:
      throw new Error('unknown action');
  }
}

function ticketView(t) {
  return {
    key: t.key, title: t.title || '', verdict: t.verdict || '',
    criteria: t.criteria.map(c => ({ id: c.id, text: c.text })),
    checks: t.checks.map(c => ({ id: c.id, status: c.status, criterion: c.criterion, locale: c.locale || '' })),
  };
}

// Handles POST /api/<action>. Returns true when it answered the request.
async function handleApi(req, res, { dir, token, load }) {
  const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const action = (/^\/api\/([a-z]+)$/.exec(new URL(req.url, 'http://127.0.0.1').pathname) || [])[1];
  if (!ACTIONS.includes(action)) { reply(404, { ok: false, output: 'not found' }); return true; }
  const given = String(req.headers['x-qc-token'] || '');
  if (!LOCAL_HOSTS.test(String(req.headers.host || '')) || given.length !== token.length ||
      !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) {
    reply(403, { ok: false, output: 'refused: open the form from the address uat.js serve --record printed' });
    return true;
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) { reply(415, { ok: false, output: 'JSON only' }); return true; }
  let saved = [];
  try {
    const body = JSON.parse(await readBody(req));
    const p = load(dir);
    const key = str(body.ticket);
    saved = action === 'check' || action === 'issue' ? saveFiles(dir, key, body.files) : [];
    const argv = argvFor(action, body, saved, p);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'uat.js'), ...argv, `--dir=${dir}`], { cwd: dir, encoding: 'utf8', env: process.env });
    const output = `${String(r.stdout || '').trim()}${r.stderr ? `\n${String(r.stderr).trim()}` : ''}`.trim();
    if (r.status !== 0) {
      for (const rel of saved) fs.rmSync(path.join(dir, rel), { force: true });
      reply(400, { ok: false, output });
      return true;
    }
    const after = load(dir);
    reply(200, { ok: true, output, ticket: after.tickets[key] ? ticketView(after.tickets[key]) : null });
  } catch (err) {
    for (const rel of saved) fs.rmSync(path.join(dir, rel), { force: true });
    reply(400, { ok: false, output: `ERROR: ${err.message}` });
  }
  return true;
}

module.exports = { renderForm, handleApi, newToken, argvFor, saveFiles };
