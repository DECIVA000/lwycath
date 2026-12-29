// Run with node --test tests/report.test.cjs. Synthetic inputs only.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const html = readFileSync(join(__dirname, '../index.html'), 'utf8');
function reportTool() {
  const ctx = vm.createContext({window: {}, document: {addEventListener() {}}});
  for (const [, name, script] of html.matchAll(/<script data-source="([^"]+)">([\s\S]*?)<\/script>/g)) {
    if (name !== 'ui.updated.js') vm.runInContext(script, ctx, {filename: name});
  }
  const app = ctx.window.CAGPCI;
  app.prepareState();
  return app;
}

const measured = {
  height_cm: 171, weight_kg: 69, age: 60, hb: 13.5, sao2: 98, pcwp: 20,
  lpa_sys: 44, lpa_dia: 18, lpa_mean: 23,
  mpa_sys: 39, mpa_dia: 18, mpa_mean: 22, mpa_svo2: 76,
  rv_edp: 9, rv_svo2: 72.1, ra_mean: 6, ra_svo2: 76.9
};

test('compact CAG and RHC with measured means and unrounded Fick PVR', () => {
  const {STATE, SUMMARY} = reportTool();
  const [, lad, , rca] = STATE.angiography.vessels;
  lad.diffuseEctasia = rca.diffuseEctasia = true;
  lad.segments = [{segment: 'D1', stenosis: '50%'}];
  STATE.rhc = {...measured};
  const report = SUMMARY.buildSummary();
  assert.equal(report.slice(report.indexOf('CAG:'), report.indexOf('\n\nAbbreviations:')), `CAG:
• LM: patent
• LAD: Diffuse ectasia; D1 50%
• LCx: patent
• RCA: Diffuse ectasia

RHC:
• BSA: 1.81 m²
• PCWP: 20 mmHg
• LPA: 44/18 (23)
• MPA: 39/18 (22); SvO₂: 76 %
• RV EDP: 9 mmHg; SvO₂: 72.1 %
• RA mean: 6 mmHg; SvO₂: 76.9 %
• CO (Fick): 5.69 L/min
• PVR (Fick): 0.35 WU / 28.14 dynes·s·cm⁻⁵

Complications: nil`);
});

test('bilateral pullback order, oximetry and independent CO methods', () => {
  const {STATE, SUMMARY} = reportTool();
  STATE.rhc = {...measured, lpa_svo2: 77, rpa_sys: 40, rpa_dia: 13, rpa_mean: 21, rpa_svo2: 75, co_td: 5};
  const rows = SUMMARY.buildSummary().split('RHC:\n')[1].split('\n\n')[0].split('\n');
  assert.deepEqual(rows.map(row => row.split(':')[0].slice(2)), [
    'BSA','PCWP','LPA','RPA','MPA','RV EDP','RA mean','CO (Fick)','CO (TD)','PVR (Fick)','PVR (TD)'
  ]);
  assert.deepEqual(rows.slice(2, 5), [
    '• LPA: 44/18 (23); SvO₂: 77 %',
    '• RPA: 40/13 (21); SvO₂: 75 %',
    '• MPA: 39/18 (22); SvO₂: 76 %'
  ]);
  assert.equal(rows.at(-1), '• PVR (TD): 0.40 WU / 32.00 dynes·s·cm⁻⁵');
  STATE.rhc = {rpa_svo2: 75, pcwp: 10, rpa_mean: 18, co_td: 4};
  assert.doesNotMatch(SUMMARY.buildSummary(), /LPA|MPA|PVR/);
});

test('estimates require confirmation tied to site and pressures, measured means prevail', () => {
  const {STATE, SUMMARY, CALC} = reportTool();
  const r = STATE.rhc = {...measured, mpa_mean: '', lpa_mean: '', co_td: 5};
  assert.equal(CALC.rhcValues(r).pa.lpa.estimate, 80 / 3);
  assert.doesNotMatch(SUMMARY.buildSummary(), /estimated|PVR/);
  r.mpa_confirmed_pair = '39/18';
  assert.match(SUMMARY.buildSummary(), /MPA: 39\/18 \(25 estimated\)/);
  assert.equal(SUMMARY.buildSummary().match(/estimated MPA mean/g).length, 2);
  r.mpa_sys = 40;
  assert.doesNotMatch(SUMMARY.buildSummary(), /estimated|PVR/);
  r.mpa_confirmed_pair = '40/18';
  assert.match(SUMMARY.buildSummary(), /PVR \(TD\): 1.07 WU \/ 85.33 dynes/);
  r.mpa_mean = 22;
  assert.match(SUMMARY.buildSummary(), /MPA: 40\/18 \(22\)/);
  assert.doesNotMatch(SUMMARY.buildSummary(), /estimated/);
  for (const value of [17, 41, 'abc', '1e1', -1]) {
    r.mpa_mean = value;
    assert.ok(CALC.rhcValues(r).errors.mpa_mean);
    assert.doesNotMatch(SUMMARY.buildSummary(), /PVR|estimated|NaN/);
  }
});

test('missing inputs do not reuse derived values, real zero is preserved', () => {
  const {STATE, SUMMARY} = reportTool();
  STATE.rhc = {co_fick: 5, pvr_wu_fick: 2, co_td: 0};
  assert.doesNotMatch(SUMMARY.buildSummary(), /RHC:|NaN/);
  STATE.rhc = {...measured, pcwp: 22};
  assert.match(SUMMARY.buildSummary(), /0\.00 WU \/ 0\.00 dynes/);
  STATE.rhc = {ra_mean: 0, pcwp: 0, mpa_mean: 12, co_td: 4};
  assert.match(SUMMARY.buildSummary(), /PCWP: 0 mmHg\n• MPA: mean 12 mmHg\n• RA mean: 0 mmHg/);
  for (const key of ['mpa_mean', 'pcwp', 'mpa_svo2', 'sao2', 'hb', 'height_cm', 'weight_kg', 'age']) {
    STATE.rhc = {...measured, [key]: '', co_fick: 5, pvr_wu_fick: 2};
    assert.doesNotMatch(SUMMARY.buildSummary(), /PVR|NaN/);
  }
});

test('vessel findings combine with lesions and survive a JSON round trip', () => {
  const {STATE, SUMMARY, STORE} = reportTool();
  const lm = STATE.angiography.vessels[0];
  lm.calcification = true;
  assert.match(SUMMARY.buildSummary(), /• LM: Calcification\n/);
  lm.diffuseEctasia = true;
  assert.equal(SUMMARY.computeAutoDiagnosis(), '');
  lm.segments = [{segment:'ostial', stenosis:'70%', isr:true}];
  STORE.restore(JSON.parse(JSON.stringify(STATE)));
  assert.match(SUMMARY.buildSummary(), /• LM: Diffuse ectasia; Calcification; ostial 70% ISR\n• LAD: patent/);
});

const tdPressures = {
  mpa_sys: 39, mpa_dia: 18, lpa_mean: 23, pcwp: 12, co_td: 5
};

test('TD PVR uses measured MPA mean 22 even if the 39/18 estimate was confirmed', () => {
  const {STATE, CALC, SUMMARY} = reportTool();
  STATE.rhc = {...tdPressures, mpa_mean: 22, mpa_confirmed_pair: '39/18'};
  assert.equal(CALC.rhcValues(STATE.rhc).td.wu, 2);
  const report = SUMMARY.buildSummary();
  assert.match(report, /^• MPA: 39\/18 \(22\)$/m);
  assert.match(report, /^• PVR \(TD\): 2\.00 WU \/ 160\.00 dynes·s·cm⁻⁵$/m);
});

test('LPA mean 23 cannot replace a missing MPA mean for TD PVR', () => {
  const {STATE, CALC, SUMMARY} = reportTool();
  STATE.rhc = {...tdPressures, mpa_mean: ''};
  assert.ok(Number.isNaN(CALC.rhcValues(STATE.rhc).td.wu));
  const report = SUMMARY.buildSummary();
  assert.match(report, /^• LPA: mean 23 mmHg$/m);
  assert.match(report, /^• CO \(TD\): 5\.00 L\/min$/m);
  assert.doesNotMatch(report, /PVR/);
});

test('confirmed MPA estimate 25 is identified on both the pressure and TD PVR lines', () => {
  const {STATE, CALC, SUMMARY} = reportTool();
  STATE.rhc = {...tdPressures, mpa_mean: '', mpa_confirmed_pair: '39/18'};
  assert.equal(CALC.rhcValues(STATE.rhc).td.wu, 2.6);
  const report = SUMMARY.buildSummary();
  assert.match(report, /^• MPA: 39\/18 \(25 estimated\)$/m);
  assert.match(report, /^• PVR \(TD\): 2\.60 WU \/ 208\.00 dynes·s·cm⁻⁵ \(estimated MPA mean\)$/m);
});

function ffrCase(ffr) {
  const app = reportTool();
  const {pci, summary_tail} = app.STATE;
  pci.targets[0].main_vessel = 'LAD';
  pci.steps[0].action = 'Checked FFR';
  if (ffr !== undefined) pci.steps[0].ffr = ffr;
  summary_tail._auto = true;
  return app;
}

test('empty FFR including imported partial steps adds no findings or FFR diagnosis', () => {
  for (const data of [undefined, null, {}, {base_pdpa:' ', adenosine_200:'', adenosine_400:null},
                      {no_drift:'false', base_pdpa:false, adenosine_800:'invalid'}]) {
    const {STATE, SUMMARY, STORE} = ffrCase(data);
    STATE.summary_tail.diagnosis = 'Prior auto diagnosis and FFR to LAD';
    STORE.restore(JSON.parse(JSON.stringify(STATE)));
    assert.doesNotMatch(SUMMARY.buildSummary(), /PCI：|Check FFR|and FFR to|adenosine|Pd\/Pa|pressure drift/);
  }
});

test('FFR dose alone does not imply NTG, other doses or absence of drift', () => {
  const {STATE, SUMMARY} = ffrCase({adenosine_400: ' 0.80 '});
  const text = SUMMARY.buildSummary();
  assert.match(text, /Check FFR\n  adenosine 400 mcg IC: Pd\/Pa=0\.80\n/);
  assert.match(text, /CAG and FFR to LAD/);
  assert.doesNotMatch(text, /NTG|adenosine (200|800)|pressure drift/);
  const f = STATE.pci.steps[0].ffr;
  f.adenosine_400 = '';
  f.no_drift = true;
  assert.match(SUMMARY.buildSummary(), /No pressure drift when pulling out/);
  assert.doesNotMatch(SUMMARY.buildSummary(), /and FFR to|Pd\/Pa|Check FFR/);
  f.no_drift = false;
  assert.doesNotMatch(SUMMARY.buildSummary(), /pressure drift|PCI：/);
});

test('FFR values survive JSON round trip without populating an empty second target', () => {
  const {STATE, SUMMARY, STORE, newTarget} = ffrCase({
    base_pdpa:'0.98', adenosine_200:0.88, adenosine_800:'0.76', no_drift:true
  });
  const rca = newTarget('other');
  rca.main_vessel = 'RCA';
  STATE.pci.targets.push(rca);
  STATE.pci.stepsByTarget[rca.id] = [{action:'Checked FFR'}];
  STORE.restore(JSON.parse(JSON.stringify(STATE)));
  const report = SUMMARY.buildSummary();
  assert.match(report, /Check FFR with premedication NTG 200mcg IC, Pd\/Pa=0\.98\n  adenosine 200 mcg IC: Pd\/Pa=0\.88\n  adenosine 800 mcg IC: Pd\/Pa=0\.76\n  No pressure drift when pulling out/);
  assert.doesNotMatch(report, /adenosine 400|Target 2|FFR to .*RCA/);
  assert.match(report, /CAG and FFR to LAD/);
});

test('a flat legacy FFR step is not duplicated across equipment targets', () => {
  const {STATE, SUMMARY, STORE, newTarget} = ffrCase({base_pdpa:0.94});
  const rca = newTarget('other');
  rca.main_vessel = 'RCA';
  STATE.pci.targets.push(rca);
  const old = JSON.parse(JSON.stringify(STATE));
  delete old.pci.stepsByTarget;
  old.pci.steps[0].ui_active_targetId = rca.id;
  old.pci.steps[0].targetItems = {[rca.id]:[{}], [old.pci.targets[0].id]:[{}]};
  STORE.restore(old);
  const report = SUMMARY.buildSummary();
  assert.equal(report.match(/Pd\/Pa=0\.94/g).length, 1);
  assert.match(report, /FFR to RCA/);
  assert.doesNotMatch(report, /FFR to LAD|Target 1/);
});
