'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../runtime/uat-funnels');
const U = require('../runtime/uat');
const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'uat-flow-'));
const write = (file, data) => fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
const key = 'LOCAL_FLOW';
const checkout = { id: 'checkout', journey:['Confirm purchase'], critical: true, impact: ['price'], steps: [{event:'purchase', once:true}],
  consistent: { sku:['product','cart'] }, totals:['cart'], compare:['cart.total'] };
const defs = [checkout, { id:'search', impact:['filter'], steps:[{event:'search'}] }];
try {
  write('qc.uat.json', {});
  write('qc.funnels.json', {funnels:defs});
  assert.equal(F.catalog(dir).length, 2);
  assert.deepEqual(F.select(defs,'release','filter'), defs);
  assert.deepEqual(F.select(defs,'affected','FILTER'), [defs[1]]);
  assert.deepEqual(F.select(defs,'affected','unknown'), defs);
  assert.deepEqual(F.select(defs,'critical',''), [checkout]);
  assert.throws(() => F.select(defs,'bad',''));
  assert.throws(() => F.select(defs,'failed','',[]));
  const values = {product:{sku:'X'}, cart:{sku:'X',price:100,quantity:2,discount:20,shipping:5,total:185}};
  assert.deepEqual(F.business(checkout,values), {missing:[],problems:[]});
  assert.equal(F.business(checkout,{...values,cart:{...values.cart,sku:'Y',total:190}}).problems.length,2);
  assert.equal(F.business(checkout,{}).missing.length,2);
  const p = U.emptyProgress('batch','uat');
  p.flow = {defs, scope:'checkout', platforms:['android','ios']};
  p.languages = {locales:['en'],rtl:[]};
  p.order = [key];
  const t = p.tickets[key] = U.newTicket(key);
  t.flowRequired = true;
  t.criteria.push({id:'A',text:'Price',source:'brd'});
  write('proof.json',{ok:true});
  t.checks.push({id:'A1',criterion:'A',status:'pass',evidence:['proof.json']});
  assert.equal(U.computeVerdict(t,{dir}).verdict,'NEEDS HUMAN');
  write('progress.json',p);
  const cmd = (...a) => assert.equal(U.main([...a,'--dir',dir]),0);
  const report = () => {
    cmd('finish',key);
    cmd('report');
    return JSON.parse(fs.readFileSync(path.join(dir,'report.json')));
  };
  cmd('plan',key);
  const pass = {status:'pass', evidence:['proof.json']};
  function observe(platform, data, event='purchase') {
    const log = platform + '.log';
    fs.writeFileSync(path.join(dir,log),'QC_EVENT '+JSON.stringify({name:event}));
    write('obs.json',{key:'checkout:'+platform+':en',business:pass,ui:pass,analytics:{log},values:data});
    cmd('observe',key,'--file','obs.json');
  }
  observe('android',values);
  assert.equal(report().tickets[0].verdict,'NEEDS HUMAN');
  observe('ios',values,'other');
  assert.equal(report().funnels[1].analytics,'fail');
  observe('ios',{...values,cart:{...values.cart,discount:10,total:195}});
  assert.equal(report().funnels[0].business,'fail');
  assert.deepEqual(F.select(defs,'failed','',F.previous(dir,'uat')), [checkout]);
  observe('ios',values);
  assert.equal(report().tickets[0].verdict,'ACCEPT');
  assert.throws(() => cmd('publish',key,'--yes'),/cannot publish/);
  fs.unlinkSync(path.join(dir,'ios.log'));
  assert.equal(report().tickets[0].verdict,'NEEDS HUMAN');
  console.log('UAT funnel integration passed');
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
