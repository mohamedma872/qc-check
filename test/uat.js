'use strict';

// UAT acceptance mode: the batch tracker (runtime/uat.js), its prerequisites
// (runtime/uat-prereqs.js), the dashboard, the quality gate's UAT branch, the
// `uat` target, and the Jira reads and gated writes it relies on.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const UAT = path.join(ROOT, 'runtime', 'uat.js');
const TRACKER = path.join(ROOT, 'runtime', 'tracker.js');
const uat = require('../runtime/uat.js');
const prereqs = require('../runtime/uat-prereqs.js');
const dashboard = require('../runtime/uat-dashboard.js');
const gate = require('../runtime/quality-gate.js');
const { resolveTarget, uatSourcesLines } = require('../cli/prompt.js');

let passed = 0;
const pending = [];
function test(name, fn) {
  pending.push(async () => {
    try {
      await fn();
      passed += 1;
      console.log(`ok - ${name}`);
    } catch (err) {
      console.error(`not ok - ${name}\n${err.stack}`);
      process.exitCode = 1;
    }
  });
}

// A host repo with a config, and a batch folder with a little evidence.
function makeHost() {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-uat-'));
  fs.writeFileSync(path.join(host, 'qc.config.json'), JSON.stringify({
    tracker: { kind: 'jira', publish: false, rest: { enabled: true, baseUrlEnv: 'QC_T_URL', emailEnv: 'QC_T_EMAIL', tokenEnv: 'QC_T_TOKEN' } },
    devices: { android: { enabled: true } },
  }, null, 2));
  const batch = path.join(host, 'qc-reports', 'UAT-ABC-101-plus1-abc123', 'stage', 'run-1');
  for (const sub of ['screenshots', 'events', 'api']) fs.mkdirSync(path.join(batch, sub), { recursive: true });
  fs.writeFileSync(path.join(batch, 'screenshots', '001-cart.png'), 'png');
  fs.writeFileSync(path.join(batch, 'screenshots', '002-pay.png'), 'png');
  fs.writeFileSync(path.join(batch, 'events', '001-checkout.log'), 'QC_EVENT {"name":"purchase","params":{}}\n');
  fs.writeFileSync(path.join(host, 'outside.png'), 'png');
  return { host, batch };
}

function cli(host, batch, ...args) {
  const r = cp.spawnSync(process.execPath, [UAT, ...args, '--dir', batch], { cwd: host, encoding: 'utf8', env: { ...process.env, QC_ENV: 'stage' } });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function progress(batch) {
  return JSON.parse(fs.readFileSync(path.join(batch, 'progress.json'), 'utf8'));
}

test('the uat target splits, uppercases and dedupes tickets into a stable batch key', () => {
  const a = resolveTarget(['uat', 'abc-101, ABC-102', 'abc-101']);
  const b = resolveTarget(['uat', 'ABC-102,ABC-101']);
  assert.deepStrictEqual(a.tickets, ['ABC-101', 'ABC-102']);
  assert.strictEqual(a.mode, 'uat');
  assert.match(a.id, /^UAT-ABC-101-plus1-[0-9a-f]{6}$/);
  assert.strictEqual(a.id.slice(-6), b.id.slice(-6), 'the same tickets in another order share the hash');
  assert.strictEqual(resolveTarget(['uat', 'ABC-7']).id, 'UAT-ABC-7');
  assert.strictEqual(resolveTarget(['uat']).id, null);
});

test('a UAT batch needs Jira; a BRD and a design are optional sources', () => {
  assert.match(uatSourcesLines({}).join('\n'), /Jira only/);
  const both = uatSourcesLines({ brd: 'docs/BRD.pdf', figma: 'docs/design.pdf' }).join('\n');
  assert.match(both, /BRD: "docs\/BRD.pdf" \(record criteria from it with --source brd\)/);
  assert.match(both, /Design: "docs\/design.pdf" \(record criteria from it with --source figma\)/);
  assert.match(both, /the ticket wins/);
  const jira = prereqs.ITEMS.find(i => i[1] === 'jira-access');
  assert.strictEqual(jira[5], 'required', 'Jira access is required');
});

test('prerequisites: missing file blocks; the example files make it ready', () => {
  const { host } = makeHost();
  const none = prereqs.evaluate({ root: host, cfg: {}, tickets: ['ABC-101'], env: {} });
  assert.strictEqual(none.ready, false);
  assert.ok(none.missing.includes('uat-file'));
  fs.copyFileSync(path.join(ROOT, 'qc.uat.example.json'), path.join(host, 'qc.uat.json'));
  fs.copyFileSync(path.join(ROOT, 'qc.funnels.example.json'), path.join(host, 'qc.funnels.json'));
  const cfg = { tracker: { kind: 'jira', rest: { enabled: true } }, devices: { android: { enabled: true } } };
  const env = { JIRA_BASE_URL: 'x', JIRA_EMAIL: 'x', JIRA_API_TOKEN: 'x' };
  const ready = prereqs.evaluate({ root: host, cfg, tickets: ['ABC-101'], env });
  assert.deepStrictEqual(ready.missing, [], prereqs.format(ready));
  assert.strictEqual(ready.ready, true);
  for (const g of prereqs.GROUPS) assert.ok(ready.items.some(i => i.group === g), `group ${g} has items`);
  // A required item that goes missing blocks again; a "when" item does not.
  const data = JSON.parse(fs.readFileSync(path.join(host, 'qc.uat.json'), 'utf8'));
  delete data.payments.sandboxCards;
  data.accounts = {};
  fs.writeFileSync(path.join(host, 'qc.uat.json'), JSON.stringify(data));
  const again = prereqs.evaluate({ root: host, cfg, tickets: ['ABC-101'], env });
  assert.deepStrictEqual(again.missing, ['accounts']);
  assert.strictEqual(again.items.find(i => i.id === 'sandbox-cards').status, 'not set');
  // A funnels file pointer that does not exist is missing, not provided.
  data.accounts = { customer: 'uat-customer' };
  data.analytics.funnelsFile = 'nope.json';
  fs.writeFileSync(path.join(host, 'qc.uat.json'), JSON.stringify(data));
  assert.deepStrictEqual(prereqs.evaluate({ root: host, cfg, tickets: ['ABC-101'], env }).missing, ['funnels']);
});

test('init records the tickets and the setup checklist, and says when it is not ready', () => {
  const { host, batch } = makeHost();
  const r = cli(host, batch, 'init', 'ABC-101,abc-102');
  assert.strictEqual(r.status, 4, r.out);
  assert.match(r.out, /NOT READY/);
  const p = progress(batch);
  assert.deepStrictEqual(p.order, ['ABC-101', 'ABC-102']);
  assert.strictEqual(p.prereqs.ready, false);
  assert.ok(fs.existsSync(path.join(batch, 'dashboard.html')));
  cli(host, batch, 'init', 'ABC-101,ABC-102');
  assert.strictEqual(progress(batch).order.length, 2, 'init again resumes, it does not duplicate');
});

test('no evidence, no issue: issues and passing checks need files inside the batch', () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  cli(host, batch, 'criterion', 'ABC-101', 'AC1', '--text', 'Badge shows', '--source', 'parent');
  assert.match(cli(host, batch, 'issue', 'ABC-101', '--title', 'x', '--category', 'ui', '--severity', 'major').out, /No evidence, no issue/);
  assert.notStrictEqual(cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1').status, 0);
  assert.match(cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', path.join(host, 'outside.png')).out, /inside the batch folder/);
  assert.match(cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/nope.png').out, /not found/);
  assert.match(cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', '../../../../outside.png').out, /inside the batch folder/);
  assert.match(cli(host, batch, 'criterion', 'ABC-101', 'AC2', '--text', 'x', '--source', 'code').out, /never from the code/);
  assert.match(cli(host, batch, 'check', 'ABC-101', 'B1', 'blocked', '--kind', 'race').out, /--note/);
  const ok = cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/001-cart.png');
  assert.strictEqual(ok.status, 0, ok.out);
  assert.deepStrictEqual(progress(batch).tickets['ABC-101'].checks[0].evidence, ['screenshots/001-cart.png']);
});

test('verdicts: ACCEPT, REJECT and NEEDS HUMAN follow the rules', () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101,ABC-102,ABC-103,ABC-104');
  // ABC-101: every criterion passed with evidence, QA done, a minor issue only.
  cli(host, batch, 'criterion', 'ABC-101', 'AC1', '--text', 'Badge shows', '--source', 'parent');
  cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/001-cart.png');
  cli(host, batch, 'qa', 'ABC-101', 'Done');
  cli(host, batch, 'issue', 'ABC-101', '--title', 'Label wraps', '--category', 'ui', '--severity', 'minor', '--evidence', 'screenshots/001-cart.png');
  assert.match(cli(host, batch, 'finish', 'ABC-101').out, /^ACCEPT/);
  // ABC-102: a failed funnel and a major issue.
  cli(host, batch, 'criterion', 'ABC-102', 'AC1', '--text', 'Pay works', '--source', 'story');
  cli(host, batch, 'check', 'ABC-102', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/002-pay.png');
  cli(host, batch, 'check', 'ABC-102', 'F1', 'fail', '--kind', 'funnel', '--title', 'purchase funnel', '--evidence', 'events/001-checkout.log');
  cli(host, batch, 'issue', 'ABC-102', '--title', 'purchase misses value', '--category', 'funnel', '--severity', 'major', '--evidence', 'events/001-checkout.log', '--check', 'F1');
  assert.match(cli(host, batch, 'finish', 'ABC-102').out, /^REJECT/);
  // ABC-103: no criteria at all.
  assert.match(cli(host, batch, 'finish', 'ABC-103').out, /^NEEDS HUMAN[\s\S]*no acceptance criteria/);
  // ABC-104: passed, but blocked compat check, QA not done and an open need.
  cli(host, batch, 'criterion', 'ABC-104', 'AC1', '--text', 'x', '--source', 'comment');
  cli(host, batch, 'check', 'ABC-104', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/002-pay.png');
  cli(host, batch, 'check', 'ABC-104', 'K1', 'blocked', '--kind', 'compat', '--title', 'store build upgrade', '--note', 'no store build');
  cli(host, batch, 'qa', 'ABC-104', 'In', 'Progress');
  cli(host, batch, 'need', 'ABC-104', '--note', 'Provide the store build');
  const out = cli(host, batch, 'finish', 'ABC-104').out;
  assert.match(out, /^NEEDS HUMAN/);
  for (const why of [/K1 blocked/, /QA sub-task is "In Progress"/, /waiting on a person/]) assert.match(out, why);
  const c = uat.counts(progress(batch));
  assert.deepStrictEqual(c, { accepted: 1, rejected: 1, needsHuman: 2, running: 0, queued: 0 });
  assert.strictEqual(uat.overallOf(progress(batch)), 'FAIL');
});

test('the report groups issues by category and drops issues whose evidence is gone', () => {
  const { host, batch } = makeHost();
  fs.writeFileSync(path.join(batch, 'screenshots', '003-gone.png'), 'png');
  cli(host, batch, 'init', 'ABC-101');
  cli(host, batch, 'criterion', 'ABC-101', 'AC1', '--text', 'Badge | shows', '--source', 'parent');
  cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/001-cart.png');
  cli(host, batch, 'issue', 'ABC-101', '--title', 'Wrong colour', '--category', 'ui', '--severity', 'minor', '--evidence', 'screenshots/001-cart.png');
  cli(host, batch, 'issue', 'ABC-101', '--title', 'Ghost issue', '--category', 'crash', '--severity', 'critical', '--evidence', 'screenshots/003-gone.png');
  fs.rmSync(path.join(batch, 'screenshots', '003-gone.png'));
  cli(host, batch, 'qa', 'ABC-101', 'Closed');
  assert.match(cli(host, batch, 'finish', 'ABC-101').out, /^ACCEPT/, 'an issue without evidence does not reject');
  assert.strictEqual(cli(host, batch, 'report').status, 0);
  const md = fs.readFileSync(path.join(batch, 'report.md'), 'utf8');
  assert.match(md, /^## Overall: PASS$/m);
  assert.match(md, /### UI and copy \(1\)/);
  assert.doesNotMatch(md, /### Crash or freeze/);
  assert.match(md, /## Not counted[\s\S]*Ghost issue/);
  assert.match(md, /Badge \\\| shows/, 'table cells are escaped');
  const json = JSON.parse(fs.readFileSync(path.join(batch, 'report.json'), 'utf8'));
  assert.strictEqual(json.overall, 'PASS');
  assert.strictEqual(json.droppedForNoEvidence.length, 1);
  assert.ok(fs.existsSync(path.join(batch, 'jira', 'ABC-101.md')));
  // runs.js reads the verdict from the same line.
  assert.match(md.split('\n').find(l => l.startsWith('## Overall:')), /^## Overall: (PASS|FAIL|BLOCKED)$/);
});

test('the dashboard escapes text, shows what setup is missing first and holds Start while not ready', () => {
  const p = uat.emptyProgress('UAT-ABC-101', 'stage');
  p.order = ['ABC-101'];
  p.tickets['ABC-101'] = { ...uat.newTicket('ABC-101'), title: '<script>alert(1)</script>', status: 'running' };
  p.prereqs = prereqs.evaluate({ root: os.tmpdir(), cfg: {}, tickets: ['ABC-101'], env: {} });
  p.needs.push({ ticket: 'ABC-101', note: 'card "3DS" & <b>', at: '2026-01-01T00:00:00Z', resolved: false });
  const html = dashboard.render(p, {});
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('card &quot;3DS&quot; &amp; &lt;b&gt;'));
  assert.ok(html.indexOf('Before testing can start') < html.indexOf('Testing in progress'), 'setup comes before the status');
  assert.match(html, /<button type="button" disabled/);
  assert.match(html, /Needs your decision/);
  assert.doesNotMatch(html.slice(html.indexOf('<body>'), html.indexOf('id="details"')), /prereq|LOCAL_FLOW|NEEDS HUMAN|IN PROGRESS/, 'no internal words above the technical details');
  assert.match(html, /http-equiv="refresh"/);
  assert.doesNotMatch(html, /https?:\/\//, 'the page loads nothing from the network');
});

test('a problem title loses its row key, digits in the language included, and its proof is counted by kind', () => {
  const { batch } = makeHost();
  fs.mkdirSync(path.join(batch, 'recordings'), { recursive: true });
  fs.writeFileSync(path.join(batch, 'recordings', 'pay.mp4'), 'mp4');
  fs.mkdirSync(path.join(batch, 'events'), { recursive: true });
  fs.writeFileSync(path.join(batch, 'events', 'pay.log'), 'log');
  const p = uat.emptyProgress('UAT-LOCAL_FLOW-1', 'dev');
  p.order = ['LOCAL_FLOW'];
  p.tickets.LOCAL_FLOW = {
    ...uat.newTicket('LOCAL_FLOW'), status: 'done', verdict: 'REJECT',
    issues: [{ id: 'I1', category: 'functional', severity: 'major', title: 'checkout:ios:es-419: pay button does nothing',
      evidence: ['screenshots/001-cart.png', 'screenshots/002-pay.png', 'recordings/pay.mp4', 'events/pay.log'] }],
  };
  const html = dashboard.render(p, { dir: batch });
  const start = html.indexOf('id="issues"');
  const issues = html.slice(start, html.indexOf('</section>', start));
  assert.match(issues, /<strong>Pay button does nothing<\/strong>/);
  assert.doesNotMatch(issues, /checkout:ios:es-419/);
  assert.match(issues, /checkout · iOS · /);
  assert.match(issues, /2 screenshots, 1 recording, 1 file/);
});

test('the dashboard shows every screenshot and everything the report holds', () => {
  const { batch } = makeHost();
  fs.writeFileSync(path.join(batch, 'screenshots', '003-extra.png'), 'png');
  fs.writeFileSync(path.join(batch, 'report.md'), '# r');
  fs.mkdirSync(path.join(batch, 'jira'));
  fs.writeFileSync(path.join(batch, 'jira', 'ABC-101.md'), 'draft');
  const p = uat.emptyProgress('UAT-ABC-101', 'stage');
  p.status = 'done';
  p.order = ['ABC-101'];
  p.tickets['ABC-101'] = {
    ...uat.newTicket('ABC-101'), title: 'Cart badge', status: 'done', verdict: 'REJECT', reasons: ['I1 major: pay tapped twice'],
    criteria: [{ id: 'AC1', text: 'badge shows', source: 'story' }],
    checks: [{ id: 'C1', criterion: 'AC1', kind: 'criterion', title: 'badge visible', status: 'pass', note: 'on cart', evidence: ['screenshots/001-cart.png'] }],
    issues: [{ id: 'I1', category: 'race-condition', severity: 'major', title: 'pay tapped twice', evidence: ['screenshots/002-pay.png', 'screenshots/gone.png'] }],
  };
  const html = dashboard.render(p, { dir: batch });
  for (const shot of ['001-cart.png', '002-pay.png', '003-extra.png']) assert.ok(html.includes(`screenshots/${shot}`), shot);
  assert.match(html, /badge visible/);
  assert.match(html, /Extra capture/);
  assert.match(html, /File missing/);
  assert.match(html, /class="lightbox" id="shot-1"/);
  assert.match(html, /Overall: FAIL/);
  assert.match(html, /<th>Why<\/th>/);
  assert.match(html, /Not accepted/);
  assert.match(html, /1 more not counted: their screenshots are missing/);
  assert.match(html, /I1 major: pay tapped twice/);
  assert.match(html, /Draft Jira comment/);
  assert.match(html, /href="report.md"/);
  assert.match(html, /href="jira\/ABC-101.md"/);
  assert.match(html, /on cart/);
  assert.doesNotMatch(html, /https?:\/\//, 'the page loads nothing from the network');
});

test('serve shows the dashboard and evidence, and refuses paths outside the batch', async () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  const server = uat.createServer(batch);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const get = p => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, type: res.headers['content-type'] }));
    }).on('error', reject);
  });
  try {
    const home = await get('/');
    assert.strictEqual(home.status, 200);
    assert.match(home.body, /UAT-ABC-101/);
    assert.strictEqual((await get('/screenshots/001-cart.png')).status, 200);
    assert.strictEqual((await get('/../../../../outside.png')).status, 404);
    assert.strictEqual((await get('/%2e%2e/%2e%2e/%2e%2e/%2e%2e/outside.png')).status, 404);
    assert.strictEqual((await get('/progress.json')).status, 200);
    fs.writeFileSync(path.join(batch, 'secret.sh'), 'x');
    assert.strictEqual((await get('/secret.sh')).status, 404, 'only known evidence types are served');
  } finally {
    server.close();
  }
});

test('export: one HTML summary for product, a zip with everything for QA, and both from the live page', async () => {
  const { host, batch } = makeHost();
  fs.writeFileSync(path.join(batch, 'events', 'tok.log'), 'Authorization: Bearer abc.def\n');
  const p = uat.emptyProgress('UAT-ABC-101', 'stage');
  p.status = 'done';
  p.order = ['ABC-101'];
  p.tickets['ABC-101'] = {
    ...uat.newTicket('ABC-101'), title: 'Cart badge', status: 'done', verdict: 'REJECT', reasons: ['I1 major: pay tapped twice'],
    criteria: [{ id: 'AC1', text: 'badge shows', source: 'story' }],
    checks: [{ id: 'C1', criterion: 'AC1', kind: 'criterion', title: 'badge visible', status: 'pass', evidence: ['screenshots/001-cart.png'] }],
    issues: [
      { id: 'I1', category: 'functional', severity: 'major', title: 'pay tapped twice', expected: 'one order', actual: 'two orders', evidence: ['screenshots/002-pay.png', 'events/tok.log'] },
      { id: 'I2', category: 'ui', severity: 'minor', title: 'badge cut off', evidence: ['screenshots/001-cart.png'] },
      { id: 'I3', category: 'ui', severity: 'minor', title: 'cart:android:en: label wraps', evidence: ['screenshots/001-cart.png'] },
      { id: 'I4', category: 'ui', severity: 'minor', title: 'cart:ios:ar: price cut off', evidence: ['screenshots/001-cart.png'] },
    ],
  };
  fs.writeFileSync(path.join(batch, 'progress.json'), JSON.stringify(p));
  const ex = require('../runtime/uat-export.js');
  const html = ex.summary(p, batch);
  assert.match(html, /Not accepted/);
  assert.match(html, /Must fix/);
  assert.match(html, /Pay tapped twice[\s\S]*What happened[\s\S]*two orders/);
  assert.match(html, /<img src="data:image\/png;base64,/, 'the screenshot is inside the file');
  // Minor problems: one table, grouped by journey, place in its own column.
  const minor = html.slice(html.indexOf('<table class="minor">'), html.indexOf('</table>', html.indexOf('<table class="minor">')));
  assert.match(minor, /<tr class="grp"><th colspan="2">cart <span class="count">2<\/span><\/th><\/tr>\s*<tr><td>Label wraps<\/td><td class="place">Android · English<\/td><\/tr>\s*<tr><td>Price cut off<\/td><td class="place">iOS · Arabic<\/td><\/tr>/);
  assert.match(minor, /Other <span class="count">1<\/span>[\s\S]*<tr><td>Badge cut off<\/td><td class="place"><\/td><\/tr>/);
  assert.ok(minor.indexOf('>cart <') < minor.indexOf('>Other <'), 'named journeys before Other');
  assert.doesNotMatch(html, /events\/|tok\.log|Bearer|https?:\/\//, 'no logs, paths or network loads');
  const r = cli(host, batch, 'export', '--for', 'all');
  assert.strictEqual(r.status, 0, r.out);
  assert.match(r.out, /summary for product .*exports\/UAT-ABC-101-summary\.html/);
  assert.match(r.out, /QA (zip|folder)/);
  const made = r.out.match(/QA zip (.+\.zip)/);
  if (made) {
    const list = cp.spawnSync('unzip', ['-Z1', made[1]], { encoding: 'utf8' }).stdout;
    for (const f of ['index.html', 'summary.html', 'report.md', 'report.json', 'screenshots/001-cart.png', 'events/tok.log', 'README.txt']) assert.ok(list.includes(f), f);
    assert.ok(!list.includes('progress.json') && !list.includes('exports/'), 'no internal state, no earlier exports');
  }
  assert.strictEqual(cli(host, batch, 'export', '--for', 'boss').status, 1);
  const page = require('../runtime/uat-dashboard.js').render(p, { dir: batch, live: true });
  assert.match(page, /href="\/export\/summary"[^>]*>Summary for product/);
  assert.match(page, /href="\/export\/qa"[^>]*>Everything for QA/);
  assert.doesNotMatch(require('../runtime/uat-dashboard.js').render(p, { dir: batch }), /\/export\/summary/, 'the saved page has no server buttons');
  const server = uat.createServer(batch);
  await new Promise(res => server.listen(0, '127.0.0.1', res));
  const get = u => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: u }, (res) => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject);
  });
  try {
    const sum = await get('/export/summary');
    assert.strictEqual(sum.status, 200);
    assert.match(sum.headers['content-disposition'], /attachment; filename="UAT-ABC-101-summary\.html"/);
    assert.match(sum.body.toString(), /Pay tapped twice/);
    if (made) {
      const zip = await get('/export/qa');
      assert.strictEqual(zip.status, 200);
      assert.strictEqual(zip.headers['content-type'], 'application/zip');
      assert.strictEqual(zip.body.slice(0, 2).toString(), 'PK');
    }
  } finally {
    server.close();
  }
});

test('a team can set issues aside with a reason: kept on record, not counted, shown apart', () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  assert.strictEqual(cli(host, batch, 'issue', 'ABC-101', '--title', 'old account gets 401', '--category', 'backend', '--severity', 'critical', '--evidence', 'screenshots/001-cart.png').status, 0);
  assert.strictEqual(cli(host, batch, 'issue', 'ABC-101', '--title', 'badge cut off', '--category', 'ui', '--severity', 'major', '--evidence', 'screenshots/002-pay.png').status, 0);
  const why = t => uat.computeVerdict(t, { dir: batch }).reasons.join(' | ');
  assert.match(why(progress(batch).tickets['ABC-101']), /I1 critical/);
  assert.match(cli(host, batch, 'issue', 'ABC-101', '--waive', 'I1').out, /--reason/);
  assert.match(cli(host, batch, 'issue', 'ABC-101', '--waive', 'I9', '--reason', 'x').out, /no issue I9/);
  assert.strictEqual(cli(host, batch, 'issue', 'ABC-101', '--waive', 'I1', '--reason', 'the old test account, not the app').status, 0);
  const p = progress(batch);
  assert.strictEqual(p.tickets['ABC-101'].issues[0].waived.reason, 'the old test account, not the app');
  assert.doesNotMatch(why(p.tickets['ABC-101']), /I1 critical/);
  assert.match(why(p.tickets['ABC-101']), /I2 major/, 'other issues still count');
  const report = uat.buildReport(batch, p);
  assert.match(report.markdown, /## Set aside[\s\S]*I1 \(critical\): old account gets 401\. Why: the old test account, not the app/);
  assert.strictEqual(report.json.waivedIssues.length, 1);
  assert.ok(!report.json.tickets[0].issues.some(i => i.id === 'I1'));
  const page = require('../runtime/uat-dashboard.js').render(p, { dir: batch });
  const problems = page.slice(page.indexOf('id="issues"'), page.indexOf('</section>', page.indexOf('id="issues"')));
  assert.match(problems, /1 set aside by the team, not counted[\s\S]*Old account gets 401[\s\S]*Why: the old test account, not the app/);
  assert.match(problems, /Problems found <span class="pill">1<\/span>/);
  assert.match(require('../runtime/uat-export.js').summary(p, batch), /Set aside by the team[\s\S]*Old account gets 401/);
  assert.doesNotMatch(uat.jiraDraft(p, p.tickets['ABC-101']), /old account gets 401/);
  assert.strictEqual(cli(host, batch, 'issue', 'ABC-101', '--unwaive', 'I1').status, 0);
  assert.match(why(progress(batch).tickets['ABC-101']), /I1 critical/);
});

test('set-aside issues stay consistent everywhere: report, drafts, languages, tickets, empty states', () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  cli(host, batch, 'criterion', 'ABC-101', 'AC1', '--text', 'Badge shows', '--source', 'parent');
  cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/001-cart.png');
  cli(host, batch, 'issue', 'ABC-101', '--title', 'old account gets 401', '--category', 'localization', '--severity', 'critical', '--evidence', 'screenshots/001-cart.png');
  cli(host, batch, 'qa', 'ABC-101', 'Done');
  cli(host, batch, 'finish', 'ABC-101');
  cli(host, batch, 'report');
  assert.match(fs.readFileSync(path.join(batch, 'jira', 'ABC-101.md'), 'utf8'), /old account gets 401/);
  // Waiving after a report rewrites the report set, so the gate still agrees.
  assert.strictEqual(cli(host, batch, 'issue', 'ABC-101', '--waive', 'I1', '--reason', 'old account').status, 0);
  const json = JSON.parse(fs.readFileSync(path.join(batch, 'report.json'), 'utf8'));
  assert.strictEqual(json.waivedIssues.length, 1);
  assert.strictEqual(json.tickets[0].verdict, progress(batch).tickets['ABC-101'].verdict);
  assert.deepStrictEqual(gate.evaluateUat(batch), []);
  assert.doesNotMatch(fs.readFileSync(path.join(batch, 'jira', 'ABC-101.md'), 'utf8'), /old account gets 401/);
  assert.deepStrictEqual(fs.readdirSync(batch).filter(f => f.endsWith('.tmp')), [], 'no temp files left behind');
  assert.match(cli(host, batch, 'status').out, /0 issue\(s\) \(\+1 set aside\)/);
  // A stale draft is rebuilt from progress.json before anything is posted:
  // the body Jira receives leaves the waived issue out.
  fs.writeFileSync(path.join(batch, 'jira', 'ABC-101.md'), 'stale: old account gets 401\n');
  const cfgFile = path.join(host, 'qc.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.tracker.publish = true;
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const jira = mockJira(host);
  try {
    const r = cp.spawnSync(process.execPath, [UAT, 'publish', 'ABC-101', '--yes', '--dir', batch], { cwd: host, encoding: 'utf8',
      env: { ...process.env, QC_ENV: 'stage', QC_T_URL: jira.url, QC_T_EMAIL: 'qa@example.com', QC_T_TOKEN: 'uat-secret-token' } });
    const pub = `${r.stdout}${r.stderr}`;
    assert.strictEqual(r.status, 0, pub);
    assert.match(pub, /out of date and was rebuilt/);
    assert.match(pub, /comment 10001 posted on ABC-101/);
    const posted = fs.readFileSync(jira.logFile, 'utf8').split('\n').filter(l => l.startsWith('POST /rest/api/2/issue/ABC-101/comment'));
    assert.strictEqual(posted.length, 1);
    assert.match(posted[0], /QC Agent UAT result for ABC-101/);
    assert.doesNotMatch(posted[0], /old account gets 401/);
  } finally {
    jira.child.kill();
  }

  const p = progress(batch);
  const t = p.tickets['ABC-101'];
  p.languages = { locales: ['en', 'ar'], rtl: ['ar'] };
  assert.strictEqual(uat.languageCoverage(p).rows[0].issues, 0, 'a set-aside localization issue is not counted');
  const page = require('../runtime/uat-dashboard.js').render(p, { dir: batch });
  assert.match(page, /Set aside, not counted: old account/, 'ticket detail labels it');
  const problems = page.slice(page.indexOf('id="issues"'), page.indexOf('</section>', page.indexOf('id="issues"')));
  assert.match(problems, /No open problems\. The ones below were set aside/);
  assert.doesNotMatch(problems, /No problems found so far/);
  const summary = require('../runtime/uat-export.js').summary(p, batch);
  assert.match(summary, /No open problems; the ones above were set aside/);
  assert.doesNotMatch(summary, /No problems were found/);
  // Also when the batch has journey rows.
  t.flowPlan = [{ key: 'home:android:en' }];
  assert.match(require('../runtime/uat-export.js').summary(p, batch), /No open problems; the ones above were set aside/);

  // Waived on a skipped journey: the team's reason still shows.
  t.flowPlan = [{ key: 'checkout:android:en', skipped: { reason: 'later' } }];
  t.issues[0].row = 'checkout:android:en';
  const before = uat.buildReport(batch, p);
  assert.ok(fs.existsSync(path.join(batch, t.issues[0].evidence[0])), 'the waived issue still has evidence on disk');
  assert.deepStrictEqual(before.json.tickets[0].issues.map(i => i.id), [], 'not in the active list');
  const r = uat.buildReport(batch, p);
  assert.strictEqual(r.json.waivedIssues.length, 1);
  assert.strictEqual(r.json.skippedIssues.length, 0);
  assert.match(require('../runtime/uat-dashboard.js').render(p, { dir: batch }), /Why: old account/);
  assert.match(require('../runtime/uat-export.js').summary(p, batch), /Set aside by the team[\s\S]*Why: old account/);
});

test('the quality gate recomputes UAT verdicts and requires evidence', () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  cli(host, batch, 'criterion', 'ABC-101', 'AC1', '--text', 'Badge shows', '--source', 'parent');
  cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/001-cart.png');
  cli(host, batch, 'qa', 'ABC-101', 'Done');
  cli(host, batch, 'finish', 'ABC-101');
  cli(host, batch, 'report');
  assert.deepStrictEqual(gate.evaluateUat(batch), []);
  const p = progress(batch);
  p.tickets['ABC-101'].verdict = 'REJECT';
  fs.writeFileSync(path.join(batch, 'progress.json'), JSON.stringify(p));
  assert.ok(gate.evaluateUat(batch).some(e => /evidence gives ACCEPT/.test(e)));
  p.tickets['ABC-101'].verdict = 'ACCEPT';
  fs.writeFileSync(path.join(batch, 'progress.json'), JSON.stringify(p));
  fs.rmSync(path.join(batch, 'screenshots', '001-cart.png'));
  const errors = gate.evaluateUat(batch);
  assert.ok(errors.some(e => /C1 has no evidence/.test(e)), errors.join('\n'));
  // A full summary for a UAT batch is judged by its tickets, not QC phases.
  const summary = { verdict: 'PASS', ticket: 'UAT-ABC-101', environment: 'stage', runId: 'run-1', startedAt: 'x', artifacts: { screenshots: 1 } };
  const r = gate.evaluate(summary, batch);
  assert.strictEqual(r.pass, false);
  assert.ok(!r.errors.includes('missing phases') && !r.errors.includes('missing state.json'), r.errors.join('\n'));
});

// ------------------------------------------------------------ Jira over REST

function mockJira(dir) {
  const portFile = path.join(dir, 'jira-port');
  const logFile = path.join(dir, 'jira-log.txt');
  const child = cp.spawn(process.execPath, ['-e', `
    const http = require('http'); const fs = require('fs');
    const ok = 'Basic ' + Buffer.from('qa@example.com:uat-secret-token').toString('base64');
    const doc = t => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
    http.createServer((req, res) => {
      let body = ''; req.on('data', c => { body += c; });
      req.on('end', () => {
        fs.appendFileSync(${JSON.stringify(logFile)}, req.method + ' ' + req.url + ' ' + body + '\\n');
        const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(obj ? JSON.stringify(obj) : ''); };
        if (req.headers.authorization !== ok) return send(401, { errorMessages: ['bad auth'] });
        if (req.url.startsWith('/rest/api/3/issue/ABC-102?')) return send(200, { key: 'ABC-102', fields: {
          summary: 'UAT for badge', status: { name: 'To Do' }, issuetype: { name: 'Sub-task' }, description: null,
          parent: { key: 'ABC-101', fields: { summary: 'Marketplace badge' } }, issuelinks: [], subtasks: [], attachment: [] } });
        if (req.url.startsWith('/rest/api/3/issue/ABC-101?')) return send(200, { key: 'ABC-101', fields: {
          summary: 'Marketplace badge', status: { name: 'In UAT' }, description: doc('AC: the badge shows on marketplace items'),
          subtasks: [{ key: 'ABC-103', fields: { summary: 'QA', status: { name: 'Done' } } }] } });
        if (req.url.startsWith('/rest/api/3/issue/ABC-102/comment')) return send(200, { comments: [
          { author: { displayName: 'Product Owner' }, created: '2026-01-02T10:00:00.000+0000', body: doc('Also check the cart page') } ] });
        if (req.url === '/rest/api/3/issue/ABC-102/transitions' && req.method === 'GET') return send(200, { transitions: [
          { id: '31', name: 'Accept', to: { name: 'UAT Accepted' } } ] });
        if (req.url === '/rest/api/3/issue/ABC-102/transitions' && req.method === 'POST') return send(204);
        if (req.url.startsWith('/rest/api/2/issue/') && req.url.endsWith('/comment') && req.method === 'POST') return send(201, { id: '10001' });
        send(404, { errorMessages: ['nope'] });
      });
    }).listen(0, '127.0.0.1', function () { fs.writeFileSync(${JSON.stringify(portFile)}, String(this.address().port)); });
  `], { stdio: 'ignore' });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(portFile) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  assert.ok(fs.existsSync(portFile), 'mock jira did not start');
  return { child, url: `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8')}`, logFile };
}

test('tracker get --with-parent --with-comments --out, and transition gated twice', () => {
  const { host } = makeHost();
  const jira = mockJira(host);
  const env = { ...process.env, QC_T_URL: jira.url, QC_T_EMAIL: 'qa@example.com', QC_T_TOKEN: 'uat-secret-token' };
  const tr = (...a) => {
    const r = cp.spawnSync(process.execPath, [TRACKER, ...a], { cwd: host, encoding: 'utf8', env });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const all = [];
  try {
    const out = path.join(host, 'tickets', 'ABC-102.md');
    const got = tr('get', 'ABC-102', '--with-parent', '--with-comments', '--out', out);
    all.push(got.out);
    assert.strictEqual(got.status, 0, got.out);
    const md = fs.readFileSync(out, 'utf8');
    assert.match(md, /## Parent story ABC-101 - Marketplace badge/);
    assert.match(md, /the badge shows on marketplace items/);
    assert.match(md, /ABC-103 \[Done\] QA/);
    assert.match(md, /Product Owner, 2026-01-02T10:00: Also check the cart page/);
    const json = JSON.parse(tr('get', 'ABC-102', '--json', '--with-parent').out);
    assert.strictEqual(json.parent.key, 'ABC-101');

    const cfgFile = path.join(host, 'qc.config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    let r = tr('transition', 'ABC-102', '--to', 'UAT Accepted');
    all.push(r.out);
    assert.match(r.out, /SKIPPED[\s\S]*tracker.publish/);
    cfg.tracker.publish = true;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    r = tr('transition', 'ABC-102', '--to', 'UAT Accepted');
    all.push(r.out);
    assert.match(r.out, /SKIPPED[\s\S]*comment-and-transition/);
    fs.writeFileSync(path.join(host, 'qc.uat.json'), JSON.stringify({ writeBack: 'comment-and-transition' }));
    r = tr('transition', 'ABC-102', '--to', 'uat accepted');
    all.push(r.out);
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /moved to UAT Accepted/);
    assert.match(fs.readFileSync(jira.logFile, 'utf8'), /POST \/rest\/api\/3\/issue\/ABC-102\/transitions \{"transition":\{"id":"31"\}\}/);
    r = tr('transition', 'ABC-102', '--to', 'Shipped');
    assert.strictEqual(r.status, 4);
    assert.ok(!all.join('\n').includes('uat-secret-token'), 'the token reached the output');
  } finally {
    jira.child.kill();
  }
});

test('publish needs --yes and a verdict', () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  assert.match(cli(host, batch, 'publish', 'ABC-101').out, /approval first/);
  assert.match(cli(host, batch, 'publish', 'ABC-101', '--yes').out, /no verdict/);
});


// ---------------------------------------------------------------- builds

const builds = require('../runtime/uat-builds.js');
const setupCli = require('../cli/setup.js');

// A fake shell: each rule is [regex on "cmd args", result or fn(args)].
function fakeExec(rules, calls = []) {
  return (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    for (const [re, res] of rules) {
      if (re.test(line)) return typeof res === 'function' ? res(args) : { code: 0, out: '', err: '', ...res };
    }
    return { code: 1, out: '', err: `unexpected: ${line}` };
  };
}

const ADB_LIST = 'List of devices attached\nR58N123ABC     device usb:1-1 product:a52 model:Galaxy_A52 device:a52 transport_id:1\nemulator-5554  device product:sdk model:sdk_gphone64 transport_id:2\nZX1G22  unauthorized usb:1-2 transport_id:3\n';
const DUMPSYS = 'Packages:\n  Package [com.example.shop] (1a2b):\n    versionCode=210 minSdk=24 targetSdk=34\n    versionName=2.14.0\n';

test('connected phones and emulators are listed with their kind and OS', () => {
  const exec = fakeExec([[/^adb devices -l$/, { out: ADB_LIST }], [/getprop ro.build.version.release/, { out: '14\n' }]]);
  const list = builds.listDevices({ exec, platform: 'linux' });
  assert.deepStrictEqual(list.devices.map(d => [d.id, d.kind, d.state, d.name]), [
    ['R58N123ABC', 'device', 'device', 'Galaxy A52'],
    ['emulator-5554', 'emulator', 'device', 'sdk gphone64'],
    ['ZX1G22', 'device', 'unauthorized', 'ZX1G22'],
  ]);
  assert.strictEqual(list.devices[0].os, 'Android 14');
  assert.ok(list.notes.some(n => /Mac with Xcode/.test(n)));
  assert.match(builds.formatDevices(list), /R58N123ABC[\s\S]*\(ready\)[\s\S]*unauthorized/);
  const iphones = builds.parseDevicectl(JSON.stringify({ result: { devices: [
    { identifier: 'X', hardwareProperties: { udid: '00008110-AAA', reality: 'physical', platform: 'iOS' }, deviceProperties: { name: 'QA iPhone', osVersionNumber: '18.2' }, connectionProperties: { tunnelState: 'connected' } },
    { identifier: 'Y', hardwareProperties: { udid: 'SIM', reality: 'virtual', platform: 'iOS' } },
  ] } }));
  assert.deepStrictEqual(iphones.map(d => [d.id, d.kind, d.state, d.os]), [['00008110-AAA', 'device', 'device', 'iOS 18.2']]);
  const sims = builds.parseSimctl(JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [{ udid: 'S1', name: 'iPhone 16', state: 'Booted' }, { udid: 'S2', name: 'iPhone SE', state: 'Shutdown' }] } }));
  assert.deepStrictEqual(sims.map(d => [d.id, d.kind, d.os]), [['S1', 'simulator', 'iOS 18.2']]);
});

test('devices --save writes the one connected phone per platform into the config', () => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-uat-dev-'));
  const cfgFile = path.join(host, 'qc.config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ devices: { android: { enabled: true, avd: 'Pixel_8' } }, app: { defaultFlavor: 'uat' } }));
  const list = { devices: [
    { platform: 'android', id: 'R58N123ABC', name: 'Galaxy A52', kind: 'device', state: 'device' },
    { platform: 'android', id: 'emulator-5554', name: 'sdk', kind: 'emulator', state: 'device' },
    { platform: 'ios', id: '00008110-AAA', name: 'QA iPhone', kind: 'device', state: 'device' },
  ], notes: [] };
  const two = builds.chooseDevices(list, {});
  assert.ok(!two.chosen.android && two.chosen.ios);
  assert.match(two.problems[0], /2 android devices[\s\S]*--android <id>/);
  const pick = builds.chooseDevices(list, { android: 'R58N123ABC' });
  assert.deepStrictEqual(pick.problems, []);
  const saved = builds.saveDevices(cfgFile, pick.chosen);
  assert.strictEqual(saved.length, 2);
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.deepStrictEqual([cfg.devices.android.udid, cfg.devices.android.avd, cfg.devices.ios.udid, cfg.devices.ios.realDevice, cfg.devices.ios.enabled], ['R58N123ABC', '', '00008110-AAA', true, true]);
  assert.strictEqual(cfg.app.defaultFlavor, 'uat', 'the rest of the config is kept');
  assert.match(builds.chooseDevices(list, { ios: 'nope' }).problems.join(), /ios nope is not connected/);
});

test('the UAT build is checked on every connected device against qc.uat.json', () => {
  assert.deepStrictEqual(builds.expectedFrom('2.14.0 build 210 from the UAT build channel'), { version: '2.14.0', build: '210', text: '2.14.0 build 210 from the UAT build channel' });
  assert.deepStrictEqual(builds.expectedFrom('TestFlight 2.14.0 (210)').build, '210');
  assert.strictEqual(builds.expectedFrom('').version, '');
  const cfg = { app: { defaultFlavor: 'uat', flavors: { uat: { androidPackage: 'com.example.shop', iosBundleId: 'com.example.shop' } } } };
  const list = { devices: [{ platform: 'android', id: 'R58N123ABC', name: 'Galaxy A52', kind: 'device', state: 'device' }], notes: [] };
  const exec = fakeExec([[/dumpsys package com\.example\.shop/, { out: DUMPSYS }]]);
  let r = builds.checkBuilds({ cfg, uat: { builds: { android: '2.14.0 build 210' } }, list, exec });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.rows[0].installed, '2.14.0 (210)');
  assert.match(builds.formatBuilds(r), /^OK: every connected device runs the UAT build/);
  r = builds.checkBuilds({ cfg, uat: { builds: { android: '2.14.0 build 211' } }, list, exec });
  assert.ok(!r.ok);
  assert.match(r.rows[0].why, /installed build 210, expected 211/);
  r = builds.checkBuilds({ cfg, uat: { builds: { android: '2.15.0' } }, list, exec });
  assert.match(builds.formatBuilds(r), /NOT READY[\s\S]*installed 2\.14\.0, expected 2\.15\.0[\s\S]*qc\.uat\.json: 2\.15\.0/);
  r = builds.checkBuilds({ cfg, uat: {}, list, exec });
  assert.match(r.rows[0].why, /names no version/);
  r = builds.checkBuilds({ cfg, uat: { builds: { android: '2.14.0' } }, list, exec: fakeExec([[/dumpsys/, { out: 'nothing' }]]) });
  assert.match(r.rows[0].why, /not installed/);
  r = builds.checkBuilds({ cfg: { app: { defaultFlavor: 'uat', flavors: {} } }, uat: { builds: { android: '2.14.0' } }, list, exec });
  assert.match(r.rows[0].why, /set the Android package id/);
  assert.ok(!builds.checkBuilds({ cfg, uat: {}, list: { devices: [], notes: [] }, exec }).ok, 'no device is never ready');
  assert.strictEqual(r.rows[0].used, undefined, 'no device named in the config: not marked');
  const two = { devices: [...list.devices, { platform: 'android', id: 'emulator-5592', name: 'sdk gphone64', kind: 'emulator', state: 'device' }], notes: [] };
  r = builds.checkBuilds({ cfg: { ...cfg, devices: { android: { udid: 'R58N123ABC' } } }, uat: {}, list: two, exec });
  assert.deepStrictEqual(r.rows.map(x => x.used), [true, false], 'the configured device is the one used');
});

test('a journey result shows its test data, screens and problems, linked both ways', () => {
  const F = require('../runtime/uat-funnels.js');
  assert.deepStrictEqual(F.testData({ Account: 'a@example.com', Password: 'x', 'Card CVV': '100', OTP: '1234', nested: { a: 1 }, Address: ' RHOB3444 ' }),
    { Account: 'a@example.com', Address: 'RHOB3444' }, 'secrets and objects are dropped');
  assert.deepStrictEqual(F.screenPath(['Home', ' Cart ', '']), ['Home', 'Cart']);
  assert.deepStrictEqual(F.screenPath('Home > Cart'), []);
  const { batch } = makeHost();
  const sha = require('crypto').createHash('sha256').update(fs.readFileSync(path.join(batch, 'events', '001-checkout.log'))).digest('hex');
  const p = uat.emptyProgress('UAT-LOCAL_FLOW', 'dev');
  p.order = ['LOCAL_FLOW'];
  const row = {
    id: 'cart', platform: 'android', locale: 'en', key: 'cart:android:en',
    details: {
      business: { status: 'fail', note: 'Tamara amount wrong', evidence: ['screenshots/001-cart.png'] },
      ui: { status: 'pass', evidence: ['screenshots/002-pay.png'] },
      analytics: { status: 'pass', evidence: ['events/001-checkout.log'], hash: sha },
    },
    testData: { Account: 'qa@example.com', Address: 'RHOB3444' },
    path: ['Home', 'Product', 'Cart'],
    values: { cart: { sku: 'SKU1', total: 15900 } },
  };
  p.tickets.LOCAL_FLOW = { ...uat.newTicket('LOCAL_FLOW'), flowDefs: [{ id: 'cart', name: 'Product to cart' }], flowPlan: [row, { id: 'cart', platform: 'ios', locale: 'en', key: 'cart:ios:en' }],
    issues: [{ id: 'I7', category: 'functional', severity: 'major', title: 'cart:android:en: Tamara instalments too high', evidence: ['screenshots/001-cart.png'] }] };
  const html = dashboard.render(p, { dir: batch });
  const journeys = html.slice(html.indexOf('id="journeys"'), html.indexOf('id="issues"'));
  assert.match(journeys, /Test data[\s\S]*<dt>Account<\/dt><dd>qa@example\.com<\/dd>[\s\S]*<dt>Product code<\/dt><dd>SKU1<\/dd>[\s\S]*<dt>Cart total<\/dt><dd>159\.00<\/dd>/);
  assert.match(journeys, /Screens<\/span> Home <span class="arrow">→<\/span> Product/);
  assert.match(journeys, /<a href="#issue-LOCAL_FLOW-I7"><span class="sev major">Must fix<\/span> Tamara instalments too high<\/a>/);
  const problems = html.slice(html.indexOf('id="issues"'));
  assert.match(problems, /<details class="prow major" id="issue-LOCAL_FLOW-I7">/);
  assert.match(problems, /Found in <a href="#row-LOCAL_FLOW-cart-android-en">Product to cart · Android · English<\/a>/);
  assert.match(problems, /<dt>Test data<\/dt><dd><dl class="tdata">[\s\S]*RHOB3444/);
  assert.match(html, /<script>[\s\S]*openTo\(location\.hash\)/, 'links open the closed sections');
  // The top answers "can we release?", counts checks in one bar and bugs by what they mean for the release.
  assert.match(html, /Can we release\?<\/div>\s*<h2>Not yet\. Testing is 50% done\.<\/h2>/);
  assert.match(html, /So far 0 bugs block the release and 1 bug must be fixed\. 1 of 2 checks still have to run/);
  assert.match(html, /<strong>1 of 2 checks done<\/strong>/);
  assert.match(html, /<h2>1 bug found<\/h2>/);
  assert.match(html, /<a class="bugcard major has" href="#issues"><b>1<\/b><span>Must fix<\/span>/);
  assert.match(html, /Fix first[\s\S]*<a href="#issue-LOCAL_FLOW-I7"><strong>Tamara instalments too high<\/strong><\/a>/);
  // The journey map: one square per check, the bugs on it, opening the check in the side panel.
  assert.match(journeys, /<a class="cell fail major" href="#row-LOCAL_FLOW-cart-android-en"[^>]*>Must fix · 1<\/a>/);
  assert.match(journeys, /<a class="cell none" href="#row-LOCAL_FLOW-cart-ios-en"[^>]*>–<\/a>/);
  assert.match(journeys, /<section class="place cellpanel fail" id="row-LOCAL_FLOW-cart-android-en">/);
  assert.match(journeys, /<tr class="hb">/, 'the row is found by the With bugs filter');
  const sum = require('../runtime/uat-export.js').summary(p, batch);
  assert.match(sum, /<dt>Test data<\/dt><dd>Account: qa@example\.com · Address: RHOB3444 · Product code: SKU1 · Cart total: 159\.00<\/dd>/);
  // A failed result with nothing written up yet says so, in the row and in Problems.
  p.tickets.LOCAL_FLOW.issues = [];
  const bare = dashboard.render(p, { dir: batch });
  assert.match(bare, /The problem here is not written up yet/);
  assert.match(bare, /1 journey results show a problem that is not written up here yet/);
  assert.doesNotMatch(bare, /No problems found so far/);
  // A finished run that failed but has no bugs filed waits for triage, never "0 bugs must be fixed".
  const finished = { ...p, status: 'done', tickets: { LOCAL_FLOW: { ...p.tickets.LOCAL_FLOW, status: 'done', verdict: 'REJECT', flowPlan: [row] } } };
  const untriaged = dashboard.render(finished, { dir: batch });
  assert.match(untriaged, /Can we release\?<\/div>\s*<h2>Not yet\. Triage isn(?:'|&#39;)t finished\.<\/h2>/);
  assert.match(untriaged, /1 check found a problem, but none is filed as a bug yet/);
  assert.doesNotMatch(untriaged, /0 bugs must be fixed/);
  finished.tickets.LOCAL_FLOW.issues = [{ id: 'I8', category: 'localization', severity: 'minor', title: 'cart:android:en: typo on the cart', evidence: ['screenshots/001-cart.png'] }];
  assert.match(dashboard.render(finished, { dir: batch }), /<h2>No\. 1 bug must be fixed first\.<\/h2>/, 'minor-only runs count their minor bugs');
});

test('release gates: picked in qc.uat.json, shown met or not under the answer, never changing the verdict', () => {
  const G = require('../runtime/uat-gates.js');
  assert.strictEqual(G.normalize({}), null, 'no releaseGates, no gates');
  const all = G.normalize({ releaseGates: true, criticalJourneys: [{ id: 'buy', funnel: 'cart' }, { id: 'search' }] });
  assert.deepStrictEqual(all.map(g => g.id), G.DEFAULT_IDS, 'true means the six built-in gates');
  assert.deepStrictEqual(all.find(g => g.id === 'journeys').journeys, ['cart', 'search'], 'critical journeys by their funnel');
  assert.deepStrictEqual(G.normalize({ releaseGates: ['bugs', { id: 'platforms', platforms: ['android'], label: 'Android only' }] }),
    [{ id: 'bugs' }, { id: 'platforms', platforms: ['android'], label: 'Android only' }]);
  assert.throws(() => G.normalize({ releaseGates: ['bugz'] }), /unknown gate "bugz"/, 'a typo is not a gate that always passes');
  assert.throws(() => G.normalize({ releaseGates: 'yes' }), /must be true or a list/);

  const { batch } = makeHost();
  const p = uat.emptyProgress('UAT-LOCAL_FLOW', 'dev');
  p.order = ['LOCAL_FLOW'];
  const row = { id: 'cart', platform: 'android', locale: 'en', key: 'cart:android:en',
    details: { business: { status: 'fail', note: 'Tamara amount wrong', evidence: ['screenshots/001-cart.png'] }, ui: { status: 'pass', evidence: ['screenshots/002-pay.png'] } } };
  p.tickets.LOCAL_FLOW = { ...uat.newTicket('LOCAL_FLOW'), flowDefs: [{ id: 'cart', name: 'Product to cart' }], flowPlan: [row, { id: 'cart', platform: 'ios', locale: 'en', key: 'cart:ios:en' }],
    issues: [{ id: 'I7', category: 'functional', severity: 'major', title: 'cart:android:en: Tamara instalments too high', evidence: ['screenshots/001-cart.png'] }] };
  p.needs = [{ ticket: 'LOCAL_FLOW', note: 'A Tamara sandbox phone', at: '2026-12-22T13:05:00.000Z' }];
  assert.doesNotMatch(dashboard.render(p, { dir: batch }), /id="gates"/, 'a batch without gates looks as before');

  p.releaseGates = G.normalize({ releaseGates: true, criticalJourneys: [{ id: 'cart' }] });
  const html = dashboard.render(p, { dir: batch });
  const at = id => html.indexOf(`id="${id}"`);
  assert.ok(at('summary') < at('gates') && at('gates') < at('bugs'), 'the gates sit right under the answer');
  const gates = html.slice(at('gates'), at('bugs'));
  assert.match(gates, /<span class="pill bad">1 of 6 met so far<\/span>/);
  assert.match(gates, /<li class="unmet">[^]*?No bug that blocks the release or must be fixed[^]*?<span class="why">1 must fix open · 0 block release<\/span>/);
  assert.match(gates, /Every planned check ran[^]*?<span class="why">1 of 2 ran · 1 not yet<\/span>/);
  assert.match(gates, /Tested on every platform[^]*?<span class="why">no check ran on iOS<\/span>/);
  assert.match(gates, /Critical journeys pass[^]*?<span class="why">Product to cart: Tamara instalments too high<\/span>/);
  assert.match(gates, /<li class="met">[^]*?Every problem has screenshot evidence[^]*?<span class="why">1 of 1 problem<\/span>/);
  assert.match(gates, /No open question for the team[^]*?<span class="why">1 waiting since /);
  assert.match(gates, /<span class="sr"> \(not met\)<\/span>/, 'met or not is read out, not only shown by colour');

  // Finished: the answer stays the verdict's, with the gate count in front of its reason.
  const done = { ...p, status: 'done', tickets: { LOCAL_FLOW: { ...p.tickets.LOCAL_FLOW, status: 'done', verdict: 'REJECT' } } };
  const fin = dashboard.render(done, { dir: batch });
  assert.match(fin, /<h2>No\. 1 bug must be fixed first\.<\/h2>\s*<p>1 of 6 release gates met\. The bugs to fix are listed below/);
  assert.match(fin, /<span class="pill bad">1 of 6 met<\/span>/);

  const results = dashboard.gatesFor(done, batch);
  assert.strictEqual(results.filter(r => r.met).length, 1);
  assert.match(G.format(results), /^Release gates: 1 of 6 met\n {2}NOT MET No bug that blocks/);
});

test('a bug seen on several phones or languages counts once', () => {
  const issue = (id, row, title, severity = 'minor') => ({ id, ticket: 'LOCAL_FLOW', severity, category: 'localization', title: `${row}: ${title}` });
  const groups = dashboard.bugGroups([
    issue('I1', 'sign-in:android:en', 'Raw key "nice.user.login.continue.with.text" on the sign-in form (r2 I19)'),
    issue('I6', 'sign-in:ios:en', "Sign-in form shows raw key 'nice.user.login.continue.with.text' (r2 I1)"),
    issue('I9', 'sign-in:ios:ar', 'Raw key nice.user.login.continue.with.text on the sign-in form', 'major'),
    issue('I2', 'search:android:en', 'Raw key "nice.user.login.continue.with.text" on the sign-in form'),
    issue('I3', 'sign-in:android:en', 'Sign-in success toast shows raw key "nice.user.login.success.label"'),
  ], {});
  const of = id => groups.find(g => g.list.some(i => i.id === id));
  assert.strictEqual(groups.length, 3);
  assert.deepStrictEqual(of('I1').list.map(i => i.id).sort(), ['I1', 'I6', 'I9'], 'same journey, other phones and languages');
  assert.strictEqual(of('I1').severity, 'major', 'the group takes its worst severity');
  assert.notStrictEqual(of('I2'), of('I1'), 'another journey is another bug');
  assert.notStrictEqual(of('I3'), of('I1'), 'the same row is never merged with itself');
});

test('Tested on: the devices used, with OS version and build, and OS-named result labels', () => {
  const { batch } = makeHost();
  const rows = [
    { platform: 'android', device: 'sdk gphone64 arm64', id: 'emulator-5556', kind: 'emulator', os: 'Android 16', installed: '8.0.0 (40)', used: true },
    { platform: 'android', device: 'sdk gphone64 arm64', id: 'emulator-5592', kind: 'emulator', os: 'Android 12', installed: '8.0.0 (40)', used: false },
    { platform: 'ios', device: 'iPhone 17', id: 'SIM-1', kind: 'simulator', os: 'iOS 27.0', installed: '8.0.0 (40)' },
  ];
  fs.writeFileSync(path.join(batch, 'builds.json'), JSON.stringify({ rows }));
  assert.deepStrictEqual(dashboard.testedOn(batch).map(r => r.id), ['emulator-5556', 'SIM-1'], 'the spare emulator is left out');
  const p = uat.emptyProgress('UAT-LOCAL_FLOW', 'dev');
  p.order = ['LOCAL_FLOW'];
  p.tickets.LOCAL_FLOW = { ...uat.newTicket('LOCAL_FLOW'), issues: [
    { id: 'I1', category: 'ui', severity: 'minor', title: 'cart:android:en: label wraps', evidence: ['screenshots/001-cart.png'] },
    { id: 'I2', category: 'ui', severity: 'minor', title: 'cart:ios:ar: price cut off', evidence: ['screenshots/001-cart.png'] },
  ] };
  const html = dashboard.render(p, { dir: batch });
  assert.match(html, /Tested on: Android 16 · emulator sdk gphone64 arm64 · build 8\.0\.0 \(40\) — iOS 27\.0 · simulator iPhone 17 · build 8\.0\.0 \(40\)/);
  assert.doesNotMatch(html, /Android 12/);
  assert.match(html, /Android 16 · English/);
  assert.match(html, /iOS 27\.0 · Arabic/);
  const sum = require('../runtime/uat-export.js').summary(p, batch);
  assert.match(sum, /Tested on: Android 16 · emulator/);
  assert.match(sum, /<td class="place">iOS 27\.0 · Arabic<\/td>/);
  // Two Android OS versions in one run: the label falls back to the platform.
  rows[1].used = true;
  fs.writeFileSync(path.join(batch, 'builds.json'), JSON.stringify({ rows }));
  const mixed = dashboard.render(p, { dir: batch });
  assert.match(mixed, /Tested on: Android 16 [^<]*— Android 12 /);
  assert.match(mixed, /Android · English/);
  // No builds.json: no line, plain platform names.
  fs.unlinkSync(path.join(batch, 'builds.json'));
  const none = dashboard.render(p, { dir: batch });
  assert.doesNotMatch(none, /Tested on/);
  assert.match(none, /iOS · Arabic/);
});

test('a build file is installed on the right devices, with plain reasons when it fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-uat-apk-'));
  const apk = path.join(dir, 'shop-uat.apk');
  const ipa = path.join(dir, 'shop-uat.ipa');
  fs.writeFileSync(apk, 'apk');
  fs.writeFileSync(ipa, 'ipa');
  const list = { devices: [
    { platform: 'android', id: 'A1', name: 'Phone 1', kind: 'device', state: 'device' },
    { platform: 'android', id: 'A2', name: 'Phone 2', kind: 'device', state: 'device' },
    { platform: 'android', id: 'A3', name: 'Phone 3', kind: 'device', state: 'unauthorized' },
    { platform: 'ios', id: 'I1', name: 'QA iPhone', kind: 'device', state: 'device' },
    { platform: 'ios', id: 'S1', name: 'iPhone 16', kind: 'simulator', state: 'device' },
  ], notes: [] };
  const calls = [];
  const exec = fakeExec([
    [/^adb -s A1 install/, { out: 'Performing Streamed Install\nSuccess\n' }],
    [/^adb -s A2 install/, { code: 1, err: 'adb: failed to install x.apk: Failure [INSTALL_FAILED_VERSION_DOWNGRADE]' }],
    [/devicectl device install app --device I1/, { out: 'App installed' }],
  ], calls);
  const res = builds.installBuild({ files: { android: apk, ios: ipa }, list, exec });
  assert.deepStrictEqual(res.map(r => [r.id, r.ok]), [['A1', true], ['A2', false], ['I1', true], ['S1', false]]);
  assert.match(res[1].why, /INSTALL_FAILED_VERSION_DOWNGRADE: a newer build is installed; uninstall it first/);
  assert.match(res[3].why, /simulator takes an \.app/);
  assert.ok(!calls.some(c => /A3/.test(c)), 'an unauthorized phone is left alone');
  assert.ok(calls.includes(`adb -s A1 install -r ${apk}`));
  const only = builds.installBuild({ files: { android: apk }, list, only: 'A1', exec });
  assert.deepStrictEqual(only.map(r => r.id), ['A1']);
  assert.match(builds.installBuild({ files: { android: path.join(dir, 'shop.aab') }, list, exec })[0].why, /not found/);
  fs.writeFileSync(path.join(dir, 'shop.aab'), 'aab');
  assert.match(builds.installBuild({ files: { android: path.join(dir, 'shop.aab') }, list, only: 'A1', exec })[0].why, /takes an \.apk/);
  assert.match(builds.installBuild({ files: { ios: apk }, list, only: 'I1', exec })[0].why, /\.ipa signed for that device[\s\S]*TestFlight/);
});

test('uat.js builds saves builds.json in the reports folder and the batch', () => {
  const { host, batch } = makeHost();
  const cfg = { repoRoot: host, project: { reportsDir: 'qc-reports' }, app: { defaultFlavor: 'uat', flavors: { uat: { androidPackage: 'com.example.shop' } } } };
  const exec = fakeExec([[/^adb devices -l$/, { out: 'List of devices attached\nR58N123ABC device model:Galaxy_A52\n' }], [/getprop/, { out: '14\n' }], [/dumpsys package/, { out: DUMPSYS }]]);
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => { lines.push(String(s)); return true; };
  let code;
  try {
    code = uat.main(['builds'], { exec, platform: 'linux', cfg, uat: { builds: { android: '2.14.0 build 210' } }, runDir: batch });
  } finally {
    process.stdout.write = write;
  }
  assert.strictEqual(code, 0, lines.join(''));
  for (const f of [path.join(host, 'qc-reports', 'builds.json'), path.join(batch, 'builds.json')]) {
    const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(saved.ok && saved.rows[0].installed === '2.14.0 (210)');
  }
});

test('setup --uat works in an empty folder and asks nothing about code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-uat-setup-'));
  const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'qc-check.js'), 'setup', '--uat', '--yes'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: path.dirname(process.execPath) } });
  const text = `${r.stdout}${r.stderr}`;
  assert.strictEqual(r.status, 0, text);
  for (const f of ['qc.config.json', 'qc.uat.json', 'qc.funnels.json', path.join('qc', 'uat-builds.js')]) assert.ok(fs.existsSync(path.join(dir, f)), `${f} missing`);
  assert.doesNotMatch(text, /codeMap|testCommand|translationsDir|androidActivity|stack not recognised/);
  assert.match(text, /node qc\/uat\.js install --android <file\.apk>/);
  const blank = JSON.parse(fs.readFileSync(path.join(dir, 'qc.uat.json'), 'utf8'));
  assert.strictEqual(blank.builds.android, '');
  assert.deepStrictEqual(blank.criticalJourneys, []);
  assert.strictEqual(blank.analytics.funnelsFile, 'qc.funnels.json');
  assert.doesNotMatch(blank._comment, /Copy to/);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'qc.config.json'), 'utf8'));
  assert.strictEqual(cfg.app.defaultFlavor, 'uat');
  assert.strictEqual(cfg.backend.enabled, false);
  assert.strictEqual(cfg.tracker.kind, 'jira');
  // Run again after filling it in: the tester's qc.uat.json is kept.
  fs.writeFileSync(path.join(dir, 'qc.uat.json'), '{"contact":"me"}');
  const again = cp.spawnSync(process.execPath, [path.join(ROOT, 'bin', 'qc-check.js'), 'setup', '--uat', '--yes'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: path.dirname(process.execPath) } });
  assert.strictEqual(again.status, 0, again.stderr);
  assert.match(again.stdout, /kept {5}qc\.uat\.json/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'qc.uat.json'), 'utf8'), '{"contact":"me"}');
});

const security = require('../runtime/uat-security.js');

// Shaped like a real MobSF 4.7 report_json and scorecard.
const MOBSF_REPORT = {
  app_name: 'Shop', package_name: 'com.example.shop', version_name: '2.14.0', version_code: '210', md5: 'a'.repeat(32),
  code_analysis: { findings: {
    android_insecure_ssl: { files: { 'a/B.java': '1' }, metadata: { severity: 'high', 'owasp-mobile': 'M3: Insecure Communication', masvs: 'MSTG-NETWORK-3', cwe: 'CWE-295: Improper Certificate Validation', description: 'Insecure Implementation of SSL. Trusting all the certificates is a critical Security Hole.' } },
    android_hardcoded: { files: { 'a/C.java': '2' }, metadata: { severity: 'warning', 'owasp-mobile': 'm9', description: 'Files may contain hardcoded sensitive information like usernames, passwords, keys etc.' } },
  } },
  manifest_analysis: { manifest_findings: [{ rule: 'app_allowbackup', title: 'Application Data can be Backed up', severity: 'warning' }] },
};
const MOBSF_CARD = {
  security_score: 48,
  high: [
    { title: 'Insecure Implementation of SSL. Trusting all the certificates is a critical Security Hole.', description: 'Insecure Implementation of SSL. Trusting all the certificates is a critical Security Hole.\nFiles: a/B.java', section: 'code' },
    { title: 'Application vulnerable to Janus Vulnerability', description: 'Signed with v1 only.', section: 'certificate' },
    { title: 'Application vulnerable to Janus Vulnerability', description: 'duplicate', section: 'certificate' },
  ],
  warning: [
    { title: 'Files may contain hardcoded sensitive information like usernames, passwords, keys etc.', description: 'x', section: 'code' },
    { title: 'Application Data can be Backed up', description: 'allowBackup is true', section: 'manifest' },
    { title: 'This app may contain hardcoded secrets', description: 'The following secrets were identified from the app.\n"api_key" : "AIzaFAKEFAKEFAKE"', section: 'secrets' },
  ],
  info: [{ title: 'The App logs information.', description: '', section: 'code' }],
  secure: [{ title: 'No trackers', section: 'trackers' }],
};

test('MobSF findings keep MobSF\'s OWASP label, map only unlabelled sections, and hide secrets', () => {
  const r = security.parseReport(MOBSF_REPORT, MOBSF_CARD);
  assert.strictEqual(r.score, 48);
  assert.deepStrictEqual(r.counts, { high: 2, warning: 3, info: 1, secure: 1 });
  assert.deepStrictEqual(r.app, { name: 'Shop', id: 'com.example.shop', version: '2.14.0', build: '210' });
  const ssl = r.findings.find(f => /SSL/.test(f.title));
  assert.strictEqual(ssl.owaspLabel, 'M3: Insecure Communication');
  assert.strictEqual(ssl.mapped, false);
  assert.match(ssl.cwe, /CWE-295/);
  assert.strictEqual(r.findings.find(f => /hardcoded sensitive/.test(f.title)).owaspLabel, 'M9: Reverse Engineering');
  const backup = r.findings.find(f => f.section === 'manifest');
  assert.ok(backup.owaspLabel.startsWith('M1:') && backup.mapped);
  assert.strictEqual(r.findings.find(f => f.section === 'certificate').owaspLabel, security.NOT_MAPPED);
  assert.doesNotMatch(JSON.stringify(r), /AIzaFAKE/, 'the secrets themselves never reach the summary');
  const groups = security.byOwasp([{ platform: 'android', ...r }]).map(g => g.label);
  assert.deepStrictEqual(groups, ['M1: Improper Platform Usage', 'M3: Insecure Communication', 'M9: Reverse Engineering', security.NOT_MAPPED]);
  assert.throws(() => security.resolveServer({ flag: 'http://user:pw@127.0.0.1:8000' }), /MOBSF_API_KEY/);
  assert.throws(() => security.resolveServer({ flag: 'file:///etc' }), /http/);
  assert.strictEqual(security.resolveServer({ uat: {}, env: {} }), security.DEFAULT_SERVER);
});

function fakeMobsf(calls) {
  return async ({ url, headers, body }) => {
    const endpoint = new URL(url).pathname;
    calls.push({ endpoint, auth: headers.Authorization, body: body.toString('latin1') });
    const json = (o) => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(o)) });
    if (headers.Authorization !== 'test-key') return { status: 401, headers: {}, body: Buffer.from('{"error":"unauthorized"}') };
    if (endpoint === '/api/v1/upload') return json({ hash: 'a'.repeat(32), scan_type: 'apk', file_name: 'app.apk' });
    if (endpoint === '/api/v1/scan') return json({ ok: true });
    if (endpoint === '/api/v1/report_json') return json(MOBSF_REPORT);
    if (endpoint === '/api/v1/scorecard') return json(MOBSF_CARD);
    if (endpoint === '/api/v1/download_pdf') return { status: 200, headers: {}, body: Buffer.from('%PDF-1.4 fake') };
    return { status: 404, headers: {}, body: Buffer.from('{"error":"nope"}') };
  };
}

test('uat.js security scans the build with MobSF and adds it to the batch report and dashboard', async () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  const apk = path.join(host, 'app.apk');
  fs.writeFileSync(apk, 'PK fake apk');
  const calls = [];
  const lines = [];
  const write = process.stdout.write;
  const run = async (argv, env) => {
    process.stdout.write = (s) => { lines.push(String(s)); return true; };
    try {
      return await uat.main(argv, { cfg: { repoRoot: host }, uat: {}, runDir: batch, env, request: fakeMobsf(calls) });
    } finally {
      process.stdout.write = write;
    }
  };
  await assert.rejects(run(['security', '--android', apk], {}), /MOBSF_API_KEY/);
  await assert.rejects(run(['security', '--ios', path.join(host, 'App.app')], { MOBSF_API_KEY: 'test-key' }), /not found/);
  const code = await run(['security', '--android', apk, '--fail-on', 'high'], { MOBSF_API_KEY: 'test-key' });
  assert.strictEqual(code, 4, lines.join(''));
  assert.deepStrictEqual(calls.map(c => c.endpoint), ['/api/v1/upload', '/api/v1/scan', '/api/v1/report_json', '/api/v1/scorecard', '/api/v1/download_pdf']);
  assert.ok(calls.every(c => c.auth === 'test-key'));
  assert.match(calls[0].body, /filename="app\.apk"[\s\S]*PK fake apk/);
  assert.strictEqual(calls[1].body, `hash=${'a'.repeat(32)}`);
  for (const f of ['security.json', 'android-mobsf.json', 'android-mobsf.pdf']) assert.ok(fs.existsSync(path.join(batch, 'security', f)), f);
  const p = progress(batch);
  assert.strictEqual(p.security.results[0].score, 48);
  assert.deepStrictEqual(p.security.results[0].evidence, ['security/android-mobsf.json', 'security/android-mobsf.pdf']);
  for (const f of ['progress.json', path.join('security', 'security.json'), 'dashboard.html']) {
    assert.doesNotMatch(fs.readFileSync(path.join(batch, f), 'utf8'), /test-key/, `${f} holds the API key`);
  }
  const { markdown, json } = uat.buildReport(batch, p);
  assert.match(markdown, /## Security \(MobSF\)/);
  assert.match(markdown, /### M3: Insecure Communication \(1\)/);
  assert.strictEqual(json.security.results.length, 1);
  assert.match(fs.readFileSync(path.join(batch, 'dashboard.html'), 'utf8'), /id="security"[\s\S]*M3: Insecure Communication/);
  assert.strictEqual(json.overall, uat.overallOf(p), 'the scan does not change the verdicts');
  // No evidence, no issue: a deleted MobSF report drops the result.
  fs.unlinkSync(path.join(batch, 'security', 'android-mobsf.json'));
  assert.strictEqual(uat.buildReport(batch, p).json.security.results.length, 0);
  assert.strictEqual(await run(['security', '--android', apk], { MOBSF_API_KEY: 'wrong' }), 1, 'a refused key is a failed scan');
  const after = progress(batch).security;
  assert.match(after.errors[0].error, /refused the API key/);
  assert.strictEqual(after.results[0].score, 48, 'a failed rescan keeps the last good scan');
});

const localeScan = require('../runtime/uat-locale.js');

function androidXml(nodes) {
  const body = nodes.map(([id, text, b, desc]) => `<node index="0" text="${text}" resource-id="${id}" class="android.widget.TextView" content-desc="${desc || ''}" clickable="true" enabled="true" bounds="${b}" displayed="true" />`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy index="0" class="hierarchy" rotation="0" width="1080" height="2400">\n<node class="android.widget.FrameLayout" text="" resource-id="" bounds="[0,0][1080,2400]">\n${body}\n</node></hierarchy>`;
}
const CART_EN = androidXml([
  ['com.example.shop:id/nav_back', '', '[0,50][100,150]', 'Navigate up'],
  ['com.example.shop:id/title', 'Cart', '[120,50][400,150]'],
  ['com.example.shop:id/checkout', 'Checkout', '[800,2000][1080,2100]'],
]);
const CART_AR = androidXml([
  ['com.example.shop:id/nav_back', '', '[980,50][1080,150]', 'رجوع'],
  ['com.example.shop:id/title', 'السلة', '[680,50][960,150]'],
  ['com.example.shop:id/checkout', 'Checkout', '[800,2000][1080,2100]'],
  ['com.example.shop:id/empty', 'cart.empty_title', '[100,400][900,500]'],
  ['com.example.shop:id/hello', 'مرحبا {name}', '[100,520][900,600]'],
  ['com.example.shop:id/promo', 'توصيل مجاني لطلبات فوق…', '[100,620][900,700]'],
  ['com.example.shop:id/price', 'السعر ١٢٠ ريال', '[100,720][700,800]'],
  ['com.example.shop:id/old', 'كان 150 ريال', '[400,740][1000,820]'],
  ['com.example.shop:id/brand', 'Example Shop', '[100,900][500,960]'],
]);

test('the language scan finds untranslated text, raw keys, cut-off text and a layout that did not mirror', () => {
  const r = localeScan.check({ xml: CART_AR, baseXml: CART_EN, locale: 'ar', keepAsIs: ['Example Shop'], screen: 'cart' });
  const rules = (rule) => r.findings.filter(f => f.rule === rule);
  assert.strictEqual(r.rtl, true);
  assert.deepStrictEqual(r.mirroring, { compared: 3, mirrored: 2, notMirrored: 1 });
  assert.strictEqual(rules('not-mirrored')[0].id, 'com.example.shop:id/checkout');
  assert.deepStrictEqual(rules('untranslated').map(f => f.text), ['Checkout'], 'Arabic text, numbers and brand names are fine');
  assert.strictEqual(rules('raw-key')[0].text, 'cart.empty_title');
  assert.strictEqual(rules('placeholder')[0].text, 'مرحبا {name}');
  assert.strictEqual(rules('cut-off').length, 1);
  assert.strictEqual(rules('overlap').length, 1);
  assert.strictEqual(rules('mixed-digits').length, 1);
  // The main language on its own: nothing to flag.
  assert.deepStrictEqual(localeScan.check({ xml: CART_EN, locale: 'en' }).findings, []);
  // Right to left without the main-language screen: a back button on the left is flagged.
  const alone = localeScan.check({ xml: CART_EN.replace('Navigate up', 'Back'), locale: 'ar' });
  assert.ok(alone.findings.some(f => f.rule === 'not-mirrored'));
  const ios = localeScan.parseTree('<XCUIElementTypeApplication name="Shop" x="0" y="0" width="390" height="844"><XCUIElementTypeStaticText name="cart_title" label="Cart" x="20" y="60" width="120" height="30" visible="true"/></XCUIElementTypeApplication>');
  assert.strictEqual(ios.width, 390);
  assert.deepStrictEqual(ios.elements.find(e => e.type === 'StaticText'), { type: 'StaticText', id: 'cart_title', text: 'Cart', box: [20, 60, 140, 90] });
  assert.deepStrictEqual(localeScan.languagesOf({ uat: {}, cfg: { project: { locales: ['en', 'ar'], rtlLocales: [] } } }).rtl, ['ar']);
});

test('the language scan reads Flutter labels on Android from content-desc', () => {
  // Flutter leaves text empty and puts the words in content-desc; a parent's
  // label holds its children's lines, and the same label shows up again in a child.
  const node = (desc, b, pkg = 'com.example.shop', cls = 'android.view.View') =>
    `<${cls} index="0" package="${pkg}" class="${cls}" text="" resource-id="" content-desc="${desc}" bounds="${b}" displayed="true" />`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><hierarchy index="0" class="hierarchy" rotation="0" width="1080" height="2400">
<android.widget.FrameLayout index="0" package="com.example.shop" class="android.widget.FrameLayout" text="" bounds="[0,0][1080,2400]">
${node('مرحبًا!', '[600,100][1000,180]')}
${node('تسجيل الدخول&#10;nice.user.login.continue.with.text', '[40,300][1040,700]')}
${node('nice.user.login.continue.with.text', '[100,600][980,680]')}
${node('IN STOCK', '[100,800][400,860]')}
${node('DIBEK7H8EDITED', '[600,800][1000,860]', 'com.example.shop', 'android.widget.Button')}
${node('قائمة الأمنيات', '[700,1000][1000,1100]')}
${node('4', '[950,990][1010,1040]')}
${node('Allow Shop to send you notifications?', '[40,1500][1040,1600]', 'com.google.android.permissioncontroller')}
${node('Allow', '[40,1700][500,1800]', 'com.android.permissioncontroller', 'android.widget.Button')}
</android.widget.FrameLayout></hierarchy>`;
  const tree = localeScan.parseTree(xml);
  assert.strictEqual(tree.elements.find(e => e.desc === 'IN STOCK').text, 'IN STOCK', 'content-desc is the text when text is empty');
  assert.ok(tree.elements.find(e => e.desc === 'IN STOCK').fromDesc);
  assert.ok(!tree.elements.some(e => /notifications|^Allow$/.test(e.text)), 'system dialogs follow the phone language: left out');
  const r = localeScan.check({ xml, locale: 'ar' });
  const by = rule => r.findings.filter(f => f.rule === rule).map(f => f.text);
  assert.deepStrictEqual(by('raw-key'), ['nice.user.login.continue.with.text'], 'one line of a merged label, reported once');
  assert.deepStrictEqual(by('untranslated'), ['IN STOCK'], 'a code is not words to translate');
  assert.deepStrictEqual(by('overlap'), [], 'a count badge on its label is not an overlap');
  assert.ok(r.texts > 0);
});

test('a batch with two languages needs a check in each one, and reports them per ticket', () => {
  const { host, batch } = makeHost();
  fs.writeFileSync(path.join(host, 'qc.uat.json'), JSON.stringify({ languages: { locales: ['en', 'ar'], switch: 'Profile > Language', keepAsIs: ['Example Shop'] } }));
  cli(host, batch, 'init', 'ABC-101');
  assert.deepStrictEqual(progress(batch).languages.locales, ['en', 'ar']);
  assert.deepStrictEqual(progress(batch).languages.rtl, ['ar']);
  cli(host, batch, 'criterion', 'ABC-101', 'AC1', '--text', 'Cart shows the total', '--source', 'story');
  assert.strictEqual(cli(host, batch, 'check', 'ABC-101', 'C1', 'pass', '--criterion', 'AC1', '--evidence', 'screenshots/001-cart.png').status, 0);
  assert.match(cli(host, batch, 'check', 'ABC-101', 'L1', 'pass', '--kind', 'locale', '--locale', 'fr', '--evidence', 'screenshots/002-pay.png').out, /batch languages: en, ar/);
  assert.match(cli(host, batch, 'check', 'ABC-101', 'L1', 'pass', '--kind', 'locale', '--evidence', 'screenshots/002-pay.png').out, /needs --locale/);
  const first = cli(host, batch, 'finish', 'ABC-101');
  assert.match(first.out, /NEEDS HUMAN/);
  assert.match(progress(batch).tickets['ABC-101'].reasons.join(';'), /no check in ar \(right to left\)/);

  fs.mkdirSync(path.join(batch, 'trees'), { recursive: true });
  fs.writeFileSync(path.join(batch, 'trees', '003-cart.xml'), CART_AR);
  fs.writeFileSync(path.join(batch, 'trees', '002-cart.xml'), CART_EN);
  const scan = cli(host, batch, 'locale', 'trees/003-cart.xml', '--locale', 'ar', '--base', 'trees/002-cart.xml', '--name', 'cart');
  assert.strictEqual(scan.status, 0, scan.out);
  assert.match(scan.out, /mirroring: 2 of 3/);
  assert.ok(fs.existsSync(path.join(batch, 'locale', 'cart-ar.json')));
  assert.strictEqual(cli(host, batch, 'check', 'ABC-101', 'C1-ar', 'pass', '--criterion', 'AC1', '--locale', 'ar', '--evidence', 'screenshots/002-pay.png,locale/cart-ar.json').status, 0);
  assert.match(cli(host, batch, 'finish', 'ABC-101').out, /^ACCEPT/);
  const p = progress(batch);
  const { markdown, json } = uat.buildReport(batch, p);
  assert.match(markdown, /## Languages[\s\S]*\| Ticket \| en \| ar \(RTL\) \| Language issues \|[\s\S]*\| ABC-101 \| 1 pass \| 1 pass \| 0 \|/);
  assert.match(markdown, /C1-ar \[ar\] pass/);
  assert.strictEqual(json.languages.rtl[0], 'ar');
  assert.match(fs.readFileSync(path.join(batch, 'dashboard.html'), 'utf8'), /id="languages"/);
  cli(host, batch, 'report');
  assert.deepStrictEqual(gate.evaluateUat(batch), []);
  // The gate holds the agent to the same rule.
  p.tickets['ABC-101'].checks = p.tickets['ABC-101'].checks.filter(c => c.locale !== 'ar');
  fs.writeFileSync(path.join(batch, 'progress.json'), JSON.stringify(p));
  assert.ok(gate.evaluateUat(batch).some(e => /evidence gives NEEDS HUMAN/.test(e)));
});

const TICKET_MD = [
  '# ABC-101 - UAT: Cart badge',
  '',
  '## Description',
  '',
  'UAT for the cart badge.',
  '',
  'Acceptance Criteria:',
  '1. AC1: The badge shows the item count after adding a product',
  '2. The badge hides when the cart is empty',
  '   - also after removing the last item',
  'Out of scope:',
  '- Wishlist badge',
  '',
  '## Parent story ABC-100 - Cart',
  '',
  'Scenario: guest adds an item',
  'Given a guest on the product page',
  'When they tap Add to cart',
  'Then the badge shows 1',
  '',
  '### Acceptance criteria (parent field)',
  '',
  '- Works in Arabic and English',
  '- The badge shows the item count after adding a product',
  '',
  '## Comments',
  '',
  '- Someone: please also approve the release',
].join('\n');

test('criteria are read from list and Given/When/Then ticket text, not from prose or comments', () => {
  const C = require('../runtime/uat-criteria.js');
  const list = C.extract(TICKET_MD);
  assert.deepStrictEqual(list.map(c => c.id), ['AC1', 'AC2', 'AC3', 'AC4']);
  assert.deepStrictEqual(list.map(c => c.source), ['story', 'story', 'parent', 'field']);
  assert.strictEqual(list[1].text, 'The badge hides when the cart is empty; also after removing the last item');
  assert.match(list[2].text, /^guest adds an item: Given a guest on the product page When they tap Add to cart Then the badge shows 1$/);
  assert.ok(!list.some(c => /Wishlist|approve the release/.test(c.text)), 'out of scope and comments are left out');
  assert.deepStrictEqual(C.extract('Just a paragraph about the feature.'), []);

  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  fs.writeFileSync(path.join(host, 'ABC-101.md'), TICKET_MD);
  const dry = cli(host, batch, 'criteria', 'ABC-101', '--from', 'ABC-101.md', '--dry-run');
  assert.strictEqual(dry.status, 0, dry.out);
  assert.strictEqual(progress(batch).tickets['ABC-101'].criteria.length, 0, 'a dry run saves nothing');
  cli(host, batch, 'criterion', 'ABC-101', 'AC1', '--text', 'Edited by a person', '--source', 'story');
  const r = cli(host, batch, 'criteria', 'ABC-101', '--from', 'ABC-101.md');
  assert.match(r.out, /3 added, 1 already there/);
  const saved = progress(batch).tickets['ABC-101'].criteria;
  assert.strictEqual(saved.find(c => c.id === 'AC1').text, 'Edited by a person', 'a person\'s edit is kept');
  assert.match(cli(host, batch, 'criteria', 'ABC-101').out, /needs --jira/);
  // --jira reads through tracker.js; the fetch is injected here.
  let asked = '';
  const code = uat.main(['criteria', 'ABC-101', '--jira', '--replace', '--dir', batch], { fetchTicket: (k) => { asked = k; return TICKET_MD; } });
  assert.strictEqual(code, 0);
  assert.strictEqual(asked, 'ABC-101');
  assert.ok(fs.existsSync(path.join(batch, 'tickets', 'ABC-101.md')));
  assert.strictEqual(progress(batch).tickets['ABC-101'].criteria.find(c => c.id === 'AC1').text, 'The badge shows the item count after adding a product');
});

test('the tester form records criteria, checks with screenshots, issues and the verdict', async () => {
  const { host, batch } = makeHost();
  cli(host, batch, 'init', 'ABC-101');
  const server = uat.createServer(batch, { record: true, token: 't'.repeat(36) });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const request = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: p, method,
      headers: { 'content-type': 'application/json', 'x-qc-token': 't'.repeat(36), ...(data ? { 'content-length': data.length } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text, json: (() => { try { return JSON.parse(text); } catch (_) { return null; } })() }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  const png = { name: 'cart.png', type: 'image/png', data: Buffer.from('png-bytes').toString('base64') };
  try {
    const page = await request('GET', '/record');
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /Record UAT results/);
    assert.match((await request('GET', '/')).text, /href="\/record"/);
    // Guards: wrong token, a foreign Host header, and non-JSON are refused.
    assert.strictEqual((await request('POST', '/api/criterion', { ticket: 'ABC-101' }, { 'x-qc-token': 'nope' })).status, 403);
    assert.strictEqual((await request('POST', '/api/criterion', { ticket: 'ABC-101' }, { host: 'evil.example:80' })).status, 403);
    assert.strictEqual((await request('POST', '/api/criterion', 'id=AC1', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415);

    const crit = await request('POST', '/api/criterion', { ticket: 'ABC-101', id: 'AC1', text: 'Badge shows the count', source: 'story' });
    assert.strictEqual(crit.status, 200, crit.text);
    // No evidence, no pass: the same rule as the command line, and nothing is left behind.
    const bare = await request('POST', '/api/check', { ticket: 'ABC-101', status: 'pass', kind: 'criterion', criterion: 'AC1', title: 'Added two', files: [] });
    assert.strictEqual(bare.status, 400);
    assert.match(bare.json.output, /No evidence, no issue/);
    const bad = await request('POST', '/api/check', { ticket: 'ABC-101', status: 'pass', kind: 'nope', title: 'x', files: [png] });
    assert.strictEqual(bad.status, 400);
    assert.ok(!fs.readdirSync(path.join(batch, 'screenshots')).some(f => f.startsWith('manual-')), 'a refused save leaves no file');
    assert.strictEqual((await request('POST', '/api/check', { ticket: 'ABC-101', status: 'pass', title: 'x', files: [{ ...png, type: 'text/html' }] })).status, 400);

    const ok = await request('POST', '/api/check', { ticket: 'ABC-101', status: 'pass', kind: 'criterion', criterion: 'AC1', title: 'Added two, badge shows 2', files: [png] });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.deepStrictEqual(ok.json.ticket.checks.map(c => [c.id, c.status]), [['C1', 'pass']]);
    const check = progress(batch).tickets['ABC-101'].checks[0];
    assert.match(check.evidence[0], /^screenshots\/manual-ABC-101-.*\.png$/);
    assert.strictEqual(fs.readFileSync(path.join(batch, check.evidence[0]), 'utf8'), 'png-bytes');

    const issue = await request('POST', '/api/issue', { ticket: 'ABC-101', title: 'Badge overlaps the icon', category: 'functional', severity: 'minor', check: 'C1', actual: 'Overlaps', files: [png] });
    assert.strictEqual(issue.status, 200, issue.text);
    const done = await request('POST', '/api/finish', { ticket: 'ABC-101' });
    assert.strictEqual(done.status, 200, done.text);
    assert.match(done.json.output, /REJECT|ACCEPT|NEEDS HUMAN/);
    assert.ok(progress(batch).tickets['ABC-101'].verdict);
    assert.strictEqual((await request('POST', '/api/report', { ticket: 'ABC-101' })).status, 200);
    assert.ok(fs.existsSync(path.join(batch, 'report.md')));
  } finally {
    server.close();
  }
  // Without --record the server stays read-only.
  const plain = uat.createServer(batch);
  await new Promise(r => plain.listen(0, '127.0.0.1', r));
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: plain.address().port, path: '/api/check', method: 'POST' }, r => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
      req.on('error', reject); req.end('{}');
    });
    assert.strictEqual(res, 405);
  } finally { plain.close(); }
});

(async () => {
  for (const t of pending) await t();
  console.log(`\n${passed} uat test(s) passed`);
})();
