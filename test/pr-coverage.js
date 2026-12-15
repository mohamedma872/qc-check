'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {capture,validate} = require('../runtime/pr-coverage');
const {evaluate} = require('../runtime/quality-gate');
const dir = fs.mkdtempSync(path.join(require('os').tmpdir(),'qc-coverage-'));
const save = (name,data) => fs.writeFileSync(path.join(dir,name),typeof data === 'string'?data:JSON.stringify(data));
try {
  const commit = 'a'.repeat(40);
  const target = {number:'2',runId:'run',commit};
  save('pr-target.json',target);
  const plan = '| # | Test case | Steps | Expected | Phone | iOS |\n| TC1 | Add | tap | One | pending | pending |\n| TC2 | Back | back | Home | pending | n/a |\n';
  save('plan.md',plan);
  const phases = {};
  for (const name of ['ticket','code-review','test-plan','contract','smoke','phone','ios','unit-tests','report']) phases[name]={status:'pass'};
  const state = {ticket:'ABC-1',env:'stage',runId:'run',phases};
  const summary = {ticket:state.ticket,environment:state.env,runId:'run',verdict:'PASS',startedAt:'today',
    phases:Object.fromEntries(Object.keys(phases).map(k=>[k,'pass'])),findings:{red:0},artifacts:{screenshots:3}};
  const check = () => validate(dir,state,summary).status;
  assert.equal(check(),'BLOCKED');
  capture(dir,state,{backend:{enabled:true},app:{flavors:{stage:{}}}});
  fs.mkdirSync(path.join(dir,'screenshots'));
  const step = n => {
    const note = 'screenshots/'+n+'.png';
    save(note,'image '+n);
    return {status:'pass',note};
  };
  phases.phone.steps = {'case-1':step(1),'case-2':step(2)};
  phases.ios.steps = {'case-1':step(3)};
  assert.equal(check(),'BLOCKED');
  const install = {sha:commit,runId:'run',flavor:state.approvedCoverage.flavor,device:'simulator'};
  for (const platform of ['ios','android']) save('install-'+platform+'.json',{...install,platform});
  assert.equal(check(),'PASS');
  delete phases.smoke;
  assert.equal(check(),'BLOCKED');
  phases.smoke={status:'pass'};
  phases.phone.steps['case-2'].status='fail';
  assert.equal(check(),'FAIL');
  phases.phone.steps['case-2'].status='pass';
  save('plan.md',plan.split('| TC2')[0]);
  assert.equal(check(),'BLOCKED');
  save('plan.md',plan);
  // Editing an approved case's steps or expected result blocks; progress cells do not.
  save('plan.md',plan.replace('| tap | One |','| tap twice | Two |'));
  assert.equal(check(),'BLOCKED');
  assert.ok(validate(dir,state,summary).errors.includes('Approved case changed after approval: case-1'));
  save('plan.md',plan.replace('| TC1 | Add | tap | One | pending | pending |','| TC1 | Add | tap | One | pass | pass |'));
  assert.equal(check(),'PASS');
  save('plan.md',plan);
  save('install-ios.json',{...install,platform:'ios',sha:'other'});
  assert.equal(check(),'BLOCKED');
  save('install-ios.json',{...install,platform:'ios'});
  // A build made with an explicit flavor is the flavor that gets approved.
  {
    const other = {...state, approvedCoverage:undefined};
    for (const platform of ['ios','android']) save('install-'+platform+'.json',{...install,platform,flavor:'qa'});
    capture(dir,other,{backend:{enabled:true},app:{flavors:{stage:{}},defaultFlavor:'stage'}});
    assert.equal(other.approvedCoverage.flavor,'qa');
    for (const platform of ['ios','android']) save('install-'+platform+'.json',{...install,platform});
  }
  const spec = require('../runtime/spec');
  const saved = spec.publish(dir,{parent:null,sources:[{id:'A',kind:'ticket',ref:'ABC-1',version:'1'}],
    requirements:[{id:'R1',feature:'Cart',when:'Tap',expected:'One',status:'confirmed',refs:[{source:'A',location:'AC1'}]}]});
  save('requirements.json',{revision:saved.revision,coverage:{R1:['case-1']}});
  spec.pin(dir,{dir,ticket:state.ticket},state);
  save('state.json',state);
  save('report.md','## Overall: PASS');
  save('concurrency.json',{...target,review:'No async code',cases:[]});
  const manifest = {commitSha:commit,deviceId:'simulator',osVersion:'17',capturedAt:'today',agentVersion:'1',environment:'stage',runId:'run',reviewed:true};
  save('evidence-manifest.json',manifest);
  assert.deepEqual(evaluate(summary,dir).errors,[]);
  save('evidence-manifest.json',{...manifest,commitSha:'wrong'});
  assert.equal(evaluate(summary,dir).pass,false);
  fs.unlinkSync(path.join(dir,'screenshots/3.png'));
  assert.equal(check(),'BLOCKED');
  console.log('PR phase, case, evidence and install checks passed');
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
