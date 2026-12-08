#!/usr/bin/env node
// Gate for data/coach/latest.json: the daily review may only be committed if
// this passes. Validates the packet's shape and freshness, checks that the
// REVIEW it carries covers the whole program and that every number it quotes
// about the program or the log is true, then prints exactly what the app will
// show WITH the packet applied.
//
// WHAT THIS GATE MAY CHECK (2026-12-07). The trainer is free to prescribe
// whatever it judges best for the show; nothing here refuses a coaching
// choice (rep ranges, loads, set counts, a lift on a sore joint, two similar
// movements in one night). Those are printed as ⚠ for the trainer to weigh.
// It fails only on: a packet the app cannot apply, a number that is not
// true, a note he wrote left unanswered, provenance that lies, or a verdict
// marked acts:true that does not act (words must match deeds).
// Usage: P3_SCHEDULED=1 node scripts/validate-coach.mjs [path] [YYYY-MM-DD]
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as E from '../js/engine.js';
import { loadDays, changeTouchesMuscle, previousPacket, notesToAnswer, prepFacts, cardNames, duplicateMovements, appBugs, BODYWEIGHT_STALE_DAYS, PREP_WINDOW_DAYS } from './coach-ledger.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pktPath = process.argv[2] ?? join(root, 'data/coach/latest.json');
const today = process.argv[3] ?? new Date().toLocaleDateString('sv-SE');
// Validate against the program he ACTUALLY RUNS: the trainer's program file,
// or (before one exists) the signed plan with his accepted decisions.
const signed = JSON.parse(readFileSync(join(root, 'data/plan.json'), 'utf8'));
const decisions = JSON.parse(readFileSync(join(root, 'data/coach/decisions.json'), 'utf8'));
const programPath = join(root, 'data/coach/program.json');
const program = existsSync(programPath) ? JSON.parse(readFileSync(programPath, 'utf8')) : null;
const basePlan = E.effectivePlan(signed, decisions, program);
const history = readdirSync(join(root, 'data/history'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(root, 'data/history', f), 'utf8')))
  .sort((a, b) => a.date.localeCompare(b.date));
// The machine steps of the gym he trains at now, exactly as the card applies them.
const plan = E.applyGymSteps(basePlan, [...history].reverse().find((e) => !e.supplemental && e.gym)?.gym ?? '');

const fail = (msg) => { console.error(`✗ ${msg}`); process.exitCode = 1; };
const warn = (msg) => console.warn(`⚠ ${msg}`);
const text = (v) => typeof v === 'string' && !!v.trim();
const pkt = JSON.parse(readFileSync(pktPath, 'utf8'));

const ISO = /^\d{4}-\d{2}-\d{2}$/;
if (!ISO.test(pkt.date ?? '')) fail('date missing or not YYYY-MM-DD');
if (!ISO.test(pkt.reviewed_through ?? '')) fail('reviewed_through missing or not YYYY-MM-DD');
if (typeof pkt.brief !== 'string' || !pkt.brief.trim()) fail('brief missing — the athlete reads this');
// PROVENANCE IS NOT OPTIONAL. The app tells the athlete whether the automatic
// scheduled run produced these numbers or a human/session hand-wrote them, and it
// can only be honest if the packet says so. `scheduled-task` is a claim ONLY
// the scheduled run may make.
const PRODUCERS = ['scheduled-task', 'interactive-session'];
if (!PRODUCERS.includes(pkt.produced_by)) {
  fail(`produced_by must be one of ${PRODUCERS.join(' | ')} — the app shows this to the athlete verbatim`);
}
if (pkt.produced_by === 'scheduled-task' && process.env.P3_SCHEDULED !== '1') {
  fail('produced_by says "scheduled-task" but this is not the scheduled run (set P3_SCHEDULED=1 there) — do not claim automation that did not happen');
}

const lifting = history.filter((e) => !e.supplemental);
const latest = lifting[lifting.length - 1]?.date ?? null;
if (latest && pkt.reviewed_through !== latest) {
  fail(`reviewed_through ${pkt.reviewed_through} ≠ latest logged session ${latest} — the review must ingest everything (or it is stale at birth)`);
}
if (!E.coachFresh(history, pkt)) fail('packet is not fresh against history — the app would ignore every override');

// The old Yes/No cards are gone (v88): the trainer sets the program.
if (Array.isArray(pkt.proposals) && pkt.proposals.length) fail('proposals[] is no longer a thing — program changes go into data/coach/program.json with a change entry, and the app shows them as "what changed"');

for (const f of pkt.flags ?? []) {
  if (typeof f.note !== 'string' || !f.note.trim()) fail(`flag ${JSON.stringify(f)} has no note`);
}

// ——— THE REVIEW: every muscle, every lift, numbers that are true ———
if (!program) {
  warn('no program.json — the review checks below are skipped; run scripts/program-init.mjs');
} else {
  if (pkt.program_version !== program.version) fail(`program_version ${pkt.program_version} ≠ program.json v${program.version}`);
  const review = pkt.review;
  if (!review || typeof review !== 'object') fail('review{} missing — the packet must carry the full program review (block, every muscle, every lift)');
  // Verdicts are the trainer's own words. Every verdict says `acts: true` or
  // `acts: false` (leaving it out would let a "cut to 3 sets" pass
  // unchecked). A verdict marked `acts: true` commits to a change: it must be made today or dated in deferred[]. That is
  // a check on honesty, not on the choice (no keyword guessing: "no reason to
  // cut yet" is not a cut).
  const deferred = pkt.deferred ?? [];
  // Every change dated today, whatever version carried it — two versions can
  // land in one day and a verdict acted on by the first is still acted on.
  const todays = (program.changes ?? []).filter((c) => c.date === pkt.date && c.kind !== 'snapshot');
  const planned = E.plannedWeeklyByMuscle(plan);
  const direct = E.directWeeklyByMuscle(plan);

  if (review?.block) {
    const b = review.block;
    if (!text(b.verdict) || !text(b.why)) fail('review.block needs verdict and why');
    const info = E.phaseForDate(plan, pkt.date);
    if (b.phase && info.phase && b.phase !== info.phase.id) fail(`review.block.phase "${b.phase}" but the calendar says ${info.phase.id}`);
  } else fail('review.block missing — where is he in the plan and is the block on course');

  const muscles = review?.muscles ?? {};
  for (const m of E.MUSCLES) {
    const r = muscles[m];
    const tag = `review.muscles.${m}`;
    if (!r) { fail(`${tag}: missing — every muscle gets a verdict every day`); continue; }
    if (!text(r.verdict)) fail(`${tag}: verdict required (your words)`);
    if (typeof r.acts !== 'boolean') fail(`${tag}: acts must be true or false — does this verdict commit to a change?`);
    if (!text(r.why)) fail(`${tag}: why required`);
    // THE NUMBER ON SCREEN MUST BE TRUE: the planned figure is recomputed
    // from the program, not taken from the packet.
    if (Math.abs((r.planned_weekly_sets ?? -1) - planned[m]) > 0.05) fail(`${tag}: planned_weekly_sets ${r.planned_weekly_sets} but the program plans ${planned[m]}`);
    if (!(typeof r.done_4wk_avg === 'number')) fail(`${tag}: done_4wk_avg required (from the dossier's muscle_week.avg_4wk_done)`);
    // ONE convention per argument (2026-11-17 audit): the targets judge the
    // weighted figure; the direct figure is stated beside it, recomputed here,
    // so no verdict can quote whichever count happens to suit it.
    if (Math.abs((r.direct_weekly_sets ?? -1) - direct[m]) > 0.05) fail(`${tag}: direct_weekly_sets ${r.direct_weekly_sets} but the program plans ${direct[m]} direct (primary-mover) sets — copy muscle_week.planned_direct`);
    if (r.acts === true) {
      const touched = todays.some((c) => changeTouchesMuscle(plan, c, m));
      const def = deferred.some((d) => d.muscle === m);
      if (!touched && !def) fail(`${tag}: marked acts:true ("${r.verdict}"), but no change today touches ${m} and nothing in deferred[] says when it will`);
    }
  }
  for (const k of Object.keys(muscles)) if (!E.MUSCLES.includes(k)) fail(`review.muscles.${k}: not a muscle in the list`);

  // The lifts of the days the program actually runs (its rotation).
  const programLifts = [...new Set(plan.rotation.flatMap((t) => (plan.sessions[t]?.exercises ?? []).map((x) => x.id)))];
  const lifts = review?.lifts ?? {};
  for (const id of programLifts) {
    const r = lifts[id];
    const tag = `review.lifts.${id}`;
    if (!r) { fail(`${tag}: missing — every lift in the program gets a verdict every day`); continue; }
    if (!text(r.trend)) fail(`${tag}: trend required (your words: what the log shows)`);
    if (!text(r.verdict)) fail(`${tag}: verdict required (your words)`);
    if (typeof r.acts !== 'boolean') fail(`${tag}: acts must be true or false — does this verdict commit to a change?`);
    if (!text(r.why)) fail(`${tag}: why required`);
    if (r.acts === true) {
      const touched = todays.some((c) => c.exercise === id);
      const def = deferred.some((d) => d.exercise === id);
      if (!touched && !def) fail(`${tag}: marked acts:true ("${r.verdict}"), but no change today names ${id} and nothing in deferred[] says when`);
    }
  }
  for (const k of Object.keys(lifts)) if (!programLifts.includes(k)) warn(`review.lifts.${k}: not in the program (a lift just dropped is fine here)`);
  for (const [i, d] of deferred.entries()) {
    if (!ISO.test(d.until ?? '')) fail(`deferred[${i}]: until must be a date`);
    if (!(d.muscle || d.exercise) || !d.why) fail(`deferred[${i}]: needs muscle|exercise and why`);
    if (d.until <= pkt.date) fail(`deferred[${i}]: until ${d.until} is not in the future`);
  }
}

// ——— EVERY NOTE HE WRITES GETS AN ANSWER ———
// He asked "Does the science support any of your set counts?" on 10 November
// and a week later the review still listed it as open. A note on a card is a
// question to his trainer. Every note since the last packet, plus anything it
// left open, needs an entry in answers[] keyed "<date>:<scope>".
{
  const prev = previousPacket(root, pkt.date);
  const owed = notesToAnswer(history, prev, pkt.date);
  const answers = Array.isArray(pkt.answers) ? pkt.answers : null;
  if (!answers && owed.length) fail(`answers[] missing — ${owed.length} note(s) he wrote need an answer (see the dossier's notes_to_answer)`);
  const byKey = new Map((answers ?? []).map((a) => [a?.key, a]));
  for (const n of owed) {
    const a = byKey.get(n.key);
    const tag = `answers[${n.key}]`;
    if (!a) { fail(`${tag}: he wrote "${n.note.slice(0, 80)}" and the packet does not answer it`); continue; }
    if (!['answered', 'open', 'ack'].includes(a.status)) fail(`${tag}: status must be answered | open | ack`);
    if (typeof a.answer !== 'string' || a.answer.trim().length < 20) fail(`${tag}: answer must be real sentences addressed to him`);
    if (a.note !== n.note) fail(`${tag}: note must quote what he wrote, exactly`);
    if (a.status === 'open' && (typeof a.consequence !== 'string' || !a.consequence.trim())) fail(`${tag}: an open answer must say what it costs him until it is closed`);
  }
  for (const a of answers ?? []) if (!owed.some((n) => n.key === a?.key)) warn(`answers[${a?.key}]: not a note owed today (kept, but check the key)`);
}

// ——— SHOW PREP ———
// 104 days out on 17 November the prep phase was a placeholder, no bodyweight
// had been logged since 23 August, and no review had said what prep would be.
// Inside the prep window every packet carries review.prep, and its numbers are
// recomputed here.
{
  const facts = prepFacts(plan, history, pkt.date, loadDays(root, pkt.date));
  if (facts?.in_window) {
    const p = pkt.review?.prep;
    if (!p || typeof p !== 'object') fail(`review.prep missing — the show is ${facts.days_away} days away; every review inside ${PREP_WINDOW_DAYS} days of the show states the prep plan`);
    else {
      if (p.weeks_out !== facts.weeks_out) fail(`review.prep.weeks_out ${p.weeks_out} but the show is ${facts.weeks_out} weeks out`);
      if ((p.bodyweight_last ?? null) !== (facts.bodyweight_last?.date ?? null)) fail(`review.prep.bodyweight_last ${p.bodyweight_last} but the last logged bodyweight is ${facts.bodyweight_last?.date ?? 'none'}${facts.bodyweight_last ? ` (${facts.bodyweight_last.when === 'morning' ? 'a morning weigh-in' : 'entered at the gym'})` : ''}`);
      if (!text(p.plan)) fail('review.prep.plan required — your plan for getting him to the show, in your words');
      if (p.data_missing != null && !Array.isArray(p.data_missing)) fail('review.prep.data_missing, when given, is a list');
      const stale = facts.days_since_bodyweight == null || facts.days_since_bodyweight > BODYWEIGHT_STALE_DAYS;
      if (stale) warn(`bodyweight: ${facts.bodyweight_last ? `the last was ${facts.days_since_bodyweight} days ago` : 'none has ever been logged'}`);
      if (facts.prep_is_placeholder && facts.days_until_prep <= 28) warn('the calendar still carries a placeholder prep phase that starts within four weeks');
    }
  }
}

// ——— ONE MOVEMENT TWICE ON TONIGHT'S CARD (information) ———
{
  const t = pkt.session_expected ?? E.rotationNext(plan, history);
  if (plan.sessions[t]) {
    for (const d of duplicateMovements(cardNames(plan, history, t))) {
      warn(`${t}: the card shows "${d.a.shown}" (${d.a.id}) and "${d.b.shown}" (${d.b.id}) — ${d.why}. If that is deliberate, say why on the card (a slot note); on 31 October he read it as "YOU GAVE ME TWO DIPS EXERCISES".`);
    }
  }
}

// ——— APP BUGS ARE FILED, NOT BURIED ———
for (const [i, b] of appBugs(root).entries()) {
  const tag = `app-bugs[${i}]`;
  for (const k of ['id', 'found', 'what', 'where', 'consequence']) if (typeof b?.[k] !== 'string' || !b[k].trim()) fail(`${tag}: ${k} required`);
  if (!['open', 'fixed'].includes(b?.status)) fail(`${tag}: status must be open | fixed`);
}

// ——— overrides: tonight's loads ———
const painRecent = (() => {
  // A pain note on a lift inside ten days: shown to the trainer beside any
  // raise on that lift. Its call.
  const PAIN = /pain|tweak|pinch|sharp|hurt|strain|click|numb/i;
  const since = new Date(new Date(today + 'T12:00').getTime() - 10 * 86400000).toLocaleDateString('sv-SE');
  const out = {};
  for (const e of lifting) {
    if (e.date < since) continue;
    for (const x of e.exercises ?? []) if (x.note && PAIN.test(x.note)) out[x.id] = { date: e.date, note: x.note };
  }
  return out;
})();
for (const o of pkt.overrides ?? []) {
  if (!plan.exercises[o.exercise]) fail(`override for unknown exercise "${o.exercise}"`);
  if (o.session && !plan.sessions[o.session]) fail(`override session "${o.session}" is not in the plan`);
  // An override aimed at a lift that isn't a slot in that session is dropped
  // silently by the engine — and the summary below would still have said
  // "every override lands exactly as written". Catch it here instead.
  const inSess = (id) => !!plan.sessions[id]?.exercises?.some((x) => x.id === o.exercise);
  if (o.session && plan.sessions[o.session] && !inSess(o.session)) {
    fail(`override "${o.exercise}" is not a slot in ${o.session} — the app would drop it silently`);
  }
  if (!o.session && !Object.keys(plan.sessions).some(inSess)) {
    fail(`override "${o.exercise}" is not a slot in any session — the app would drop it silently`);
  }
  if (typeof o.reason !== 'string' || !o.reason.trim()) fail(`override ${o.exercise}: reason is required — the card quotes it`);
  if (!Array.isArray(o.sets) || !o.sets.length) fail(`override ${o.exercise}: sets[] required`);
  for (const s of o.sets ?? []) {
    // What the app can apply: a bodyweight slot carries weight 0 (the engine
    // drops a load on it), a loaded slot a positive weight (the engine drops a
    // zero), reps a positive count. The amounts are the trainer's call.
    const bw = !!plan.exercises[o.exercise]?.bodyweight;
    if (bw ? (s.weight ?? 0) !== 0 : !(s.weight > 0) || !Number.isFinite(s.weight)) {
      fail(`override ${o.exercise}: weight ${s.weight} cannot be shown — ${bw ? 'bodyweight slots take weight 0' : 'a loaded slot needs a positive weight in lb (a lift with no load needs "bodyweight": true in its exercises entry)'}`);
    }
    // The card counts reps, seconds, minutes, metres and yards in whole
    // numbers; 2.5 minutes would be shown as 3 (write 150 on a "sec" slot).
    if (!(Number.isInteger(s.reps) && s.reps >= 1)) fail(`override ${o.exercise}: reps ${s.reps} must be a whole number ≥ 1 — the card cannot show a fraction (for 2.5 minutes use a "sec" slot and 150)`);
    if (s.note != null && typeof s.note !== 'string') fail(`override ${o.exercise}: a set note must be text`);
  }
  const pain = painRecent[o.exercise];
  if (pain) {
    const last = E.lastPerformanceAnywhere(history, o.exercise);
    const top = last && E.topSet(last.ex.sets);
    const ask = Math.max(0, ...(o.sets ?? []).map((s) => s.weight ?? 0));
    if (top && ask > top.weight) warn(`override ${o.exercise}: ${ask} lb asked, above his last ${top.weight}, and he wrote "${pain.note}" on ${pain.date} — make sure the card says why`);
  }
}

const type = pkt.session_expected ?? E.rotationNext(plan, history);
if (!plan.sessions[type]) fail(`session_expected "${type}" is not in the plan`);
const phaseInfo = E.phaseForDate(plan, pkt.date ?? today);

if (process.exitCode) {
  console.error('\nPacket INVALID — do not commit.');
  process.exit(1);
}

console.log(`Packet valid. What the app will show for ${type} (${phaseInfo.phase?.id ?? 'no phase'}), program v${program?.version ?? '—'}:\n`);
let altered = false;
for (const slot of plan.sessions[type].exercises) {
  const rx = E.prescribe(plan, history, type, slot, phaseInfo, pkt);
  const line = rx.sets.map((s) => `${s.weight ?? '—'}×${s.reps}`).join(', ');
  console.log(`  ${slot.id.padEnd(24)} ${rx.basis.padEnd(8)} ${line}${rx.coach?.reason ? `  — "${rx.coach.reason}"` : ''}`);
  const o = (pkt.overrides ?? []).find((q) => q.exercise === slot.id && (!q.session || q.session === type));
  if (o && rx.basis === 'coach') {
    if (o.sets.length !== rx.sets.length) {
      altered = true;
      console.log(`    ✗ the app would show ${rx.sets.length} sets, you wrote ${o.sets.length} — an app bug, file it in app-bugs.json`);
    }
    o.sets.slice(0, rx.sets.length).forEach((s, i) => {
      if (s.weight !== rx.sets[i].weight || s.reps !== rx.sets[i].reps) {
        altered = true;
        console.log(`    ✗ set ${i + 1}: you wrote ${s.weight}×${s.reps}, the app would show ${rx.sets[i].weight}×${rx.sets[i].reps} — an app bug, file it in app-bugs.json`);
      }
    });
  }
  if (o && rx.basis !== 'coach') {
    altered = true;
    console.log(`    ✗ your override did not apply (basis=${rx.basis}) — check the packet is fresh and the phase matches`);
  }
}
if (altered) {
  console.error('\n✗ The app would not show what you wrote. Do not commit until this is understood.');
  process.exit(1);
}
console.log('\n✓ Every override lands exactly as written.');
