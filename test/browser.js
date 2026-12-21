'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const {promisify} = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const B = require('../runtime/browser');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'qc-web-'));
const cli = path.resolve(__dirname,'../bin/qc-check.js');
const write = (file,data) => fs.writeFileSync(path.join(root,file),JSON.stringify(data));
const server = http.createServer((req,res) => {
  if (req.url.startsWith('/g/collect')) { res.writeHead(204); res.end(); return; }
  res.setHeader('Content-Type','text/html');
  res.end(`<meta name="viewport" content="width=device-width, initial-scale=1">
    <input aria-label="Search"><button onclick="document.querySelector('output').textContent='SKU';fetch('/g/collect?en=view_item&ep.item_id=SKU');dataLayer.push({event:'view_item',item_id:'SKU',private:'hidden'})">Find</button>
    <output></output><script>window.dataLayer ||= [];fetch('/g/collect?en=search');dataLayer.push({event:'search'})</script>`);
});
async function run() {
  const command = (...args) => exec(process.execPath,[cli,...args],{cwd:root, env:{...process.env,QC_RUN_DIR:''}});
  await command('setup','--uat','--yes');
  const uat = require('../qc.uat.example.json');
  uat.languages.locales = ['en'];
  uat.languages.rtl = [];
  uat.builds = {};
  uat.funnelPlatforms = ['web','mobile-web'];
  write('qc.uat.json',uat);
  const def = {id:'search',steps:[{event:'search'},{event:'view_item',params:{item_id:'SKU'}}],compare:['product.sku']};
  write('qc.funnels.json',{funnels:[def]});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const config = {urls:{uat:'http://127.0.0.1:'+server.address().port},timeoutMs:2000,
    journeys:{search:{steps:[['fill','input','test'],['click','button'],['text','output','SKU'],['read','output','product.sku']]}}};
  write('qc.web.json',config);
  assert.throws(()=>B.settings(root,'production','web'));
  assert.throws(()=>B.settings(root,'uat','web',{browser:'bad'}));
  assert.equal(B.settings(root,'uat','mobile-web',{device:'iphone'}).browser,'webkit');
  const {stdout} = await command('run','uat','--funnels','all','--platform','all');
  const file = stdout.match(/Report: (.+)report.md/)[1];
  const report = JSON.parse(fs.readFileSync(path.join(file,'report.json')));
  assert.equal(report.funnels.length,2);
  assert.equal(report.overall,'PASS');
  for (const row of report.funnels) {
    const log = fs.readFileSync(path.join(file,row.details.analytics.evidence[0]),'utf8');
    assert(!log.includes('hidden'));
    assert.equal(row.values.product.sku,'SKU');
    const shots = row.details.ui.evidence;
    const diag = JSON.parse(fs.readFileSync(path.join(file,shots.at(-1))));
    assert.equal(diag.layout[0].width,row.platform === 'web' ? 1440 : 393);
    assert(fs.statSync(path.join(file,shots[0])).size>0);
  }
  config.journeys.search.steps.push(['label','input','Search'],['direction','body','ltr']);
  config.capture = 'ga4';
  write('qc.web.json',config);
  assert.match((await command('run','mobile-web','--device','android')).stdout,/ACCEPT/);
  delete config.capture;
  config.journeys.search.baselineSteps = [0];
  write('qc.web.json',config);
  await assert.rejects(command('run','web'),e=>e.code===4 && /NEEDS HUMAN/.test(e.stdout));
  delete config.journeys.search.baselineSteps;
  config.journeys.search.steps[2][2]='incorrect';
  write('qc.web.json',config);
  await assert.rejects(command('run','web'), e=>e.code===1 && /REJECT/.test(e.stdout));
  config.journeys = {};
  write('qc.web.json',config);
  await assert.rejects(command('run','mobile-web'), e=>e.code===4 && /NEEDS HUMAN/.test(e.stdout));
  console.log('Browser integration passed');
}
run().catch(e=>{console.error(e.stdout,e.stderr,e);process.exitCode=1;}).finally(()=>{
  server.close();
  fs.rmSync(root,{recursive:true,force:true});
});
