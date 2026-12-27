'use strict';
// Fixed journey scripts: lint, label matching and a full play on a fake phone.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../runtime/uat-script');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uat-script-'));
const runDir = path.join(root, 'run');
fs.mkdirSync(path.join(runDir, 'rows'), { recursive: true });
const write = (file, data) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
};

// --- Android (Flutter) screens: labels in content-desc, children's lines in the parent.
const node = (desc, bounds, extra = '') =>
  `<node class="android.view.View" package="com.example.app" content-desc="${desc}" text="" resource-id="" enabled="true" bounds="${bounds}" ${extra}/>`;
const page = (...nodes) => `<?xml version="1.0"?><hierarchy width="1080" height="2400">${nodes.join('')}</hierarchy>`;
const tabs = [node('Home', '[0,2200][270,2400]'), node('Cart', '[540,2200][810,2400]'), node('Profile', '[810,2200][1080,2400]')];
const screens = {
  home: page(node('Delivery: RIYADH', '[0,100][1080,200]'), node('Shop by category', '[0,300][1080,400]'),
    node('Search for category, item', '[0,200][1080,300]'), ...tabs),
  pdp: page(node('Glass set 6 pcs 1*2&#10;149&#10;Add to cart', '[0,400][1080,1400]'),
    node('Add to cart', '[100,1200][980,1300]', 'clickable="true"'), ...tabs),
  popup: page(node('Added to cart', '[0,600][1080,700]'), node('View Cart', '[100,800][500,900]'),
    node('Continue shopping', '[580,800][980,900]'), ...tabs),
  cart: page(node('Cart (1 Items)', '[0,100][1080,200]'), node('Glass set 6 pcs 1*2&#10;149', '[0,300][1080,600]'),
    node('Total&#10;159', '[0,1800][1080,1900]'), node('Delete', '[900,300][1000,400]'), ...tabs),
  empty: page(node('Cart (0 Items)', '[0,100][1080,200]'), node('Your cart is empty', '[0,500][1080,600]'), ...tabs),
  profile: page(node('Analytics events (QA)&#10;Dev and stage builds only · 3 recorded', '[0,1500][1080,1600]'), ...tabs),
  viewer: page(node('Clear', '[0,100][300,200]'), node('Copy (personal data masked)', '[400,100][1000,200]'), node('Back', '[0,0][100,100]')),
};
// What each tap leads to.
const go = {
  home: { 'Search for category, item': 'home', Cart: 'cart', Home: 'home', Profile: 'profile' },
  pdp: { 'Add to cart': 'popup', Cart: 'cart', Home: 'home', Profile: 'profile' },
  popup: { 'View Cart': 'cart', 'Continue shopping': 'pdp', Cart: 'cart', Profile: 'profile' },
  cart: { Delete: 'empty', Home: 'home', Cart: 'cart', Profile: 'profile' },
  empty: { Home: 'home', Cart: 'cart', Profile: 'profile' },
  profile: { 'Analytics events (QA)\nDev and stage builds only · 3 recorded': 'viewer', Home: 'home', Cart: 'cart' },
  viewer: { Back: 'profile', 'Copy (personal data masked)': 'viewer', Clear: 'viewer' },
};

function fakePhone(start = 'home') {
  const calls = [];
  let current = start;
  let shots = 0;
  return {
    calls,
    get screen() { return current; },
    set screen(s) { current = s; },
    platform: () => 'android',
    source: () => screens[current],
    tap: (x, y) => {
      const el = S.parseScreen(screens[current]).filter(e => e.cx === x && e.cy === y)[0];
      calls.push(['tap', el ? el.label : `${x},${y}`]);
      if (el && go[current][el.label]) current = go[current][el.label];
    },
    type: (x, y, v) => { calls.push(['type', v.credential ? `credential:${v.credential}` : v.text]); if (v.text === '9100000001') current = 'pdp'; },
    keys: t => calls.push(['keys', t]),
    clearField: () => calls.push(['clear']),
    swipe: d => calls.push(['swipe', d]),
    back: () => calls.push(['back']),
    key: k => calls.push(['key', k]),
    hideKeyboard: () => calls.push(['hideKeyboard']),
    screenshot: name => { shots++; calls.push(['shot', name]); return path.join(runDir, 'screenshots', `${String(shots).padStart(3, '0')}-${name}.png`); },
    tree: name => path.join(runDir, 'trees', `001-${name}.xml`),
    openUrl: u => calls.push(['openUrl', u]),
    clipboard: () => '12:00:01 GA4 add_to_cart {"item_id":"9100000001"}\n',
    importEvents: (text, name) => { calls.push(['import', name, text.length]); return path.join(runDir, 'events', `001-${name}.log`); },
    sleep: () => {},
    launch: () => calls.push(['launch']),
    restart: () => { calls.push(['restart']); current = 'home'; },
  };
}

const labels = {
  en: {
    tab_home: '^Home$', tab_cart: '^Cart$', tab_profile: '^Profile$', search_field: '^Search for category, item$',
    add_to_cart: '^Add to cart$', view_cart: '^View Cart$', cart_title: '^Cart \\(\\d+ Items?\\)', cart_empty: '^Your cart is empty',
    cart_line_delete: '^Delete$', viewer: '^Analytics events \\(QA\\)', viewer_copy: '^Copy \\(personal data masked\\)$',
    viewer_clear: '^Clear$', back: '^Back$', product: '^${data.sku.name}',
  },
  ar: { tab_home: '^الرئيسية$' },
};
const flows = {
  home: [{ launch: true }, { tap: '@tab_home' }],
  'open-pdp': [{ flow: 'home' }, { tap: '@search_field' }, { type: '${arg.sku}', into: null, enter: true }, { waitFor: '@add_to_cart' }],
  'empty-cart': [{ tap: '@tab_cart' }, { repeat: 5, until: '@cart_empty', steps: [{ tap: '@cart_line_delete' }] }],
};
const eventFlows = {
  'events-clear': [{ tap: '@tab_profile' }, { tap: '@viewer', scroll: 2 }, { tap: '@viewer_clear' }, { tap: '@back' }],
  'events-copy': [{ tap: '@tab_profile' }, { tap: '@viewer', scroll: 2 }, { tap: '@viewer_copy' }],
  'events-close': [{ tap: '@back' }, { flow: 'home' }],
};
const data = {
  common: { sku: { id: '9100000001', name: 'Glass set 6 pcs 1*2' }, coupon: { valid: null }, otp: '${env.QC_TEST_OTP_UNSET}' },
  android: { account: { email: 'tester-a@example.com' } },
  ios: { account: { email: 'tester-b@example.com' } },
};
const addToCart = {
  id: 'add-to-cart',
  title: 'Add to cart',
  needs: ['data.sku.id'],
  testData: { Product: '${data.sku.id}', Coupon: '${data.coupon.valid}' },
  setup: [{ flow: 'home' }],
  steps: [
    { flow: 'open-pdp', with: { sku: '${data.sku.id}' } },
    { shot: 'pdp' },
    { tap: '@add_to_cart' },
    { expect: '@view_cart', criterion: 'ABC-200', why: 'the popup offers View Cart' },
    { expectNot: '^Code Applied$', criterion: 'ABC-121', check: 'ui' },
    { shot: 'popup', as: 'ui' },
    { tap: '@view_cart' },
    { expect: '@product', criterion: 'ABC-131' },
    { remember: '^Total', regex: '(\\d+)', as: 'total' },
    { expect: '^Total\\n${vars.total}$', why: 'the total is kept' },
    { type: '', credential: 'password', into: null, only: 'ios' },
    { events: 'capture' },
  ],
  teardown: [{ flow: 'empty-cart' }],
};

try {
  // Data: common, then the platform's block on top.
  const d = S.dataFor(data, 'ios');
  assert.equal(d.account.email, 'tester-b@example.com');
  assert.equal(d.sku.id, '9100000001');

  // Values in a label are literal text; "@a|@b" combines label keys.
  const ctx = { labels, locale: 'en', data: S.dataFor(data, 'android'), args: {}, vars: {} };
  assert.ok(S.labelPattern('@product', ctx).test('Glass set 6 pcs 1*2\n149'));
  assert.ok(!S.labelPattern('@product', ctx).test('Glass set 6 pcs 1112'));
  const either = S.labelPattern('@cart_title|@cart_empty', ctx);
  assert.ok(either.test('Cart (2 Items)') && either.test('Your cart is empty now') && !either.test('Cart'));
  assert.throws(() => S.labelPattern('@tab_cart', { ...ctx, locale: 'ar' }), /no "ar" text/);
  assert.throws(() => S.interpolate('${data.coupon.valid}', ctx), e => e instanceof S.NeedsData && e.ref === 'data.coupon.valid');

  // Matching: the smallest element wins over the Flutter parent that repeats its label.
  const pdp = S.match(S.parseScreen(screens.pdp), { pattern: /^Add to cart$/iu, index: 0 });
  assert.equal(pdp.length, 1);
  assert.deepEqual([pdp[0].cx, pdp[0].cy], [540, 1250]);
  const merged = S.match(S.parseScreen(screens.pdp), { pattern: /Add to cart/iu, index: 0 });
  assert.equal(merged[0].label, 'Add to cart', 'the button before the card that holds its text');
  // Arabic marks in either order: the app's shadda + fatha matches a label
  // typed as fatha + shadda.
  const marks = S.parseScreen(page(node('\u0627\u0644\u062f\u0639\u0645, \u0645\u0635\u063a\u0651\u064e\u0631', '[0,300][1080,400]')));
  assert.equal(S.match(marks, { pattern: S.labelPattern('^\u0627\u0644\u062f\u0639\u0645, \u0645\u0635\u063a\u064e\u0651\u0631$', ctx), index: 0 }).length, 1);
  // One stalled Appium call (curl exit 28) is tried again; a refused one is not.
  let calls = 0;
  assert.equal(S.retryStall(() => { if (++calls === 1) throw Object.assign(new Error('x'), { status: 28, stderr: 'curl: (28) Operation timed out' }); return 'ok'; }), 'ok');
  assert.equal(calls, 2);
  calls = 0;
  assert.throws(() => S.retryStall(() => { calls++; throw Object.assign(new Error('x'), { status: 7, stderr: 'curl: (7) Failed to connect' }); }), /x/);
  assert.equal(calls, 1);
  // Android keyboard state from dumpsys input_method.
  assert.equal(S.imeShown('  mInputShown=true mShowRequested=true'), true);
  assert.equal(S.imeShown('  mInputShown=false'), false);
  // Clearing a field moves the cursor to the end first (a tap can leave it
  // mid-text, so plain deletes kept the start of a pre-filled value).
  const batches = S.clearKeyBatches();
  assert.equal(batches[0][0], '123');
  assert.equal(batches.flat().filter(k => k === '67').length, 60);
  assert(batches.every(b => b.length <= 31));
  // tapAt on Android is an adb touch (no Appium idle wait under a live map);
  // iOS keeps the driver tap.
  assert.deepEqual(S.touchCommand('android', 'emulator-5556', 938, 193), { cmd: 'adb', args: ['-s', 'emulator-5556', 'shell', 'input', 'tap', '938', '193'] });
  assert.deepEqual(S.touchCommand('ios', null, 340, 135), { cmd: 'driver', args: ['tap', '--x', '340', '--y', '135'] });
  // Page source: a busy UI thread ("root AccessibilityNodeInfo" timeout) is
  // asked again; other errors and the last try fail.
  const busy = { value: { error: 'unknown error', message: 'Timed out after 21303ms waiting for the root AccessibilityNodeInfo in the active window.' } };
  let asks = 0;
  let pauses = 0;
  assert.equal(S.pageSource(() => (++asks < 3 ? busy : { value: '<hierarchy/>' }), () => pauses++), '<hierarchy/>');
  assert.deepEqual([asks, pauses], [3, 2]);
  asks = 0;
  assert.throws(() => S.pageSource(() => { asks++; return busy; }), /no page source/);
  assert.equal(asks, 3);
  asks = 0;
  assert.throws(() => S.pageSource(() => { asks++; return { value: { error: 'invalid session id' } }; }), /no page source/);
  assert.equal(asks, 1, 'a lost session is not retried');
  // iOS: accessibility labels, invisible elements dropped.
  const ios = S.parseScreen('<XCUIElementTypeApplication x="0" y="0" width="402" height="874">' +
    '<XCUIElementTypeButton label="Add to cart" name="Add to cart" enabled="true" visible="true" x="20" y="700" width="360" height="50"/>' +
    '<XCUIElementTypeButton label="Hidden" enabled="true" visible="false" x="20" y="100" width="360" height="50"/>');
  assert.deepEqual(ios.map(e => [e.kind, e.label, e.cx, e.cy]), [['Button', 'Add to cart', 200, 725]]);

  // An icon with no label, found inside a labelled card, at its end edge; a
  // check box tapped near its start edge (the right edge in Arabic).
  const icons = page(node('Glass set&#10;149', '[0,300][1080,600]'), node('', '[40,320][100,380]'),
    node('', '[980,320][1040,380]'), node('', '[980,1320][1040,1380]'), node('I agree to the terms', '[0,1000][1080,1100]'));
  const iconPhone = fakePhone();
  iconPhone.source = () => icons;
  const taps = [];
  iconPhone.tap = (x, y) => taps.push([x, y]);
  write('qc.testdata.json', data);
  write('qc.scripts/labels.json', { en: { line: '^Glass set' }, ar: { line: '^Glass set' } });
  write('qc.scripts/icons.json', { steps: [
    { tap: { kind: 'View', within: '@line', pick: 'end' } },
    { tap: { label: '^I agree', at: 'start' } },
    { shot: 'x' }] });
  for (const [locale, want] of [['en', [[1010, 350], [12, 1050]]], ['ar', [[70, 350], [1068, 1050]]]]) {
    taps.length = 0;
    const r = S.play(S.loadProject(root), 'icons', { platform: 'android', locale, device: iconPhone, runDir });
    assert.equal(r.script.outcome, 'done', r.business.note);
    assert.deepEqual(taps, want, locale);
  }
  assert.deepEqual(S.lint(S.loadProject(root)).errors, []);
  fs.rmSync(path.join(root, 'qc.scripts/icons.json'));

  // A step-level "kind" next to a string target narrows the match, like a
  // step-level "index" does: the tab's icon, not its text above it.
  const tabsPage = page(node('Sign in', '[0,400][300,500]'),
    node('Sign in', '[0,500][300,600]').replace('android.view.View', 'android.widget.ImageView'));
  iconPhone.source = () => tabsPage;
  write('qc.scripts/tab.json', { steps: [{ tap: '@tab', kind: 'ImageView' }, { tap: { label: '@tab', kind: 'ImageView' } }] });
  write('qc.scripts/labels.json', { en: { tab: '^Sign in$' }, ar: { tab: '^Sign in$' } });
  taps.length = 0;
  const tabRow = S.play(S.loadProject(root), 'tab', { platform: 'android', locale: 'en', device: iconPhone, runDir });
  assert.equal(tabRow.script.outcome, 'done', tabRow.business.note);
  assert.deepEqual(taps, [[150, 550], [150, 550]], 'both forms tap the ImageView');
  fs.rmSync(path.join(root, 'qc.scripts/tab.json'));

  // "if" with both "see" and "notSee": both must hold.
  write('qc.scripts/both.json', { steps: [
    { if: { see: '@tab', notSee: '@tab' }, then: [{ tapAt: { x: 1, y: 1 } }], else: [{ tapAt: { x: 2, y: 2 } }] },
    { if: { see: '@tab', notSee: '^Nope$' }, then: [{ tapAt: { x: 3, y: 3 } }], else: [{ tapAt: { x: 4, y: 4 } }] },
    { if: { see: '^Nope$', notSee: '^Nope$' }, then: [{ tapAt: { x: 5, y: 5 } }], else: [{ tapAt: { x: 6, y: 6 } }] }] });
  taps.length = 0;
  const bothRow = S.play(S.loadProject(root), 'both', { platform: 'android', locale: 'en', device: iconPhone, runDir });
  assert.equal(bothRow.script.outcome, 'done', bothRow.business.note);
  assert.deepEqual(taps, [[2, 2], [3, 3], [6, 6]], 'see and notSee are both checked');
  fs.rmSync(path.join(root, 'qc.scripts/both.json'));

  // A project on disk: split label and flow files load together.
  write('qc.testdata.json', data);
  write('qc.scripts/labels.json', labels);
  write('qc.scripts/flows.json', flows);
  write('qc.scripts/flows.events.json', eventFlows);
  write('qc.scripts/add-to-cart.json', addToCart);
  const project = S.loadProject(root);
  assert.deepEqual(Object.keys(project.journeys), ['add-to-cart']);
  assert.ok(project.flows['events-copy'] && project.flows.home);

  // Lint: the Arabic run lacks most labels; a missing flow is an error; missing data a warning.
  let res = S.lint(project);
  assert.ok(res.errors.some(e => /label @search_field has no "ar" text/.test(e)), res.errors.join('\n'));
  addToCart.locales = ['en'];
  write('qc.scripts/add-to-cart.json', addToCart);
  res = S.lint(S.loadProject(root));
  assert.deepEqual(res.errors, []);
  write('qc.scripts/broken.json', { steps: [{ flow: 'nope' }, { tap: '@x', type: 'y' }, { shot: 'a', colour: 'red' }] });
  res = S.lint(S.loadProject(root));
  assert.ok(res.errors.some(e => /no flow "nope"/.test(e)));
  assert.ok(res.errors.some(e => /exactly one action/.test(e)));
  assert.ok(res.warnings.some(w => /unknown key "colour"/.test(w)));
  fs.rmSync(path.join(root, 'qc.scripts/broken.json'));
  write('qc.scripts/labels.extra.json', { en: { back: '^Go back$' } });
  assert.throws(() => S.loadProject(root), /label "back" \(en\) is defined twice/);
  fs.rmSync(path.join(root, 'qc.scripts/labels.extra.json'));

  // Play on the fake phone: every check passes, events are captured, teardown empties the cart.
  const phone = fakePhone();
  const log = [];
  const row = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: phone, runDir, log: l => log.push(l) });
  assert.equal(row.key, 'add-to-cart:android:en');
  assert.equal(row.source, 'script');
  assert.equal(row.business.status, 'pass', row.business.note);
  assert.equal(row.ui.status, 'pass');
  assert.deepEqual(row.business.evidence, ['screenshots/001-and-add-to-cart-en-01-pdp.png']);
  assert.deepEqual(row.ui.evidence, ['screenshots/002-and-add-to-cart-en-02-popup.png']);
  assert.equal(row.analytics.log, 'events/001-and-add-to-cart-en.log');
  assert.match(row.business.note, /ok: the popup offers View Cart \[ABC-200\]/);
  assert.match(row.business.note, /ok: the total is kept/);
  assert.equal(row.testData.Product, '9100000001');
  assert.equal(row.testData.Coupon, 'missing (data.coupon.valid)');
  assert.equal(phone.screen, 'empty', 'teardown emptied the cart');
  assert.ok(!phone.calls.some(c => c[0] === 'type' && /credential/.test(c[1])), 'an ios-only step did not run on android');
  assert.equal(row.script.checks.length, 4);

  // A check that fails: the row fails with a screenshot of it, and the journey goes on.
  write('qc.scripts/add-to-cart.json', { ...addToCart, steps: [...addToCart.steps.slice(0, 3),
    { expect: '^Free shipping$', criterion: 'ABC-146', timeout: 0 }, ...addToCart.steps.slice(3)] });
  const failed = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: fakePhone(), runDir });
  assert.equal(failed.business.status, 'fail');
  assert.match(failed.business.note, /FAIL: shows "\^Free shipping\$" \[ABC-146\]/);
  assert.ok(failed.business.evidence.some(f => /fail-ABC-146/.test(f)));
  assert.equal(failed.analytics.log, 'events/001-and-add-to-cart-en.log', 'it went on to the events');

  // A screen that never comes: the journey stops, the row fails, teardown still runs.
  const stuck = fakePhone();
  write('qc.scripts/add-to-cart.json', { ...addToCart, steps: [{ waitFor: '^Never$', timeout: 0 }, { shot: 'x' }] });
  const stopped = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: stuck, runDir });
  assert.equal(stopped.business.status, 'fail');
  assert.equal(stopped.script.outcome, 'failed');
  assert.match(stopped.business.note, /Stopped: "\^Never\$" did not appear/);
  assert.ok(stuck.calls.some(c => c[0] === 'tap' && c[1] === 'Cart'), 'teardown ran');

  // Missing data blocks the row before the first tap, and names what it needs.
  const idle = fakePhone();
  write('qc.scripts/add-to-cart.json', { ...addToCart, needs: ['data.coupon.valid'] });
  const blocked = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: idle, runDir });
  assert.equal(blocked.business.status, 'blocked');
  assert.equal(blocked.needs, 'data.coupon.valid');
  assert.ok(!idle.calls.some(c => c[0] === 'tap' && c[1] === 'Search for category, item'));

  // A secret from the environment that is not set blocks too; it is never typed as "undefined".
  write('qc.scripts/add-to-cart.json', { ...addToCart, steps: [{ type: '${data.otp}', into: null }, { shot: 'x' }] });
  const noOtp = fakePhone();
  const otp = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: noOtp, runDir });
  assert.equal(otp.business.status, 'blocked');
  assert.match(otp.business.note, /needs env\.QC_TEST_OTP_UNSET/);
  assert.ok(!noOtp.calls.some(c => c[0] === 'type'));

  // manual and blocked steps.
  write('qc.scripts/add-to-cart.json', { ...addToCart, steps: [{ shot: 'home' }, { manual: 'check the map pin' }] });
  const manual = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: fakePhone(), runDir });
  assert.equal(manual.business.status, 'blocked');
  assert.match(manual.business.note, /For a person: check the map pin/);
  write('qc.scripts/add-to-cart.json', { ...addToCart, steps: [{ shot: 'home' }, { blocked: 'needs a Google account' }, { tap: '@add_to_cart' }] });
  const gate = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: fakePhone(), runDir });
  assert.equal(gate.script.outcome, 'blocked');
  assert.match(gate.business.note, /Blocked: needs a Google account/);

  // Credentials and keys: a credential is passed by name only; keys mode on Android.
  write('qc.scripts/add-to-cart.json', { ...addToCart, steps: [
    { type: '', credential: 'password', into: null }, { type: '4242', into: null, keys: true, clear: true }, { shot: 'x' }] });
  const typing = fakePhone();
  const lines = [];
  S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: typing, runDir, log: l => lines.push(l) });
  assert.deepEqual(typing.calls.filter(c => ['type', 'keys', 'clear'].includes(c[0])), [['type', 'credential:password'], ['clear'], ['keys', '4242']]);
  assert.ok(!lines.join('\n').includes('4242'), 'typed text is never logged');

  // The CLI writes the row for uat.js observe.
  write('qc.scripts/add-to-cart.json', addToCart);
  process.env.QC_RUN_DIR = runDir;
  const out = [];
  const code = S.main(['run', 'add-to-cart', '--platform', 'android', '--locale', 'en', '--row'], { device: fakePhone(), out: l => out.push(l), root });
  delete process.env.QC_RUN_DIR;
  assert.equal(code, 0, out.join('\n'));
  const saved = JSON.parse(fs.readFileSync(path.join(runDir, 'rows', 'android-add-to-cart-en.json'), 'utf8'));
  assert.equal(saved.key, 'add-to-cart:android:en');
  // Each axis carries an issue-style write-up built from the script's checks.
  assert.match(saved.business.report.summary, /^Add to cart: /);
  assert.ok(saved.business.report.expected.includes('the popup offers View Cart'));
  assert.ok(saved.business.report.rules.some(r => r.ref === 'ABC-200' && r.status === 'pass'));
  assert.ok(saved.ui.report.actual.length > 0);
  assert.equal(S.main(['lint'], { out: () => {}, root }), 0);
  assert.equal(S.main(['run', 'nope', '--platform', 'android', '--locale', 'en'], { device: fakePhone(), out: () => {}, root }) !== 0, true);

  // A restart that also carries "wait" restarts first, then waits.
  write('qc.scripts/add-to-cart.json', { ...addToCart, setup: [], steps: [{ restart: true, wait: 5000 }, { shot: 'after' }], teardown: [] });
  const restarted = fakePhone('cart');
  S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: restarted, runDir });
  assert.ok(restarted.calls.some(c => c[0] === 'restart'), 'restart with wait restarts the app');

  // A manual step in the setup blocks the row instead of playing on.
  write('qc.scripts/add-to-cart.json', { ...addToCart, setup: [{ manual: 'install the app fresh' }], steps: [{ tap: '@add_to_cart' }], teardown: [] });
  const manualSetup = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: fakePhone(), runDir });
  assert.equal(manualSetup.script.outcome, 'blocked');
  assert.match(manualSetup.script.reason, /setup needs a person first: install the app fresh/);

  // "enter" uses the phone's own Return when it has one (a newline on iOS).
  write('qc.scripts/add-to-cart.json', { ...addToCart, setup: [], steps: [{ type: 'pan', into: null, enter: true }, { shot: 'x' }], teardown: [] });
  const base = fakePhone();
  const entering = { ...base, enter: () => base.calls.push(['enter']) };
  S.play(S.loadProject(root), 'add-to-cart', { platform: 'ios', locale: 'en', device: entering, runDir });
  assert.ok(base.calls.some(c => c[0] === 'enter'), 'enter is used');
  assert.ok(!base.calls.some(c => c[0] === 'key'), 'no Android ENTER key on iOS');

  // The project's "ensure-locale" flow runs before every journey.
  write('qc.scripts/flows.locale.json', { 'ensure-locale': [{ note: 'language ${locale} checked' }] });
  write('qc.scripts/add-to-cart.json', { ...addToCart, setup: [], steps: [{ shot: 'x' }], teardown: [] });
  const localeRow = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: fakePhone(), runDir });
  assert.match(localeRow.business.note, /language en checked/);
  fs.rmSync(path.join(root, 'qc.scripts', 'flows.locale.json'));

  // A journey past its time limit stops instead of waiting forever.
  write('qc.scripts/add-to-cart.json', { ...addToCart, timeLimit: 0.0005, setup: [], steps: [{ waitFor: '^Never shown$', timeout: 60000 }], teardown: [] });
  const slow = { ...fakePhone(), sleep: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 10)) };
  const timed = S.play(S.loadProject(root), 'add-to-cart', { platform: 'android', locale: 'en', device: slow, runDir });
  assert.equal(timed.script.outcome, 'failed');
  assert.match(timed.script.reason, /time limit/);

  // A lost Appium session stops the batch: nothing is saved over the earlier
  // row, and the rest of the batch is printed to run again.
  write('qc.scripts/add-to-cart.json', addToCart);
  write('qc.scripts/second.json', { ...addToCart, id: 'second', steps: [{ shot: 'x' }] });
  const keptFile = path.join(runDir, 'rows', 'android-add-to-cart-en.json');
  const kept = fs.readFileSync(keptFile, 'utf8');
  const gone = { ...fakePhone(), source: () => { throw new S.SessionLost('invalid session id'); } };
  const stopOut = [];
  process.env.QC_RUN_DIR = runDir;
  const stopCode = S.main(['run', 'add-to-cart,second', '--platform', 'android', '--locale', 'en', '--row'], { device: gone, out: l => stopOut.push(l), root });
  delete process.env.QC_RUN_DIR;
  assert.equal(stopCode, 2);
  assert.equal(fs.readFileSync(keptFile, 'utf8'), kept, 'the earlier row is not overwritten');
  assert.ok(!fs.existsSync(path.join(runDir, 'rows', 'android-second-en.json')), 'later journeys are not played');
  assert.match(stopOut.join('\n'), /STOPPED: the Appium session is gone[\s\S]*run add-to-cart,second --platform android --locale en --row/);
  fs.rmSync(path.join(root, 'qc.scripts', 'second.json'));

  console.log('uat-script: all assertions passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
