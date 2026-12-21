'use strict';

// Funnel parsing and checks (runtime/funnel.js). No device needed: the logs
// below are the shapes Firebase, Adjust and the QC event tap print.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const funnel = require('../runtime/funnel.js');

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

test('a cut Firebase line takes its missing values from the upload block of the same event', () => {
  const at = (ts, text) => `         ${ts}  1503 24255 V FA-SVC  : ${text}`;
  const block = (ts, ms, currency) => [
    '    event {', '      name: view_item', `      timestamp_millis: ${ms}`,
    '      param {', '        name: ga_event_origin(_o)', '        string_value: app', '      }',
    '      param {', '        name: currency', `        string_value: ${currency}`, '      }',
    '      param {', '        name: value', '        double_value: 149.0', '      }',
    '      param {', '        name: items', '        param {', '          param {',
    '            name: item_id', '            string_value: 9100116075', '          }', '        }', '      }',
    '    }',
  ].map(l => at(ts, l));
  const cutLine = ts => at(ts, 'Logging event: origin=app,name=view_item,params=Bundle[{origin=plp, ga_event_origin(_o)=app, ga_scr');
  const log = [
    at('1797857000.000', '  user_property {'), at('1797857000.000', '    name: currency'), at('1797857000.000', '    string_value: USD'), at('1797857000.000', '  }'),
    cutLine('1797857374.357'),
    cutLine('1797857390.000'),
    ...block('1797857375.221', 1797857374329, 'SAR'),
    ...block('1797857375.300', 1797857300000, 'EUR'),
  ].join('\n');
  const blocks = funnel.uploadBlocks(log.split('\n'));
  assert.strictEqual(blocks.length, 2, 'only event blocks, not user properties');
  assert.match(blocks[0].params.items, /item_id=9100116075/);
  const events = funnel.parseEvents(log);
  assert.strictEqual(events.length, 2, 'upload blocks fill events, they are not events of their own');
  assert.deepStrictEqual([events[0].params.currency, events[0].params.value, events[0].params.origin], ['SAR', '149.0', 'plp']);
  assert.ok(!events[0].cut && events[0].filledFromUpload);
  assert.ok(events[1].cut, 'no block within a few seconds: the second line stays cut');
  const f = { id: 'v', steps: [{ event: 'view_item', params: { currency: 'SAR', value: '*' } }] };
  assert.strictEqual(funnel.verify(f, events).status, 'PASS');
  assert.strictEqual(funnel.verify({ id: 'v', steps: [{ event: 'view_item', params: { currency: 'USD' } }] }, events.slice(0, 1)).status, 'FAIL', 'a value from the block that is wrong still fails');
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

console.log(`\n${passed} funnel test(s) passed`);
