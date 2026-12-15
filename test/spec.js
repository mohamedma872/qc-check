'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const spec = require('../runtime/spec');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(),'qc-spec-'));
try {
  const put = (p,data) => fs.writeFileSync(path.join(root,p),typeof data==='string'?data:JSON.stringify(data));
  put('BRD.md','One item');
  put('qc.config.json',{project:{name:'Example',reportsDir:'reports'},backend:{defaultEnv:'stage'}});
  const cli = (name,args) => cp.execFileSync(process.execPath,[require.resolve('../runtime/'+name),...args],{cwd:root,encoding:'utf8',env:{...process.env,QC_ENV:'stage',QC_RUN_DIR:''}});
  const prompt = cp.execFileSync(process.execPath,[require.resolve('../bin/qc-check'),'prompt','all','--brd','docs/My BRD.pdf','--figma=https://www.figma.com/design/example?node-id=1-2'],{cwd:root,encoding:'utf8'});
  assert(prompt.includes('docs/My BRD.pdf') && prompt.includes('node-id=1-2') && prompt.includes('spec.js status'));
  assert.equal(spec.inspect(root).status,'CREATE');
  const row = {id:'R1',feature:'Cart',when:'Tap',expected:'One',status:'confirmed',refs:[{source:'B',location:'section 1'}]};
  const draft = {parent:null,sources:[{id:'B',kind:'brd',ref:'BRD',file:'BRD.md',version:'1'}],requirements:[row]};
  assert.throws(()=>spec.publish(root,{...draft,sources:[{...draft.sources[0],kind:'code'}]}),/cannot confirm/);
  cli('state',['FULL-SWEEP','set','ticket','pass']);
  const run = JSON.parse(cli('runs',['current']));
  const write = (name,data)=>fs.writeFileSync(path.join(run.dir,name),JSON.stringify(data));
  write('spec-draft.json',draft);
  const first = JSON.parse(cli('spec',['save']));
  assert.equal(first.status,'REUSE');
  assert.throws(()=>spec.publish(root,draft),/changed/);
  write('requirements.json',{revision:first.revision,coverage:{R1:['s-cart-en']}});
  cli('state',['FULL-SWEEP','set','test-plan','pass']);
  const state = () => JSON.parse(fs.readFileSync(path.join(run.dir,'state.json')));
  assert.equal(spec.check(run.dir,state()).status,'BLOCKED');
  fs.writeFileSync(path.join(run.dir,'screenshots','a.png'),'image');
  cli('state',['FULL-SWEEP','step','phone','s-cart-en','pass','screenshots/a.png']);
  assert.equal(spec.check(run.dir,state()).status,'PASS');
  const pr = {ticket:'PR-8',approvedCoverage:{rows:{'case-1':['phone']}}};
  const dir = fs.mkdtempSync(path.join(root,'pr-'));
  const map = coverage=>fs.writeFileSync(path.join(dir,'requirements.json'),JSON.stringify({revision:first.revision,coverage}));
  map({R1:['case-2']});
  assert.throws(()=>spec.pin(root,{dir,ticket:pr.ticket},pr),/mapping/);
  map({R1:['case-1']});
  spec.pin(root,{dir,ticket:pr.ticket},pr);
  assert.equal(pr.spec.revision,first.revision);
  put('BRD.md','Two items');
  assert.equal(spec.inspect(root).status,'UPDATE');
  assert.throws(()=>spec.pin(root,{dir,ticket:pr.ticket},pr),/update/);
  const next = spec.publish(root,{...draft,parent:first.revision,requirements:[{...row,expected:'Two'}]});
  assert.notEqual(next.revision,first.revision);
  assert.equal(spec.check(run.dir,state()).revision,first.revision);
  assert.throws(()=>spec.publish(root,{...draft,parent:next.revision,requirements:[{...row,id:'R2'}]}),/Preserve/);
  const issue = spec.publish(root,{...draft,parent:next.revision,requirements:[{...row,status:'conflict'}]});
  fs.writeFileSync(path.join(dir,'requirements.json'),JSON.stringify({revision:issue.revision,coverage:{R1:['case-1']}}));
  spec.pin(root,{dir,ticket:pr.ticket},pr);
  assert.equal(spec.check(dir,pr).status,'BLOCKED');
  assert.throws(()=>spec.publish(root,{...draft,parent:issue.revision,sources:[{...draft.sources[0],kind:'test'}]}),/cannot confirm/);
  for (const ref of ['PR-42','https://github.com/example/app/pull/42','https://bitbucket.org/example/app/pull-requests/42','pr.md']) {
    assert.throws(()=>spec.publish(root,{...draft,parent:issue.revision,sources:[{id:'B',kind:'ticket',ref,version:'1'}]}),/cannot confirm/);
  }
  const gap = spec.publish(root,{parent:issue.revision,sources:[{id:'B',kind:'scope',ref:'Missing product source',version:'unknown'}],
    requirements:[{...row,status:'unknown',expected:null}]});
  fs.writeFileSync(path.join(dir,'requirements.json'),JSON.stringify({revision:gap.revision,coverage:{R1:['case-1']}}));
  spec.pin(root,{dir,ticket:pr.ticket},pr);
  assert.equal(spec.check(dir,pr).status,'BLOCKED');
  for (const [kind,ref,status] of [['code','feature.dart','inferred'],['ticket','PR-42','confirmed'],['ticket','ABC-42','confirmed']]) {
    const body = {parent:null,sources:[{id:'B',kind,ref,version:'1'}],requirements:[{...row,status}]};
    const revision = require('node:crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex');
    fs.writeFileSync(path.join(dir,'spec.json'),JSON.stringify({...body,revision}));
    pr.spec.revision=revision;
    assert.equal(spec.check(dir,pr).status,ref==='ABC-42'?'PASS':'BLOCKED');
  }
  // A PR run maps every requirement that cites its ticket, and any listed in scope.
  {
    const proot = fs.mkdtempSync(path.join(root,'scope-'));
    fs.writeFileSync(path.join(proot,'BRD.md'),'Rules');
    const r1 = {id:'R1',feature:'Cart',when:'Tap',expected:'One',status:'confirmed',refs:[{source:'T',location:'AC1'}]};
    const r2 = {...r1,id:'R2',refs:[{source:'T',location:'AC2'}]};
    const r3 = {...r1,id:'R3',refs:[{source:'B',location:'section 3'}]};
    const saved = spec.publish(proot,{parent:null,sources:[{id:'T',kind:'ticket',ref:'ABC-7',version:'1'},
      {id:'B',kind:'brd',ref:'BRD',file:'BRD.md',version:'1'}],requirements:[r1,r2,r3]});
    const pdir = fs.mkdtempSync(path.join(root,'pin-'));
    const st = {ticket:'ABC-7',approvedCoverage:{rows:{'case-1':['phone']}}};
    const req = extra=>fs.writeFileSync(path.join(pdir,'requirements.json'),JSON.stringify({revision:saved.revision,coverage:{R1:['case-1']},...extra}));
    req({});
    assert.throws(()=>spec.pin(proot,{dir:pdir,ticket:'ABC-7'},st),/in-scope requirement to a test case: R2/);
    req({coverage:{R1:['case-1'],R2:['case-1']},scope:['R3']});
    assert.throws(()=>spec.pin(proot,{dir:pdir,ticket:'ABC-7'},st),/R3/);
    req({coverage:{R1:['case-1'],R2:['case-1'],R3:['case-1']},scope:['R3']});
    spec.pin(proot,{dir:pdir,ticket:'ABC-7'},st);
    // A cited file that cannot be read blocks instead of counting as unchanged.
    fs.rmSync(path.join(proot,'BRD.md'));
    assert.equal(spec.inspect(proot).status,'BLOCKED');
    assert.deepEqual(spec.inspect(proot).unavailable,['B']);
    assert.throws(()=>spec.pin(proot,{dir:pdir,ticket:'ABC-7'},st),/Cannot read cited source/);
    // A lock left by a process that is gone does not block the next publish.
    fs.writeFileSync(path.join(proot,'.qc-spec','writing.lock'),JSON.stringify({pid:999999999,at:Date.now()}));
    assert.equal(spec.locked(proot,()=>'ran'),'ran');
    assert.ok(!fs.existsSync(path.join(proot,'.qc-spec','writing.lock')));
  }
  console.log('Spec creation, reuse across PR and sweep, evidence, drift, scope, locks and history passed');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
