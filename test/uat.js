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

test('the dashboard escapes text, shows setup first and holds Start while not ready', () => {
  const p = uat.emptyProgress('UAT-ABC-101', 'stage');
  p.order = ['ABC-101'];
  p.tickets['ABC-101'] = { ...uat.newTicket('ABC-101'), title: '<script>alert(1)</script>', status: 'running' };
  p.prereqs = prereqs.evaluate({ root: os.tmpdir(), cfg: {}, tickets: ['ABC-101'], env: {} });
  p.needs.push({ ticket: 'ABC-101', note: 'card "3DS" & <b>', at: '2026-01-01T00:00:00Z', resolved: false });
  const html = dashboard.render(p, {});
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('card &quot;3DS&quot; &amp; &lt;b&gt;'));
  assert.ok(html.indexOf('Run setup') < html.indexOf('Accepted'), 'setup comes before the counters');
  assert.match(html, /<button type="button" disabled/);
  assert.match(html, /Needs a person/);
  assert.match(html, /http-equiv="refresh"/);
  assert.doesNotMatch(html, /https?:\/\//, 'the page loads nothing from the network');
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
  assert.match(html, /C1 badge visible/);
  assert.match(html, /Not linked to a check or issue/);
  assert.match(html, /File missing/);
  assert.match(html, /class="lightbox" id="shot-1"/);
  assert.match(html, /Overall: FAIL/);
  assert.match(html, /<th>Why<\/th>/);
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
    assert.match(home.body, /UAT UAT-ABC-101/);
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

(async () => {
  for (const t of pending) await t();
  console.log(`\n${passed} uat test(s) passed`);
})();
