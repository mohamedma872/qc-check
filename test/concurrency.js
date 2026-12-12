'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const {discover,check,bind} = require('../runtime/concurrency');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(),'qc-race-'));
const git = (...args) => cp.execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const write = (name,data) => fs.writeFileSync(path.join(root,name),data);
try {
  assert.deepEqual(discover('+++ b/test/button_test.dart\n+onTap()'),[]);
  assert.deepEqual(discover('+++ b/app.tsx\n+onPress = submit\n+fetch(query)').map(c=>c.id),['repeat','ordering']);
  git('init','-q');
  git('config','user.name','QC');
  git('config','user.email','qc@example.invalid');
  write('app.dart','void main() {}');
  git('add','app.dart');
  git('commit','-qm','base');
  git('update-ref','refs/remotes/origin/main','HEAD');
  write('app.dart','void main() { search(); }');
  git('commit','-qam','search');
  const pr = {number:7,commit:git('rev-parse','HEAD'),targetBranch:'main'};
  git('checkout','-q','--detach','HEAD~1');
  write('qc.config.json',JSON.stringify({project:{name:'Example',reportsDir:'reports'},backend:{defaultEnv:'staging'}}));
  const dir = path.join(root,'reports','ABC-1','staging','run');
  fs.mkdirSync(dir,{recursive:true});
  bind({dir,id:'run'},pr);
  const cli = (args,good=true) => {
    const r = cp.spawnSync(process.execPath,[require.resolve('../runtime/concurrency'),...args],{cwd:root,env:{...process.env,QC_RUN_DIR:dir,QC_ENV:'staging'},encoding:'utf8'});
    assert.equal(r.status,good?0:1,r.stderr+r.stdout);
    if(good) return JSON.parse(r.stdout);
  };
  const summary = () => JSON.parse(fs.readFileSync(path.join(dir,'summary.json')));
  fs.writeFileSync(path.join(dir,'report.md'),'## Overall: PASS');
  assert.equal(cli(['plan']).plan.cases[0].id,'ordering');
  assert.equal(summary().verdict,'BLOCKED');
  cli(['review','Search only']);
  cli(['record','ordering','PASS','screenshots/1.png','B wins'],false);
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify({phases:{'test-plan':{status:'pass'}}}));
  cli(['record','ordering','PASS','screenshots/missing.png','B wins'],false);
  for(let i=1;i<=3;i++){
    const name = 'screenshots/'+i+'.png';
    fs.writeFileSync(path.join(dir,name),'capture '+i);
    cli(['record','ordering','PASS',name,'B wins after A returns']);
    cli(['record','ordering','PASS',name,'duplicate'],false);
    assert.equal(summary().concurrency.status,i===3?'PASS':'BLOCKED');
    assert.equal(summary().verdict,'BLOCKED','concurrency alone cannot prove PR coverage');
  }
  cli(['check']);
  assert.equal(check(dir,{...pr,commit:'bad'}).status,'BLOCKED');
  cli(['add','late','Leave during search']);
  cli(['review','Search and navigation']);
  cli(['record','late','BLOCKED','-','No simulator']);
  cli(['check'],false);
  cli(['record','ordering','FAIL','-','Old response won']);
  assert.equal(summary().verdict,'FAIL');
  assert.equal(cli(['plan']).result.status,'FAIL');
  console.log('Concurrency planner, evidence and verdict checks passed');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
