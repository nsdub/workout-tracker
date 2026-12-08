#!/usr/bin/env node
// Sanity tests for the pure engine against the real plan + imported history.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as E from '../js/engine.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const plan = JSON.parse(readFileSync(join(root, 'data/plan.json'), 'utf8'));
const bundle = JSON.parse(readFileSync(join(root, 'data/seed-bundle.json'), 'utf8'));
const history = bundle.history;

const slot = (type, id) => plan.sessions[type].exercises.find((x) => x.id === id);
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ✓ ${name}`); };

// ——— Phase calendar ———
ok('pre-program date has no phase', () => {
  assert.equal(E.phaseForDate(plan, '2026-07-10').phase, null);
});
ok('calibration week', () => {
  const i = E.phaseForDate(plan, '2026-07-15');
  assert.equal(i.phase.id, 'calibration');
  assert.equal(i.week, 1);
});
ok('meso1 week 2', () => {
  const i = E.phaseForDate(plan, '2026-07-27');
  assert.equal(i.phase.id, 'meso1');
  assert.equal(i.week, 2);
  // 5, not 4: the block absorbed the dropped 17-23 Aug back-off week.
  assert.equal(i.weeks, 5);
});
ok('deload by date', () => {
  assert.equal(E.phaseForDate(plan, '2026-09-23').phase.type, 'deload');
});
// The 17-23 Aug back-off was dropped on 2026-08-14 (panel ruling: eleven days
// away from the gym had already shed the block's fatigue). Meso 1 runs one week
// longer instead, and the first deload of the program is now 21-27 September.
// Pinned because the phase calendar fires on a DATE with nothing asking whether
// it still makes sense — a silent revert would cut every load 20% for a week.
ok('the dropped 17-23 Aug back-off stays dropped — that week is build', () => {
  const i = E.phaseForDate(plan, '2026-08-20');
  assert.equal(i.phase.id, 'meso1');
  assert.equal(i.phase.type, 'build');
  assert.equal(plan.phases.find((p) => p.id === 'deload1'), undefined);
  assert.equal(plan.phases.find((p) => p.type === 'deload').start, '2026-09-21');
});
ok('Meso 2 still starts 24 August — nothing downstream moved', () => {
  assert.equal(E.phaseForDate(plan, '2026-08-24').phase.id, 'meso2');
  assert.equal(E.phaseForDate(plan, '2026-08-23').phase.id, 'meso1');
  // The 14 Aug ruling moved nothing downstream. The 29 Oct restart did (below).
  assert.equal(plan.phases.find((p) => p.id === 'assessment').start, '2026-12-02');
});
// 28 Oct in New York, the athlete's call: Meso 3 restarted at the home gym
// after a block run across four gyms in four weeks. It first went in dated the
// 29th, the UTC date, while his phone read the 28th and kept him in the deload.
ok('Meso 3 restarts 28 October; deload, assessment and prep move four weeks', () => {
  assert.equal(E.phaseForDate(plan, '2026-10-27').phase.id, 'deload3');
  const w1 = E.phaseForDate(plan, '2026-10-28');
  assert.equal(w1.phase.id, 'meso3b');
  assert.equal(w1.phase.type, 'build');
  assert.equal(w1.week, 1);
  assert.equal(w1.weeks, 4);
  assert.equal(E.phaseForDate(plan, '2026-11-24').phase.id, 'meso3b');
  assert.equal(E.phaseForDate(plan, '2026-11-25').phase.id, 'deload4');
  assert.equal(E.phaseForDate(plan, '2026-12-02').phase.id, 'assessment');
  assert.equal(E.phaseForDate(plan, '2026-12-09').phase.id, 'prep');
  // the travel block keeps its own nights
  assert.equal(E.phaseForDate(plan, '2026-10-23').phase.id, 'meso3');
  // no day falls between two phases
  for (let i = 1; i < plan.phases.length; i++) {
    const next = new Date(plan.phases[i - 1].end + 'T12:00');
    next.setDate(next.getDate() + 1);
    assert.equal(plan.phases[i].start, next.toLocaleDateString('sv-SE'), `gap before ${plan.phases[i].id}`);
  }
});
ok('prep continues past its end date', () => {
  assert.equal(E.phaseForDate(plan, '2027-06-01').phase.id, 'prep');
});
ok('manual override wins', () => {
  assert.equal(E.phaseForDate(plan, '2026-07-27', 'deload2').phase.id, 'deload2');
});

// ——— Rotation ———
ok('rotation continues after last imported session (PullB → LegsB)', () => {
  assert.equal(E.rotationNext(plan, history), 'LegsB');
});
ok('empty history starts at PushA', () => {
  assert.equal(E.rotationNext(plan, []), 'PushA');
});
ok('manual day override wins over the rotation', () => {
  assert.equal(E.rotationNext(plan, history, 'PushA'), 'PushA');
});
ok('a day override the plan does not know falls back to the rotation', () => {
  assert.equal(E.rotationNext(plan, history, 'NotASession'), 'LegsB');
});
ok('a null day override keeps the automatic order', () => {
  assert.equal(E.rotationNext(plan, history, null), 'LegsB');
});

// ——— Prescriptions ———
const calib = E.phaseForDate(plan, '2026-07-15');
ok('calibration: 90% rounded DOWN to the program grid, never off it (170 → 150)', () => {
  const rx = E.prescribe(plan, history, 'PushA', slot('PushA', 'smith-incline-press'), calib);
  assert.equal(rx.basis, 'calibration');
  assert.equal(rx.sets.length, 4);
  // 170 × 0.9 = 153 → floored to the 5 lb upper grid = 150. NEVER 155
  // (that rounded UP, above the 90% target).
  assert.equal(rx.sets[0].weight, 150);
  assert.equal(rx.sets[0].reps, 6);
});
ok('calibration: cables/machines floor to the lift’s own step — no machine model, no pin snap', () => {
  // v84: the gym changes and the machines change with it (2026-09-02 and
  // since). The app no longer carries a ladder of one gym's pins; a back-off
  // rounds DOWN to the lift's increment and nothing else.
  const w = (id) => E.prescribe(plan, history, 'PushA', slot('PushA', id), calib).sets[0].weight;
  assert.equal(w('machine-chest-press'), 135);        // 150 × 0.9 = 135, on the 5 lb step
  assert.equal(w('cable-crossover-low-high'), 10);    // 15.5 × 0.9 = 13.95 → floored to 5 = 10
  assert.equal(w('rope-pushdown'), 50);               // 57.5 × 0.9 = 51.75 → 50
  assert.equal(w('cable-lateral-raise'), 5);          // 10.5 × 0.9 = 9.45 → 5 (never below one step)
});
ok('calibration: the leg press floors to the 10 lb lower step (240 → 210)', () => {
  const rx = E.prescribe(plan, history, 'LegsA', slot('LegsA', 'leg-press-low'), calib);
  assert.equal(rx.sets[0].weight, 210); // 240 × 0.9 = 216 → floored to 10
});
ok('calibration: null seed → verify', () => {
  const rx = E.prescribe(plan, history, 'PullA', slot('PullA', 'lat-pulldown-wide'), calib);
  assert.equal(rx.basis, 'verify');
  assert.equal(rx.sets[0].weight, null);
});

const meso = E.phaseForDate(plan, '2026-07-27');
ok('build with no post-calibration history → seed as-is', () => {
  const rx = E.prescribe(plan, history, 'PushA', slot('PushA', 'smith-incline-press'), meso);
  assert.equal(rx.basis, 'seed');
  assert.equal(rx.sets[0].weight, 170);
});
ok('legacy import never feeds prefill', () => {
  // Deadlift has rich legacy history; prefill must still come from the seed.
  const rx = E.prescribe(plan, history, 'PullA', slot('PullA', 'deadlift'), meso);
  assert.equal(rx.basis, 'seed');
});

const mkEntry = (date, type, id, sets, phase = 'meso1') => ({
  date, session_type: type, phase, week: 1,
  exercises: [{ id, name: id, sets }],
});

ok('double progression: all sets at top → up one increment, reps reset to min', () => {
  const h = [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', [
    { weight: 195, reps: 10 }, { weight: 195, reps: 10 }, { weight: 195, reps: 10 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'progress');
  assert.equal(rx.sets[0].weight, 200); // 195 + the 5 lb upper step
  assert.equal(rx.sets[0].reps, 8);
});
ok('double progression: +10 for deadlift', () => {
  const h = [...history, mkEntry('2026-07-21', 'PullA', 'deadlift', [
    { weight: 235, reps: 6 }, { weight: 235, reps: 6 }, { weight: 235, reps: 6 }, { weight: 235, reps: 6 },
  ])];
  const rx = E.prescribe(plan, h, 'PullA', slot('PullA', 'deadlift'), meso);
  assert.equal(rx.sets[0].weight, 245);
});
ok('incomplete session never triggers progression', () => {
  const h = [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', [
    { weight: 195, reps: 10 }, { weight: 195, reps: 10 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'repeat');
  assert.equal(rx.sets[0].weight, 195);
});
ok('short of top reps → hold the weight, ask one rep more than the weakest set', () => {
  const h = [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', [
    { weight: 195, reps: 10 }, { weight: 195, reps: 9 }, { weight: 195, reps: 8 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'repeat');
  assert.equal(rx.sets[0].weight, 195);
  // Echoing 10/9/8 back made the raise unreachable; asking the top of the
  // range on every set took neck flexion 12 → 20 on 5 Dec. One rep over his
  // weakest set, on every set, walks him to the top of the range.
  assert.deepEqual(rx.sets.map((s) => s.reps), [9, 9, 9]);
});
ok('a night longer than the plan keeps the WORKING sets, not the warm-ups', () => {
  // LegsA leg-extension is a 2-set slot; he logged 142.5/142.5/150. Taking the
  // first two retired the 150 he had already lifted, under a sentence claiming
  // the night carried over. Same rule the deload branch already follows.
  const s = slot('LegsA', 'leg-extension');
  const logged = Array.from({ length: s.sets + 1 }, (_, i) => ({ weight: i === s.sets ? 150 : 142.5, reps: 12 }));
  const rx = E.prescribe(plan, [...history, mkEntry('2026-07-26', 'LegsA', 'leg-extension', logged)], 'LegsA', s, meso);
  assert.equal(rx.sets.length, s.sets);
  // One working weight since 7 Dec: the heaviest weight he held inside the
  // range on two or more sets, on every set (no staircase). The single 150 is
  // not yet proven for a whole night.
  assert.deepEqual(rx.sets.map((q) => q.weight), Array(s.sets).fill(142.5));
});
ok('the held-weight rep ask is exactly what progressionMet tests for', () => {
  const s = slot('PushA', 'machine-chest-press');
  const h = [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', [
    { weight: 195, reps: 9 }, { weight: 195, reps: 9 }, { weight: 195, reps: 9 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', s, meso);
  // Log the prescription verbatim and the very next call must progress.
  const done = rx.sets.map((q) => ({ weight: q.weight, reps: q.reps }));
  assert.equal(E.progressionMet(done, s.repMax), true);
  const next = E.prescribe(plan, [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', done)], 'PushA', s, meso);
  assert.equal(next.basis, 'progress');
});
ok('a ramp becomes one working weight at its top; no raise until that weight is done twice', () => {
  // 5 Dec: "Why are we doing this weird step up of weight across the four sets".
  const h = [...history, mkEntry('2026-07-21', 'PullA', 'deadlift', [
    { weight: 225, reps: 6 }, { weight: 245, reps: 6 }, { weight: 255, reps: 6 }, { weight: 265, reps: 6 },
  ])];
  const s = slot('PullA', 'deadlift');
  const rx = E.prescribe(plan, h, 'PullA', s, meso);
  assert.deepEqual(rx.sets.map((q) => q.weight), Array(s.sets).fill(265));
  assert.deepEqual(rx.sets.map((q) => q.reps), Array(s.sets).fill(Math.min(Math.max(6, s.repMin), s.repMax)));
  assert.notEqual(rx.basis, 'progress');
});
ok('a drop set works from the weight he held inside the range, not the failed try', () => {
  // 27 Nov crossover: 17.5 for 10 (under a 12 floor), then 15.5 for 12, 12.
  const s = { id: 'cable-crossover-low-high', sets: 3, repMin: 12, repMax: 15 };
  const h = [...history, mkEntry('2026-11-27', 'PushA', s.id, [
    { weight: 17.5, reps: 10 }, { weight: 15.5, reps: 12 }, { weight: 15.5, reps: 12 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', s, meso);
  assert.deepEqual(rx.sets, [{ weight: 15.5, reps: 13 }, { weight: 15.5, reps: 13 }, { weight: 15.5, reps: 13 }]);
});

const deload = E.phaseForDate(plan, '2026-09-23');
ok('deload: −20% load, ~60% sets (4 → 2)', () => {
  const h = [...history, mkEntry('2026-08-10', 'PushA', 'smith-incline-press', [
    { weight: 200, reps: 8 }, { weight: 200, reps: 8 }, { weight: 200, reps: 8 }, { weight: 200, reps: 7 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'smith-incline-press'), deload);
  assert.equal(rx.basis, 'deload');
  assert.equal(rx.sets.length, 2);
  assert.equal(rx.sets[0].weight, 160);
});
ok('deload: rounds DOWN, never up past the 80% target (205 → 160)', () => {
  const h = [...history, mkEntry('2026-08-10', 'PushA', 'smith-incline-press', [
    { weight: 205, reps: 8 }, { weight: 205, reps: 8 }, { weight: 205, reps: 8 }, { weight: 205, reps: 8 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'smith-incline-press'), deload);
  // 205 × 0.8 = 164 → floored to 5 = 160. The old 2.5-grid gave 165, ABOVE the 80% target.
  assert.equal(rx.sets[0].weight, 160);
});
ok('deload keeps the WORKING sets of a ramp, not the warm-ups', () => {
  // A ramp deloaded from the front kept 155/185 and threw the 205 top set
  // away, while the card claimed "140 lb = 78% of 205" — arithmetic that was
  // simply false. The cut must take the last nSets.
  const h = [...history, mkEntry('2026-08-10', 'LegsB', 'smith-rdl', [
    { weight: 155, reps: 8 }, { weight: 185, reps: 8 }, { weight: 205, reps: 8 }, { weight: 205, reps: 8 },
  ])];
  const rx = E.prescribe(plan, h, 'LegsB', slot('LegsB', 'smith-rdl'), deload);
  assert.equal(rx.sets.length, 2);
  assert.deepEqual(rx.sets.map((s) => s.weight), [160, 160]);
  assert.equal(rx.prevTop, 205);
  // the headline % must be TRUE of the heaviest weight actually prescribed
  assert.equal(Math.round((Math.max(...rx.sets.map((s) => s.weight)) / rx.prevTop) * 100), rx.pct);
});
ok('meso 3 progresses off meso 2, skipping the deload entry', () => {
  const meso3 = E.phaseForDate(plan, '2026-09-29');
  const h = [...history,
    mkEntry('2026-09-15', 'PushA', 'smith-incline-press', [{ weight: 200, reps: 8 }, { weight: 200, reps: 8 }, { weight: 200, reps: 8 }, { weight: 200, reps: 8 }], 'meso2'),
    mkEntry('2026-09-23', 'PushA', 'smith-incline-press', [{ weight: 160, reps: 6 }, { weight: 160, reps: 6 }], 'deload2'),
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'smith-incline-press'), meso3);
  assert.equal(rx.basis, 'progress');
  assert.equal(rx.sets[0].weight, 205);
});
ok('prep holds weight even at top of range', () => {
  const prep = E.phaseForDate(plan, '2026-12-20');
  const h = [...history, mkEntry('2026-12-15', 'PushA', 'machine-chest-press', [
    { weight: 225, reps: 10 }, { weight: 225, reps: 10 }, { weight: 225, reps: 10 },
  ], 'prep')];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), prep);
  assert.equal(rx.basis, 'hold');
  assert.equal(rx.sets[0].weight, 225);
});

// ——— Stall detection ———
ok('3 flat sessions → stalled', () => {
  const flat = (d) => mkEntry(d, 'PushA', 'machine-chest-press', [
    { weight: 195, reps: 9 }, { weight: 195, reps: 8 }, { weight: 195, reps: 8 },
  ]);
  const h = [...history, flat('2026-07-21'), flat('2026-07-28'), flat('2026-08-04')];
  assert.equal(E.isStalled(plan, h, 'PushA', slot('PushA', 'machine-chest-press')), true);
});
ok('weight increase clears the stall', () => {
  const h = [...history,
    mkEntry('2026-07-21', 'PushA', 'machine-chest-press', [{ weight: 195, reps: 9 }]),
    mkEntry('2026-07-28', 'PushA', 'machine-chest-press', [{ weight: 195, reps: 10 }]),
    mkEntry('2026-08-04', 'PushA', 'machine-chest-press', [{ weight: 200, reps: 8 }]),
  ];
  assert.equal(E.isStalled(plan, h, 'PushA', slot('PushA', 'machine-chest-press')), false);
});
// 2026-11-17 audit: the "stalled" label compared his New York chest press
// with 165 for 10 on the Warsaw machine on 30 September. A different gym is a
// different machine; its numbers say nothing about whether THIS machine is
// moving. The stall window is the nights at the gym of the newest night.
ok('stall window stays at the newest night\'s gym — another gym\'s machine is not a plateau', () => {
  const at = (d, gym, w, r) => ({ ...mkEntry(d, 'PushB', 'machine-chest-press', [{ weight: w, reps: r }, { weight: w, reps: r }, { weight: w, reps: r }]), gym });
  const h = [...history,
    at('2026-09-30', 'Warsaw', 165, 10),
    at('2026-11-04', 'NYC', 150, 10),
    at('2026-11-12', 'NYC', 157.5, 10),
    at('2026-11-19', 'NYC', 160, 9),
  ];
  const s = slot('PushB', 'machine-chest-press');
  assert.equal(E.isStalled(plan, h, 'PushB', s), false, 'three climbing NYC nights are progress, whatever Warsaw read');
  const d = E.stallDetail(plan, h, 'PushB', 'machine-chest-press');
  assert.equal(d.weight, 160, 'the stuck-weight readout is this gym\'s too');
  // and a real plateau at the new gym still fires
  const flat = [...history,
    at('2026-09-30', 'Warsaw', 120, 12),
    at('2026-11-04', 'NYC', 150, 9), at('2026-11-12', 'NYC', 150, 9), at('2026-11-19', 'NYC', 150, 9),
  ];
  assert.equal(E.isStalled(plan, flat, 'PushB', s), true, 'three flat NYC nights still stall');
});
ok('legacy history alone never stalls', () => {
  assert.equal(E.stalledLifts(plan, history).length, 0);
});
ok('sortedHistory fences conditioning out — a cardio day is not a lifting night', () => {
  // Every screen that counted store.history RAW inherited the cardio entries
  // this filter exists to exclude: the session header read "night 63" on his
  // 62nd lift, and Mission Control's gauge read 7/6 nights over a six-day
  // rotation on 2026-07-22, -24 and -27. Exported so the views share the fence.
  const lift = mkEntry('2026-07-21', 'PullB', 'lat-pulldown-close', [{ weight: 120, reps: 10 }]);
  const cardio = { date: '2026-07-21', session_type: 'cardio', supplemental: true, exercises: [] };
  const older = mkEntry('2026-07-13', 'PullB', 'lat-pulldown-close', [{ weight: 120, reps: 10 }]);
  const out = E.sortedHistory([cardio, lift, older]);
  assert.equal(out.length, 2, 'the conditioning entry is not a night');
  assert.deepEqual(out.map((e) => e.date), ['2026-07-13', '2026-07-21'], 'and the result is date-sorted');
  assert.equal(E.sortedHistory([cardio]).length, 0, 'a cardio-only day counts as zero lifting nights');
});
ok('stallDetail reports the stuck weight and how long — the beacon states facts, not orders', () => {
  // The Mission tab answered a stall with "Swap variations at the next
  // deload" — an action he has no control to take, and one that contradicted
  // what his trainers had actually called for the flagged lift. The screen
  // now reports the fact and names who owns it, so it needs real numbers.
  const flat = (d) => mkEntry(d, 'PushA', 'machine-chest-press', [
    { weight: 195, reps: 9 }, { weight: 195, reps: 8 }, { weight: 195, reps: 8 },
  ]);
  const h = [...history, flat('2026-07-21'), flat('2026-07-28'), flat('2026-08-04')];
  const d = E.stallDetail(plan, h, 'PushA', 'machine-chest-press');
  assert.equal(d.weight, 195);
  assert.equal(d.sessions, 3);
  assert.deepEqual(d.dates, ['2026-07-21', '2026-07-28', '2026-08-04']);
  assert.equal(d.lastDate, '2026-08-04');
  // a lift with no performances in the window has nothing to report
  assert.equal(E.stallDetail(plan, [], 'PushA', 'machine-chest-press'), null);
});

// ——— PRs ———
ok('deadlift best ignores the 290×0 miss', () => {
  assert.equal(E.allTimeBest(history, 'deadlift').weight, 285);
});
ok('290×1 would be a PR, 285 is not', () => {
  assert.equal(E.isPR(history, 'deadlift', 290, 1), true);
  assert.equal(E.isPR(history, 'deadlift', 285, 5), false);
});

// ——— Validation ———
ok('>25% deviation from trailing average warns, with user-checkable math', () => {
  // no options: legacy entries normalize at factor 1 and no phase scales the
  // expectation, so the classic build-phase wording (and math) must hold.
  const warns = E.validateSet(plan, history, 'deadlift', 150, 5);
  const m = warns.find((w) => w.code === 'dev')?.msg ?? '';
  const [, pct, dir, avg] = m.match(/(\d+)% (lighter|heavier) than your recent top sets \(avg (\d+) lb\)/) ?? [];
  assert.ok(pct, `dev message malformed: ${m}`);
  assert.equal(dir, 'lighter');
  assert.equal(Number(pct), Math.round(Math.abs(150 - Number(avg)) / Number(avg) * 100), 'shown % must match shown avg');
  assert.equal(warns.some((w) => w.code === 'dev'), true);
});
ok('normal weight passes clean', () => {
  assert.equal(E.validateSet(plan, history, 'deadlift', 265, 5).length, 0);
});
ok('reps > 30 warns', () => {
  assert.equal(E.validateSet(plan, history, 'deadlift', 265, 31).some((w) => w.code === 'reps'), true);
});
ok('zero weight on a loaded lift warns; bodyweight lifts exempt', () => {
  assert.equal(E.validateSet(plan, history, 'deadlift', 0, 5).some((w) => w.code === 'zero'), true);
  assert.equal(E.validateSet(plan, history, 'hanging-leg-raise', 0, 10).length, 0);
});

// ——— Coach-audit rules ———
ok('rep gains at the same weight clear the stall flag', () => {
  const mk = (d, reps) => mkEntry(d, 'PushA', 'machine-chest-press',
    reps.map((r) => ({ weight: 195, reps: r })));
  const h = [...history, mk('2026-07-21', [8, 8, 8]), mk('2026-07-28', [9, 8, 8]), mk('2026-08-04', [10, 9, 8])];
  assert.equal(E.isStalled(plan, h, 'PushA', slot('PushA', 'machine-chest-press')), false);
});
ok('progressing out of calibration returns at least to the seed', () => {
  const h = [...history, {
    date: '2026-07-15', session_type: 'PushA', phase: 'calibration', week: 1,
    exercises: [{ id: 'smith-incline-press', name: 'x', sets: [6, 6, 6, 6].map(() => ({ weight: 155, reps: 8 })) }],
  }];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'smith-incline-press'), E.phaseForDate(plan, '2026-07-21'));
  assert.equal(rx.basis, 'progress');
  assert.equal(rx.sets[0].weight, 170); // max(seed 170, 155 + 5) — the earned floor binds
});
ok('smashing the ceiling by 2+ reps earns a double jump', () => {
  const h = [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', [
    { weight: 195, reps: 12 }, { weight: 195, reps: 12 }, { weight: 195, reps: 12 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.sets[0].weight, 205); // double jump = two 5 lb steps
});
ok('rep PR at a held weight is detected; matching reps are not', () => {
  assert.equal(E.isRepPR(history, 'deadlift', 255, 7), true);  // best at 255 is 6
  assert.equal(E.isRepPR(history, 'deadlift', 255, 6), false);
  assert.equal(E.isRepPR(history, 'deadlift', 999, 5), false); // never lifted
});

// ——— Honest % math (backoffInfo + phase-aware validation) ———
const mkSets = (w, r, count = 3) => Array.from({ length: count }, () => ({ weight: w, reps: r }));
// a plausible meso 1: four PushA visits climbing 175 → 180
const meso1Push = [
  mkEntry('2026-07-23', 'PushA', 'smith-incline-press', mkSets(175, 8, 4)),
  mkEntry('2026-07-30', 'PushA', 'smith-incline-press', mkSets(175, 8, 4)),
  mkEntry('2026-08-06', 'PushA', 'smith-incline-press', mkSets(180, 8, 4)),
  mkEntry('2026-08-13', 'PushA', 'smith-incline-press', mkSets(180, 8, 4)),
];

ok('backoffInfo reports the post-grid ratio, not the nominal target', () => {
  assert.deepEqual(E.backoffInfo(255, 0.9, 10), { weight: 220, pct: 86 }); // "90%" that is really 86
  assert.deepEqual(E.backoffInfo(35, 0.9, 5), { weight: 30, pct: 86 });
  assert.deepEqual(E.backoffInfo(180, 0.8, 5), { weight: 140, pct: 78 }); // "80%" that is really 78
  assert.deepEqual(E.backoffInfo(205, 0.8, 10), { weight: 160, pct: 78 });
});
ok('prescribe surfaces the real pct alongside the back-off weight', () => {
  const rx = E.prescribe(plan, history, 'PushA', slot('PushA', 'smith-incline-press'), calib);
  assert.equal(rx.sets[0].weight, 150);
  assert.equal(rx.pct, 88); // 150/170 — the label must never claim "90%"
  const h = [...history, mkEntry('2026-08-10', 'PushA', 'smith-incline-press', mkSets(180, 8, 4))];
  const drx = E.prescribe(plan, h, 'PushA', slot('PushA', 'smith-incline-press'), deload);
  assert.equal(drx.sets[0].weight, 140);
  assert.equal(drx.pct, 78); // 140/180, measured on the top set
});
ok("deload: the app's own 80% weight never trips the deviation warning", () => {
  const h = [...history, ...meso1Push];
  const { phase } = E.phaseForDate(plan, '2026-09-21');
  const warns = E.validateSet(plan, h, 'smith-incline-press', 140, 6, { phase });
  assert.equal(warns.some((w) => w.code === 'dev'), false);
  // small weights are where the grid floor bites hardest: incline-db-curl
  // history sits flat at 30, the deload ask is 20 — 33% off the raw average
  // and screaming, but dead-on for a −20% week measured honestly.
  const curl = E.validateSet(plan, history, 'incline-db-curl', 20, 6, { phase });
  assert.equal(curl.some((w) => w.code === 'dev'), false);
});
ok('deload: a genuine typo still warns, with honest recomputable numbers', () => {
  const h = [...history, ...meso1Push];
  const { phase } = E.phaseForDate(plan, '2026-09-21');
  const warns = E.validateSet(plan, h, 'smith-incline-press', 40, 6, { phase });
  const m = warns.find((w) => w.code === 'dev')?.msg ?? '';
  const [, pct, dir, exp] = m.match(/(\d+)% (lighter|heavier) than expected for deload \(~(\d+) lb = 80% of your (\d+) lb average\)/) ?? [];
  assert.ok(pct, `dev message malformed: ${m}`);
  assert.equal(dir, 'lighter');
  assert.equal(Number(pct), Math.round(Math.abs(40 - Number(exp)) / Number(exp) * 100), 'shown % must recompute from the shown lb figure');
  const heavy = E.validateSet(plan, h, 'smith-incline-press', 400, 6, { phase });
  assert.ok(heavy.find((w) => w.code === 'dev')?.msg.includes('heavier'));
});
ok('week after deload: deload entries are normalized, not averaged raw', () => {
  const h = [...history, ...meso1Push,
    mkEntry('2026-09-21', 'PushA', 'smith-incline-press', mkSets(140, 6, 2), 'deload2')];
  const { phase } = E.phaseForDate(plan, '2026-09-28');
  const warns = E.validateSet(plan, h, 'smith-incline-press', 185, 6, { phase });
  assert.equal(warns.some((w) => w.code === 'dev'), false);
});
ok("calibration entries are normalized into meso 1's baseline", () => {
  const h = [...history,
    mkEntry('2026-07-14', 'PushA', 'smith-incline-press', mkSets(165, 6, 4), 'calibration'),
    mkEntry('2026-07-16', 'PushA', 'smith-incline-press', mkSets(165, 6, 4), 'calibration'),
    mkEntry('2026-07-18', 'PushA', 'smith-incline-press', mkSets(165, 6, 4), 'calibration')];
  const warns = E.validateSet(plan, h, 'smith-incline-press', 185, 8, { phase: meso.phase });
  assert.equal(warns.some((w) => w.code === 'dev'), false);
});
ok('a weight equal to the prescription never warns (db-curl real-data regression)', () => {
  // legacy db-curl tops run 65–70 lb (per-pair logging); the calibration ask
  // from the 30 lb seed is 25 lb — a "60% lighter" screamer without immunity.
  const rx = E.prescribe(plan, history, 'PullA', slot('PullA', 'db-curl'), calib);
  assert.equal(rx.sets[0].weight, 25);
  const bare = E.validateSet(plan, history, 'db-curl', 25, 10, { phase: calib.phase });
  assert.equal(bare.some((w) => w.code === 'dev'), true, 'unfenceable legacy data still deviates');
  const warns = E.validateSet(plan, history, 'db-curl', 25, 10, { phase: calib.phase, prescribed: rx.sets[0].weight });
  assert.equal(warns.some((w) => w.code === 'dev'), false, 'the app never second-guesses its own ask');
});

// ——— Trainer-audit progression guards ———
ok('a per-exercise increment override wins over the upper/lower rule', () => {
  const p = { ...plan, exercises: { ...plan.exercises, 'db-fly': { name: 'DB Fly', increment: 2.5 } } };
  assert.equal(E.increment(p, 'db-fly'), 2.5);
  assert.equal(E.increment(plan, 'db-curl'), 2.5); // dumbbell isolation: one dumbbell at a time
  assert.equal(E.increment(plan, 'db-curl', 35), 5); // racks go in 5s from 25 lb
  assert.equal(E.increment(plan, 'db-lateral-raise'), 2.5); // 5 Dec: 17.5 → 22.5 skipped the 20
  assert.equal(E.increment(plan, 'machine-chest-press'), 5); // upper default untouched
  assert.equal(E.increment(plan, 'deadlift'), 10);
});
ok('calibration exit: a top far under the reduced ask never teleports to the seed', () => {
  // real shape: incline-db-curl seed 20, calibration ask 15, lifter managed 12.5
  const h = [...history, mkEntry('2026-07-16', 'PullB', 'incline-db-curl', mkSets(12.5, 10, 3), 'calibration')];
  const rx = E.prescribe(plan, h, 'PullB', slot('PullB', 'incline-db-curl'), E.phaseForDate(plan, '2026-07-21'));
  assert.equal(rx.basis, 'progress');
  assert.equal(rx.sets[0].weight, 15); // 12.5 + one dumbbell step — never a teleport to the seed
});
ok('calibration exit: face-pulls climb one plain step (22.5 → 27.5)', () => {
  const h = [...history, mkEntry('2026-07-15', 'PushA', 'face-pulls', mkSets(22.5, 15, 2), 'calibration')];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'face-pulls'), E.phaseForDate(plan, '2026-07-21'));
  assert.equal(rx.basis, 'progress');
  assert.equal(rx.sets[0].weight, 27.5);
});
ok('isolation lifts never double-jump, whatever the rep surplus', () => {
  // compound branch is pinned by the machine-chest-press double-jump test above
  const h = [...history, mkEntry('2026-07-21', 'PullA', 'db-curl', mkSets(35, 12, 3))];
  const rx = E.prescribe(plan, h, 'PullA', slot('PullA', 'db-curl'), meso);
  assert.equal(rx.basis, 'progress');
  assert.equal(rx.sets[0].weight, 40); // +5, never +10 on a curl
});
ok('oscillating back to an old weight is a stall, not progress', () => {
  const swing = (d, w) => mkEntry(d, 'PushA', 'machine-chest-press', mkSets(w, 8, 3));
  const h = [...history, swing('2026-07-21', 200), swing('2026-07-28', 195), swing('2026-08-04', 200), swing('2026-08-11', 195)];
  assert.equal(E.isStalled(plan, h, 'PushA', slot('PushA', 'machine-chest-press')), true);
});
ok('a trigger met for 3 flat sessions is a stall (fixed rep slots can trap)', () => {
  // face-pulls 15/15: progressionMet fires every visit, weight never moves
  const fp = (d) => mkEntry(d, 'PushA', 'face-pulls', mkSets(40, 15, 2));
  const h = [...history, fp('2026-07-21'), fp('2026-07-28'), fp('2026-08-04')];
  assert.equal(E.isStalled(plan, h, 'PushA', slot('PushA', 'face-pulls')), true);
});
ok('bodyweight prescription anchors on the best set, not the first (9,8,10 → 10)', () => {
  const h = [...history, mkEntry('2026-07-22', 'PushB', 'assisted-dips', [
    { weight: 0, reps: 9 }, { weight: 0, reps: 8 }, { weight: 0, reps: 10 },
  ])];
  const rx = E.prescribe(plan, h, 'PushB', slot('PushB', 'assisted-dips'), meso);
  assert.equal(rx.basis, 'bodyweight');
  assert.equal(rx.sets[0].reps, 10);
});

// ——— Conditioning (supplemental) entries are fenced from all lifting logic ———
ok('supplemental conditioning entry never moves rotation, PRs, or prescriptions', () => {
  const lifts = [
    { date: '2026-07-20', session_type: 'PushA', phase: 'meso1', exercises: [{ id: 'zz', name: 'ZZ', sets: [{ weight: 100, reps: 5 }] }] },
    { date: '2026-07-21', session_type: 'PullA', phase: 'meso1', exercises: [{ id: 'zz', name: 'ZZ', sets: [{ weight: 200, reps: 5 }] }] },
  ];
  const cardio = { date: '2026-07-22', session_type: 'cardio', supplemental: true, exercises: [], conditioning: { modality: 'Run', mins: 25, intensity: 'Easy' } };
  const withCardio = [...lifts, cardio];
  // "what's next" follows the last LIFT (PullA → LegsA), never resets to rot[0]
  assert.equal(E.rotationNext(plan, lifts), 'LegsA');
  assert.equal(E.rotationNext(plan, withCardio), 'LegsA');
  // best/PR readers ignore it and never throw on its empty exercises
  assert.equal(E.allTimeBest(withCardio, 'zz').weight, 200);
  assert.doesNotThrow(() => E.isRepPR(withCardio, 'zz', 200, 6));
});

// ——— Units and gyms: any weight he types is a weight he lifted ———
ok('the plan carries no machine ladders any more', () => {
  assert.equal(plan.gear, undefined);
  assert.equal(Object.values(plan.exercises).some((m) => m.gear), false);
  assert.equal(E.ladderFor, undefined); // the concept is gone, not hidden
});
ok('a HELD off-grid weight is repeated exactly as logged', () => {
  const h = [...history, mkEntry('2026-07-22', 'PushA', 'face-pulls', [
    { weight: 24, reps: 14 }, { weight: 24, reps: 14 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'face-pulls'), meso);
  assert.equal(rx.basis, 'repeat');
  assert.equal(rx.sets[0].weight, 24); // never snapped to somebody else's stack
});
ok('a COMPUTED raise is the logged weight plus one step, wherever it started', () => {
  const s = slot('PushA', 'face-pulls');
  const h = [...history, mkEntry('2026-07-22', 'PushA', 'face-pulls', [
    { weight: 24, reps: s.repMax }, { weight: 24, reps: s.repMax },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', s, meso);
  assert.equal(rx.basis, 'progress');
  assert.equal(rx.sets[0].weight, 29);
});
ok('a zero-weight set is never climbed FROM on the progress path either', () => {
  // the same anomaly applyCross already refused to touch: +5 from 0 invents a
  // 5 lb "working set". reps 10 = repMax exactly → the single +5 step (12
  // would earn the compound double-jump and muddy what this test is pinning)
  const h = [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', [
    { weight: 0, reps: 10 }, { weight: 195, reps: 10 }, { weight: 195, reps: 10 },
  ])];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'progress');
  // the anomaly is ignored, not copied: every set is at the working weight
  assert.deepEqual(rx.sets.map((s) => s.weight), [200, 200, 200]);
});
ok('lb ⇄ kg round-trips at the precision a dial shows', () => {
  assert.equal(E.roundW(E.toLb(52.5)), 115.743);
  assert.equal(Math.round(E.toKg(115.743) * 100) / 100, 52.5);
  assert.equal(Math.round(E.toKg(E.roundW(E.toLb(50))) * 100) / 100, 50);
});
ok('unitFor: exercise > plan default > lb; a gym profile overlays unit and swap without touching the plan', () => {
  assert.equal(E.unitFor(plan, 'deadlift'), 'lb');
  const kgPlan = { ...plan, units: 'kg' };
  assert.equal(E.unitFor(kgPlan, 'deadlift'), 'kg');
  const prof = { deadlift: { unit: 'kg', as: 'Trap bar deadlift' }, 'db-curl': { unit: 'nonsense', as: '  ' }, junk: null };
  const live = E.applyGymProfile(plan, prof);
  assert.equal(E.unitFor(live, 'deadlift'), 'kg');
  assert.equal(live.exercises.deadlift.as, 'Trap bar deadlift');
  assert.equal(E.unitFor(live, 'db-curl'), 'lb');       // an invalid unit is ignored
  assert.equal(live.exercises['db-curl'].as, undefined); // a blank swap is no swap
  assert.equal(plan.exercises.deadlift.unit, undefined); // the signed plan is untouched
  assert.equal(E.applyGymProfile(plan, {}), plan);       // no profile, same object
});
ok('a kg machine steps in kg: +2.5 kg, and back-offs floor to the kg step', () => {
  const live = E.applyGymProfile(plan, { 'machine-chest-press': { unit: 'kg' } });
  assert.ok(Math.abs(E.increment(live, 'machine-chest-press') - 5.5116) < 1e-3); // 2.5 kg in lb
  assert.equal(E.incrementShown(live, 'machine-chest-press'), 2.5);
  assert.equal(E.incrementShown(plan, 'machine-chest-press'), 5);
  const kg = (lb) => Math.round(E.toKg(lb) * 100) / 100;
  // held at 50 kg, every set at the top of the range → 52.5 kg next time
  const h = [...history, mkEntry('2026-07-21', 'PushA', 'machine-chest-press', mkSets(E.roundW(E.toLb(50)), 10, 3))];
  const rx = E.prescribe(live, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'progress');
  assert.equal(kg(rx.sets[0].weight), 52.5);
  // deload: 80% of 50 kg = 40 kg, already on the 2.5 kg step
  const drx = E.prescribe(live, h, 'PushA', slot('PushA', 'machine-chest-press'), deload);
  assert.equal(kg(drx.sets[0].weight), 40);
  // calibration off the 150 lb seed on a kg machine: 135 lb = 61.23 kg → floored to 60 kg
  const crx = E.prescribe(live, history, 'PushA', slot('PushA', 'machine-chest-press'), calib);
  assert.equal(kg(crx.sets[0].weight), 60);
  // and the deviation warning speaks kg on a kg machine
  const warns = E.validateSet(live, h, 'machine-chest-press', E.toLb(20), 8, { phase: meso.phase });
  assert.match(warns.find((w) => w.code === 'dev')?.msg ?? '', /kg\)$/);
});
ok('the card’s LAST strip is the visit prescribe actually read, fences and all', () => {
  // a deload entry is the most recent same-day-type visit, but the meso
  // prescription deliberately skips it — so the strip must show the meso
  // visit, not the deload, or the card contradicts its own sentence again.
  const meso3 = E.phaseForDate(plan, '2026-09-29');
  const h = [...history,
    mkEntry('2026-09-15', 'PushA', 'machine-chest-press', mkSets(195, 10, 3), 'meso2'),
    mkEntry('2026-09-23', 'PushA', 'machine-chest-press', mkSets(155, 6, 2), 'deload2'),
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso3);
  assert.equal(rx.source.date, '2026-09-15', 'source must be the visit the numbers came from');
  const row = E.previewSession(plan, h, 'PushA', meso3).find((r) => r.id === 'machine-chest-press');
  assert.equal(row.last.date, '2026-09-15', 'the displayed strip must match that same visit');
});
ok('a zero-weight set inside a real shape is never teleported to the cross top', () => {
  const h = [...history,
    mkEntry('2026-07-16', 'PushA', 'machine-chest-press', [
      { weight: 0, reps: 9 }, { weight: 142.5, reps: 9 }, { weight: 150, reps: 9 }]),
    mkEntry('2026-07-20', 'PushB', 'machine-chest-press', mkSets(157.5, 10, 3)),
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'cross');
  assert.deepEqual(rx.sets.map((s) => s.weight), [157.5, 157.5, 157.5]); // the anomaly is ignored, never climbed
});

// ——— Set-shape sanity: performed order + no up-then-down echoes ———
ok('prescriptions follow performed order (timestamps), not storage order', () => {
  // real shape from 2026-07-20 PushB: array [157.5, 142.5, 150] but the
  // timestamps prove a clean ascending ramp — the next ask must be the ramp,
  // not the scrambled array.
  const h = [...history, mkEntry('2026-07-22', 'PushB', 'machine-chest-press', [
    { weight: 157.5, reps: 10, at: 3000 }, { weight: 142.5, reps: 10, at: 1000 }, { weight: 150, reps: 10, at: 2000 },
  ])];
  const rx = E.prescribe(plan, h, 'PushB', slot('PushB', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'repeat'); // 10s in a 10–12 range: trigger not met
  // one working weight: the ramp's top, on every set
  assert.deepEqual(rx.sets.map((s) => s.weight), [157.5, 157.5, 157.5]);
});
ok('one night’s up-then-down is never echoed back as a staircase (30/37.5/30 → 30 flat, proven twice)', () => {
  // real shape from 2026-07-13 PullB straight-arm-pulldown; on 2026-07-21 the
  // app replayed the dip verbatim and the user rightly called it out.
  const h = [...history, mkEntry('2026-07-22', 'PullB', 'straight-arm-pulldown', [
    { weight: 30, reps: 13 }, { weight: 37.5, reps: 12 }, { weight: 30, reps: 12 },
  ])];
  const rx = E.prescribe(plan, h, 'PullB', slot('PullB', 'straight-arm-pulldown'), meso);
  // 37.5 was a single try; 30 was held on two sets (13, 12): one rep over
  // the weaker of them, on every set.
  assert.deepEqual(rx.sets.map((s) => s.weight), [30, 30, 30]);
  assert.deepEqual(rx.sets.map((s) => s.reps), [13, 13, 13]);
});

// ——— Cross-day progression: overlap days share their evidence ———
ok('a fresher, heavier day raises the whole shape (shape preserved)', () => {
  const h = [...history,
    mkEntry('2026-07-16', 'PushA', 'machine-chest-press', [
      { weight: 120, reps: 10 }, { weight: 142.5, reps: 8 }, { weight: 150, reps: 10 }]),
    mkEntry('2026-07-20', 'PushB', 'machine-chest-press', [
      { weight: 142.5, reps: 10 }, { weight: 150, reps: 10 }, { weight: 157.5, reps: 10 }]),
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'cross');
  assert.equal(rx.cross.sessionType, 'PushB');
  assert.equal(rx.cross.weight, 157.5);
  // one working weight, lifted to the proven weight
  assert.deepEqual(rx.sets.map((s) => s.weight), [157.5, 157.5, 157.5]);
});
ok('cross-day evidence must satisfy THIS slot’s rep floor', () => {
  // a heavy 157.5×6 on another day says nothing about an 8–10 slot
  const h = [...history,
    mkEntry('2026-07-16', 'PushA', 'machine-chest-press', mkSets(150, 9, 3)),
    mkEntry('2026-07-20', 'PushB', 'machine-chest-press', mkSets(157.5, 6, 3)),
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'repeat');
  assert.equal(rx.sets[0].weight, 150);
});
ok('cross-day floor fills a day that has NO history of the exercise yet', () => {
  // face-pulls close 4 days from one shared seed; a PushA that never logged
  // them post-calibration starts where the freshest day left off, not at seed
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'face-pulls', mkSets(25, 15, 2))];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'face-pulls'), meso);
  assert.equal(rx.basis, 'cross');
  assert.deepEqual(rx.sets.map((s) => s.weight), [25, 25]);
});
ok('two sessions on ONE date: the other day’s proof still counts', () => {
  // real in this history — 2026-01-10 PushA+PullA, 2026-02-13 PullA+PullB.
  // A `<=` fence used to discard same-date evidence entirely, silently
  // breaking the "progress carries across days" promise on the Mission screen.
  const h = [...history,
    mkEntry('2026-07-23', 'PushA', 'machine-chest-press', mkSets(150, 9, 3)),
    mkEntry('2026-07-23', 'PushB', 'machine-chest-press', mkSets(157.5, 12, 3)), // 157.5 is a real chest pin
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'cross');
  assert.equal(rx.cross.date, '2026-07-23');
  assert.equal(rx.sets[0].weight, 157.5);
});
ok('older cross-day work never overrides this day’s own newer choice', () => {
  const h = [...history,
    mkEntry('2026-07-16', 'PushB', 'machine-chest-press', mkSets(157.5, 10, 3)),
    mkEntry('2026-07-20', 'PushA', 'machine-chest-press', mkSets(142.5, 9, 3)), // deliberate back-off (real pin) after the 157.5s
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), meso);
  assert.equal(rx.basis, 'repeat');
  assert.equal(rx.sets[0].weight, 142.5);
});
ok('deload entries never set the cross-day floor', () => {
  const h = [...history,
    mkEntry('2026-07-16', 'PushA', 'machine-chest-press', mkSets(150, 9, 3)),
    mkEntry('2026-09-23', 'PushB', 'machine-chest-press', mkSets(160, 12, 3), 'deload2'),
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), E.phaseForDate(plan, '2026-09-29'));
  assert.equal(rx.basis, 'repeat');
  assert.equal(rx.sets[0].weight, 150);
});
ok('prep holds: no cross-day raises either', () => {
  const prep = E.phaseForDate(plan, '2026-12-20');
  const h = [...history,
    mkEntry('2026-12-15', 'PushA', 'machine-chest-press', mkSets(225, 10, 3), 'prep'),
    mkEntry('2026-12-17', 'PushB', 'machine-chest-press', mkSets(235, 10, 3), 'prep'),
  ];
  const rx = E.prescribe(plan, h, 'PushA', slot('PushA', 'machine-chest-press'), prep);
  assert.equal(rx.basis, 'hold');
  assert.equal(rx.sets[0].weight, 225);
});

// ——— Coach directives: the daily trainer review drives the prefills ———
const coachPkt = (over, extra = {}) => ({
  date: '2026-07-22', reviewed_through: '2026-07-21', overrides: over, ...extra,
});
// A packet is only fresh for a few days (COACH_MAX_AGE_DAYS), so coach tests
// prescribe for a night INSIDE that window rather than the generic `meso`
// fixture five days later — which is itself the behaviour being asserted.
const mesoNow = E.phaseForDate(plan, '2026-07-22');
ok('a fresh coach override becomes the prescription, reason attached', () => {
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'db-shrug', mkSets(70, 12, 3))];
  const coach = coachPkt([{ exercise: 'db-shrug', session: 'PullB', reason: 'hold here one more week', sets: mkSets(70, 12, 3) }]);
  const rx = E.prescribe(plan, h, 'PullB', slot('PullB', 'db-shrug'), mesoNow, coach);
  assert.equal(rx.basis, 'coach');
  assert.equal(rx.sets[0].weight, 70);
  assert.equal(rx.coach.reason, 'hold here one more week');
});
ok('the moment a session the trainer has not seen is logged, overrides expire', () => {
  const h = [...history,
    mkEntry('2026-07-21', 'PullB', 'db-shrug', mkSets(70, 12, 3)),
    mkEntry('2026-07-22', 'LegsB', 'leg-curl', mkSets(135, 10, 4)),
  ];
  const coach = coachPkt([{ exercise: 'db-shrug', session: 'PullB', sets: mkSets(70, 12, 3) }]);
  assert.equal(E.coachFresh(h, coach), false);
  const rx = E.prescribe(plan, h, 'PullB', slot('PullB', 'db-shrug'), mesoNow, coach);
  assert.equal(rx.basis, 'repeat'); // standing rules take back over, honestly
});
// 2026-10-29: locking a phase by hand changed nothing on the card, so the
// lock was made to set aside any packet written for another kind of phase.
// 2026-12-07: that rule kept every calendar-pinned packet off his card from
// 25 Nov to 6 Dec under a lock to Meso 3 (his 5 and 6 Dec notes). Now the
// trainer's fresh packet wins over a lock, except a lock to a DELOAD, which
// is him asking for a lighter week.
ok('a hand lock never hides the trainer, except a lock to a deload', () => {
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'db-shrug', mkSets(70, 12, 3))];
  const coach = coachPkt([{ exercise: 'db-shrug', session: 'PullB', sets: mkSets(55, 12, 2) }],
    { review: { block: { phase: 'meso1' } } });
  const s = slot('PullB', 'db-shrug');
  assert.equal(E.prescribe(plan, h, 'PullB', s, mesoNow, coach).basis, 'coach');
  const deload = E.phaseForDate(plan, '2026-07-22', 'deload2');
  const prep = E.phaseForDate(plan, '2026-07-22', 'prep');
  const meso3 = E.phaseForDate(plan, '2026-07-22', 'meso3');
  assert.equal(E.coachPhaseMatches(plan, coach, deload), false);
  assert.notEqual(E.prescribe(plan, h, 'PullB', s, deload, coach).basis, 'coach');
  assert.equal(E.prescribe(plan, h, 'PullB', s, prep, coach).basis, 'coach');
  assert.equal(E.prescribe(plan, h, 'PullB', s, meso3, coach).basis, 'coach');
  // the real case: an assessment packet under a lock to Meso 3
  const assess = coachPkt([{ exercise: 'db-shrug', session: 'PullB', sets: mkSets(70, 10, 3) }],
    { review: { block: { phase: 'prep' } } });
  assert.equal(E.coachPhaseMatches(plan, assess, meso3), true);
  // with NO lock, the kinds must still agree
  assert.equal(E.coachPhaseMatches(plan, assess, E.phaseForDate(plan, '2026-07-22')), false);
});
ok('a packet that names no phase is read by its date', () => {
  const coach = coachPkt([]);
  assert.equal(E.coachPhaseFor(plan, coach).id, 'meso1');
  assert.equal(E.coachPhaseMatches(plan, coach, E.phaseForDate(plan, '2026-07-22', 'deload3')), false);
  assert.equal(E.coachPhaseMatches(plan, coach, mesoNow), true);
});
ok('a big coach raise lands exactly as written — the trainer is not capped', () => {
  // 2026-12-07: the trainer is free. No cap above proven work, no rep ceiling,
  // no set budget. What it writes is what the card asks for.
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'face-pulls', mkSets(25, 15, 2))];
  const coach = coachPkt([{ exercise: 'face-pulls', sets: mkSets(60, 15, 2) }]);
  const rx = E.prescribe(plan, h, 'PullB', slot('PullB', 'face-pulls'), mesoNow, coach);
  assert.equal(rx.basis, 'coach');
  assert.deepEqual(rx.sets.map((q) => q.weight), [60, 60]);
});
ok('a kg override from the trainer lands as written', () => {
  const live = E.applyGymProfile(plan, { 'face-pulls': { unit: 'kg' } });
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'face-pulls', mkSets(E.roundW(E.toLb(10)), 15, 2))];
  const coach = coachPkt([{ exercise: 'face-pulls', sets: mkSets(E.toLb(30), 15, 2) }]);
  const rx = E.prescribe(live, h, 'PullB', slot('PullB', 'face-pulls'), mesoNow, coach);
  assert.equal(rx.basis, 'coach');
  assert.equal(Math.round(E.toKg(rx.sets[0].weight) * 100) / 100, 30);
});
ok('coach weights, reps, set count and set notes land as written', () => {
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'face-pulls', mkSets(25, 15, 2))];
  const coach = coachPkt([{ exercise: 'face-pulls', sets: [
    { weight: 24, reps: 15 }, { weight: 24, reps: 50, note: 'drop set to failure' },
    { weight: 20, reps: 20 }, { weight: 20, reps: 20 }, { weight: 15, reps: 25 }, { weight: 15, reps: 25 }, { weight: 10, reps: 30 },
  ] }]);
  const rx = E.prescribe(plan, h, 'PullB', slot('PullB', 'face-pulls'), mesoNow, coach);
  assert.equal(rx.sets.length, 7, 'no set budget');
  assert.equal(rx.sets[0].weight, 24);
  assert.equal(rx.sets[1].reps, 50, 'no rep ceiling');
  assert.equal(rx.sets[1].note, 'drop set to failure');
  assert.equal(rx.sets[0].note, undefined);
});
ok('a session-scoped override never leaks onto another day; unscoped applies anywhere', () => {
  const h = [...history, mkEntry('2026-07-20', 'PushB', 'face-pulls', mkSets(25, 15, 2))];
  const scoped = coachPkt([{ exercise: 'face-pulls', session: 'PushB', sets: mkSets(25, 15, 2) }]);
  assert.notEqual(E.prescribe(plan, h, 'PullB', slot('PullB', 'face-pulls'), mesoNow, scoped).basis, 'coach');
  const open = coachPkt([{ exercise: 'face-pulls', sets: mkSets(25, 15, 2) }]);
  assert.equal(E.prescribe(plan, h, 'PullB', slot('PullB', 'face-pulls'), mesoNow, open).basis, 'coach');
});
ok('a packet goes stale by the CALENDAR, not just by new logs', () => {
  // "Nothing logged since" alone let a weeks-old review keep driving the
  // numbers under a banner claiming it had read everything — straight across
  // a rest week and, worse, through a phase boundary into the deload.
  const coach = coachPkt([{ exercise: 'db-shrug', session: 'PullB', reason: 'hold', sets: mkSets(70, 12, 3) }]);
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'db-shrug', mkSets(70, 12, 3))];
  assert.equal(E.coachFresh(h, coach, '2026-07-22'), true);
  assert.equal(E.coachFresh(h, coach, '2026-07-25'), true, 'inside the window');
  assert.equal(E.coachFresh(h, coach, '2026-07-26'), false, 'past the window');
  // and the prescription itself falls back to the standing rules
  const rx = E.prescribe(plan, h, 'PullB', slot('PullB', 'db-shrug'), E.phaseForDate(plan, '2026-09-23'), coach);
  assert.equal(rx.basis, 'deload', 'a stale packet must never override a deload week');
});
ok('a loaded ask on a bodyweight slot is malformed; a zero-weight ask on a loaded slot is too', () => {
  const coach = coachPkt([
    { exercise: 'assisted-dips', sets: mkSets(50, 10, 3) },        // 50 lb on a bodyweight slot
    { exercise: 'db-shrug', session: 'PullB', sets: [{ weight: 0, reps: 12 }] }, // 0 lb on a loaded slot
  ]);
  const dips = E.prescribe(plan, history, 'PushB', slot('PushB', 'assisted-dips'), mesoNow, coach);
  assert.equal(dips.basis, 'bodyweight');
  const shrug = E.prescribe(plan, history, 'PullB', slot('PullB', 'db-shrug'), mesoNow, coach);
  assert.notEqual(shrug.basis, 'coach');
});
ok('the trainers CAN set a bodyweight hold — the plank is not out of their reach', () => {
  // "Your card will still say 60 because I cannot set a timed hold from here"
  // — the recovery seat, 2026-07-29 and again 2026-07-30. It was right, and
  // the block was the !meta.bodyweight guard on the coach branch.
  const s = slot('LegsB', 'plank'); // 2 × 60 sec — the exact slot it complained about
  const coach = coachPkt([{ exercise: 'plank', sets: [{ weight: 0, reps: 45 }, { weight: 0, reps: 45 }] }]);
  const rx = E.prescribe(plan, history, 'LegsB', s, mesoNow, coach);
  assert.equal(rx.basis, 'coach');
  assert.deepEqual(rx.sets.map((q) => q.reps), [45, 45]);
  assert.ok(rx.sets.every((q) => q.weight === 0), 'a bodyweight ask must never acquire a load');
});

// ——— previewSession: the whole night, and it MUST match the session screen ———
ok('previewSession returns every slot with the same numbers prescribe gives', () => {
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'db-shrug', mkSets(70, 12, 3))];
  const rows = E.previewSession(plan, h, 'PullB', meso);
  assert.equal(rows.length, plan.sessions.PullB.exercises.length);
  for (const slot of plan.sessions.PullB.exercises) {
    const row = rows.find((r) => r.id === slot.id);
    const rx = E.prescribe(plan, h, 'PullB', slot, meso);
    assert.deepEqual(row.sets, rx.sets, `${slot.id}: preview and prescribe must never disagree`);
    assert.equal(row.basis, rx.basis);
  }
});
ok('previewSession carries the coach packet and NEVER conflates the two histories', () => {
  // The card once showed the freshest work from ANY day under a sentence about
  // "this day's last visit", so three different sessions appeared at once and
  // the prescribed number matched none of them. last = the visit the numbers
  // came from; other = work done since on a different day. Separate, always.
  const h = [...history,
    mkEntry('2026-07-19', 'PullB', 'face-pulls', mkSets(22.5, 15, 2)),
    mkEntry('2026-07-20', 'PushB', 'face-pulls', mkSets(24, 15, 2)),
  ];
  const coach = coachPkt([{ exercise: 'db-shrug', session: 'PullB', reason: 'hold', sets: mkSets(70, 12, 3) }]);
  const rows = E.previewSession(plan, h, 'PullB', mesoNow, coach);
  assert.equal(rows.find((r) => r.id === 'db-shrug').basis, 'coach');
  const fp = rows.find((r) => r.id === 'face-pulls');
  assert.equal(fp.last.session, 'PullB');   // this day's own visit — what 'repeat' copies
  assert.equal(fp.last.date, '2026-07-19');
  assert.equal(fp.other.session, 'PushB');  // done since, on another day
  assert.equal(fp.other.date, '2026-07-20');
  assert.equal(fp.other.newer, true);
});
ok('no cross-day work → other is null, never a duplicate of last', () => {
  const h = [...history, mkEntry('2026-07-19', 'PullB', 'db-shrug', mkSets(70, 12, 3))];
  const row = E.previewSession(plan, h, 'PullB', meso).find((r) => r.id === 'db-shrug');
  assert.equal(row.last.date, '2026-07-19');
  assert.equal(row.other, null);
});
ok('previewSession is empty for an unknown session type, never throws', () => {
  assert.deepEqual(E.previewSession(plan, history, 'NopeC', meso), []);
});

// ——— Structural decisions: the trainers change the PROGRAM, the athlete rules ———
const prop = (o) => ({ date: '2026-07-22', ...o });
const acc = (p) => ({ proposal: p, decision: 'accepted' });
ok('an accepted removal drops the slot — and plan.json is untouched', () => {
  const p = prop({ kind: 'remove', exercise: 'face-pulls', scope: 'PushA' });
  const live = E.effectivePlan(plan, [acc(p)]);
  assert.equal(live.sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), false);
  assert.equal(plan.sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), true, 'the signed program must never be mutated');
  // scoped: the other days keep theirs
  assert.equal(live.sessions.PullB.exercises.some((x) => x.id === 'face-pulls'), true);
});
ok('declining, or deciding nothing, changes nothing at all', () => {
  const p = prop({ kind: 'remove', exercise: 'plank', scope: 'LegsB' });
  assert.deepEqual(E.effectivePlan(plan, [{ proposal: p, decision: 'declined' }]), plan);
  assert.deepEqual(E.effectivePlan(plan, []), plan);
});
ok('the newest decision on a proposal wins (undo is just another decision)', () => {
  const p = prop({ kind: 'remove', exercise: 'plank', scope: 'LegsB' });
  const live = E.effectivePlan(plan, [acc(p), { proposal: p, decision: 'declined' }]);
  assert.equal(live.sessions.LegsB.exercises.some((x) => x.id === 'plank'), true);
});
ok('volume, swap, reorder and add all apply — and a bogus one is ignored, not guessed', () => {
  const vol = E.effectivePlan(plan, [acc(prop({ kind: 'volume', exercise: 'standing-calf-raise', scope: 'LegsB', sets: 3 }))]);
  assert.equal(vol.sessions.LegsB.exercises.find((x) => x.id === 'standing-calf-raise').sets, 3);
  const sw = E.effectivePlan(plan, [acc(prop({ kind: 'swap', exercise: 'leg-extension', scope: 'LegsB', replacement: 'leg-press-low' }))]);
  assert.equal(sw.sessions.LegsB.exercises.some((x) => x.id === 'leg-press-low'), true);
  assert.equal(sw.sessions.LegsB.exercises.find((x) => x.id === 'leg-press-low').seed, null, 'a swapped-in lift must ask for its weight, not inherit one');
  const ro = E.effectivePlan(plan, [acc(prop({ kind: 'reorder', exercise: 'leg-curl', scope: 'LegsA', position: 0 }))]);
  assert.equal(ro.sessions.LegsA.exercises[0].id, 'leg-curl');
  const add = E.effectivePlan(plan, [acc(prop({ kind: 'add', exercise: 'hip-adductor', scope: 'LegsB', slot: { sets: 2, repMin: 12, repMax: 15 } }))]);
  assert.equal(add.sessions.LegsB.exercises.some((x) => x.id === 'hip-adductor'), true);
  // a swap naming an exercise that does not exist is dropped, never invented
  const bad = E.effectivePlan(plan, [acc(prop({ kind: 'swap', exercise: 'leg-curl', scope: 'LegsB', replacement: 'nordic-ham-curl' }))]);
  assert.deepEqual(bad.sessions.LegsB.exercises.map((x) => x.id), plan.sessions.LegsB.exercises.map((x) => x.id));
});
ok('a swap never carries the old slot\'s reps or units onto the new movement', () => {
  // THE 2026-07-30 REGRESSION. Plank → Hanging Leg Raise was accepted on
  // 2026-07-22. The swap spread the plank's slot ({repMin/repMax: 60,
  // repUnit: 'sec'}) and changed only the id, so the app prescribed "Hanging
  // Leg Raise 2 × 60 sec" — a rep exercise in stopwatch units, five times
  // the hardest set in his log. The replacement's own prescription wins.
  const sw = E.effectivePlan(plan, [acc(prop({ kind: 'swap', exercise: 'plank', scope: 'LegsB', replacement: 'hanging-leg-raise' }))]);
  const slot = sw.sessions.LegsB.exercises.find((x) => x.id === 'hanging-leg-raise');
  const native = E.nativeSlot(plan, 'hanging-leg-raise');
  assert.equal(slot.repUnit, undefined, 'a rep movement must not inherit repUnit "sec" from a timed slot');
  assert.equal(slot.repMin, native.repMin, 'reps come from the movement\'s own prescription in the plan');
  assert.equal(slot.repMax, native.repMax);
  assert.equal(slot.sets, plan.sessions.LegsB.exercises.find((x) => x.id === 'plank').sets,
    'set count belongs to the SLOT — a swap must not silently add or drop volume');
  // The trainer may reallocate explicitly, and then its slot wins outright.
  const explicit = E.effectivePlan(plan, [acc(prop({
    kind: 'swap', exercise: 'plank', scope: 'LegsB', replacement: 'hanging-leg-raise',
    slot: { sets: 3, repMin: 8, repMax: 10, rest: 90 },
  }))]);
  const e2 = explicit.sessions.LegsB.exercises.find((x) => x.id === 'hanging-leg-raise');
  assert.deepEqual([e2.sets, e2.repMin, e2.repMax, e2.rest], [3, 8, 10, 90]);
  // A swap that crosses the timed boundary with no shape to adopt is dropped
  // rather than guessed at — the same rule as an unknown replacement.
  const noShape = { ...plan, exercises: { ...plan.exercises, 'wall-sit': { name: 'Wall Sit', bodyweight: true, timed: true, role: 'core' } } };
  const dropped = E.effectivePlan(noShape, [acc(prop({ kind: 'swap', exercise: 'cable-crunch', scope: 'LegsB', replacement: 'wall-sit' }))]);
  assert.equal(dropped.sessions.LegsB.exercises.some((x) => x.id === 'wall-sit'), false,
    'no native slot + crosses timed boundary + no explicit slot → drop, never guess the units');
});
ok('an accepted KEEP retracts an earlier accepted change on that slot', () => {
  // the face-pull case: a removal was accepted on bad evidence, a later audit
  // overturned it. Accepting the keep must restore the slot without the
  // athlete hunting down and un-accepting the original.
  const remove = prop({ kind: 'remove', exercise: 'face-pulls', scope: 'PushA' });
  const keep = prop({ kind: 'keep', exercise: 'face-pulls', scope: 'PushA' });
  const gone = E.effectivePlan(plan, [acc(remove)]);
  assert.equal(gone.sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), false);
  const back = E.effectivePlan(plan, [acc(remove), acc(keep)]);
  assert.equal(back.sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), true);
  // scoped: a keep on PushA must not resurrect a removal accepted elsewhere
  const other = E.effectivePlan(plan, [
    acc(prop({ kind: 'remove', exercise: 'face-pulls', scope: 'PullB' })), acc(keep),
  ]);
  assert.equal(other.sessions.PullB.exercises.some((x) => x.id === 'face-pulls'), false);
});
ok('a KEEP retracts what came before it — it is not a permanent veto on the slot', () => {
  // THE 2026-07-30 REGRESSION. `keep` used to filter the whole accepted set
  // with no notion of time, so the 2026-07-22 face-pull reversal blocked
  // every LATER change to that slot forever: the panel could re-argue the
  // case with new evidence, he could tap Yes, and nothing would move.
  const at = (p, iso) => ({ proposal: p, decision: 'accepted', decided_at: iso });
  const remove22 = prop({ kind: 'remove', exercise: 'face-pulls', scope: 'PushA', date: '2026-07-22' });
  const keep22 = prop({ kind: 'keep', exercise: 'face-pulls', scope: 'PushA', date: '2026-07-22' });
  const remove30 = prop({ kind: 'remove', exercise: 'face-pulls', scope: 'PushA', date: '2026-07-30' });
  const ledger = [
    at(remove22, '2026-07-22T19:12:56.901Z'),
    at(keep22, '2026-07-22T20:24:44.214Z'),
    at(remove30, '2026-07-30T18:00:00.000Z'),
  ];
  assert.equal(E.effectivePlan(plan, ledger).sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), false,
    'a removal accepted AFTER the keep must apply — the keep only undid the one before it');
  // ...and with the last one absent, the keep still restores the slot.
  assert.equal(E.effectivePlan(plan, ledger.slice(0, 2)).sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), true);
  // Replay follows decided_at, not array position: the same three decisions
  // shuffled must produce the same program.
  const shuffled = [ledger[2], ledger[0], ledger[1]];
  assert.deepEqual(
    E.effectivePlan(plan, shuffled).sessions.PushA.exercises.map((x) => x.id),
    E.effectivePlan(plan, ledger).sessions.PushA.exercises.map((x) => x.id),
    'a merged or re-ordered ledger must not change what the program is',
  );
  // An UNSTAMPED decision appended to a stamped ledger is the "what would
  // accepting this do?" dry-run the validator runs. It must replay LAST, not
  // first — otherwise the 07-22 keep cancels it and the validator reports a
  // perfectly good proposal as a no-op.
  const dryRun = [...ledger.slice(0, 2), { proposal: remove30, decision: 'accepted' }];
  assert.equal(E.effectivePlan(plan, dryRun).sessions.PushA.exercises.some((x) => x.id === 'face-pulls'), false,
    'an undated decision holds its position in the ledger instead of jumping to the front');
});
ok('every exercise declares what it is FOR, and correctives are findable', () => {
  // purpose was unrepresentable in plan.json, which is why a reviewer could
  // price a 2-set joint-health movement as surplus rear-delt volume.
  const roles = Object.values(plan.exercises).map((m) => m.role);
  assert.equal(roles.every(Boolean), true, 'every exercise must declare a role');
  assert.equal(E.exMeta(plan, 'face-pulls').role, 'corrective');
  assert.equal(E.exMeta(plan, 'smith-incline-press').role, 'compound');
  assert.equal(E.exMeta(plan, 'plank').role, 'core');
});
ok('reprange flips what a slot asks for, without touching the movement', () => {
  // the two push days' ranges were backwards: he pressed HEAVIER on the day
  // labelled lighter, because on PushA the chest is pre-fatigued by inclines.
  const live = E.effectivePlan(plan, [
    acc(prop({ kind: 'reprange', exercise: 'machine-chest-press', scope: 'PushA', repMin: 10, repMax: 12 })),
    acc(prop({ kind: 'reprange', exercise: 'machine-chest-press', scope: 'PushB', repMin: 8, repMax: 10 })),
  ]);
  const a = live.sessions.PushA.exercises.find((x) => x.id === 'machine-chest-press');
  const b = live.sessions.PushB.exercises.find((x) => x.id === 'machine-chest-press');
  assert.deepEqual([a.repMin, a.repMax], [10, 12]);
  assert.deepEqual([b.repMin, b.repMax], [8, 10]);
  assert.equal(a.id, 'machine-chest-press', 'the movement itself is untouched');
  assert.equal(a.sets, plan.sessions.PushA.exercises.find((x) => x.id === 'machine-chest-press').sets);
  // and the new range drives the actual prescription's progression trigger
  const rows = E.previewSession(live, history, 'PushA', meso);
  assert.equal(rows.find((r) => r.id === 'machine-chest-press').repMax, 12);
});
ok('an accepted change flows into the actual prescription', () => {
  const live = E.effectivePlan(plan, [acc(prop({ kind: 'volume', exercise: 'standing-calf-raise', scope: 'LegsB', sets: 3 }))]);
  const rows = E.previewSession(live, history, 'LegsB', meso);
  assert.equal(rows.find((r) => r.id === 'standing-calf-raise').sets.length, 3);
  assert.equal(rows.some((r) => r.id === 'plank'), true, 'untouched slots survive');
});

// ——— A SLOT'S LOAD HISTORY IS ONLY THE NIGHTS HE DID THE SAME MOVEMENT ———
// 2026-09-17: the Calf Press slot was logged `as: "Kettlebell swing/thrusts"`
// at 35/40/45. He had told the app exactly what he did — the app's own "Doing
// something else here" — and nothing in the load chain read the field, so a
// kettlebell swing became the calf press's new level and the next build
// session would have asked 40/45/50 of a proven 300 lb calf press. The gym
// profile carries what he does in the slot NOW; a night logged under anything
// else is a different exercise.
ok('a substitute night never seeds the slot it was logged in', () => {
  const h = [
    { date: '2026-08-02', session_type: 'LegsB', phase: 'meso1', exercises: [{ id: 'standing-calf-raise', sets: [{ weight: 280, reps: 15 }, { weight: 280, reps: 15 }, { weight: 280, reps: 15 }, { weight: 280, reps: 15 }] }] },
    { date: '2026-08-20', session_type: 'LegsB', phase: 'meso1', exercises: [{ id: 'standing-calf-raise', sets: [{ weight: 300, reps: 13 }, { weight: 300, reps: 13 }, { weight: 300, reps: 12 }, { weight: 300, reps: 12 }] }] },
    // the kettlebell night, logged in the calf press slot
    { date: '2026-09-05', session_type: 'LegsB', phase: 'meso2', exercises: [{ id: 'standing-calf-raise', as: 'Kettlebell swing/thrusts', sets: [{ weight: 35, reps: 15 }, { weight: 40, reps: 15 }, { weight: 45, reps: 15 }] }] },
  ];
  const meso2 = E.phaseForDate(plan, '2026-09-10');

  // Back on the calf press: the kettlebell night is not this movement's
  // history and is skipped. 300×12-13 across the board is the top of the
  // 12-15 ask, so the progression trigger fires off THAT night.
  const onProgram = E.prescribe(plan, h, 'LegsB', slot('LegsB', 'standing-calf-raise'), meso2);
  assert.equal(onProgram.source.date, '2026-08-20',
    `read from ${onProgram.source.date} — a kettlebell swing is being read as a calf press`);
  assert.ok(onProgram.sets.every((s) => s.weight >= 300),
    `prescribed ${onProgram.sets.map((s) => s.weight).join('/')} — the slot regressed to the substitute's weights`);

  // Still doing kettlebell swings here: that IS the movement, so its own
  // night is the one to build from and the calf press numbers are irrelevant.
  const sub = E.applyGymProfile(plan, { 'standing-calf-raise': { as: 'Kettlebell swing/thrusts' } });
  const onSub = E.prescribe(sub, h, 'LegsB', slot('LegsB', 'standing-calf-raise'), meso2);
  assert.equal(onSub.source.date, '2026-09-05');
  assert.ok(onSub.sets.every((s) => s.weight <= 50),
    `prescribed ${onSub.sets.map((s) => s.weight).join('/')} for a kettlebell swing — it read the calf press history`);

  // A record belongs to the movement that set it, in both directions.
  assert.equal(E.allTimeBest(h, 'standing-calf-raise', { as: null }).weight, 300);
  assert.equal(E.allTimeBest(h, 'standing-calf-raise', { as: 'Kettlebell swing/thrusts' }).weight, 45);
  assert.equal(E.isPR(h, 'standing-calf-raise', 50, 15, { as: 'Kettlebell swing/thrusts' }), true,
    '50 lb beats every kettlebell night logged — that is a record for this movement');
  assert.equal(E.isPR(h, 'standing-calf-raise', 50, 15, { as: null }), false,
    '50 lb is not a calf press record against 300');
  // Unfenced still means unfenced: every existing caller keeps its behaviour.
  assert.equal(E.allTimeBest(h, 'standing-calf-raise').weight, 300);

  // Three substitute nights in a row are not this movement stalling.
  const subRun = [
    h[0], h[1],
    { date: '2026-09-05', session_type: 'LegsB', phase: 'meso2', exercises: [{ id: 'standing-calf-raise', as: 'Kettlebell swing/thrusts', sets: [{ weight: 45, reps: 15 }] }] },
    { date: '2026-09-11', session_type: 'LegsB', phase: 'meso2', exercises: [{ id: 'standing-calf-raise', as: 'Kettlebell swing/thrusts', sets: [{ weight: 45, reps: 15 }] }] },
    { date: '2026-09-17', session_type: 'LegsB', phase: 'meso2', exercises: [{ id: 'standing-calf-raise', as: 'Kettlebell swing/thrusts', sets: [{ weight: 45, reps: 15 }] }] },
  ];
  assert.equal(E.isStalled(plan, subRun, 'LegsB', slot('LegsB', 'standing-calf-raise')), false,
    'the calf press was flagged as stalled on three nights he spent swinging a kettlebell');
  assert.equal(E.isStalled(sub, subRun, 'LegsB', slot('LegsB', 'standing-calf-raise')), true,
    'the kettlebell swing HAS sat at 45 for three sessions and that is a real stall');
});

// Progress made on another day only carries across if it was the same
// movement — applyCross lifts a whole shape onto "proven" work, and a
// substitute is not proof about this slot's lift.
ok('cross-day progress does not carry from a substitute', () => {
  const h = [
    { date: '2026-09-02', session_type: 'LegsA', phase: 'meso2', exercises: [{ id: 'standing-calf-raise', as: 'Kettlebell swing/thrusts', sets: [{ weight: 45, reps: 15 }] }] },
    { date: '2026-09-04', session_type: 'LegsB', phase: 'meso2', exercises: [{ id: 'standing-calf-raise', sets: [{ weight: 240, reps: 15 }, { weight: 240, reps: 15 }] }] },
    { date: '2026-09-09', session_type: 'LegsA', phase: 'meso2', exercises: [{ id: 'standing-calf-raise', sets: [{ weight: 285, reps: 15 }] }] },
  ];
  const s = slot('LegsB', 'standing-calf-raise');
  const cross = E.crossDayBest(plan, h, 'LegsB', s, '2026-09-04');
  assert.equal(cross.weight, 285, 'the same movement on another day still carries');
  const sub = E.applyGymProfile(plan, { 'standing-calf-raise': { as: 'Kettlebell swing/thrusts' } });
  const crossSub = E.crossDayBest(sub, h, 'LegsB', s, null);
  assert.equal(crossSub.weight, 45, 'a substitute slot must read the substitute’s cross-day work, not the lift’s');
});

// ——— THE TRAINER OWNS THE PROGRAM (v88) ———
// 2026-10-13: "if this was a real trainer I would have fired him months ago."
// The program is a file the daily review writes; the app runs it as-is.
const programOf = (over = {}) => ({
  version: 4, date: '2026-10-14', written_by: 'daily-training-brief',
  sessions: {
    ...Object.fromEntries(Object.entries(plan.sessions).map(([k, s]) => [k, { name: s.name, exercises: s.exercises.map((x) => ({ ...x })) }])),
    PushA: { name: 'Push A', exercises: [
      { id: 'machine-chest-press', sets: 4, repMin: 8, repMax: 10, rest: 120 },
      { id: 'nordic-curl-x', sets: 2, repMin: 6, repMax: 8, rest: 90 },
    ] },
  },
  exercises: { 'nordic-curl-x': { name: 'Nordic Curl', role: 'hypertrophy', bodyweight: true, muscles: { primary: ['hamstrings'], secondary: ['glutes'] } } },
  targets: { chest: { min: 10, max: 18 } },
  changes: [
    { version: 2, date: '2026-10-01', session: 'PushA', exercise: 'machine-chest-press', kind: 'sets', before: { sets: 3 }, after: { sets: 4 }, why: 'x', evidence: [] },
    { version: 4, date: '2026-10-14', session: 'PushA', exercise: 'nordic-curl-x', kind: 'add', before: null, after: { sets: 2 }, why: 'y', evidence: [] },
  ],
  ...over,
});
ok('the program file IS the program: its sessions replace the plan’s and its lifts join the catalogue', () => {
  const live = E.effectivePlan(plan, [acc(prop({ kind: 'remove', exercise: 'face-pulls', scope: 'PushA' }))], programOf());
  assert.deepEqual(live.sessions.PushA.exercises.map((x) => x.id), ['machine-chest-press', 'nordic-curl-x']);
  assert.equal(live.sessions.PushA.exercises[0].sets, 4);
  assert.equal(E.exMeta(live, 'nordic-curl-x').name, 'Nordic Curl', 'a trainer-added lift must be a real exercise to the app');
  assert.equal(live.programVersion, 4);
  // the decisions ledger is history once a program exists: it is NOT re-applied on top
  assert.equal(live.sessions.PullB.exercises.some((x) => x.id === 'face-pulls'), true);
  assert.equal(plan.sessions.PushA.exercises.length, 8, 'plan.json is never mutated');
  // and the other five days come through untouched, name included
  assert.equal(live.sessions.LegsB.name, plan.sessions.LegsB.name);
});
ok('no program file → the old plan + decisions overlay still runs (first pull on an old install)', () => {
  const p = prop({ kind: 'remove', exercise: 'face-pulls', scope: 'PushA' });
  assert.deepEqual(E.effectivePlan(plan, [acc(p)], null).sessions, E.effectivePlan(plan, [acc(p)]).sessions);
  // a malformed program (no sessions) is ignored, never half-applied
  assert.deepEqual(E.effectivePlan(plan, [acc(p)], { version: 9 }).sessions, E.effectivePlan(plan, [acc(p)]).sessions);
});
ok('a program prescribes like any plan: the new slot shape drives the card', () => {
  const live = E.effectivePlan(plan, [], programOf());
  const rows = E.previewSession(live, history, 'PushA', meso);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sets.length, 4);
  assert.equal(rows[1].bodyweight, true);
});
ok('unseen changes are the ones newer than what this phone has shown', () => {
  const pg = programOf();
  assert.deepEqual(E.programChangesSince(pg, 0).map((c) => c.version), [2, 4]);
  assert.deepEqual(E.programChangesSince(pg, 2).map((c) => c.version), [4]);
  assert.deepEqual(E.programChangesSince(pg, 4), []);
  assert.deepEqual(E.programChangesSince(null, 0), []);
});
ok('a fresh review steers tonight’s session; his own pin outranks it; a stale one is ignored', () => {
  // history ends on a PullB in the seed bundle → rotation says LegsB
  const last = E.sortedHistory(history).at(-1).date;
  const steer = { date: last, reviewed_through: last, session_expected: 'LegsA', overrides: [] };
  assert.equal(E.nextSession(plan, history, { coach: steer, today: last }), 'LegsA', 'a fresh packet naming the skipped day must win over the rotation');
  assert.equal(E.nextSession(plan, history, { coach: steer, today: last, override: 'PushB' }), 'PushB', 'his pin outranks the trainer');
  assert.equal(E.nextSession(plan, history, { coach: { ...steer, session_expected: 'Nope' }, today: last }), 'LegsB', 'an unknown session falls back to the rotation');
  // stale by the calendar, or by a night logged since: the rotation decides
  assert.equal(E.nextSession(plan, history, { coach: steer, today: '2027-01-01' }), 'LegsB');
  const later = [...history, mkEntry('2027-01-02', 'LegsB', 'leg-curl', mkSets(100, 10, 3))];
  assert.equal(E.nextSession(plan, later, { coach: steer, today: '2027-01-02' }), 'PushA');
  assert.equal(E.nextSession(plan, history, {}), 'LegsB', 'no packet, no pin: the rotation');
});
ok('weekly sets per muscle: primary counts 1, secondary ½, untagged counts nothing, every muscle is present', () => {
  const tagged = {
    ...plan,
    rotation: ['PushA', 'LegsA'],
    sessionsPerWeek: 2, // one pass a week: this test is about the crediting, not the scaling
    sessions: {
      PushA: { name: 'Push A', exercises: [{ id: 'bench-x', sets: 4 }, { id: 'untagged-x', sets: 3 }] },
      LegsA: { name: 'Legs A', exercises: [{ id: 'squat-x', sets: 3 }] },
    },
    exercises: {
      'bench-x': { name: 'Bench', muscles: { primary: ['chest'], secondary: ['triceps', 'front-delts'] } },
      'squat-x': { name: 'Squat', muscles: { primary: ['quads', 'glutes'], secondary: ['adductors'] } },
      'untagged-x': { name: 'Mystery' },
    },
  };
  const w = E.plannedWeeklyByMuscle(tagged);
  assert.equal(w.chest, 4);
  assert.equal(w.triceps, 2);
  assert.equal(w['front-delts'], 2);
  assert.equal(w.quads, 3);
  assert.equal(w.glutes, 3);
  assert.equal(w.adductors, 1.5);
  assert.equal(w.lats, 0);
  assert.deepEqual(Object.keys(w), E.MUSCLES, 'every muscle must be present, zero or not');
  // done: only sets that carry work, credited the same way
  const done = E.doneByMuscle(tagged, [
    { date: '2026-10-01', session_type: 'PushA', exercises: [{ id: 'bench-x', sets: [{ weight: 100, reps: 10 }, { weight: 100, reps: 0 }, { weight: 100, reps: 8 }] }] },
    { date: '2026-10-02', supplemental: true, conditioning: { mins: 20 } },
  ]);
  assert.equal(done.chest, 2);
  assert.equal(done.triceps, 1);
  assert.equal(done.quads, 0);
});

ok('direct weekly sets count primaries only — one convention can be checked against the other', () => {
  const tagged = {
    sessionsPerWeek: 2, // one pass a week: this test is about the convention, not the scaling
    sessions: { PushA: { name: 'Push A', exercises: [{ id: 'bench-x', sets: 4 }] }, PullA: { name: 'Pull A', exercises: [{ id: 'row-x', sets: 3 }] } },
    exercises: {
      'bench-x': { name: 'Bench', muscles: { primary: ['chest'], secondary: ['triceps'] } },
      'row-x': { name: 'Row', muscles: { primary: ['upper-back', 'lats'], secondary: ['biceps'] } },
    },
  };
  const d = E.directWeeklyByMuscle(tagged);
  assert.equal(d.chest, 4);
  assert.equal(d.triceps, 0, 'a secondary mover gets no direct credit');
  assert.equal(d['upper-back'], 3);
  assert.equal(d.lats, 3);
  assert.equal(d.biceps, 0);
  assert.deepEqual(Object.keys(d), E.MUSCLES);
});

ok('neck is a muscle the trainer can program (2026-11-18: "there are no neck exercises in the program")', () => {
  assert.ok(E.MUSCLES.includes('neck'), 'neck must be in the muscle list, or no review can see it');
  // The trainer writes its own neck lift under program.exercises; the muscle
  // tag must count like any other.
  const withNeck = { ...plan, exercises: { ...plan.exercises, 'neck-x': { name: 'Neck', role: 'hypertrophy', muscles: { primary: ['neck'], secondary: ['traps'] } } } };
  const c = E.creditSets(withNeck, 'neck-x', 3);
  assert.equal(c.neck, 3);
  assert.equal(c.traps, 1.5);
});

// ——— 7 Dec: tonight-only swaps draw from real alternates ———
ok('alternates: the trainer’s picks first, then same-muscle lifts, each with his last visit', () => {
  const p0 = { ...plan, exercises: { ...plan.exercises } };
  const s = { id: 'seated-cable-row-wide', alternates: ['chest-supported-db-row'] };
  const h = [...history, mkEntry('2026-11-28', 'PullA', 'chest-supported-db-row', mkSets(50, 10, 3))];
  const alts = E.alternatesFor(p0, s, h);
  assert.equal(alts[0].id, 'chest-supported-db-row');
  assert.equal(alts[0].picked, true);
  assert.equal(alts[0].last.date, '2026-11-28');
  assert.ok(alts.length > 1 && alts.slice(1).every((a) => !a.picked));
  const first = p0.exercises['seated-cable-row-wide'].muscles.primary[0];
  assert.ok(alts.slice(1).every((a) => p0.exercises[a.id].muscles.primary[0] === first));
  assert.ok(!alts.some((a) => a.id === s.id));
});

ok('a substitute named the same as the lift is the lift (6 Dec "Seated cable row wide")', () => {
  assert.equal(E.sameLiftName('Seated cable row wide', 'Seated Cable Row (wide)'), true);
  assert.equal(E.sameLiftName('Db curl', 'DB Curl'), true);
  assert.equal(E.sameLiftName('Smith bent over row', 'Seated Cable Row (wide)'), false);
  const s = { id: 'seated-cable-row-wide', sets: 3, repMin: 10, repMax: 12 };
  const night = { date: '2026-12-06', session_type: 'PullA', phase: 'meso1', exercises: [{ id: s.id, name: 'Seated Cable Row (wide)', as: 'Seated cable row wide', sets: mkSets(105, 11, 3) }] };
  const rx = E.prescribe(plan, [...history, night], 'PullA', s, meso);
  assert.equal(rx.source?.date, '2026-12-06'); // the night is his row, not a stranger's lift
  // and a standing gym fact with the lift's own name is no swap at all
  assert.equal(E.applyGymProfile(plan, { 'db-curl': { as: 'Db curl' } }).exercises['db-curl'].as, undefined);
});

ok('dumbbell steps follow the weight in deloads and the coach cap too (60 lb shrug)', () => {
  const s = slot('PullB', 'db-shrug');
  const h = [...history, mkEntry('2026-07-21', 'PullB', 'db-shrug', mkSets(60, 12, 3))];
  const dl = E.prescribe(plan, h, 'PullB', s, E.phaseForDate(plan, '2026-09-23'));
  assert.equal(dl.basis, 'deload');
  assert.equal(dl.sets[0].weight % 5, 0, `a 60 lb dumbbell deloads onto a 5 lb rack step, got ${dl.sets[0].weight}`);
});
ok('the swap sheet shows the night he did an alternate AS a swap', () => {
  const s = { id: 'seated-cable-row-wide', alternates: ['smith-bent-over-row'] };
  const night = { date: '2026-11-28', session_type: 'PullA', phase: 'meso1', exercises: [{ id: 'seated-cable-row-wide', name: 'Seated Cable Row (wide)', as: plan.exercises['smith-bent-over-row'].name, sets: mkSets(135, 10, 4) }] };
  const a = E.alternatesFor(plan, s, [...history, night]).find((x) => x.id === 'smith-bent-over-row');
  assert.equal(a.last?.date, '2026-11-28');
});

// ——— 7 Dec: gym machine grids ———
ok('a gym step puts a lift on that machine’s grid (20 lb leg press)', () => {
  const s = { id: 'leg-press-low', sets: 3, repMin: 8, repMax: 10 };
  const p0 = { ...plan, gymSteps: { NYC: { 'leg-press-low': 20 } } };
  const nyc = E.applyGymSteps(p0, 'NYC');
  assert.equal(E.increment(nyc, 'leg-press-low'), 20);
  assert.equal(E.applyGymSteps(p0, 'Warsaw'), p0); // another gym keeps the default
  const h = [...history, mkEntry('2026-07-21', 'LegsB', 'leg-press-low', mkSets(220, 10, 3))];
  const up = E.prescribe(nyc, h, 'LegsB', s, meso);
  assert.equal(up.basis, 'progress');
  assert.deepEqual(up.sets.map((q) => q.weight), [240, 240, 240]);
  // an off-grid number he logged elsewhere climbs ONTO the grid, never to 230
  const h2 = [...history, mkEntry('2026-07-21', 'LegsB', 'leg-press-low', mkSets(210, 10, 3))];
  assert.equal(E.prescribe(nyc, h2, 'LegsB', s, meso).sets[0].weight, 240);
});
ok('effectivePlan carries program.gym_steps to the live plan', () => {
  const prog = { version: 1, sessions: plan.sessions, gym_steps: { NYC: { 'leg-press-low': 20 } } };
  assert.deepEqual(E.effectivePlan(plan, [], prog).gymSteps, prog.gym_steps);
});

ok('the trainer may name its own days, their order and its own calendar', () => {
  // 2026-12-07: "the app needs to be flexible enough to ingest the training regime".
  const prog = {
    version: 9,
    sessions: {
      Upper1: { name: 'Upper 1', exercises: [{ id: 'face-pulls', sets: 5, repMin: 6, repMax: 30, note: 'pause at the top' }] },
      Lower1: { name: 'Lower 1', exercises: [{ id: 'leg-press-low', sets: 2, repMin: 20, repMax: 20 }] },
    },
    rotation: ['Upper1', 'Lower1'],
    phases: [{ id: 'peak', type: 'prep', start: '2027-01-01', end: '2027-03-01' }, { id: 'build', type: 'meso', start: '2026-12-01', end: '2026-12-31' }],
  };
  const live = E.effectivePlan(plan, [], prog);
  assert.deepEqual(live.rotation, ['Upper1', 'Lower1']);
  assert.deepEqual(live.phases.map((p) => p.id), ['build', 'peak'], 'sorted by start');
  assert.equal(E.phaseForDate(live, '2027-02-01').phase.id, 'peak');
  assert.equal(E.nextSession(live, history), 'Upper1', 'a day the new split never had restarts it at day one');
  const h = [...history, mkEntry('2027-01-02', 'Upper1', 'face-pulls', mkSets(25, 15, 5))];
  assert.equal(E.nextSession(live, h), 'Lower1');
  const rows = E.previewSession(live, h, 'Upper1', E.phaseForDate(live, '2027-01-03'), null);
  assert.equal(rows[0].sets.length, 5);
  assert.equal(rows[0].cue, 'pause at the top');
  // a rotation naming a day it never defined, or a malformed phase, is ignored whole
  const bad = E.effectivePlan(plan, [], { ...prog, rotation: ['Upper1', 'Nope'], phases: [{ id: 'x', type: 'meso', start: 'soon' }] });
  assert.deepEqual(bad.rotation, ['Upper1', 'Lower1'], 'no valid rotation: the program\'s own days, in order');
  assert.deepEqual(bad.phases, plan.phases);
  // a day the trainer dropped does not come back as plan.json's template
  assert.equal(live.sessions.PushA, undefined);
  // a calendar of its own never erases the nights before it: progression
  // still reads the last visit logged under plan.json's phase ids
  const hist = [...history, mkEntry('2026-11-25', 'Upper1', 'face-pulls', mkSets(25, 15, 5))]; // before the trainer's first phase (1 Dec)
  const rx = E.prescribe(live, hist, 'Upper1', live.sessions.Upper1.exercises[0], E.phaseForDate(live, '2026-12-09'), null);
  assert.notEqual(rx.basis, 'seed', 'history before the trainer calendar still counts');
  // a date before the trainer's first phase reads the signed calendar; a gap continues the last phase
  assert.ok(E.phaseForDate(live, '2026-11-20').phase, 'before the trainer calendar');
  const gap = E.effectivePlan(plan, [], { ...prog, phases: [{ id: 'a', type: 'meso', start: '2026-12-01', end: '2026-12-10' }, { id: 'b', type: 'prep', start: '2026-12-20', end: '2027-03-01' }] });
  assert.equal(E.phaseForDate(gap, '2026-12-15').phase.id, 'a');
  // a lock naming a phase that no longer exists is no lock
  assert.equal(E.phaseForDate(gap, '2026-12-15', 'meso3b').override, false);
  // reserved ids are dropped
  assert.equal(E.effectivePlan(plan, [], { version: 1, sessions: { sb: prog.sessions.Upper1, constructor: prog.sessions.Upper1, Upper1: prog.sessions.Upper1 } }).rotation.join(), 'Upper1');
});

ok('weekly sets scale to sessions per week, so a four-day split is not under-counted', () => {
  // six days with a rest day is exactly one pass a week (unchanged numbers)
  assert.equal(E.sessionsPerWeek(plan), 6);
  const four = { ...plan, rotation: ['A', 'B', 'C', 'D'], sessions: Object.fromEntries(['A', 'B', 'C', 'D'].map((k) => [k, { name: k, exercises: [{ id: 'face-pulls', sets: 5 }] }])) };
  const pass = E.directWeeklyByMuscle({ ...four, sessionsPerWeek: 4 })['rear-delts'];
  assert.equal(pass, 20, 'one pass of 4 × 5 sets');
  // default: one rest day after each pass, 4 × 7/5 = 5.6 sessions a week
  assert.equal(E.directWeeklyByMuscle(four)['rear-delts'], 28);
  // the trainer can say it trains them 8 times a week
  assert.equal(E.directWeeklyByMuscle({ ...four, sessionsPerWeek: 8 })['rear-delts'], 40);
  assert.equal(E.effectivePlan(plan, [], { version: 1, sessions: four.sessions, sessions_per_week: 4 }).sessionsPerWeek, 4);
});

ok('the trainer\'s own rep ask is never flagged as a typo; an off-rotation night does not restart the cycle', () => {
  assert.equal(E.validateSet(plan, history, 'deadlift', 265, 50, { prescribedReps: 50 }).some((w) => w.code === 'reps'), false);
  assert.equal(E.validateSet(plan, history, 'deadlift', 265, 50, { prescribedReps: 12 }).some((w) => w.code === 'reps'), true);
  const h = [...history, mkEntry('2027-01-01', 'PullB', 'face-pulls', mkSets(25, 15, 2)), mkEntry('2027-01-02', 'Arms', 'face-pulls', mkSets(25, 15, 2))];
  assert.equal(E.rotationNext(plan, h), 'LegsB', 'an extra day off the rotation keeps the order');
});

ok('unlimited exercise range: any role, no muscle tags, minutes and metres pass the gate and run on the card', () => {
  const prog = JSON.parse(readFileSync(join(root, 'data/coach/program.json'), 'utf8'));
  const day = Object.keys(prog.sessions)[0];
  prog.exercises = { ...(prog.exercises ?? {}),
    'posing-practice': { name: 'Posing practice', role: 'posing', bodyweight: true, howto: ['Hit the mandatory poses in order.', 'Hold each one and breathe.'] },
    'sled-push': { name: 'Sled push', role: 'conditioning', muscles: { primary: ['quads'], secondary: ['calves'] }, howto: ['Drive the sled with arms locked.', 'Short fast steps.'] } };
  prog.version += 1;
  for (const id of ['posing-practice', 'sled-push']) prog.changes.push({ version: prog.version, date: '2026-12-08', kind: 'add', session: day, exercise: id, before: null, after: null, why: 'Test: an exercise outside the catalogue and the 19 muscles.', evidence: [] });
  prog.sessions[day].exercises.push({ id: 'posing-practice', sets: 1, repMin: 10, repMax: 10, repUnit: 'min' }, { id: 'sled-push', sets: 4, repMin: 20, repMax: 40, repUnit: 'm' });
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  const f = join(dir, 'program.json');
  writeFileSync(f, JSON.stringify(prog));
  const r = spawnSync(process.execPath, [join(root, 'scripts/validate-program.mjs'), f], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = r.stdout + r.stderr;
  assert.match(out, /valid/);
  assert.match(out, /posing-practice: tagged to none of the 19 muscles/);
  // a unit the card cannot show is refused, with where to file it
  prog.sessions[day].exercises.at(-1).repUnit = 'furlongs';
  writeFileSync(f, JSON.stringify(prog));
  assert.throws(() => execFileSync(process.execPath, [join(root, 'scripts/validate-program.mjs'), f], { cwd: root, stdio: 'pipe' }));
  // the engine: an untagged lift credits nothing and breaks nothing; 40 metres is not a rep typo
  const live = E.effectivePlan(plan, [], { ...prog, sessions: { ...prog.sessions, [day]: { ...prog.sessions[day], exercises: prog.sessions[day].exercises.slice(0, -1).concat({ id: 'sled-push', sets: 4, repMin: 20, repMax: 40, repUnit: 'm' }) } } });
  assert.deepEqual(E.creditSets(live, 'posing-practice', 1), {});
  assert.equal(E.validateSet(live, history, 'sled-push', 90, 40, { repUnit: 'm' }).some((w) => w.code === 'reps'), false);
  assert.equal(E.validateSet(live, history, 'sled-push', 90, 40, {}).some((w) => w.code === 'reps'), true);
});

ok('conditioning: the trainer\'s cardio and steps pass the gate as written; an unreadable one is refused', () => {
  const prog = JSON.parse(readFileSync(join(root, 'data/coach/program.json'), 'utf8'));
  prog.version += 1;
  prog.changes.push({ version: prog.version, date: '2026-12-08', kind: 'conditioning', before: null, after: null, why: 'Test: cardio and a step floor for prep, shown on his screen.', evidence: [] });
  prog.conditioning = { steps_per_day: 8000, cardio: [{ what: 'Incline walk', minutes: 30, per_week: 3, note: 'after lifting' }], weigh_in: 'Every morning, after the bathroom, before food.' };
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  const f = join(dir, 'program.json');
  const run = () => { writeFileSync(f, JSON.stringify(prog)); return spawnSync(process.execPath, [join(root, 'scripts/validate-program.mjs'), f], { cwd: root, encoding: 'utf8' }); };
  let r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // the same edit with no change entry is a silent edit
  const named = prog.changes.pop();
  r = run();
  assert.match(r.stdout + r.stderr, /conditioning/);
  assert.notEqual(r.status, 0);
  prog.changes.push(named);
  prog.conditioning.steps_per_day = 'lots';
  r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /steps_per_day/);
});

ok('2026-12-08 review fixes in the program gate: a silent lift retag, an unknown muscle, an unflagged unit slot', () => {
  const base = JSON.parse(readFileSync(join(root, 'data/coach/program.json'), 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  const f = join(dir, 'program.json');
  const run = (p) => { writeFileSync(f, JSON.stringify(p)); const r = spawnSync(process.execPath, [join(root, 'scripts/validate-program.mjs'), f], { cwd: root, encoding: 'utf8' }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
  const bump = (p, entry) => { p.version += 1; p.changes.push({ version: p.version, date: '2026-12-08', before: null, after: null, why: 'Test: a change entry for this version only.', evidence: [], ...entry }); return p; };
  // retagging a lift under an entry that names something else is a silent edit
  const day = Object.keys(base.sessions)[0];
  const lift = base.sessions[day].exercises[0].id;
  let p = bump(structuredClone(base), { kind: 'rest', session: day, exercise: base.sessions[day].exercises[1].id });
  p.sessions[day].exercises[1].rest = (p.sessions[day].exercises[1].rest ?? 90) + 15;
  p.exercises = { ...(p.exercises ?? {}), [lift]: { ...(p.exercises?.[lift] ?? {}), muscles: { primary: ['chest'], secondary: [] } } };
  let r = run(p);
  assert.equal(r.ok, false); assert.match(r.out, new RegExp(`exercises.${lift} changed`));
  // named, it passes
  p.changes.push({ version: p.version, date: '2026-12-08', kind: 'retag', exercise: lift, before: null, after: null, why: 'Test: retag named by its own change entry.', evidence: [] });
  r = run(p); assert.equal(r.ok, true, r.out);
  // a muscle name the app cannot count is refused
  p = bump(structuredClone(base), { kind: 'add', session: day, exercise: 'sled-push' });
  p.exercises = { ...(p.exercises ?? {}), 'sled-push': { name: 'Sled push', muscles: { primary: ['quad'] }, howto: ['Drive the sled.', 'Short steps.'] } };
  p.sessions[day].exercises.push({ id: 'sled-push', sets: 3, repMin: 20, repMax: 20, repUnit: 'm' });
  r = run(p); assert.equal(r.ok, false); assert.match(r.out, /"quad" is not one of the 19 muscles/);
  // fixed, it passes with a heads-up that a metres slot without bodyweight asks a weight
  p.exercises['sled-push'].muscles.primary = ['quads'];
  r = run(p); assert.equal(r.ok, true, r.out); assert.match(r.out, /asks a weight on every set/);
});

ok('2026-12-08 review fix: an override fraction the card would round is refused', () => {
  const pkt = JSON.parse(readFileSync(join(root, 'data/coach/latest.json'), 'utf8'));
  const o = (pkt.overrides ?? [])[0];
  if (!o) return;
  o.sets[0].reps = 2.5;
  const dir = mkdtempSync(join(tmpdir(), 'pkt-'));
  const f = join(dir, 'latest.json');
  writeFileSync(f, JSON.stringify(pkt));
  const r = spawnSync(process.execPath, [join(root, 'scripts/validate-coach.mjs'), f, pkt.date], { cwd: root, encoding: 'utf8', env: { ...process.env, P3_SCHEDULED: '1' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /whole number/);
});

console.log(`\n${n} engine tests passed`);
