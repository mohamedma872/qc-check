'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file,'utf8'));
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const folder = root => path.join(root,'.qc-spec');
const active = root => path.join(folder(root),'current.json');
function load(root) {
  if (!fs.existsSync(active(root))) return null;
  const spec = read(active(root));
  const {revision,...body} = spec;
  if (hash(JSON.stringify(body)) !== revision) throw Error('Spec checksum mismatch. Restore the saved revision before updating.');
  return spec;
}
function sourceHash(root,source) {
  if (!source.file) return null;
  if (!nonempty(source.file) || path.isAbsolute(source.file)) throw Error('Use a repository-relative source file');
  const file = path.resolve(root,source.file);
  if (!file.startsWith(path.resolve(root)+path.sep) || !fs.realpathSync(file).startsWith(fs.realpathSync(root)+path.sep))
    throw Error('Source outside project');
  return hash(fs.readFileSync(file));
}
function inspect(root) {
  const spec = load(root);
  if (!spec) return {status:'CREATE',revision:null};
  const changed = [], unavailable = [];
  for (const source of spec.sources) {
    if (!source.file) continue;
    try { if (sourceHash(root,source) !== source.digest) changed.push(source.id); }
    catch { unavailable.push(source.id); }
  }
  // A cited source that cannot be read is not evidence that nothing changed.
  return {status:unavailable.length?'BLOCKED':changed.length?'UPDATE':'REUSE',revision:spec.revision,changed,unavailable,
    remote:spec.sources.filter(s=>!s.file).map(s=>s.id)};
}
// Only independently sourced product material can establish expected behavior.
// Reject known PR identities even if a draft labels them as a tracker ticket.
function independent(source, location) {
  if (!['brd','figma','ticket','contract'].includes(source?.kind)) return false;
  const pr = /(?:^|\b)(?:pr|pull[ -]?request|merge[ -]?request)[ #:-]*\d+\b|\/(?:pulls?|pull-requests|merge_requests)\/\d+|(?:^|[ /\\])pr\.md\b|Type: Pull request/i;
  return ![source.ref,source.file,location].some(v=>pr.test(v || ''));
}
function supported(row,sources) {
  return Array.isArray(row.refs) && row.refs.length > 0 &&
    row.refs.every(c=>independent(sources.get(c.source),c.location));
}
// One writer at a time for .qc-spec. The lock records its owner, so a lock left
// by a process that died, or one older than staleMs, is taken over.
function locked(root,fn,{staleMs=10*60*1000,waitMs=10000}={}) {
  const dir = folder(root);
  fs.mkdirSync(dir,{recursive:true});
  const lock = path.join(dir,'writing.lock');
  const until = Date.now()+waitMs;
  for (;;) {
    try { fs.writeFileSync(lock,JSON.stringify({pid:process.pid,at:Date.now()}),{flag:'wx'}); break; }
    catch (e) {
      if (e.code!=='EEXIST') throw e;
      if (stale(lock,staleMs)) { fs.rmSync(lock,{force:true}); continue; }
      if (Date.now()>until) throw Error('Another QC process is writing the spec ('+lock+'). Try again.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
    }
  }
  try { return fn(dir); } finally { fs.rmSync(lock,{force:true}); }
}
function stale(lock,staleMs) {
  let owner;
  try { owner = read(lock); } catch { return true; }
  if (!owner || Date.now()-Number(owner.at||0) > staleMs) return true;
  try { process.kill(owner.pid,0); return false; } catch (e) { return e.code==='ESRCH'; }
}
function publish(root,draft) {
  return locked(root,dir=>{
    const old = load(root);
    if (draft.parent !== (old?.revision || null)) throw Error('Spec changed. Read current.json and reconcile before retrying.');
    const ids = new Set(), refs = new Map();
    const key = id => typeof id === 'string' && /^[A-Za-z][A-Za-z0-9._-]*$/.test(id);
    if (!Array.isArray(draft.sources) || !draft.sources.length || !Array.isArray(draft.requirements) || !draft.requirements.length)
      throw Error('Sources and requirements are required');
    const sources = draft.sources.map(s=>{
      if (!key(s.id) || refs.has(s.id) || !['brd','figma','ticket','test','code','contract','qa','scope'].includes(s.kind) ||
          !nonempty(s.ref) || !nonempty(s.version)) throw Error('Invalid source, duplicate ID or missing revision');
      refs.set(s.id,s);
      return {id:s.id,kind:s.kind,ref:s.ref,version:s.version,...(s.file?{file:s.file,digest:sourceHash(root,s)}:{})};
    });
    const requirements = draft.requirements.map(r=>{
      if (!key(r.id) || ids.has(r.id) || ![r.feature,r.when].every(nonempty) || (r.status==='unknown' ? r.expected!==null : !nonempty(r.expected)) ||
          !['confirmed','inferred','conflict','unknown','retired'].includes(r.status) ||
          !Array.isArray(r.refs) || !r.refs.length || !r.refs.every(x=>refs.has(x.source) && nonempty(x.location)))
        throw Error('Invalid requirement or citation: '+r.id);
      if (r.status==='inferred' && !old?.requirements.some(prev=>prev.id===r.id && prev.status==='inferred' && prev.expected===r.expected))
        throw Error('Use unknown with a null expectation for missing acceptance criteria');
      if (['confirmed','retired'].includes(r.status) && !supported(r,refs))
        throw Error('Implementation alone cannot confirm '+r.id);
      ids.add(r.id);
      return {id:r.id,feature:r.feature,when:r.when,expected:r.expected,status:r.status,refs:r.refs.map(({source,location})=>({source,location}))};
    });
    for (const r of old?.requirements || []) if (!ids.has(r.id)) throw Error('Preserve unrelated requirements. Explicitly retire '+r.id+' with a citation.');
    if (old && JSON.stringify([sources,requirements])===JSON.stringify([old.sources,old.requirements])) return old;
    const body = {parent:draft.parent,sources,requirements};
    const revision = hash(JSON.stringify(body));
    const spec = {...body,revision};
    const data = JSON.stringify(spec,null,2)+'\n';
    const archive = path.join(dir,revision+'.json');
    if (!fs.existsSync(archive)) fs.writeFileSync(archive,data,{flag:'wx'});
    fs.writeFileSync(active(root)+'.tmp',data);
    fs.renameSync(active(root)+'.tmp',active(root));
    return spec;
  });
}
// The requirements a PR run must map: every active one that cites this
// ticket, plus the ids the impact review listed in requirements.json "scope".
function inScope(spec,map,ticket) {
  const ticketSources = new Set(spec.sources.filter(s=>s.kind==='ticket' && s.ref===ticket).map(s=>s.id));
  const ids = new Set(Array.isArray(map.scope) ? map.scope : []);
  for (const r of spec.requirements)
    if (r.status!=='retired' && r.refs.some(c=>ticketSources.has(c.source))) ids.add(r.id);
  return [...ids];
}
// Pinned under the spec lock: a publish cannot land between reading the spec
// and checking its sources.
function pin(root,run,state) {
  return locked(root,()=>pinLocked(root,run,state));
}
function pinLocked(root,run,state) {
  const spec = load(root);
  const status = spec ? inspect(root) : null;
  if (!spec || status.changed.length) throw Error('Create or update the spec before approving the plan');
  if (status.unavailable.length) throw Error('Cannot read cited source(s) '+status.unavailable.join(', ')+'. Restore them or update the spec before approving the plan');
  const map = read(path.join(run.dir,'requirements.json'));
  const sweep = run.ticket==='FULL-SWEEP';
  if (map.revision !== spec.revision || !map.coverage || !Object.keys(map.coverage).length) throw Error('Missing or stale requirements mapping');
  const live = new Map(spec.requirements.filter(r=>r.status!=='retired').map(r=>[r.id,r]));
  if (sweep && [...live.keys()].some(id=>!Object.hasOwn(map.coverage,id))) throw Error('Sweep must include every active requirement');
  if (map.scope !== undefined && (!Array.isArray(map.scope) || !map.scope.every(id=>live.has(id))))
    throw Error('requirements.json scope must list active requirement ids');
  const missing = sweep ? [] : inScope(spec,map,run.ticket).filter(id=>!Object.hasOwn(map.coverage,id));
  if (missing.length) throw Error('Map every in-scope requirement to a test case: '+missing.join(', '));
  for (const [id,steps] of Object.entries(map.coverage)) {
    if (!live.has(id) || !Array.isArray(steps) || !steps.length ||
        !steps.every(step=> typeof step==='string' && (sweep ? /^s-[a-z0-9-]+$/.test(step) : Object.hasOwn(state.approvedCoverage.rows,step))))
      throw Error('Invalid requirement or test mapping: '+id);
  }
  fs.writeFileSync(path.join(run.dir,'spec.json'),JSON.stringify(spec,null,2)+'\n');
  state.spec = {revision:spec.revision,coverage:map.coverage};
}
function check(dir,state) {
  try {
    const {revision,...body} = read(path.join(dir,'spec.json'));
    if (!revision || revision !== state.spec.revision || hash(JSON.stringify(body))!==revision) throw Error('Missing or changed spec');
    const entries = Object.entries(state.spec.coverage);
    if (!entries.length) throw Error('No mapped requirements');
    const sources = new Map(body.sources.map(s=>[s.id,s]));
    const blocked = [], inferred = [], failed = [];
    for (const [id,steps] of entries) {
      const r = body.requirements.find(x=>x.id===id);
      if (r?.status==='inferred') inferred.push(id);
      if (r?.status !== 'confirmed' || !supported(r,sources) || !nonempty(r.expected)) blocked.push(id);
      if (state.ticket==='FULL-SWEEP') for (const step of steps) {
        const result = state.phases?.phone?.steps?.[step];
        if (result?.status==='fail') failed.push(id);
        else if (result?.status!=='pass' || !String(result.note||'').split(/\s+/).some(f=>require('./concurrency').evidence(dir,f))) blocked.push(id);
      }
    }
    return {revision,mapped:entries.length,inferred,blocked:[...new Set(blocked)],failed:[...new Set(failed)],
      status:failed.length?'FAIL':blocked.length?'BLOCKED':'PASS'};
  } catch { return {status:'BLOCKED',reason:'Missing or invalid specification snapshot or mapping'}; }
}
module.exports = {load,inspect,publish,pin,check,inScope,locked};
if (require.main===module) {
  try {
    const root = require('./config').loadConfig().repoRoot;
    const cmd = process.argv[2] || 'status';
    if (cmd==='save') {
      const run = require('./runs').currentRun();
      if (!run) throw Error('No active run');
      publish(root,read(path.join(run.dir,'spec-draft.json')));
    } else if (cmd!=='status') throw Error('Usage: node qc/spec.js status|save');
    console.log(JSON.stringify(inspect(root),null,2));
  } catch (e) { console.error(e.message); process.exitCode=1; }
}
