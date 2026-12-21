'use strict';

// Funnel parsing and checks (runtime/funnel.js). No device needed: the logs
// below are the shapes Firebase, Adjust and the QC event tap print.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const funnel = require('../runtime/funnel.js');
const device = require('../runtime/device.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`not ok - ${name}\n${err.stack}`);
    process.exitCode = 1;
  }
}

const LOG = [
  '1700000000.100  1234  1234 V FA-SVC  : Logging event (FE): view_item(_vi), Bundle[{item_id=SKU1, currency=USD, value=10.0}]',
  '1700000001.000  1234  1234 V FA-SVC  : Logging event (FE): screen_view(_vs), Bundle[{firebase_screen=Cart}]',
  '1700000001.500  1234  1234 V FA-SVC  : Logging event (FE): screen_view(_vs), Bundle[{firebase_screen=Cart}]',
  '1700000002.000  1234  1234 I flutter : QC_EVENT {"name":"add_to_cart","params":{"item_id":"SKU1","marketplace_flag":"true"},"sdk":"ga4"}',
  '1700000003.000  1234  1234 D Adjust  : Event token: abc123',
  '1700000004.000  1234  1234 V FA-SVC  : Logging event (FE): begin_checkout(_bc), Bundle[{items=[Bundle[{item_id=SKU1}]], value=10.0}]',
  '1700000005.000  1234  1234 V FA-SVC  : Logging event (FE): purchase(_p), Bundle[{currency=USD, value=10.0, transaction_id=T1}]',
].join('\n');

const DEFS = {
  funnels: [
    {
      id: 'checkout',
      name: 'Browse to purchase',
      steps: [
        { event: 'view_item', params: { item_id: '*' } },
        { event: 'add_to_cart', params: { marketplace_flag: { oneOf: ['true', 'false'] } } },
        { event: 'add_shipping_info', optional: true },
        { event: 'begin_checkout' },
        { event: 'purchase', params: { currency: 'USD', transaction_id: { pattern: '^T\\d+$' } }, once: true },
      ],
    },
    {
      id: 'no-dup-screens',
      steps: [{ event: 'view_item' }],
      noDuplicates: ['screen_view'],
    },
    {
      id: 'no-refund',
      steps: [{ event: 'purchase' }],
      forbid: [{ event: 'refund' }, { event: 'purchase', params: { currency: 'EUR' } }],
    },
    {
      id: 'needs-cart-session',
      steps: [{ event: 'add_to_cart', params: { session_id: '*' } }],
    },
  ],
};

test('parses Firebase, the QC tap and Adjust with a token map', () => {
  const events = funnel.parseEvents(LOG, { tokens: { abc123: 'adjust_add_to_cart' } });
  assert.deepStrictEqual(events.map(e => e.name), ['view_item', 'screen_view', 'screen_view', 'add_to_cart', 'adjust_add_to_cart', 'begin_checkout', 'purchase']);
  assert.strictEqual(events[0].params.item_id, 'SKU1');
  assert.strictEqual(events[3].params.marketplace_flag, 'true');
  assert.strictEqual(events[0].ts, 1700000000.1);
  assert.ok(events[5].params.items.includes('SKU1'));
});

test('an unknown Adjust token keeps its token', () => {
  const events = funnel.parseEvents('Adjust: Event token: zzz999');
  assert.strictEqual(events[0].name, 'adjust:zzz999');
});

test('bundles split only at the top level', () => {
  assert.deepStrictEqual(funnel.parseBundle('a=1, b=[x, y], c={d=2}'), { a: '1', b: '[x, y]', c: '{d=2}' });
});

test('a Firebase line cut by logcat keeps the values before the cut, and what was cut is unknown, not wrong', () => {
  const cut = (name, bundle) => `1797859159.917  1503 28768 V FA-SVC  : Logging event: origin=app,name=${name},params=Bundle[{${bundle}`;
  const log = [
    cut('language_change', 'language=en, ga_event_origin(_o)=app, ga_screen(_sn)=/pr'),
    cut('begin_checkout', 'ga_event_origin(_o)=app, ga_screen_class(_sc)=MainActivity, ga_scr'),
  ].join('\n');
  const events = funnel.parseEvents(log);
  assert.deepStrictEqual(events[0].params, { language: 'en', ga_event_origin: 'app' }, 'the shortened last value is dropped');
  assert.ok(events[0].cut);
  assert.strictEqual(funnel.verify({ id: 'l', steps: [{ event: 'language_change', params: { language: 'en' } }] }, events).status, 'PASS');
  assert.strictEqual(funnel.verify({ id: 'l', steps: [{ event: 'language_change', params: { language: 'ar' } }] }, events).status, 'FAIL', 'a value that is there and wrong still fails');
  const r = funnel.verify({ id: 'c', steps: [{ event: 'language_change' }, { event: 'begin_checkout', params: { currency: 'SAR' } }] }, events);
  assert.strictEqual(r.status, 'BLOCKED');
  assert.match(r.unreadable[0], /begin_checkout at line 2: the log line is cut off before currency/);
  assert.strictEqual(r.violations.length, 0);
  assert.strictEqual(funnel.verify({ id: 'm', steps: [{ event: 'begin_checkout' }, { event: 'purchase' }] }, events).status, 'FAIL', 'a step not sent still fails');
});

// Upload blocks: Firebase's full copy of each event, used when a line was cut.
const fa = (ts, text) => `         ${ts}  1503 24255 V FA-SVC  : ${text}`;
const cutLine = (ts, name = 'view_item') => fa(ts, `Logging event: origin=app,name=${name},params=Bundle[{origin=plp, ga_event_origin(_o)=app, ga_scr`);
function upload(ts, { app = 'com.shop.dev', ms, name = 'view_item', currency = 'SAR', itemId = '9100116075', extra = [] } = {}) {
  return [
    '  bundle {', `    app_id: ${app}`,
    '    user_property {', '      name: first_open_time', '      int_value: 1797800000000', '    }',
    '    event {', `      name: ${name}`, `      timestamp_millis: ${ms}`,
    '      param {', '        name: ga_event_origin(_o)', '        string_value: app', '      }',
    '      param {', '        name: currency', `        string_value: ${currency}`, '      }',
    '      param {', '        name: value', '        double_value: 149.0', '      }',
    '      param {', '        name: items', '        param {', '          param {',
    '            name: item_id', `            string_value: ${itemId}`, '          }',
    '          param {', '            name: price', '            double_value: 149.0', '          }', '        }', '      }',
    ...extra,
    '    }', '  }',
  ].map(l => fa(ts, l));
}

test('upload blocks keep their app, Bundle-style items, inline params, and no user properties', () => {
  const lines = upload('1797857375.221', { ms: 1797857374329, extra: ['      param { name: origin string_value: home }'] });
  const [b] = funnel.uploadBlocks(lines);
  assert.strictEqual(b.app, 'com.shop.dev');
  assert.strictEqual(b.params.items, '[Bundle[{item_id=9100116075, price=149.0}]]', 'same shape as a Bundle line');
  assert.strictEqual(b.params.origin, 'home', 'a one-line param is read');
  assert.ok(!('first_open_time' in b.params), 'user properties are not event values');
  assert.deepStrictEqual(Object.keys(b.params).sort(), ['currency', 'ga_event_origin', 'items', 'origin', 'value']);
});

test('a cut line is filled from the closest block of the same event from this app, within 5 seconds', () => {
  const log = [cutLine('1797857374.357'), ...upload('1797857375.221', { ms: 1797857374329 })].join('\n');
  const [e] = funnel.parseEvents(log, { apps: ['com.shop.dev'] });
  assert.deepStrictEqual([e.params.currency, e.params.value, e.params.origin, e.cut], ['SAR', '149.0', 'plp', false]);
  const f = id => ({ id: 'v', steps: [{ event: 'view_item', params: { 'items.item_id': id, currency: 'SAR' } }] });
  assert.strictEqual(funnel.verify(f('9100116075'), [e]).status, 'PASS', 'nested item ids are checkable');
  assert.strictEqual(funnel.verify(f('910011607'), [e]).status, 'FAIL', 'a prefix of an item id is not a match');
  assert.strictEqual(funnel.verify({ id: 'v', steps: [{ event: 'view_item', params: { currency: 'USD' } }] }, [e]).status, 'FAIL');
  // Just over 5 seconds away, and unused: the line stays cut.
  const far = funnel.parseEvents([cutLine('1797857374.357'), ...upload('1797857380.000', { ms: 1797857379400 })].join('\n'), { apps: ['com.shop.dev'] });
  assert.ok(far[0].cut && !far[0].filledFromUpload);
});

test('blocks from another app never fill a line, and an unknown mix of apps fills nothing', () => {
  const log = [cutLine('1797857374.357'), ...upload('1797857374.400', { app: 'com.other.app', ms: 1797857374350, currency: 'USD' }),
    ...upload('1797857376.000', { ms: 1797857373000 })].join('\n');
  const [e] = funnel.parseEvents(log, { apps: ['com.shop.dev'] });
  assert.strictEqual(e.params.currency, 'SAR', 'the closer block is from another app and is skipped');
  assert.ok(funnel.parseEvents(log)[0].cut, 'with no app list and two apps in the log, nothing is guessed');
  const one = [cutLine('1797857374.357'), ...upload('1797857375.221', { ms: 1797857374329 })].join('\n');
  assert.strictEqual(funnel.parseEvents(one)[0].params.currency, 'SAR', 'one app in the log is safe without a list');
});

test('two cut lines of the same event each get their own block, in order, without crossing', () => {
  // Event A at .000 can use either block; event B at 3.000 can only use the block at 3.100.
  // A's nearest block is the first one; B's only block is the second.
  const log = [cutLine('1797857370.000'), cutLine('1797857373.000'),
    ...upload('1797857374.000', { ms: 1797857370900, itemId: 'A' }), ...upload('1797857374.100', { ms: 1797857373100, itemId: 'B' })].join('\n');
  const [a, b] = funnel.parseEvents(log, { apps: ['com.shop.dev'] });
  assert.match(a.params.items, /item_id=A\b/);
  assert.match(b.params.items, /item_id=B\b/);
  // D is 0.1 s from X, but X was logged for C: pairing D with X (closest first) would cross C and D.
  const tight = [cutLine('1797857370.000'), cutLine('1797857372.000'),
    ...upload('1797857376.000', { ms: 1797857371900, itemId: 'X' }), ...upload('1797857376.100', { ms: 1797857374600, itemId: 'Y' })].join('\n');
  const [c, d] = funnel.parseEvents(tight, { apps: ['com.shop.dev'] });
  assert.ok(!c.cut && !d.cut, 'both filled');
  assert.match(c.params.items, /item_id=X\b/);
  assert.match(d.params.items, /item_id=Y\b/);
});

test('a value cut inside the block stays unknown instead of filling a shortened value', () => {
  const long = 'x'.repeat(400);
  const lines = upload('1797857375.221', { ms: 1797857374329, extra: ['      param {', '        name: item_name', `        string_value: ${long}`, '      }'] })
    .map(l => (l.includes('string_value: xxx') ? l.slice(0, 240) : l));
  const log = [cutLine('1797857374.357'), ...lines].join('\n');
  const [e] = funnel.parseEvents(log, { apps: ['com.shop.dev'] });
  assert.ok(!('item_name' in e.params), 'no clipped value');
  assert.ok(e.cut, 'the event still has an unknown value');
  assert.strictEqual(e.params.currency, 'SAR', 'the other values are filled');
  const r = funnel.verify({ id: 'v', steps: [{ event: 'view_item', params: { item_name: '*' } }] }, [e]);
  assert.strictEqual(r.status, 'BLOCKED');
});

test('event collection keeps whole lines; display still shortens them', () => {
  const line = `x ${'y'.repeat(600)} token=abc123`;
  assert.strictEqual(device.redactLine(line).length, 240);
  const kept = device.redactLine(line, { max: 16000 });
  assert.ok(kept.length > 600 && kept.endsWith('token=[redacted]'));
});

test('expected values: literal, any, absent, oneOf, pattern', () => {
  const m = (expected, value) => funnel.valueMatches(expected, value === undefined ? {} : { k: value }, 'k');
  assert.ok(m(10, '10'));
  assert.ok(m('*', 'x'));
  assert.ok(!m('*', ''));
  assert.ok(!m('*', undefined));
  assert.ok(m({ absent: true }, undefined));
  assert.ok(!m({ absent: true }, '1'));
  assert.ok(m({ oneOf: ['a', 'b'] }, 'b'));
  assert.ok(m({ pattern: '^T\\d+$' }, 'T12'));
});

test('the checkout funnel passes in order, skipping an optional step', () => {
  const events = funnel.parseEvents(LOG);
  const r = funnel.verify(DEFS.funnels[0], events);
  assert.strictEqual(r.status, 'PASS', JSON.stringify(r, null, 2));
  assert.strictEqual(r.steps.find(s => s.event === 'add_shipping_info').status, 'skipped');
});

test('a duplicate event within the window fails noDuplicates', () => {
  const r = funnel.verify(DEFS.funnels[1], funnel.parseEvents(LOG));
  assert.strictEqual(r.status, 'FAIL');
  assert.ok(r.violations.some(v => /screen_view/.test(JSON.stringify(v))));
});

test('forbidden events fail only when they match', () => {
  const ok = funnel.verify(DEFS.funnels[2], funnel.parseEvents(LOG));
  assert.strictEqual(ok.status, 'PASS');
  const bad = funnel.verify(DEFS.funnels[2], funnel.parseEvents(`${LOG}\nQC_EVENT {"name":"refund","params":{}}`));
  assert.strictEqual(bad.status, 'FAIL');
});

test('a missing parameter fails the step and names it', () => {
  const r = funnel.verify(DEFS.funnels[3], funnel.parseEvents(LOG));
  assert.strictEqual(r.status, 'FAIL');
  assert.ok(JSON.stringify(r.steps).includes('session_id'));
});

test('once: a second purchase fails', () => {
  const twice = `${LOG}\n1700000009.000 1 1 V FA-SVC : Logging event (FE): purchase(_p), Bundle[{currency=USD, value=10.0, transaction_id=T1}]`;
  const r = funnel.verify(DEFS.funnels[0], funnel.parseEvents(twice));
  assert.strictEqual(r.status, 'FAIL');
});

test('definitions are validated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-funnel-'));
  const file = path.join(dir, 'f.json');
  fs.writeFileSync(file, JSON.stringify({ funnels: [{ id: 'a', steps: [] }] }));
  assert.throws(() => funnel.loadDefs(file), /no steps/);
  fs.writeFileSync(file, JSON.stringify({ funnels: [{ id: 'a', steps: [{ event: 'x' }] }, { id: 'a', steps: [{ event: 'y' }] }] }));
  assert.throws(() => funnel.loadDefs(file), /twice/);
});

test('the example funnels file loads', () => {
  const list = funnel.loadDefs(path.join(__dirname, '..', 'qc.funnels.example.json'));
  assert.ok(list.length >= 2);
});

test('CLI verify exits 0 on PASS and 3 on FAIL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-funnel-'));
  fs.writeFileSync(path.join(dir, 'defs.json'), JSON.stringify(DEFS));
  fs.writeFileSync(path.join(dir, 'events.log'), LOG);
  const run = id => cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'runtime', 'funnel.js'), 'verify', '--funnel', id, '--log', 'events.log', '--defs', 'defs.json'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(run('checkout').status, 0);
  assert.strictEqual(run('no-dup-screens').status, 3);
  assert.strictEqual(run('nope').status, 1);
});

// An in-app viewer export: GA4, WebEngage and Adjust records, newest first.
const VIEWER = [
  { time: '2026-12-21T10:00:03.000Z', platform: 'Adjust', kind: 'event', name: 'Ecommerce Purchase', token: 'gjh24l', values: { revenue: 39 } },
  { time: '2026-12-21T10:00:02.500Z', platform: 'WebEngage', kind: 'event', name: 'Checkout Completed', values: { 'Transaction Id': 'NWED1' } },
  { time: '2026-12-21T10:00:02.000Z', platform: 'GA4', kind: 'event', name: 'purchase', values: { transaction_id: 'NWED1', value: 39 } },
  { time: '2026-12-21T10:00:01.000Z', platform: 'WebEngage', kind: 'event', name: 'Checkout Started', values: {} },
  { time: '2026-12-21T10:00:00.500Z', platform: 'GA4', kind: 'event', name: 'begin_checkout', values: {} },
  { time: '2026-12-21T09:59:00.000Z', platform: 'WebEngage', kind: 'user', name: 'userLogin', values: { userId: 'a***@x.com' } },
];

test('a viewer export becomes QC_EVENT lines, oldest first, every SDK kept', () => {
  // Pretty-printed objects one after another, as the viewer's Copy gives them.
  const text = VIEWER.map(r => JSON.stringify(r, null, 2)).join('\n');
  const lines = funnel.importViewer(text);
  assert.strictEqual(lines.length, 6);
  const events = funnel.parseEvents(lines.join('\n'));
  assert.deepStrictEqual(events.map(e => `${e.source}:${e.kind}:${e.name}`), [
    'webengage:user:userLogin', 'ga4:event:begin_checkout', 'webengage:event:Checkout Started',
    'ga4:event:purchase', 'webengage:event:Checkout Completed', 'adjust:event:Ecommerce Purchase',
  ]);
  assert.strictEqual(events[5].params.event_token, 'gjh24l');
  // Values are kept: event parameters as they are, personal ones redacted.
  assert.strictEqual(events[3].params.transaction_id, 'NWED1');
  assert.strictEqual(Number(events[3].params.value), 39);
  assert.strictEqual(Number(events[5].params.revenue), 39);
  assert.strictEqual(events[4].params['Transaction Id'], 'NWED1');
  assert.strictEqual(events[0].params.userId, '<redacted, 10 characters>');
  assert.strictEqual(events[1].ts, Date.parse('2026-12-21T10:00:00.500Z') / 1000);
  // A JSON array works as well.
  assert.strictEqual(funnel.importViewer(JSON.stringify(VIEWER)).length, 6);
});

test('steps are in order per SDK and kind, not across SDKs', () => {
  const events = funnel.parseEvents(funnel.importViewer(JSON.stringify(VIEWER)).join('\n'));
  const f = { id: 'order', steps: [
    { event: 'Checkout Started', source: 'webengage' },
    { event: 'Checkout Completed', source: 'webengage', once: true },
    { event: 'begin_checkout', source: 'ga4' },
    { event: 'purchase', source: 'ga4', once: true },
    { event: 'Ecommerce Purchase', source: 'adjust', once: true },
    { event: 'userLogin', source: 'webengage', kind: 'user' },
  ] };
  const r = funnel.verify(f, events);
  assert.strictEqual(r.status, 'PASS', r.violations.join('; '));
  // Within one SDK the order still counts.
  const wrong = { id: 'w', steps: [{ event: 'purchase', source: 'ga4' }, { event: 'begin_checkout', source: 'ga4' }] };
  assert.strictEqual(funnel.verify(wrong, events).status, 'FAIL');
  // A user call never stands in for an event of the same name, nor the other way.
  assert.strictEqual(funnel.verify({ id: 'k', steps: [{ event: 'userLogin', source: 'webengage' }] }, events).status, 'FAIL');
  // A funnel-wide source applies to steps without one, and to forbid rules.
  assert.strictEqual(funnel.verify({ id: 's', source: 'adjust', steps: [{ event: 'purchase' }] }, events).status, 'FAIL');
  assert.strictEqual(funnel.verify({ id: 's', source: 'ga4', steps: [{ event: 'purchase' }], forbid: [{ event: 'Checkout Completed' }] }, events).status, 'PASS');
  // once counts per SDK: GA4 purchase once, though other SDKs report the order too.
  const twice = events.concat([{ ...events[3], line: 99 }]);
  assert.match(funnel.verify({ id: 'o', steps: [{ event: 'purchase', source: 'ga4', once: true }] }, twice).violations.join(), /fired 2 times/);
});

test('a journey without analytics sets "events": false and lists no steps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-funnel-'));
  const file = path.join(dir, 'f.json');
  fs.writeFileSync(file, JSON.stringify({ funnels: [{ id: 'first-launch', events: false }] }));
  assert.strictEqual(funnel.loadDefs(file).length, 1);
  fs.writeFileSync(file, JSON.stringify({ funnels: [{ id: 'first-launch', events: false, steps: [{ event: 'x' }] }] }));
  assert.throws(() => funnel.loadDefs(file), /sets "events": false but lists steps/);
  fs.writeFileSync(file, JSON.stringify({ funnels: [{ id: 'a' }] }));
  assert.throws(() => funnel.loadDefs(file), /set "events": false/);
});

test('CLI import writes the converted log and counts records per SDK', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-funnel-'));
  fs.writeFileSync(path.join(dir, 'copy.txt'), VIEWER.map(r => JSON.stringify(r)).join(''));
  const run = cp.spawnSync(process.execPath, [path.join(__dirname, '..', 'runtime', 'funnel.js'), 'import', 'copy.txt', '--out', 'out.log'], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
  assert.match(run.stdout, /6 records \(webengage 3, ga4 2, adjust 1\)/);
  // The file holds the converted records, not only six lines.
  const written = funnel.parseEvents(fs.readFileSync(path.join(dir, 'out.log'), 'utf8'));
  const expected = funnel.parseEvents(funnel.importViewer(JSON.stringify(VIEWER)).join('\n'));
  const shape = list => list.map(e => ({ name: e.name, source: e.source, kind: e.kind, params: e.params, ts: e.ts }));
  assert.deepStrictEqual(shape(written), shape(expected));
  assert.strictEqual(written[3].params.transaction_id, 'NWED1');
  assert.ok(!fs.readFileSync(path.join(dir, 'out.log'), 'utf8').includes('a***@x.com'));
  assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
});

test('numbered logs never overwrite each other, gaps included', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-funnel-'));
  fs.writeFileSync(path.join(dir, '001-a.log'), 'one\n');
  fs.writeFileSync(path.join(dir, '003-b.log'), 'three\n');
  const file = funnel.writeNumbered(dir, 'b', 'four\n');
  assert.strictEqual(path.basename(file), '004-b.log');
  assert.strictEqual(fs.readFileSync(path.join(dir, '003-b.log'), 'utf8'), 'three\n');
  // A name taken meanwhile (another import) moves on to the next number.
  fs.writeFileSync(path.join(dir, '005-c.log'), 'five\n');
  const next = funnel.writeNumbered(dir, 'c', 'six\n');
  assert.strictEqual(path.basename(next), '006-c.log');
  assert.strictEqual(fs.readFileSync(path.join(dir, '005-c.log'), 'utf8'), 'five\n');
  assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
  funnel.writeWhole(path.join(dir, 'whole.log'), 'all\n');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'whole.log'), 'utf8'), 'all\n');
});

test('viewer records without a readable time go last, in export order', () => {
  const mixed = [
    { time: '2026-12-21T10:00:05Z', platform: 'GA4', name: 'c' },
    { time: 'later', platform: 'GA4', name: 'x' },
    { time: '2026-12-21T10:00:01Z', platform: 'GA4', name: 'a' },
    { platform: 'GA4', name: 'y' },
    { time: '2026-12-21T10:00:03Z', platform: 'GA4', name: 'b' },
  ];
  const names = funnel.parseEvents(funnel.importViewer(JSON.stringify(mixed)).join('\n')).map(e => e.name);
  assert.deepStrictEqual(names, ['a', 'b', 'c', 'x', 'y']);
});

test('user records with personal values are redacted, other values kept', () => {
  const recs = [
    { time: '2026-12-21T10:00:00Z', platform: 'WebEngage', kind: 'user', name: 'setUserEmail', values: { email: 'q@x.com' } },
    { time: '2026-12-21T10:00:01Z', platform: 'WebEngage', kind: 'user', name: 'setUserFirstName', values: { 'first name': 'Sara' } },
    { time: '2026-12-21T10:00:02Z', platform: 'GA4', kind: 'user', name: 'setUserProperty', values: { city: 'Riyadh' } },
    { time: '2026-12-21T10:00:03Z', platform: 'WebEngage', kind: 'user', name: 'setPushToken', values: { token: '<152 characters>' } },
    { time: '2026-12-21T10:00:04Z', platform: 'GA4', kind: 'event', name: 'login', values: { method: 'email', contact: 'q@x.com' } },
  ];
  const text = funnel.importViewer(JSON.stringify(recs)).join('\n');
  assert.ok(!text.includes('q@x.com') && !text.includes('Sara'));
  const e = funnel.parseEvents(text);
  assert.strictEqual(e[0].params.email, '<redacted, 7 characters>');
  assert.strictEqual(e[1].params['first name'], '<redacted, 4 characters>');
  assert.strictEqual(e[2].params.city, 'Riyadh');
  assert.strictEqual(e[3].params.token, '<152 characters>');
  assert.strictEqual(e[4].params.method, 'email');
  // A redacted value is still there for a "*" step.
  assert.strictEqual(funnel.verify({ id: 'u', steps: [{ event: 'setUserEmail', kind: 'user', params: { email: '*' } }] }, e).status, 'PASS');
});

test('a record satisfies one step only, and unsourced steps are ordered per SDK', () => {
  const ev = (name, source, line) => ({ name, source, kind: 'event', params: {}, line, ts: null });
  // One GA4 add_to_cart can't satisfy a sourced and an unsourced step both.
  const one = [ev('add_to_cart', 'ga4', 1)];
  const both = { id: 'b', steps: [{ event: 'add_to_cart', source: 'ga4' }, { event: 'add_to_cart' }] };
  assert.strictEqual(funnel.verify(both, one).status, 'FAIL');
  // An unsourced step can't take a later record and leave a sourced step the earlier one.
  const reversed = [ev('purchase', 'ga4', 1), ev('begin_checkout', 'ga4', 2)];
  const mixed = { id: 'm', steps: [{ event: 'begin_checkout' }, { event: 'purchase', source: 'ga4' }] };
  assert.strictEqual(funnel.verify(mixed, reversed).status, 'FAIL');
  // Unsourced steps in order within each SDK pass, though SDKs interleave.
  const inter = [ev('Checkout Completed', 'webengage', 1), ev('begin_checkout', 'ga4', 2)];
  const steps = { id: 'i', steps: [{ event: 'begin_checkout' }, { event: 'Checkout Completed' }] };
  assert.strictEqual(funnel.verify(steps, inter).status, 'PASS');
  // But within one SDK the order counts.
  const same = [ev('Checkout Completed', 'webengage', 1), ev('Checkout Started', 'webengage', 2)];
  assert.strictEqual(funnel.verify({ id: 's', steps: [{ event: 'Checkout Started' }, { event: 'Checkout Completed' }] }, same).status, 'FAIL');
});

test('once and noDuplicates count within one SDK', () => {
  const ev = (source, line) => ({ name: 'purchase', source, kind: 'event', params: { v: 1 }, line, ts: 100 + line / 10 });
  const log = [ev('ga4', 1), ev('webengage', 2)];
  assert.strictEqual(funnel.verify({ id: 'o', steps: [{ event: 'purchase', once: true }] }, log).status, 'PASS');
  assert.strictEqual(funnel.verify({ id: 'n', steps: [{ event: 'purchase' }], noDuplicates: ['purchase'] }, log).status, 'PASS');
  const dup = log.concat([ev('ga4', 3)]);
  assert.match(funnel.verify({ id: 'o', steps: [{ event: 'purchase', once: true }] }, dup).violations.join(), /purchase \(ga4\) fired 2 times/);
  assert.match(funnel.verify({ id: 'n', steps: [{ event: 'purchase' }], noDuplicates: ['purchase'] }, dup).violations.join(), /sent twice at lines 1 and 3/);
});

test('browser captures named "web" count as GA4', () => {
  const e = [{ name: 'add_to_cart', source: 'web', kind: 'event', params: {}, line: 1, ts: null }];
  assert.strictEqual(funnel.verify({ id: 'w', steps: [{ event: 'add_to_cart', source: 'ga4' }] }, e).status, 'PASS');
});

console.log(`\n${passed} funnel test(s) passed`);
