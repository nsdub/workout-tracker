#!/usr/bin/env node
// Gate for data/coach/program.json: the trainer-owned program the app runs.
// A program file that fails here is never committed.
//
// WHAT THIS GATE MAY CHECK (2026-12-07). The trainer is free: it decides the
// days, their order, the calendar, the lifts, the sets, the reps, the rest
// and the loads. His words: it "shouldn't be constrained by rules with
// respect to exercises or reps or weights or any of this stuff". So nothing
// here refuses a coaching choice. It refuses only a file the app cannot read
// or a program that changed without saying so:
//   - shape the app can render (every lift defined, numbers are numbers,
//     every day in the rotation exists, phases are dated);
//   - every change named, with a why he can read (no silent edits).
// Coaching observations (weekly sets against the trainer's own targets) are
// printed for the trainer to read, never failed.
// Usage: node scripts/validate-program.mjs [path] [YYYY-MM-DD]
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as E from '../js/engine.js';
import { REP_UNITS } from '../js/util.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const path = process.argv[2] ?? join(root, 'data/coach/program.json');
const today = process.argv[3] ?? new Date().toLocaleDateString('sv-SE');
const plan = JSON.parse(readFileSync(join(root, 'data/plan.json'), 'utf8'));
const history = readdirSync(join(root, 'data/history'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(root, 'data/history', f), 'utf8')))
  .sort((a, b) => a.date.localeCompare(b.date));

let bad = 0;
const fail = (m) => { console.error(`✗ ${m}`); bad++; };
const warn = (m) => console.warn(`⚠ ${m}`);

const ISO = /^\d{4}-\d{2}-\d{2}$/;

let program;
try { program = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { fail(`unreadable: ${e.message}`); }

if (program) {
  if (!Number.isInteger(program.version) || program.version < 1) fail('version must be a positive integer');
  if (!ISO.test(program.date ?? '')) fail('date missing or not YYYY-MM-DD');
  if (!['daily-training-brief', 'interactive-session'].includes(program.written_by)) fail('written_by must be daily-training-brief | interactive-session');

  // ——— sessions ———
  const sessions = program.sessions ?? {};
  const ids = Object.keys(sessions);
  if (!ids.length) fail('sessions{} is empty — the app needs at least one day to show');
  for (const id of ids) if (!E.sessionIdOk(id)) fail(`session id "${id}" must start with a letter, be at most 32 letters, digits, - or _, and not be ${E.RESERVED_SESSION_IDS.join('/')} or a built-in object name like "constructor" (the app would drop it)`);

  // The trainer's own order of days and its own calendar. effectivePlan drops
  // a malformed one whole, so say exactly why here.
  if (program.rotation != null) {
    if (!Array.isArray(program.rotation) || !program.rotation.length) fail('rotation must be a non-empty list of session ids');
    else for (const id of program.rotation) if (!sessions[id]?.exercises) fail(`rotation names "${id}", which program.sessions does not define`);
  }
  if (program.phases != null) {
    if (!Array.isArray(program.phases) || !program.phases.length) fail('phases must be a non-empty list');
    else for (const [i, ph] of program.phases.entries()) {
      if (!ph?.id || !ph?.type) fail(`phases[${i}]: id and type required (type is free text; "deload" makes the app treat it as a deload)`);
      if (!ISO.test(ph?.start ?? '') || !ISO.test(ph?.end ?? '') || !(ph.start <= ph.end)) fail(`phases[${i}]: start and end must be YYYY-MM-DD with start <= end`);
    }
    // No gaps, no overlaps: every night needs exactly one phase.
    const sorted = program.phases.filter((p) => ISO.test(p?.start ?? '') && ISO.test(p?.end ?? '')).sort((a, b) => a.start.localeCompare(b.start));
    const next = (d) => new Date(new Date(d + 'T12:00').getTime() + 86400000).toLocaleDateString('sv-SE');
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1], b = sorted[i];
      if (b.start <= a.end) fail(`phases "${a.id}" and "${b.id}" overlap (${b.start} ≤ ${a.end})`);
      else if (b.start !== next(a.end)) fail(`gap between phases "${a.id}" (ends ${a.end}) and "${b.id}" (starts ${b.start}) — every night needs a phase`);
    }
    const ids = program.phases.map((p) => p?.id);
    if (new Set(ids).size !== ids.length) fail('phase ids must be unique');
    // Logged nights carry phase ids; a plan.json id reused with another type
    // would silently turn every night logged under it into that kind of week.
    for (const ph of program.phases) {
      const signed = plan.phases.find((q) => q.id === ph?.id);
      if (signed && signed.type !== ph.type) fail(`phase id "${ph.id}" is plan.json's ${signed.type} phase; reusing it as "${ph.type}" would reclassify the nights logged under it — pick a new id`);
    }
  }
  if (program.sessions_per_week != null && !(typeof program.sessions_per_week === 'number' && program.sessions_per_week > 0 && program.sessions_per_week <= 14)) fail('sessions_per_week, when given, is a positive number (how many rotation sessions land in a calendar week)');

  const live = E.effectivePlan(plan, [], program);
  // A night is read through the phase it was banked in. Ids from plan.json's
  // calendar are always found; an id from an earlier trainer calendar that
  // this one renamed is not, and a deload night under it would be read at
  // face value.
  {
    const known = new Set([...live.phases, ...plan.phases].map((p) => p.id));
    const lost = [...new Set(history.filter((e) => e.phase && e.phase !== 'legacy' && !known.has(e.phase)).map((e) => e.phase))];
    if (lost.length) warn(`logged nights carry phase ids no calendar has any more (${lost.join(', ')}) — keep those ids in phases[] so their nights are read as the kind of week they were`);
  }
  const order = live.rotation;
  for (const id of ids) if (!order.includes(id)) warn(`session "${id}" is defined but not in the rotation — the app will never schedule it (pin it by hand, or add it to rotation)`);
  const catalogue = live.exercises;
  for (const [id, ex] of Object.entries(program.exercises ?? {})) {
    const tag = `exercises.${id}`;
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) fail(`${tag}: id must be kebab-case`);
    // An override of a catalogue id may be partial (a retag); a NEW id is a
    // whole entry the card can show.
    if (plan.exercises[id]) {
      for (const k of Object.keys(ex ?? {})) if (!['name', 'role', 'compound', 'muscles', 'equipment', 'pattern', 'howto', 'bodyweight', 'timed', 'lower', 'increment', 'incrementKg', 'note'].includes(k)) fail(`${tag}: unknown field "${k}"`);
      continue;
    }
    if (!ex?.name) fail(`${tag}: name required`);
    // role is the trainer's own word for the lift (compound, cardio, posing,
    // mobility, …); nothing in the app branches on it (2026-12-08).
    if (ex?.role != null && typeof ex.role !== 'string') fail(`${tag}: role must be text`);
    if (!Array.isArray(ex?.howto) || ex.howto.length < 2 || !ex.howto.every((s) => typeof s === 'string' && s.trim())) fail(`${tag}: howto needs at least two plain sentences — the card shows them`);
  }
  for (const [id, ex] of Object.entries(catalogue)) {
    const used = ids.some((s) => (sessions[s]?.exercises ?? []).some((x) => x.id === id));
    if (!used) continue;
    // A lift that trains none of the 19 (cardio, posing, mobility) is a lift
    // like any other; it just adds nothing to the weekly table (2026-12-08).
    const m = ex?.muscles;
    if (m != null && (typeof m !== 'object' || (m.primary != null && !Array.isArray(m.primary)) || (m.secondary != null && !Array.isArray(m.secondary)))) fail(`${id}: muscles must be { primary: [...], secondary: [...] }`);
    else if (!m?.primary?.length && !m?.secondary?.length) warn(`${id}: tagged to none of the 19 muscles — runs on the card, counts toward no muscle's weekly sets`);
    for (const k of [...(Array.isArray(m?.primary) ? m.primary : []), ...(Array.isArray(m?.secondary) ? m.secondary : [])]) if (!E.MUSCLES.includes(k)) fail(`${id}: "${k}" is not one of the 19 muscles (${E.MUSCLES.join(', ')}) — the app cannot count it; leave the lift untagged if it trains none of them`);
  }

  const totals = {};
  for (const sid of ids) {
    const list = sessions[sid]?.exercises ?? [];
    if (!Array.isArray(list) || !list.length) { fail(`${sid}: no exercises`); continue; }
    if (!sessions[sid].name) fail(`${sid}: name required (the card's title)`);
    const seen = new Set();
    let n = 0;
    for (const x of list) {
      const tag = `${sid}/${x.id}`;
      if (!catalogue[x.id]) { fail(`${tag}: unknown exercise — add it under "exercises" with at least a name and a howto`); continue; }
      if (seen.has(x.id)) fail(`${tag}: appears twice in one session (the card keys sets by lift id; use a second catalogue id)`);
      seen.add(x.id);
      if (!Number.isInteger(x.sets) || x.sets < 1) fail(`${tag}: sets must be a whole number ≥ 1 (got ${x.sets})`);
      if (!Number.isInteger(x.repMin) || !Number.isInteger(x.repMax) || x.repMin < 1 || x.repMax < x.repMin) fail(`${tag}: repMin/repMax must be whole numbers with 1 ≤ repMin ≤ repMax (got ${x.repMin}–${x.repMax})`);
      if (x.rest != null && !(typeof x.rest === 'number' && x.rest >= 0)) fail(`${tag}: rest must be seconds (got ${x.rest})`);
      if (x.superset && !list.some((y) => y !== x && y.superset === x.superset)) fail(`${tag}: superset "${x.superset}" has no partner in ${sid}`);
      if (x.repUnit != null && !Object.hasOwn(REP_UNITS, x.repUnit)) fail(`${tag}: repUnit is one of ${Object.keys(REP_UNITS).join(', ')} or absent for reps (got "${x.repUnit}") — the card cannot show another; file it in app-bugs.json`);
      if (x.repUnit && x.repUnit !== 'sec' && !catalogue[x.id]?.bodyweight) warn(`${tag}: a "${x.repUnit}" slot on a lift without "bodyweight": true — the card asks a weight on every set; if it carries no load, set bodyweight: true on the exercise`);
      if (catalogue[x.id]?.timed && !x.repUnit) warn(`${tag}: a timed hold without repUnit "sec" — the card will say reps`);
      if (x.note != null && typeof x.note !== 'string') fail(`${tag}: note must be text (the card shows it as the trainer's cue)`);
      if (x.alternates != null) {
        if (!Array.isArray(x.alternates)) fail(`${tag}: alternates must be a list of exercise ids`);
        else for (const a of x.alternates) {
          if (!catalogue[a]) fail(`${tag}: alternate "${a}" is not in the catalogue — add it under "exercises"`);
          else if (a === x.id) fail(`${tag}: a slot cannot be its own alternate`);
        }
      }
      n += x.sets ?? 0;
    }
    totals[sid] = n;
  }

  // ——— conditioning (2026-12-08) ———
  // { steps_per_day?, cardio?: [ { what, minutes?, per_week?, note? } ],
  //   weigh_in?, note? }. Shape only; what the card cannot read is refused,
  // never a coaching choice.
  if (program.conditioning != null) {
    const c = program.conditioning;
    if (typeof c !== 'object' || Array.isArray(c)) fail('conditioning must be an object');
    else {
      for (const k of Object.keys(c)) if (!['steps_per_day', 'cardio', 'weigh_in', 'note'].includes(k)) fail(`conditioning: unknown field "${k}" — the app shows steps_per_day, cardio, weigh_in and note`);
      if (c.steps_per_day != null && !(Number.isInteger(c.steps_per_day) && c.steps_per_day > 0)) fail(`conditioning.steps_per_day must be a whole number > 0 (got ${c.steps_per_day})`);
      for (const k of ['weigh_in', 'note']) if (c[k] != null && typeof c[k] !== 'string') fail(`conditioning.${k} must be text`);
      if (c.cardio != null && !Array.isArray(c.cardio)) fail('conditioning.cardio must be a list');
      else for (const [i, x] of (c.cardio ?? []).entries()) {
        const tag = `conditioning.cardio[${i}]`;
        if (!x || typeof x !== 'object' || typeof x.what !== 'string' || !x.what.trim()) { fail(`${tag}: "what" (the text shown) is required`); continue; }
        for (const k of Object.keys(x)) if (!['what', 'minutes', 'per_week', 'note', 'exercise'].includes(k)) fail(`${tag}: unknown field "${k}"`);
        if (x.exercise != null && !catalogue[x.exercise]) fail(`${tag}.exercise "${x.exercise}" is not in the catalogue — name the lift id of the slot that delivers this cardio`);
        for (const k of ['minutes', 'per_week']) if (x[k] != null && !(typeof x[k] === 'number' && x[k] > 0)) fail(`${tag}.${k} must be a number > 0 (got ${x[k]})`);
        if (x.note != null && typeof x.note !== 'string') fail(`${tag}.note must be text`);
      }
    }
  }

  // ——— machine steps per gym ———
  // { "<gym>": { "<exercise-id>": <lb step> } }. The app climbs that lift by
  // the step and lands on its grid.
  if (program.gym_steps != null) {
    if (typeof program.gym_steps !== 'object' || Array.isArray(program.gym_steps)) fail('gym_steps must be { gym: { exercise: lb } }');
    else for (const [g, steps] of Object.entries(program.gym_steps)) {
      for (const [id, v] of Object.entries(steps ?? {})) {
        if (!catalogue[id]) fail(`gym_steps.${g}.${id}: not in the catalogue`);
        if (!(typeof v === 'number' && v > 0)) fail(`gym_steps.${g}.${id}: step must be a positive number of pounds (got ${v})`);
      }
    }
  }

  // ——— weekly muscle sets vs the trainer's own targets (information only) ———
  const weekly = E.plannedWeeklyByMuscle(live);
  const targets = program.targets ?? {};
  for (const m of E.MUSCLES) {
    const t = targets[m];
    if (t == null) continue;
    if (!(t.min >= 0) || !(t.max >= t.min)) { fail(`targets.${m}: min/max must be numbers with min <= max`); continue; }
    if (weekly[m] < t.min) warn(`${m}: ${weekly[m]} weekly sets planned, under your own target ${t.min}`);
    if (weekly[m] > t.max) warn(`${m}: ${weekly[m]} weekly sets planned, over your own target ${t.max}`);
  }

  // ——— the change log ———
  const changes = program.changes ?? [];
  if (!Array.isArray(changes) || !changes.length) fail('changes[] must exist — a program with no history is a program nobody can audit');
  for (const [i, c] of changes.entries()) {
    const tag = `changes[${i}]`;
    if (!ISO.test(c.date ?? '')) fail(`${tag}: date missing`);
    if (typeof c.kind !== 'string' || !c.kind.trim()) fail(`${tag}: kind required (free text: sets, swap, add, remove, reorder, reprange, rest, rotation, phases, …)`);
    if (!Number.isInteger(c.version)) fail(`${tag}: version required`);
    if (typeof c.why !== 'string' || c.why.trim().length < 20) fail(`${tag}: why must be a real sentence — it is what he reads`);
    if (c.evidence != null && !Array.isArray(c.evidence)) fail(`${tag}: evidence, when given, is a list of logged session paths`);
    if (c.exercise && !catalogue[c.exercise] && c.kind !== 'remove' && c.kind !== 'swap' && c.kind !== 'retract') fail(`${tag}: exercise "${c.exercise}" is not in the catalogue`);
    if (c.kind === 'swap' && !c.after?.id) fail(`${tag}: a swap names the replacement in after.id`);
  }
  const maxV = Math.max(0, ...changes.map((c) => c.version ?? 0));
  if (program.version !== maxV) fail(`version ${program.version} but the newest change is v${maxV} — every version bump is a change entry and vice versa`);

  // ——— version must move when the program moves ———
  // Compare against what is committed. The daily review edits this file
  // before committing, so HEAD is "yesterday".
  try {
    const prevRaw = execFileSync('git', ['-C', root, 'show', 'HEAD:data/coach/program.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const prev = JSON.parse(prevRaw);
    const same = (k) => JSON.stringify(prev[k] ?? null) === JSON.stringify(program[k] ?? null);
    const moved = !['sessions', 'targets', 'exercises', 'rotation', 'phases', 'gym_steps', 'sessions_per_week', 'conditioning'].every(same);
    if (moved && !(program.version > prev.version)) fail(`the program changed but version did not move past the committed v${prev.version}`);
    if (!moved && program.version !== prev.version) fail(`version moved to v${program.version} but nothing in the program changed — a version is a change`);
    if (moved) {
      const todays = changes.filter((c) => c.version === program.version);
      if (!todays.length) fail('the program changed and no change entry carries the new version');
      // Every slot that differs must be named by a change entry.
      if (!same('rotation') && !todays.some((c) => c.kind === 'rotation')) fail('the order of days (rotation) changed and no change entry of kind "rotation" says so');
      // Every other part of the program a change can reach must be named too:
      // a lift entry by its id, a machine step, the targets, the frequency, a
      // day's name.
      for (const id of new Set([...Object.keys(prev.exercises ?? {}), ...Object.keys(program.exercises ?? {})])) {
        if (JSON.stringify(prev.exercises?.[id] ?? null) !== JSON.stringify(program.exercises?.[id] ?? null) && !todays.some((c) => c.exercise === id || c.after?.id === id)) fail(`exercises.${id} changed (name, muscles, howto, flags) and no change entry names it — a silent edit is the thing he cannot forgive`);
      }
      if (!same('gym_steps') && !todays.some((c) => c.kind === 'gym_steps')) fail('gym_steps changed and no change entry of kind "gym_steps" says so');
      if (!same('targets') && !todays.some((c) => c.kind === 'targets')) fail('targets changed and no change entry of kind "targets" says so');
      if (!same('sessions_per_week') && !todays.some((c) => c.kind === 'sessions_per_week' || c.kind === 'rotation')) fail('sessions_per_week changed and no change entry of kind "sessions_per_week" says so');
      for (const sid of ids) if (prev.sessions?.[sid] && prev.sessions[sid].name !== sessions[sid]?.name && !todays.some((c) => c.session === sid && !c.exercise)) fail(`${sid}: the day was renamed and no change entry for that day says so`);
      if (!same('conditioning') && !todays.some((c) => c.kind === 'conditioning')) fail('the conditioning (cardio, steps, weigh-in) changed and no change entry of kind "conditioning" says so');
      if (!same('phases') && !todays.some((c) => c.kind === 'phases')) fail('the calendar (phases) changed and no change entry of kind "phases" says so');
      for (const sid of new Set([...Object.keys(prev.sessions ?? {}), ...ids])) {
        const a = Object.fromEntries((prev.sessions?.[sid]?.exercises ?? []).map((x) => [x.id, x]));
        const b = Object.fromEntries((sessions[sid]?.exercises ?? []).map((x) => [x.id, x]));
        for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (JSON.stringify(a[id] ?? null) === JSON.stringify(b[id] ?? null)) continue;
          const wholeDay = !prev.sessions?.[sid] || !sessions[sid]; // the day itself was added or dropped
          const named = todays.some((c) => c.session === sid && (c.exercise === id || c.after?.id === id || (wholeDay && !c.exercise && !c.after?.id)));
          if (!named) fail(`${sid}/${id} changed in this version and no change entry names it — a silent edit is the thing he cannot forgive`);
        }
        const orderA = (prev.sessions?.[sid]?.exercises ?? []).map((x) => x.id).filter((id) => b[id]).join(',');
        const orderB = (sessions[sid]?.exercises ?? []).map((x) => x.id).filter((id) => a[id]).join(',');
        if (orderA !== orderB && !todays.some((c) => c.session === sid && ['reorder', 'swap', 'add', 'remove'].includes(c.kind))) {
          fail(`${sid}: the order of lifts changed and no change entry says so`);
        }
      }
    }
  } catch (e) {
    if (!/exists on disk|does not exist|fatal|Command failed/.test(String(e.message))) throw e;
    warn('no committed program.json to compare against (first version)');
  }

  console.log(`sets per session: ${JSON.stringify(totals)}`);
  console.log(`weekly sets per muscle: ${Object.entries(weekly).map(([k, v]) => `${k} ${v}`).join(', ')}`);
}

if (bad) { console.error(`\n${bad} problem(s). Program INVALID — do not commit.`); process.exit(1); }
console.log(`✓ Program v${program.version} valid.`);
