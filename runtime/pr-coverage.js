'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function read(dir, file) {
  try { return JSON.parse(fs.readFileSync(path.join(dir,file),'utf8')); } catch { return null; }
}

// Snapshot the approved rows before their progress cells start changing.
// fingerprints holds a hash of each row's own text (everything but the device
// lane cells, which track progress), so editing an approved case is caught.
function cases(dir, fingerprints) {
  const rows = {};
  let columns = [];
  for (const line of fs.readFileSync(path.join(dir,'plan.md'),'utf8').split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) { columns = []; continue; }
    const cells = line.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(s=>s.replace(/[*\x60]/g,'').trim());
    if (cells.some(s=>/^(android )?phone$/i.test(s))) {
      columns = cells.map(s=>s.toLowerCase().replace(/^android /,''));
      continue;
    }
    const match = /^TC\s*(\d+)$/i.exec(cells[0]);
    if (!match) continue;
    const id = 'case-' + Number(match[1]);
    if (rows[id] || !columns.includes('phone') || cells.length !== columns.length) throw Error('Invalid plan row: '+id);
    const lanes = ['phone','tablet','ios'].filter(lane => columns.includes(lane) &&
      !/^(n\/a|-|—)$/i.test(cells[columns.indexOf(lane)]));
    if (!lanes.length) throw Error('No applicable device for '+id);
    rows[id] = lanes;
    if (fingerprints) {
      const text = cells.filter((_, i) => !['phone','tablet','ios'].includes(columns[i])).join('|');
      fingerprints[id] = crypto.createHash('sha256').update(text.replace(/\s+/g,' ')).digest('hex');
    }
  }
  if (!Object.keys(rows).length) throw Error('No numbered test cases in plan.md');
  return rows;
}

function capture(dir, state, cfg) {
  const target = read(dir,'pr-target.json');
  if (!target?.commit) throw Error('Missing PR commit');
  const fingerprints = {};
  const rows = cases(dir, fingerprints);
  state.approvedCoverage = {rows, fingerprints, commit:target.commit, backend:cfg.backend.enabled,
    flavor:builtFlavor(dir, target) || process.env.QC_FLAVOR ||
      cfg.app.flavors?.[state.env] && state.env || cfg.app.defaultFlavor};
}

// The flavor an install of this commit already used (build.js --flavor wins
// over the environment's default), so a valid install is not refused later.
function builtFlavor(dir, target) {
  const flavors = ['android','ios'].map(os => read(dir,'install-'+os+'.json'))
    .filter(r => r && r.sha === target.commit && r.runId === target.runId && r.flavor).map(r => r.flavor);
  return new Set(flavors).size === 1 ? flavors[0] : '';
}

function validate(dir, state, summary) {
  const target = read(dir,'pr-target.json');
  const approved = state?.approvedCoverage;
  const errors = [];
  const failed = [];
  if (!target?.commit || !approved?.rows || approved.commit !== target.commit ||
      target.runId !== summary.runId || state.runId !== summary.runId ||
      state.ticket !== summary.ticket || state.env !== summary.environment)
    return {status:'BLOCKED',errors:['Missing or stale approved PR plan']};
  const phases = state.phases || {};
  const lanes = new Set(['phone']);
  let current = {};
  const prints = {};
  try { current = cases(dir, prints); } catch (e) { errors.push(e.message); }
  if (!approved.fingerprints) errors.push('Approved plan has no case fingerprints. Approve the plan again');
  else for (const id of Object.keys(approved.rows))
    if (prints[id] && approved.fingerprints[id] !== prints[id]) errors.push('Approved case changed after approval: '+id);
  const plan = read(dir,'concurrency.json');
  if (plan?.iosChanged) lanes.add('ios');
  for (const [id, devices] of Object.entries({...current,...approved.rows})) {
    if (!Array.isArray(devices)) { errors.push('Invalid devices for '+id); continue; }
    if (approved.rows[id] && JSON.stringify(current[id]) !== JSON.stringify(devices)) errors.push('Approved scope changed: '+id);
    for (const lane of devices) {
      lanes.add(lane);
      const step = phases[lane]?.steps?.[id];
      const key = lane+'/'+id;
      if (step?.status === 'fail') failed.push(key);
      else if (step?.status !== 'pass') errors.push('Unverified '+key);
      else {
        const files = String(step.note || '').split(/\s+/);
        if (!files.some(file => require('./concurrency').evidence(dir,file))) errors.push('Missing evidence for '+key);
      }
    }
  }
  for (const lane of ['ios','tablet']) if (phases[lane] && phases[lane].status !== 'skipped') lanes.add(lane);
  for (const lane of lanes) {
    if (!Object.values(current).some(row=>row.includes(lane))) errors.push('No planned cases for '+lane);
    const os = lane === 'ios' ? 'ios' : 'android';
    const install = read(dir,'install-'+os+'.json');
    if (!install || install.sha !== target.commit || install.runId !== target.runId ||
        install.platform !== os || !install.device || !approved.flavor || install.flavor !== approved.flavor)
      errors.push('Missing or mismatched '+os+' install record');
  }
  for (const name of ['ticket','code-review','test-plan','contract','smoke',...lanes,'unit-tests','report']) {
    const phase = phases[name];
    if (phase?.status === 'fail') failed.push(name);
    else if (phase?.status === 'skipped' && phase.note?.trim() &&
        (name === 'contract' || (name === 'smoke' && approved.backend === false))) continue;
    else if (phase?.status !== 'pass') errors.push('Incomplete phase: '+name);
  }
  if (summary.findings?.red) failed.push('red findings');
  return {status:failed.length?'FAIL':errors.length?'BLOCKED':'PASS',errors:[...failed,...errors],devices:[...lanes],cases:Object.keys(current).length};
}
module.exports = {capture,validate};
