'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const rules = [
  ['repeat', /on(?:Tap|Press|Click|Submit)|submit|addToCart|placeOrder/i, 'Repeat the action while pending. Verify the agreed number of writes and resulting state.'],
  ['ordering', /search|debounce|autocomplete|fetch|query|request|http|axios|dio\./i, 'Overlap A and B. Finish B first, then A. Verify the correct result and loading state.'],
  ['pagination', /paginat|loadMore|nextPage|refreshIndicator/i, 'Refresh during page load. Check ordering, duplicates and the next cursor.'],
  ['state', /setState|emit\(|notifyListeners|dispatch\(|Bloc|reducer|StateFlow|provider/i, 'Overlap two state updates. Check final values and loading/error flags.'],
  ['navigation', /navigat|router|pushNamed|pop\(|goBack|dispose/i, 'Leave and reopen while work is pending. Check late callbacks and route stack.'],
  ['session', /refreshToken|authorize|authenticat|signOut|logout|accessToken/i, 'Overlap expired requests with refresh or logout. Check session isolation and refresh count.'],
  ['storage', /storage|sharedPreferences|sqlite|database|cache|userDefaults|DataStore/i, 'Overlap a read and write. Reopen and check persisted state and stale cache.'],
  ['payment', /payment|checkout|charge|transaction|placeOrder/i, 'Sandbox only. Interrupt a pending attempt and retry. Verify one order and no duplicate charge.'],
  ['listeners', /stream|listen\(|subscribe|addListener|useEffect|observer/i, 'Reenter and dispose while events arrive. Check duplicate and late callbacks.'],
  ['resume', /async|await|Future[<(]|Promise|suspend|coroutine|launch\s*\{|background|lifecycle|Timer\(/i, 'Background and resume mid-operation. Verify recovery, logs and final state.'],
];
function discover(diff) {
  const cases = new Map();
  let file;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '').trim();
      if (!/\.(dart|[jt]sx?|swift|kt[s]?|java|mm?|cs|vue)$/i.test(file) ||
          /(^|\/)(__tests__|tests?|integration_test)\/|(_test|\.spec|\.test|\.g|\.freezed)\./i.test(file)) file = null;
    } else if (file && /^[+ -]/.test(line) && !line.startsWith('--- ')) {
      // One case per rule and file: two payment flows need their own trials.
      for (const [rule, re, task] of rules) if (re.test(line)) {
        const id = `${rule}:${file}`;
        if (!cases.has(id)) cases.set(id, { id, rule, task, files: [file], attempts: [] });
      }
    }
  }
  return [...cases.values()];
}
function read(dir, name) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; }
}
// A unique temp name per write, so two writers never share one .tmp file.
function save(dir, name, data) {
  const dest = path.join(dir, name);
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, dest);
}
// Serialises read-modify-write on the run folder across processes.
// `name` picks the lock file and `what` names the guarded file in the message.
// Re-entrant within one process, so a command that calls another holds it once.
//
// The lock file is complete the moment it exists (written aside, then
// hard-linked into place, which fails if a lock is already there). It names
// its owner's pid and a random token. A lock is taken over only when its
// owner process is gone, never for its age alone, and the takeover is an
// atomic rename that exactly one waiter wins. A lock is removed on release
// only while it still carries this holder's token.
const held = new Set();
function withLock(dir, fn, { staleMs = 120000, waitMs = 10000, name = 'concurrency.lock', what = 'concurrency.json' } = {}) {
  const lock = path.join(dir, name);
  if (held.has(lock)) return fn();
  const token = crypto.randomBytes(8).toString('hex');
  const until = Date.now() + waitMs;
  for (;;) {
    if (tryCreate(lock, token)) break;
    reclaimIfDead(lock, staleMs);
    if (Date.now() > until) throw Error(`Another QC command is updating ${what}. Try again.`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  held.add(lock);
  try { return fn(); } finally { held.delete(lock); release(lock, token); }
}
function tryCreate(lock, token) {
  const tmp = `${lock}.${process.pid}.${token}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
  try { fs.linkSync(tmp, lock); return true; }
  catch (e) { if (e.code !== 'EEXIST') throw e; return false; }
  finally { fs.rmSync(tmp, { force: true }); }
}
function readOwner(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function ownerGone(owner, file, staleMs) {
  if (!owner) {
    // Unreadable: only a file left half-written by an old runtime, and only
    // once it is old.
    try { return Date.now() - fs.statSync(file).mtimeMs > staleMs; } catch { return false; }
  }
  try { process.kill(owner.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}
function reclaimIfDead(lock, staleMs) {
  const seen = readOwner(lock);
  if (!ownerGone(seen, lock, staleMs)) return;
  const aside = `${lock}.${crypto.randomBytes(8).toString('hex')}.stale`;
  try { fs.renameSync(lock, aside); } catch { return; } // another waiter won
  const moved = readOwner(aside);
  if (seen && moved && moved.token !== seen.token) {
    // A live lock replaced the dead one between the check and the rename:
    // put it back.
    try { fs.linkSync(aside, lock); } catch { /* a new lock is already there */ }
  }
  fs.rmSync(aside, { force: true });
}
function release(lock, token) {
  const owner = readOwner(lock);
  if (owner && owner.token === token) fs.rmSync(lock, { force: true });
}
function target(dir) { return read(dir, 'pr-target.json'); }
function bind(run, pr) {
  const target = { number: String(pr.number), commit: pr.commit, base: pr.targetBranch, runId: run.id };
  const old = read(run.dir, 'pr-target.json');
  if (old && JSON.stringify(old) !== JSON.stringify(target)) throw Error('PR changed. Start a fresh run.');
  save(run.dir, 'pr-target.json', target);
}
function evidence(dir, file) {
  if (typeof file !== 'string' || !/^(screenshots|api|trees|recordings)\/[^/\\]+$/.test(file)) return false;
  try {
    const p = path.join(dir, file);
    const stat = fs.lstatSync(p);
    return stat.isFile() && stat.size > 0 && fs.realpathSync(p).startsWith(fs.realpathSync(dir) + path.sep);
  } catch { return false; }
}
function check(dir, expected) {
  const target = read(dir, 'pr-target.json');
  const plan = read(dir, 'concurrency.json');
  const blocked = reason => ({ status: 'BLOCKED', reason });
  if (!target || !target.commit || !plan || !Array.isArray(plan.cases) ||
      plan.commit !== target.commit || plan.runId !== target.runId || plan.number !== target.number ||
      (expected && (String(expected.number) !== target.number || expected.commit !== target.commit)))
    return blocked('Missing or stale PR concurrency plan');
  if (expected && expected.targetBranch !== undefined && expected.targetBranch !== target.base)
    return blocked(`PR now targets ${expected.targetBranch || '?'}, but the evidence was taken against ${target.base || '?'}. Start a fresh run`);
  const counts = {};
  let issue = '';
  for (const c of plan.cases) {
    if (!c || !c.id || !Array.isArray(c.attempts) || Object.hasOwn(counts,c.id)) return blocked('Invalid case');
    counts[c.id] = c.attempts.length;
    if (c.attempts.some(a => a?.status === 'FAIL')) return { status:'FAIL', reason:c.id, counts };
    if (c.exclusion?.trim() && !c.attempts.length) continue;
    const passes = c.attempts.filter(a => a?.status === 'PASS');
    counts[c.id] = passes.length;
    if (passes.length < 3 || c.attempts.at(-1)?.status !== 'PASS' ||
        passes.some(a => !a.note?.trim() || !evidence(dir,a.file)) ||
        new Set(passes.map(a => a.file)).size !== passes.length) issue = c.id;
  }
  if (!plan.review?.trim() || issue) return { ...blocked(issue || 'Impact review missing'), counts };
  return { status:'PASS', counts };
}
function main(argv) {
  const runs = require('./runs');
  const run = runs.currentRun();
  if (!run) throw Error('No active run');
  return withLock(run.dir, () => update(runs, run, argv));
}
function update(runs, run, [cmd, id, status, file, ...notes]) {
  const dir = run.dir;
  const t = read(dir,'pr-target.json');
  if (!t || !/^[a-f0-9]{40,64}$/i.test(t.commit) || !t.base) throw Error('Save the PR first and fetch its commits');
  let plan = read(dir,'concurrency.json');
  if (cmd === 'plan') {
    const git = (...args) => execFileSync('git', args, {encoding:'utf8', maxBuffer:32*1024*1024});
    const remote = require('./config').loadConfig().repo.remote || 'origin';
    const base = git('merge-base','refs/remotes/' + remote + '/' + t.base,t.commit).trim();
    if (plan && (plan.commit !== t.commit || plan.baseSha !== base)) throw Error('Stale plan. Start a fresh run.');
    if (!plan) {
      const cases = discover(git('diff','--no-ext-diff','--no-textconv','-U12',base,t.commit,'--'));
      for (const prev of runs.listRuns({env:run.env})) {
        if (prev.dir === dir) continue;
        const past = read(prev.dir,'concurrency.json');
        for (const c of past?.cases || []) {
          if (!c.attempts?.some(a => a.status === 'FAIL')) continue;
          const rule = c.rule || String(c.id).split(':')[0];
          const match = cases.find(x => x.id === c.id) ||
            cases.find(x => x.rule === rule && x.files.some(f => c.files?.includes(f))) ||
            (prev.ticket === run.ticket ? cases.find(x => x.rule === rule) : null);
          if (match && !match.regression) match.regression = {run:prev.id, ticket:prev.ticket, task:c.task};
          else if (!match && prev.ticket === run.ticket && !cases.some(x => x.id === c.id)) cases.push({id:c.id, rule, task:c.task, files:c.files || [], regression:{run:prev.id}, attempts:[]});
        }
      }
      const files = git('diff','--name-only','-z',base,t.commit,'--').split('\0');
      const iosChanged = files.some(f => /(^|\/)ios\/|\.(swift|m|mm|entitlements|xib|storyboard)$/i.test(f) && !/\.md$/i.test(f));
      plan = {...t, baseSha:base, cases, iosChanged};
    }
  } else {
    if (!plan || plan.runId !== run.id || plan.commit !== t.commit) throw Error('Run plan first');
    const c = plan.cases.find(x => x.id === id);
    if (cmd === 'review' && id?.trim()) plan.review = id;
    else if (cmd === 'add' && /^[a-z][a-z0-9-]*$/.test(id) && !c && status?.trim()) {
      plan.cases.push({id, task:status, files:[], attempts:[]});
      delete plan.review;
    } else if (cmd === 'exclude' && c && !c.attempts.length && status?.trim()) {
      c.exclusion = status;
      delete plan.review;
    } else if (cmd === 'record' && c && ['PASS','FAIL','BLOCKED'].includes(status) && notes.join(' ').trim()) {
      if (read(dir,'state.json')?.phases?.['test-plan']?.status !== 'pass') throw Error('Plan approval required');
      if (status === 'PASS' && (!evidence(dir,file) || c.attempts.some(a => a.file === file))) throw Error('Need distinct evidence for each pass');
      delete c.exclusion;
      c.attempts.push({status, file, note:notes.join(' ')});
    } else if (cmd !== 'check') throw Error('Expected plan, add ID "task", exclude ID "reason", review "scope", record ID PASS|FAIL|BLOCKED file|- "observation", or check');
  }
  if (cmd !== 'check') save(dir,'concurrency.json',plan);
  const result = check(dir);
  runs.writeSummary(run);
  console.log(JSON.stringify({plan,result},null,2));
  if (cmd === 'check' && result.status !== 'PASS') process.exitCode = 1;
}
module.exports = {bind, check, discover, evidence, save, target, withLock};
if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
