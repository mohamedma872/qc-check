'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const {discover,check,bind,save,withLock} = require('../runtime/concurrency');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(),'qc-race-'));
const git = (...args) => cp.execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const write = (name,data) => fs.writeFileSync(path.join(root,name),data);
try {
  assert.deepEqual(discover('+++ b/test/button_test.dart\n+onTap()'),[]);
  assert.deepEqual(discover('+++ b/app.tsx\n+onPress = submit\n+fetch(query)').map(c=>c.id),['repeat:app.tsx','ordering:app.tsx']);
  // Two payment flows are two cases, so trials on one cannot cover the other.
  assert.deepEqual(discover('+++ b/pay/card.dart\n+payment()\n+++ b/pay/wallet.dart\n+payment()').filter(c=>c.rule==='payment').map(c=>c.id),['payment:pay/card.dart','payment:pay/wallet.dart']);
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
  assert.equal(cli(['plan']).plan.cases[0].id,'ordering:app.dart');
  assert.equal(summary().verdict,'BLOCKED');
  cli(['review','Search only']);
  cli(['record','ordering:app.dart','PASS','screenshots/1.png','B wins'],false);
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify({phases:{'test-plan':{status:'pass'}}}));
  cli(['record','ordering:app.dart','PASS','screenshots/missing.png','B wins'],false);
  for(let i=1;i<=3;i++){
    const name = 'screenshots/'+i+'.png';
    fs.writeFileSync(path.join(dir,name),'capture '+i);
    cli(['record','ordering:app.dart','PASS',name,'B wins after A returns']);
    cli(['record','ordering:app.dart','PASS',name,'duplicate'],false);
    assert.equal(summary().concurrency.status,i===3?'PASS':'BLOCKED');
    assert.equal(summary().verdict,'BLOCKED','concurrency alone cannot prove PR coverage');
  }
  cli(['check']);
  assert.equal(check(dir,{...pr,commit:'bad'}).status,'BLOCKED');
  assert.equal(check(dir,pr).status,'PASS');
  const moved = check(dir,{...pr,targetBranch:'release'});
  assert.equal(moved.status,'BLOCKED');
  assert.match(moved.reason,/targets release/);
  // A lock left by a process that is gone is taken over; leftover temp files are not.
  fs.writeFileSync(path.join(dir,'concurrency.lock'),JSON.stringify({pid:999999999,at:Date.now()}));
  assert.equal(withLock(dir,()=>'ran'),'ran');
  {
    const lock = path.join(dir,'t.lock');
    // A lock whose owner is gone is taken over at once.
    fs.writeFileSync(lock, JSON.stringify({pid:2147483646, at:Date.now(), token:'dead'}));
    assert.equal(withLock(dir,()=>'took over',{name:'t.lock',waitMs:500}),'took over');
    assert.equal(fs.existsSync(lock),false);
    // A live owner keeps its lock however old it is.
    fs.writeFileSync(lock, JSON.stringify({pid:process.ppid, at:0, token:'live'}));
    assert.throws(()=>withLock(dir,()=>'no',{name:'t.lock',waitMs:200,what:'t.json'}),/updating t.json/);
    assert.equal(JSON.parse(fs.readFileSync(lock,'utf8')).token,'live');
    fs.rmSync(lock);
    // Release removes the lock only while it is still this holder's.
    withLock(dir,()=>fs.writeFileSync(lock, JSON.stringify({pid:process.ppid, at:Date.now(), token:'other'})),{name:'t.lock'});
    assert.equal(JSON.parse(fs.readFileSync(lock,'utf8')).token,'other');
    fs.rmSync(lock);
    // Re-entrant in one process.
    assert.equal(withLock(dir,()=>withLock(dir,()=>'inner',{name:'t.lock'}),{name:'t.lock'}),'inner');
  }
  assert.ok(!fs.existsSync(path.join(dir,'concurrency.lock')));
  save(dir,'scratch.json',{a:1});
  assert.ok(!fs.readdirSync(dir).some(f=>f.endsWith('.tmp')));
  cli(['add','late','Leave during search']);
  cli(['review','Search and navigation']);
  cli(['record','late','BLOCKED','-','No simulator']);
  cli(['check'],false);
  cli(['record','ordering:app.dart','FAIL','-','Old response won']);
  assert.equal(summary().verdict,'FAIL');
  assert.equal(cli(['plan']).result.status,'FAIL');
  console.log('Concurrency planner, evidence and verdict checks passed');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
