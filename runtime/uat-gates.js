'use strict';

// Release gates: the rules a journey run must meet before release, agreed once
// in qc.uat.json (releaseGates) and judged the same way on every run.
//
//   "releaseGates": true                      the six built-in gates
//   "releaseGates": [ { "id": "bugs" }, { "id": "platforms", "platforms": ["android", "ios"] }, ... ]
//
// Gate ids:
//   bugs        no bug that blocks the release (critical) or must be fixed (major)
//   ran         every planned check ran: none left, none that couldn't be checked
//   platforms   every platform ran at least one check (default: the platforms in the plan)
//   journeys    these journeys ran everywhere with no blocking or must-fix bug
//               (default: the funnels of criticalJourneys in qc.uat.json)
//   evidence    every open problem has its screenshots on disk
//   questions   no open question for the team
// Any gate takes a "label" to reword it. Gates never change the verdict: they
// show next to it, so the team sees which rule a release still misses.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_IDS = ['bugs', 'ran', 'platforms', 'journeys', 'evidence', 'questions'];
const LABELS = {
  bugs: 'No bug that blocks the release or must be fixed',
  ran: 'Every planned check ran',
  platforms: 'Tested on every platform',
  journeys: 'Critical journeys pass',
  evidence: 'Every problem has screenshot evidence',
  questions: 'No open question for the team',
};

// qc.uat.json -> the gate list saved into progress.json. Unknown ids are an
// error, so a typo is not silently a gate that always passes.
function normalize(uat = {}) {
  const raw = uat.releaseGates;
  if (!raw) return null;
  const list = raw === true ? DEFAULT_IDS.map(id => ({ id })) : raw;
  if (!Array.isArray(list)) throw new Error('releaseGates in qc.uat.json must be true or a list of gates');
  const critical = (uat.criticalJourneys || []).map(j => j.funnel || j.id).filter(Boolean);
  return list.map((g) => {
    const gate = typeof g === 'string' ? { id: g } : { ...g };
    if (!LABELS[gate.id]) throw new Error(`releaseGates: unknown gate "${gate.id}" (use ${DEFAULT_IDS.join(', ')})`);
    if (gate.id === 'journeys' && !gate.journeys) gate.journeys = critical;
    return gate;
  });
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const SERIOUS = new Set(['critical', 'major']);

// ctx: rows (dashboard journey rows with .state), groups (bug groups), issues
// (open problems, evidence or not), open (unresolved needs), dir, names
// (journey id -> name), platformName (id -> label), journeyOf (issue -> id),
// titleOf (issue -> short title), dateOf (ISO time -> text).
function evaluate(gates, ctx) {
  const { rows = [], groups = [], issues = [], open = [], dir = null, names = {}, platformName = x => x, journeyOf = () => '', titleOf = i => i.title || '', dateOf = iso => iso.slice(0, 10) } = ctx;
  const counted = rows.filter(r => r.state !== 'skipped');
  const ran = r => r.state === 'pass' || r.state === 'fail';
  const judge = (gate) => {
    switch (gate.id) {
      case 'bugs': {
        const crit = groups.filter(g => g.severity === 'critical').length;
        const maj = groups.filter(g => g.severity === 'major').length;
        return { met: !crit && !maj, value: crit || maj ? `${maj} must fix open · ${crit} block release` : 'none open' };
      }
      case 'ran': {
        const left = counted.filter(r => r.state === 'none').length;
        const blocked = counted.filter(r => r.state === 'blocked').length;
        const done = counted.filter(ran).length;
        const parts = [`${done} of ${counted.length} ran`];
        if (blocked) parts.push(`${blocked} couldn’t check`);
        if (left) parts.push(`${left} not yet`);
        return { met: counted.length > 0 && done === counted.length, value: parts.join(' · ') };
      }
      case 'platforms': {
        const want = gate.platforms && gate.platforms.length ? gate.platforms : [...new Set(counted.map(r => r.platform))];
        const missing = want.filter(pl => !counted.some(r => r.platform === pl && ran(r)));
        if (!want.length) return { met: false, value: 'no check planned' };
        return { met: !missing.length, value: missing.length ? `no check ran on ${missing.map(platformName).join(', ')}` : want.map(platformName).join(' + ') };
      }
      case 'journeys': {
        const ids = gate.journeys || [];
        const mine = counted.filter(r => ids.includes(r.id));
        if (!ids.length) return { met: false, value: 'no journeys named (criticalJourneys or journeys)' };
        if (!mine.length) return { met: false, value: 'none of these journeys is in the plan' };
        const bad = groups.filter(g => SERIOUS.has(g.severity) && g.list.some(i => ids.includes(journeyOf(i))));
        const notRun = mine.filter(r => !ran(r)).length;
        if (bad.length) {
          const g = bad[0];
          return { met: false, value: `${names[journeyOf(g.first)] || journeyOf(g.first)}: ${titleOf(g.first)}${bad.length > 1 ? ` · and ${bad.length - 1} more` : ''}` };
        }
        if (notRun) return { met: false, value: `${plural(notRun, 'check')} of ${mine.length} didn’t run` };
        return { met: true, value: `${plural(mine.length, 'check')} on ${plural(new Set(mine.map(r => r.id)).size, 'journey')}` };
      }
      case 'evidence': {
        const has = i => (i.evidence || []).length > 0 && (!dir || i.evidence.every(rel => fs.existsSync(path.join(dir, rel))));
        const with_ = issues.filter(has).length;
        if (!issues.length) return { met: true, value: 'no open problem' };
        return { met: with_ === issues.length, value: `${with_} of ${plural(issues.length, 'problem')}` };
      }
      case 'questions': {
        if (!open.length) return { met: true, value: 'none waiting' };
        const since = open.map(n => n.at).filter(Boolean).sort()[0];
        return { met: false, value: `${open.length} waiting${since ? ` since ${dateOf(since)}` : ''}` };
      }
      default: return { met: false, value: 'unknown gate' };
    }
  };
  return gates.map(g => ({ id: g.id, label: g.label || LABELS[g.id], ...judge(g) }));
}

// Plain text, for `uat.js gates` and the report.
function format(results) {
  const met = results.filter(r => r.met).length;
  return [`Release gates: ${met} of ${results.length} met`, ...results.map(r => `  ${r.met ? 'met    ' : 'NOT MET'} ${r.label}: ${r.value}`)].join('\n');
}

module.exports = { normalize, evaluate, format, DEFAULT_IDS, LABELS };
