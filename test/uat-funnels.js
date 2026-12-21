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
  const loaded = F.catalog(dir);
  assert.deepEqual(loaded.map(f => [f.id, f.critical]), [['checkout', true], ['search', false]]);
  assert.deepEqual(F.select(loaded,'release','filter').map(f => f.id), ['checkout','search']);
  assert.deepEqual(F.select(loaded,'affected','FILTER').map(f => f.id), ['search']);
  assert.deepEqual(F.select(loaded,'affected','unknown').map(f => f.id), ['checkout','search']);
  assert.deepEqual(F.select(loaded,'critical','').map(f => f.id), ['checkout']);
  // A malformed impact list is reported, not a TypeError at startup.
  write('qc.funnels.json', {funnels:[{...checkout, impact:['price', 3]}]});
  assert.throws(() => F.catalog(dir), /impact must be a list of words/);
  write('qc.funnels.json', {funnels:defs});
  // `device` rows only for funnels that allow a native platform.
  const webOnly = {id:'web', platforms:['web'], steps:[{event:'x'}]};
  const androidOnly = {id:'app', platforms:['android'], steps:[{event:'x'}]};
  assert.deepEqual(F.plan({key:'K',title:'',criteria:[]}, {defs:[webOnly, androidOnly], scope:'all', platforms:['device','web']}, ['en']).map(r => r.key),
    ['web:web:en', 'app:device:en']);
  assert.deepEqual(F.platformsFor([webOnly], 'all', ['android','web']), ['web']);
  // Funnel drafting: no secrets, no shell, writes need approval.
  const R = require('../cli/run');
  const env = R.draftEnv({PATH:'/bin', JIRA_API_TOKEN:'t', QC_CRED_DEV_PASSWORD:'p', QC_WEB_SECRET:'s', GITHUB_TOKEN:'g', ANTHROPIC_API_KEY:'a', HOME:'/h'});
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY','HOME','PATH']);
  assert.deepEqual(R.draftCommand('claude','P').argv, ['--tools','Read,Glob,Grep,Write','--permission-mode','default','P']);
  assert.deepEqual(R.draftCommand('codex','P').argv.slice(0,4), ['--sandbox','read-only','--ask-for-approval','untrusted']);
  assert.equal(R.draftCommand('custom','P'), null);
  // Browser-only is judged from the funnels that get rows.
  assert.equal(R.webOnlyFlow({defs:[webOnly], scope:'all', platforms:['android','web']}), true);
  assert.equal(R.webOnlyFlow({defs:[webOnly, androidOnly], scope:'all', platforms:['android','web']}), false);
  // A missing comparison value matters only when another platform can be compared.
  const solo = {id:'checkout', platform:'android', locale:'en', key:'checkout:android:en', values:{}};
  assert.deepEqual(F.compare([solo], [checkout]), []);
  assert.equal(F.compare([solo, {...solo, platform:'ios', key:'checkout:ios:en', values:{cart:{total:1}}}], [checkout]).length, 1);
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
  const pass = platform => {
    write('proof-' + platform + '.json', {ok:true});
    return {status:'pass', evidence:['proof-' + platform + '.json']};
  };
  function observe(platform, data, event='purchase', extra={}) {
    const log = platform + '.log';
    fs.writeFileSync(path.join(dir,log),'QC_EVENT '+JSON.stringify({name:event}));
    write('obs.json',{key:'checkout:'+platform+':en',business:pass(platform),ui:pass(platform),analytics:{log},values:data,...extra});
    cmd('observe',key,'--file','obs.json');
  }
  observe('android',values);
  assert.equal(report().tickets[0].verdict,'NEEDS HUMAN');
  observe('ios',values,'other');
  assert.equal(report().funnels[1].analytics,'fail');
  observe('ios',{...values,cart:{...values.cart,discount:10,total:195}});
  assert.equal(report().funnels[0].business,'fail');
  // The cross-platform difference is written into the saved business check too.
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir,'progress.json'))).tickets[key].checks;
  assert.equal(saved().find(c => c.id === 'flow:checkout:android:en:business').status, 'fail');
  assert.deepEqual(F.select(defs,'failed','',F.previous(dir,'uat')), [checkout]);
  observe('ios',values);
  assert.equal(saved().find(c => c.id === 'flow:checkout:android:en:business').status, 'pass');
  assert.equal(report().tickets[0].verdict,'ACCEPT');
  // One platform's evidence cannot prove another row.
  write('obs.json',{key:'checkout:ios:en',business:{status:'pass',evidence:['proof-android.json']},ui:pass('ios'),analytics:{log:'ios.log'},values});
  assert.throws(() => U.main(['observe',key,'--file','obs.json','--dir',dir]), /already proves row checkout:android:en/);
  // An older observation never replaces a newer one.
  assert.throws(() => observe('ios', values, 'purchase', {capturedAt:'2000-01-01T00:00:00Z'}), /Stale observation/);
  // A log changed after its observation no longer counts.
  fs.appendFileSync(path.join(dir,'android.log'),'\nQC_EVENT '+JSON.stringify({name:'purchase'}));
  assert.equal(report().funnels[0].analytics,'blocked');
  observe('android',values);
  assert.equal(report().tickets[0].verdict,'ACCEPT');
  assert.throws(() => cmd('publish',key,'--yes'),/cannot publish/);
  fs.unlinkSync(path.join(dir,'ios.log'));
  assert.equal(report().tickets[0].verdict,'NEEDS HUMAN');
  // Two processes observing different rows at once both keep their result.
  const {spawnSync, spawn} = require('node:child_process');
  const both = ['android','ios'].map(platform => {
    fs.writeFileSync(path.join(dir,platform+'-2.log'),'QC_EVENT '+JSON.stringify({name:'purchase'}));
    write('proof2-'+platform+'.json',{ok:true});
    write('obs-'+platform+'.json',{key:'checkout:'+platform+':en',business:{status:'pass',evidence:['proof2-'+platform+'.json']},
      ui:{status:'pass',evidence:['proof2-'+platform+'.json']},analytics:{log:platform+'-2.log'},values});
    return new Promise(done => spawn(process.execPath,[path.join(__dirname,'../runtime/uat.js'),'observe',key,'--file','obs-'+platform+'.json','--dir',dir])
      .on('exit', done));
  });
  Promise.all(both).then(codes => {
    try {
      assert.deepEqual(codes,[0,0]);
      const rowsNow = JSON.parse(fs.readFileSync(path.join(dir,'progress.json'))).tickets[key].flowPlan;
      for (const platform of ['android','ios'])
        assert.deepEqual(rowsNow.find(r => r.platform === platform).details.analytics.evidence, [platform+'-2.log']);
      void spawnSync;
      console.log('UAT funnel integration passed');
    } catch (e) { console.error(e); process.exitCode = 1; }
    finally { fs.rmSync(dir,{recursive:true,force:true}); }
  });
} catch (e) { fs.rmSync(dir,{recursive:true,force:true}); throw e; }
